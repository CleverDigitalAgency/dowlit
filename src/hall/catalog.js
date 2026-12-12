// A catalogue is descriptive only. It never supplies URLs, playable tracks,
// markup, or extra properties for the local books.
const clean = (s) => s.normalize("NFC").replace(/\s+/gu, " ").trim();
const unique = (values) => {
  const seen = new Map();
  for (const value of values) {
    const text = clean(value);
    const key = text.toLowerCase();
    if (text && !seen.has(key)) seen.set(key, text);
  }
  return [...seen.values()];
};

// These keys and labels mirror the extension's catalogue. Only descriptive
// format codes are consumed. File names, download history and paths stay out.
const exportLabels = new Map(
  Object.entries({
    "fb2.zip": "FB2 · ZIP",
    "txt.zip": "TXT · ZIP",
    "rtf.zip": "RTF · ZIP",
    "a4.pdf": "PDF · A4",
    "a6.pdf": "PDF · A6",
    "mobi.prc": "MOBI",
    "ios.epub": "EPUB · iOS",
    "mp3-zip": "MP3 · ZIP",
  }),
);

function exportFormats(row, list) {
  let codes = list(row.formats ?? [], "список форматов");
  // Older records may only contain the per-book file descriptions.
  if (!codes.length && Array.isArray(row.files)) {
    codes = row.files
      .filter((file) => !file?.fragment && typeof file?.format === "string")
      .map((file) => file.format);
  }
  const labels = [];
  for (const value of codes) {
    const code = clean(value).toLowerCase();
    if (
      !/^[a-z][a-z0-9.-]{0,30}$/.test(code) ||
      ["cover", "metadata"].includes(code) ||
      fragment.test(code)
    )
      continue;
    const rate = /^mp3-(\d{2,4})$/.exec(code);
    labels.push(
      rate
        ? "MP3 · " + rate[1] + " кбит/с"
        : (exportLabels.get(code) ?? code.toUpperCase()),
    );
  }
  return unique(labels);
}

function readExport(row, invalid, list) {
  const id = row.id;
  if (
    (typeof id !== "string" && typeof id !== "number") ||
    !/^[1-9]\d*$/.test(id) ||
    !Number.isSafeInteger(Number(id))
  )
    invalid("идентификатор книги");
  const seriesNames = list(
    []
      .concat(row.series ?? [])
      .map((s) => (typeof s === "string" ? s : (s?.name ?? ""))),
    "название серии",
  );
  const formats = exportFormats(row, list);
  let kind = row.kind;
  const missing = kind == null || kind === "unknown";
  if (missing)
    kind = formats.some((label) => audio.test(label)) ? "audio" : "text";
  if (kind !== "text" && kind !== "audio") invalid("тип книги");

  return {
    id,
    kind,
    ...(missing && !formats.length ? { unknown: true } : {}),
    reader: list(row.narrators ?? [], "список чтецов").join(", "),
    seriesNames,
    formats,
    path: null,
    podcast: false,
  };
}

function readListing(row, invalid, list) {
  const { kind, path, reader = "", series = "" } = row;
  if (kind !== "text" && kind !== "audio") invalid("тип книги");
  if (typeof reader !== "string") invalid("имя чтеца");
  if (typeof series !== "string") invalid("название серии");

  // Whitelist literal path components only. No authority, escapes, dot
  // segments, backslashes, query parameters or fragments can enter the link.
  const match =
    typeof path === "string" &&
    /^\/(book|audiobook|podcast)\/(?:[\p{L}\p{N}_-]+\/)*[\p{L}\p{N}_-]+-([1-9]\d*)\/$/u.exec(
      path,
    );
  if (
    !match ||
    (match[1] === "book") !== (kind === "text") ||
    !Number.isSafeInteger(Number(match[2]))
  )
    invalid("ссылку на книгу");

  const cycle = clean(series);
  return {
    id: match[2],
    kind,
    path,
    podcast: match[1] === "podcast",
    reader: clean(reader),
    seriesNames: cycle ? [cycle] : [],
    formats: list(row.formats, "список форматов"),
  };
}

