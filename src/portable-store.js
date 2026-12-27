import { validateRelativePath } from "./local-files.js";
import { normalizeProgress } from "./player-state.js";

const DIRECTORY = ".dowlit";
const MiB = 1024 ** 2;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const hash = /^[a-f0-9]{64}$/;
const check = (
  test,
  message = "Повреждён или не поддерживается формат .dowlit.",
) => {
  if (!test) throw new Error(message);
};
const matches = (re, value) => typeof value === "string" && re.test(value);
async function directory(root, path, create = false) {
  let dir = root;
  try {
    for (const name of [DIRECTORY, ...path])
      dir = await dir.getDirectoryHandle(name, { create });
    return dir;
  } catch (error) {
    if (!create && error.name === "NotFoundError") return null;
    throw error;
  }
}
async function readJSON(file, limit) {
  check(file.size <= limit, "Файл .dowlit слишком велик.");
  let parsed;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    throw new Error("Не удалось прочитать JSON из .dowlit.");
  }
  check(parsed?.schema === 1);
  return parsed;
}
// File System Access creates an empty directory entry before opening the
// temporary writable stream. After a failed first write that placeholder looks
// like a damaged database to subsequent reads. Only discard our own empty file.
export async function writeManagedFile(
  folder,
  name,
  data,
  acceptExisting,
  { requireExisting = false } = {},
) {
  let handle, created, stream;
  try {
    handle = await folder.getFileHandle(name);
  } catch (error) {
    if (requireExisting || error.name !== "NotFoundError") throw error;
    handle = await folder.getFileHandle(name, { create: true });
    created = await handle.getFile();
  }
  try {
    stream = await handle.createWritable({ mode: "exclusive" });
    if (created) {
      const current = await handle.getFile();
      check(
        !created.size &&
          !current.size &&
          current.lastModified === created.lastModified,
        "Файл .dowlit изменился во время создания. Повторите сканирование.",
      );
    } else if (acceptExisting) await acceptExisting(await handle.getFile());
    await stream.write(data);
    await stream.close();
  } catch (error) {
    await stream?.abort().catch(() => {});
    if (created && !created.size) {
      try {
        const candidate = await folder.getFileHandle(name);
        const current = await candidate.getFile();
        if (
          !current.size &&
          current.lastModified === created.lastModified &&
          (await handle.isSameEntry(candidate))
        )
          await folder.removeEntry(name);
      } catch {
        // The user may already have removed the file or disconnected the disk.
      }
    }
    throw error;
  }
}
async function writeJSON(folder, name, value, limit) {
  const blob = new Blob([JSON.stringify(value)], { type: "application/json" });
  check(blob.size <= limit, "Файл .dowlit слишком велик.");
  await writeManagedFile(folder, name, blob);
}
export async function readCatalog(root) {
  const dir = await directory(root, []);
  if (!dir) return null;
  let handle;
  try {
    handle = await dir.getFileHandle("catalog.json");
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
  const file = await handle.getFile();
  const {
    libraryId,
    files,
    absent = [],
    revision,
  } = await readJSON(file, 64 * MiB);
  check(
    matches(uuid, libraryId) &&
      matches(uuid, revision) &&
      Array.isArray(files) &&
      files.length <= 100000,
  );
  check(
    Array.isArray(absent) &&
      absent.length <= 5000 &&
      absent.every((f) => f?.kind === "audio"),
  );
  const tracks = new Set(),
    paths = new Set();
  for (const row of [...files, ...absent]) {
    validateRelativePath(row?.path);
    if (row.orderPath !== undefined) validateRelativePath(row.orderPath);
    check(!paths.has(row.path));
    paths.add(row.path);
    check(
      ["fileKey", "bookId", "format", "extension"].every(
        (k) => typeof row[k] === "string" && row[k].length <= 1024,
      ),
    );
    if (row.kind === "audio") {
      check(
        matches(hash, row.trackId) &&
          matches(hash, row.editionId) &&
          matches(hash, row.sample) &&
          matches(/^local:[a-f0-9]{64}$/, row.localBookId) &&
          !tracks.has(row.trackId),
      );
      check(
        ["album", "title", "artist"].every(
          (k) =>
            typeof row.tags?.[k] === "string" && row.tags[k].length <= 1024,
        ) &&
          Number.isSafeInteger(row.tags.track) &&
          Number.isSafeInteger(row.tags.disc),
      );
      tracks.add(row.trackId);
    } else check(row.trackId === undefined && row.editionId === undefined);
  }
  return { libraryId, files, absent, revision };
}
// A removable drive or network share may have been replaced since the
// last scan. Never export private bookmarks to another library. Files we
// generated have a small fixed header; avoid parsing the entire catalog on
// every page turn. Older or reformatted catalogs take the full validation path.
export async function verifyCatalog(root, config) {
  if (!config.revision) return;
  const dir = await directory(root, []);
  const message =
    "Каталог библиотеки изменился. Обновите полки перед переносом данных.";
  check(dir, message);
  const file = await (await dir.getFileHandle("catalog.json")).getFile();
  // Independent devices can legitimately advance the same catalog revision.
  const { libraryId } = config;
  const prefix = JSON.stringify({ schema: 1, libraryId }).slice(0, -1) + ",";
  if ((await file.slice(0, prefix.length).text()) === prefix) return;
  const catalog = await readCatalog(root);
  check(catalog?.libraryId === libraryId, message);
}

export async function persistCatalog(
  root,
  libraryId,
  { files, absent },
  previous,
) {
  if (
    previous &&
    JSON.stringify(previous.files) === JSON.stringify(files) &&
    JSON.stringify(previous.absent) === JSON.stringify(absent)
  )
    return previous.revision;
  const dir = await directory(root, [], true);
  const current = await readCatalog(root);
  check(
    previous?.revision === current?.revision,
    "Каталог изменён другим устройством. Повторите сканирование.",
  );
  const revision = crypto.randomUUID();
  await writeJSON(
    dir,
    "catalog.json",
    { schema: 1, libraryId, revision, files, absent },
    64 * MiB,
  );
  return revision;
}

// One writer per file. Vector clocks let offline copies advance independently:
// wall-clock time alone cannot tell a newer position from an independent one.
export function covers(a, b) {
  return Object.entries(b).every(([id, n]) => (a[id] || 0) >= n);
}
export function frontier(records) {
  return records.reduce((best, row) => {
    if (best.some((other) => covers(other.clock, row.clock))) return best;
    return [...best.filter((other) => !covers(row.clock, other.clock)), row];
  }, []);
}
export function tick(device, ...clocks) {
  const next = {};
  for (const clock of clocks)
    for (const [key, n] of Object.entries(clock || {}))
      next[key] = Math.max(next[key] || 0, n);
  next[device] = (next[device] || 0) + 1;
  return next;
}
const privateFields = ["history", "coverage", "completions", "completedAt"];
export function keepHistory(position, local) {
  const result = { ...position };
  for (const key of privateFields) {
    delete result[key];
    if (
      local &&
      (key === "history" || key === "completions" || local.run === position.run)
    )
      result[key] = local[key];
  }
  return result;
}
export async function readPositions(root, libraryId, edition) {
  check(matches(hash, edition.id));
  const dir = await directory(root, ["progress", edition.id]);
  if (!dir) return [];
  const result = [];
  let total = 0;
  for await (const [name, handle] of dir.entries()) {
    if (!name.endsWith(".json") || !uuid.test(name.slice(0, -5))) continue;
    const file = await handle.getFile();
    total += file.size;
    check(
      result.length < 128 && total <= 64 * MiB,
      "Слишком много данных прогресса у книги.",
    );
    const {
      libraryId: id,
      editionId,
      device,
      clock,
      state,
      history,
    } = await readJSON(file, 10 * MiB);
    check(
      id === libraryId &&
        editionId === edition.id &&
        device === name.slice(0, -5) &&
        clock?.[device] > 0,
    );
    check(
      Object.keys(clock).length <= 1024 &&
        Object.entries(clock).every(
          ([id, n]) =>
            uuid.test(id) && Number.isSafeInteger(n) && n > 0 && n < 1e14,
        ),
    );
    check(
      typeof history === "boolean" &&
        matches(hash, state?.trackId) &&
        Number.isFinite(state.position) &&
        state.position >= 0 &&
        state.position < 1e8,
    );
    result.push({ clock, state: normalizeProgress(edition, state), history });
  }
  return result;
}
export async function persistPosition(root, index, edition, record) {
  check(matches(hash, edition.id) && matches(uuid, index.device));
  await verifyCatalog(root, index);
  const dir = await directory(root, ["progress", edition.id], true);
  const history = index.options.history;
  const state = normalizeProgress(edition, record.state);
  await writeJSON(
    dir,
    index.device + ".json",
    {
      schema: 1,
      libraryId: index.libraryId,
      editionId: edition.id,
      device: index.device,
      clock: record.clock,
      state: history ? state : keepHistory(state),
      history,
    },
    10 * MiB,
  );
}
