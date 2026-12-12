import { writeManagedFile, verifyCatalog } from "./portable-store.js";
import { db } from "./db.js";
import { fileExtension, validateRelativePath } from "./local-files.js";

const id = (rootId, path = "") => "reading:" + rootId + ":" + path;
const get = (key) => db.get("meta", key);
const config = (rootId) => get("audio-config:" + rootId);
const put = (row) => db.put("meta", row);
const maxBytes = 1024 * 1024;
const maxFiles = 10000;
const readable = /\.(?:epub|(?:fb2|txt)(?:\.zip)?)$/i;
const warning =
  "Часть данных чтения не синхронизирована. Проверьте доступ и файлы в .dowlit/reading.";
const lock = (name, mode, fn) =>
  globalThis.navigator?.locks
    ? navigator.locks.request(name, { mode }, fn)
    : fn();
// Share the unlink/configuration locks with the player, including on late saves.
const coordinated = (rootId, fn) =>
  lock("dowlit-registry", "shared", () =>
    lock("dowlit-audio:" + rootId, "exclusive", async () => {
      const saved = await get("library-root:" + rootId);
      if (
        !saved?.handle &&
        (await get("local-library-root"))?.rootId !== rootId
      )
        throw new Error("Папка отключена.");
      return fn(await config(rootId));
    }),
  );
