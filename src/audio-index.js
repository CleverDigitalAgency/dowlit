import { db } from "./db.js";
import { readMetadata } from "./metadata.js";
import {
  isLibrarySystemPath,
  matchPaths,
  resolveFile,
  resolveSpelling,
  validateRelativePath,
} from "./local-files.js";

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
  ["mp3-vbr", "MP3 · переменный битрейт"],
]);
const chapterName = (name) =>
  /^(?:(?:глава|часть|chapter|track|part)[ _.-]*)?\d+/i.test(name);
const isFormat = (name) =>
  labels.has(name) ||
  /^mp3-\d{2,4}$/.test(name) ||
  ["mp3", "m4b", "m4a"].includes(name);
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
    genre: tagLabel(fields.genre),
    series: tagLabel(fields.series),
    seriesIndex: tagLabel(fields.seriesIndex),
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
    .findLast((component) => /^mp3-(\d{2,4}|vbr|zip)$/i.test(component));
  if (folder) return folder.toLowerCase();
  const match = /(?:mp3[ _.-]*(\d{2,4})\b|\b(\d{2,4})\s*(?:kbps|кбит))/i.exec(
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
function editionsOf(files, rootName, links, rows) {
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
        localId: rows.get(f.path)?.localId,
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
    const manualTitle = tagLabel(head.manualTitle);
    const metadataTitle =
      manualTitle ||
      head.tags.album ||
      (tracks.length === 1 ? head.tags.title : "") ||
      head.title;
    return {
      id,
      bookId: head.bookId || head.localBookId,
      manualTitle,
      metadataTitle,
      title:
        metadataTitle ||
        parent ||
        (tracks.length === 1 ? tracks[0].title : basename(dir) || rootName),
      author: head.tags.artist || head.author,
      genre: tagLabel(head.tags.genre),
      series: tagLabel(head.tags.series),
      seriesIndex: tagLabel(head.tags.seriesIndex),
      narrator: narratorList(tracks.map((track) => track.narrator)),
      searchTags: [...search].join(" "),
      embeddedCover: files.find((f) => f.hasCover)?.path || "",
      version: [
        ...new Set(
          files.map(
            (f) =>
              labels.get(f.format) ||
              f.format.toUpperCase().replace(/^MP3-(\d+)$/, "MP3 · $1 кбит/с"),
          ),
        ),
      ].join(" · "),
      coverPath: coverFor(head, covers),
      tracks,
    };
  });
}

// The player and SQLite can open a cached edition before the first rescan
// after an upgrade. Keep real missing tracks, but hide old system entries.
export function playableEdition(item) {
  const tracks = item.tracks.filter((t) => !isLibrarySystemPath(t.path));
  if (!tracks.length) return null;
  const edition = { ...item, tracks };
  if (tracks.length !== item.tracks.length)
    edition.systemTracks = new Map(
      item.tracks
        .filter((t) => isLibrarySystemPath(t.path))
        .map((t) => [t.id, t.path]),
    );
  if (item.missingTracks)
    edition.missingTracks = item.missingTracks.filter(
      (t) => !isLibrarySystemPath(t.name),
    );
  return edition;
}

// Recover only a known system-file playhead. An unrelated missing chapter
// must retain its original position so the user can reconnect the file.
export function playableProgress(
  edition,
  state,
  systemTracks = edition.systemTracks,
) {
  const path = systemTracks?.get(state?.trackId);
  if (!path) return state;
  const original = path.replace(/(^|\/)\._([^/]+)$/, "$1$2");
  const track =
    edition.tracks.find((t) => t.path === original) || edition.tracks[0];
  return { ...state, trackId: track.id, position: 0 };
}

const isSidecar = (path) => /(^|\/)book\.json$/.test(path);

