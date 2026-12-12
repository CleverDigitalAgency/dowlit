import test from "node:test";
import assert from "node:assert/strict";
import { memoryDatabase } from "../src/db.js";
import {
  applyBookInfo,
  saveBookInfo,
  resetBookInfo,
  localCover,
  issuesFor,
} from "../src/book-info.js";
import { inventoryStamp } from "../src/folder-watch.js";
import { matchingBooks, shelvesFor } from "../src/cabinet-shelves.js";

function setup() {
  const store = memoryDatabase();
  store.prefix = async (name, prefix) =>
    (await store.all(name)).filter((row) => row.key.startsWith(prefix));
  return store;
}
test("catalog overrides follow stable IDs, leave unchanged tags alone and stay in one folder", async () => {
  const storage = setup();
  const original = {
    rootId: "home",
    title: "Original",
    author: "Alice",
    localIds: ["file"],
  };
  await saveBookInfo(
    original,
    { title: "Mine", author: "Alice", genre: "Сказка" },
    undefined,
    storage,
  );
  const [renamed, other] = await applyBookInfo(
    [
      { ...original, path: "new.pdf", author: "Beth" },
      { ...original, rootId: "other" },
    ],
    storage,
  );
  assert.equal(renamed.title, "Mine");
  assert.equal(renamed.author, "Beth");
  assert.equal(matchingBooks([renamed], "сказка", "").length, 1);
  assert.equal(other.title, "Original");
  await resetBookInfo(renamed, storage);
  assert.equal((await applyBookInfo([original], storage))[0].title, "Original");
});
test("one cover for an audiobook survives splitting, even after resetting one chapter", async () => {
  const storage = setup();
  const art = new Blob(["sample"], { type: "image/jpeg" });
  const rootId = "one";
  const book = {
    rootId,
    localIds: ["a", "b"],
    title: "Winter",
    manualTitle: "Winter",
  };
  await saveBookInfo(
    book,
    { author: "Иван", title: "Snow", narrator: "Мария" },
    art,
    storage,
  );
  const [a, b] = await applyBookInfo(
    ["a", "b"].map((localId) => ({
      rootId,
      title: "Summer",
      manualTitle: "Summer",
      tracks: [{ localId }],
    })),
    storage,
  );
  assert.equal(b.title, "Summer");
  assert.equal(b.narrator, "Мария");
  assert.deepEqual(issuesFor(b), []);
  await resetBookInfo(a, storage);
  assert.equal(await (await localCover(b, storage)).text(), "sample");
  await resetBookInfo(b, storage);
  assert.equal(await localCover(b, storage), undefined);
});
test("watcher ignores enumeration order, index metadata and managed sidecars", () => {
  const rows = [
    { name: "a.txt", path: "a.txt", size: 10, lastModified: 1 },
    { path: "b.mp3", name: "b.mp3", size: 20, lastModified: 2 },
  ];
  const before = inventoryStamp(rows);
  assert.equal(
    inventoryStamp(
      [...rows]
        .reverse()
        .map((row) => ({ ...row, fingerprint: "d1", addedAt: 4 }))
        .concat({ name: "book.json" }),
    ),
    before,
  );
  for (const patch of [
    { author: "A" },
    { size: 21 },
    { path: "c.txt" },
    { lastModified: 7 },
  ])
    assert.notEqual(
      inventoryStamp([{ ...rows[0], ...patch }, rows[1]]),
      before,
    );
});
test("an old book added today takes precedence over a recent file modification", () => {
  const books = [
    { title: "old", updatedAt: 99, addedAt: 1 },
    { title: "new", updatedAt: 20, addedAt: 2 },
  ];
  const pages = shelvesFor(books, {
    audio: false,
    detailed: false,
    ratio: 2,
    rows: 2,
  });
  assert.equal(pages[0].items[0].title, "new");
});