function readBook(row, number, exported) {
  const invalid = (field) => {
    throw new TypeError(
      "Книга №" + number + " в каталоге Литрес. Проверьте " + field + ".",
    );
  };
  const list = (value, field) => {
    if (!Array.isArray(value) || value.some((s) => typeof s !== "string"))
      invalid(field);
    return unique(value);
  };
  if (typeof row?.title !== "string" || !clean(row.title)) invalid("название");
  const authors = list(
    exported ? (row.authors ?? []) : row.authors,
    "список авторов",
  );
  const info = exported
    ? readExport(row, invalid, list)
    : readListing(row, invalid, list);
  return {
    ...info,
    id: "litres-" + info.id,
    title: clean(row.title),
    author: authors.join(", "),
    authors,
    series: info.seriesNames[0] || "",
    online: true,
    tracks: [],
    art: Number(info.id) % 12,
  };
}

export function parseCatalog(text) {
  let data;
  try {
    if (typeof text === "string")
      data = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new TypeError("Не удалось прочитать каталог. Проверьте файл JSON.");
  }
  // Never let a source/version field switch an exported record into URL mode.
  const exported = data?.schemaVersion === 1;
  const listing =
    data?.schemaVersion === undefined &&
    data?.source === "dowlit-litres" &&
    data.version === 1;
  if ((!exported && !listing) || !Array.isArray(data.books)) {
    throw new TypeError("Нужен каталог Литрес в формате Dowlit версии 1.");
  }
  const library = { text: [], audio: [] };
  const books = new Map();
  const rank = (book) => (book.unknown ? 0 : book.formats.length ? 2 : 1);
  for (const [i, row] of data.books.entries()) {
    const book = readBook(row, i + 1, exported);
    const prior = books.get(book.id);
    if (prior) {
      if (!exported)
        throw new TypeError(
          "Книга №" + (i + 1) + " повторяется в каталоге Литрес.",
        );
      // Multiple accounts can contain the same edition. Prefer a resolved
      // record and avoid merging account-specific information.
      if (rank(prior) >= rank(book)) continue;
    }
    books.set(book.id, book);
  }
  for (const book of books.values()) library[book.kind].push(book);
  return library;
}

const codecs = ["M4A", "M4B", "MP3"];
const audio = /\b(M4A|M4B|MP3|MP4|OGG|OGA|OPUS|WAV|FLAC|AAC|WMA|AIFF)\b/i;
const fragment =
  /фрагмент|отрывок|демо|\b(?:fragment|preview|sample|excerpt|demo)\b/i;

function bitrate(label) {
  // Only an explicit unit or the extension's short "MP3 128" format label
  // carries a bitrate. A chapter count or file size says nothing about it.
  const rate =
    /(?:^|[^\d.])(\d{1,5})\s*(?:кбит(?:\/[сc])?|кб\/[сc]|kbps|kbit(?:\/s)?|kb\/s)(?![\p{L}\d])/iu.exec(
      label,
    ) ?? /^(?:MP3|M4A|M4B)[ -](\d{2,4})$/i.exec(label);
  return rate ? Number(rate[1]) : 0;
}

export function preferredFormats(book) {
  const formats = book.formats.filter((label) => !fragment.test(label));
  if (book.kind === "text")
    return formats.filter((label) => !audio.test(label));
  const best = new Map();
  for (const label of formats) {
    const codec = audio.exec(label)?.[1].toUpperCase();
    if (!codecs.includes(codec)) continue;
    const rate = bitrate(label);
    const archive = /\bzip\b/i.test(label);
    const prior = best.get(codec);
    // A tie favours directly playable tracks, then the original listing order.
    if (
      !prior ||
      rate > prior.rate ||
      (rate === prior.rate && prior.archive && !archive)
    )
      best.set(codec, { label, rate, archive });
  }
  return codecs
    .filter((codec) => best.has(codec))
    .map((codec) => best.get(codec).label);
}