// scanDirectory consumes book.json but records its directory as enumerated
// by the volume. Older scans could also retain the spelling used at write
// time. A folder containing just a sidecar has no visible row, so check
// both handles before treating two accessible names as one file.
export async function sidecarAliases(root, rows, paths, signal) {
  const observed = new Set();
  for (const { manifestBase } of rows)
    if (typeof manifestBase === "string")
      observed.add(manifestBase ? manifestBase + "/book.json" : "book.json");
  const onDisk = resolveSpelling(observed);
  const visible = new Set([...observed].map((p) => p.normalize("NFC")));
  const standalone = new Map();
  const handles = new Map();
  async function lookup(path) {
    if (!handles.has(path))
      handles.set(
        path,
        resolveFile(root, path).catch((error) => {
          if (error.name !== "NotFoundError") throw error;
          return null;
        }),
      );
    return handles.get(path);
  }
  const aliases = new Map();
  for (const path of new Set(paths)) {
    if (!isSidecar(path)) continue;
    const key = path.normalize("NFC");
    let actual = onDisk(path);
    if (actual === path && visible.has(key)) continue;
    signal?.throwIfAborted();
    const source = await lookup(path);
    // With no sibling file to carry manifestBase, prefer the resolved path,
    // then a live scan entry. Do not collapse separately enumerated names.
    if (!visible.has(key)) {
      if (!source) continue;
      const resolved = (await root.resolve?.(source))?.join("/");
      if (!standalone.has(key))
        standalone.set(
          key,
          resolved?.normalize("NFC") === key ? resolved : path,
        );
      actual = standalone.get(key);
      if (actual === path) continue;
    }
    if (source) {
      const target = await lookup(actual);
      if (
        !target ||
        (source !== target && !(await source.isSameEntry?.(target)))
      )
        continue;
    }
    aliases.set(path, actual);
  }
  return aliases;
}

