import { attachProfile, savePortable } from "./portable-client.js";
// The cabinet is a view of the existing local file index and player editions.
// No network requests, credentials, synthetic entries or separate playback state.
import { applyBookInfo, localCover } from "./book-info.js";
import { reconcileFiles, cachedInventory } from "./file-identity.js";
import { recoveryCandidates } from "./optimizer-identities.js";
import { db } from "./db.js";
import { linkedBooks, narratorList, sidecarAliases } from "./audio-index.js";
import {
  getLibraryDirectoryById,
  isLibrarySystemPath,
  applyRenames,
  matchPaths,
  resolveFile,
  resolveSpelling,
  scanDirectory,
  validateRelativePath,
  withLibraryLock,
} from "./local-files.js";
import {
  finishCatalogImport,
  indexLibrary,
  listEditions,
  getCatalogStatus,
} from "./audio-catalog.js";
import { syncReading } from "./reader-store.js";
import {
  normalizeProgress,
  orderedTracks,
  playbackPlace,
} from "./player-state.js";
import { readMetadata } from "./metadata.js";
import { MAX_COVER } from "./metadata-common.js";

const readerFormats = ["epub", "fb2", "fb2.zip", "txt", "txt.zip"];
const directory = (path) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const stem = (file) =>
  file.name
    .slice(0, -file.extension.length - 1)
    .replace(/\s*\[[^\]]+-[\da-f]{8}\]$/i, "")
    .trim() || file.name;
const ratio = (n) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
const label = (value) =>
  typeof value === "string" ? value.trim().slice(0, 1024) : "";
const image = /\.(?:jpe?g|webp|png)$/i;
const metadataBook = (row) => ["epub", "fb2"].includes(row.extension);
const fileInfo = (row) => ({
  path: row.path,
  extension: row.extension,
  size: row.size,
  readable: readerFormats.includes(row.extension),
});
function folderTitle(path) {
  const name = directory(path)
    .split("/")
    .findLast((part) => /\s\[\d+\]$/.test(part));
  return name?.replace(/\s\[\d+\]$/, "") || "";
}

function coverLookup(rows) {
  const art = new Map();
  for (const row of rows) {
    if (!image.test(row.path)) continue;
    const name = row.name.replace(image, "").toLowerCase();
    const key = /^(cover|folder|обложка)$/.test(name) ? "" : name;
    art.set(directory(row.path) + "/" + key, row.path);
  }
  return (row) => {
    let dir = directory(row.path);
    const sameName = art.get(dir + "/" + stem(row).toLowerCase());
    if (sameName) return sameName;
    while (dir) {
      const path = art.get(dir + "/");
      if (path) return path;
      dir = directory(dir);
    }
    return art.get("/") || "";
  };
}

// Only consult LitRes metadata linked to a file in this exact folder. A
// similarly named file elsewhere (or an unrelated account) is not a match.
async function downloadsAt(rootId) {
  return (await db.all("files")).filter(
    (f) => f.localRootId === rootId && f.localPath,
  );
}
function makeSummary(rootId, files, book) {
  return {
    rootId,
    narrator: "",
    path: files[0].path,
    extension: files[0].extension,
    paths: files.map((f) => f.path),
    localIds: files.map((f) => f.localId).filter(Boolean),
    addedAt: files.reduce((at, f) => Math.max(at, f.addedAt || 0), 0),
    duplicates: files
      .filter((f) => f.duplicateOf)
      .map((f) => ({ path: f.path, original: f.duplicateOf })),
    files: files.map(fileInfo),
    size: files.reduce((sum, f) => sum + f.size, 0),
    updatedAt: files.reduce(
      (time, f) => Math.max(time, f.lastModified || 0),
      0,
    ),
    ...book,
  };
}

