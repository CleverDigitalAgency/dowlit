// A reverse patch over the verified output. Only original tag bytes are
// persisted. Replaying the patch must reproduce the *entire* original file.
import { fingerprintFile } from "./file-identity.js";
import { parseMp3 } from "./metadata-id3.js";
import { parseMp4 } from "./metadata-mp4.js";
import { MAX_TAG, asciiBytes, uint32, utf8 } from "./metadata-common.js";

const magic = "DLM1";
const headerLimit = 512;
const maxSize = headerLimit + MAX_TAG + 20 + 128;
const kind = (name) =>
  /\.mp3$/i.test(name) ? "mp3" : /\.(m4[ab]|mp4)$/i.test(name) ? "mp4" : null;

function requirePatch(valid) {
  if (!valid) throw Error("Повреждён резерв метаданных.");
}
function requireAudio(valid) {
  if (!valid)
    throw Error(
      "Звуковые данные или структура глав изменились. Запись остановлена.",
    );
}

// Logical bytes. The caller separately budgets for the filesystem allocation
// unit and transient space while Chrome is committing one rewritten file.
export async function snapshotSize(file, filename, { signal } = {}) {
  signal?.throwIfAborted();
  try {
    if (kind(filename) === "mp3") {
      const { end, legacy, editable } = await parseMp3(file);
      return editable ? headerLimit + end + (legacy ? 128 : 0) : null;
    }
    if (kind(filename) === "mp4") {
      const { top, moovInfo } = await parseMp4(file);
      const last = top.at(-1);
      const closeLast = last !== moovInfo && last.originalSize === 0;
      if (closeLast && last.size > 0xffffffff) return null;
      return headerLimit + moovInfo.size + (closeLast ? 4 : 0);
    }
  } catch {
    // An unreadable tag cannot qualify for a compact backup.
  } finally {
    signal?.throwIfAborted();
  }
  return null;
}

// Ranges are [start in rewritten, end in rewritten, start in original,
// end in original]. The payload between these ranges must remain identical.
async function id3Ranges(original, output) {
  const a = await parseMp3(original);
  const b = await parseMp3(output);
  requireAudio(a.editable && b.editable);
  const ranges = [[0, b.end, 0, a.end]];
  if (a.legacy || b.legacy)
    ranges.push([
      output.size - (b.legacy ? 128 : 0),
      output.size,
      original.size - (a.legacy ? 128 : 0),
      original.size,
    ]);
  return ranges;
}

// The restored moov itself would conceal damage to sample tables or a
// chapter list in the new moov. Compare all non-tag boxes independently.
function movieData({ path }) {
  return new Blob(
    [
      ...path.moovChildren.filter(
        (a) => a.type !== "udta" && a.type !== "meta",
      ),
      ...path.udtaChildren.filter((a) => a.type !== "meta"),
      ...path.metaChildren.filter(
        (a) => a.type !== "ilst" && a.type !== "hdlr",
      ),
    ].map((a) => a.raw),
  );
}

async function mp4Ranges(original, output, signal) {
  const a = await parseMp4(original);
  const b = await parseMp4(output);
  const old = a.moovInfo,
    next = b.moovInfo;
  requireAudio(next.end === output.size);
  requireAudio(
    (await fingerprintFile(movieData(a), { signal })) ===
      (await fingerprintFile(movieData(b), { signal })),
  );
  if (old.end === original.size) {
    requireAudio(next.start === old.start);
    return [[next.start, next.end, old.start, old.end]];
  }
  // writeMp4 leaves a same-length free box, then appends the edited moov.
  requireAudio(
    next.start === original.size &&
      b.top.some(
        (x) => x.type === "free" && x.start === old.start && x.end === old.end,
      ),
  );
  const ranges = [[old.start, old.end, old.start, old.end]];
  const last = a.top.at(-1);
  if (!last.originalSize) {
    // A formerly open-ended mdat is now closed before the appended moov.
    requireAudio(
      b.top.some(
        (x) =>
          x.type === last.type &&
          x.start === last.start &&
          x.originalSize === last.size,
      ),
    );
    ranges.push([last.start, last.start + 4, last.start, last.start + 4]);
  }
  ranges.push([next.start, next.end, original.size, original.size]);
  return ranges;
}

