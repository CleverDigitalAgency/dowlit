// Apply the user's current download layout to the selected library only.
// The filename is never the identity of a track. Resolve every source through
// a verified download link or an exact entry in the book's own manifest.
import { db } from "./db.js";
import { buildFilePath, formatFilenameTemplate, isMp3 } from "./core.js";
import { scanFolder } from "./cabinet-catalog.js";
import {
  applyRenames,
  ensureParentDirectory,
  fileExtension,
  getLibraryRootId,
  pathExists,
  resolveFile,
  validateRelativePath,
  withLibraryLock,
} from "./local-files.js";
import { readMp3Chapter } from "./download-tags.js";
import { readOwnedManifest, recordManifestWrite } from "./manifest-paths.js";

const parent = (path) => path.split("/").slice(0, -1).join("/");
const fold = (path) => path.normalize("NFC").toLowerCase();
const missing = (error) => error.name === "NotFoundError";
const conflict = "Папка изменилась. Обновите файлы и проверьте план заново.";
const inProgress = "У этой книги есть незавершённые загрузки или распаковка.";
const mp3Output = (file, record) => {
  const format =
    record?.outputFormat ||
    file.outputFormat ||
    (record?.audioSource === "zip" && record.bitrate
      ? "mp3-" + record.bitrate
      : "");
  return isMp3(file.format) && /^mp3-(?:\d+|vbr)$/.test(format)
    ? format
    : file.format;
};

async function busyBooks(rootId) {
  const jobs = await db.all("jobs");
  return new Set(
    jobs
      .filter(
        (job) =>
          job.folderRootId === rootId &&
          (!["completed", "failed", "restricted", "cancelled"].includes(
            job.status,
          ) ||
            ["pending", "processing"].includes(job.postprocess?.status)),
      )
      .map((job) => String(job.bookId)),
  );
}

function unique(map, key, value) {
  if (map.has(key) && map.get(key) !== value)
    throw new Error(
      "Один файл привязан к нескольким копиям. Проверьте папку книги.",
    );
  map.set(key, value);
}

