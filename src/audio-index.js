import { db } from "./db.js";
import { readMetadata } from "./metadata.js";
import { resolveFile, validateRelativePath } from "./local-files.js";

const collator = new Intl.Collator("ru", {
  numeric: true,
  sensitivity: "base",
});
const text = (value) => (typeof value === "string" ? value.slice(0, 1024) : "");
const dirname = (path) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const basename = (path) => path.split("/").at(-1);
const ordinal = (value) => Number(/^\s*(\d{1,6})/.exec(value)?.[1]) || 0;
const encoder = new TextEncoder();
async function digest(bytes) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
const identity = (value) => digest(encoder.encode(JSON.stringify(value)));

// Read only three small windows even in multi-gigabyte M4B files. A sample is
// a rename hint, not a cryptographic integrity check of the complete file.
async function sample(file) {
  const n = 4096;
  const spans =
    file.size < 3 * n
      ? [file]
      : [
          file.slice(0, n),
          file.slice(Math.floor(file.size / 2), Math.floor(file.size / 2) + n),
          file.slice(-n),
        ];
  return digest(
    await new Blob([String(file.size) + ":", ...spans]).arrayBuffer(),
  );
}
const labels = new Map([
  ["mp3-64", "MP3 · 64 кбит/с"],
  ["mp3-128", "MP3 · 128 кбит/с"],
  ["mp3-zip", "MP3 · из ZIP"],
]);
const chapterName = (name) =>
  /^(?:(?:глава|часть|chapter|track|part)[ _.-]*)?\d+/i.test(name);
const isFormat = (name) =>
  labels.has(name) || ["mp3", "m4b", "m4a"].includes(name);
function groupOf(file) {
  const dir = dirname(file.path);
  // Merge CD/Disc subfolders but keep intentionally separate editions apart.
  const base = dir.replace(/(?:^|\/)(?:cd|disc|диск)[ _.-]*\d+$/i, "");
  const album = file.tags.album;
  const folder = base.split("/");
  const boundary = folder.findIndex((name) => isFormat(name.toLowerCase()));
  const bookDir = boundary === -1 ? base : folder.slice(0, boundary).join("/");
  const standalone =
    !album &&
    boundary === -1 &&
    (file.extension === "m4b" || (!base && !chapterName(basename(file.path))));
  const book =
    file.bookId || (standalone ? file.path : JSON.stringify([bookDir, album]));
  return {
    book,
    key: JSON.stringify([book, file.format, file.extension, base]),
  };
}
// Combine duplicate album-level values once. A cast can still vary by track.
export function narratorList(names) {
  const result = new Map();
  for (const value of names) {
    for (const part of text(value).split(/[,;]/)) {
      const name = part.trim();
      if (!name) continue;
      const key = name
        .normalize("NFKC")
        .toLocaleLowerCase("ru")
        .replaceAll("ё", "е");
      if (!result.has(key)) result.set(key, name);
    }
  }
  return [...result.values()].join(", ");
}
const terms = (items) => [...new Set(items.filter(Boolean))].join(" ");
const tagLabel = (value) =>
  typeof value === "number" ? String(value) : text(value).trim();

// Only use present downloads from the caller's selected root and exact
// account/book. Profile-only details never go into the portable file list.
export async function linkedBooks(downloads) {
  const records = new Map(),
    links = new Map();
  for (const file of downloads) {
    if (file.presence !== "present" || !file.bookId || !file.localPath)
      continue;
    if (!file.accountId) {
      links.set(file.localPath, { bookId: String(file.bookId) });
      continue;
    }
    const key = file.accountId + ":" + file.bookId;
    if (!records.has(key)) {
      records.set(
        key,
        db.get("books", key).then((record) => ({
          bookId: String(file.bookId),
          title: tagLabel(record?.title),
          author: Array.isArray(record?.authors)
            ? record.authors.map(tagLabel).filter(Boolean).join(", ")
            : "",
          narrator: narratorList(
            Array.isArray(record?.narrators)
              ? record.narrators
              : [record?.narrators ?? record?.narrator],
          ),
          searchTags: terms(
            [
              ...(Array.isArray(record?.series)
                ? record.series.flatMap((s) => [s?.name ?? s, s?.order])
                : []),
              ...(Array.isArray(record?.genres) ? record.genres : []),
              record?.year,
              record?.language,
            ].map(tagLabel),
          ),
        })),
      );
    }
  }
  for (const file of downloads) {
    if (file.presence !== "present" || !file.localPath) continue;
    const record = records.get(file.accountId + ":" + file.bookId);
    if (record) links.set(file.localPath, await record);
  }
  return links;
}

