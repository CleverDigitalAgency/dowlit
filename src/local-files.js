import { db } from "./db.js";
import { readMetadata, writeMetadata } from "./metadata.js";
import { isLibrarySystemPath } from "./metadata-common.js";
export { isLibrarySystemPath };

const ROOT_KEY = "local-library-root";
const rootIdentifiers = new WeakMap();
const INTERNAL = new Set([".dowlit-backups", ".dowlit-temp", ".dowlit"]);
const encoder = new TextEncoder();
const forbidden = /[<>:"\\|?*\x00-\x1f\x7f]/;
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const tokens = new Set([
  "author",
  "title",
  "album",
  "series",
  "seriesIndex",
  "track",
  "filename",
  "ext",
  "format",
  "bookId",
  "year",
  "narrator",
  "composer",
]);
const stop = (signal) => {
  if (signal?.aborted)
    throw signal.reason || new DOMException("Операция отменена", "AbortError");
};
const uuid = () => globalThis.crypto.randomUUID();
const folded = (path) => path.normalize("NFC").toLocaleLowerCase("en-US");
const isMissing = (error) => error?.name === "NotFoundError";

// A volume may enumerate a name in a different Unicode form after writing.
// Preserve exact names on volumes that can store both forms independently.
export function resolveSpelling(paths) {
  const exact = new Set(paths);
  const unique = new Map();
  for (const path of exact) {
    if (typeof path !== "string") continue;
    const key = path.normalize("NFC");
    unique.set(key, unique.has(key) ? null : path);
  }
  return (path) =>
    typeof path !== "string" || exact.has(path)
      ? path
      : (unique.get(path.normalize("NFC")) ?? path);
}

// Accept changes of spelling only when unambiguous in both directions.
export function matchPaths(requested, resolve) {
  const reverse = resolveSpelling(requested);
  return (path) => {
    const actual = resolve(path);
    return actual === path || reverse(actual) === path ? actual : path;
  };
}

export function validateRelativePath(path, { allowEmpty = false } = {}) {
  if (typeof path !== "string" || (!path && !allowEmpty))
    throw new Error("Укажите путь внутри выбранной папки");
  if (!path && allowEmpty) return "";
  if (
    path.startsWith("/") ||
    path.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(path)
  )
    throw new Error("Допустим только относительный путь внутри библиотеки");
  const parts = path.split("/");
  for (const part of parts) {
    if (
      !part ||
      part === "." ||
      part === ".." ||
      forbidden.test(part) ||
      /[. ]$/.test(part) ||
      reserved.test(part)
    )
      throw new Error(`Недопустимое имя в пути: ${part || "(пусто)"}`);
    if (INTERNAL.has(part.toLowerCase()))
      throw new Error("Служебные папки dowlit защищены от изменений");
    if (encoder.encode(part).length > 255)
      throw new Error("Слишком длинное имя файла или папки");
  }
  if (parts.length > 40 || encoder.encode(path).length > 3000)
    throw new Error("Слишком длинный путь");
  return parts.join("/");
}

export async function ensureParentDirectory(
  root,
  path,
  { create = false } = {},
) {
  const parts = validateRelativePath(path).split("/");
  const name = parts.pop();
  let directory = root;
  for (const part of parts)
    directory = await directory.getDirectoryHandle(part, { create });
  return { directory, name };
}
export async function resolveFile(root, path) {
  const { directory, name } = await ensureParentDirectory(root, path);
  return directory.getFileHandle(name);
}
export async function pathExists(root, path) {
  const parts = validateRelativePath(path).split("/");
  let dir = root;
  try {
    for (let i = 0; i < parts.length - 1; i++)
      dir = await dir.getDirectoryHandle(parts[i]);
    try {
      await dir.getFileHandle(parts.at(-1));
      return true;
    } catch (error) {
      if (error?.name === "TypeMismatchError") return true;
      if (!isMissing(error)) throw error;
    }
    try {
      await dir.getDirectoryHandle(parts.at(-1));
      return true;
    } catch (error) {
      if (error?.name === "TypeMismatchError") return true;
      if (!isMissing(error)) throw error;
    }
    return false;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

export function getLibraryRootId(handle) {
  return rootIdentifiers.get(handle) || null;
}
const savedLibraryDirectories = () =>
  db.prefix ? db.prefix("meta", "library-root:") : db.all("meta");

export async function chooseLibraryDirectory({ activate = true } = {}) {
  if (typeof globalThis.showDirectoryPicker !== "function")
    throw new Error(
      "Выбор папки поддерживается в настольном Chrome или Edge. Откройте расширение в поддерживаемом браузере.",
    );
  // Must be the first asynchronous operation after the user's click.
  const handle = await globalThis.showDirectoryPicker({
    mode: "readwrite",
    id: "dowlit-library",
  });
  await registryAccess(() => registerDirectory(handle, activate));
  if (globalThis.chrome?.runtime?.id && typeof window !== "undefined") {
    const { attachProfile, savePortable } =
      await import("./portable-client.js");
    const rootId = getLibraryRootId(handle);
    await attachProfile(rootId);
    await savePortable(rootId);
  }
  return handle;
}
function registryAccess(fn) {
  return globalThis.navigator?.locks
    ? navigator.locks.request("dowlit-registry", { mode: "shared" }, fn)
    : fn();
}
async function registerDirectory(handle, activate) {
  const previous = await db.get("meta", ROOT_KEY);
  let same = false;
  try {
    same = !!previous?.handle && (await handle.isSameEntry(previous.handle));
  } catch {}
  let knownRootId = same ? previous.rootId : null;
  if (!same) {
    for (const saved of await savedLibraryDirectories()) {
      if (
        !saved.key.startsWith("library-root:") ||
        !saved.rootId ||
        !saved.handle
      )
        continue;
      try {
        if (await handle.isSameEntry(saved.handle)) {
          knownRootId = saved.rootId;
          break;
        }
      } catch {}
    }
  }
  const rootId = knownRootId || uuid();
  rootIdentifiers.set(handle, rootId);
  if (previous?.handle && previous.rootId)
    await db.put("meta", {
      ...previous,
      key: `library-root:${previous.rootId}`,
    });
  await db.put("meta", {
    key: `library-root:${rootId}`,
    handle,
    name: handle.name,
    rootId,
  });
  if (activate)
    await db.put("meta", { key: ROOT_KEY, handle, name: handle.name, rootId });
  return handle;
}
export async function getLibraryDirectory({ requestPermission = false } = {}) {
  const saved = await db.get("meta", ROOT_KEY);
  return restoreLibraryDirectory(saved, { requestPermission });
}
export async function getLibraryDirectoryById(
  rootId,
  { requestPermission = false } = {},
) {
  if (!rootId || typeof rootId !== "string") return null;
  let saved = await db.get("meta", `library-root:${rootId}`);
  if (!saved) {
    const current = await db.get("meta", ROOT_KEY);
    if (current?.rootId === rootId) saved = current;
  }
  return restoreLibraryDirectory(saved, { requestPermission });
}
export async function listLibraryDirectories() {
  return registryAccess(listDirectories);
}
async function listDirectories() {
  const saved = await savedLibraryDirectories();
  const current = await db.get("meta", ROOT_KEY);
  if (current?.handle) {
    const rootId = current.rootId || uuid();
    rootIdentifiers.set(current.handle, rootId);
    if (!current.rootId) await db.put("meta", { ...current, rootId });
    if (!saved.some((entry) => entry.rootId === rootId)) {
      const entry = { ...current, key: `library-root:${rootId}`, rootId };
      await db.put("meta", entry);
      saved.push(entry);
    }
  }
  return saved
    .filter(
      (row) => row.key.startsWith("library-root:") && row.rootId && row.handle,
    )
    .map(({ rootId, name, handle }) => ({ rootId, name: name || handle.name }))
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name) || a.rootId.localeCompare(b.rootId),
    );
}
export async function selectLibraryDirectory(
  rootId,
  { requestPermission = false } = {},
) {
  return registryAccess(async () => {
    const handle = await getLibraryDirectoryById(rootId, { requestPermission });
    if (!handle) return null;
    await db.put("meta", {
      key: ROOT_KEY,
      handle,
      name: handle.name,
      rootId: getLibraryRootId(handle),
    });
    return handle;
  });
}
async function restoreLibraryDirectory(saved, { requestPermission }) {
  if (!saved?.handle) return null;
  const handle = saved.handle;
  const rootId = saved.rootId || uuid();
  rootIdentifiers.set(handle, rootId);
  if (!saved.rootId) await db.put("meta", { ...saved, rootId });
  if (!saved.rootId)
    await db.put("meta", { ...saved, key: `library-root:${rootId}`, rootId });
  let permission = await handle.queryPermission({ mode: "readwrite" });
  if (permission !== "granted" && requestPermission)
    permission = await handle.requestPermission({ mode: "readwrite" });
  if (permission !== "granted")
    throw Object.assign(
      new Error(
        "Подтвердите доступ к папке библиотеки кнопкой «Разрешить доступ» или выберите папку заново.",
      ),
      { code: "FOLDER_PERMISSION" },
    );
  return handle;
}

export function fileExtension(name) {
  return (
    /\.(fb2\.zip|txt\.zip|rtf\.zip|mobi\.prc|a[46]\.pdf)$/i
      .exec(name)?.[1]
      ?.toLowerCase() ||
    /\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ||
    ""
  );
}
export function fileKind(extension) {
  if (
    ["mp3", "m4b", "m4a", "mp4", "aac", "flac", "ogg", "opus", "wav"].includes(
      extension,
    )
  )
    return "audio";
  if (extension === "zip" || extension.endsWith(".zip")) return "archive";
  if (
    [
      "epub",
      "fb2",
      "fb3",
      "pdf",
      "a4.pdf",
      "a6.pdf",
      "mobi",
      "mobi.prc",
      "prc",
      "azw",
      "azw3",
      "djvu",
      "txt",
      "rtf",
      "doc",
      "docx",
    ].includes(extension)
  )
    return "text";
  return "other";
}
const asList = (value) => (Array.isArray(value) ? value : [value]);
const cleanText = (value) => (typeof value === "string" ? value.trim() : "");
const creditName = (value) =>
  cleanText(value) || cleanText(value?.full_name) || cleanText(value?.name);

function sidecarMetadata(raw, inherited) {
  const book = raw?.book ?? raw?.payload?.data ?? raw;
  if (!book || typeof book !== "object" || Array.isArray(book))
    return inherited;
  const id = String(book.id || book.bookId || "");
  const bookId = /^\d+$/.test(id) ? id : inherited.bookId;
  const base = inherited.bookId && bookId !== inherited.bookId ? {} : inherited;
  const people = (value, roles, fallback) => {
    const credits =
      value ??
      asList(book.persons).filter((person) => roles.includes(person?.role));
    if (value == null && !credits.length) return fallback;
    return [...new Set(asList(credits).map(creditName).filter(Boolean))].join(
      ", ",
    );
  };
  // Download templates use the first series. Keep the index paired with it.
  const series = asList(book.series).find(creditName);
  const order =
    series?.order ??
    series?.art_order ??
    series?.index ??
    book.seriesIndex ??
    book.series_index;
  return {
    bookId,
    title: typeof book.title === "string" ? book.title : base.title,
    author: people(book.authors ?? book.author, ["author"], base.author),
    narrator: people(
      book.narrators ?? book.narrator ?? book.readers ?? book.reader,
      ["reader", "narrator"],
      base.narrator || "",
    ),
    series: book.series == null ? base.series || "" : creditName(series),
    seriesIndex:
      order == null && book.series == null
        ? base.seriesIndex || ""
        : Number.isFinite(order)
          ? String(order)
          : cleanText(order),
  };
}

export async function scanDirectory(
  root,
  { onProgress, signal, maxDepth = 32, maxFiles = 50000 } = {},
) {
  const rows = [];
  let visited = 0;
  async function walk(dir, path, inherited, depth, manifestBase) {
    stop(signal);
    if (depth > maxDepth)
      throw new Error(`Слишком глубокая структура папок: ${path}`);
    const entries = [];
    for await (const pair of dir.entries()) {
      stop(signal);
      if (INTERNAL.has(pair[0].toLowerCase()) || isLibrarySystemPath(pair[0]))
        continue;
      if (++visited > maxFiles * 2)
        throw new Error(
          "В библиотеке слишком много записей для одного сканирования",
        );
      entries.push(pair);
    }
    entries.sort(([a], [b]) => a.localeCompare(b));
    let meta = inherited;
    const metadata = entries.find(
      ([name, h]) => name === "book.json" && h.kind === "file",
    );
    if (metadata) {
      manifestBase = path;
      try {
        const file = await metadata[1].getFile();
        if (file.size <= 1024 * 1024) {
          meta = sidecarMetadata(JSON.parse(await file.text()), inherited);
        }
      } catch (error) {
        if (error?.name === "NotAllowedError") throw error;
      }
    }
    const pathId = /\[(\d+)\]/.exec(path)?.[1];
    if (!meta.bookId && pathId) meta = { ...meta, bookId: pathId };
    for (const [name, handle] of entries) {
      stop(signal);
      const current = path ? `${path}/${name}` : name;
      if (handle.kind === "directory") {
        await walk(handle, current, meta, depth + 1, manifestBase);
        continue;
      }
      if (
        name === "book.json" ||
        /\.(?:part|crdownload|dowlit\.json|part\.json)$/i.test(name)
      )
        continue;
      const file = await handle.getFile();
      const extension = fileExtension(name);
      rows.push({
        id: current,
        path: current,
        name,
        size: file.size,
        lastModified: file.lastModified,
        extension,
        kind: fileKind(extension),
        ...meta,
        ...(manifestBase !== undefined ? { manifestBase } : {}),
        bookId: meta.bookId || /\[(\d+)\]/.exec(name)?.[1],
        handle,
        relativeDirectory: path,
      });
      if (rows.length > maxFiles)
        throw new Error(
          `Превышен предел ${maxFiles} файлов за одно сканирование`,
        );
      onProgress?.({ count: rows.length, path: current });
    }
  }
  await walk(root, "", {}, 0);
  return rows;
}

function segment(value, maxBytes = 240) {
  let clean =
    String(value ?? "")
      .normalize("NFC")
      .replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "_")
      .replace(/\s+/g, " ")
      .replace(/^[. ]+|[. ]+$/g, "") || "_";
  let output = "";
  for (const char of clean) {
    if (encoder.encode(output + char).length > maxBytes) break;
    output += char;
  }
  if (reserved.test(output)) output = "_" + output;
  return output.replace(/[. ]+$/g, "") || "_";
}
export function renderNameTemplate(template, values = {}) {
  if (typeof template !== "string" || !template.trim())
    throw new Error("Введите маску имени");
  if (
    /^[\\/]|[\\\x00-\x1f\x7f]/.test(template) ||
    template.split("/").some((p) => p === "." || p === ".." || !p)
  )
    throw new Error("Маска должна задавать безопасный относительный путь");
  if (/[{}]/.test(template.replace(/\{[^{}]+\}/g, "")))
    throw new Error("Проверьте фигурные скобки в маске");
  const rendered = template.replace(/\{([^{}]+)\}/g, (_match, token) => {
    const [name, padding, extra] = token.split(":");
    if (
      !tokens.has(name) ||
      extra ||
      (padding && (name !== "track" || !/^0?[1-6]$/.test(padding)))
    )
      throw new Error(`Неизвестное поле маски: {${token}}`);
    let value = values[name] ?? "";
    if (padding) {
      const track = /^\d+/.exec(String(value))?.[0] || "";
      value = track ? track.padStart(Number(padding), "0") : "";
    }
    return segment(value);
  });
  return validateRelativePath(
    rendered
      .split("/")
      .map((part) => segment(part))
      .join("/"),
  );
}
export function previewRenames(rows, template, overrides = {}) {
  const plan = rows.map((row) => {
    const fields = row.tags?.fields || {};
    const extension = row.extension || fileExtension(row.name);
    const filename = extension
      ? row.name.slice(0, -extension.length - 1)
      : row.name;
    const values = {
      author: fields.artist || fields.albumArtist || row.author || "",
      title: fields.title || row.title || filename,
      album: fields.album || row.title || "",
      series: fields.series || row.series || "",
      seriesIndex: fields.seriesIndex || row.seriesIndex || "",
      track: fields.track || "",
      filename,
      ext: extension,
      format: extension,
      bookId: row.bookId || "",
      year: fields.year || "",
      narrator: fields.narrator || row.narrator || "",
      composer: fields.composer || "",
      ...row.bookFields,
      ...overrides,
    };
    try {
      let name = renderNameTemplate(template, values);
      if (
        extension &&
        !name.toLowerCase().endsWith("." + extension.toLowerCase())
      )
        name += "." + extension;
      const to = validateRelativePath(
        template.includes("/")
          ? name
          : [row.relativeDirectory, name].filter(Boolean).join("/"),
      );
      return {
        id: row.id,
        from: row.path,
        to,
        changed: to !== row.path,
        sourceSize: row.size,
        sourceLastModified: row.lastModified,
      };
    } catch (error) {
      return {
        id: row.id,
        from: row.path,
        to: row.path,
        changed: false,
        conflict: error.message,
      };
    }
  });
  const sources = new Set(plan.map((item) => folded(item.from)));
  const destinations = new Map();
  for (const item of plan) {
    const key = folded(item.to);
    if (item.changed && sources.has(key))
      item.conflict =
        "Целевое имя занято исходным файлом; циклические и перестановочные переименования не поддерживаются";
    if (destinations.has(key)) {
      item.conflict = "Несколько файлов получат одинаковое имя";
      destinations.get(key).conflict = item.conflict;
    } else destinations.set(key, item);
  }
  return plan;
}

