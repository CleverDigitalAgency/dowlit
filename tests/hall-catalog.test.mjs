import assert from "node:assert/strict";
import test from "node:test";
import { parseCatalog, preferredFormats } from "../src/hall/catalog.js";

const saved = (...books) =>
  JSON.stringify({ source: "dowlit-litres", version: 1, books });
const audio = {
  title: "Морской ветер",
  authors: ["Мария Берег", "Иван Волн", " Иван  Волн "],
  kind: "audio",
  reader: " Анна\nОстров ",
  series: "Путешествия",
  path: "/audiobook/mariya-bereg/morskoy-veter-12345678/",
  formats: ["MP3 · ZIP", "M4B", "MP3 · 136 частей", "m4b"],
};
const text = {
  title: "Рассказ",
  authors: [],
  kind: "text",
  reader: "",
  path: "/book/rasskaz-12345/",
  formats: ["TXT", "FB2 · ZIP", "PDF · A4", "PDF · A6", "EPUB"],
};

test("catalogue imports whitelisted descriptive fields only", () => {
  const data = parseCatalog(
    "\uFEFF" +
      saved(text, {
        ...audio,
        url: "https://example.com",
        id: "demo-123",
        tracks: [{ src: "https://example.com" }],
        cover: "https://example.com",
      }),
  );
  assert.equal(data.text.length, 1);
  assert.equal(data.audio.length, 1);
  assert.deepEqual(data.audio[0], {
    id: "litres-12345678",
    title: audio.title,
    kind: "audio",
    authors: ["Мария Берег", "Иван Волн"],
    author: "Мария Берег, Иван Волн",
    reader: "Анна Остров",
    series: "Путешествия",
    seriesNames: ["Путешествия"],
    path: audio.path,
    formats: ["MP3 · ZIP", "M4B", "MP3 · 136 частей"],
    art: 12345678 % 12,
    podcast: false,
    online: true,
    tracks: [],
  });
  assert.equal(data.text[0].id, "litres-12345");
  assert.equal(data.text[0].series, "");
  assert.deepEqual(data.text[0].seriesNames, []);
  assert.deepEqual(parseCatalog(saved()), { text: [], audio: [] });
  for (const b of [...data.audio, ...data.text]) {
    const url = new URL(b.path, "https://www.litres.ru/");
    assert.equal(url.origin, "https://www.litres.ru");
    assert.equal(url.pathname, b.path);
  }
});

test("bad JSON, invalid version, malformed fields and repeated IDs fail explicitly", () => {
  for (const invalid of [
    "{",
    null,
    "null",
    "[]",
    "{}",
    saved(audio).replace("dowlit-litres", "other"),
    saved(text).replace('"version":1', '"version":2'),
  ])
    assert.throws(() => parseCatalog(invalid), TypeError);
  for (const row of [
    { title: "  " },
    { authors: "Автор" },
    { authors: [1] },
    { reader: {} },
    { formats: [{}] },
    { formats: "MP3" },
    { series: 42 },
    { kind: "online" },
  ])
    assert.throws(() => parseCatalog(saved(text, { ...audio, ...row })), /№2/);
  assert.throws(
    () =>
      parseCatalog(
        saved(text, { ...audio, path: "/audiobook/author/other-12345/" }),
      ),
    /повторяется/,
  );
});

test("only literal relative Litres book paths matching the medium are accepted", () => {
  for (const path of [
    text.path,
    "/audiobook/title-123",
    "/audiobook/t-0/",
    "/audiobook/t-123456789123456789/",
    "https://www.litres.ru/audiobook/name-12/",
    "//example.com/audiobook/name-12/",
    "/audiobook/\\example.com/name-12/",
    "/audiobook/../name-12/",
    "/audiobook/name-12/?url=https://example.com",
    "/audiobook/name-12/#anchor",
    "/audiobook/%2f%2f/name-12/",
    "/audiobook/%2E%2E/name-12/",
    "/audiobook/name-12/\n",
    "javascript:alert(1)",
    undefined,
    [audio.path],
  ])
    assert.throws(() => parseCatalog(saved({ ...audio, path })), /ссылку/);
});

test("direct tracks beat a ZIP if bitrate is unknown or equal", () => {
  const book = parseCatalog(saved(audio)).audio[0];
  const original = structuredClone(book);
  assert.deepEqual(preferredFormats(book), ["M4B", "MP3 · 136 частей"]);
  assert.deepEqual(book, original);
  assert.deepEqual(preferredFormats({ ...book, formats: ["ZIP · MP3"] }), [
    "ZIP · MP3",
  ]);
  assert.deepEqual(
    preferredFormats({
      ...book,
      formats: ["MP3 · ZIP · 128 кбит/с", "MP3 · 128 кбит/с"],
    }),
    ["MP3 · 128 кбит/с"],
  );
});

