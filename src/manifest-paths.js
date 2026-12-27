// book.json is initially planned before the audio tags or the bitrate of an
// alternative ZIP are known. Reconcile it using only committed local files.
import {
  fileExtension,
  getLibraryRootId,
  resolveFile,
  validateRelativePath,
  withLibraryLock,
} from "./local-files.js";

const limit = 8 * 1024 * 1024;
// macOS can expose decomposed names for entries saved using composed
// Unicode. Normalize for comparisons only, never for opening a file.
export const samePath = (a, b) =>
  typeof a === "string" &&
  typeof b === "string" &&
  a.normalize("NFC") === b.normalize("NFC");

// A normalized collision is ambiguous even for an exact spelling.
export function pathIndex(rows, getPath = (row) => row.path) {
  const byName = new Map();
  for (const row of rows) {
    const path = getPath(row);
    if (!path || typeof path !== "string") continue;
    const name = path.normalize("NFC");
    byName.set(name, byName.has(name) ? null : row);
  }
  return {
    get: (path) =>
      typeof path === "string" ? byName.get(path.normalize("NFC")) : undefined,
  };
}

const header = "data:application/json;base64,";
const decode = (bytes) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const digest = async (bytes) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
const pathOK = (path) => {
  try {
    return validateRelativePath(path) === path;
  } catch {
    return false;
  }
};

function originalText(url) {
  if (
    typeof url !== "string" ||
    !url.startsWith(header) ||
    url.length > limit * 1.4
  )
    return;
  try {
    return decode(
      Uint8Array.from(atob(url.slice(header.length)), (c) => c.charCodeAt(0)),
    );
  } catch {
    return;
  }
}

function patchFile(file, record, dir) {
  if (
    !record ||
    file.fragment ||
    record.asset ||
    file.format !== record.format ||
    !Number.isSafeInteger(record.localSize) ||
    record.localSize <= 0 ||
    !pathOK(record.localPath)
  )
    return false;
  const format = record.outputFormat || file.format;
  if (typeof format !== "string" || !/^[a-z0-9.-]+$/i.test(format))
    return false;
  if (
    format !== file.format &&
    !(/^mp3(?:-\d+)?$/.test(file.format) && /^mp3-(?:\d+|vbr)$/.test(format))
  )
    return false;
  const path = record.localPath;
  if (
    !samePath(path.slice(0, path.lastIndexOf("/")), dir + "/" + format) ||
    fileExtension(path) !== fileExtension(file.filename)
  )
    return false;
  file.path = path;
  file.localSize = record.localSize;
  if (record.outputFormat) file.outputFormat = format;
  if (
    typeof record.chapter === "string" &&
    record.chapter.trim() &&
    record.chapter.length <= 1024
  )
    file.chapter = record.chapter;
  return true;
}

// An edition supplied only as ZIP has no individual MP3 rows in its
// original manifest. Add the complete verified set, or nothing. Records
// from ordinary ZIP removal reference existing tracks and don't qualify.
function patchArchive(files, source, records, dir) {
  const archiveKey = source.fileKey;
  const keys = source.optimizedTo;
  const parents = files.filter((file) => file?.key === archiveKey);
  const parent = parents[0];
  if (
    parents.length !== 1 ||
    parent.fragment ||
    parent.format !== "mp3-zip" ||
    !pathOK(parent.path) ||
    !samePath(parent.path, source.localPath) ||
    !parent.path.normalize().startsWith(dir.normalize() + "/") ||
    (source.expectedSize &&
      parent.size &&
      +source.expectedSize !== +parent.size) ||
    new Set(keys).size !== keys.length
  )
    return false;
  const occupied = new Set();
  const reserved = new Set();
  for (const f of files) {
    if (f?.archiveKey === archiveKey) continue;
    reserved.add(f?.key);
    if (!f?.fragment && pathOK(f?.path))
      occupied.add(f.path.normalize().toLowerCase());
  }
  const children = [];
  for (const key of keys) {
    const r = records.get(key);
    if (
      !r ||
      r.archiveKey !== archiveKey ||
      reserved.has(key) ||
      !Number.isSafeInteger(r.track) ||
      r.track < 1 ||
      r.track > keys.length ||
      r.total !== keys.length ||
      children[r.track - 1] ||
      !/^mp3-(?:\d+|vbr)$/.test(r.format) ||
      r.outputFormat !== r.format ||
      !pathOK(r.filename) ||
      r.filename.includes("/") ||
      !/\.mp3$/i.test(r.filename)
    )
      return false;
    const file = {
      key,
      archiveKey,
      kind: "audio",
      format: r.format,
      filename: r.filename,
      track: r.track,
      total: r.total,
      bitrate: r.bitrate,
      size: r.localSize,
      fragment: false,
    };
    if (!patchFile(file, r, dir)) return false;
    const name = file.path.normalize().toLowerCase();
    if (occupied.has(name)) return false;
    occupied.add(name);
    children[r.track - 1] = file;
  }
  if (!children.every((child) => child.format === children[0].format))
    return false;
  const retained = files.filter((f) => f?.archiveKey !== archiveKey);
  files.splice(0, files.length, ...retained, ...children);
  return true;
}