async function filename(path) {
  validateRelativePath(path);
  const data = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(path),
  );
  return (
    Array.from(new Uint8Array(data), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("") + ".json"
  );
}
function check(ok) {
  if (!ok) throw new Error(warning);
}
function stamp(value) {
  return (
    Number.isSafeInteger(value) && value >= 0 && value <= Date.now() + 86400000
  );
}
function locationOf(value) {
  check(
    Number.isSafeInteger(value?.index) &&
      value.index >= 0 &&
      value.index < 65000 &&
      Number.isFinite(value.offset) &&
      value.offset >= -8 &&
      value.offset <= 10 &&
      Number.isFinite(value.progress) &&
      value.progress >= 0 &&
      value.progress <= 1,
  );
  return { index: value.index, offset: value.offset, progress: value.progress };
}
function checked(value) {
  check(
    typeof value?.title === "string" &&
      value.title.length <= 1024 &&
      stamp(value.updatedAt),
  );
  check(Array.isArray(value.bookmarks) && value.bookmarks.length <= 4096);
  const bookmarks = value.bookmarks.map((mark) => {
    check(stamp(mark?.createdAt));
    return { ...locationOf(mark), createdAt: mark.createdAt };
  });
  if (value.history !== undefined)
    check(
      Array.isArray(value.history) &&
        value.history.length <= 100 &&
        value.history.every(stamp),
    );
  const readingId = value.readingId;
  if (readingId !== undefined)
    check(
      typeof readingId === "string" &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(readingId),
    );
  return {
    ...(readingId ? { readingId } : {}),
    ...locationOf(value),
    title: value.title,
    updatedAt: value.updatedAt,
    bookmarks,
    history: value.history || [],
  };
}
async function folder(root, create = false) {
  try {
    const base = await root.getDirectoryHandle(".dowlit", { create });
    return await base.getDirectoryHandle("reading", { create });
  } catch (error) {
    if (!create && error.name === "NotFoundError") return null;
    throw error;
  }
}
async function read(dir, name, libraryId, path) {
  if (!dir) return null;
  let file;
  try {
    file = await (await dir.getFileHandle(name)).getFile();
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
  check(file.size <= maxBytes);
  const data = JSON.parse(await file.text());
  check(
    data?.schema === 1 && data.libraryId === libraryId && data.path === path,
  );
  return checked(data);
}
async function write(root, name, libraryId, path, record, share) {
  const data = checked(record);
  if (!share) delete data.history;
  const blob = new Blob(
    [JSON.stringify({ ...data, schema: 1, libraryId, path })],
    { type: "application/json" },
  );
  check(blob.size <= maxBytes);
  const dir = await folder(root, true);
  await writeManagedFile(dir, name, blob);
}
async function exchange(rootId, root, path, cfg, local) {
  if (!cfg?.options?.portable) return { record: local };
  try {
    check(!cfg.blocked && typeof cfg.libraryId === "string" && !!cfg.libraryId);
    const name = await filename(path),
      share = !!cfg.options.history;
    const remote = await read(await folder(root), name, cfg.libraryId, path);
    if (!remote && !local) return {};
    const history = local?.history || [];
    const merged = share
      ? [...new Set([...history, ...(remote?.history || [])])]
          .sort((a, b) => b - a)
          .slice(0, 100)
      : history;
    // The entire bookmark list is a snapshot: a newer deletion must not
    // resurrect an old bookmark on the next scan.
    const newer = remote && (!local || remote.updatedAt > local.updatedAt);
    const record = {
      ...(newer ? remote : local),
      key: id(rootId, path),
      history: merged,
    };
    if (newer || JSON.stringify(merged) !== JSON.stringify(history))
      await put(record);
    if (
      !remote ||
      record.updatedAt > remote.updatedAt ||
      (share && JSON.stringify(merged) !== JSON.stringify(remote.history))
    ) {
      await verifyCatalog(root, cfg);
      await write(root, name, cfg.libraryId, path, record, share);
    }
    return { record };
  } catch {
    return { record: local, warning };
  }
}
export function loadReading(rootId, root, path) {
  return coordinated(rootId, async (cfg) =>
    exchange(rootId, root, path, cfg, await get(id(rootId, path))),
  );
}
export async function saveReading(rootId, root, path, value) {
  const key = id(rootId, path),
    record = { ...checked(value), key };
  const result = await coordinated(rootId, async (cfg) => {
    const previous = await get(key);
    if (previous?.updatedAt > record.updatedAt) return { record: previous };
    record.readingId = previous?.readingId || crypto.randomUUID();
    await put(record);
    return exchange(rootId, root, path, cfg, record);
  });
  globalThis.chrome?.runtime
    ?.sendMessage({ event: "readingChanged", rootId })
    .catch(() => {});
  return result;
}
// Only process the successful, non-cyclic moves from applyRenames. Each
// format keeps its own position. Old portable files can be backups on shared
// drives, so keep them intact. A stable ID lets the user rename back later.
export async function moveReading(rootId, root, renames) {
  const problems = [];
  for (const { from, to } of renames) {
    if (
      !readable.test(from) ||
      fileExtension(from) !== fileExtension(to) ||
      from === to
    )
      continue;
    try {
      validateRelativePath(from);
      validateRelativePath(to);
      await coordinated(rootId, async (cfg) => {
        const before = id(rootId, from),
          after = id(rootId, to);
        const source = await exchange(
          rootId,
          root,
          from,
          cfg,
          await get(before),
        );
        if (!source.record) {
          if (source.warning) throw Error(source.warning);
          return;
        }
        const record = checked(source.record);
        const previous = await get(after);
        const remote =
          cfg?.options?.portable && !cfg.blocked
            ? await read(
                await folder(root),
                await filename(to),
                cfg.libraryId,
                to,
              )
            : null;
        for (const target of [previous, remote]) {
          if (
            target &&
            (!record.readingId ||
              record.readingId !== target.readingId ||
              record.updatedAt < target.updatedAt)
          ) {
            throw Error(
              "Для нового пути уже есть данные чтения. Обе записи сохранены без изменений.",
            );
          }
        }
        record.key = after;
        record.readingId ||= crypto.randomUUID();
        await put(record);
        const result = await exchange(rootId, root, to, cfg, record);
        if (result.warning || source.warning)
          throw Error(result.warning || source.warning);
        await db.delete("meta", before);
      });
    } catch (error) {
      problems.push({ path: to, message: error.message || warning });
    }
  }
  return problems;
}
export async function syncReading(rootId, root, files) {
  const cfg = await config(rootId);
  if (!cfg?.options?.portable) return {};
  if (cfg.blocked) return { warning };
  const names = new Set(),
    prefix = id(rootId);
  const local = new Set(
    (await db.prefix("meta", prefix)).map((row) =>
      row.key.slice(prefix.length),
    ),
  );
  try {
    const dir = await folder(root);
    if (dir)
      for await (const [name, handle] of dir.entries()) {
        if (handle.kind !== "file" || !/^[0-9a-f]{64}\.json$/.test(name))
          continue;
        names.add(name);
        check(names.size <= maxFiles);
      }
  } catch {
    return { warning };
  }
  if (!names.size && !local.size) return {};
  let problem;
  for (const file of files) {
    const path = typeof file === "string" ? file : file.path;
    if (!readable.test(path)) continue;
    try {
      if (!local.has(path) && !names.has(await filename(path))) continue;
      const result = await loadReading(rootId, root, path);
      problem ||= result.warning;
    } catch {
      problem = warning;
    }
  }
  return { warning: problem };
}