test("one original label per preferred codec, no invented rates or fragment downloads", () => {
  const formats = [
    "MP3 · 400 частей",
    "MP3 · ZIP · 128 кбит/с",
    "MP3 64",
    "M4A · 192 kbps",
    "m4a · 256kbps",
    "M4B",
    "M4B · 160 кбит/с",
    "MP3 · 320 кбит/с · фрагмент",
    "OGG",
    "FLAC",
    "AAC",
    "MP4",
    "M4B · 320 kbps · sample",
    "TXT",
  ];
  assert.deepEqual(preferredFormats({ ...audio, formats }), [
    "m4a · 256kbps",
    "M4B · 160 кбит/с",
    "MP3 · ZIP · 128 кбит/с",
  ]);
  assert.deepEqual(
    preferredFormats({ ...audio, formats: ["MP3 64", "MP3 128"] }),
    ["MP3 128"],
  );
  assert.deepEqual(
    preferredFormats({ ...audio, formats: ["WAV", "MP4", "M4B · демо"] }),
    [],
  );
  assert.deepEqual(
    preferredFormats({
      ...text,
      formats: [...text.formats, "M4B", "TXT · отрывок", "MP3 · ZIP"],
    }),
    text.formats,
  );
});

test("Litres listings accept podcast pages only for audio", () => {
  const path = "/podcast/avtor/nazvanie-45678/";
  const {
    audio: [book],
  } = parseCatalog(saved({ ...audio, path }));
  assert.equal(book.podcast, true);
  assert.equal(book.path, path);
  assert.throws(() => parseCatalog(saved({ ...text, path })), /ссылку/);
});

const exported = (...books) =>
  JSON.stringify({
    schemaVersion: 1,
    exportedAt: "2026-10-04T00:00:00.000Z",
    accounts: [{ id: "1", label: "private-fixture" }],
    books,
    files: [
      {
        bookId: "42",
        format: "pdf",
        path: "private-fixture",
        presence: "present",
      },
    ],
  });

test("extension exports keep edition metadata and discard private data, paths and handles", () => {
  const original = {
    id: "42",
    key: "1:42",
    accountId: "1",
    title: "Зима",
    kind: "audio",
    authors: ["Марк Север", "Анна Юг"],
    narrators: ["Ирина Река", "Елена День", "Елена День"],
    series: [
      { name: "Дни", order: 3 },
      { name: "Времена года", order: 4 },
    ],
    formats: ["mp3-zip", "mp3-64", "mp3-128", "m4a", "m4b"],
    path: "/podcast/private-fixture-85/",
    url: "https://example.com/private-fixture",
    files: [{ format: "mp3-128", filename: "private-fixture" }],
    reader: "private-fixture",
    tracks: [{ src: "private-fixture" }],
    podcast: true,
  };
  const data = parseCatalog(
    exported(original, { ...original, id: 42, accountId: "2" }),
  );
  assert.equal(data.audio.length, 1);
  const [book] = data.audio;
  assert.equal(book.id, "litres-42");
  assert.equal(book.author, "Марк Север, Анна Юг");
  assert.equal(book.reader, "Ирина Река, Елена День");
  assert.deepEqual(book.seriesNames, ["Дни", "Времена года"]);
  assert.equal(book.series, "Дни");
  assert.equal(book.path, null);
  assert.equal(book.podcast, false);
  assert.deepEqual(book.tracks, []);
  assert.deepEqual(book.formats, [
    "MP3 · ZIP",
    "MP3 · 64 кбит/с",
    "MP3 · 128 кбит/с",
    "M4A",
    "M4B",
  ]);
  assert.deepEqual(preferredFormats(book), ["M4A", "M4B", "MP3 · 128 кбит/с"]);
  assert.doesNotMatch(
    JSON.stringify(data),
    /private-fixture|accountId|presence|filename/,
  );
  const mixed = {
    ...JSON.parse(exported(original)),
    source: "dowlit-litres",
    version: 1,
  };
  assert.equal(parseCatalog(JSON.stringify(mixed)).audio[0].path, null);
});

test("legacy extension records may omit kind or list formats only inside book.files", () => {
  const result = parseCatalog(
    exported(
      {
        id: "42",
        title: "Зима",
        files: [{ format: "epub", filename: "Зима.epub" }],
      },
      {
        id: 43,
        title: "Весна",
        kind: "unknown",
        formats: [],
        files: [
          { format: "mp3-128", fragment: true },
          { format: "m4b" },
          { format: "m4b" },
          { format: "cover" },
        ],
      },
      { id: "44", title: "Лето", kind: "unknown" },
      {
        id: 45,
        title: "Осень",
        kind: "text",
        formats: ["fb2.zip", "a4.pdf", "a6.pdf", "ios.epub"],
      },
    ),
  );
  assert.equal(result.audio.length, 1);
  assert.deepEqual(result.audio[0].formats, ["M4B"]);
  assert.equal(result.text.length, 3);
  assert.deepEqual(result.text[0].formats, ["EPUB"]);
  assert.equal(result.text[1].unknown, true);
  assert.equal(result.text[1].reader, "");
  assert.deepEqual(result.text[1].formats, []);
  assert.deepEqual(result.text[2].formats, [
    "FB2 · ZIP",
    "PDF · A4",
    "PDF · A6",
    "EPUB · iOS",
  ]);
});

test("a resolved edition can replace its unknown duplicate; invalid export IDs are rejected", () => {
  const book = { title: "Фонарик", id: "357", path: "/book/misleading-123/" };
  const data = parseCatalog(
    exported(book, { ...book, kind: "audio", formats: ["mp3"] }),
  );
  assert.equal(data.text.length, 0);
  assert.equal(data.audio.length, 1);
  assert.equal(data.audio[0].id, "litres-357");
  assert.equal(data.audio[0].path, null);
  for (const id of [false, null, "12a", 1.5, ["13"], "9999999999999999999"])
    assert.throws(
      () => parseCatalog(exported({ ...book, id })),
      /идентификатор/,
    );
});