function reconstruct(output, snapshot, offset, ranges) {
  requirePatch(
    Array.isArray(ranges) && ranges.length >= 1 && ranges.length <= 3,
  );
  let cursor = 0;
  const parts = [];
  for (const range of ranges) {
    requirePatch(
      Array.isArray(range) &&
        range.length === 3 &&
        range.every(Number.isSafeInteger),
    );
    const [start, end, count] = range;
    requirePatch(
      cursor <= start &&
        start <= end &&
        end <= output.size &&
        count >= 0 &&
        offset + count <= snapshot.size,
    );
    parts.push(
      output.slice(cursor, start),
      snapshot.slice(offset, offset + count),
    );
    cursor = end;
    offset += count;
  }
  requirePatch(offset === snapshot.size);
  parts.push(output.slice(cursor));
  return new Blob(parts, { type: output.type });
}

// Optional fingerprints must be those just computed by the caller from
// these same immutable Files/Blobs, never values from the previous analysis.
export async function makeSnapshot(
  original,
  output,
  filename,
  { signal, originalHash, outputHash } = {},
) {
  signal?.throwIfAborted();
  const format = kind(filename);
  if (!format) return null;
  const ranges =
    format === "mp3"
      ? await id3Ranges(original, output)
      : await mp4Ranges(original, output, signal);
  const before = originalHash ?? (await fingerprintFile(original, { signal }));
  const after = outputHash ?? (await fingerprintFile(output, { signal }));
  const patches = ranges.map(([start, end, a, b]) => [start, end, b - a]);
  const header = utf8.encode(JSON.stringify({ before, after, patches }));
  requirePatch(header.length + 8 <= headerLimit);
  const parts = [asciiBytes(magic), uint32(header.length), header];
  // Detach saved bytes from the source File before the original is replaced.
  for (const [, , start, end] of ranges) {
    signal?.throwIfAborted();
    if (end > start) parts.push(await original.slice(start, end).arrayBuffer());
  }
  const snapshot = new Blob(parts, { type: "application/octet-stream" });
  requirePatch(snapshot.size <= maxSize);
  const restored = reconstruct(output, snapshot, 8 + header.length, patches);
  requireAudio(
    restored.size === original.size &&
      (await fingerprintFile(restored, { signal })) === before,
  );
  return snapshot;
}

export async function restoreSnapshot(
  output,
  snapshot,
  { signal, outputHash, originalHash } = {},
) {
  signal?.throwIfAborted();
  requirePatch(snapshot?.size >= 8 && snapshot.size <= maxSize);
  const prefix = await snapshot.slice(0, 8).arrayBuffer();
  requirePatch(
    prefix.byteLength === 8 &&
      new TextDecoder().decode(prefix.slice(0, 4)) === magic,
  );
  const offset = 8 + new DataView(prefix).getUint32(4);
  requirePatch(offset <= headerLimit && offset <= snapshot.size);
  let data;
  try {
    data = JSON.parse(await snapshot.slice(8, offset).text());
  } catch {
    throw Error("Не удалось прочитать резерв метаданных.");
  }
  requirePatch(
    data?.before &&
      data?.after &&
      (!originalHash || data.before === originalHash),
  );
  const restored = reconstruct(output, snapshot, offset, data.patches);
  if (
    (outputHash ?? (await fingerprintFile(output, { signal }))) !== data.after
  )
    throw Error("Файл изменён после оптимизации. Восстановление остановлено.");
  requirePatch((await fingerprintFile(restored, { signal })) === data.before);
  return restored;
}
