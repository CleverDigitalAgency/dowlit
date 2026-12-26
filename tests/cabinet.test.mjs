import test from "node:test";
import assert from "node:assert/strict";
import {
  artIndex,
  matchingBooks,
  searchFilter,
  shelvesFor,
} from "../src/cabinet-shelves.js";
import { copyBook, copyPaths } from "../src/cabinet-copy.js";
import {
  MemoryDirectoryHandle,
  paths,
  read,
  seed,
} from "./helpers/memory-fs.mjs";

test("responsive shelves partition every edition exactly once without modifying the catalogue", () => {
  const books = Object.freeze(
    Array.from({ length: 97 }, (_, i) => ({
      id: 97 - i,
      title: "Книга " + (97 - i),
    })),
  );
  for (const audio of [false, true])
    for (const detailed of [false, true])
      for (const ratio of [0.5, 1.35, 2.5, 12])
        for (const rows of [2, 3, 4]) {
          const options = { audio, detailed, ratio, rows };
          assert.deepEqual(shelvesFor([], options), []);
          const pages = shelvesFor(books, options);
          assert.equal(pages[0].label, "Недавно добавлены");
          let next = 0;
          for (const page of pages) {
            assert.equal(page.start, next);
            assert.ok(page.items.length > 0);
            assert.ok(page.spines >= 0 && page.spines < page.items.length);
            if (audio || detailed) assert.equal(page.spines, 0);
            next += page.items.length;
          }
          assert.deepEqual(
            pages.flatMap((p) => p.items.map((b) => b.id)),
            Array.from({ length: books.length }, (_, i) => i + 1),
          );
        }
  const compact = shelvesFor(books, {
    audio: false,
    detailed: false,
    ratio: 2.5,
    rows: 3,
  });
  assert.ok(compact.some((p) => p.spines > 0));
});

test("recent playback or reading takes priority over new additions, even for identically named editions", () => {
  const books = [
    { id: "old", title: "Лес", updatedAt: 2 },
    { id: "played", title: "Лес", updatedAt: 1, lastPlayed: 22 },
    { id: "new", title: "Город", updatedAt: 99 },
    { id: "recent", title: "Лес", updatedAt: 2, lastPlayed: 38 },
  ];
  for (const audio of [true, false]) {
    const shelves = shelvesFor(books, {
      audio,
      detailed: true,
      ratio: 0.8,
      rows: 2,
    });
    assert.equal(
      shelves[0].label,
      audio ? "Недавно слушали" : "Недавно читали",
    );
    assert.deepEqual(
      shelves.flatMap((p) => p.items.map((b) => b.id)),
      ["recent", "played", "new", "old"],
    );
  }
});

test("cover art stays within its palette and depends only on the edition key", () => {
  for (const key of [
    "",
    "Лес 1",
    "Автор/Книга.epub",
    "🌲",
    128,
    "Я".repeat(300),
  ]) {
    const index = artIndex(key);
    assert.ok(Number.isInteger(index) && index >= 0 && index < 12);
    assert.equal(artIndex(String(key)), index);
  }
});

test("search matches all words across fields, folds е and ё, and filters text and audio", () => {
  const text = {
    title: "Полёт",
    author: "Фёдор",
    kind: "text",
    path: "Архив/книга.epub",
  };
  const audio = {
    ...text,
    kind: "audio",
    path: "Сказки/1.mp3",
    version: "128 Кбит/с",
  };
  const books = [audio, text];
  assert.deepEqual(matchingBooks(books, "  "), books);
  assert.deepEqual(matchingBooks(books, "  ФЕДОР   полет "), books);
  assert.deepEqual(matchingBooks(books, "КНИГА.epub фёд"), [text]);
  assert.deepEqual(matchingBooks(books, "128 сказки", "audio"), [audio]);
  assert.deepEqual(matchingBooks(books, "полет", "text"), [text]);
  assert.deepEqual(matchingBooks(books, "полет 128", "text"), []);
  assert.deepEqual(matchingBooks(books, ".*"), []);
});

