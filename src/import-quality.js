// A suggestion only. No writes, no remote lookups and no changes to the
// import plan. Require stronger matches for local files than for a known
// LitRes edition: an ordinal alone does not identify a chapter or a book.
import { openArchiveReader } from "./archive.js";
import { mp3Meter } from "./mp3-quality.js";
import { parseMp3 } from "./metadata-id3.js";
import { readSyncSafe } from "./metadata-common.js";
import { validateRelativePath } from "./local-files.js";

const fold = (value) =>
  String(value ?? "")
    .trim()
    .normalize("NFC")
    .toLowerCase();
const leaf = (path) => path.split("/").at(-1);
const folder = (path) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const formatDirectory = /^mp3(?:[-_ ]\d{2,3}(?:kbps)?)?$/i;

// Inspect only an archive with the same title and parent as one MP3 set.
// Do not pair bare files, sibling books, or two formats of the same book.
function candidates(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!/\.(mp3|zip)$/i.test(row?.path)) continue;
    const path = row.path;
    try {
      validateRelativePath(path);
    } catch {
      continue;
    }
    if (path.split("/").some((part) => part.startsWith("."))) continue;
    const zip = /\.zip$/i.test(path);
    const dir = folder(path);
    const album = (zip ? /^mp3-zip$/i : formatDirectory).test(leaf(dir))
      ? folder(dir)
      : dir;
    if (!album) continue;
    if (
      zip &&
      fold(leaf(path).replace(/(?:\.mp3)?\.zip$/i, "")) !== fold(leaf(album))
    )
      continue;
    if (!groups.has(album)) groups.set(album, { album, zips: [], mp3: [] });
    const group = groups.get(album);
    (zip ? group.zips : group.mp3).push(row);
  }
  return [...groups.values()].filter(
    ({ zips, mp3 }) =>
      zips.length === 1 &&
      mp3.length &&
      new Set(mp3.map((row) => folder(row.path))).size === 1 &&
      new Set(mp3.map((row) => fold(leaf(row.path)))).size === mp3.length &&
      [zips[0], ...mp3].every((row) => !row.error),
  );
}

async function source(row, getFile) {
  const blob = getFile
    ? await getFile(row)
    : row.handle
      ? await row.handle.getFile()
      : row.file;
  if (
    !blob?.size ||
    (row.size != null && row.size !== blob.size) ||
    (row.lastModified != null && row.lastModified !== blob.lastModified)
  )
    throw new Error("Исходный файл изменился");
  return blob;
}

// Only retain ID3 and the first MPEG header, plus the tail for ID3v1.
// Artwork exceeding this limit is left alone rather than buffered on import.
async function archivedTrack(reader, entry, signal) {
  const meter = mp3Meter(entry.size);
  const head = [],
    tail = new Uint8Array(138);
  let wanted = 10,
    kept = 0;
  await reader.read(
    entry.name,
    (chunk) => {
      meter.push(chunk);
      if (kept < wanted) {
        const n = Math.min(chunk.length, wanted - kept);
        head.push(chunk.slice(0, n));
        kept += n;
        if (kept === 10 && wanted === 10) {
          const header = new Uint8Array(10);
          let index = 0;
          for (const bytes of head) {
            header.set(bytes, index);
            index += bytes.length;
          }
          if (header[0] === 73 && header[1] === 68 && header[2] === 51) {
            wanted =
              14 +
              readSyncSafe(header, 6) +
              (header[3] === 4 && header[5] & 16 ? 10 : 0);
            if (wanted > 4 * 1024 * 1024)
              throw new Error("Слишком большой тег ID3");
            const rest = chunk.slice(n, n + wanted - kept);
            head.push(rest);
            kept += rest.length;
          }
        }
      }
      if (chunk.length < tail.length) tail.copyWithin(0, chunk.length);
      const last = chunk.subarray(-tail.length);
      tail.set(last, tail.length - last.length);
    },
    { signal },
  );
  const tags = await parseMp3(new Blob([...head, tail]));
  return { ...meter.result(), tags };
}

