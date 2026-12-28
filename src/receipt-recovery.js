// A restored queue has no live transfer ID. It may prove a completed
// checkpoint belongs to a saved edition, but must never restart a transfer.
import { booksById, manifest, previousNames } from "./cleanup-history.js";
import { crcFile } from "./folder-downloads.js";
import {
  resolveFile,
  validateRelativePath,
  isLibrarySystemPath,
} from "./local-files.js";
import { samePath } from "./manifest-paths.js";

const norm = (path) => path.normalize("NFC");
const track = (path) => /^(\d+)(?=\.|\s)/.exec(path.split("/").at(-1))?.[1];
const locator = (path, size) => JSON.stringify([norm(path), size]);
const trackLocator = (base, format, path, size) =>
  JSON.stringify([base, format, track(path), size]);

export function recoveredJob(ctx, job, file) {
  return (
    job?.status === "completed" &&
    job.downloadId === null &&
    job.folderRootId === ctx.rootId &&
    !job.splitMp3 &&
    !job.extractedCount &&
    !["pending", "processing"].includes(job.postprocess?.status) &&
    file?.key === job.id &&
    file?.downloadId === "folder:imported" &&
    file.state === "completed" &&
    file.localRootId === ctx.rootId &&
    file.presenceSource === "filesystem" &&
    job.accountId &&
    job.bookId &&
    job.fileKey &&
    file.accountId === job.accountId &&
    String(file.bookId) === String(job.bookId) &&
    file.fileKey === job.fileKey &&
    file.format === job.format &&
    Number.isSafeInteger(job.totalBytes) &&
    job.totalBytes > 0 &&
    job.totalBytes === job.bytesReceived
  );
}

function register(map, key, match) {
  const prior = map.get(key);
  if (prior === null || (prior && prior.job.id !== match.job.id))
    map.set(key, null);
  else if (!prior || match.originals) map.set(key, match);
}

// Index only confirmed old paths, not the whole volume. A few LitRes tracks
// lost a duplicated chapter number. Require the same old edition, format,
// numbered track, byte count, and file key in both book manifests.
export async function restoredIndex(ctx, jobs, signal) {
  const exact = new Map(),
    numbered = new Map(),
    byKey = new Map();
  const candidates = new Map();
  const records = booksById(ctx.saved.values(), ctx.rootId);
  for (const job of jobs) {
    const file = records.get(String(job.bookId))?.get(job.fileKey);
    if (!recoveredJob(ctx, job, file)) continue;
    const match = { job, file };
    if (file.receipt) {
      register(byKey, file.receipt.key, match);
      continue;
    }
    candidates.set(file.key, match);
    register(exact, locator(file.localPath, job.totalBytes), match);
  }
  const indexPrevious = ({ old, live, base, records, originals }) => {
    const active = new Map(
      live.files.filter((x) => x?.key && !x.fragment).map((x) => [x.key, x]),
    );
    for (const [key, name] of [
      ["metadata", "book.json"],
      ["cover", "cover.jpg"],
    ]) {
      const found = candidates.get(records.get(key)?.key);
      if (found)
        register(exact, locator(base + name, found.job.totalBytes), {
          ...found,
          originals,
        });
    }
    for (const item of old.files) {
      if (
        !item?.key ||
        item.fragment ||
        typeof item.path !== "string" ||
        !norm(item.path).startsWith(base)
      )
        continue;
      const found = candidates.get(records.get(item.key)?.key);
      if (!found || !active.has(item.key)) continue;
      const { file, job } = found;
      if (
        item.format !== file.format ||
        (file.presence === "present" &&
          !samePath(active.get(item.key).path, file.localPath))
      )
        continue;
      const match = { ...found, originals, source: item.path };
      register(exact, locator(item.path, job.totalBytes), match);
      if (
        /^mp3-(?:\d+|vbr)$/.test(file.format) &&
        track(file.localPath) &&
        (item.localSize ?? item.size) === job.totalBytes
      )
        register(
          numbered,
          trackLocator(base, file.format, file.localPath, job.totalBytes),
          match,
        );
    }
  };
  if (candidates.size) {
    try {
      await previousNames(
        ctx.root,
        new Set(),
        records,
        null,
        signal,
        indexPrevious,
      );
    } catch {
      signal?.throwIfAborted();
      // A partial walk cannot rule out aliases. Only explicit bindings and
      // the independent live transfer checks remain usable.
      exact.clear();
      numbered.clear();
    }
  }
  return (r) => {
    validateRelativePath(r.path);
    if (
      isLibrarySystemPath(r.path) ||
      r.path.split("/").some((p) => p.startsWith("."))
    )
      return;
    const bytes = r.outputBytes ?? r.totalBytes;
    if (byKey.has(r.key)) {
      const match = byKey.get(r.key);
      const receipt = match?.file.receipt;
      if (
        receipt?.crc === r.crc &&
        samePath(receipt.path, r.path) &&
        match.job.totalBytes === bytes
      )
        return match;
      return;
    }
    const key = locator(r.path, bytes);
    if (exact.has(key)) return exact.get(key);
    const parts = norm(r.path).split("/");
    if (parts.length < 3 || !track(r.path) || !/\.mp3$/i.test(r.path)) return;
    return numbered.get(
      trackLocator(
        parts.slice(0, -2).join("/") + "/",
        parts.at(-2),
        r.path,
        bytes,
      ),
    );
  };
}

