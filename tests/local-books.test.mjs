import test from "node:test";
import assert from "node:assert/strict";
import { groupLocalBooks, groupOriginals } from "../src/cabinet-catalog.js";
import { fileExtension, fileKind } from "../src/local-files.js";
import { visibleBooks } from "../src/local-book-rows.js";
import { copyPaths } from "../src/cabinet-copy.js";

function row(path, size = 1, lastModified = 1) {
  const name = path.split("/").at(-1),
    extension = fileExtension(name);
  return {
    id: path,
    path,
    name,
    extension,
    kind: fileKind(extension),
    size,
    lastModified,
  };
}

function edition(list, source, changes) {
  const tracks = source.map(({ path }, i) => ({ id: "part" + i, path }));
  const edition = {
    tracks,
    id: "album",
    title: "На реке",
    author: "Петров",
    version: "MP3",
    ...changes,
  };
  for (const track of tracks) list.set(track.path, { track, edition });
}

test("file actions, transfer preview and original references use the same complete listening order", () => {
  const source = [
    row("1/01 Путь.mp3", 3),
    row("1/02 Озеро.mp3", 10),
    row("2/01 Мост.mp3", 5),
  ];
  const extra = row("1/01 Путь.m4b"),
    note = row("1/Заметки.txt"),
    rows = [extra, note, ...source];
  const list = new Map();
  edition(list, source, {
    progress: { order: ["part2", "part1", "part0"] },
    narrator: "Первый",
  });
  edition(list, [extra], { id: "other", version: "M4B", narrator: "Второй" });
  const books = groupLocalBooks(rows, list);
  assert.equal(books.length, 3);
  const full = books.find((b) => b.narrator === "Первый");
  assert.equal(full.size, 18);
  assert.deepEqual(full.files, [source[2], source[1], source[0]]);
  assert.deepEqual(
    copyPaths(full, full.paths).map((name) => name.split("/").at(-1)),
    ["001 — Мост.mp3", "002 — Озеро.mp3", "003 — Путь.mp3"],
  );
  const [group] = groupOriginals(
    source.map((r) => ({ ...r, matched: true })),
    rows,
    list,
  );
  assert.deepEqual(
    group.records.map((r) => r.path),
    full.paths,
  );
  const [subset] = visibleBooks(books, [source[0]], "name");
  assert.deepEqual(subset.members, [source[0]]);
  assert.equal(subset.book, full);
  assert.deepEqual(full.paths, source.map((r) => r.path).reverse());
});

test("text editions keep their formats separate from unrelated titles and generic archives", () => {
  const rows = [
    row("Тексты/Город.epub"),
    row("Тексты/Город.fb2.zip"),
    row("Тексты/Город.zip"),
    row("Клуб/Город.txt"),
    row("Тексты/cover.jpg"),
  ];
  const books = groupLocalBooks(rows, new Map());
  assert.equal(books.length, 4);
  assert.equal(books.filter((b) => b.kind === "file").length, 2);
  const both = books.find((b) => b.files.length === 2);
  assert.equal(both.title, "Город");
  assert.deepEqual(copyPaths(both, [both.paths[1]]), ["Город.fb2.zip"]);
  assert.equal(new Set(books.flatMap((b) => b.files)).size, rows.length);
});

test("the size and recency of a book reflect every part, regardless of its expanded state", () => {
  const a = row("Дорога/01.mp3", 2),
    b = row("Дорога/02.mp3", 12, 5),
    c = row("Письма.txt", 10, 3);
  const list = new Map();
  edition(list, [a, b], {});
  const books = groupLocalBooks([c, b, a], list);
  for (const sort of ["size", "modified", "name", "path"]) {
    const [first] = visibleBooks(books, [a, c], sort);
    assert.equal(first.book.kind, "audio");
    assert.equal(first.book.size, 14);
    assert.equal(first.book.updatedAt, 5);
    assert.deepEqual(first.members, [a]);
    assert.deepEqual(first.book.files, [a, b]);
  }
});

test("a large edition and single-file books do not create phantom copies or lose tracks", () => {
  const many = Array.from({ length: 1002 }, (_, n) =>
    row("Записки/" + n + ".mp3"),
  );
  const list = new Map();
  edition(list, many, {});
  const single = row("Река.m4b");
  const books = groupLocalBooks([...many, single], list);
  assert.equal(books.length, 2);
  assert.equal(books.find((b) => b.title === "Река").kind, "audio");
  assert.deepEqual(books.find((b) => b.files.length > 1).files, many);
  assert.deepEqual(visibleBooks(books, [], "path"), []);
});
