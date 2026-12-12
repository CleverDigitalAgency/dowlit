// The cabinet is a view of the existing local file index and player editions.
// No network requests, credentials, synthetic entries or separate playback state.
import { db } from "./db.js";
import { linkedBooks, narratorList } from "./audio-index.js";
import {
  getLibraryDirectoryById,
  resolveFile,
  scanDirectory,
  validateRelativePath,
  withLibraryLock,
} from "./local-files.js";
import {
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
    title:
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

function textBooks(rootId, rows, links, art, reading, tags) {
  const groups = new Map();
  for (const row of rows) {
    if (row.kind !== "text" && row.kind !== "archive") continue;
    const saved = links.get(row.path);
    const bookId = saved?.bookId || row.bookId || "";
    // Keep unlinked files in different folders separate. A generic archive
    // might hold audio or several books, so it remains a distinct item.
    const key =
      row.extension === "zip"
        ? "zip/" + row.path
        : bookId
          ? "id/" + bookId
          : "file/" + directory(row.path) + "/" + stem(row);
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
  const since = Date.parse(cached.scannedAt);
  return downloads.some(
    (file) =>
      file.presence === "present" &&
      (Date.parse(file.completedAt) > since ||
        (!known.has(file.localPath) && file.format !== "metadata")),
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
  for (const path of paths) {
    signal?.throwIfAborted();
    try {
      const file = await (await resolveFile(root, path)).getFile();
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
  const index = await indexLibrary(rootId, rows, config);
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
  }
  return index;
}

async function scan(rootId, root, { signal, onProgress, options }) {
  // Same file lock as writes, extraction and renames. Publish only a complete
  // scan. recordLocalScan owns download matching; indexLibrary owns track IDs.
  return withLibraryLock(root, async () => {
    const rows = await scanDirectory(root, { signal, onProgress });
    await includeSidecars(root, rows, await downloadsAt(rootId), signal);
    signal?.throwIfAborted();
    const files = rows.map(
      ({ handle, id, relativeDirectory, ...plain }) => plain,
    );
    const result = await chrome.runtime.sendMessage({
      action: "recordLocalScan",
      rootId,
      files,
    });
    if (!result?.ok)
      throw Object.assign(
        new Error(result?.error || "Не удалось обновить каталог папки."),
        {
          code: result?.code,
        },
      );
    const index = await indexFolder(rootId, root, rows, { signal, options });
    return { files, scannedAt: Date.now(), ...index };
  });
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
      tags.set(row.path, prior.fields);
    } else if (!row.title && row.size <= 16 * 1024 * 1024) {
      // One archive at a time. The reader may still open larger books even
      // when the shelf uses a filename instead of unpacking them during scan.
      try {
        const file = await (await resolveFile(root, row.path)).getFile();
        const { fields } = await readMetadata(file);
        const summary = {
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
  { rescan = false, signal, onProgress, options } = {},
) {
  const root = await getLibraryDirectoryById(rootId);
  if (!root) throw new Error("Папка не подключена. Выберите папку с книгами.");
  signal?.throwIfAborted();
  const cached =
    !rescan && !options && (await db.get("meta", "local-index:" + rootId));
  const audioIndex = cached && (await db.get("meta", "audio-index:" + rootId));
  let snapshot;
  let downloads = cached && (await downloadsAt(rootId));
  if (
    cached &&
    !newDownloads(cached, downloads) &&
    matchingInventory(audioIndex, cached.files)
  ) {
    snapshot = {
      ...cached,
      editions: await listEditions({ rootId }),
      ...(await getCatalogStatus(rootId)),
    };
  } else {
    snapshot = await scan(rootId, root, { signal, onProgress, options });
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
  books.sort(
    (a, b) =>
      b.lastPlayed - a.lastPlayed ||
      b.updatedAt - a.updatedAt ||
      a.title.localeCompare(b.title, "ru", { numeric: true }),
  );
  return {
    rootId,
    rootName: root.name,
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

async function loadCover({ rootId, coverPath, embeddedCover }, fallback) {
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
