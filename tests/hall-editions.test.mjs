import test from "node:test";
import assert from "node:assert/strict";
import { matchingBooks } from "../src/cabinet-shelves.js";
import { db } from "../src/db.js";
import { groupShelfBooks } from "../src/shelf-books.js";
import { openCabinet } from "../src/hall-cabinet.js";
import { fileExtension, fileKind } from "../src/local-files.js";
import { MemoryDirectoryHandle, seed } from "./helpers/memory-fs.mjs";

function edition(id, paths, fields = {}) {
  const files = paths.map((path) => {
    const extension = fileExtension(path);
    return {
      path,
      extension,
      readable: ["epub", "fb2.zip", "txt"].includes(extension),
    };
  });
  const { path, extension } = files[0];
  return {
    id,
    rootId: "home",
    bookId: "42",
    title: "Море",
    kind: fileKind(extension) === "audio" ? "audio" : "text",
    path,
    extension,
    paths,
    files,
    size: files.length,
    localIds: paths.map((_, i) => id + "-" + i),
    version: extension.toUpperCase(),
    ...fields,
  };
}

async function fixture(books) {
  const root = new MemoryDirectoryHandle("Полки");
  for (const book of books)
    for (const path of book.paths) await seed(root, path, path);
  return { rootId: "home", root, rootName: root.name, books };
}

test("a shelf card keeps all audio qualities, the player order and the original position keys", async () => {
  const books = [
    edition("low", ["a/1.mp3"], { version: "MP3 · 64 кбит/с" }),
    edition("high", ["b/2.mp3", "b/1.mp3"], {
      version: "MP3 · 128 кбит/с",
      author: "Автор",
      narrator: "Чтец",
    }),
    edition("a", ["Море.m4a"]),
    edition("b", ["Море.m4b"]),
    edition("text", ["Море.epub"], { bookId: "43" }),
    edition("notes", ["Материалы.pdf"]),
    edition("archive", ["mp3-zip/Море.zip"]),
  ];
  const snapshot = await fixture(books);
  const before = structuredClone(books);
  const cards = groupShelfBooks(books);
  assert.equal(cards.length, 2);
  assert.equal(cards[0].id, "high");
  assert.equal(cards[0].narrator, "Чтец");
  assert.equal(cards[0].supplement.id, "notes");
  assert.equal(cards[1].id, "text");
  assert.equal(matchingBooks(cards, "Материалы", "audio").length, 1);
  assert.equal(matchingBooks(cards, "128 Чтец", "audio").length, 1);
  const { library, name, notice } = await openCabinet({ snapshot });
  assert.equal(name, "Полки");
  assert.equal(notice, "");
  assert.equal(library.text.length, 1);
  assert.equal(library.audio.length, 1);
  const [card] = library.audio;
  assert.equal(card.author, "Автор");
  assert.equal(card.reader, "Чтец");
  assert.equal(card.id, JSON.stringify(["home", "high"]));
  assert.deepEqual(
    card.variants.map((v) => v.format),
    ["MP3 · 128 кбит/с", "MP3 · 64 кбит/с", "M4B", "M4A"],
  );
  assert.deepEqual(
    card.variants.map((v) => JSON.parse(v.id)[1]),
    ["high", "low", "b", "a"],
  );
  assert.deepEqual(
    card.variants[0].tracks.map((t) => t.src.name),
    ["2.mp3", "1.mp3"],
  );
  assert.deepEqual(books, before);

  Object.assign(books[1], { lastPlayed: 123, progress: 0.45 });
  Object.assign(books[0], { lastPlayed: 12, progress: 0.8 });
  Object.assign(books[3], { lastPlayed: 500, progress: 0.7 });
  const [recent] = groupShelfBooks(books);
  assert.equal(recent.id, "high");
  assert.equal(recent.progress, 0.45);
  assert.equal(
    (await openCabinet({ snapshot })).library.audio[0].id,
    card.variants[0].id,
  );
});

test("text cards combine local format folders, retain the most recently read file, distinguish PDF variants", async () => {
  const text = { bookId: "" };
  const books = [
    edition("ios", ["Дома/ios.epub/Море.epub"], text),
    edition("fb", ["Дома/fb2/Море.fb2.zip", "Дома/fb2/Море.txt"], {
      ...text,
      lastPlayed: 100,
    }),
    edition(
      "pdf",
      ["Дома/pdf/Море.a4.pdf", "Дома/pdf/Море.a6.pdf", "Дома/pdf/Море.pdf"],
      text,
    ),
  ];
  const cards = groupShelfBooks(books);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].files.length, 6);
  assert.equal(cards[0].id, "fb");
  assert.equal(cards[0].size, 6);
  const { library } = await openCabinet({ snapshot: await fixture(books) });
  assert.equal(library.text.length, 1);
  const [card] = library.text;
  assert.deepEqual(
    card.variants.map((v) => v.format),
    ["FB2 · ZIP", "TXT", "EPUB · iOS", "PDF · A4", "PDF · A6", "PDF"],
  );
  assert.deepEqual(
    card.variants.map((v) => JSON.parse(v.id)[1]),
    cards[0].localIds,
  );
  assert.equal(card.file.name, "Море.fb2.zip");
  assert.equal(card.variants.at(-1).file.name, "Море.pdf");
});

