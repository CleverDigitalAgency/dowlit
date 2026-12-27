import test from "node:test";
import assert from "node:assert/strict";
import { scanFiles } from "../src/hall/listen.js";

function file(path, body = "data") {
  return Object.assign(
    new File([body], path.split("/").at(-1), { lastModified: 7 }),
    {
      webkitRelativePath: path,
    },
  );
}
const note = (data) => file("Полка/Книга [45]/book.json", JSON.stringify(data));

test("Dowlit book.json, multiple authors and series, album folders and stable IDs", async () => {
  const source = [
    file("Полка/Книга [45]/mp3-128/10.mp3"),
    file("Полка/Книга [45]/mp3-128/2.mp3"),
    file("Полка/Книга [45]/epub/book.epub"),
  ];
  const bare = await scanFiles(source);
  const metadata = {
    schemaVersion: 1,
    title: "Старая книга",
    authors: ["Ирина Речная", "Марк Берег"],
    narrators: ["Чтец"],
    series: [
      { name: "Сказки", order: 3 },
      { name: "У реки" },
      { name: "Сказки" },
    ],
  };
  const cover = file("Полка/Книга [45]/cover.jpg");
  const books = await scanFiles(
    [...source, note(metadata), cover],
    async () => ({
      fields: { artist: "Чтец", album: "Другое", series: "Другая серия" },
    }),
  );
  for (const kind of ["audio", "text"]) {
    const [book] = books[kind];
    assert.equal(books[kind].length, 1);
    assert.equal(book.id, bare[kind][0].id);
    assert.equal(book.title, metadata.title);
    assert.deepEqual(book.authors, metadata.authors);
    assert.equal(book.author, metadata.authors.join(", "));
    assert.equal(book.series, "Сказки");
    assert.deepEqual(book.seriesNames, ["Сказки", "У реки"]);
    assert.equal(book.cover, cover);
  }
  assert.deepEqual(
    books.audio[0].tracks.map((t) => t.src),
    [source[1], source[0]],
  );
  assert.equal(books.text[0].file, source[2]);
  assert.equal(books.text[0].reader, "");
  assert.equal(books.audio[0].reader, "Чтец");
  assert.equal(bare.audio[0].title, "Книга");
});

test("nested sidecars, distinct people, inverted names, no narrators", async () => {
  const doc = file("Полка/Книга [45]/Текст.txt");
  const data = {
    persons: [
      { role: "reader", name: "Чтец" },
      { role: "author", full_name: "Грин, Александр" },
      { role: "author", name: "Другой Автор" },
      { role: "author", name: "Другой Автор" },
    ],
    seriesName: "Библиотека, тома",
  };
  for (const wrapper of [{ book: data }, { payload: { data } }]) {
    const {
      text: [book],
    } = await scanFiles([doc, note(wrapper)]);
    assert.deepEqual(book.authors, ["Грин, Александр", "Другой Автор"]);
    assert.deepEqual(book.seriesNames, ["Библиотека, тома"]);
  }
  const {
    text: [book],
  } = await scanFiles([
    doc,
    note({ author: "Иван Иванов, Юрий Юрин; Илья Ильин", series: "Зима" }),
  ]);
  assert.deepEqual(book.authors, ["Иван Иванов", "Юрий Юрин", "Илья Ильин"]);
  assert.equal(book.series, "Зима");
});

test("name fallback, broken sidecar, no credit from numbered tracks or unnamed collections", async () => {
  const { audio, text } = await scanFiles([
    file("Аудио/Елена Петрова — Сказка [90]/01.ogg"),
    file("Аудио/Елена Петрова — Сказка [90]/02.ogg"),
    file("Полка/Книга [45]/book.json", "{"),
    file("Полка/Книга [45]/Марк Берег - Река.txt"),
    file("Фантастика/Глава - Введение.pdf"),
    file("Фантастика/01 - Глава.fb2"),
    file("Фантастика/Война и мир — Том 1.epub"),
    file("Иван Петров — Коллекция/Письма.txt"),
    file("Иван Петров — Коллекция/Дневник.txt"),
  ]);
  assert.equal(audio[0].title, "Сказка");
  assert.equal(audio[0].author, "Елена Петрова");
  const book = text.find((b) => b.title === "Река");
  assert.deepEqual(book.authors, ["Марк Берег"]);
  assert.equal(book.series, "");
  assert(text.some((b) => b.title === "Письма"));
  assert(text.some((b) => b.title === "Дневник"));
  for (const item of text.filter((b) => b !== book)) {
    assert.deepEqual(item.authors, []);
    assert.deepEqual(item.seriesNames, []);
  }
});

