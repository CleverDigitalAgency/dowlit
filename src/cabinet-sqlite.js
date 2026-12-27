import { db } from "./db.js";
import { playableEdition, playableProgress } from "./audio-index.js";
import {
  getLibraryDirectoryById,
  isLibrarySystemPath,
  validateRelativePath,
} from "./local-files.js";
import { normalizeProgress, orderedTracks } from "./player-state.js";
import { readCatalog, writeManagedFile } from "./portable-store.js";

const filename = "library.sqlite";
const get = (key) => db.get("meta", key);
const skipped = { written: false };
const enabled = (config) =>
  !!(config?.options?.portable && config.revision && !config.blocked);
const lock = (name, mode, fn) =>
  globalThis.navigator?.locks
    ? navigator.locks.request(name, { mode }, fn)
    : fn();

async function records(prefix) {
  const rows = await db.prefix("meta", prefix);
  return new Map(rows.map((row) => [row.key.slice(prefix.length), row]));
}

// Export a narrow projection of the indexed folder. Never pass handles, cached
// responses, account keys, device IDs or other profile data to the worker.
async function collect(config) {
  const {
    rootId,
    libraryId,
    revision,
    options: { history: share },
  } = config;
  const [index, audio, reading] = await Promise.all([
    get("audio-index:" + rootId),
    records("progress:" + rootId + ":"),
    records("reading:" + rootId + ":"),
  ]);
  if (index?.rootId !== rootId) return null;
  const books = [],
    files = [],
    positions = [],
    bookmarks = [],
    history = [];
  for (const item of index.editions) {
    const edition = playableEdition(item);
    if (!edition) continue;
    const { id, title, author, version, narrator } = edition;
    const saved = playableProgress(edition, audio.get(id)?.state);
    const state = normalizeProgress(edition, saved);
    books.push([id, "audio", title, author, version, narrator || null]);
    orderedTracks(edition, state).forEach((track, i) => {
      files.push([
        validateRelativePath(track.path),
        id,
        track.size,
        track.id,
        i + 1,
        state.durations[track.id] ?? null,
      ]);
    });
    if (!saved) continue;
    positions.push([
      id,
      state.trackId,
      state.position,
      state.speed,
      null,
      null,
      null,
      state.updatedAt,
    ]);
    for (const mark of state.bookmarks) {
      bookmarks.push([
        id,
        mark.trackId,
        mark.position,
        mark.note,
        null,
        null,
        null,
        mark.createdAt,
      ]);
    }
    if (share) {
      for (const session of state.history) {
        for (const e of session.events) {
          history.push([
            id,
            session.startedAt,
            session.endedAt,
            e.kind,
            e.trackId,
            e.from,
            e.to,
            e.target ?? null,
          ]);
        }
      }
    }
  }
  // Each text format has its own pagination and progress, even if the shelf
  // groups the formats together on one cover.
  for (const file of index.files) {
    if (file.kind !== "text" && file.kind !== "archive") continue;
    if (isLibrarySystemPath(file.path)) continue;
    const path = validateRelativePath(file.path);
    const id = "text:" + path;
    const row = reading.get(path);
    books.push([
      id,
      "text",
      row?.title || file.title || path.split("/").at(-1),
      file.author,
      file.extension,
      null,
    ]);
    files.push([path, id, file.size, null, null, null]);
    if (!row) continue;
    positions.push([
      id,
      null,
      null,
      null,
      row.index ?? null,
      row.offset ?? null,
      row.progress ?? null,
      row.updatedAt ?? null,
    ]);
    for (const mark of row.bookmarks || []) {
      bookmarks.push([
        id,
        null,
        null,
        null,
        mark.index,
        mark.offset,
        mark.progress,
        mark.createdAt,
      ]);
    }
    if (share) {
      for (const date of row.history || []) {
        history.push([id, date, null, "read", null, null, null, null]);
      }
    }
  }
  return {
    library: [[libraryId, revision, Number(!!share)]],
    books,
    files,
    positions,
    bookmarks,
    history,
  };
}

async function serialize(rows) {
  const worker = new Worker(
    new URL("./cabinet-sql-worker.js", import.meta.url),
  );
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("Время создания SQLite истекло.")),
        120000,
      );
      worker.onmessage = ({ data }) =>
        data.error ? reject(new Error(data.error)) : resolve(data.bytes);
      worker.onerror = (event) =>
        reject(new Error(event.message || "Не удалось создать базу SQLite."));
      worker.postMessage(rows);
    });
  } finally {
    clearTimeout(timer);
    worker.terminate();
  }
}

// Inspect only the SQLite header. Never open a database from the folder as SQL.
// Respect unrelated files as well as snapshots from a newer version.
async function recognized(file) {
  if (file.size < 512 || file.size % 512) return false;
  const header = await file.slice(0, 72).arrayBuffer();
  const view = new DataView(header);
  return (
    new TextDecoder().decode(header.slice(0, 16)) === "SQLite format 3\0" &&
    // v1 has no narrator column. Both known versions are regenerated
    // from the current catalog without running SQL from the old file.
    [1, 2].includes(view.getUint32(60)) &&
    view.getUint32(68) === 0x44574c54
  ); // DWLT
}

async function replace(dir, bytes) {
  await writeManagedFile(dir, filename, bytes, async (previous) => {
    if (!(await recognized(previous)))
      throw new Error(
        "Незнакомый файл .dowlit/library.sqlite оставлен без изменений.",
      );
  });
}

export async function writeSnapshot(rootId) {
  if (!rootId) return skipped;
  return lock("dowlit-sqlite:" + rootId, "exclusive", async () => {
    const key = "audio-config:" + rootId;
    const config = await get(key);
    if (!enabled(config) || config.rootId !== rootId) return skipped;
    const rows = await collect(config);
    if (!rows) return skipped;
    const bytes = await serialize(rows);
    // Don't block a rescan or unlink while building the database. Re-check the
    // opt-in, folder and revision under their locks immediately before commit.
    return lock("dowlit-registry", "shared", () =>
      lock("dowlit-index:" + rootId, "shared", async () => {
        const current = await get(key);
        if (
          !enabled(current) ||
          current.libraryId !== config.libraryId ||
          current.revision !== config.revision ||
          current.scannedAt !== config.scannedAt ||
          current.options.history !== config.options.history
        )
          return skipped;
        const root = await getLibraryDirectoryById(rootId);
        if (!root) return skipped;
        const catalog = await readCatalog(root);
        if (
          catalog?.libraryId !== config.libraryId ||
          catalog.revision !== config.revision
        )
          throw new Error(
            "Каталог библиотеки изменён. Повторите сканирование.",
          );
        await replace(await root.getDirectoryHandle(".dowlit"), bytes);
        return { written: true };
      }),
    );
  });
}
