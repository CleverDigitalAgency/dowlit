// Review and revalidation only. The optimizer owns backups, writes and rollback.
import { openArchiveReader } from "./archive.js";
import { audioPosition } from "./core.js";
import { checkBookFormat } from "./download-validation.js";
import {
  ensureParentDirectory,
  unchanged,
  validateRelativePath,
} from "./local-files.js";
import { pathIndex, samePath } from "./manifest-paths.js";
import { compareZip } from "./optimizer-zip.js";

const parent = (path) => path.split("/").slice(0, -1).join("/");
const name = (path) => path.split("/").at(-1);
const fold = (path) => path.normalize("NFC").toLowerCase();
const trackNo = (path) =>
  Number(/^(\d{1,6})(?:\s+—\s+.+)?\.mp3$/iu.exec(name(path))?.[1]);
const matchesSize = (entry, row) =>
  row?.file?.size > 0 && (entry.localSize ?? entry.size) === row.file.size;
function validPath(path) {
  try {
    return validateRelativePath(path) === path;
  } catch {
    return false;
  }
}
function fullFiles(book) {
  if (book?.schemaVersion !== 1 || !book.id || !Array.isArray(book.files))
    return [];
  const full = book.files.filter((file) => !file?.fragment);
  const unique = pathIndex(book.files, (file) => file?.key);
  if (full.some((file) => !file?.key || unique.get(file.key) !== file))
    return [];
  return full;
}

// A name, size or matching tags alone do not establish ownership. First
// require a complete one-to-one byte comparison with this edition's ZIP.
// Bind the ZIP entries back to the publisher's filenames in the manifest,
// then check both the old and new ordinals for the entire set.
export function matchManifest(book, files, archives) {
  const full = fullFiles(book);
  const exact = archives.filter((a) => a.exact === true);
  if (!full.length || exact.length !== 1 || exact[0].unsafe) return [];
  const { path, directory, total, matched, pairs } = exact[0];
  const side = files.find((r) => name(r.path) === "book.json");
  const base = book.base ?? (side && parent(side.path));
  if (
    !validPath(base) ||
    !validPath(path) ||
    !validPath(directory) ||
    !samePath(parent(path), base + "/mp3-zip") ||
    !samePath(parent(directory), base) ||
    !/^mp3(?:-\d+|-vbr)?$/.test(name(directory)) ||
    !total ||
    matched !== total ||
    !Array.isArray(pairs) ||
    pairs.length !== total
  )
    return [];
  const physical = pathIndex(files);
  const planned = pathIndex(full);
  const archive = planned.get(path);
  const localArchive = physical.get(path);
  if (
    archive?.format !== "mp3-zip" ||
    !matchesSize(archive, localArchive) ||
    (localArchive.fileKey && localArchive.fileKey !== archive.key)
  )
    return [];
  const tracks = full.filter(
    (f) => (f.outputFormat || f.format) === name(directory),
  );
  if (tracks.length !== total) return [];
  const byEntry = pathIndex(tracks, (f) => f.filename);
  const used = new Set();
  const occupied = new Set(files.map((r) => fold(r.path)));
  const claimed = new Set(
    full.filter((f) => validPath(f.path)).map((f) => fold(f.path)),
  );
  const changes = [];
  let numberingOffset;
  for (const { entry, path: to } of pairs) {
    if (!validPath(entry) || !validPath(to) || !samePath(parent(to), directory))
      return [];
    const f = byEntry.get(name(entry));
    const row = physical.get(to);
    if (
      !f ||
      used.has(f.key) ||
      !matchesSize(f, row) ||
      (row.fileKey && row.fileKey !== f.key) ||
      !validPath(f.path) ||
      !samePath(parent(f.path), directory) ||
      planned.get(f.path) !== f
    )
      return [];
    const pos = audioPosition(book, f);
    const sourceNo = Number(/^(\d{1,6})(?=[\s._—–-])/u.exec(name(entry))?.[1]);
    numberingOffset ??= pos.track - sourceNo;
    if (
      ![0, 1].includes(numberingOffset) ||
      sourceNo + numberingOffset !== pos.track ||
      pos.total !== total ||
      pos.track !== trackNo(f.path) ||
      pos.track !== trackNo(to)
    )
      return [];
    used.add(f.key);
    if (samePath(f.path, to)) continue;
    if (occupied.has(fold(f.path)) || claimed.has(fold(to))) return [];
    changes.push({ key: f.key, from: f.path, to: row.path });
  }
  return changes;
}

// Do not assume that a missing literal spelling means a name is free on
// another filesystem. Also reject conflicting directories.
async function requireFree(root, folder, names, signal) {
  signal?.throwIfAborted();
  let target;
  try {
    target = await ensureParentDirectory(root, folder + "/" + names[0]);
  } catch (error) {
    if (error.name === "NotFoundError") return;
    throw error;
  }
  const sought = new Set(names.map(fold));
  for await (const [entry] of target.directory.entries()) {
    signal?.throwIfAborted();
    if (sought.has(fold(entry)))
      throw Error("Путь уже занят. Повторите анализ библиотеки.");
  }
}