test("MP3 ID3v2.4 multi-value album artist, series, and chapter", async () => {
  const sync = (n) => Buffer.from([0, 0, n >> 7, n & 127]);
  function tag(id, value) {
    const payload = Buffer.from("\x03" + value);
    return Buffer.concat([
      Buffer.from(id),
      sync(payload.length),
      Buffer.alloc(2),
      payload,
    ]);
  }
  const frames = Buffer.concat([
    tag("TALB", "Летний день"),
    tag("TIT2", "Вступление"),
    tag("TPE1", "Исполнитель"),
    tag("TPE2", "Анна Ночь\0Иван День"),
    tag("TXXX", "SERIES\0Времена года"),
    tag("TXXX", "NARRATOR\0Чтец"),
  ]);
  const id3 = Buffer.concat([
    Buffer.from("ID3\x04\0\0"),
    sync(frames.length),
    frames,
  ]);
  const {
    audio: [book],
  } = await scanFiles([file("Глава.mp3", id3)]);
  assert.deepEqual(book.authors, ["Анна Ночь", "Иван День"]);
  assert.equal(book.author, "Анна Ночь, Иван День");
  assert.equal(book.reader, "Чтец");
  assert.equal(book.title, "Летний день");
  assert.equal(book.tracks[0].title, "Вступление");
  assert.equal(book.series, "Времена года");
});

test("external metadata reader fallback", async () => {
  const {
    text: [book],
  } = await scanFiles([file("Книга.fb2")], async () => ({
    fields: { title: "Утро", artist: "Анна Река", series: "Дни" },
  }));
  assert.deepEqual(book.authors, ["Анна Река"]);
  assert.equal(book.title, "Утро");
  assert.deepEqual(book.seriesNames, ["Дни"]);
});

test("loose books with the same basename keep all document variants and per-file IDs", async () => {
  const path = "Полка/Анна Снег — Море.";
  const files = ["fb2", "epub", "a4.pdf", "a6.pdf", "ios.epub"].map((ext) =>
    file(path + ext),
  );
  const { text } = await scanFiles([
    ...files,
    file("Другая/Анна Снег — Море.pdf"),
    file("Полка/Анна Снег — Море. Том 2.pdf"),
  ]);
  assert.equal(text.length, 3);
  const book = text.find((b) => b.variants.length > 1);
  assert.equal(book.author, "Анна Снег");
  assert.equal(book.title, "Море");
  assert.equal(book.format, "EPUB");
  assert.deepEqual(
    book.variants.map((v) => v.format),
    ["EPUB", "EPUB · iOS", "FB2", "PDF · A4", "PDF · A6"],
  );
  for (const source of files) {
    const {
      text: [single],
    } = await scanFiles([source]);
    assert.equal(book.variants.find((v) => v.file === source).id, single.id);
  }
});

test("loose files with conflicting authors, titles or narrators stay separate", async () => {
  const { text, audio } = await scanFiles(
    [
      file("Полка/Отчёт.epub"),
      file("Полка/Отчёт.pdf"),
      file("Полка/Книга.epub"),
      file("Полка/Книга.fb2"),
      file("Полка/Море.m4b"),
      file("Полка/Море.mp3"),
    ],
    async (source) => ({
      fields: source.name.startsWith("Отчёт")
        ? { title: source.name.endsWith("pdf") ? "Первый" : "Второй" }
        : source.name.startsWith("Книга")
          ? { author: source.name.endsWith("fb2") ? "Иван" : "Нина" }
          : { narrators: [source.name.endsWith("mp3") ? "Анна" : "Михаил"] },
    }),
  );
  assert.equal(text.length, 4);
  assert.equal(audio.length, 2);
  assert.deepEqual(audio.map((b) => b.reader).sort(), ["Анна", "Михаил"]);
  assert([...text, ...audio].every((b) => b.variants.length === 1));
});

test("matching local audio tracks form separate playlists by format", async () => {
  const { audio } = await scanFiles([
    file("Полка/._Море.m4a"),
    file("Полка/__MACOSX/Снег.m4b"),
    file("Полка/$RECYCLE.BIN/01.mp3"),
    file("Полка/Книга/._001.mp3"),
    file("Полка/Море.m4a"),
    file("Полка/Море.m4b"),
    file("Полка/Море.mp3"),
    file("Полка/Снег.m4b"),
    file("Полка/Снег.mp3"),
    file("Полка/Книга/Книга.m4a"),
    file("Полка/Книга/Книга.m4b"),
    file("Полка/Книга/002.mp3"),
    file("Полка/Книга/001.mp3"),
    file("Полка/Дорога/001.mp3"),
    file("Полка/Дорога/002.m4a"),
    file("Полка/Дорога/002.mp3"),
    file("Полка/Дорога/001.m4a"),
  ]);
  assert.equal(audio.length, 4);
  const formats = (title) =>
    audio
      .find((b) => b.title === title)
      .variants.map((v) => [v.format, v.tracks.map((t) => t.src.name)]);
  assert.deepEqual(formats("Море"), [
    ["MP3", ["Море.mp3"]],
    ["M4B", ["Море.m4b"]],
    ["M4A", ["Море.m4a"]],
  ]);
  assert.deepEqual(formats("Снег"), [
    ["MP3", ["Снег.mp3"]],
    ["M4B", ["Снег.m4b"]],
  ]);
  assert.deepEqual(formats("Книга"), [
    ["MP3", ["001.mp3", "002.mp3"]],
    ["M4B", ["Книга.m4b"]],
    ["M4A", ["Книга.m4a"]],
  ]);
  assert.deepEqual(formats("Дорога"), [
    ["MP3", ["001.mp3", "002.mp3"]],
    ["M4A", ["001.m4a", "002.m4a"]],
  ]);
});

