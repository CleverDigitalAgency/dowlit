// Pure planning. No file is opened until the caller has a reviewed plan.
import { validateRelativePath } from "./local-files.js";
import { FIELDS, validateChanges } from "./metadata-common.js";

const natural = new Intl.Collator("ru", { numeric: true, sensitivity: "base" });
const fold = (value) => value.normalize("NFC").toLowerCase();
const numberOf = (v) => (/^\d+/.test(v) ? parseInt(v, 10) : Infinity);
const tagNames = new Set(FIELDS);
const numeric = new Set(["n", "track", "disc", "count", "seriesIndex"]);
export const audioTokens = [
  "n",
  "chapter",
  "filename",
  "title",
  "album",
  "narrator",
  "author",
  "folder",
  "track",
  "count",
  "ext",
  "disc",
  "artist",
  "albumArtist",
  "year",
  "genre",
  "series",
  "seriesIndex",
  "language",
  "bookId",
  "composer",
  "comment",
  "format",
];
const tokens = new Set(audioTokens);

export function orderAudio(items, by = "name") {
  const sorted = [...items];
  if (by === "source") return sorted;
  return sorted.sort((a, b) => {
    const af = a.tags.fields,
      bf = b.tags.fields;
    if (by === "track") {
      const diff =
        numberOf(af.disc) - numberOf(bf.disc) ||
        numberOf(af.track) - numberOf(bf.track);
      if (diff) return diff;
    } else if (by === "title") {
      const diff = natural.compare(
        af.title || a.row.name,
        bf.title || b.row.name,
      );
      if (diff) return diff;
    } else if (by === "date") {
      const diff = a.row.lastModified - b.row.lastModified;
      if (diff) return diff;
    }
    return natural.compare(a.row.path, b.row.path);
  });
}

export function cleanChapter(value) {
  const s = value.trim().replace(/\s+\[\d+-[a-f\d]{6,}\]$/i, "");
  // Strip a leading track number only when a caption follows it.
  return s.replace(/^\s*\d{1,5}(?:\s*[-–—._)]+\s*|\s+)(?=\S)/u, "") || s;
}

// A literal separator avoids executing user-provided expressions over file names.
export function extractName(stem, pattern) {
  const parts = pattern.split(/(\{[^{}]+\})/);
  const result = {};
  if (parts.length < 3 || parts.some((p, i) => i % 2 === 0 && /[{}]/.test(p)))
    throw Error("В маске разбора укажите поля, например {track} - {title}");
  if (!stem.startsWith(parts[0]))
    throw Error("Имя не подходит под маску разбора");
  let pos = parts[0].length;
  for (let i = 1; i < parts.length; i += 2) {
    const field = parts[i].slice(1, -1),
      sep = parts[i + 1];
    const last = i === parts.length - 2;
    if (
      (!tagNames.has(field) && field !== "skip") ||
      Object.hasOwn(result, field)
    )
      throw Error("Неизвестное или повторное поле разбора " + parts[i]);
    if (!sep && !last) throw Error("Разделите поля маски пробелом или знаком");
    const end = last
      ? stem.endsWith(sep)
        ? stem.length - sep.length
        : -1
      : stem.indexOf(sep, pos);
    const value = stem.slice(pos, end).trim();
    if (end < pos || !value) throw Error("Имя не подходит под маску разбора");
    if (field !== "skip") result[field] = value;
    pos = end + sep.length;
  }
  return result;
}

