// One book, no filesystem writes. Keep the preview serializable, including
// when hundreds of tracks share the same cover.
import {
  audioPosition,
  fileChapter,
  numberedMp3,
  optimizedBookFolder,
} from "./core.js";
import { chapterName } from "./chapter-name.js";
import { pictureFor } from "./download-tags.js";
import { validateRelativePath } from "./local-files.js";
import { validateChanges } from "./metadata-common.js";
import { parseMp3 } from "./metadata-id3.js";
import { parseMp4 } from "./metadata-mp4.js";
import { writeMetadata } from "./metadata.js";

const clean = (value) =>
  typeof value === "string" || typeof value === "number"
    ? String(value)
        .replace(/[\x00-\x1f]+/g, " ")
        .trim()
    : "";
const list = (values) => [
  ...new Set(
    (Array.isArray(values) ? values : [values])
      .map((v) => clean(v?.name ?? v))
      .filter(Boolean),
  ),
];
const folded = (path) => path.normalize("NFC").toLowerCase();
const filename = (path) => path.slice(path.lastIndexOf("/") + 1);
const directory = (path) => path.slice(0, path.lastIndexOf("/") + 1);
const numberPrefix =
  /^(?:(?:часть|глава|трек|track|chapter|part)[ ._№#-]*)?(\d{1,6})(?=[\s._—–-])/iu;

export async function readyChanges(changes, coverFile) {
  const result = { ...changes };
  if (result.cover === true) {
    const cover = coverFile && (await pictureFor(coverFile));
    if (!cover) throw Error("Не удалось прочитать обложку книги.");
    result.cover = cover;
  }
  validateChanges(result);
  return result;
}

export async function changedFile(file, path, changes, coverFile) {
  return writeMetadata(file, await readyChanges(changes, coverFile), {
    filename: path,
  });
}

async function audioFields(file, mp3) {
  const data = await (mp3 ? parseMp3(file) : parseMp4(file));
  if (
    !data.editable ||
    (mp3 &&
      data.frames.some((f) => f.raw[8] & (data.version === 3 ? 0x20 : 0x10)))
  )
    throw Error(data.warnings.join(". ") || "Теги доступны только для чтения.");
  const cover = mp3
    ? data.frames.some((f) => f.id === "APIC")
    : data.entries.some((e) => e.type === "covr");
  return { ...data.fields, cover };
}

// The original format can differ from the output MP3 bitrate after comparing
// the archive. File keys identify entries, but are never themselves ordinals.
function manifestIndex(files) {
  const paths = new Map(),
    keys = new Map();
  for (const entry of files) {
    if (!entry || entry.fragment) continue;
    for (const [map, value] of [
      [paths, entry.path],
      [keys, entry.key],
    ]) {
      if (!value) continue;
      const id = map === paths ? folded(value) : value;
      map.set(id, map.has(id) ? null : entry);
    }
  }
  return (row) => {
    const byPath = paths.get(folded(row.path));
    const byKey = keys.get(row.fileKey);
    if (
      byPath === null ||
      byKey === null ||
      (byPath && row.fileKey && byPath.key !== row.fileKey)
    )
      throw Error("Файл связан с разными главами.");
    return byKey || byPath;
  };
}

function orderTracks(book, group) {
  const linked = group.filter((r) => r.entry);
  if (linked.length) {
    if (
      linked.length !== group.length ||
      new Set(group.map((r) => r.entry.format)).size !== 1 ||
      new Set(group.map((r) => r.entry.key ?? r.entry)).size !== group.length
    )
      return;
    // Retain the positions of missing tracks in an incomplete download.
    return group.map(({ entry }) => audioPosition(book, entry));
  }
  // Local tracks without a manifest. Never rely on directory iteration order,
  // close a gap caused by a missing track or treat a second disc as a sequel.
  for (const numbers of [
    group.map(({ from }) => Number(numberPrefix.exec(filename(from))?.[1])),
    group.map(({ fields }) =>
      Number(/^(\d+)(?:\/\d+)?$/.exec(fields.track)?.[1]),
    ),
  ]) {
    if (numbers.some(Number.isNaN) || new Set(numbers).size !== group.length)
      continue;
    const start = Math.min(...numbers);
    if (start > 1 || Math.max(...numbers) - start + 1 !== numbers.length)
      continue;
    return numbers.map((n) => ({
      track: n + 1 - start,
      total: numbers.length,
    }));
  }
  if (group.length === 1) {
    const name = filename(group[0].from);
    if (
      !numberPrefix.test(name) ||
      folded(name.replace(/\.[^.]+$/, "")) === folded(book.title)
    )
      return [{ track: 1, total: 1 }];
  }
}

// Old ID3 tags can label Windows-1251 text as Latin-1. Restrict repair to a
// Russian book and a whole string of high bytes that decodes as Cyrillic.
// In particular, leave ordinary foreign names with accented letters alone.
function readableTitle(value, book) {
  if (
    !/[а-яё]/iu.test(book.title) ||
    !/[À-ÿ¨¸]{4,}/u.test(value) ||
    /\p{L}/u.test(value.replace(/[À-ÿ¨¸]/gu, ""))
  )
    return value;
  const decoded = value.replace(/[À-ÿ¨¸]/gu, (letter) => {
    if (letter === "¨") return "Ё";
    if (letter === "¸") return "ё";
    return String.fromCharCode(letter.charCodeAt(0) + 0x350);
  });
  return /[аеёиоуыэюя]/iu.test(decoded) ? decoded : value;
}

function planTrack(
  row,
  book,
  position,
  cover,
  flattenDiscs,
  anthology = false,
) {
  const { from, fields, entry, mp3 } = row;
  const { track, total } = position;
  const number = String(track).padStart(Math.max(3, String(total).length), "0");
  const context = { title: book.title, album: fields.album };
  const title = readableTitle(fields.title, book);
  // A one-file edition may have a short version of the full book title.
  // Do not strip the first sentence (or a leading number) as a track prefix.
  const shortBookTitle =
    total === 1 && title && folded(book.title).startsWith(folded(title) + ". ");
  const existing = chapterName(title, shortBookTitle ? {} : context);
  const wholeBook =
    total === 1 &&
    book.title &&
    (!mp3 ||
      folded(book.title) === folded(title) ||
      folded(book.title) === folded(filename(from).replace(/\.[^.]+$/, "")));
  const providerName =
    total === 1 &&
    entry &&
    /^\d{4}[-_ .]\d{2}[-_ .]\d{2}[-_ .]/.test(entry.filename);
  const fallback =
    !existing &&
    !wholeBook &&
    !providerName &&
    ((entry && fileChapter(book, entry)) ||
      (numberPrefix.test(filename(from))
        ? chapterName(filename(from), context)
        : ""));
  const label =
    existing ||
    (fallback && chapterName(readableTitle(fallback, book), context)) ||
    "";
  // Some tags use a bare, unpadded track number and a space. Do not strip
  // unrelated numbers such as the year in “1984 год”.
  const prefix = /^(\d{1,3})\s+(?=\p{L})/u.exec(label);
  const chapter =
    prefix && !shortBookTitle && Number(prefix[1]) === track
      ? chapterName(label.slice(prefix[0].length), context)
      : label;
  if (mp3) row.to = directory(row.to) + numberedMp3(track, total, chapter);
  const put = (key, value) => {
    if (value && fields[key] !== value) row.changes[key] = value;
  };
  const authors = book.authors.join(", ");
  if (!anthology || !fields.artist) put("artist", authors);
  put("albumArtist", authors);
  put("album", book.title);
  put("narrator", book.narrators.join(", "));
  put("series", book.series[0]?.name);
  put("seriesIndex", clean(book.series[0]?.order));
  const year = clean(book.year);
  if (/^[1-9]\d{3}$/.test(year) && !fields.year.startsWith(year))
    put("year", year);
  // A single M4B/M4A holds the whole book. An automatically inferred chapter
  // from a provider's source filename is never a better book title.
  if (wholeBook && (!mp3 || !existing)) put("title", book.title);
  else if (
    existing ||
    /(?:глава|часть|диск|chapter|part|disc)\s*[№#]?\s*\d/iu.test(title) ||
    /^\d+[ ._-]+\d+$/.test(title)
  )
    put("title", title);
  else put("title", chapter || (total === 1 ? book.title : number));
  put("track", (mp3 ? number : track) + "/" + total);
  if (flattenDiscs && fields.disc) put("disc", "1/1");
  if (!fields.cover && cover) row.changes.cover = true;
}

function bookFields(input) {
  const series = Array.isArray(input.series) ? input.series[0] : input.series;
  const book = {
    ...input,
    title: clean(input.title),
    authors: list(input.authors ?? input.author),
    narrators: list(input.narrators ?? input.narrator),
    series: series
      ? [
          {
            name: clean(series.name ?? series),
            order: series.order ?? input.seriesIndex,
          },
        ]
      : [],
    files: Array.isArray(input.files) ? input.files.filter(Boolean) : [],
  };
  return book;
}

export async function planExtracted(
  input,
  file,
  entry,
  track,
  total,
  coverFile,
) {
  const book = bookFields(input);
  const from = entry.name.split("/").at(-1);
  const row = { from, to: from, changes: {}, mp3: true, fields: {} };
  try {
    row.fields = await audioFields(file, true);
    planTrack(
      row,
      book,
      { track, total },
      coverFile && (await pictureFor(coverFile)),
      true,
    );
  } catch {
    // A read-only tag does not disqualify a byte-preserving extraction.
    row.to = numberedMp3(track, total, chapterName(from, book));
    row.changes = {};
  }
  return { name: row.to, fields: row.fields, changes: row.changes };
}

export async function planNames(input, rows, { signal } = {}) {
  signal?.throwIfAborted();
  const book = bookFields(input);
  const base = validateRelativePath(input.base ?? "", { allowEmpty: true });
  const prefix = base ? base + "/" : "";
  const folder =
    book.title && book.authors.length
      ? optimizedBookFolder(book, {
          layout: "author-series",
          destination: "folder",
        }) + "/"
      : prefix;
  const find = manifestIndex(book.files);
  const warnings = new Set(),
    groups = new Map();
  const items = rows.map(({ path }) => ({
    from: path,
    to: path,
    changes: {},
    fields: {},
    reason: "",
  }));
  const art = rows.find((r) => r.path === prefix + "cover.jpg")?.file;
  const cover = art && (await pictureFor(art));
  if (art && !cover)
    warnings.add(
      "Не удалось прочитать cover.jpg. Обложки в тегах останутся прежними.",
    );
  function skip(item, reason) {
    item.reason = reason;
    item.to = item.from;
    item.changes = {};
    warnings.add(item.from + " · " + reason);
  }
  for (const [i, row] of rows.entries()) {
    signal?.throwIfAborted();
    const item = items[i];
    try {
      validateRelativePath(row.path);
      if (
        !row.path.startsWith(prefix) ||
        (row.bookId && book.id && String(row.bookId) !== String(book.id))
      )
        throw Error("Файл не относится к этой книге.");
      item.to = validateRelativePath(folder + row.path.slice(prefix.length));
      const ext = /\.(mp3|m4a|m4b|mp4)$/i.exec(row.path)?.[1].toLowerCase();
      if (!ext) continue;
      const key = directory(row.path) + ext;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(item);
      item.mp3 = ext === "mp3";
      item.entry = find(row);
      item.fields = await audioFields(row.file, item.mp3);
    } catch (error) {
      signal?.throwIfAborted();
      skip(item, error.message);
    }
  }
  signal?.throwIfAborted();
  for (const group of groups.values()) {
    const mixed = ["album", "narrator", "disc"].some(
      (key) =>
        new Set(group.map((r) => folded(clean(r.fields[key]))).filter(Boolean))
          .size > 1,
    );
    const positions =
      !group.some((item) => item.reason) && orderTracks(book, group);
    // A complete, uniquely linked edition already has a global chapter
    // order in book.json even if the original CD labels restart at track 1.
    const trusted = !!(
      positions &&
      book.id &&
      group.every((item) => item.entry?.key) &&
      positions.every(({ total }) => total === group.length) &&
      new Set(positions.map(({ track }) => track)).size === group.length
    );
    if (!positions || (mixed && !trusted)) {
      for (const item of group)
        if (!item.reason)
          skip(
            item,
            "Не удалось однозначно определить версию или порядок глав.",
          );
      continue;
    }
    // In an anthology, track artists identify the individual stories. Keep
    // them when multiple authors are corroborated by the book's credit list.
    const anthology =
      book.authors.length > 1 &&
      new Set(
        group
          .map((i) => i.fields.artist)
          .filter((a) => book.authors.includes(a)),
      ).size > 1;
    for (const [index, item] of group.entries())
      planTrack(item, book, positions[index], cover, trusted, anthology);
  }
  // A partial folder move can orphan book.json or associate an old cover
  // with another edition. Leave the entire folder in place in this case.
  const targets = new Map();
  for (const item of items) {
    delete item.mp3;
    delete item.entry;
    const key = folded(item.to);
    if (targets.has(key)) {
      const reason = "Совпадают имена файлов после переноса.";
      skip(targets.get(key), reason);
      skip(item, reason);
    } else targets.set(key, item);
  }
  if (folder !== prefix && items.some((i) => i.reason)) {
    warnings.add("Папка книги останется на месте. Проверьте замечания.");
    for (const item of items) if (!item.reason) item.to = item.from;
  }
  return { items, warnings: [...warnings] };
}