export async function verifyManifestMatches(
  book,
  files,
  archives,
  expected,
  { signal, root } = {},
) {
  signal?.throwIfAborted();
  const fail = () => {
    throw Error("Привязки MP3 изменились. Повторите анализ библиотеки.");
  };
  const zip = archives.find((a) => a.exact);
  if (!expected?.length || !zip || !matchManifest(book, files, archives).length)
    fail();
  const archive = pathIndex(files).get(zip.path);
  const tracks = files.filter(
    (f) => samePath(parent(f.path), zip.directory) && /\.mp3$/i.test(f.path),
  );
  const fresh = await compareZip(archive.file, tracks, { signal });
  const result = matchManifest(book, files, [{ ...zip, ...fresh }]);
  const byKey = new Map(expected.map((c) => [c.key, c]));
  if (
    result.length !== expected.length ||
    result.some(
      ({ key, from, to }) =>
        byKey.get(key)?.from !== from || byKey.get(key)?.to !== to,
    )
  )
    fail();
  if (root) {
    await requireFree(
      root,
      zip.directory,
      result.map(({ from }) => name(from)),
      signal,
    );
    for (const { path, handle, file } of [archive, ...tracks]) {
      signal?.throwIfAborted();
      if (handle) await unchanged(root, path, handle, file);
    }
  }
  signal?.throwIfAborted();
  return result;
}

// In addition to the signature and EOF marker, the last cross-reference
// pointer should land on an actual table or PDF 1.5+ cross-reference stream.
async function validPdf(file, signal) {
  if (!(await checkBookFormat(file, "pdf", signal))) return false;
  const end = await file.slice(-4096).text();
  const offset = Number(/startxref\s+(\d+)\s+%%EOF[\0\s]*$/.exec(end)?.[1]);
  if (!Number.isSafeInteger(offset) || offset < 8 || offset >= file.size)
    return false;
  const table = await file.slice(offset, offset + 4096).text();
  return (
    /^xref\s+\d+\s+\d+\s/.test(table) ||
    /^\d+\s+\d+\s+obj\s*<<[^]*?\/Type\s*\/XRef\b/.test(table)
  );
}

// An arbitrary ZIP with an .epub suffix isn't a book. Check the container
// and its package document, and verify lengths/CRCs without extracting.
async function validEpub(file, signal) {
  const zip = await openArchiveReader(file, { signal });
  const entries = new Map(zip.entries.map((e) => [e.name, e]));
  async function read(path, limit) {
    const entry = entries.get(path);
    if (!entry?.size || entry.size > limit) return "";
    const chunks = [];
    await zip.read(path, (chunk) => chunks.push(chunk), { signal });
    entries.delete(path);
    return new Blob(chunks).text();
  }
  if ((await read("mimetype", 64)) !== "application/epub+zip") return false;
  const container = await read("META-INF/container.xml", 256 * 1024);
  const roots = container.match(/<rootfile\b[^>]*>/gi);
  if (roots?.length !== 1) return false;
  const path = /\bfull-path\s*=\s*["']([^"']+)["']/i.exec(roots[0])?.[1];
  if (!validPath(path)) return false;
  const opf = await read(path, 8 * 1024 * 1024);
  if (
    !/<package\b/i.test(opf) ||
    !/<manifest\b/i.test(opf) ||
    !/<spine\b/i.test(opf) ||
    !/<itemref\b/i.test(opf) ||
    !/<\/package\s*>/i.test(opf)
  )
    return false;
  if (typeof DOMParser !== "undefined") {
    const parser = new DOMParser();
    for (const xml of [container, opf]) {
      if (
        /<!DOCTYPE|<!ENTITY/i.test(xml) ||
        parser
          .parseFromString(xml, "application/xml")
          .querySelector("parsererror")
      )
        return false;
    }
  }
  if (
    ![...entries.values()].some(
      (entry) => entry.size && /\.x?html?$/i.test(entry.name),
    )
  )
    return false;
  for (const name of entries.keys()) await zip.read(name, () => {}, { signal });
  return true;
}

// A user-selected copy is independent of the download job: its length may
// differ from the catalogue size, and its original name never sets the path.
export async function validateLocalCopy(book, file, { signal, root } = {}) {
  signal?.throwIfAborted();
  const format = /\.(pdf|epub)$/i.exec(file?.name)?.[1]?.toLowerCase();
  if (!format || !file.size)
    throw Error("Выберите непустой файл PDF или EPUB.");
  const full = fullFiles(book);
  const candidates = full.filter((f) => f.format === format);
  const target = candidates[0];
  if (
    candidates.length !== 1 ||
    (target.kind && target.kind !== "text") ||
    !validPath(book.base) ||
    !validPath(target.path) ||
    !samePath(parent(target.path), book.base + "/" + format) ||
    !target.path.toLowerCase().endsWith("." + format) ||
    // The catalogue often plans the same path for a fragment, but it
    // has a different key and is never a destination for a full copy.
    full.some(
      (f) =>
        f !== target && validPath(f.path) && fold(f.path) === fold(target.path),
    )
  )
    throw Error("В карточке книги нет однозначного пути для этого формата.");
  const to = book.base + "/" + format + "/" + name(target.path);
  validateRelativePath(to);
  const valid =
    format === "epub"
      ? await validEpub(file, signal)
      : await validPdf(file, signal);
  signal?.throwIfAborted();
  if (!valid)
    throw Error(
      "Файл повреждён или не соответствует формату " +
        format.toUpperCase() +
        ".",
    );
  if (root) await requireFree(root, parent(to), [name(to)], signal);
  return { key: target.key, to, format };
}