function audioBook(edition, rows, links, art) {
  const state = normalizeProgress(edition, edition.progress);
  const tracks = orderedTracks(edition, state);
  const files = tracks.map((t) => rows.get(t.path));
  if (!files.length || files.some((f) => !f)) return null;
  const head = files[0];
  const saved =
    links.get(head.path) ||
    files.map((file) => links.get(file.path)).find(Boolean);
  return makeSummary(edition.rootId, files, {
    id: edition.id,
    kind: "audio",
    bookId: edition.bookId,
    version: edition.version,
    manualTitle: edition.manualTitle,
    series: edition.series || head.series || "",
    seriesIndex: edition.seriesIndex || head.seriesIndex || "",
    genre: edition.genre || "",
    title:
      label(edition.manualTitle) ||
      label(edition.metadataTitle ?? head.title) ||
      saved?.title ||
      label(edition.title) ||
      stem(head),
    author: label(edition.author ?? head.author) || saved?.author || "",
    narrator:
      edition.narrator ||
      narratorList(
        files.map((file) => file.narrator || links.get(file.path)?.narrator),
      ),
    searchTags: edition.searchTags,
    coverPath: edition.coverPath || art(head),
    embeddedCover: edition.embeddedCover,
    readable: false,
    lastPlayed: state.updatedAt,
    ...playbackPlace(tracks, state),
  });
}

// A generic archive may contain several books. Unlinked text formats
// belong together only if the folder and filename stem also agree.
function textBookKey(row, bookId = row.bookId) {
  return row.extension === "zip"
    ? "zip/" + row.path
    : bookId
      ? "id/" + bookId
      : "file/" + directory(row.path) + "/" + stem(row);
}

// The Files view and import history share edition boundaries and the player’s
// track order. Unlinked files must never be grouped by their display title.
function groupShelfItems(items, resolve, playable) {
  const groups = new Map();
  const order = new Map();
  const compare = new Intl.Collator("ru", {
    numeric: true,
    sensitivity: "base",
  }).compare;
  for (const item of items) {
    const row = resolve(item);
    const edition = row && playable.get(row.path)?.edition;
    const text =
      row &&
      (row.kind === "text" ||
        (row.kind === "archive" && row.extension !== "zip"));
    const key = edition?.id
      ? "audio/" + edition.id
      : text
        ? "text/" + textBookKey(row)
        : "single/" + (item.key || item.path);
    if (!groups.has(key)) {
      const fields = row?.bookFields;
      const metadata = row?.tags?.fields || row?.cachedFields;
      groups.set(key, {
        key,
        kind:
          edition || row?.kind === "audio" ? "audio" : text ? "text" : "file",
        title:
          fields?.title ||
          edition?.title ||
          metadata?.title ||
          row?.title ||
          (row ? stem(row) : item.originalPath.split("/").at(-1)),
        author:
          fields?.author ||
          edition?.author ||
          metadata?.artist ||
          row?.author ||
          "",
        narrator: fields?.narrator || edition?.narrator || "",
        version: edition?.version || "",
        members: [],
      });
      if (edition) {
        const tracks = edition.progress?.order?.length
          ? orderedTracks(edition, edition.progress)
          : edition.tracks;
        tracks.forEach((track, i) => order.set(track.path, i));
      }
    }
    groups.get(key).members.push(item);
  }
  for (const group of groups.values()) {
    group.members.sort(
      (a, b) =>
        (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0) ||
        compare(a.path, b.path) ||
        compare(a.originalPath || "", b.originalPath || ""),
    );
    if (!group.version)
      group.version = [
        ...new Set(
          group.members
            .map((r) => resolve(r)?.extension?.toUpperCase())
            .filter(Boolean),
        ),
      ].join(" · ");
  }
  return [...groups.values()].sort(
    (a, b) =>
      compare(a.title, b.title) ||
      compare(a.author, b.author) ||
      compare(a.members[0].path, b.members[0].path),
  );
}

export function groupOriginals(records, rows, playable) {
  if (!records.length) return [];
  const byPath = new Map(rows.map((row) => [row.path, row]));
  return groupShelfItems(
    records,
    (r) => r.matched && byPath.get(r.path),
    playable,
  ).map(({ members, ...book }) => ({ ...book, records: members }));
}