test("search includes alternate formats and non-first tracks without duplicating editions", () => {
  const book = {
    kind: "text",
    title: "Лес",
    path: "лес.epub",
    paths: ["лес.epub", "Текст/лес.fb2.zip"],
  };
  const audio = {
    kind: "audio",
    title: "Лес",
    path: "лес/01.mp3",
    paths: ["лес/01.mp3", "лес/02.mp3"],
  };
  const books = [book, audio];
  assert.deepEqual(matchingBooks(books, "fb2.zip"), [book]);
  assert.deepEqual(matchingBooks(books, "02.mp3 Лес"), [audio]);
  assert.deepEqual(matchingBooks(books, "лес"), books);
});

const album = {
  title: "Лес",
  author: "А/Б",
  kind: "audio",
  version: "MP3 128",
  paths: ["Диск 2/01.mp3", "Диск 1/01.mp3"],
};
const folder = "А_Б — Лес — MP3 128/";
const ignore = () => {};

test("copy keeps tracks in playback order in one safe folder and leaves the source unchanged", async () => {
  const root = new MemoryDirectoryHandle(),
    target = new MemoryDirectoryHandle("USB");
  for (const path of album.paths) await seed(root, path, path);
  const progress = [];
  const result = await copyBook(album, album.paths, root, target, (n, total) =>
    progress.push([n, total]),
  );
  assert.deepEqual(result, [folder + "001.mp3", folder + "002.mp3"]);
  assert.deepEqual(await paths(target), result);
  assert.deepEqual(await paths(root), [...album.paths].sort());
  for (const [i, path] of album.paths.entries()) {
    assert.equal(await read(target, result[i]), path);
    assert.equal(await read(root, path), path);
  }
  assert.deepEqual(progress[0], [0, 2]);
  assert.deepEqual(progress.at(-1), [2, 2]);
  assert.ok(
    progress.every(
      ([n, total], i) => total === 2 && (!i || n >= progress[i - 1][0]),
    ),
  );
});

test("three-digit track numbers preserve lexical ordering on devices", () => {
  const tracks = Array.from({ length: 100 }, (_, i) => i + "/song.mp3");
  const names = copyPaths({ ...album, paths: tracks }, tracks);
  assert.deepEqual([...names].sort(), names);
  assert.equal(names[0], folder + "001 — song.mp3");
  assert.equal(names.at(-1), folder + "100 — song.mp3");
});

test("copying one format skips occupied file and directory names without overwriting either", async () => {
  const root = new MemoryDirectoryHandle(),
    target = new MemoryDirectoryHandle("USB");
  const book = { kind: "text", paths: ["А/Лес.epub", "Б/Лес.txt"] };
  await seed(root, book.paths[0], "new");
  await seed(root, book.paths[1], "other format");
  await seed(target, "Лес.epub", "existing");
  await seed(target, "Лес (2).epub/b.txt", "kept");
  const result = await copyBook(book, [book.paths[0]], root, target, ignore);
  assert.deepEqual(result, ["Лес (3).epub"]);
  assert.equal(await read(target, result[0]), "new");
  assert.equal(await read(target, "Лес.epub"), "existing");
  assert.equal(await read(target, "Лес (2).epub/b.txt"), "kept");
  assert.equal((await paths(target)).length, 3);
});

test("collision suffix preserves the compound extension that readers use to identify zipped books", async () => {
  const root = new MemoryDirectoryHandle(),
    target = new MemoryDirectoryHandle("USB");
  for (const suffix of [".fb2.zip", ".TXT.ZIP", ".a4.pdf"]) {
    const name = "Лес" + suffix;
    await seed(root, name, "new");
    await seed(target, name, "original");
    const files = await copyBook(
      { kind: "text", paths: [name] },
      [name],
      root,
      target,
      ignore,
    );
    assert.deepEqual(files, ["Лес (2)" + suffix]);
    assert.equal(await read(target, name), "original");
    assert.equal(await read(target, files[0]), "new");
  }
});

