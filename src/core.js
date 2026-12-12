// Pure, environment-independent library and download planning helpers.
const AUDIO_TYPES = {
  standard_quality_mp3: ["mp3-128", "MP3 128"],
  standard_quality_mp3_64kbps: ["mp3-64", "MP3 64"],
  zip_with_mp3: ["mp3-zip", "ZIP · MP3"],
  mobile_version_mp4: ["m4b", "M4B"],
  introductory_fragment_mp3: ["mp3-128", "MP3 · фрагмент"],
};
const TEXT_EXTENSIONS = [
  "fb2.zip",
  "txt.zip",
  "rtf.zip",
  "mobi.prc",
  "ios.epub",
  "a6.pdf",
  "a4.pdf",
  "epub",
  "fb2",
  "txt",
  "rtf",
  "pdf",
  "mobi",
  "fb3",
];
const number = (value) =>
  Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 0;
const unwrap = (raw) => raw?.payload?.data ?? raw ?? {};
const strings = (values) => [
  ...new Set(
    (Array.isArray(values) ? values : [])
      .map((value) => (typeof value === "string" ? value : value?.name))
      .filter((value) => typeof value === "string" && value.trim())
      .map((value) => value.trim()),
  ),
];
const lower = (value) =>
  String(value ?? "")
    .normalize("NFKC")
    .toLocaleLowerCase("ru")
    .replaceAll("ё", "е");

function publicUrl(value, fallback = "") {
  if (!value) return fallback;
  try {
    const url = new URL(String(value), "https://www.litres.ru");
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !(url.hostname === "litres.ru" || url.hostname.endsWith(".litres.ru"))
    )
      return fallback;
    return url.href;
  } catch {
    return fallback;
  }
}