export function groupLocalBooks(rows, playable) {
  return groupShelfItems(rows, (row) => row, playable).map(
    ({ members, ...book }) => ({
      ...book,
      files: members,
      paths: members.map((file) => file.path),
      size: members.reduce((total, file) => total + (file.size || 0), 0),
      updatedAt: members.reduce(
        (last, file) => Math.max(last, file.lastModified || 0),
        0,
      ),
    }),
  );
}

function textBooks(rootId, rows, links, art, reading, tags) {
  const groups = new Map();
  for (const row of rows) {
    if (row.kind !== "text" && row.kind !== "archive") continue;
    const saved = links.get(row.path);
    const bookId = saved?.bookId || row.bookId || "";
    const key = textBookKey(row, bookId);
    const rank = readerFormats.indexOf(row.extension);
    const position = reading.get(row.path);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({
      row,
      saved,
      bookId,
      position,
      rank: rank < 0 ? Infinity : rank,
      last: rank >= 0 ? Number(position?.updatedAt) || 0 : 0,
    });
  }
  const books = [];
  for (const [key, group] of groups) {
    group.sort((a, b) => b.last - a.last || a.rank - b.rank);
    const { row, bookId, position, last, rank } = group[0];
    const saved = group.find((x) => x.saved?.title)?.saved;
    const files = group.map((item) => item.row);
    const metadata = files
      .map((file) => tags.get(file.path))
      .find((tag) => tag?.title);
    const title =
      label(metadata?.title) ||
      label(row.title) ||
      saved?.title ||
      folderTitle(row.path) ||
      stem(row);
    books.push(
      makeSummary(rootId, files, {
        id: "text-" + encodeURIComponent(key),
        kind: "text",
        bookId,
        title,
        series: metadata?.series || row.series || "",
        seriesIndex: metadata?.seriesIndex || row.seriesIndex || "",
        genre: metadata?.genre || "",
        embeddedCover: files.find((f) => tags.get(f.path)?.hasCover)?.path,
        author:
          label(metadata?.artist) || label(row.author) || saved?.author || "",
        searchTags: files
          .flatMap((file) => {
            const tag = tags.get(file.path);
            return [
              tag?.series,
              tag?.seriesIndex,
              tag?.genre,
              tag?.year,
              tag?.language,
              file.series,
              file.seriesIndex,
              links.get(file.path)?.searchTags,
            ];
          })
          .filter(Boolean)
          .join(" "),
        version: [
          ...new Set(files.map((file) => file.extension.toUpperCase())),
        ].join(" · "),
        coverPath: files.map(art).find(Boolean) || "",
        readable: Number.isFinite(rank),
        lastPlayed: last,
        progress: ratio(position?.progress),
      }),
    );
  }
  return books;
}

function newDownloads(cached, downloads) {
  const known = new Set(cached.files.map((file) => file.path));
  const currentPath = matchPaths(
    downloads.filter((f) => f.presence === "present").map((f) => f.localPath),
    resolveSpelling(known),
  );
  const since = Date.parse(cached.scannedAt);
  return downloads.some(
    (file) =>
      file.presence === "present" &&
      (Date.parse(file.completedAt) > since ||
        (file.format !== "metadata" &&
          !known.has(currentPath(file.localPath)))),
  );
}