async function writeBlob(handle, blob, signal, beforeClose) {
  stop(signal);
  const stream = await handle.createWritable({
    keepExistingData: false,
    mode: "exclusive",
  });
  const reader = blob.stream().getReader();
  let count = 0;
  try {
    while (true) {
      stop(signal);
      const { value, done } = await reader.read();
      if (done) break;
      count += value.byteLength;
      await stream.write(value);
    }
    stop(signal);
    if (count !== blob.size)
      throw new Error("Источник изменился или прочитан не полностью");
    if (beforeClose) await beforeClose();
    stop(signal);
    await stream.close();
    if ((await handle.getFile()).size !== blob.size)
      throw new Error("Проверка размера записанного файла не пройдена");
  } catch (error) {
    await stream.abort().catch(() => {});
    throw error;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function freshFile(root, path) {
  if (await pathExists(root, path))
    throw new Error(`Файл или папка уже существует: ${path}`);
  const { directory, name } = await ensureParentDirectory(root, path, {
    create: true,
  });
  const handle = await directory.getFileHandle(name, { create: true });
  if ((await handle.getFile()).size !== 0)
    throw new Error(`Целевой файл появился во время операции: ${path}`);
  return handle;
}
export async function removePath(root, path, handle, snapshot, signal) {
  const { directory, name } = await ensureParentDirectory(root, path);
  if (snapshot) await unchanged(root, path, handle, snapshot);
  stop(signal);
  await directory.removeEntry(name);
}
export async function backupFile(
  root,
  path,
  file,
  signal,
  operationId = `${new Date().toISOString().replace(/[:.]/g, "-")}_${uuid()}`,
) {
  const backups = await root.getDirectoryHandle(".dowlit-backups", {
    create: true,
  });
  const operation = await backups.getDirectoryHandle(operationId, {
    create: true,
  });
  const originals = await operation.getDirectoryHandle("originals", {
    create: true,
  });
  const target = await freshFile(originals, path);
  const empty = await target.getFile();
  if (empty.size) throw new Error("Целевой файл резервной копии уже занят");
  try {
    await writeBlob(target, file, signal, () =>
      unchanged(originals, path, target, empty),
    );
  } catch (error) {
    // A cancelled first copy must never look like a recoverable original.
    await removePath(originals, path, target, empty).catch(() => {});
    throw error;
  }
  return {
    path: `.dowlit-backups/${operationId}/originals/${path}`,
    operation,
    operationId,
  };
}
const localLocks = new Map();
export async function withLibraryLock(root, action) {
  const key = rootIdentifiers.get(root) || root.name || "library";
  const previous = localLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => {
    release = resolve;
  });
  localLocks.set(key, next);
  await previous;
  try {
    if (globalThis.navigator?.locks)
      return await navigator.locks.request(`dowlit-files:${key}`, action);
    return await action();
  } finally {
    release();
    if (localLocks.get(key) === next) localLocks.delete(key);
  }
}
export async function writeFileSafely(
  root,
  path,
  blob,
  {
    backup = true,
    overwrite = true,
    signal,
    alreadyLocked = false,
    expected,
  } = {},
) {
  validateRelativePath(path);
  const action = async () => {
    stop(signal);
    let existing = null,
      handle,
      backupInfo;
    const present = await pathExists(root, path);
    if (expected) await unchanged(root, path, expected.handle, expected.file);
    if (present && !overwrite) throw new Error(`Файл уже существует: ${path}`);
    if (present) {
      handle = await resolveFile(root, path);
      existing = await handle.getFile();
    }
    if (existing && backup)
      backupInfo = await backupFile(root, path, existing, signal);
    if (!handle) handle = await freshFile(root, path);
    const empty = existing ? null : await handle.getFile();
    if (empty?.size) throw new Error("Файл уже существует: " + path);
    try {
      if (existing) {
        const current = await handle.getFile();
        if (
          current.size !== existing.size ||
          current.lastModified !== existing.lastModified
        )
          throw new Error(
            "Файл изменился после создания резервной копии; повторите операцию",
          );
      }
      await writeBlob(handle, blob, signal, () =>
        unchanged(root, path, handle, existing || empty),
      );
      return { path, ...(backupInfo ? { backupPath: backupInfo.path } : {}) };
    } catch (error) {
      if (!existing)
        await removePath(root, path, handle, empty).catch(() => {});
      throw error;
    }
  };
  // archive.js holds the same per-library lock across its complete transaction.
  return alreadyLocked ? action() : withLibraryLock(root, action);
}

// Confirm that a file still denotes the same path and version. A handle can
// outlive a move or deletion, so checking handle.getFile() alone isn't enough.
export async function unchanged(root, path, handle, snapshot) {
  const current = await resolveFile(root, path);
  const file = await current.getFile();
  if (
    (handle.isSameEntry && !(await handle.isSameEntry(current))) ||
    file.size !== snapshot.size ||
    file.lastModified !== snapshot.lastModified
  )
    throw new Error(
      "Файл изменился во время обработки. Обновите список файлов.",
    );
  return file;
}

export async function verifyTags(blob, changes, filename) {
  const result = await readMetadata(blob, { filename });
  if (!result.editable)
    throw new Error(
      result.warnings.join(". ") || "Не удалось прочитать новые теги",
    );
  for (const [key, value] of Object.entries(changes)) {
    if (key === "cover") {
      const image = result.cover;
      if (
        value === null
          ? !image
          : image &&
            value.mime === image.mime &&
            image.data.length === value.data.length &&
            image.data.every((byte, index) => byte === value.data[index])
      )
        continue;
    } else {
      // MP4 stores track/disc as pairs of 16-bit integers, not padded text.
      const expected =
        result.format === "m4b" && (key === "track" || key === "disc") && value
          ? value.trim().split("/").map(Number).join("/")
          : value;
      if (result.fields[key] === expected) continue;
    }
    throw new Error("Проверка изменённого тега не пройдена: " + key);
  }
}

function fileError(item, error, backup) {
  const message =
    error.name === "AbortError"
      ? "Операция остановлена"
      : error.message || String(error);
  return {
    from: item.from,
    to: item.to,
    path: item.from,
    message: backup ? message + ". Резервная копия: " + backup.path : message,
  };
}

async function preflight(root, plan, audio, errors, signal, onCheck) {
  const active = [];
  const sources = new Set(plan.map(({ from }) => folded(String(from ?? ""))));
  const fromSet = new Set(),
    toSet = new Set();
  for (const [index, item] of plan.entries()) {
    try {
      stop(signal);
      if (item.conflict) throw new Error(item.conflict);
      validateRelativePath(item.from);
      validateRelativePath(item.to);
      const moving = item.from !== item.to;
      const changes =
        audio && Object.keys(item.changes || {}).length ? item.changes : null;
      if (audio ? !moving && !changes : !item.changed) continue;
      if (audio) {
        const ext = fileExtension(item.from);
        if (fileKind(ext) !== "audio" || fileExtension(item.to) !== ext)
          throw new Error("Расширение аудиофайла должно остаться прежним.");
      }
      const from = folded(item.from),
        to = folded(item.to);
      if (fromSet.has(from) || toSet.has(to))
        throw new Error("Повторяющийся исходный или целевой путь");
      fromSet.add(from);
      toSet.add(to);
      if (moving && sources.has(to))
        throw new Error("Переименование в исходный файл или цикл запрещены");
      if (moving && (await pathExists(root, item.to)))
        throw new Error("Целевой файл или папка уже существует");
      const handle = await resolveFile(root, item.from),
        file = await handle.getFile();
      if (
        ((audio || item.sourceSize !== undefined) &&
          file.size !== item.sourceSize) ||
        ((audio || item.sourceLastModified !== undefined) &&
          file.lastModified !== item.sourceLastModified)
      )
        throw new Error(
          "Исходный файл изменился после предварительного просмотра",
        );
      if (changes) {
        // Validate the actual codec, including container limits and artwork,
        // before touching ANY file. Retain no candidate blobs across tracks.
        const candidate = await writeMetadata(file, changes, {
          filename: item.from,
        });
        await verifyTags(candidate, changes, item.to);
      }
      active.push({
        from: item.from,
        to: item.to,
        moving,
        handle,
        file,
        changes,
      });
    } catch (error) {
      errors.push(fileError(item, error));
      if (signal?.aborted) break;
    } finally {
      try {
        onCheck?.({
          completed: index + 1,
          total: plan.length,
          path: item.from,
        });
      } catch {}
    }
  }
  // Two different destinations can still conflict if one is a parent of the other.
  for (const item of active) {
    const parts = folded(item.to).split("/");
    while (parts.length > 1) {
      parts.pop();
      if (toSet.has(parts.join("/"))) {
        errors.push(
          fileError(
            item,
            new Error("Один и тот же путь задан для файла и папки"),
          ),
        );
        break;
      }
    }
  }
  return active;
}

async function writeJournal(dir, name, entry, signal) {
  const target = await dir.getFileHandle(name, { create: true });
  await writeBlob(target, new Blob([JSON.stringify(entry, null, 2)]), signal);
}

export async function applyRenames(root, plan, options = {}) {
  const { renamed, errors, operationId } = await applyFilePlan(
    root,
    plan,
    options,
    false,
  );
  return options.sidecars
    ? { renamed, errors, operationId }
    : { renamed, errors };
}

export function applyAudioBatch(root, plan, options = {}) {
  // Freeze the reviewed list before awaiting a potentially busy library lock.
  const entries = plan.map(
    ({ from, to, sourceSize, sourceLastModified, changes, conflict }) => ({
      from,
      to,
      sourceSize,
      sourceLastModified,
      changes,
      conflict,
    }),
  );
  return applyFilePlan(root, structuredClone(entries), options, true);
}

async function applyFilePlan(
  root,
  plan,
  { onCheck, onProgress, signal, alreadyLocked = false, sidecars },
  audio,
) {
  const action = async () => {
    const renamed = [],
      errors = [],
      successes = [];
    const result = { renamed, errors, successes, operationId: null };
    const active = await preflight(root, plan, audio, errors, signal, onCheck);
    if (errors.length || !active.length) return result;
    const operationId = `${new Date().toISOString().replace(/[:.]/g, "-")}_${uuid()}`;
    const journal = audio ? "audio-journal.json" : "rename-journal.json";
    const compact = audio || !!sidecars;
    const paths = active.map(({ from, to }) => ({ from, to }));
    let journalDirectory;
    for (const item of active) {
      const { handle, file, from, to, changes, moving } = item;
      let destination, snapshot, backup;
      try {
        stop(signal);
        await unchanged(root, from, handle, file);
        backup = await backupFile(root, from, file, signal, operationId);
        result.operationId = operationId;
        journalDirectory = backup.operation;
        // Keep a large batch's plan separate so checkpoints stay constant-size.
        if (compact && !successes.length)
          await writeJournal(
            journalDirectory,
            audio ? "audio-plan.json" : "rename-plan.json",
            { operationId, plan: paths },
            signal,
          );
        // A library reorganisation can refresh the file map while moving
        // its book.json. Write both changes together under the same backup.
        const replacement = sidecars?.get(from);
        if (
          replacement &&
          (!/(^|\/)book\.json$/.test(from) || !/(^|\/)book\.json$/.test(to))
        )
          throw new Error("Ожидался файл book.json.");
        const output = changes
          ? await writeMetadata(file, changes, { filename: from })
          : replacement || file;
        stop(signal);
        await writeJournal(
          journalDirectory,
          journal,
          {
            operationId,
            pending: { from, to },
            ...(compact
              ? { completed: successes.length }
              : { renamed, plan: paths }),
          },
          signal,
        );
        await unchanged(root, from, handle, file);
        if (moving) {
          destination = await freshFile(root, to);
          const fresh = await destination.getFile();
          if (fresh.size)
            throw new Error("Целевой файл изменился во время создания");
          snapshot = fresh;
        }
        // For tags alone createWritable commits a replacement on close.
        // For a move, write the tagged result directly to the new path.
        const target = destination || handle;
        await writeBlob(target, output, signal, () =>
          unchanged(root, to, target, snapshot || file),
        );
        const written = await target.getFile();
        if (moving) snapshot = written;
        if (changes) await verifyTags(written, changes, to);
        if (moving) {
          await unchanged(root, to, destination, written);
          await removePath(root, from, handle, file, signal);
          renamed.push({ from, to });
        }
        successes.push({
          path: to,
          detail:
            (moving ? "Раньше: " + from + ". " : "") +
            "Резервная копия: " +
            backup.path,
        });
        try {
          onProgress?.({
            completed: successes.length,
            total: active.length,
            path: to,
          });
        } catch {}
      } catch (error) {
        if (destination && snapshot) {
          // Never clean up a replacement another program put in this path.
          try {
            await removePath(root, to, destination, snapshot);
          } catch {
            errors.push(
              fileError(item, new Error("Проверьте целевой файл: " + to)),
            );
          }
        }
        errors.push(fileError(item, error, backup));
        break;
      }
    }
    if (journalDirectory) {
      try {
        await writeJournal(journalDirectory, journal, {
          operationId,
          renamed,
          errors,
          ...(audio ? { completed: successes.length } : {}),
          complete: errors.length === 0,
        });
      } catch (error) {
        errors.push({
          message: "Не удалось обновить журнал: " + error.message,
        });
      }
    }
    if (renamed.length && !errors.length) {
      const { pruneVacated } = await import("./cleanup-folders.js");
      await pruneVacated(
        root,
        new Set(renamed.map((row) => row.from)),
        result,
        signal,
      );
    }
    return result;
  };
  return alreadyLocked ? action() : withLibraryLock(root, action);
}
