// Explicit visual demonstration only. Never used for a real account.
import { buildFilePath, selectFiles } from "./core.js";
export const DEMO_SETTINGS = {
  folder: "LitRes",
  destination: "folder",
  layout: "author-title",
  textFormats: ["epub"],
  audioFormat: "best",
  concurrency: 3,
  monitoring: false,
  notifications: false,
  intervalHours: 6,
  saveMetadata: true,
  saveCover: true,
};
const examples = [
  [
    "Там, где растёт тишина",
    "Анна Лесная",
    "text",
    "sage",
    4.8,
    2024,
    "Современная проза",
    "Маленькие истории",
    "new",
  ],
  [
    "Искусство замечать",
    "Михаил Речной",
    "audio",
    "ink",
    4.7,
    2023,
    "Саморазвитие",
    "Внимание к жизни",
    "downloaded",
    ["Артём Рассказов"],
  ],
  [
    "На другой стороне лета",
    "Вера Солнечная",
    "text",
    "clay",
    4.9,
    2025,
    "Современная проза",
    "Маленькие истории",
    "pending",
  ],
  [
    "Город из бумаги",
    "Александр Северный",
    "text",
    "cream",
    4.6,
    2022,
    "Фантастика",
    "Атлас невозможного",
    "downloaded",
  ],
  [
    "Время для себя",
    "Елена Ветрова",
    "audio",
    "blue",
    4.8,
    2025,
    "Психология",
    "Внимание к жизни",
    "new",
    ["Мария Голосова"],
  ],
  [
    "За пределами карты",
    "Павел Дальний",
    "audio",
    "olive",
    4.5,
    2021,
    "Путешествия",
    "Дороги мира",
    "partial",
    ["Артём Рассказов", "Мария Голосова"],
  ],
  [
    "Письма к морю",
    "Софья Береговая",
    "text",
    "coral",
    4.7,
    2024,
    "Современная проза",
    "Маленькие истории",
    "pending",
  ],
  [
    "Жизнь простых вещей",
    "Дмитрий Тихий",
    "text",
    "gold",
    4.9,
    2023,
    "Искусство",
    "Внимание к жизни",
    "downloaded",
  ],
  [
    "Долгая дорога домой",
    "Вера Солнечная",
    "audio",
    "sage",
    4.6,
    2020,
    "Путешествия",
    "Дороги мира",
    "pending",
    ["Мария Голосова"],
  ],
  [
    "Сады завтрашнего дня",
    "Анна Лесная",
    "text",
    "ink",
    4.8,
    2025,
    "Фантастика",
    "Атлас невозможного",
    "new",
  ],
  [
    "Свет в окне",
    "Михаил Речной",
    "audio",
    "clay",
    4.4,
    2022,
    "Современная проза",
    "Маленькие истории",
    "failed",
    ["Артём Рассказов"],
  ],
  [
    "Собиратель облаков",
    "Александр Северный",
    "text",
    "blue",
    4.7,
    2024,
    "Фантастика",
    "Атлас невозможного",
    "pending",
  ],
];
export function createDemoState() {
  const books = examples.map(
    (
      [
        title,
        author,
        kind,
        demoColor,
        rating,
        year,
        genre,
        series,
        status,
        narrators = [],
      ],
      i,
    ) => {
      const id = String(900001 + i),
        audio = kind === "audio";
      const formats = audio
        ? ["mp3-zip", "mp3-128", "m4b", "mp3-64", "m4a"]
        : ["epub", "fb2.zip", "a4.pdf"];
      const files = formats.map((format, j) => ({
        id: `file-${id}`,
        key: `file-${id}:${format}`,
        fileType: audio ? "standard_quality_mp3" : "unknown",
        format,
        label: audio
          ? {
              "mp3-zip": "MP3 · ZIP",
              "mp3-128": "MP3 · 128 кбит/с",
              "mp3-64": "MP3 · 64 кбит/с",
              m4b: "M4B",
              m4a: "M4A",
            }[format]
          : format.toUpperCase(),
        filename: audio
          ? `${id}.${format === "mp3-zip" ? "zip" : format.split("-")[0]}`
          : `book.${format}`,
        size: audio
          ? ([265, 375, 485, 188, 356][j] + i * 12) * 1024 * 1024
          : (1400 + j * 5200 + i * 30) * 1024,
        kind,
        fragment: false,
      }));
      return {
        id,
        title,
        authors: [author],
        narrators,
        series: [{ name: series, order: (i % 4) + 1 }],
        genres: [genre],
        cover: "",
        url: "",
        kind,
        duration: audio ? (4 + i * 0.77) * 3600 : 0,
        pages: audio ? 0 : 180 + i * 23,
        rating,
        year,
        addedAt: `2025-11-${String(28 - i).padStart(2, "0")}T12:00:00Z`,
        formats,
        files,
        formatsLoaded: true,
        status,
        isNew: status === "new",
        favorite: [0, 3, 7].includes(i),
        downloadedFiles: status === "downloaded" ? 1 : 0,
        totalFiles: 1,
        missingFiles: 0,
        demoColor,
        annotation:
          "Это вымышленная книга для демонстрации интерфейса dowlit. Здесь в настоящей библиотеке будет описание из ЛитРес, сведения об авторах и доступные форматы. Демо не подключается к вашему аккаунту и не скачивает файлы.",
      };
    },
  );
  return {
    destination: {
      type: "folder",
      rootId: "demo-books",
      name: "Книги",
      permission: "granted",
    },
    destinations: [
      { rootId: "demo-books", name: "Книги" },
      { rootId: "demo-audio", name: "Аудиотека" },
      { rootId: "demo-archive", name: "Архив" },
    ],
    connection: { status: "connected", error: null },
    account: { id: "demo", label: "Демонстрационная библиотека" },
    books,
    settings: { ...DEMO_SETTINGS },
    sync: {
      running: false,
      phase: "done",
      count: 12,
      lastSuccess: new Date().toISOString(),
      error: null,
    },
    stats: { total: 12, downloaded: 3, new: 3, active: 2, failed: 1 },
    version: "1.11.0",
    jobs: [
      {
        id: "demo-1",
        bookId: books[5].id,
        bookTitle: books[5].title,
        filename: "001.mp3",
        format: "mp3-128",
        status: "downloading",
        bytesReceived: 182 * 1024 * 1024,
        totalBytes: 365 * 1024 * 1024,
        updatedAt: new Date().toISOString(),
      },
      {
        id: "demo-2",
        bookId: books[8].id,
        bookTitle: books[8].title,
        filename: "book.m4b",
        format: "m4b",
        status: "queued",
        bytesReceived: 0,
        totalBytes: 492 * 1024 * 1024,
        updatedAt: new Date().toISOString(),
      },
      {
        id: "demo-3",
        bookId: books[3].id,
        bookTitle: books[3].title,
        filename: "book.epub",
        format: "epub",
        status: "completed",
        bytesReceived: 2 * 1024 * 1024,
        totalBytes: 2 * 1024 * 1024,
        updatedAt: new Date().toISOString(),
      },
      {
        id: "demo-4",
        bookId: books[10].id,
        bookTitle: books[10].title,
        filename: "book.zip",
        format: "mp3-zip",
        status: "failed",
        bytesReceived: 0,
        totalBytes: 385 * 1024 * 1024,
        error:
          "Пример ошибки: соединение прервалось. Файл можно скачать повторно.",
        updatedAt: new Date().toISOString(),
      },
    ],
  };
}
export function createDemoPreview(state, ids, overrides = {}) {
  const files = [],
    unavailable = [],
    settings = { ...state.settings, ...overrides };
  let candidates = 0,
    checkBytes = 0,
    checkCount = 0;
  for (const id of ids) {
    const book = state.books.find((b) => b.id === id);
    if (!book) continue;
    const selected = selectFiles(book, settings);
    const zip = book.files.find((f) => f.format === "mp3-zip");
    if (
      zip &&
      selected.some((f) => /^mp3-\d+$/.test(f.format)) &&
      !settings.allFormats &&
      !settings.economy &&
      (settings.bestAudio ||
        (settings.audioFormats || [settings.audioFormat]).includes("best"))
    ) {
      candidates++;
      if (settings.compareZip !== false) {
        checkCount++;
        checkBytes += zip.size;
      }
    }
    if (!selected.length)
      unavailable.push({
        id,
        title: book.title,
        reason: "Выбранный формат недоступен",
      });
    for (const f of selected)
      files.push({
        bookId: id,
        bookTitle: book.title,
        filename: f.filename,
        format: f.format,
        size: f.size,
        path: buildFilePath(book, f, settings),
      });
    if (selected.length && settings.saveMetadata) {
      const file = { format: "metadata", filename: "book.json", kind: "asset" };
      files.push({
        bookId: id,
        bookTitle: book.title,
        filename: file.filename,
        format: file.format,
        asset: true,
        size: 1024,
        path: buildFilePath(book, file, settings),
      });
    }
  }
  return {
    files,
    checkBytes,
    checkCount,
    candidates,
    totalBytes: files.reduce((n, f) => n + f.size, 0),
    skipped: 0,
    unavailable,
  };
}
