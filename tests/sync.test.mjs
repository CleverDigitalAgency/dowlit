import test from "node:test";
import assert from "node:assert/strict";
import { memoryDatabase } from "../src/db.js";
import { LibrarySync } from "../src/sync.js";
import { normalizeBook } from "../src/core.js";
function setup() {
  const database = memoryDatabase();
  let items = [{ id: 1, title: "First", art_type: 0 }],
    failure = null,
    notifications = [];
  const api = {
    async getAccount() {
      return { id: "7" };
    },
    async fetchLibrary() {
      if (failure) throw failure;
      return items;
    },
  };
  const sync = new LibrarySync({
    database,
    api,
    normalizeBook,
    notify: async (account, ids) => {
      notifications.push(ids);
      return true;
    },
  });
  return {
    database,
    sync,
    notifications,
    setItems(next) {
      items = next;
    },
    fail(error) {
      failure = error;
    },
  };
}
test("initial complete scan creates baseline without old-book notifications", async () => {
  const h = setup();
  await h.sync.run({ id: "7" });
  assert.equal(h.notifications.length, 0);
  assert.equal((await h.database.all("books", "7"))[0].isNew, false);
});
test("new books notify once and repeat scan does not notify again", async () => {
  const h = setup();
  await h.sync.run({ id: "7" });
  h.setItems([{ id: 1 }, { id: 2 }]);
  await h.sync.run({ id: "7" });
  await h.sync.run({ id: "7" });
  assert.deepEqual(h.notifications, [["2"]]);
});
test("failed scan preserves complete catalog and success timestamp", async () => {
  const h = setup();
  await h.sync.run({ id: "7" });
  const before = await h.database.get("meta", "sync:7");
  h.fail(new Error("timeout"));
  await assert.rejects(() => h.sync.run({ id: "7" }));
  assert.equal((await h.database.all("books", "7")).length, 1);
  assert.equal(
    (await h.database.get("meta", "sync:7")).lastSuccess,
    before.lastSuccess,
  );
});
test("removed and reappearing book is not a new purchase", async () => {
  const h = setup();
  await h.sync.run({ id: "7" });
  h.setItems([]);
  await h.sync.run({ id: "7" });
  assert.equal((await h.database.get("books", "7:1")).available, false);
  h.setItems([{ id: 1 }]);
  await h.sync.run({ id: "7" });
  assert.equal(h.notifications.length, 0);
});
test("account mismatch does not import data into another account", async () => {
  const h = setup();
  await assert.rejects(() => h.sync.run({ id: "8" }), /изменился/);
  assert.equal((await h.database.all("books")).length, 0);
});
test("catalog refresh preserves chosen formats and favorites", async () => {
  const h = setup();
  await h.sync.run({ id: "7" });
  const book = await h.database.get("books", "7:1");
  await h.database.put("books", {
    ...book,
    files: [{ id: "f" }],
    formats: ["epub"],
    formatsLoaded: true,
    favorite: true,
  });
  await h.sync.run({ id: "7" });
  const result = await h.database.get("books", "7:1");
  assert.equal(result.favorite, true);
  assert.equal(result.formatsLoaded, true);
  assert.deepEqual(result.formats, ["epub"]);
});