test("untagged M4B and numbered chapters match by location, unrelated books and manual groups keep their cards", () => {
  const books = [
    edition("a", ["Море/Море.m4b"], {
      bookId: "local:a",
      author: "Автор",
      narrator: "Чтец",
    }),
    edition("b", ["Море/01.mp3", "Море/02.mp3"], { bookId: "local:b" }),
    edition("c", ["Море/Море.ogg"], { bookId: "local:c", author: "Другой" }),
    edition("d", ["Море/Море.m4a"], {
      bookId: "local:d",
      author: "Автор",
      narrator: "Другой",
    }),
    edition("e", ["Море/Море.wav"], { bookId: "local:e", manualTitle: "Море" }),
    edition("f", ["Рядом/Море.m4b"], { bookId: "local:f" }),
    edition("g", ["Море/Море.mp3"]),
    edition("h", ["Море/Море.m4b"], { bookId: "43" }),
    edition("i", ["Море/Море.m4b"], { rootId: "work" }),
  ];
  assert.deepEqual(
    groupShelfBooks(books).map((c) => c.editions.map((e) => e.id)),
    [["b", "a"], ["c"], ["d"], ["e"], ["f"], ["g"], ["h"], ["i"]],
  );
});

test("only an explicit book ID in the same library attaches a document to a recording", () => {
  const cards = groupShelfBooks([
    edition("audio", ["Море.m4b"]),
    edition("otherRoot", ["Материалы.pdf"], { rootId: "other" }),
    edition("localAudio", ["Волна.m4b"], { bookId: "local:abc" }),
    edition("localText", ["Волна.pdf"], { bookId: "local:abc" }),
  ]);
  assert.equal(cards.length, 4);
  assert.ok(cards.every((card) => !card.supplement));
});

test("a generated album ID alone cannot combine unrelated files in a loose folder", () => {
  const books = [
    edition("f", ["Разное/Море.mp3"], { bookId: "local:loose" }),
    edition("g", ["Разное/Степь.m4a"], {
      bookId: "local:loose",
      title: "Степь",
    }),
    edition("h", ["Отдельно/mp3-128/001.mp3"], {
      bookId: "local:album",
      title: "001",
    }),
    edition("i", ["Отдельно/m4b/Книга.m4b"], {
      bookId: "local:album",
      title: "Книга",
    }),
  ];
  assert.deepEqual(
    groupShelfBooks(books).map((card) => card.editions.map((e) => e.id)),
    [["f"], ["g"], ["h", "i"]],
  );
});

test("a missing edition falls back to an available format without changing the remaining ID", async () => {
  const snapshot = await fixture([
    edition("audio", ["Море.mp3"]),
    edition("text", ["Луг.epub", "Луг.rtf"], { bookId: "55" }),
  ]);
  await snapshot.root.removeEntry("Луг.epub");
  snapshot.books.push(edition("missing", ["Море.m4b"]));
  const { library, notice } = await openCabinet({ snapshot });
  assert.ok(notice);
  assert.equal(library.audio[0].id, JSON.stringify(["home", "audio"]));
  assert.equal(library.audio[0].variants.length, 1);
  assert.equal(library.text[0].id, JSON.stringify(["home", "text-1"]));
  assert.equal(library.text[0].exportOnly, true);
  await assert.rejects(
    openCabinet({ snapshot, rootId: "other" }),
    /папка изменилась/,
  );
});

test("one custom jacket is shared by all versions without creating object URLs", async (t) => {
  const cover = new Blob(["Cover"], { type: "image/png" });
  const snapshot = await fixture([
    edition("a", ["Море.m4b"]),
    edition("b", ["Море.mp3"], { customCover: "selected" }),
  ]);
  const get = t.mock.method(db, "get", async () => ({ blob: cover }));
  const { library } = await openCabinet({ snapshot });
  assert.equal(get.mock.callCount(), 1);
  assert.deepEqual(get.mock.calls[0].arguments, [
    "meta",
    "book-art:home:selected",
  ]);
  const [book] = library.audio;
  assert.equal(book.cover, cover);
  assert.ok(book.variants.every((v) => v.cover === cover));
});

test("export-only books stay on the shelf and progress counts cards, not files or editions", async () => {
  const snapshot = await fixture([
    edition("a", ["Море.m4b"]),
    edition("b", ["Море.mp3"]),
    edition("c", ["Дом.rtf", "Дом.djvu"], { bookId: "44" }),
    edition("d", ["Город.txt", "Город.docx"], { bookId: "45" }),
  ]);
  snapshot.books.push(edition("missing", ["Нет.pdf"], { bookId: "46" }));
  const calls = [];
  const { library } = await openCabinet({
    snapshot,
    onProgress: (completed, total) => calls.push([completed, total]),
  });
  assert.deepEqual(calls, [
    [1, 4],
    [2, 4],
    [3, 4],
    [4, 4],
  ]);
  assert.equal(library.audio.length, 1);
  assert.equal(library.text.length, 2);
  const [unsupported, readable] = library.text;
  assert.equal(unsupported.exportOnly, true);
  assert.deepEqual(
    unsupported.variants.map((v) => v.format),
    ["RTF", "DJVU"],
  );
  assert.ok(unsupported.variants.every((v) => v.exportOnly));
  assert.equal(readable.exportOnly, false);
  assert.deepEqual(
    readable.variants.map((v) => v.format),
    ["TXT"],
  );
});