test("empty, stale, absolute, internal and escaping paths cannot be exported", async () => {
  const root = new MemoryDirectoryHandle(),
    target = new MemoryDirectoryHandle("USB");
  await seed(root, album.paths[0], "audio");
  await seed(root, "private.txt", "unrelated");
  for (const selection of [
    [],
    [album.paths[0], "private.txt"],
    [album.paths[0], album.paths[0]],
  ])
    await assert.rejects(copyBook(album, selection, root, target, ignore));
  for (const path of [
    "../secret.mp3",
    "/outside.mp3",
    "a\\b.mp3",
    ".dowlit/secret.mp3",
    "x/../file.mp3",
  ]) {
    // Even a stale catalogue that lists an unsafe path must not authorize it.
    await seed(root, path, "secret");
    const requested = [album.paths[0], path];
    await assert.rejects(
      copyBook({ ...album, paths: requested }, requested, root, target, ignore),
    );
  }
  assert.deepEqual(await paths(target), []);
});

test("cancelling before a copy or between tracks leaves only completed tracks on the device", async () => {
  const root = new MemoryDirectoryHandle(),
    target = new MemoryDirectoryHandle("USB");
  for (const path of album.paths) await seed(root, path, path);
  const early = new AbortController();
  early.abort();
  await assert.rejects(
    copyBook(album, album.paths, root, target, ignore, early.signal),
    { name: "AbortError" },
  );
  assert.deepEqual(await paths(target), []);
  const stop = new AbortController();
  await assert.rejects(
    copyBook(
      album,
      album.paths,
      root,
      target,
      (n) => {
        if (n === 1) stop.abort();
      },
      stop.signal,
    ),
    { name: "AbortError" },
  );
  const first = folder + "001.mp3";
  assert.deepEqual(await paths(target), [first]);
  assert.equal(await read(target, first), album.paths[0]);
  assert.deepEqual(await paths(root), [...album.paths].sort());
});

test("cancelling a write removes the unfinished destination but keeps the existing copy", async () => {
  const root = new MemoryDirectoryHandle(),
    target = new MemoryDirectoryHandle("USB");
  await seed(root, album.paths[0], "audio bytes");
  await seed(target, "01.mp3", "original copy");
  const stop = new AbortController();
  const getFile = target.getFileHandle.bind(target);
  target.getFileHandle = async (name, options) => {
    const handle = await getFile(name, options);
    if (options?.create) {
      const open = handle.createWritable.bind(handle);
      handle.createWritable = async () => {
        const stream = await open();
        const write = stream.write.bind(stream);
        stream.write = async (chunk) => {
          await write(chunk);
          stop.abort();
        };
        return stream;
      };
    }
    return handle;
  };
  await assert.rejects(
    copyBook(album, [album.paths[0]], root, target, ignore, stop.signal),
    { name: "AbortError" },
  );
  assert.deepEqual(await paths(target), ["01.mp3"]);
  assert.equal(await read(target, "01.mp3"), "original copy");
  assert.equal(await read(root, album.paths[0]), "audio bytes");
});

test("cabinet and file filters share literal NFKC matching across narrator, track, and genre", () => {
  const matches = searchFilter("  семен   ИЮЛЬ   ＭＰ３  [ТЕСТ]  ");
  assert.equal(matches("Семе\u0308н", "Июль", null, "[Тест]", "MP3"), true);
  assert.equal(matches("Семён", "Июль", "тест", "MP3"), false);
  assert.equal(searchFilter("   ")(), true);
  assert.equal(searchFilter("")("anything"), true);
  const book = {
    kind: "audio",
    title: "Лес",
    narrator: "Семён, Иван",
    searchTags: "Июль Приключение",
  };
  assert.deepEqual(matchingBooks([book], "семен июль лес приключе"), [book]);
  assert.deepEqual(matchingBooks([book], "ИВАН", "text"), []);
});

test("device export does not duplicate existing prefixes and uses one width for 1000 tracks", () => {
  const paths = Array.from(
    { length: 1000 },
    (_, i) => "Album/" + String(i + 1).padStart(3, "0") + " — Глава.mp3",
  );
  const result = copyPaths({ ...album, paths }, paths);
  assert.equal(result[0], folder + "0001 — Глава.mp3");
  assert.equal(result.at(-1), folder + "1000 — Глава.mp3");
  assert.deepEqual([...result].sort(), result);
});