// Only trust paths *within* this book's directory, never arbitrary paths
// supplied by a portable manifest, and never guess a missing part's number.
async function readManifest(root, path, id) {
  let blob;
  try {
    blob = await (await resolveFile(root, path)).getFile();
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
  if (blob.size > 8 * 1024 * 1024)
    throw new Error("Слишком большой book.json.");
  const book = JSON.parse(await blob.text());
  if (
    book?.schemaVersion !== 1 ||
    String(book.id) !== id ||
    !book.title ||
    !Array.isArray(book.files)
  )
    throw new Error("Не удалось проверить book.json для этой книги.");
  return { book, path, blob };
}

async function discover(root, rootId, rows, signal) {
  const groups = new Map();
  function get(id) {
    if (!groups.has(id))
      groups.set(id, { id, records: [], candidates: new Set() });
    return groups.get(id);
  }
  for (const saved of await db.all("files")) {
    if (
      saved.localRootId !== rootId ||
      !saved.localPath ||
      saved.presence !== "present" ||
      !saved.fileKey ||
      !/^\d+$/.test(String(saved.bookId))
    )
      continue;
    const group = get(String(saved.bookId));
    group.records.push(saved);
    if (saved.format === "metadata") group.candidates.add(saved.localPath);
  }
  for (const row of rows) {
    if (!row.bookId || !/^\d+$/.test(String(row.bookId))) continue;
    const dir = parent(row.path);
    if (!dir) continue;
    const base = row.name === "cover.jpg" ? dir : parent(dir);
    if (base) get(String(row.bookId)).candidates.add(base + "/book.json");
  }
  for (const group of groups.values()) {
    signal?.throwIfAborted();
    try {
      for (const path of group.candidates) {
        const manifest = await readManifest(root, path, group.id);
        if (!manifest) continue;
        if (group.manifest)
          throw new Error("Найдено несколько папок одной книги.");
        group.manifest = manifest;
      }
    } catch (error) {
      group.conflict = error.message;
    }
  }
  return Array.from(groups.values()).filter(
    (g) => g.records.length || g.manifest,
  );
}

function sourcePaths(group, byPath) {
  const paths = new Map();
  const accounts = new Set(group.records.map((r) => r.accountId));
  if (accounts.size > 1)
    throw new Error("У книги несколько аккаунтов. Проверьте папку.");
  for (const record of group.records) {
    validateRelativePath(record.localPath);
    unique(paths, record.fileKey, record.localPath);
  }
  if (group.manifest) {
    const { path, book } = group.manifest;
    const base = parent(path);
    unique(paths, "metadata", path);
    const cover = base + "/cover.jpg";
    if (!paths.has("cover") && String(byPath.get(cover)?.bookId) === group.id)
      paths.set("cover", cover);
    for (const file of book.files) {
      if (
        file?.fragment ||
        !file?.key ||
        paths.has(file.key) ||
        typeof file.path !== "string"
      )
        continue;
      const format = mp3Output(file);
      if (
        parent(file.path) === base + "/" + format &&
        !/[\\/]/.test(format) &&
        String(byPath.get(file.path)?.bookId) === group.id
      )
        paths.set(file.key, validateRelativePath(file.path));
    }
  }
  return paths;
}

async function planBook(group, root, byPath, settings, signal) {
  const paths = sourcePaths(group, byPath);
  const accountId = group.records[0]?.accountId;
  const book =
    group.manifest?.book ||
    (accountId && (await db.get("books", accountId + ":" + group.id)));
  if (
    !book ||
    !book.title ||
    String(book.id) !== group.id ||
    !Array.isArray(book.files)
  )
    throw new Error(
      "Нет данных для нумерации. Обновите список форматов в ЛитРес.",
    );
  group.title = book.title;
  const files = new Map();
  for (const f of book.files)
    if (f?.key && !f.fragment) unique(files, f.key, f);
  const records = new Map(group.records.map((r) => [r.fileKey, r]));
  const options = { ...settings, destination: "folder" };
  const metadata = {
    key: "metadata",
    format: "metadata",
    filename: "book.json",
  };
  const newSidecar = buildFilePath(book, metadata, options);
  group.folder = parent(newSidecar);
  if (
    newSidecar !== paths.get("metadata") &&
    (await pathExists(root, newSidecar))
  )
    throw new Error("В выбранной папке уже есть другой book.json.");
  const mapping = new Map();
  for (const [key, from] of paths) {
    signal?.throwIfAborted();
    if (key === "metadata") continue;
    const row = byPath.get(from);
    const file =
      key === "cover"
        ? { key, format: "cover", filename: "cover.jpg" }
        : files.get(key);
    if (!file || !row || (row.bookId && String(row.bookId) !== group.id))
      throw new Error("Не удалось связать файл с книгой · " + from);
    const linked = records.get(key);
    const source = await (await resolveFile(root, from)).getFile();
    if (source.size !== row.size || source.lastModified !== row.lastModified)
      throw new Error(conflict);
    let chapter = linked?.chapter || file.chapter;
    if (isMp3(file.format) && !chapter)
      chapter = await readMp3Chapter(source, book, signal);
    const outputFormat = mp3Output(file, linked);
    // Track order and number are derived from the entire original tier,
    // even when only a subset of the tracks came from the better archive.
    const desired = buildFilePath(book, { ...file, chapter }, options);
    const mask = options.mp3Template ?? options.filenameTemplate;
    const name =
      outputFormat !== file.format && mask?.includes("{format}")
        ? formatFilenameTemplate(
            book,
            { ...file, chapter, format: outputFormat },
            mask,
          )
        : desired.split("/").at(-1);
    const to = validateRelativePath(
      outputFormat === file.format
        ? desired
        : group.folder + "/" + outputFormat + "/" + name,
    );
    if (fileExtension(from) !== fileExtension(to))
      throw new Error("Расширение файла изменится · " + from);
    mapping.set(key, {
      path: to,
      ...(chapter ? { chapter } : {}),
      ...(outputFormat !== file.format ? { outputFormat } : {}),
    });
    if (from === to) continue;
    group.items.push({
      from,
      to,
      localId: row.localId,
      changed: true,
      sourceSize: source.size,
      sourceLastModified: source.lastModified,
    });
  }
  // Move the manifest last. If a disk fills up or a user stops midway the
  // remaining original files still have their metadata beside them.
  if (![...mapping.keys()].some((key) => key !== "cover"))
    throw new Error("Не удалось найти файлы книги по сохранённым путям.");
  if (group.manifest) {
    const { path, blob } = group.manifest;
    const changed = book.files.some(
      (file) =>
        mapping.has(file.key) && mapping.get(file.key).path !== file.path,
    );
    if (group.items.length || path !== newSidecar) {
      group.items.push({
        from: path,
        to: newSidecar,
        sourceSize: blob.size,
        sourceLastModified: blob.lastModified,
        changed: true,
        manifest: true,
      });
      if (changed || group.items.length > 1) {
        const updated = {
          ...book,
          files: book.files.map((file) =>
            mapping.has(file.key)
              ? { ...file, ...mapping.get(file.key) }
              : file,
          ),
        };
        group.replacement = new Blob([JSON.stringify(updated, null, 2)], {
          type: "application/json",
        });
        const meta = records.get("metadata");
        if (meta?.key && (await readOwnedManifest(db, meta, blob)))
          group.owned = meta;
      }
    }
  }
}

export async function previewLibraryLayout(
  rootId,
  root,
  rows,
  settings,
  { signal, onProgress } = {},
) {
  const groups = await discover(root, rootId, rows, signal);
  const busy = await busyBooks(rootId);
  const byPath = new Map(rows.map((row) => [row.path, row]));
  const destinations = new Map(),
    folders = new Map(),
    sources = new Map();
  const reserve = (map, key, group, reason) => {
    const owner = map.get(key);
    if (owner) {
      owner.conflict = group.conflict = reason;
    } else map.set(key, group);
  };
  for (const [index, group] of groups.entries()) {
    signal?.throwIfAborted();
    group.rootId = rootId;
    group.title =
      group.manifest?.book.title ||
      group.records.find((f) => f.bookTitle)?.bookTitle ||
      "Книга " + group.id;
    group.items = [];
    if (busy.has(group.id)) group.conflict = inProgress;
    if (group.conflict) continue;
    try {
      await planBook(group, root, byPath, settings, signal);
      reserve(
        folders,
        fold(group.folder),
        group,
        "В эту папку попадают разные книги.",
      );
      for (const item of group.items) {
        signal?.throwIfAborted();
        reserve(sources, fold(item.from), group, "У файла несколько привязок.");
        reserve(
          destinations,
          fold(item.to),
          group,
          "У нескольких файлов совпадают новые имена.",
        );
        if (item.from !== item.to && (await pathExists(root, item.to)))
          group.conflict = "Этот путь уже занят · " + item.to;
      }
    } catch (error) {
      signal?.throwIfAborted();
      group.conflict = error.message;
    }
    onProgress?.({
      completed: index + 1,
      total: groups.length,
      path: group.title,
    });
  }
  return groups.map(
    ({ rootId, id, title, items, conflict, replacement, folder, owned }) => ({
      rootId,
      id,
      title,
      items,
      conflict,
      replacement,
      owned,
      folder,
    }),
  );
}

async function cleanFolders(root, moves) {
  const dirs = new Set();
  for (const { from } of moves) {
    const dir = parent(from);
    if (dir) dirs.add(dir);
  }
  // Never recurse: a user's notes, imported tracks and untracked cover art
  // keep their original directory even if the last managed file moved.
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      const { directory, name } = await ensureParentDirectory(root, dir);
      const folder = await directory.getDirectoryHandle(name);
      if (!(await folder.entries().next()).done) continue;
      if (
        folder.isSameEntry &&
        !(await folder.isSameEntry(await directory.getDirectoryHandle(name)))
      )
        continue;
      await directory.removeEntry(name);
    } catch {}
  }
}