async function looseTrack(row, file, signal) {
  // inspectSources already walks the MP3 bytes to fingerprint this exact
  // selection. Reuse only its frame measurement, never a filename bitrate.
  const measured = row.audioQuality;
  if (
    row.fingerprint &&
    row.file === file &&
    row.size === file.size &&
    row.lastModified === file.lastModified &&
    measured &&
    [
      measured.bitrate,
      measured.seconds,
      measured.channels,
      measured.sampleRate,
    ].every((n) => Number.isFinite(n) && n > 0)
  )
    return { ...measured, tags: await parseMp3(file) };
  const meter = mp3Meter(file.size);
  for (let start = 0; start < file.size; start += 256 * 1024) {
    signal?.throwIfAborted();
    meter.push(
      new Uint8Array(await file.slice(start, start + 256 * 1024).arrayBuffer()),
    );
  }
  return { ...meter.result(), tags: await parseMp3(file) };
}

const shared = [
  "album",
  "albumArtist",
  "artist",
  "narrator",
  "year",
  "series",
  "seriesIndex",
];
function matches(a, b, edition) {
  if (
    a.sampleRate !== b.sampleRate ||
    a.channels !== b.channels ||
    Math.abs(a.seconds - b.seconds) >
      Math.min(0.15, Math.max(0.027, a.seconds * 0.001)) ||
    a.tags.warnings.length ||
    b.tags.warnings.length
  )
    return false;
  for (const field of [...shared, "title", "track", "disc"]) {
    const left = fold(a.tags.fields[field]),
      right = fold(b.tags.fields[field]);
    if (left !== right) return false;
    if (left && shared.includes(field)) {
      if (edition.has(field) && edition.get(field) !== left) return false;
      edition.set(field, left);
    }
  }
  return true;
}

async function compare(
  { album, zips: [zip], mp3 },
  { signal, getFile, onProgress },
) {
  const reader = await openArchiveReader(await source(zip, getFile), {
    signal,
  });
  if (reader.entries.length !== mp3.length) return;
  const entries = new Map();
  const dirs = new Set();
  for (const entry of reader.entries) {
    if (!/\.mp3$/i.test(entry.name)) return;
    const dir = folder(entry.name);
    dirs.add(dir);
    if (dirs.size > 1) return;
    const inner = dir.split("/").filter(Boolean);
    if (formatDirectory.test(inner.at(-1))) inner.pop();
    if (
      inner.length &&
      (inner.length !== 1 || fold(inner[0]) !== fold(leaf(album)))
    )
      return;
    entries.set(fold(leaf(entry.name)), entry);
  }
  if (mp3.some((row) => !entries.has(fold(leaf(row.path))))) return;
  let sumDirect = 0,
    sumZip = 0,
    seconds = 0,
    better = "equal";
  const edition = new Map();
  for (const row of mp3) {
    signal?.throwIfAborted();
    onProgress?.({ path: row.path, archivePath: zip.path });
    const packed = await archivedTrack(
      reader,
      entries.get(fold(leaf(row.path))),
      signal,
    );
    const direct = await looseTrack(row, await source(row, getFile), signal);
    signal?.throwIfAborted();
    if (!matches(direct, packed, edition)) return;
    const delta = packed.bitrate - direct.bitrate;
    if (delta) {
      const choice = delta > 0 ? "archive" : "tracks";
      if (better !== "equal" && better !== choice) return;
      better = choice;
    }
    sumDirect += direct.bitrate * direct.seconds;
    sumZip += packed.bitrate * direct.seconds;
    seconds += direct.seconds;
  }
  const archiveBitrate = Math.round(sumZip / seconds),
    directBitrate = Math.round(sumDirect / seconds);
  if (Math.abs(archiveBitrate - directBitrate) < 2) better = "equal";
  const reason =
    better === "archive"
      ? "У MP3 в ZIP выше битрейт. Для прослушивания потребуется распаковка."
      : better === "tracks"
        ? "У отдельных MP3 выше битрейт. Их можно слушать сразу."
        : "Битрейт сопоставим. Отдельные MP3 можно слушать без распаковки.";
  return {
    archivePath: zip.path,
    paths: mp3.map((row) => row.path),
    better,
    reason,
    archiveBitrate,
    directBitrate,
  };
}

export async function recommendImportMp3(rows, options = {}) {
  const { signal } = options;
  signal?.throwIfAborted();
  const result = [];
  for (const group of candidates(rows)) {
    signal?.throwIfAborted();
    try {
      const suggestion = await compare(group, options);
      if (suggestion) result.push(suggestion);
    } catch (error) {
      signal?.throwIfAborted();
      if (error?.name === "AbortError") throw error;
      // A corrupt or stale source cannot be recommended. Other books are independent.
    }
  }
  signal?.throwIfAborted();
  return result;
}
