// Only extension-local metadata. Never serialize external handles or paths
// into book.json, the portable catalogue, or reader/player snapshots.
import { db } from "./db.js";
import { fingerprintFile } from "./file-identity.js";
import {
  resolveFile,
  validateRelativePath,
  withLibraryLock,
} from "./local-files.js";

const prefix = (rootId) => "import-copy:" + rootId + ":";
const leaf = (path) => path.split("/").at(-1);
const changed = () =>
  new Error("Файл или папка изменились. Проверьте исходник и копию заново.");
const blocked = () =>
  new Error(
    "Не удалось подтвердить, что исходник находится вне подключённых библиотек. Удаление запрещено.",
  );
const permission = () =>
  new DOMException(
    "Нет доступа к исходнику. Выберите его заново.",
    "NotAllowedError",
  );
const digest = (value) => /^d1:[1-9]\d*:[a-f0-9]{64}$/.test(value);
function normalPath(path) {
  validateRelativePath(path);
  if (path.split("/").some((part) => part.startsWith("."))) throw changed();
  return path;
}
async function external(root, source, copy) {
  if (source?.kind !== "file" || copy?.kind !== "file") throw changed();
  if (await source.isSameEntry(copy)) return false;
  if (
    typeof root.resolve !== "function" ||
    (await root.resolve(source)) !== null
  )
    return false;
  const libraries = db.prefix
    ? await db.prefix("meta", "library-root:")
    : (await db.all("meta")).filter((row) =>
        row.key.startsWith("library-root:"),
      );
  // Older installations could have a selected directory before the
  // multi-folder registry was introduced.
  const current = await db.get("meta", "local-library-root");
  if (
    current?.handle &&
    !libraries.some((item) => item.rootId === current.rootId)
  )
    libraries.push(current);
  for (const { handle } of libraries) {
    if (!handle || typeof handle.resolve !== "function") return false;
    if (
      !(await root.isSameEntry(handle)) &&
      (await handle.resolve(source)) !== null
    )
      return false;
  }
  return true;
}
async function copyAt(root, path) {
  const handle = await resolveFile(root, normalPath(path));
  if (handle.kind !== "file") throw changed();
  return handle;
}

// Called only after a successful write, under copyImports' existing lock.
// copyFingerprint covers the intended output (which can include new tags).
export async function rememberImportedCopy({
  rootId,
  root,
  source,
  path,
  copyFingerprint,
  signal,
}) {
  signal?.throwIfAborted();
  if (
    !rootId ||
    !source ||
    source.skip ||
    source.duplicate ||
    source.error ||
    source.conflict
  )
    return null;
  const originalPath = normalPath(source.path);
  const name = leaf(originalPath);
  const handle = source.handle || null;
  const parent = source.parent || null;
  if (
    !digest(source.fingerprint) ||
    !digest(copyFingerprint) ||
    (source.size != null &&
      source.size !== Number(source.fingerprint.split(":")[1])) ||
    (handle && (handle.kind !== "file" || handle.name !== name)) ||
    (parent && parent.kind !== "directory")
  )
    throw changed();
  const copy = await copyAt(root, path);
  if (handle && !(await external(root, handle, copy))) return null;
  if (
    parent &&
    (!handle || !(await handle.isSameEntry(await parent.getFileHandle(name))))
  )
    throw changed();
  const file = await copy.getFile();
  if (
    !file.size ||
    (await fingerprintFile(file, { signal })) !== copyFingerprint
  )
    throw new Error("Записанная копия не прошла проверку. Исходник сохранён.");
  const record = {
    key: prefix(rootId) + crypto.randomUUID(),
    rootId,
    path,
    originalPath,
    handle,
    parent,
    originalFingerprint: source.fingerprint,
    copyFingerprint,
    size: Number(source.fingerprint.split(":")[1]),
    copySize: file.size,
    retagged: source.fingerprint !== copyFingerprint,
  };
  signal?.throwIfAborted();
  await db.put("meta", record);
  return { ...record, matched: true };
}

// Inventory matching is only a display hint. No destructive operation may
// rely on a cached fingerprint, a local ID, or a name alone.
export async function listImportedOriginals(rootId, rows = []) {
  if (!rootId) return [];
  const start = prefix(rootId);
  const saved = db.prefix
    ? await db.prefix("meta", start)
    : await db.all("meta");
  const byPath = new Map(),
    byFingerprint = new Map();
  for (const row of rows) {
    byPath.set(row.path, row);
    if (row.fingerprint)
      byFingerprint.set(
        row.fingerprint,
        byFingerprint.has(row.fingerprint) ? null : row,
      );
  }
  return saved
    .filter((r) => r.rootId === rootId && r.key.startsWith(start))
    .map((record) => {
      const exact = byPath.get(record.path);
      const candidate = exact || byFingerprint.get(record.copyFingerprint);
      const matched =
        !!candidate &&
        (!candidate.fingerprint ||
          candidate.fingerprint === record.copyFingerprint) &&
        (candidate.size == null || candidate.size === record.copySize);
      return {
        ...record,
        matched,
        path: matched ? candidate.path : record.path,
      };
    });
}

