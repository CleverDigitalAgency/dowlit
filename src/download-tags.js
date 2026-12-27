// Preparation runs on the verified temporary file, before it is committed.
// No writes, network requests or access to the user's directory here.
import { chapterName } from "./chapter-name.js";
import { MAX_COVER, validateChanges } from "./metadata-common.js";
import { parseMp3, writeMp3 } from "./metadata-id3.js";
import { parseMp4, writeMp4 } from "./metadata-mp4.js";

const imageCache = new WeakMap();
const maxEmbedded = 256 * 1024;

async function embeddedCover(cover) {
  if (!cover.size || cover.size > MAX_COVER) return null;
  if (cover.size > maxEmbedded) {
    // The full cover stays in cover.jpg. Avoid repeating a multi-megabyte
    // image hundreds of times in an MP3 edition.
    const bitmap = await createImageBitmap(cover);
    try {
      const scale = Math.min(1, 768 / Math.max(bitmap.width, bitmap.height));
      const canvas = new OffscreenCanvas(
        Math.max(1, Math.round(bitmap.width * scale)),
        Math.max(1, Math.round(bitmap.height * scale)),
      );
      const g = canvas.getContext("2d", { alpha: false });
      g.fillStyle = "#fff";
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.88, 0.74, 0.58]) {
        cover = await canvas.convertToBlob({ type: "image/jpeg", quality });
        if (cover.size <= maxEmbedded) break;
      }
    } finally {
      bitmap.close();
    }
    if (cover.size > maxEmbedded) return null;
  }
  const data = new Uint8Array(await cover.arrayBuffer());
  const picture = { data, mime: data[0] === 137 ? "image/png" : "image/jpeg" };
  validateChanges({ cover: picture });
  return picture;
}

export function pictureFor(cover) {
  if (!imageCache.has(cover))
    imageCache.set(
      cover,
      embeddedCover(cover).catch(() => null),
    );
  return imageCache.get(cover);
}

const clean = (s) =>
  typeof s === "string" || typeof s === "number"
    ? String(s)
        .replace(/[\u0000-\u001f]+/g, " ")
        .trim()
    : "";
const names = (list) =>
  Array.isArray(list)
    ? [...new Set(list.map(clean).filter(Boolean))].join(", ")
    : clean(list);
const index = (value) =>
  Number.isInteger(value) && value > 0 && value <= 65535 ? value : 0;
const embeddedChapter = (fields, book) =>
  chapterName(fields.title, { title: book.title, album: fields.album });

export async function readMp3Chapter(blob, book = {}, signal) {
  signal?.throwIfAborted();
  try {
    const { fields } = await parseMp3(blob);
    signal?.throwIfAborted();
    return embeddedChapter(fields, book);
  } catch {
    signal?.throwIfAborted();
    return "";
  }
}

function tagChanges(fields, book, chapter, track, total, mp3, singleDisc) {
  const title = clean(book.title);
  const author = names(book.authors);
  const series = book.series?.[0];
  const ordinal = index(track);
  const count = index(total);
  const number = String(ordinal).padStart(
    Math.max(3, String(count).length),
    "0",
  );
  const changes = {};
  function put(key, value) {
    if (value && value !== fields[key]) changes[key] = value;
  }
  // A genuine chapter title can include punctuation and numbering that the
  // filename omits. Keep the original title frame in this case.
  if (!embeddedChapter(fields, book))
    put("title", chapter || (ordinal && count > 1 ? "Часть " + number : title));
  put("artist", author);
  put("albumArtist", author);
  put("album", title);
  put("narrator", names(book.narrators));
  put("series", clean(series?.name ?? series));
  put("seriesIndex", clean(series?.order));
  const year = clean(book.year);
  if (/^[1-9]\d{3}$/.test(year) && !fields.year.startsWith(year))
    put("year", year);
  // MP4 stores numbers as unsigned integers. ID3 TRCK is a string and a
  // number of older players sort this string lexicographically.
  if (ordinal) {
    const trackNumber = mp3 ? number : String(ordinal);
    put("track", count >= ordinal ? trackNumber + "/" + count : trackNumber);
    if (singleDisc && fields.disc) put("disc", "1/1");
  }
  return changes;
}

export async function prepareDownloadAudio(
  blob,
  {
    format,
    book = {},
    track,
    total,
    chapter,
    cover,
    writeTags = true,
    singleDisc = false,
    signal,
  } = {},
) {
  signal?.throwIfAborted();
  const result = {
    blob,
    chapter: chapterName(chapter, book),
    changed: false,
    warning: "",
  };
  const mp3 = /^mp3(?:-\d+|-vbr)?$/i.test(format);
  if (!mp3 && !/^(?:m4a|m4b|mp4)$/i.test(format)) return result;
  try {
    const parsed = await (mp3 ? parseMp3(blob) : parseMp4(blob));
    signal?.throwIfAborted();
    result.chapter = embeddedChapter(parsed.fields, book) || result.chapter;
    if (!writeTags) return result;
    const readOnly =
      mp3 &&
      parsed.frames.some(
        (frame) => frame.raw[8] & (parsed.version === 3 ? 0x20 : 0x10),
      );
    if (!parsed.editable || parsed.warnings.length || readOnly) {
      result.warning =
        parsed.warnings.join(". ") || "В файле есть теги только для чтения";
      return result;
    }
    const changes = tagChanges(
      parsed.fields,
      book,
      result.chapter,
      track,
      total,
      mp3,
      singleDisc,
    );
    const hasArt = mp3
      ? parsed.frames.some((frame) => frame.id === "APIC")
      : parsed.entries.some((entry) => entry.type === "covr");
    if (cover && !hasArt) {
      const picture = await pictureFor(cover);
      signal?.throwIfAborted();
      if (picture) changes.cover = picture;
      else result.warning = "Не удалось добавить обложку в теги";
    }
    if (!Object.keys(changes).length) return result;
    validateChanges(changes);
    const tagged = await (mp3
      ? writeMp3(blob, changes, { legacyPlayers: true })
      : writeMp4(blob, changes));
    signal?.throwIfAborted();
    result.blob = tagged;
    result.changed = true;
  } catch (error) {
    signal?.throwIfAborted();
    result.warning = writeTags
      ? error.message || "Не удалось обновить теги"
      : "";
  }
  return result;
}