// Rows must come from a complete scan. Browser handles, account IDs, absolute
// paths, and download URLs are deliberately not retained in the snapshot.
export async function buildIndex(
  root,
  rows,
  {
    previous = [],
    saved = [],
    renames = [],
    signal,
    trustCache = false,
    known = new Map(),
  } = {},
) {
  // Before this filter existed, portable catalogs and Chrome caches could
  // both supply AppleDouble files as tracks or as missing-file candidates.
  rows = rows.filter((f) => !isLibrarySystemPath(f.path));
  previous = previous.filter((f) => !isLibrarySystemPath(f.path));
  known = new Map([...known].filter(([, f]) => !isLibrarySystemPath(f.path)));
  saved = saved.filter((f) => !isLibrarySystemPath(f.localPath));
  const inputs = new Map(rows.map((f) => [f.path, f]));
  const onDisk = resolveSpelling(inputs.keys());
  const byPath = new Map(previous.map((f) => [f.path, f]));
  if (renames.length) {
    const sourcePath = matchPaths(
      renames.map((r) => r.from),
      resolveSpelling(byPath.keys()),
    );
    const targetPath = matchPaths(
      renames.map((r) => r.to),
      onDisk,
    );
    renames = renames.map((r) => ({
      ...r,
      from: sourcePath(r.from),
      to: isSidecar(r.to) ? r.to : targetPath(r.to),
    }));
  }
  const savedPath = matchPaths(
    saved.map((f) => f.localPath),
    onDisk,
  );
  saved = saved.map((f) => {
    if (isSidecar(f.localPath)) return f;
    const localPath = savedPath(f.localPath);
    return localPath === f.localPath ? f : { ...f, localPath };
  });
  // A completed batch can change tags (and therefore both size and hash)
  // while moving a track. Apply the explicit mapping *after* indexing old
  // paths: even a scan between the write and its acknowledgement may have
  // assigned a temporary identity to the destination. A same-path edit is
  // also authoritative, including on disks with coarse modification times.
  const edited = new Set(
    renames.filter((r) => !r.external).map(({ to }) => to),
  );
  // Snapshot all sources before writing destinations, including A ↔ B swaps.
  const moves = renames
    .filter(({ from, to }) => from !== to && byPath.has(from))
    .map(({ from, to }) => ({ from, to, prior: byPath.get(from) }));
  for (const { from } of moves) byPath.delete(from);
  for (const { to, prior } of moves) byPath.set(to, prior);
  // A copied library may change its Unicode form without an explicit move.
  const previousPath = matchPaths(byPath.keys(), onDisk);
  for (const [path, prior] of byPath) {
    if (isSidecar(path)) continue;
    const actual = previousPath(path);
    if (actual === path) continue;
    byPath.delete(path);
    byPath.set(actual, prior);
  }
  // A displaced recording may return after a different file has occupied
  // its old path. A confirmed profile identity is stronger than a path hint.
  for (const row of rows) {
    const prior = known.get(row.localId);
    if (prior) byPath.set(row.path, prior);
  }
  const downloads = new Map(saved.map((f) => [f.localPath, f]));
  const aliases = await sidecarAliases(
    root,
    rows,
    [...inputs.keys(), ...downloads.keys(), ...byPath.keys()],
    signal,
  );
  for (const [alias, actual] of aliases) {
    for (const map of [inputs, byPath, downloads]) {
      const row = map.get(alias);
      if (!row) continue;
      const exact = map.get(actual);
      // Prefer a live exact link. A duplicate left by 1.11.0 may lack
      // the download key while its alternate spelling still has it.
      if (
        !exact ||
        (!exact.fileKey &&
          row.fileKey &&
          (!exact.bookId || exact.bookId === row.bookId))
      )
        map.set(actual, row);
      map.delete(alias);
    }
  }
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
  const previousSamples = new Map(),
    samples = new Map();
  function unique(map, key, value) {
    map.set(key, map.has(key) ? null : value);
  }
  for (const old of previous)
    if (old.sample) unique(previousSamples, old.sample, old);
  const groups = new Map(),
    books = new Map();
  for (const [path, row] of inputs) {
    signal?.throwIfAborted();
    // Some native filenames can't be addressed portably. Keep those visible
    // in the local file list but do not include them in the portable catalog.
    try {
      validateRelativePath(path);
    } catch {
      continue;
    }
    let old = byPath.get(path);
    const download = downloads.get(path);
    if (
      row.fingerprint &&
      old?.fingerprint &&
      old.fingerprint !== row.fingerprint &&
      !edited.has(path) &&
      !old.bookId
    ) {
      byPath.delete(path);
      old = null;
    }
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
        download?.outputFormat ||
          download?.format ||
          old?.format ||
          inferFormat(path, row.extension),
      ),
    };
    if (file.kind === "audio") {
      if (row.fingerprint) file.fingerprint = row.fingerprint;
      file.narrator = tagLabel(row.narrator);
      file.series = terms([tagLabel(row.series), tagLabel(row.seriesIndex)]);
      if (
        trustCache &&
        !edited.has(path) &&
        typeof old?.tags?.narrator === "string" &&
        typeof old.tags.genre === "string" &&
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
          ((old.relocated === true || old.path !== path) &&
            file.sample === old.sample))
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
      unique(samples, file.sample, file);
    }
    files.push(file);
  }
  const reserved = new Set(files.map((file) => byPath.get(file.path)?.trackId));
  const ids = new Set(),
    bookIds = new Set(previous.map((file) => file.localBookId)),
    editionIds = new Set(previous.map((file) => file.editionId));
  for (const file of files) {
    if (file.kind !== "audio") continue;
    const match = samples.get(file.sample) && previousSamples.get(file.sample);
    const old =
      byPath.get(file.path) ||
      (match &&
        !reserved.has(match.trackId) &&
        !inputs.has(match.path) &&
        (!file.fingerprint ||
          !match.fingerprint ||
          file.fingerprint === match.fingerprint) &&
        match);
    if (
      old &&
      !old.bookId &&
      !edited.has(file.path) &&
      old.sample !== file.sample
    )
      continue;
    // A local title is attached to the recording, never to an inferred
    // numeric folder name (e.g. a new folder called "Collection [2025]").
    if (
      old?.manualTitle &&
      !downloads.has(file.path) &&
      !old.bookId &&
      (edited.has(file.path) || old.sample === file.sample)
    ) {
      file.bookId = "";
      file.manualTitle = tagLabel(old.manualTitle);
    }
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
    if (!file.manualTitle) {
      const group = groupOf(file);
      groups.set(group.key, file);
      books.set(group.book, file.localBookId);
    }
  }
  for (const file of files) {
    signal?.throwIfAborted();
    if (file.kind !== "audio" || file.trackId) continue;
    const group = groupOf(file),
      peer = groups.get(group.key);
    const localId = inputs.get(file.path).localId;
    file.editionId =
      peer?.editionId ||
      (await identity(["edition", group.key, localId || file.sample]));
    file.localBookId =
      books.get(group.book) ||
      "local:" + (await identity(["book", group.book]));
    // The previous directory/album can be reused for a different book.
    // Never attach its new tracks to a relocated book's saved progress.
    if (!peer && editionIds.has(file.editionId)) {
      file.editionId = await identity(crypto.randomUUID());
    }
    if (!books.has(group.book) && bookIds.has(file.localBookId))
      file.localBookId = "local:" + file.editionId;
    books.set(group.book, file.localBookId);
    editionIds.add(file.editionId);
    file.trackId = await identity([
      "track",
      file.path,
      file.fingerprint || file.sample,
    ]);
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
  // Portable catalog paths must be unique. Keep displaced identities in the
  // profile only, including those whose former path is already in use.
  const unavailable = [...known]
    .filter(([, f]) => {
      if (ids.has(f.trackId)) return false;
      // Another tab may have assigned a provisional ID while an editor
      // finished writing the new tags. The acknowledged copy is present.
      const current = inputs.get(f.path);
      return !(
        edited.has(f.path) &&
        current?.fingerprint &&
        current.fingerprint === f.fingerprint &&
        current.lastModified === f.lastModified
      );
    })
    .slice(-5000);
  const links = await linkedBooks(
    saved.filter((file) => inputs.get(file.localPath)?.kind === "audio"),
  );
  const editions = editionsOf(files, root.name, links, inputs);
  const active = new Map(editions.map((e) => [e.id, e]));
  const missingTracks = new Map(absent.map((f) => [f.trackId, f]));
  for (const [, file] of unavailable) missingTracks.set(file.trackId, file);
  for (const file of missingTracks.values()) {
    const edition = active.get(file.editionId);
    if (!edition) continue;
    edition.missingTracks ||= [];
    edition.missingTracks.push({ id: file.trackId, name: basename(file.path) });
  }
  return { files, absent, editions, unavailable };
}

