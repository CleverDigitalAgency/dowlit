import test from "node:test";
import assert from "node:assert/strict";
import { groupOriginals } from "../src/cabinet-catalog.js";
import { fileExtension, fileKind } from "../src/local-files.js";

function inventory(paths) {
  const rows = paths.map((path) => {
    const name = path.split("/").at(-1),
      extension = fileExtension(name);
    return { path, name, extension, kind: fileKind(extension) };
  });
  const records = paths.map((path, i) => ({
    key: "source-" + i,
    path,
    originalPath: "Входящие/" + rows[i].name,
    matched: true,
  }));
  return { rows, records };
}

function player(editions) {
  return new Map(
    editions.flatMap((edition) =>
      edition.tracks.map((track) => [track.path, { edition, track }]),
    ),
  );
}

test("same title and author remain separate per audio edition, using playlist order across discs", () => {
  const paths = [
    "Книга/Диск 2/01.mp3",
    "Книга/Диск 1/01.mp3",
    "Другая/01.mp3",
    "Другая/02.mp3",
  ];
  const { rows, records } = inventory(paths);
  const data = { title: "Дорога", author: "Анна", bookId: "one" };
  const first = {
    ...data,
    id: "1",
    narrator: "Саша",
    tracks: [{ path: paths[1] }, { path: paths[0] }],
  };
  const second = {
    ...data,
    id: "2",
    narrator: "Катя",
    tracks: [{ path: paths[2] }, { path: paths[3] }],
  };
  const grouped = groupOriginals(records, rows, player([first, second]));
  assert.equal(grouped.length, 2);
  assert.deepEqual(grouped.find((b) => b.narrator === "Саша").records, [
    records[1],
    records[0],
  ]);
  assert.deepEqual(
    grouped.find((b) => b.narrator === "Катя").records,
    records.slice(2),
  );
  assert.deepEqual(
    records.map((r) => r.path),
    paths,
  );
});

test("identical names are not enough to include an unrelated audio file, a missing copy or a different title", () => {
  const paths = [
    "Сборник/01.mp3",
    "Сборник/02.mp3",
    "Сборник/03.mp3",
    "Сборник/04.mp3",
    "Чужая/01.mp3",
  ];
  const { rows, records } = inventory(paths);
  records[2].matched = false;
  rows[0].bookFields = { title: "Редакция", author: "Анна" };
  const tracks = [...paths.slice(0, 3), "Отдельный файл без исходника.mp3"].map(
    (path) => ({ path }),
  );
  const books = groupOriginals(
    records,
    rows,
    player([{ id: "story", title: "Глава", tracks }]),
  );
  assert.equal(books.length, 4);
  const book = books.find((b) => b.title === "Редакция");
  assert.deepEqual(book.records, records.slice(0, 2));
  assert.equal(book.author, "Анна");
  assert.equal(new Set(books.flatMap((b) => b.records)).size, 5);
});

test("same text book groups its formats, respecting folder boundaries and independent ZIPs", () => {
  const { rows, records } = inventory([
    "Одна/Сад.txt",
    "Одна/Сад.fb2.zip",
    "Одна/Сад.epub",
    "Одна/Сад.zip",
    "Другая/Сад.txt",
    "Одна/Роща.txt",
  ]);
  const books = groupOriginals(records, rows, new Map());
  assert.equal(books.length, 4);
  assert.deepEqual(
    new Set(books.find((b) => b.records.length === 3).records),
    new Set(records.slice(0, 3)),
  );
  assert.equal(books.filter((b) => b.records.length === 1).length, 3);
});

test("a thousand-track edition groups only its imported files without changing source records", () => {
  const paths = Array.from({ length: 1002 }, (_, i) => "Части/" + i + ".mp3");
  const { rows, records } = inventory(paths);
  const tracks = paths.map((path) => ({ path }));
  const books = groupOriginals(
    Object.freeze([...records].reverse()),
    rows,
    player([{ id: "long", title: "Длинная", tracks }]),
  );
  assert.equal(books.length, 1);
  assert.deepEqual(books[0].records, records);
});

test("the listening order takes precedence over track filename order", () => {
  const { rows, records } = inventory(["a/01.mp3", "a/02.mp3", "a/03.mp3"]);
  const tracks = rows.map((row, id) => ({ path: row.path, id: String(id) }));
  const progress = { order: ["2", "0", "1"] };
  const [book] = groupOriginals(
    records,
    rows,
    player([{ id: "reordered", title: "Три дня", tracks, progress }]),
  );
  assert.deepEqual(book.records, [records[2], records[0], records[1]]);
});