function format(template, values, forFile = false) {
  const pattern = /\{([^{}]+)\}/g;
  if (template.length > 4096 || /[{}]/.test(template.replace(pattern, "")))
    throw Error("Проверьте длину маски и фигурные скобки");
  let length = 0;
  return template.replace(pattern, (_, token) => {
    const [name, width, ...extra] = token.split(":");
    if (
      !tokens.has(name) ||
      extra.length ||
      (width !== undefined && (!numeric.has(name) || !/^0?[1-6]$/.test(width)))
    )
      throw Error("Неизвестное поле маски {" + token + "}");
    let value = String(values[name] ?? "").trim();
    if (!value) throw Error("Нет значения для {" + name + "}");
    if (width || (forFile && ["track", "disc"].includes(name))) {
      const num = numberOf(value);
      if (!Number.isFinite(num)) throw Error("Нужен номер для {" + name + "}");
      value = String(num).padStart(Number(width) || 1, "0");
    }
    length += value.length;
    if (length > 100000) throw Error("Слишком длинное значение маски");
    return forFile
      ? value.replace(
          /[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu,
          "_",
        )
      : value;
  });
}
function destination(row, mask, values) {
  const text = mask.trim();
  if (!text || /^[a-z]:/i.test(text) || /[\\\x00-\x1f]/.test(text))
    throw Error("Укажите маску имени внутри папки библиотеки");
  let path = format(text, values, true).normalize("NFC");
  if (!path.toLowerCase().endsWith("." + values.ext.toLowerCase()))
    path += "." + values.ext;
  if (!path.includes("/") && row.relativeDirectory)
    path = row.relativeDirectory + "/" + path;
  return validateRelativePath(path);
}
export function audioInventory(rows) {
  const entries = new Set(),
    folders = new Set();
  for (const { path } of rows) {
    const key = fold(path);
    entries.add(key);
    for (let i = key.indexOf("/"); i >= 0; i = key.indexOf("/", i + 1))
      folders.add(key.slice(0, i));
  }
  return { entries, folders };
}
function validateNumber(v, min, max, name) {
  if (!/^\d+$/.test(String(v)) || Number(v) < min || Number(v) > max)
    throw Error(name + " — целое число от " + min + " до " + max);
  return Number(v);
}
function normalizePart(s, name, mp4) {
  if (!s) return "";
  const match = /^(\d{1,6})(?:\/(\d{1,6}))?$/.exec(s);
  if (mp4 && match && !Number(match[1]))
    throw Error("В MP4 номера дорожек и дисков начинаются с 1");
  if (
    !match ||
    Number(match[1]) > 65535 ||
    Number(match[2] || 0) > 65535 ||
    (match[2] && Number(match[1]) > Number(match[2]))
  )
    throw Error(name + " — целое число или номер/всего до 65535");
  return mp4
    ? String(Number(match[1])) +
        (Number(match[2]) ? "/" + Number(match[2]) : "")
    : s;
}

function planOne(source, options, index, count) {
  const { row, tags } = source;
  const orig = tags.fields;
  const ext = row.name.slice(row.name.lastIndexOf(".") + 1);
  const filename = row.name.slice(0, -ext.length - 1);
  const {
    start = 1,
    step = 1,
    digits = 2,
    track = "keep",
    rename = true,
    mask = "{n} — {chapter}",
    values = {},
    emptyOnly = false,
  } = options;
  const n =
    validateNumber(start, 0, 65535, "Начало") +
    index * validateNumber(step, 1, 65535, "Шаг");
  const next = String(n).padStart(
    Math.max(
      validateNumber(digits, 1, 6, "Разрядность"),
      String(Number(start) + (count - 1) * Number(step)).length,
    ),
    "0",
  );
  const chapterSource =
    options.chapterFrom === "filename"
      ? filename
      : orig.title?.trim() || filename;
  let chapter = cleanChapter(chapterSource);
  if (options.find)
    chapter = chapter
      .replaceAll(options.find, () => options.replace || "")
      .trim();
  const override = options.overrides?.get(row.path);
  const parsed = options.parse ? extractName(filename, options.parse) : {};
  const proposed = { ...orig, ...parsed };
  const context = (fields) => ({
    ...fields,
    n: next,
    count,
    chapter: override || chapter,
    title: fields.title || chapter,
    album: fields.album || row.title,
    author: fields.albumArtist || fields.artist || row.author,
    narrator: fields.narrator || row.narrator,
    series: fields.series || row.series,
    seriesIndex: fields.seriesIndex || row.seriesIndex,
    folder: row.relativeDirectory?.split("/").at(-1) || options.rootName,
    filename,
    ext,
    format: ext,
    bookId: row.bookId,
  });
  if (track === "number" || track === "total") {
    if (track === "total" && (Number(start) !== 1 || Number(step) !== 1))
      throw Error("Для номера с общим количеством нужны начало 1 и шаг 1");
    proposed.track =
      (options.padId3 && tags.format === "mp3" ? next : String(n)) +
      (track === "total" ? "/" + count : "");
  } else if (track === "clear") proposed.track = "";
  if (emptyOnly)
    for (const key of FIELDS) if (orig[key]) proposed[key] = orig[key];
  // Common templates use the original tags. Titles can reference the new
  // album/artist and filenames see the complete set of resulting tags.
  const initial = context(proposed);
  for (const [key, value] of Object.entries(values)) {
    if (!tagNames.has(key)) throw Error("Неизвестный тег " + key);
    if (key === "title" || (emptyOnly && orig[key])) continue;
    if (value === null) proposed[key] = "";
    else if (value.trim()) proposed[key] = format(value.trim(), initial);
  }
  if (!(emptyOnly && orig.title)) {
    if (override) proposed.title = override;
    else if (values.title === null) proposed.title = "";
    else if (values.title?.trim())
      proposed.title = format(values.title.trim(), context(proposed));
  }
  if (emptyOnly && orig.title && override)
    throw Error("Для ручной правки снимите «Только пустые теги»");
  const changes = {};
  for (const key of FIELDS) {
    if ((proposed[key] || "") === (orig[key] || "")) continue;
    if (key === "disc" || key === "track")
      proposed[key] = normalizePart(
        proposed[key],
        key === "track" ? "Дорожка" : "Диск",
        tags.format === "m4b",
      );
    if (proposed[key] !== orig[key]) changes[key] = proposed[key];
  }
  if (
    options.cover !== undefined &&
    !(emptyOnly && source.hasCover) &&
    (options.cover || source.hasCover)
  )
    changes.cover = options.cover;
  if (Object.keys(changes).length && !tags.editable)
    throw Error(
      tags.warnings?.[0] ||
        "Теги этого файла недоступны для записи. Оставьте только переименование.",
    );
  validateChanges(changes);
  const to = rename ? destination(row, mask, context(proposed)) : row.path;
  return {
    to,
    changes,
    number: next,
    chapter,
    changed: to !== row.path || Object.keys(changes).length > 0,
  };
}

// The calling UI supplies the final order. Preserve it even with interleaved folders.
export function audioPlan(
  sources,
  options = {},
  inventory = audioInventory(sources.map((s) => s.row)),
) {
  const group = (s) => (options.reset ? s.row.relativeDirectory || "" : "");
  const counts = new Map(),
    indices = new Map(),
    targets = new Map();
  for (const s of sources)
    counts.set(group(s), (counts.get(group(s)) || 0) + 1);
  const plan = sources.map((source) => {
    const { row } = source,
      key = group(source),
      index = indices.get(key) || 0;
    indices.set(key, index + 1);
    const item = {
      from: row.path,
      to: row.path,
      sourceSize: row.size,
      sourceLastModified: row.lastModified,
      changes: {},
      changed: false,
    };
    try {
      validateRelativePath(row.path);
      if (row.kind !== "audio") throw Error("Файл не является аудиодорожкой");
      if (source.error) throw Error(source.error);
      Object.assign(item, planOne(source, options, index, counts.get(key)));
      const dest = fold(item.to);
      if (
        item.to !== item.from &&
        (inventory.entries.has(dest) || inventory.folders.has(dest))
      )
        item.conflict =
          "Путь занят файлом или папкой. Перезапись и обмен именами запрещены.";
      const other = targets.get(dest);
      if (other)
        other.conflict = item.conflict =
          "Несколько дорожек получат одинаковое имя";
      targets.set(dest, item);
    } catch (e) {
      item.conflict = e.message;
    }
    return item;
  });
  for (const [dest, item] of targets) {
    for (let i = dest.indexOf("/"); i >= 0; i = dest.indexOf("/", i + 1)) {
      const part = dest.slice(0, i);
      if (targets.has(part) || inventory.entries.has(part)) {
        item.conflict = "Вместо подпапки указан файл";
        if (targets.has(part)) targets.get(part).conflict = item.conflict;
      }
    }
  }
  return plan;
}