test("one card per backup and medium, no duplicated MP3 tracks across variants", async () => {
  const root = "Полка/Книга [45]/";
  const meta = note({ schemaVersion: 1, id: "45", title: "Книга" });
  const mp3 = [file(root + "mp3-128/1.mp3"), file(root + "mp3-128/2.mp3")];
  const low = file(root + "mp3-64/1.mp3");
  const main = file(root + "m4b/Книга.m4b");
  const epub = file(root + "epub/Книга.epub");
  const { audio, text } = await scanFiles([
    meta,
    mp3[1],
    main,
    mp3[0],
    low,
    epub,
    file(root + "a4.pdf/Книга.a4.pdf"),
    file(root + "fb2/Книга.fb2"),
  ]);
  assert.equal(audio.length, 1);
  assert.equal(text.length, 1);
  const [book] = audio;
  assert.equal(book.id, book.variants[0].id);
  assert.deepEqual(
    book.variants.map((v) => v.format),
    ["MP3 · 128 кбит/с", "MP3 · 64 кбит/с", "M4B"],
  );
  assert.deepEqual(
    book.variants[2].tracks.map((t) => t.src),
    [main],
  );
  assert.deepEqual(
    book.tracks.map((t) => t.src),
    mp3,
  );
  assert.deepEqual(
    book.variants[1].tracks.map((t) => t.src),
    [low],
  );
  assert.equal(new Set(book.variants.map((v) => v.id)).size, 3);
  assert(book.variants.every((v) => !v.variants));
  const {
    audio: [onlyMP3],
  } = await scanFiles([meta, low, ...mp3]);
  assert.equal(onlyMP3.id, book.variants[0].id);
  assert.equal(onlyMP3.format, "MP3 · 128 кбит/с");
  assert.equal(text[0].file, epub);
  assert.deepEqual(
    text[0].variants.map((v) => v.format),
    ["EPUB", "FB2", "PDF · A4"],
  );
});

test("same title never links different directories, missing or contradictory sidecar IDs", async () => {
  const root = "Полка/Книга [45]/";
  const formats = [file(root + "mp3-128/1.mp3"), file(root + "m4b/Книга.m4b")];
  for (const id of [undefined, 44, null, "", "abc"]) {
    const { audio } = await scanFiles([
      ...formats,
      note({ title: "Книга", id }),
    ]);
    assert.equal(audio.length, 2);
    assert(audio.every((book) => book.variants.length === 1));
  }
  const { audio } = await scanFiles([
    ...formats,
    note({ title: "Книга", id: 45 }),
    file(
      "Полка/Книга [46]/book.json",
      JSON.stringify({ id: 46, title: "Книга" }),
    ),
    file("Полка/Книга [46]/m4b/Книга.m4b"),
    file("Полка/Книга [45]/Бонус/1.mp3"),
  ]);
  assert.equal(audio.length, 3);
  assert.deepEqual(audio.map((b) => b.variants.length).sort(), [1, 1, 2]);
});

test("a complete M4B and numbered MP3 chapters matching the folder are alternatives", async () => {
  const main = file("Полка/Книга/Книга.m4b");
  const parts = [file("Полка/Книга/01.mp3"), file("Полка/Книга/02.mp3")];
  const {
    audio: [book],
  } = await scanFiles([...parts, main]);
  const {
    audio: [original],
  } = await scanFiles(parts);
  assert.deepEqual(
    book.variants.map((v) => v.format),
    ["MP3", "M4B"],
  );
  assert.deepEqual(
    book.variants[1].tracks.map((t) => t.src),
    [main],
  );
  assert.equal(book.variants[0].id, original.id);
  assert.deepEqual(
    book.tracks.map((t) => t.src),
    parts,
  );
  const {
    audio: [mixed],
  } = await scanFiles([...parts, file("Полка/Книга/03.m4b")]);
  assert.equal(mixed.tracks.length, 3);
  assert.equal(mixed.variants.length, 1);
});

test("archive extraction folders and loose exact title matches use the backup ID", async () => {
  const root = "Полка/Книга [45]/";
  const { audio, text } = await scanFiles([
    note({ id: 45, title: "Книга" }),
    file(root + "mp3-zip/Книга [56-01ab2345] — распаковано/01.mp3"),
    file(root + "m4b/Книга.m4b"),
    file(root + "fb2.zip/Книга.fb2 — распаковано/Книга.fb2"),
    file(root + "Книга.epub"),
    file(root + "Книга.txt"),
    file(root + "Письмо.txt"),
  ]);
  assert.equal(audio.length, 1);
  assert.deepEqual(
    audio[0].variants.map((v) => v.format),
    ["MP3 · из ZIP", "M4B"],
  );
  assert.equal(text.length, 2);
  assert.deepEqual(
    text.find((b) => b.variants.length === 3).variants.map((v) => v.format),
    ["EPUB", "FB2 · из ZIP", "TXT"],
  );
});