// scanDirectory consumes book.json as a sidecar, so its normal return value
// omits this file. Include the managed copies in the inventory we reconcile.
async function includeSidecars(root, rows, downloads, signal) {
  const paths = new Set(
    downloads
      .filter(
        (item) =>
          item.format === "metadata" &&
          /(^|\/)book\.json$/.test(item.localPath),
      )
      .map((item) => item.localPath),
  );
  const aliases = await sidecarAliases(root, rows, paths, signal);
  const included = new Set(rows.map((r) => r.path));
  for (const requested of paths) {
    const path = aliases.get(requested) ?? requested;
    if (included.has(path)) continue;
    signal?.throwIfAborted();
    try {
      const file = await (await resolveFile(root, path)).getFile();
      included.add(path);
      rows.push({
        path,
        name: "book.json",
        extension: "json",
        kind: "asset",
        size: file.size,
        lastModified: file.lastModified,
      });
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
  }
}

// Files and the cabinet must publish the same portable audio and reading data.
// Both callers pass the completed scan and its matching directory handle.
export async function indexFolder(rootId, root, rows, config = {}) {
  const importToken = crypto.randomUUID();
  const index = await indexLibrary(rootId, rows, { ...config, importToken });
  if (index.options.portable && !index.blocked) {
    config.signal?.throwIfAborted();
    const readable = rows.filter((file) =>
      readerFormats.includes(file.extension),
    );
    if (readable.length) {
      const { warning } = await syncReading(rootId, root, readable);
      if (warning)
        index.warning = [index.warning, warning].filter(Boolean).join(" ");
    }
    if (index.needsScan) {
      await finishCatalogImport(rootId, importToken);
      index.needsScan = false;
    }
  }
  return index;
}

// One scan pipeline for the shelves, the file manager and downloaded books.
// Never organise imports, LitRes files or recognised moves a second time.
export async function scanFolder(
  rootId,
  root,
  {
    signal,
    onProgress,
    options,
    renames = [],
    organize = true,
    alreadyLocked = false,
  } = {},
) {
  const scan = async () => {
    if (options?.portable !== false) await attachProfile(rootId);
    let rows = await scanDirectory(root, { signal, onProgress });
    const downloads = await downloadsAt(rootId);
    let identity = await reconcileFiles(rootId, root, rows, {
      signal,
      onProgress,
      renames,
      recover: options ? undefined : recoveryCandidates,
    });
    const confirmed = [...renames, ...identity.repairs];
    const explicit = new Set(confirmed.map((r) => r.from));
    const source = matchPaths(
      identity.renames.map((r) => r.from),
      resolveSpelling(explicit),
    );
    const detected = identity.renames
      .filter((r) => !explicit.has(source(r.from)))
      .map((r) => ({ ...r, external: true }));
    const moves = [...confirmed, ...detected];
    const warnings = [identity.warning];
    if (
      organize &&
      !renames.length &&
      identity.added?.length &&
      typeof localStorage !== "undefined"
    ) {
      const { loadAutoRule } = await import("./cabinet-import.js");
      const mask = loadAutoRule(rootId);
      if (mask) {
        const managed = new Set(downloads.map((d) => d.localPath));
        const eligible = identity.added.filter(
          (r) => !r.bookId && !r.duplicateOf && !managed.has(r.path),
        );
        const { planFiling } = await import("./import-files.js");
        const plan = await planFiling(root, eligible, mask, { signal });
        const ready = plan.filter((i) => i.changed && !i.conflict);
        const skipped = plan.filter((i) => i.conflict).length;
        if (skipped)
          warnings.push(
            "Оставлены на прежнем месте из-за конфликта имён или ошибки чтения · " +
              skipped,
          );
        if (ready.length) {
          const result = await applyRenames(root, ready, {
            signal,
            alreadyLocked: true,
          });
          if (result.errors.length)
            warnings.push(
              "Не удалось разложить часть файлов. " + result.errors[0].message,
            );
          if (result.renamed.length) {
            rows = await scanDirectory(root, { signal, onProgress });
            identity = await reconcileFiles(rootId, root, rows, {
              signal,
              onProgress,
              renames: result.renamed,
            });
            warnings.push(identity.warning);
            moves.push(...result.renamed);
          }
        }
      }
    }
    await includeSidecars(root, rows, downloads, signal);
    signal?.throwIfAborted();
    const files = rows.map(
      ({ handle, id, relativeDirectory, ...plain }) => plain,
    );
    const relink = detected.length && downloads.length;
    const result = await chrome.runtime.sendMessage({
      action: relink ? "localFilesChanged" : "recordLocalScan",
      rootId,
      files,
      ...(relink ? { renames: detected } : {}),
    });
    if (!result?.ok)
      throw Object.assign(
        new Error(result?.error || "Не удалось обновить каталог папки."),
        { code: result?.code },
      );
    const index = await indexFolder(rootId, root, rows, {
      signal,
      options,
      renames: moves,
    });
    if (index.options.portable && !index.blocked) {
      // A previously disabled library becomes eligible only after the scan.
      if (options?.portable) await attachProfile(rootId);
      warnings.push(await savePortable(rootId));
    }
    const warning =
      [...new Set([...warnings, index.warning].filter(Boolean))].join(" ") ||
      undefined;
    return {
      files,
      rows: rows.filter((r) => r.handle),
      missing: identity.missing,
      scannedAt: Date.now(),
      ...index,
      warning,
    };
  };
  return alreadyLocked ? scan() : withLibraryLock(root, scan);
}

// Reuse titles within the current tab when only playback/reading progress
// changed. Persistent tag records remain owned by the metadata editor.
const extracted = new Map();
async function textTags(rootId, root, files, signal) {
  const prefix = "local-tags:" + rootId + ":";
  const cache = new Map(
    (await db.prefix("meta", prefix)).map((r) => [r.key, r]),
  );
  const tags = new Map();
  for (const row of files) {
    if (!metadataBook(row)) continue;
    signal?.throwIfAborted();
    const key = prefix + encodeURIComponent(row.path);
    const prior = cache.get(key) || extracted.get(key);
    if (
      prior &&
      row.size === prior.size &&
      row.lastModified === prior.lastModified
    ) {
      tags.set(row.path, {
        ...prior.fields,
        hasCover: prior.hasCover || prior.fields.hasCover,
      });
    } else if (row.size <= 16 * 1024 * 1024) {
      // One archive at a time. The reader may still open larger books even
      // when the shelf uses a filename instead of unpacking them during scan.
      try {
        const file = await (await resolveFile(root, row.path)).getFile();
        const { fields, cover } = await readMetadata(file);
        const summary = {
          hasCover: !!cover?.data?.length,
          title: label(fields.title),
          artist: label(fields.artist),
          series: label(fields.series),
          seriesIndex: label(fields.seriesIndex),
          genre: label(fields.genre),
          year: label(fields.year),
          language: label(fields.language),
        };
        tags.set(row.path, summary);
        if (extracted.size >= 5000)
          extracted.delete(extracted.keys().next().value);
        extracted.set(key, {
          size: row.size,
          lastModified: row.lastModified,
          fields: summary,
        });
      } catch {
        // A file removed after a scan should not hide the rest of the library.
      }
    }
  }
  return tags;
}

// Extraction and interrupted scans can publish the local file list before
// the matching portable inventory, even if no audio tracks changed.
function matchingInventory(index, files) {
  if (!index) return false;
  // A pre-narrator index can have matching timestamps but lacks reader
  // credits. Rebuild just once, preserving the previous chapter identities.
  if (
    index.editions?.some(
      (e) =>
        typeof e.narrator !== "string" ||
        typeof e.searchTags !== "string" ||
        e.tracks.some(
          (t) =>
            typeof t.narrator !== "string" ||
            typeof t.searchTags !== "string" ||
            t.lastModified === undefined,
        ),
    )
  )
    return false;
  const remaining = new Map(index.files.map((file) => [file.path, file]));
  for (const file of files) {
    const item = remaining.get(file.path);
    if (!item) {
      // buildIndex deliberately skips paths that cannot be moved between
      // platforms. They must not trigger an endless rescan of this folder.
      try {
        validateRelativePath(file.path);
      } catch {
        continue;
      }
      return false;
    }
    if (
      (item.kind === "audio" &&
        (typeof item.tags?.narrator !== "string" ||
          typeof item.tags?.searchTags !== "string")) ||
      item.kind !== file.kind ||
      item.size !== file.size ||
      item.lastModified !== file.lastModified
    )
      return false;
    remaining.delete(file.path);
  }
  // scanDirectory hides book.json. buildIndex can retain managed sidecars.
  for (const path of remaining.keys())
    if (!/(^|\/)book\.json$/.test(path)) return false;
  return true;
}

export async function loadCabinet(
  rootId,
  { rescan = false, signal, onProgress, options, organize = true } = {},
) {
  const root = await getLibraryDirectoryById(rootId);
  if (!root) throw new Error("Папка не подключена. Выберите папку с книгами.");
  signal?.throwIfAborted();
  const cached =
    !rescan && !options && (await db.get("meta", "local-index:" + rootId));
  const audioIndex = cached && (await db.get("meta", "audio-index:" + rootId));
  // An unchanged pre-upgrade inventory can still lack the on-disk catalog,
  // positions and bookmarks. Publish them on the first load after migration.
  const catalog = cached && (await getCatalogStatus(rootId));
  let snapshot;
  let downloads = cached && (await downloadsAt(rootId));
  if (
    cached &&
    !catalog.needsScan &&
    cached.files.every(
      (f) =>
        !isLibrarySystemPath(f.path) &&
        (!["text", "audio", "archive"].includes(f.kind) || f.localId),
    ) &&
    !newDownloads(cached, downloads) &&
    matchingInventory(audioIndex, cached.files)
  ) {
    snapshot = {
      ...cached,
      missing: (await cachedInventory(rootId)).missing,
      editions: await listEditions({ rootId }),
      ...catalog,
    };
  } else {
    snapshot = await scanFolder(rootId, root, {
      signal,
      onProgress,
      options,
      organize,
    });
    downloads = await downloadsAt(rootId);
  }
  const { files, editions, warning, scannedAt } = snapshot;
  const prefix = "reading:" + rootId + ":";
  const [links, positions, tags] = await Promise.all([
    linkedBooks(downloads),
    db.prefix("meta", prefix),
    textTags(rootId, root, files, signal),
  ]);
  signal?.throwIfAborted();
  const reading = new Map(
    positions.map((entry) => [entry.key.slice(prefix.length), entry]),
  );
  const rows = new Map(files.map((row) => [row.path, row]));
  const art = coverLookup(files);
  const books = textBooks(rootId, files, links, art, reading, tags);
  for (const edition of editions) {
    const book = audioBook(edition, rows, links, art);
    if (book) books.push(book);
  }
  await applyBookInfo(books);
  books.sort(
    (a, b) =>
      b.lastPlayed - a.lastPlayed ||
      b.updatedAt - a.updatedAt ||
      a.title.localeCompare(b.title, "ru", { numeric: true }),
  );
  return {
    rootId,
    rootName: root.name,
    root,
    files,
    missing: snapshot.missing || [],
    options: snapshot.options,
    blocked: snapshot.blocked,
    books,
    warning,
    scannedAt:
      typeof scannedAt === "number" ? scannedAt : Date.parse(scannedAt),
  };
}

// Only load an embedded image for a visible jacket or the current player.
// Keep the actual binary out of the browser index and portable catalog.
async function embeddedImage(root, path) {
  if (!/\.(mp3|m4a|m4b|mp4|epub|fb2)$/i.test(path)) return null;
  try {
    const data = await (await resolveFile(root, path)).getFile();
    const { cover } = await readMetadata(data);
    if (
      cover?.data?.length &&
      cover.data.length <= MAX_COVER &&
      /^image\/(?:jpeg|jpg|png|webp)$/i.test(cover.mime)
    )
      return new Blob([cover.data], { type: cover.mime });
  } catch {
    // The file may have been moved or become unreadable since the last scan.
  }
  return null;
}

async function loadCover(
  { rootId, customCover, coverPath, embeddedCover },
  fallback,
) {
  const custom = await localCover({ rootId, customCover });
  if (custom) return custom;
  const root = await getLibraryDirectoryById(rootId).catch(() => null);
  if (!root) return null;
  if (embeddedCover) {
    const cover = await embeddedImage(root, embeddedCover);
    if (cover) return cover;
  }
  if (coverPath && image.test(coverPath)) {
    try {
      const file = await (await resolveFile(root, coverPath)).getFile();
      if (file.size && file.size <= MAX_COVER) return file;
    } catch {
      // Fall back to metadata for an older index without a cover marker.
    }
  }
  return fallback && fallback !== embeddedCover
    ? embeddedImage(root, fallback)
    : null;
}

export function coverForEdition(edition) {
  return loadCover(edition, edition.tracks[0]?.path);
}

export function coverFor(book) {
  const file =
    book.kind === "audio" ? book.files[0] : book.files.find(metadataBook);
  return loadCover(book, file?.path);
}
