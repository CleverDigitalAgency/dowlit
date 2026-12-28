// A library can be copied from another computer. Import intentions, never live
// transfers, session data, filesystem handles, or authority to overwrite files.
import {
  audioPosition,
  downloadUrl,
  isMp3,
  normalizeBook,
  selectFiles,
} from "./core.js";
import { coverJobUrl } from "./cover-source.js";
import { validateRelativePath } from "./local-files.js";

function check(value) {
  if (!value) throw Error("Повреждены данные загрузок в папке .dowlit.");
}
function list(value, limit = 200000) {
  check(Array.isArray(value) && value.length <= limit);
  return value;
}
function unique(rows, field) {
  check(new Set(rows.map((row) => row[field])).size === rows.length);
  return rows;
}
function id(value) {
  check(typeof value === "string" && /^[1-9]\d{0,18}$/.test(value));
  return value;
}
function key(value) {
  check(
    typeof value === "string" &&
      /^[a-zA-Z0-9:_.%+!~*'()-]{1,512}$/.test(value) &&
      !value.includes(":folder:"),
  );
  return value;
}
function format(value) {
  check(typeof value === "string" && /^[a-z0-9][a-z0-9.-]{0,40}$/i.test(value));
  return value;
}
function number(value = 0) {
  check(Number.isSafeInteger(value) && value >= 0);
  return value;
}
function path(value) {
  check(typeof value === "string" && value.length <= 3000);
  return validateRelativePath(value);
}
function text(value, length = 1024) {
  if (
    typeof value !== "string" ||
    /(?:https?|file|data|blob):|^[/\\]|^[a-z]:[\\/]/i.test(value)
  )
    return "";
  return value.slice(0, length);
}
const date = (value) =>
  typeof value === "string" &&
  /^[\d:T+.Z -]{8,40}$/.test(value) &&
  Number.isFinite(Date.parse(value))
    ? value
    : undefined;
const filename = (name) =>
  typeof name === "string"
    ? text(name.split(/[?#]/, 1)[0].split(/[\\/]/).at(-1))
    : "";
const names = (values) =>
  list(values ?? [], 1024)
    .map((s) => text(s))
    .filter(Boolean);
function audioDetails(row) {
  return {
    chapter: text(row.chapter) || undefined,
    audioSource: ["zip", "direct"].includes(row.audioSource)
      ? row.audioSource
      : undefined,
    outputFormat: row.outputFormat ? format(row.outputFormat) : undefined,
    bitrate: row.bitrate ? number(row.bitrate) : undefined,
    tagsChanged: row.tagsChanged === true || undefined,
    recovered: row.recovered === true || undefined,
    extractedCount: row.extractedCount ? number(row.extractedCount) : undefined,
    healthWarning: row.healthWarning
      ? "Проверьте качество аудиофайла."
      : undefined,
    tagWarning: row.tagWarning ? "Не удалось записать все теги." : undefined,
  };
}

function variant(file) {
  // Some service-side placeholder entries use file ID 0.
  check(/^\d{1,19}$/.test(String(file.id)) && filename(file.filename));
  return {
    key: key(file.key),
    id: String(file.id),
    fileType: text(file.fileType, 128),
    format: format(file.format),
    extension: file.extension ? format(file.extension) : null,
    filename: filename(file.filename),
    label: text(file.label, 128) || file.format.toUpperCase(),
    kind: file.kind === "audio" ? "audio" : "text",
    size: number(file.size),
    fragment: file.fragment === true,
    track: file.track != null ? number(file.track) : undefined,
    seconds:
      Number.isFinite(file.seconds) && file.seconds > 0
        ? file.seconds
        : undefined,
    bitrate: file.bitrate ? number(file.bitrate) : undefined,
    sampleRate: file.sampleRate ? number(file.sampleRate) : undefined,
    channels: file.channels ? number(file.channels) : undefined,
    chapter: text(file.chapter) || undefined,
  };
}
function catalogBook(book, select = (rows, project) => rows.map(project)) {
  return {
    id: id(book.id),
    title: text(book.title) || "Книга " + book.id,
    authors: names(book.authors),
    narrators: names(book.narrators),
    genres: names(book.genres),
    series: list(book.series ?? [], 1024).map((s) => ({
      name: text(s.name),
      order: Number.isFinite(s.order) ? s.order : text(s.order, 64) || null,
    })),
    kind: ["text", "audio"].includes(book.kind) ? book.kind : "unknown",
    ...Object.fromEntries(
      ["rating", "year", "duration", "pages"].map((k) => [
        k,
        Number.isFinite(book[k]) ? book[k] : 0,
      ]),
    ),
    addedAt: date(book.addedAt),
    firstSeenAt: date(book.firstSeenAt),
    lastSeenAt: date(book.lastSeenAt),
    favorite: book.favorite === true,
    isNew: book.isNew === true,
    available: book.available !== false,
    downloadRestricted: book.downloadRestricted === true,
    downloadRecheck: book.downloadRecheck === true,
    downloadRestored: book.downloadRestored === true,
    files: unique(select(list(book.files ?? [], 50000), variant), "key"),
  };
}

function entry(row) {
  const fileKey = key(row.fileKey);
  const asset = ["metadata", "cover"].includes(fileKey);
  check(!asset || row.format === fileKey);
  return {
    bookId: id(row.bookId),
    fileKey,
    format: format(row.format),
    filename: filename(row.filename),
    size: number(row.size),
    asset,
    completedAt: date(row.completedAt),
    ...audioDetails(row),
  };
}
// A check on the original, completed receipt. Never persist the URL or
// browser download ID used to create its opaque directory name.
function portableReceipt(value) {
  check(typeof value?.key === "string" && /^[0-9a-f]{64}$/.test(value.key));
  check(
    Number.isInteger(value.crc) && value.crc >= 0 && value.crc <= 0xffffffff,
  );
  return { key: value.key, crc: value.crc, path: path(value.path) };
}
function savedFile(row) {
  return {
    ...entry(row),
    localPath: path(row.localPath),
    ...(row.receipt !== undefined
      ? { receipt: portableReceipt(row.receipt) }
      : {}),
    localSize: number(row.localSize ?? row.size),
    localModifiedAt: row.localModifiedAt
      ? number(row.localModifiedAt)
      : undefined,
    locallyModified: row.locallyModified === true,
    expectedSize: number(row.expectedSize),
    missing: row.missing === true || row.presence === "missing",
    optimizedTo: row.optimizedTo
      ? list(row.optimizedTo, 65535).map(key)
      : undefined,
    archiveKey: row.archiveKey ? key(row.archiveKey) : undefined,
    track: row.track ? number(row.track) : undefined,
    total: row.total ? number(row.total) : undefined,
  };
}

const statuses = new Set([
  "queued",
  "starting",
  "downloading",
  "paused",
  "failed",
  "cancelled",
  "completed",
  "restricted",
  "restored",
]);
function intent(row) {
  check(statuses.has(row.status));
  const done = row.status === "completed";
  if (!done && row.fileKey === "metadata")
    check(row.path?.split("/").pop() === "book.json");
  if (!done && row.fileKey === "cover")
    check(row.path?.split("/").pop() === "cover.jpg");
  const audio = row.audio || row.splitMp3;
  return {
    ...entry(row),
    path: path(row.path),
    bookTitle: text(row.bookTitle),
    status: row.status,
    attempts: number(row.attempts),
    createdAt: date(row.createdAt) || "1970-01-01T00:00:00.000Z",
    updatedAt: date(row.updatedAt),
    totalBytes: number(row.totalBytes ?? row.size),
    extractArchives: row.extractArchives === true && /\.zip$/i.test(row.path),
    extracted:
      done &&
      (row.extracted === true || row.postprocess?.status === "completed"),
    audio:
      audio && !done
        ? {
            split: !!row.splitMp3 || audio.split === true,
            chapter: text(audio.chapter),
            track: number(audio.track),
            total: number(audio.total),
            template: text(audio.template, 300),
            singleDisc: audio.singleDisc === true,
            writeTags: audio.writeTags === true,
            cover: audio.cover === true || !!audio.coverUrl,
          }
        : undefined,
    compareZip: !done && (!!row.audioCheck || row.compareZip === true),
    requiredFormat: row.requiredFormat ? format(row.requiredFormat) : undefined,
  };
}

// Apply the same allowlist in both directions. No stored URL or opaque DB
// record, even from an older installation, can become a new transfer.
export function encodeDownloads({
  account,
  books = [],
  files = [],
  jobs = [],
  chromeJobs = [],
  rootId,
  audioChecks = [],
}) {
  if (!account || !rootId) return null;
  const accountId = id(account.id);
  const owned = (row) => row?.accountId === accountId;
  const checks = new Map(
    audioChecks
      .filter((row) => owned(row) && row.folderRootId === rootId)
      .map((row) => [row.key, row.requiredFormat]),
  );
  // A partially completed edition must continue with the same archive
  // quality even when the original comparison was made in another profile.
  for (const row of jobs) {
    if (
      owned(row) &&
      row.folderRootId === rootId &&
      row.audioCheck &&
      row.status === "completed" &&
      row.audioSource === "zip" &&
      !row.recovered &&
      row.outputFormat &&
      !checks.get(row.audioCheck)
    )
      checks.set(row.audioCheck, row.outputFormat);
  }
  // An older, malformed row must not prevent migration of the rest of
  // the library. Leave it in Chrome and report the count, never raw data.
  let omitted = 0;
  function select(rows, project) {
    const result = new Map();
    for (const row of rows) {
      try {
        const clean = project(row);
        const identity = clean.bookId
          ? clean.bookId + ":" + clean.fileKey
          : clean.key || clean.id;
        if (result.has(identity)) {
          // A scan could link a native download to the same folder.
          // Prefer the explicit folder entry over a second, inferred link.
          omitted++;
          if (!row.key?.endsWith(":folder:" + rootId)) continue;
        }
        result.set(identity, clean);
      } catch {
        omitted++;
      }
    }
    return [...result.values()];
  }
  return {
    account: { id: accountId },
    books: select(books.filter(owned), (row) => catalogBook(row, select)),
    files: select(
      files.filter(
        (row) =>
          owned(row) && row.localRootId === rootId && row.state === "completed",
      ),
      savedFile,
    ),
    jobs: select(
      jobs.filter((row) => owned(row) && row.folderRootId === rootId),
      (row) => intent({ ...row, requiredFormat: checks.get(row.audioCheck) }),
    ),
    ...(chromeJobs.length
      ? {
          chromeJobs: select(
            chromeJobs.filter((row) => owned(row) && !row.folderRootId),
            intent,
          ),
        }
      : {}),
    ...(omitted ? { omitted } : {}),
  };
}

function metadata(job, book, paths) {
  const { id, title, authors, narrators, genres, series, year, duration } =
    book;
  const payload = {
    schemaVersion: 1,
    id,
    title,
    authors,
    narrators,
    genres,
    series,
    year,
    duration,
    files: book.files.map((file) => ({
      ...file,
      path: paths.get(book.id + ":" + file.key),
    })),
    savedAt: job.createdAt,
  };
  const bytes = new TextEncoder().encode(JSON.stringify(payload, null, 2));
  check(bytes.length <= 8 * 1024 * 1024);
  const parts = [];
  for (let i = 0; i < bytes.length; i += 24576)
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
  job.size = job.totalBytes = bytes.length;
  return "data:application/json;base64," + parts.join("");
}

function restoreAudioCheck(job, book, recipes, requiredFormat) {
  const name = book.id;
  if (!recipes.has(name)) {
    const zip = book.files.find((f) => !f.fragment && f.format === "mp3-zip");
    const tracks = selectFiles(book, { bestAudio: true })
      .filter((f) => isMp3(f.format))
      .sort(
        (a, b) => audioPosition(book, a).track - audioPosition(book, b).track,
      );
    if (!zip || !tracks.length) return;
    const key = "audio-check:" + crypto.randomUUID();
    const recipe = {
      key,
      requiredFormat,
      folderRootId: job.folderRootId,
      accountId: job.accountId,
      bookId: job.bookId,
      archive: {
        id: key,
        bookId: job.bookId,
        format: zip.format,
        size: zip.size,
        path: "mp3-zip/" + zip.id + ".zip",
        url: downloadUrl(job.bookId, zip),
      },
      tracks,
      pending: [],
      retryable: [],
    };
    recipes.set(name, {
      recipe,
      indexByKey: new Map(tracks.map((f, i) => [f.key, i])),
    });
  }
  const { recipe, indexByKey } = recipes.get(name);
  const index = indexByKey.get(job.fileKey);
  if (index === undefined) return;
  job.audioCheck = recipe.key;
  job.archiveIndex = index;
  job.portableArchive = recipe.archive.url;
  recipe[job.status === "paused" ? "pending" : "retryable"].push(job.id);
}

export function decodeDownloads(data, rootId, rootName = "") {
  check(typeof rootId === "string" && /^[\w-]{1,128}$/.test(rootId));
  const accountId = id(data.account?.id);
  const account = {
    id: accountId,
    label: "Аккаунт ЛитРес · " + accountId.slice(-4),
  };
  const books = unique(
    list(data.books, 20000).map((item) => {
      const book = catalogBook(item);
      return {
        ...normalizeBook(book, book),
        accountId,
        key: accountId + ":" + book.id,
        cover: coverJobUrl(book.id),
        formats: [
          ...new Set(
            book.files.filter((f) => !f.fragment).map((f) => f.format),
          ),
        ],
        formatsLoaded: false,
      };
    }),
    "id",
  );
  const byId = new Map(books.map((book) => [book.id, book]));
  const sources = new Map();
  for (const book of books)
    for (const file of book.files)
      if (!file.fragment) sources.set(book.id + ":" + file.key, file);
  const keyFor = (r, native = false) =>
    [
      accountId,
      r.bookId,
      r.fileKey,
      ...(native ? [] : ["folder", rootId]),
    ].join(":");
  const paths = new Map();
  const intents = list(data.jobs).map(intent);
  const native = list(data.chromeJobs ?? []).map(intent);
  check(new Set(intents.map((row) => keyFor(row))).size === intents.length);
  check(new Set(native.map((row) => keyFor(row, true))).size === native.length);
  const chromePaths = new Map();
  for (const row of native) {
    check(!row.compareZip && !row.audio?.split);
    chromePaths.set(row.bookId + ":" + row.fileKey, row.path);
  }
  for (const row of intents)
    paths.set(row.bookId + ":" + row.fileKey, row.path);
  const files = unique(
    list(data.files).map((item) => {
      const { missing, ...row } = savedFile(item);
      paths.set(row.bookId + ":" + row.fileKey, row.localPath);
      return {
        ...row,
        accountId,
        key: keyFor(row),
        state: "completed",
        localRootId: rootId,
        localRoot: rootName,
        path: row.localPath,
        actualFilename: row.localPath,
        downloadId: "folder:imported",
        presenceSource: "filesystem",
        presence: missing ? "missing" : "unknown",
      };
    }),
    "key",
  );
  const recipes = new Map();
  const jobs = [...intents, ...native].map(
    ({ audio, compareZip, requiredFormat, extracted, ...row }, index) => {
      const toChrome = index >= intents.length;
      const book = byId.get(row.bookId);
      const status = ["queued", "starting", "downloading"].includes(row.status)
        ? "paused"
        : row.status;
      const job = {
        ...row,
        id: keyFor(row, toChrome),
        accountId,
        status,
        ...(toChrome ? {} : { folderRootId: rootId, folderRootName: rootName }),
        bookTitle: book?.title || row.bookTitle || "Книга " + row.bookId,
        bytesReceived: status === "completed" ? row.totalBytes : 0,
        downloadId: null,
        error:
          status === "failed"
            ? "Загрузка не завершена. Повторите попытку."
            : null,
      };
      if (row.extractArchives) {
        job.postprocess =
          status !== "completed"
            ? { status: "pending" }
            : extracted
              ? { status: "completed" }
              : {
                  status: "failed",
                  error: "После переноса повторите распаковку.",
                };
      }
      if (toChrome && status === "completed") {
        // Browser download IDs refer only to the original profile. Retain
        // history but never claim an external file still exists on disk.
        files.push({
          ...entry(row),
          key: job.id,
          accountId,
          path: job.path,
          state: "completed",
          presence: "unknown",
          imported: true,
        });
      }
      if (["completed", "restricted", "restored"].includes(status)) return job;
      job.portableRetry = true;
      if (!book) return job;
      if (row.fileKey === "cover") {
        job.url = book.cover;
      } else if (row.fileKey === "metadata") {
        job.url = metadata(job, book, toChrome ? chromePaths : paths);
      } else {
        const source = sources.get(row.bookId + ":" + row.fileKey);
        if (!source || source.format !== job.format || book.downloadRestricted)
          return job;
        job.url = downloadUrl(row.bookId, source);
        if (audio) {
          const { title, authors, narrators, series, year } = book;
          const { cover, split, ...fields } = audio;
          const options = {
            ...fields,
            book: { title, authors, narrators, series, year },
            coverUrl: cover ? book.cover : null,
            id: source.id,
            bookId: job.bookId,
            filename: source.filename,
          };
          if (split && row.format === "mp3-zip") job.splitMp3 = options;
          else if (isMp3(row.format) || ["m4a", "m4b"].includes(row.format))
            job.audio = options;
        }
        if (compareZip && isMp3(job.format)) {
          restoreAudioCheck(job, book, recipes, requiredFormat);
          // Never silently mix direct and archived tracks after a change
          // of edition or the disappearance of the ZIP from the catalog.
          if (!job.audioCheck) delete job.url;
        }
      }
      return job;
    },
  );
  const meta = [...recipes.values()]
    .map(({ recipe }) => recipe)
    .filter((r) => r.pending.length || r.retryable.length);
  return { account, books, files, jobs, meta };
}

// Called by the worker after verifying the current account and refreshing
// the available variants. Never substitute a different or preview file.
export function verifyRestoredDownload(job, book) {
  const valid =
    book?.accountId === job.accountId &&
    book?.id === job.bookId &&
    book.available !== false &&
    book.formatsLoaded === true &&
    !book.downloadRestricted;
  const allowed = (url, match) =>
    book.files?.some(
      (f) => !f.fragment && match(f) && downloadUrl(book.id, f) === url,
    );
  const formatMatches = (f) => {
    const suffix = /\.([a-z0-9]+)$/i.exec(f.filename)?.[1];
    return (
      f.key === job.fileKey &&
      f.format === job.format &&
      (!suffix || job.path.toLowerCase().endsWith("." + suffix.toLowerCase()))
    );
  };
  if (
    !valid ||
    !job.url ||
    (!job.asset && !allowed(job.url, formatMatches)) ||
    (job.portableArchive &&
      !allowed(job.portableArchive, (f) => f.format === "mp3-zip"))
  )
    throw Error(
      "Форматы книги изменились. Обновите ЛитРес и выберите файлы заново.",
    );
}