// Search uses an independent path-based tag cache. Its values remain valid
// across a byte-for-byte move, but only for the reviewed source version.
async function moveCachedTags(rootId, items, renames, rows) {
  const prefix = "local-tags:" + rootId + ":";
  const tagKey = (path) => prefix + encodeURIComponent(path);
  const cached = await db.prefix("meta", prefix);
  if (!cached.length) return;
  const tags = new Map(cached.map((row) => [row.key, row]));
  const old = new Map(items.map((item) => [item.from, item]));
  const byPath = new Map(rows.map((row) => [row.path, row]));
  const remove = [],
    save = [];
  for (const { from, to } of renames) {
    const source = tags.get(tagKey(from)),
      item = old.get(from),
      row = byPath.get(to);
    if (tags.has(tagKey(to))) remove.push(tagKey(to));
    if (!source) continue;
    remove.push(source.key);
    if (
      row &&
      source.size === item.sourceSize &&
      source.lastModified === item.sourceLastModified &&
      row.size === item.sourceSize
    )
      save.push({ ...source, key: tagKey(to), lastModified: row.lastModified });
  }
  if (save.length || remove.length) await db.putMany("meta", save, remove);
}

export async function applyLibraryLayout(
  rootId,
  root,
  groups,
  { signal, onCheck, onProgress, onScan } = {},
) {
  if (
    !groups.length ||
    groups.some((g) => g.conflict || g.rootId !== rootId || !g.items.length) ||
    (getLibraryRootId(root) && getLibraryRootId(root) !== rootId)
  )
    throw new Error(conflict);
  const items = groups.flatMap((g) => g.items);
  const sidecars = new Map();
  for (const group of groups)
    if (group.replacement)
      sidecars.set(group.items.find((i) => i.manifest).from, group.replacement);
  return withLibraryLock(root, async () => {
    const pending = await busyBooks(rootId);
    if (groups.some((g) => pending.has(g.id))) throw new Error(inProgress);
    const result = await applyRenames(root, items, {
      alreadyLocked: true,
      sidecars,
      signal,
      onCheck,
      onProgress,
    });
    if (!result.renamed.length) return result;
    const ids = new Map(items.map((item) => [item.from, item.localId]));
    const renames = result.renamed.map((pair) => ({
      ...pair,
      localId: ids.get(pair.from),
    }));
    // After the first move, always publish the successful subset, including
    // when the user cancelled the rest. No intermediate scan can take the lock.
    try {
      const response = await chrome.runtime.sendMessage({
        action: "localFilesChanged",
        rootId,
        renames,
      });
      if (!response?.ok)
        throw Error(response?.error || "Не удалось обновить ссылки загрузок.");
      const moved = new Set(renames.map((move) => move.from));
      for (const group of groups) {
        if (!group.owned || !group.replacement) continue;
        const { from, to } = group.items.find((item) => item.manifest);
        if (from === to ? result.errors.length > 0 : !moved.has(from)) continue;
        await recordManifestWrite(
          db,
          { ...group.owned, localPath: to },
          await resolveFile(root, to),
          await group.replacement.arrayBuffer(),
        );
      }
    } catch (error) {
      result.errors.push({ path: root.name, message: error.message });
    }
    await cleanFolders(root, renames);
    try {
      result.scan = await scanFolder(rootId, root, {
        alreadyLocked: true,
        renames,
        organize: false,
        onProgress: onScan,
      });
      await moveCachedTags(rootId, items, renames, result.scan.rows);
    } catch (error) {
      result.errors.push({
        path: root.name,
        message: "Обновите список файлов. " + error.message,
      });
    }
    return result;
  });
}
