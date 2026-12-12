import { writeManagedFile, verifyCatalog } from "./portable-store.js";
import { db } from "./db.js";
import { fileExtension, validateRelativePath } from "./local-files.js";

const id = (rootId, path = "") => "reading:" + rootId + ":" + path;
const detached = (rootId, localId) =>
  "detached-reading:" + rootId + ":" + localId;
const inventory = (rootId) => get("file-identity:" + rootId);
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
async function filename(path, fingerprint = "") {
  validateRelativePath(path);
  const data = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(fingerprint ? path + "\0" + fingerprint : path),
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
  const fingerprint = value.fingerprint;
  if (fingerprint !== undefined)
    check(
      typeof fingerprint === "string" &&
        /^d1:\d{1,16}:[0-9a-f]{64}$/.test(fingerprint),
    );
  return {
    ...(fingerprint ? { fingerprint } : {}),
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
function owner(file) {
  return file?.localId
    ? {
        localId: file.localId,
        fingerprint: file.fingerprint || undefined,
        reused: !!file.reused,
      }
    : {};
}
async function exchange(rootId, root, path, cfg, local, file, staging = false) {
  if (!cfg?.options?.portable)
    return { record: local && file ? { ...local, ...owner(file) } : local };
  try {
    check(!cfg.blocked && typeof cfg.libraryId === "string" && !!cfg.libraryId);
    const share = !!cfg.options.history;
    const dir = await folder(root);
    let name = await filename(path);
    let remote = await read(dir, name, cfg.libraryId, path);
    const sameReading =
      local?.readingId && remote?.readingId === local.readingId;
    // Path-based snapshots outlive a move. If the name is reused by a
    // different book, leave the backup untouched. Both profiles can derive
    // the alternate filename without sharing browser-local IDs.
    const mismatch =
      remote?.fingerprint && remote.fingerprint !== file?.fingerprint;
    if (file?.fingerprint && !sameReading && (!remote || mismatch)) {
      const alternate = await filename(path, file.fingerprint);
      const other = await read(dir, alternate, cfg.libraryId, path);
      if (other || mismatch) {
        check(!other || other.fingerprint === file.fingerprint);
        name = alternate;
        remote = other;
      }
    } else if (remote && !sameReading) check(!file?.reused);
    if (!remote && !local) return {};
    if (remote?.readingId && local?.readingId)
      check(remote.readingId === local.readingId);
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
      ...owner(file),
      key: id(rootId, path),
      history: merged,
    };
    if (staging) return { record };
    if (newer || JSON.stringify(merged) !== JSON.stringify(history))
      await put(record);
    if (
      !remote ||
      (record.fingerprint && record.fingerprint !== remote.fingerprint) ||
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
export function loadReading(rootId, root, path, { snapshot, scanned } = {}) {
  return coordinated(rootId, async (cfg) => {
    const catalog = scanned?.localId ? null : await inventory(rootId);
    const file = catalog
      ? catalog.files.find((item) => item.path === path)
      : scanned;
    // A filesystem change can precede the next automatic scan. Do not open
    // the replacement with the former owner's position or save token.
    if (
      catalog &&
      snapshot &&
      (!file ||
        snapshot.size !== file.size ||
        snapshot.lastModified !== file.lastModified)
    )
      throw new Error("Файл изменился. Обновите папку и откройте книгу снова.");
    if (catalog && !file) return {};
    const result = await exchange(
      rootId,
      root,
      path,
      cfg,
      await get(id(rootId, path)),
      file,
    );
    return { ...result, localId: file?.localId };
  });
}
export async function saveReading(rootId, root, path, value) {
  const record = checked(value);
  const localId = value.localId;
  const result = await coordinated(rootId, async (cfg) => {
    // A reader tab can stay open during a move or replacement. The original
    // file's identity, not the original tab URL, owns every subsequent save.
    let key = id(rootId, path);
    let previous = await get(key);
    let file = previous;
    let missing = false;
    if (!localId || localId !== previous?.localId) {
      const catalog = await inventory(rootId);
      if (!catalog && localId)
        throw new Error("Книга больше не найдена в этой папке.");
      if (catalog) {
        file = catalog.files.find((item) =>
          localId ? item.localId === localId : item.path === path,
        );
        if (!file && localId) {
          file = catalog.missing.find((item) => item.localId === localId);
          missing = true;
        }
        if (!file) throw new Error("Книга больше не найдена в этой папке.");
        path = file.path;
        key = missing ? detached(rootId, file.localId) : id(rootId, path);
        previous = await get(key);
      }
    }
    if (previous?.updatedAt > record.updatedAt) return { record: previous };
    if (
      record.readingId &&
      previous?.readingId &&
      previous.readingId !== record.readingId
    )
      return { record: previous, warning };
    Object.assign(record, owner(file), {
      key,
      readingId: previous?.readingId || record.readingId || crypto.randomUUID(),
    });
    await put(record);
    return missing
      ? { record }
      : exchange(rootId, root, path, cfg, record, file);
  });
  globalThis.chrome?.runtime
    ?.sendMessage({ event: "readingChanged", rootId })
    .catch(() => {});
  return result;
}
// Publish ownership, moves, swaps and detachments in a single transaction.
// An absent book keeps a private record until an unambiguous match returns.
// Read the last portable snapshot before committing. syncReading publishes the
// new paths afterwards, leaving the old snapshots intact as backups.
export async function commitFileIdentities(
  rootId,
  root,
  previous,
  next,
  signal,
) {
  const byPath = new Map(next.files.map((file) => [file.path, file]));
  const live = new Set(next.files.map((file) => file.localId));
  const moved = previous.files.filter(
    (before) =>
      readable.test(before.path) &&
      (before.localId !== byPath.get(before.path)?.localId ||
        before.fingerprint !== byPath.get(before.path)?.fingerprint),
  );
  const restored = previous.missing.filter(
    (before) => readable.test(before.path) && live.has(before.localId),
  );
  const oldPaths = new Set(moved.map((file) => file.path));
  const oldIds = new Set([...moved, ...restored].map((file) => file.localId));
  return coordinated(rootId, async (cfg) => {
    const sources = new Map();
    const remove = [];
    const writes = [next];
    let problem;
    for (const file of [...moved, ...restored]) {
      signal?.throwIfAborted();
      const key =
        file.missingSince !== undefined
          ? detached(rootId, file.localId)
          : id(rootId, file.path);
      let record = await get(key);
      if (file.missingSince === undefined && cfg?.options?.portable) {
        const result = await exchange(
          rootId,
          root,
          file.path,
          cfg,
          record,
          file,
          true,
        );
        record = result.record;
        problem ||= result.warning;
      }
      if (!record) continue;
      remove.push(key);
      if (live.has(file.localId)) sources.set(file.localId, record);
      else
        writes.push({
          ...record,
          ...owner(file),
          key: detached(rootId, file.localId),
        });
    }
    for (const file of next.files) {
      if (!oldIds.has(file.localId)) continue;
      signal?.throwIfAborted();
      const key = id(rootId, file.path);
      let record = sources.get(file.localId);
      const target = oldPaths.has(file.path) ? null : await get(key);
      if (target) {
        if (
          target.localId === file.localId ||
          (target.readingId && target.readingId === record?.readingId)
        ) {
          if (!record || target.updatedAt > record.updatedAt) record = target;
        } else {
          // An unrelated, pre-index reading must also survive a collision.
          writes.push({
            ...target,
            key: detached(rootId, crypto.randomUUID()),
          });
          remove.push(key);
          problem =
            "У нового пути уже была другая запись чтения. Она сохранена отдельно.";
        }
      }
      if (record)
        writes.push({
          ...record,
          ...owner(file),
          key,
          readingId: record.readingId || crypto.randomUUID(),
        });
    }
    signal?.throwIfAborted();
    await db.putMany("meta", writes, remove);
    return problem;
  });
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
        if (source.record.localId) record.localId = source.record.localId;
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
  const indexed = await inventory(rootId);
  const owners = new Map(indexed?.files.map((file) => [file.path, file]));
  let problem;
  for (const file of files) {
    const path = typeof file === "string" ? file : file.path;
    if (!readable.test(path)) continue;
    try {
      const current = owners.get(path);
      if (
        !local.has(path) &&
        !names.has(await filename(path)) &&
        (!current?.fingerprint ||
          !names.has(await filename(path, current.fingerprint)))
      )
        continue;
      const result = await loadReading(rootId, root, path, {
        scanned: current,
      });
      problem ||= result.warning;
    } catch {
      problem = warning;
    }
  }
  return { warning: problem };
}