async function registration(record, rootId) {
  if (
    !rootId ||
    record?.rootId !== rootId ||
    !record.key?.startsWith(prefix(rootId))
  )
    throw changed();
  const saved = await db.get("meta", record.key);
  if (
    !saved ||
    saved.rootId !== rootId ||
    record.originalPath !== saved.originalPath ||
    saved.originalFingerprint !== record.originalFingerprint ||
    saved.copyFingerprint !== record.copyFingerprint
  )
    throw changed();
  return saved;
}
export async function forgetImportedOriginal(record) {
  const saved = await registration(record, record?.rootId);
  await db.delete("meta", saved.key);
  return true;
}

async function checkRoot(rootId, root) {
  const library =
    (await db.get("meta", "library-root:" + rootId)) ||
    (await db.get("meta", "local-library-root"));
  if (
    !library?.handle ||
    library.rootId !== rootId ||
    root.kind !== "directory" ||
    !(await root.isSameEntry(library.handle))
  )
    throw changed();
}
async function permitted(handle, mode) {
  if (
    !handle ||
    typeof handle.queryPermission !== "function" ||
    (await handle.queryPermission({ mode })) !== "granted"
  )
    throw permission();
}
async function verify(handle, expected, signal) {
  const file = await handle.getFile();
  if (!file.size || (await fingerprintFile(file, { signal })) !== expected)
    throw changed();
  return file;
}
async function unchanged(previous, handle, file) {
  if (handle.kind !== "file" || !(await previous.isSameEntry(handle)))
    throw changed();
  const current = await handle.getFile();
  if (current.size !== file.size || current.lastModified !== file.lastModified)
    throw changed();
}
async function removeSource(source, dir, signal) {
  // A directory entry can be swapped while getFile() is pending. Resolve
  // it again immediately before each attempt, even after NotSupportedError.
  async function checkEntry() {
    const current = await dir.getFileHandle(source.name);
    if (current.kind !== "file" || !(await source.isSameEntry(current)))
      throw changed();
  }
  if (typeof source.remove === "function") {
    if (dir) await checkEntry();
    signal?.throwIfAborted();
    try {
      await source.remove();
      return;
    } catch (error) {
      // Some browsers expose remove() only for origin-private files.
      // Never retry a denied or failed removal by name.
      if (error.name !== "NotSupportedError") throw error;
    }
  }
  if (!dir) throw new Error("Для удаления выберите папку с исходным файлом.");
  await checkEntry();
  signal?.throwIfAborted();
  await dir.removeEntry(source.name, { recursive: false });
}
async function checked(
  { rootId, root, record, handle, parent, signal },
  remove,
) {
  signal?.throwIfAborted();
  if (record?.matched !== true) throw changed();
  const saved = await registration(record, rootId);
  await checkRoot(rootId, root);
  const name = leaf(normalPath(saved.originalPath));
  const dir = parent || (!handle && saved.parent) || null;
  if (dir && dir.kind !== "directory") throw changed();
  const mode = remove ? "readwrite" : "read";
  await permitted(dir || handle || saved.handle, mode);
  const source = dir ? await dir.getFileHandle(name) : handle || saved.handle;
  if (source?.kind !== "file" || source.name !== name) throw changed();
  if (handle && dir && !(await source.isSameEntry(handle))) throw changed();
  // Re-selecting a file after a permissions prompt cannot redirect a
  // remembered handle to another same-named copy in a different folder.
  if (saved.handle && !(await source.isSameEntry(saved.handle)))
    throw changed();
  const copy = await copyAt(root, record.path);
  if (!(await external(root, source, copy))) throw blocked();
  const output = await verify(copy, saved.copyFingerprint, signal);
  const input = await verify(source, saved.originalFingerprint, signal);
  // Re-resolve both locations after the potentially long reads, including
  // the final child of a selected parent. Never issue a recursive removal.
  await checkRoot(rootId, root);
  await registration(record, rootId);
  await unchanged(copy, await copyAt(root, record.path), output);
  if (!(await external(root, source, copy))) throw blocked();
  await unchanged(source, dir ? await dir.getFileHandle(name) : source, input);
  signal?.throwIfAborted();
  if (!remove) return true;
  await removeSource(source, dir, signal);
  try {
    await db.delete("meta", saved.key);
  } catch {
    throw Object.assign(
      new Error("Файл удалён. Не удалось обновить список исходников."),
      { sourceRemoved: true },
    );
  }
  return true;
}
export async function validateImportedOriginal(options) {
  return withLibraryLock(options.root, () => checked(options, false));
}
export async function deleteImportedOriginal(options) {
  if (options.confirmed !== true)
    throw new Error("Подтвердите удаление исходного файла.");
  return withLibraryLock(options.root, () => checked(options, true));
}