// A retagged file no longer has the CRC of the download. Bind the catalog
// fingerprint to the before/after identity in this book's own reverse patch.
// Only its bounded header is needed; the backup itself is never applied.
async function snapshotLinks(originals, signal) {
  const links = new Map();
  let snapshots;
  try {
    snapshots = await originals.getDirectoryHandle("snapshots");
  } catch (e) {
    if (e.name === "NotFoundError") return links;
    throw e;
  }
  for await (const [name, handle] of snapshots.entries()) {
    signal?.throwIfAborted();
    if (handle.kind !== "file" || !/^\d+\.dwl$/.test(name)) continue;
    try {
      const bytes = await (await handle.getFile()).slice(0, 512).arrayBuffer();
      const v = new DataView(bytes);
      if (bytes.byteLength < 8 || v.getUint32(0) !== 0x444c4d31) continue;
      const end = 8 + v.getUint32(4);
      if (end > bytes.byteLength) continue;
      const { before, after } = JSON.parse(
        new TextDecoder().decode(bytes.slice(8, end)),
      );
      if (
        !/^d1:\d+:[0-9a-f]{64}$/.test(before) ||
        !/^d1:\d+:[0-9a-f]{64}$/.test(after)
      )
        continue;
      links.set(after, links.has(after) ? null : Number(before.split(":")[1]));
    } catch {
      signal?.throwIfAborted();
    }
  }
  return links;
}

export async function verifyRecovered(ctx, match, r, signal) {
  const { file, job, originals, source } = match;
  const row = ctx.rows.get(file.localPath);
  const handle = await resolveFile(ctx.root, row.path);
  if (file.format === "metadata") {
    const book = await manifest(handle);
    return (
      !!book &&
      String(book.id) === String(file.bookId) &&
      (row.size !== job.totalBytes ||
        (await crcFile(await handle.getFile(), signal)) === r.crc)
    );
  }
  const step = ctx.edits.get(r.path);
  if (
    step?.after &&
    String(step.bookId) === String(file.bookId) &&
    samePath(step.to, row.path) &&
    step.after === row.fingerprint &&
    (file.receipt || step.original?.startsWith("d1:" + job.totalBytes + ":"))
  )
    return true;
  if (
    row.size === job.totalBytes &&
    (await crcFile(await handle.getFile(), signal)) === r.crc
  )
    return true;
  if (
    !originals ||
    !source ||
    !row.fingerprint?.startsWith("d1:" + row.size + ":") ||
    !/\.(?:mp3|m4[ab])$/i.test(row.path)
  )
    return false;
  const cache = (ctx.snapshots ??= new Map());
  if (!cache.has(originals))
    cache.set(originals, snapshotLinks(originals, signal));
  const links = await cache.get(originals);
  if (links.get(row.fingerprint) === job.totalBytes) return true;
  // A repaired header may have required a complete original instead.
  let found = originals;
  for (const part of validateRelativePath(source).split("/")) {
    if (found.kind !== "directory") return false;
    let child;
    for await (const [name, entry] of found.entries()) {
      if (!samePath(part, name)) continue;
      if (child) return false;
      child = entry;
    }
    if (!child) return false;
    found = child;
  }
  if (found.kind !== "file") return false;
  const original = await found.getFile();
  return (
    original.size === job.totalBytes &&
    (await crcFile(original, signal)) === r.crc
  );
}