// The preview and the commit use the same grouping rules. These are logical
// books only. No media file or embedded tag is modified.
export function groupTracks(tracks, mode, title, rootName) {
  const groups = new Map();
  for (const track of tracks) {
    const dir = dirname(track.path);
    const key = mode === "files" ? track.id : mode === "folders" ? dir : "";
    if (!groups.has(key)) {
      const name =
        mode === "files"
          ? track.title || basename(track.path)
          : mode === "folders"
            ? basename(dir) || rootName
            : title;
      groups.set(key, { title: tagLabel(name), tracks: [] });
    }
    groups.get(key).tracks.push(track);
  }
  return [...groups.values()];
}

// Work on the private IndexedDB snapshot. Give every changed membership a
// fresh ID so that a late write from an old player tab or portable device
// cannot undo the move. A title-only change needs no progress migration.
export async function regroupIndex(index, selected, { mode, title }) {
  if (!selected.length || !["named", "files", "folders"].includes(mode))
    throw new Error("Выберите аудиофайлы и способ группировки.");
  const picked = new Map(selected.map((t) => [t.id, t]));
  const files = new Map(
    index.files.filter((f) => f.kind === "audio").map((f) => [f.trackId, f]),
  );
  const affected = index.editions.filter((e) =>
    e.tracks.some((t) => picked.has(t.id)),
  );
  const sources = new Map(affected.map((e) => [e.id, e]));
  const tracks = new Map();
  const remaining = [];
  const stale =
    "Состав библиотеки изменился. Обновите список файлов и выберите главы заново.";
  for (const edition of affected) {
    if (edition.missingTracks?.length)
      throw new Error(
        "В книге «" +
          edition.title +
          "» есть пропавшие главы. Сначала верните их в папку.",
      );
    const rest = [];
    for (const track of edition.tracks) {
      const file = files.get(track.id),
        pick = picked.get(track.id);
      if (
        !file ||
        file.editionId !== edition.id ||
        (pick && (pick.path !== track.path || pick.editionId !== edition.id))
      )
        throw new Error(stale);
      if (file.bookId || file.fileKey)
        throw new Error(
          "Можно объединять только локальные файлы без привязки к ЛитРес.",
        );
      tracks.set(track.id, track);
      if (!pick) rest.push(track);
    }
    if (rest.length) remaining.push({ title: edition.title, tracks: rest });
  }
  if (
    selected.length !== picked.size ||
    selected.some((t) => !tracks.has(t.id))
  )
    throw new Error(stale);
  const groups = groupTracks(
    selected.map((t) => tracks.get(t.id)),
    mode,
    title,
    index.rootName,
  );
  for (const group of [...groups, ...remaining]) {
    if (!group.title) throw new Error("Укажите название аудиокниги.");
    const members = group.tracks.map((t) => files.get(t.id));
    const first = members[0],
      old = sources.get(first.editionId);
    const same =
      members.length === old.tracks.length &&
      members.every((f) => f.editionId === old.id);
    const id = same ? old.id : await identity(crypto.randomUUID());
    for (const file of members) {
      file.manualTitle = group.title;
      file.editionId = id;
      if (!same) file.localBookId = "local:" + id;
    }
  }
  const records = index.files.filter(
    (f) => f.kind !== "audio" || tracks.has(f.trackId),
  );
  const rows = new Map([...tracks.values()].map((t) => [t.path, t]));
  const editions = editionsOf(records, index.rootName, new Map(), rows);
  index.editions = [
    ...index.editions.filter((e) => !sources.has(e.id)),
    ...editions,
  ];
  return { affected, editions: editions.filter((e) => !sources.has(e.id)) };
}