// The reorganisation tool checks ownership against the original file before
// a move and confirms the exact bytes it wrote after relinking the job.
export async function readOwnedManifest(database, meta, snapshot) {
  const { accountId, bookId, localRootId: folderRootId } = meta;
  const owner = await database.get("jobs", meta.key);
  if (
    !owner ||
    owner.id !== meta.key ||
    owner.status !== "completed" ||
    owner.fileKey !== "metadata" ||
    owner.format !== "metadata" ||
    owner.accountId !== accountId ||
    String(owner.bookId) !== String(bookId) ||
    owner.folderRootId !== folderRootId ||
    !samePath(owner.path, meta.localPath) ||
    owner.downloadId !== meta.downloadId
  )
    return false;
  const original = originalText(owner.url);
  if (!original) return false;
  if (!snapshot.size || snapshot.size > limit) return false;
  const bytes = await snapshot.arrayBuffer();
  let text;
  try {
    text = decode(bytes);
    if (
      text !== original &&
      (!meta.manifestDigest || meta.manifestDigest !== (await digest(bytes)))
    )
      return false;
    return text;
  } catch {
    return false;
  }
}

export async function recordManifestWrite(database, meta, handle, output) {
  const { localPath: path, localRootId: folderRootId } = meta;
  const manifestDigest = await digest(output);
  const written = await handle.getFile();
  if (
    written.size !== output.byteLength ||
    (await digest(await written.arrayBuffer())) !== manifestDigest
  )
    return false;
  const latest = await database.get("files", meta.key);
  if (
    !samePath(latest?.localPath, path) ||
    latest.localRootId !== folderRootId ||
    latest.downloadId !== meta.downloadId
  )
    return false;
  await database.put("files", {
    ...latest,
    manifestDigest,
    size: written.size,
    localSize: written.size,
    localModifiedAt: written.lastModified,
  });
  return true;
}

// Do not re-create a missing file, overwrite an externally edited manifest,
// or trust a matching book ID alone. The original job and our last committed
// digest are the only accepted authors of the existing bytes.
export async function updateManifestPaths(job, root, database) {
  const { accountId, bookId, folderRootId } = job;
  if (
    !root ||
    !folderRootId ||
    !accountId ||
    !/^\d+$/.test(String(bookId)) ||
    (getLibraryRootId(root) && getLibraryRootId(root) !== folderRootId)
  )
    return false;
  const prefix = accountId + ":" + bookId + ":";
  return withLibraryLock(root, async () => {
    const records = new Map();
    const archives = new Map();
    for (const record of await database.prefix("files", prefix)) {
      if (
        record.accountId !== accountId ||
        String(record.bookId) !== String(bookId) ||
        record.localRootId !== folderRootId ||
        record.state !== "completed" ||
        !record.fileKey
      )
        continue;
      if (record.presence !== "present") {
        if (
          record.presence === "missing" &&
          record.format === "mp3-zip" &&
          Array.isArray(record.optimizedTo) &&
          record.optimizedTo.length
        )
          archives.set(
            record.fileKey,
            archives.has(record.fileKey) ? null : record,
          );
        continue;
      }
      records.set(record.fileKey, records.has(record.fileKey) ? null : record);
    }
    const meta = records.get("metadata");
    if (
      !meta ||
      meta.format !== "metadata" ||
      !pathOK(meta.localPath) ||
      !meta.localPath.endsWith("/book.json")
    )
      return false;
    const path = meta.localPath,
      dir = path.slice(0, -"/book.json".length);
    let handle;
    try {
      handle = await resolveFile(root, path);
    } catch (error) {
      if (["NotFoundError", "TypeMismatchError"].includes(error.name))
        return false;
      throw error;
    }
    const snapshot = await handle.getFile();
    const text = await readOwnedManifest(database, meta, snapshot);
    if (!text) return false;
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch {
      return false;
    }
    if (
      manifest?.schemaVersion !== 1 ||
      String(manifest.id) !== String(bookId) ||
      !Array.isArray(manifest.files)
    )
      return false;
    let matched = false;
    for (const file of manifest.files) {
      const record = records.get(file?.key);
      if (
        file?.key &&
        !file.archiveKey &&
        !record?.archiveKey &&
        patchFile(file, record, dir)
      )
        matched = true;
    }
    for (const source of archives.values()) {
      if (
        source &&
        !records.has(source.fileKey) &&
        patchArchive(manifest.files, source, records, dir)
      )
        matched = true;
    }
    if (!matched) return false;
    const updated = JSON.stringify(manifest, null, 2);
    if (text === updated) return false;
    const output = new TextEncoder().encode(updated);
    if (output.length > limit) return false;
    const stream = await handle.createWritable({
      mode: "exclusive",
      keepExistingData: false,
    });
    let committed = false;
    try {
      await stream.write(output);
      const current = await resolveFile(root, path);
      if (!(await handle.isSameEntry(current))) return false;
      const now = await current.getFile();
      if (
        snapshot.size !== now.size ||
        snapshot.lastModified !== now.lastModified ||
        decode(await now.arrayBuffer()) !== text
      )
        return false;
      await stream.close();
      committed = true;
    } finally {
      if (!committed) await stream.abort().catch(() => {});
    }
    return recordManifestWrite(database, meta, handle, output);
  });
}