export function publicCoverUrl(value) {
  return publicUrl(value).split(/[?#]/, 1)[0];
}

export function normalizeBook(raw, previous = {}) {
  const book = unwrap(raw);
  const id = String(book.id ?? previous.id ?? "");
  const persons = Array.isArray(book.persons) ? book.persons : [];
  // A library refresh can return only authors in persons, even though
  // the detailed book record already supplied narrators.
  const readers = strings(
    persons
      .filter(
        (person) => person?.role === "reader" || person?.role === "narrator",
      )
      .map((person) => person.full_name || person.name),
  );
  // Observed API variants: 4 supplies PDF, 24 supplies EPUB, 23 supplies MP3/M4B.
  const artType = /^\d+$/.test(String(book.art_type))
    ? Number(book.art_type)
    : NaN;
  const kind =
    [1, 23].includes(artType) ||
    book.art_type === "audio" ||
    book.kind === "audio"
      ? "audio"
      : [0, 4, 24].includes(artType) ||
          book.art_type === "text" ||
          book.kind === "text"
        ? "text"
        : previous.kind || "unknown";
  const result = {
    ...previous,
    id,
    title: String(book.title ?? previous.title ?? `Книга ${id}`),
    authors: book.persons
      ? strings(
          persons
            .filter((person) => person?.role === "author")
            .map((person) => person.full_name),
        )
      : strings(book.authors ?? previous.authors),
    narrators: readers.length
      ? readers
      : strings(
          Array.isArray(book.narrators)
            ? book.narrators.map((person) => person?.full_name || person)
            : previous.narrators,
        ),
    series: (Array.isArray(book.series) ? book.series : previous.series || [])
      .filter((item) => item?.name)
      .map((item) => ({
        name: String(item.name),
        order: item.art_order ?? item.order ?? null,
      })),
    genres: strings(book.genres ?? previous.genres),
    cover: publicCoverUrl(book.cover_url ?? book.cover ?? previous.cover),
    url: publicUrl(
      book.url ?? previous.url,
      `https://www.litres.ru/art/${encodeURIComponent(id)}/`,
    ),
    kind,
    duration:
      kind === "audio"
        ? number(
            book.duration ??
              book.additional_info?.current_pages_or_seconds ??
              previous.duration,
          )
        : 0,
    pages:
      kind === "text"
        ? number(
            book.pages ??
              book.additional_info?.current_pages_or_seconds ??
              previous.pages,
          )
        : 0,
    rating: number(
      book.rating?.rated_avg ??
        (typeof book.rating === "number" ? book.rating : previous.rating),
    ),
    year:
      number(
        book.year ??
          String(book.publication_date ?? book.date_written_at ?? "").slice(
            0,
            4,
          ),
      ) ||
      previous.year ||
      0,
    addedAt: String(
      book.purchased_at ??
        book.addedAt ??
        previous.addedAt ??
        book.interacted_at ??
        "",
    ),
    formats: Array.isArray(previous.formats) ? previous.formats : [],
    files: Array.isArray(previous.files) ? previous.files : [],
    formatsLoaded: previous.formatsLoaded === true,
  };
  // Never propagate credentials from an imported or legacy record.
  for (const key of [
    "sid",
    "SID",
    "token",
    "password",
    "cookies",
    "cookie",
    "login",
    "email",
    "headers",
    "sessionId",
    "session_id",
  ])
    delete result[key];
  return result;
}

function correctedFilename(filename, extension) {
  if (!extension) return filename;
  if (filename.toLowerCase().endsWith(`.${extension.toLowerCase()}`))
    return filename;
  return /\.zip$/i.test(filename)
    ? filename.replace(/\.zip$/i, `.${extension}`)
    : `${filename}.${extension}`;
}

// Bitrates in the catalogue can be expressed in bit/s or kbit/s. A file's
// byte length is not a quality measure, particularly for multi-part editions.
function audioBitrate(source, group, fileType) {
  const rate = number(
    source.bitrate ?? source.bit_rate ?? group.bitrate ?? group.bit_rate,
  );
  if (rate) return Math.round(rate >= 8000 ? rate / 1000 : rate);
  return number(
    /(?:^|[_-])(\d{2,4})\s*k(?:bps)?(?:$|[_-])/i.exec(fileType)?.[1],
  );
}

export function normalizeFiles(raw) {
  const groups = unwrap(raw);
  if (!Array.isArray(groups))
    throw new TypeError("API вернул неизвестный формат списка файлов");
  const result = [],
    seen = new Set();
  for (const group of groups) {
    if (!Array.isArray(group?.files)) continue;
    const fileType = String(group.file_type || "unknown");
    for (const source of group.files) {
      if (
        source?.id == null ||
        typeof source.filename !== "string" ||
        !source.filename.trim()
      )
        continue;
      const extension =
        typeof source.extension === "string"
          ? source.extension.toLowerCase().replace(/^\.+/, "")
          : "";
      if (extension && !/^[a-z0-9][a-z0-9.-]{0,30}$/.test(extension)) continue;
      const filename = correctedFilename(source.filename, extension);
      const audio = Object.hasOwn(AUDIO_TYPES, fileType)
        ? AUDIO_TYPES[fileType]
        : null;
      const inferredText = TEXT_EXTENSIONS.find((ext) =>
        filename.toLowerCase().endsWith(`.${ext}`),
      );
      const inferredAudio = /\.(mp3|m4b|m4a|mp4)$/i
        .exec(filename)?.[1]
        ?.toLowerCase();
      // Unqualified ZIP entries in unknown groups are API placeholders, not an advertised format.
      if (!audio && !extension && !inferredText && !inferredAudio) continue;
      const kind = audio || inferredAudio ? "audio" : "text";
      const bitrate =
        kind === "audio" ? audioBitrate(source, group, fileType) : 0;
      let format = audio?.[0] || extension || inferredText;
      // The mobile_version_mp4 group can contain both .m4a and .m4b.
      // Keep the actual container, including when there is no extension field.
      if (inferredAudio === "m4a" || inferredAudio === "m4b")
        format = inferredAudio;
      else if (inferredAudio === "mp3")
        format = bitrate ? "mp3-" + bitrate : audio?.[0] || "mp3-128";
      else if (inferredAudio === "mp4") format = "m4b";
      if (!format) continue;
      const id = String(source.id);
      const key = `${encodeURIComponent(id)}:${encodeURIComponent(fileType)}:${encodeURIComponent(extension || format)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        id,
        key,
        fileType,
        format,
        label: audio?.[0] === format ? audio[1] : format.toUpperCase(),
        filename,
        size: number(source.size),
        kind,
        fragment:
          /fragment|preview|sample/i.test(fileType) ||
          source.is_fragment === true ||
          group.is_fragment === true ||
          source.fragment === true ||
          group.fragment === true,
        extension: extension || null,
        ...(bitrate ? { bitrate } : {}),
        ...(number(source.track) ? { track: number(source.track) } : {}),
      });
    }
  }
  return result;
}

export function safeSegment(value, maxLength = 100) {
  let text = String(value ?? "")
    .normalize("NFC")
    .replace(
      /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,
      "_",
    )
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+|[. ]+$/g, "");
  if (!text) text = "_";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(text))
    text = `_${text}`;
  const limit = Math.max(8, Math.min(200, Number(maxLength) || 100));
  let output = "",
    size = 0;
  for (const character of text) {
    const bytes = new TextEncoder().encode(character).length;
    if (size + bytes > limit) break;
    output += character;
    size += bytes;
  }
  return output.replace(/[. ]+$/g, "") || "_";
}

function hash(value) {
  let result = 2166136261;
  for (const char of String(value))
    result = Math.imul(result ^ char.codePointAt(0), 16777619);
  return (result >>> 0).toString(16).padStart(8, "0");
}

export function buildFilePath(book, file, settings = {}) {
  const folder = String(
    settings.destination === "folder" ? "" : settings.folder || "LitRes",
  )
    .split(/[\\/]/)
    .filter(Boolean)
    .map((part) => safeSegment(part, 60))
    .slice(0, 5);
  const bookName = `${safeSegment(book.title, 72)} [${safeSegment(book.id, 32)}]`;
  const layout = settings.layout || "author-series";
  if (["author-series", "author-title", "author"].includes(layout))
    folder.push(
      safeSegment(book.authors?.slice(0, 2).join(", ") || "Без автора", 70),
    );
  if (layout === "author-series" && book.series?.[0]?.name)
    folder.push(safeSegment(book.series[0].name, 60));
  folder.push(bookName);
  if (file.format === "metadata" || file.format === "cover")
    return [...folder, safeSegment(file.filename, 90)].join("/");
  folder.push(safeSegment(file.format || "other", 30));
  if (settings.filenameTemplate?.trim()) {
    folder.push(formatFilenameTemplate(book, file, settings.filenameTemplate));
    return folder.join("/");
  }
  const original = String(file.filename || "file");
  const extension = /((?:\.[a-z0-9]{1,8}){1,2})$/i.exec(original)?.[1] || "";
  const stem = extension ? original.slice(0, -extension.length) : original;
  const identity = safeSegment(file.id || hash(file.key || original), 24);
  const suffix = ` [${identity}-${hash(file.key || `${file.fileType}:${original}`)}]${extension}`;
  folder.push(`${safeSegment(stem, 85)}${suffix}`);
  return folder.join("/");
}

export function formatFilenameTemplate(book, file, template) {
  if (
    typeof template !== "string" ||
    template.length > 300 ||
    /[\\/]/.test(template)
  )
    throw new Error(
      "Маска имени должна быть короче 300 символов и не содержать разделителей папок",
    );
  const original = String(file.filename || "file");
  const ext =
    file.extension ||
    /\.((?:fb2|txt|rtf)\.zip|ios\.epub|a[46]\.pdf|mobi\.prc|[a-z0-9]{1,12})$/i.exec(
      original,
    )?.[1] ||
    "";
  if (ext && !/^[a-z0-9][a-z0-9.-]{0,30}$/i.test(ext))
    throw new Error("Некорректное расширение файла");
  const stem =
    ext && original.toLowerCase().endsWith(`.${ext.toLowerCase()}`)
      ? original.slice(0, -ext.length - 1)
      : original;
  const position = (book.files || [])
    .filter((f) => f.format === file.format)
    .findIndex((f) => f.key === file.key);
  const track =
    Number(file.track || /^\d+/.exec(stem)?.[0] || position + 1) || 1;
  const values = {
    author: book.authors?.join(", ") || "Без автора",
    title: book.title || "Книга",
    album: book.title || "Книга",
    series: book.series?.[0]?.name || "Без серии",
    seriesIndex: book.series?.[0]?.order || "",
    track,
    filename: stem,
    ext,
    format: file.format,
    bookId: book.id,
    fileId: file.id,
    year: book.year || "",
    narrator: book.narrators?.join(", ") || "",
  };
  const tokenPattern = /\{([a-zA-Z]+)(?::(0?[1-8]))?\}/g;
  if (/[{}]/.test(template.replace(tokenPattern, "")))
    throw new Error("Проверьте фигурные скобки и поля маски имени");
  let rendered = template.replace(tokenPattern, (_, key, width) => {
    if (!Object.hasOwn(values, key) || (width && key !== "track"))
      throw new Error(
        `Неизвестное поле маски: {${key}${width ? ":" + width : ""}}`,
      );
    const value = String(values[key] ?? "");
    return width ? value.padStart(Number(width), "0") : value;
  });
  if (ext && rendered.toLowerCase().endsWith(`.${ext.toLowerCase()}`))
    rendered = rendered.slice(0, -ext.length - 1);
  if (!rendered.trim() || /^[.\s]+$/.test(rendered))
    throw new Error("Маска создаёт пустое имя файла");
  return `${safeSegment(rendered, 160)}${ext ? "." + ext : ""}`;
}

// Older catalogues stored M4A as M4B. Correct the projected format without
// changing an existing file key, local path or the persisted download record.
export function correctAudioFormats(book) {
  const mislabeled = (file) =>
    file.format === "m4b" && /\.m4a$/i.test(file.filename);
  if (!book.files?.some(mislabeled)) return book;
  const files = book.files.map((file) =>
    mislabeled(file) ? { ...file, format: "m4a", label: "M4A" } : file,
  );
  return {
    ...book,
    files,
    formats: [
      ...new Set(files.filter((f) => !f.fragment).map((f) => f.format)),
    ],
  };
}

function partName(file) {
  const stem = lower(file.filename)
    .replace(/\.[^.]+$/, "")
    .trim();
  const track =
    file.track ||
    /^(?:глава|часть|chapter|track|part)?[ ._-]*(\d+)(?:$|[ ._-]+[^\d ._-])/u.exec(
      stem,
    )?.[1];
  return track != null ? "#" + Number(track) : stem;
}

function bestAudio(files) {
  const keep = new Set();
  const byFormat = new Map();
  const archives = [];
  for (const file of files) {
    if (file.kind !== "audio") {
      keep.add(file);
      continue;
    }
    if (file.format === "mp3-zip") {
      archives.push(file);
      continue;
    }
    const variant = /^(.+?)-(\d+)$/.exec(file.format);
    const format = variant?.[1] || file.format;
    if (!byFormat.has(format)) byFormat.set(format, new Map());
    const variants = byFormat.get(format);
    const bitrate = number(file.bitrate) || number(variant?.[2]);
    if (!variants.has(bitrate)) variants.set(bitrate, []);
    variants.get(bitrate).push(file);
  }
  if (!byFormat.has("mp3")) for (const file of archives) keep.add(file);
  for (const variants of byFormat.values()) {
    const tiers = [...variants.entries()]
      .sort(([a], [b]) => b - a)
      .map(([, parts]) => ({ parts, names: new Set(parts.map(partName)) }));
    // Compare whole editions, not individual file sizes. A complete lower
    // tier is preferable to a truncated one. If no tier is complete, fill
    // only the missing chapters and preserve every part of the best edition.
    const names = tiers.flatMap((tier) => [...tier.names]);
    const allParts = new Set(names);
    // Some encodings use unrelated filenames. Compare counts only when
    // neither ordinal numbers nor shared chapter names can identify parts.
    const comparable =
      names.every((name) => name.startsWith("#")) ||
      allParts.size < names.length;
    const maxCount = Math.max(...tiers.map((tier) => tier.parts.length));
    const complete = tiers.find(
      (tier) =>
        tier.parts.length === maxCount &&
        (!comparable || tier.names.size === allParts.size),
    );
    if (complete) {
      for (const file of complete.parts) keep.add(file);
    } else {
      const covered = new Set();
      for (const { parts, names } of tiers) {
        for (const file of parts)
          if (!covered.has(partName(file))) keep.add(file);
        for (const name of names) covered.add(name);
      }
    }
  }
  return files.filter((file) => keep.has(file));
}

export function selectFiles(book, settings = {}) {
  const files = (book.files || []).filter((file) => !file.fragment);
  if (settings.allFormats) return files;
  if (settings.bestAudio) return bestAudio(files);
  const textFormats = Array.isArray(settings.textFormats)
    ? settings.textFormats
    : ["epub"];
  const audioFormats = Array.isArray(settings.audioFormats)
    ? settings.audioFormats
    : [settings.audioFormat ?? "mp3-zip"];
  // No silent fallback: absence of the chosen format must be visible in preview.
  return files.filter((file) =>
    file.kind === "audio"
      ? audioFormats.includes("all") || audioFormats.includes(file.format)
      : textFormats.includes("all") || textFormats.includes(file.format),
  );
}

export function downloadUrl(bookId, file) {
  if (file.url && (file.format === "cover" || file.format === "metadata")) {
    const url = publicUrl(file.url);
    if (!url) throw new TypeError("Недопустимый адрес файла");
    return url;
  }
  if (!/^\d+$/.test(String(bookId)) || !/^\d+$/.test(String(file.id)))
    throw new TypeError("Некорректный ID книги или файла");
  const filename = correctedFilename(
    String(file.filename || ""),
    file.extension,
  );
  if (!filename || /[\\/\u0000-\u001f]/.test(filename))
    throw new TypeError("Недопустимое имя файла");
  return `https://www.litres.ru/download_book/${bookId}/${file.id}/${encodeURIComponent(filename)}`;
}

export function filterBooks(books, filters = {}) {
  const terms = lower(filters.search).trim().split(/\s+/).filter(Boolean);
  const matches = (wanted, available) =>
    !wanted ||
    wanted === "all" ||
    (Array.isArray(wanted) ? wanted : [wanted]).some((value) =>
      available.includes(value),
    );
  const result = books.filter((book) => {
    const haystack = lower(
      [
        book.title,
        ...(book.authors || []),
        ...(book.narrators || []),
        ...(book.series || []).map((item) => item.name),
        ...(book.genres || []),
      ].join(" "),
    );
    return (
      terms.every((term) => haystack.includes(term)) &&
      matches(filters.kind, [book.kind]) &&
      matches(filters.status, [book.status]) &&
      matches(filters.author, book.authors || []) &&
      matches(filters.narrator, book.narrators || []) &&
      matches(
        filters.series,
        (book.series || []).map((item) => item.name),
      ) &&
      matches(filters.genre, book.genres || []) &&
      matches(filters.format, book.formats || []) &&
      (!filters.favorite || book.favorite) &&
      (!filters.minRating ||
        number(book.rating) >= Number(filters.minRating)) &&
      (!filters.year || Number(book.year) === Number(filters.year)) &&
      (!filters.minDuration ||
        number(book.duration) >= Number(filters.minDuration)) &&
      (!filters.maxDuration ||
        number(book.duration) <= Number(filters.maxDuration))
    );
  });
  const requested = filters.sort || "added";
  const sort = requested.replace(/-(asc|desc)$/, "");
  const ascending =
    requested.endsWith("-asc") ||
    (!requested.endsWith("-desc") && ["title", "author"].includes(sort));
  const compare = (a, b) => {
    if (sort === "title")
      return String(a.title).localeCompare(String(b.title), "ru");
    if (sort === "author")
      return String(a.authors?.[0] || "").localeCompare(
        String(b.authors?.[0] || ""),
        "ru",
      );
    if (["rating", "year", "duration"].includes(sort))
      return number(a[sort]) - number(b[sort]);
    return (Date.parse(a.addedAt) || 0) - (Date.parse(b.addedAt) || 0);
  };
  return result.sort(
    (a, b) =>
      (ascending ? 1 : -1) * compare(a, b) ||
      String(a.id).localeCompare(String(b.id)),
  );
}

export function formatBytes(bytes) {
  const value = number(bytes);
  if (!value) return "0 Б";
  const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  const index = Math.max(
    0,
    Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1),
  );
  return `${(value / 1024 ** index).toLocaleString("ru", { maximumFractionDigits: index ? 1 : 0 })} ${units[index]}`;
}

export function formatDuration(seconds) {
  const minutes = Math.floor(number(seconds) / 60);
  return minutes >= 60
    ? `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`
    : `${minutes} мин`;
}
