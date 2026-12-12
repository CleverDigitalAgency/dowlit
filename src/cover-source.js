// Public images only. The authenticated book download endpoint is deliberately
// not part of this resolver. Never persist query strings from catalogue data.
const CDN = "https://cdn.litres.ru";
const origins = new Set([
  CDN,
  "https://www.litres.ru",
  "https://litres.ru",
  "https://api.litres.ru",
]);
const maxBytes = 12 * 1024 * 1024;
const maxPixels = 24 * 1024 * 1024;
const timeoutMs = 22000;
const variant =
  /^\/pub\/c\/cover(?:_(h?\d+))?\/(\d+)(?:\.(?:jpe?g|png|webp|avif))?$/i;

function suppliedCover(value, id) {
  if (typeof value !== "string" || !value || value.length > 4096) return null;
  try {
    const url = new URL(value, "https://www.litres.ru");
    if (!origins.has(url.origin) || url.username || url.password) return null;
    if (/^\/(?:download_book|foundation|api)(?:\/|$)/i.test(url.pathname))
      return null;
    const match = variant.exec(url.pathname);
    if (match) {
      if (match[2] !== id) return null;
    } else if (
      /^\/pub\/c\/cover/i.test(url.pathname) ||
      !/^\/(?:[\w.-]+\/)*(?:covers?\/|covers?[_.-])[\w./-]+$/i.test(
        url.pathname,
      )
    ) {
      return null;
    }
    return url.origin + url.pathname;
  } catch {
    return null;
  }
}

export function coverSources(bookId, suppliedUrl) {
  if (typeof bookId !== "string" && typeof bookId !== "number") return [];
  const id = String(bookId);
  if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return [];
  return [
    ...new Set(
      [
        CDN + "/pub/c/cover/" + id + ".jpg",
        suppliedCover(suppliedUrl, id),
        CDN + "/pub/c/cover_415/" + id,
      ].filter(Boolean),
    ),
  ];
}

// Persist a small public locator. Resolve the bytes only when the job runs.
export function coverJobUrl(bookId, suppliedUrl) {
  const [canonical] = coverSources(bookId);
  return canonical && (suppliedCover(suppliedUrl, String(bookId)) || canonical);
}

export function isCoverJob(job) {
  return job.asset && job.fileKey === "cover" && job.format === "cover";
}

function failure() {
  return new Error("ЛитРес не вернул доступную обложку для этой книги.");
}

// The CDN may return JPEG even for a preview requested as WebP. Use the
// payload signature, then decode it to verify the actual raster and size.
async function imageType(blob) {
  const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const head = String.fromCharCode(...bytes);
  if (head.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (head.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (head.startsWith("RIFF") && head.slice(8) === "WEBP") return "image/webp";
  if (["ftypavif", "ftypavis"].includes(head.slice(4))) return "image/avif";
  throw failure();
}

async function readRaster(response, url, signal) {
  const reader = response.body?.getReader();
  if (!reader) throw failure();
  try {
    const mime = response.headers.get("content-type")?.split(";")[0].trim();
    if (
      response.status !== 200 ||
      response.redirected ||
      (response.url && response.url !== url) ||
      (mime &&
        !/^(?:image\/(?:jpe?g|png|webp|avif)|application\/octet-stream)$/i.test(
          mime,
        )) ||
      Number(response.headers.get("content-length")) > maxBytes
    )
      throw failure();
    const parts = [];
    let size = 0;
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw failure();
      parts.push(value);
    }
    const data = new Blob(parts);
    const type = await imageType(data);
    return data.slice(0, data.size, type);
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function jpeg(bitmap) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const g = canvas.getContext("2d", { alpha: false });
  g.fillStyle = "#fff";
  g.fillRect(0, 0, bitmap.width, bitmap.height);
  g.drawImage(bitmap, 0, 0);
  const blob = await canvas.convertToBlob({
    type: "image/jpeg",
    quality: 0.98,
  });
  if (blob.size > maxBytes || (await imageType(blob)) !== "image/jpeg")
    throw failure();
  return blob;
}

async function attempt(url, fetchImpl, signal, best) {
  const response = await fetchImpl(url, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    signal,
  });
  if (response.status === 429) {
    void response.body?.cancel().catch(() => {});
    throw Object.assign(
      new Error("ЛитРес временно ограничил загрузку обложек."),
      {
        code: "RATE_LIMIT",
        status: 429,
      },
    );
  }
  const source = await readRaster(response, url, signal);
  signal.throwIfAborted();
  const bitmap = await createImageBitmap(source);
  try {
    signal.throwIfAborted();
    const { width, height } = bitmap;
    if (
      !width ||
      !height ||
      width > 8192 ||
      height > 8192 ||
      width * height > maxPixels
    )
      throw failure();
    if (best && width * height <= best.width * best.height) return best;
    const blob = source.type === "image/jpeg" ? source : await jpeg(bitmap);
    return { url, blob, width, height };
  } finally {
    bitmap.close();
  }
}

// A decoder or a test transport need not react to abort. Bound the entire
// attempt, including decoding, and close a bitmap even if it finishes late.
async function timedAttempt(url, fetchImpl, signal, best) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const active = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let cancel;
  const cancelled = new Promise((_, reject) => {
    cancel = () => reject(active.reason);
    active.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([
      attempt(url, fetchImpl, active, best),
      cancelled,
    ]);
  } finally {
    active.removeEventListener("abort", cancel);
  }
}

export async function bestCover(
  bookId,
  suppliedUrl,
  { fetchImpl = fetch, signal } = {},
) {
  signal?.throwIfAborted();
  let best;
  for (const url of coverSources(bookId, suppliedUrl)) {
    // A named preview is width-limited. The "original" itself is sometimes
    // only 200px wide, so use decoded dimensions, never URL order or bytes.
    const limit = variant.exec(new URL(url).pathname)?.[1];
    if (
      best &&
      limit &&
      (limit.startsWith("h")
        ? Number(limit.slice(1)) <= best.height
        : Number(limit) <= best.width)
    )
      continue;
    try {
      best = await timedAttempt(url, fetchImpl, signal, best);
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.code === "RATE_LIMIT") {
        if (!best) throw error;
        break;
      }
    }
    signal?.throwIfAborted();
  }
  if (!best) throw failure();
  return best;
}

// Chrome's download history truncates data URLs. Put the correlation token
// near the front and persist only the token, never the JPEG or base64 string.
export async function nativeCover(job, signal) {
  const { blob } = await bestCover(job.bookId, job.url, { signal });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  signal.throwIfAborted();
  const token = crypto.randomUUID();
  const parts = ["data:image/jpeg;dowlit=" + token + ";base64,"];
  // Use a multiple of three so only the final chunk has base64 padding.
  const chunk = 3 * 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + chunk))));
  }
  return { url: parts.join(""), token, size: blob.size };
}