function tagsOf(fields) {
  return {
    album: text(fields.album),
    title: text(fields.title),
    artist: text(fields.albumArtist || fields.artist),
    narrator: tagLabel(fields.narrator),
    // Older releases used composer for the reader. Keep it searchable
    // without crediting a composer as the actual narrator.
    searchTags: terms(
      [
        fields.albumArtist && fields.artist,
        fields.composer,
        fields.series,
        fields.seriesIndex,
        fields.genre,
        fields.year,
        fields.language,
      ].map(tagLabel),
    ),
    track: ordinal(fields.track),
    ...(/^\s*0+(?:\s*\/|\s*$)/.test(fields.track) ? { zeroTrack: true } : {}),
    disc: ordinal(fields.disc),
  };
}
function inferFormat(path, extension) {
  if (extension !== "mp3") return extension;
  const folder = path
    .split("/")
    .find((component) => labels.has(component.toLowerCase()));
  if (folder) return folder.toLowerCase();
  const match = /(?:mp3[ _.-]*(64|128)\b|\b(64|128)\s*(?:kbps|кбит))/i.exec(
    path,
  );
  return match ? "mp3-" + (match[1] || match[2]) : extension;
}
function fileNumber(file) {
  const path = file.orderPath || file.path;
  const dir = basename(dirname(path));
  return [
    file.tags.disc ||
      Number(/^(?:cd|disc|диск)[ _.-]*(\d+)$/i.exec(dir)?.[1]) ||
      1,
    // Zero is a valid batch start (for an introduction, for example).
    file.tags.zeroTrack
      ? 0
      : file.tags.track ||
        Number(/^\s*(\d{1,6})/.exec(basename(path))?.[1] ?? Infinity),
  ];
}
function compare(a, b) {
  const [ad, at] = fileNumber(a),
    [bd, bt] = fileNumber(b);
  return (
    ad - bd ||
    at - bt ||
    collator.compare(a.orderPath || a.path, b.orderPath || b.path)
  );
}
function coverFor(file, covers) {
  let path = dirname(file.path);
  while (true) {
    if (covers.has(path)) return covers.get(path);
    if (!path) return "";
    path = dirname(path);
  }
}
function editionsOf(files, rootName, links) {
  const groups = new Map(),
    covers = new Map();
  for (const file of files) {
    if (
      /^(cover|folder|обложка)\.(?:png|webp|jpe?g)$/i.test(basename(file.path))
    )
      covers.set(dirname(file.path), file.path);
    if (!file.editionId) continue;
    if (!groups.has(file.editionId)) groups.set(file.editionId, []);
    groups.get(file.editionId).push(file);
  }
  return [...groups].map(([id, files]) => {
    files.sort(compare);
    const head = files[0];
    const dir = dirname(head.path);
    const parent = dir
      .split("/")
      .find((component) => /\[\d+\]/.test(component))
      ?.replace(/\s*\[\d+\]/, "");
    const stem = (f) =>
      basename(f.path)
        .replace(/\.[^.]+$/, "")
        .replace(/ \[[^\]]+-[a-f0-9]{8}\]$/, "");
    const fallback = files
      .map((f) => links.get(f.path))
      .find((record) => record?.narrator)?.narrator;
    // Keep repeated album metadata once in the edition-level search string.
    const search = new Set();
    const tracks = files.map((f) => {
      const linked = links.get(f.path);
      const tags = [
        f.tags.title,
        f.tags.album,
        f.tags.artist,
        f.tags.searchTags,
        f.series,
        linked?.searchTags,
      ];
      for (const value of tags) if (value) search.add(value);
      return {
        id: f.trackId,
        path: f.path,
        name: basename(f.path),
        size: f.size,
        lastModified: f.lastModified,
        title: f.tags.title || stem(f),
        narrator:
          f.tags.narrator || f.narrator || linked?.narrator || fallback || "",
        searchTags: terms(tags),
      };
    });
    // A chapter title is not a book title for a multi-track edition.
    // Keep the source of the title so the cabinet can still prefer a linked
    // download over a directory or filename fallback.
    const metadataTitle =
      head.tags.album ||
      (tracks.length === 1 ? head.tags.title : "") ||
      head.title;
    return {
      id,
      bookId: head.bookId || head.localBookId,
      metadataTitle,
      title:
        metadataTitle ||
        parent ||
        (tracks.length === 1 ? tracks[0].title : basename(dir) || rootName),
      author: head.tags.artist || head.author,
      narrator: narratorList(tracks.map((track) => track.narrator)),
      searchTags: [...search].join(" "),
      embeddedCover: files.find((f) => f.hasCover)?.path || "",
      version: labels.get(head.format) || head.format.toUpperCase(),
      coverPath: coverFor(head, covers),
      tracks,
    };
  });
}

// Rows must come from a complete scan. Browser handles, account IDs, absolute
// paths, and download URLs are deliberately not retained in the snapshot.
export async function buildIndex(
  root,
  rows,
  { previous = [], saved = [], renames = [], signal, trustCache = false } = {},
) {
  // A completed batch can change tags (and therefore both size and hash)
  // while moving a track. Apply the explicit mapping *after* indexing old
  // paths: even a scan between the write and its acknowledgement may have
  // assigned a temporary identity to the destination. A same-path edit is
  // also authoritative, including on disks with coarse modification times.
  const edited = new Set(renames.map(({ to }) => to));
  const byPath = new Map(previous.map((f) => [f.path, f]));
  for (const { from, to } of renames) {
    const prior = byPath.get(from);
    if (!prior || from === to) continue;
    byPath.delete(from);
    byPath.set(to, prior);
  }
  const downloads = new Map(saved.map((f) => [f.localPath, f]));
  const inputs = new Map(rows.map((f) => [f.path, f]));
  // scanDirectory uses book.json for metadata and hides it in the file list.
  for (const path of new Set([...byPath.keys(), ...downloads.keys()])) {
    if (!path || inputs.has(path) || basename(path) !== "book.json") continue;
    try {
      const file = await (await resolveFile(root, path)).getFile();
      inputs.set(path, {
        path,
        size: file.size,
        lastModified: file.lastModified,
        kind: "asset",
        extension: "json",
      });
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
  }
  const files = [];
  const missing = new Map(),
    added = new Map();
  function unique(map, key, value) {
    map.set(key, map.has(key) ? null : value);
  }
  for (const [path, old] of byPath)
    if (!inputs.has(path) && old.sample) unique(missing, old.sample, old);
  const groups = new Map();
  for (const [path, row] of inputs) {
    signal?.throwIfAborted();
    // Some native filenames can't be addressed portably. Keep those visible
    // in the local file list but do not include them in the portable catalog.
    try {
      validateRelativePath(path);
    } catch {
      continue;
    }
    const old = byPath.get(path),
      download = downloads.get(path);
    const file = {
      path,
      size: row.size,
      lastModified: row.lastModified,
      kind: row.kind,
      extension: row.extension,
      title: text(row.title),
      author: text(row.author),
      bookId: String(download?.bookId || row.bookId || old?.bookId || ""),
      fileKey: text(
        download?.fileKey || (old?.size === row.size ? old.fileKey : ""),
      ),
      format: text(
        download?.format || old?.format || inferFormat(path, row.extension),
      ),
    };
    if (file.kind === "audio") {
      file.narrator = tagLabel(row.narrator);
      file.series = terms([tagLabel(row.series), tagLabel(row.seriesIndex)]);
      if (
        trustCache &&
        !edited.has(path) &&
        typeof old?.tags?.narrator === "string" &&
        typeof old.tags.searchTags === "string" &&
        old.size === row.size &&
        old.lastModified === row.lastModified
      ) {
        file.tags = old.tags;
        if (old.hasCover) file.hasCover = true;
        file.sample = old.sample;
      } else {
        const handle = row.handle || (await resolveFile(root, path));
        const blob = await handle.getFile();
        file.sample = await sample(blob);
        const metadata = await readMetadata(blob, { filename: basename(path) });
        file.tags = tagsOf(metadata.fields);
        if (metadata.cover?.data?.length) file.hasCover = true;
      }
      // A mask may introduce an unrelated "[123]" or put a chapter in a
      // folder with a different book.json. Retain the confirmed association
      // across scans and portable imports, but not for a replacement file.
      if (
        old?.trackId &&
        old.extension === file.extension &&
        (edited.has(path) ||
          (old.relocated === true && file.sample === old.sample))
      ) {
        if (old.path !== path || old.relocated === true) {
          file.relocated = true;
          if (row.bookId && String(row.bookId) !== old.bookId) {
            if (!download) file.bookId = old.bookId;
            file.title = text(old.title);
            file.author = text(old.author);
            file.narrator = tagLabel(old.narrator);
            file.series = tagLabel(old.series);
          } else {
            file.title ||= text(old.title);
            file.author ||= text(old.author);
            file.narrator ||= tagLabel(old.narrator);
            file.series ||= tagLabel(old.series);
          }
        }
        file.fileKey ||= old.fileKey;
      }
      if (!old) unique(added, file.sample, file);
    }
    files.push(file);
  }
  const ids = new Set(),
    editionIds = new Set();
  for (const file of files) {
    if (file.kind !== "audio") continue;
    const old =
      byPath.get(file.path) ||
      (added.get(file.sample) && missing.get(file.sample));
    if (
      !old?.trackId ||
      old.extension !== file.extension ||
      (file.bookId && old.bookId && file.bookId !== old.bookId)
    )
      continue;
    if (file.size === old.size) file.fileKey ||= old.fileKey;
    // An explicit new filename may itself carry the intended numbering.
    // For an external move, keep the previous fallback order as before.
    if (
      (old.orderPath || old.path !== file.path) &&
      !(edited.has(file.path) && old.path !== file.path)
    )
      file.orderPath = old.orderPath || old.path;
    file.bookId ||= old.bookId;
    file.format = old.format;
    file.trackId = old.trackId;
    file.editionId = old.editionId;
    file.localBookId = old.localBookId;
    ids.add(file.trackId);
    editionIds.add(file.editionId);
    groups.set(groupOf(file).key, file);
  }
  for (const file of files) {
    signal?.throwIfAborted();
    if (file.kind !== "audio" || file.trackId) continue;
    const group = groupOf(file),
      peer = groups.get(group.key);
    file.editionId =
      peer?.editionId || (await identity(["edition", group.key]));
    file.localBookId =
      peer?.localBookId || "local:" + (await identity(["book", group.book]));
    // The previous directory/album can be reused for a different book.
    // Never attach its new tracks to a relocated book's saved progress.
    if (!peer && editionIds.has(file.editionId)) {
      file.editionId = await identity(crypto.randomUUID());
      file.localBookId = "local:" + file.editionId;
    }
    editionIds.add(file.editionId);
    file.trackId = await identity(["track", file.path, file.sample]);
    if (ids.has(file.trackId))
      file.trackId = await identity(crypto.randomUUID());
    ids.add(file.trackId);
    groups.set(group.key, file);
  }
  // A file may be temporarily absent across several scans. These identities
  // are never treated as present/downloaded or shown as playable tracks.
  const absent = previous
    .filter((f) => f.trackId && !ids.has(f.trackId) && !inputs.has(f.path))
    .slice(-5000);
  const links = await linkedBooks(
    saved.filter((file) => inputs.get(file.localPath)?.kind === "audio"),
  );
  const editions = editionsOf(files, root.name, links);
  const active = new Map(editions.map((e) => [e.id, e]));
  for (const file of absent) {
    const edition = active.get(file.editionId);
    if (!edition) continue;
    edition.missingTracks ||= [];
    edition.missingTracks.push({ id: file.trackId, name: basename(file.path) });
  }
  return { files, absent, editions };
}
