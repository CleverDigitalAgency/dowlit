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

const account = { id: "7" };
const full = [{ file_type: "pdf", files: [{ id: 42, filename: "book.pdf" }] }];
async function restricted() {
  const h = setup();
  h.setItems([{ id: 1, is_drm: true }]);
  await h.sync.run(account);
  h.setItems([{ id: 1 }]);
  h.sync.api.fetchBook = async (id) => ({ id, is_drm: false });
  h.sync.api.fetchFiles = async () => full;
  h.book = () => h.database.get("books", "7:1");
  return h;
}
test("a restored edition bypasses the empty cache, combines with purchases and alerts once", async () => {
  const h = await restricted();
  const prior = await h.book();
  assert.equal(prior.formatsLoaded, true);
  const calls = [];
  h.setItems([{ id: 1 }, { id: 1 }, { id: 2, is_drm: false }]);
  h.sync.api.fetchBook = async (id) => {
    calls.push(id);
    await h.database.put("books", { ...prior, favorite: true });
    return { id, is_drm: false };
  };
  h.sync.notify = async (_, ids, restored) => {
    h.notifications.push({ ids, restored });
    return true;
  };
  await h.sync.run(account);
  await h.sync.run(account);
  assert.deepEqual(calls, ["1"]);
  assert.deepEqual(h.notifications, [{ ids: ["1", "2"], restored: 1 }]);
  const row = await h.book();
  assert.equal(row.downloadRestricted, false);
  assert.equal(row.downloadRestored, true);
  assert.equal(row.isNew, true);
  assert.equal(row.favorite, true);
  assert.equal(row.firstSeenAt, prior.firstSeenAt);
  assert.deepEqual(row.formats, ["pdf"]);
  assert.equal(row.files[0].id, "42");
  assert.deepEqual(await h.database.all("jobs"), []);
});

test("restrictions, missing or mismatched metadata never request the file list", async () => {
  const h = await restricted();
  let probes = 0,
    requests = 0;
  h.sync.api.fetchFiles = async () => {
    requests++;
    return full;
  };
  for (const meta of [
    { id: 1, is_drm: true },
    { id: 1 },
    { id: 2, is_drm: false },
  ]) {
    h.sync.api.fetchBook = async () => {
      probes++;
      return meta;
    };
    h.setItems([{ id: 1, is_drm: false }]);
    await h.sync.run(account);
    assert.equal((await h.book()).downloadRestricted, true);
  }
  h.setItems([{ id: 1, is_drm: true }]);
  await h.sync.run(account);
  assert.equal(probes, 3);
  assert.equal(requests, 0);
  assert.deepEqual(h.notifications, []);
});

test("a sample, malformed response or temporary error keeps the watch until a full file appears", async () => {
  const h = await restricted();
  h.setItems([{ id: 1, is_drm: false }]);
  for (const value of [
    [],
    {},
    [{ ...full[0], is_fragment: true }],
    [{ file_type: "sample_pdf", files: full[0].files }],
    [
      {
        files: [
          { id: "bad", filename: "book.pdf" },
          { id: 3, filename: "../book.pdf" },
        ],
      },
    ],
    ...["NETWORK", "FORBIDDEN", "RATE_LIMIT"].map((code) =>
      Object.assign(new Error(code), { code }),
    ),
  ]) {
    h.sync.api.fetchFiles = async () => {
      if (value instanceof Error) throw value;
      return value;
    };
    await h.sync.run(account);
    assert.equal((await h.book()).downloadRestricted, true);
    assert.deepEqual(h.notifications, []);
  }
  h.sync.api.fetchFiles = async () => full;
  await h.sync.run(account);
  assert.deepEqual(h.notifications, [["1"]]);
});

test("pending restoration is withdrawn on revocation and a later return is a new event", async () => {
  const h = await restricted();
  const notify = h.sync.notify;
  h.sync.notify = async () => false;
  await h.sync.run(account);
  assert.equal((await h.book()).downloadRestored, true);
  assert.deepEqual(
    (await h.database.get("meta", "sync:7")).pendingNotificationIds,
    ["1"],
  );
  h.sync.notify = notify;
  h.setItems([{ id: 1, is_drm: true }]);
  await h.sync.run(account);
  assert.deepEqual(h.notifications, []);
  assert.equal((await h.book()).isNew, false);
  assert.equal((await h.book()).downloadRestored, false);
  h.setItems([{ id: 1 }]);
  await h.sync.run(account);
  assert.deepEqual(h.notifications, [["1"]]);
});

test("no restoration can cross an account switch, expired session or cancelled scan", async () => {
  const h = await restricted();
  const prior = await h.book();
  h.sync.api.fetchFiles = async () => {
    throw Object.assign(new Error("expired"), { code: "AUTH" });
  };
  await assert.rejects(h.sync.run(account), { code: "AUTH" });
  h.sync.api.fetchFiles = async () => {
    h.sync.api.getAccount = async () => ({ id: "8" });
    return full;
  };
  await assert.rejects(h.sync.run(account), { code: "AUTH_MISMATCH" });
  h.sync.api.getAccount = async () => account;
  h.sync.api.fetchBook = async (id, { signal }) => {
    h.sync.cancel();
    assert.equal(signal.aborted, true);
    return { id, is_drm: false };
  };
  await h.sync.run(account);
  assert.deepEqual(await h.book(), prior);
  assert.deepEqual(await h.database.all("books", "8"), []);
  assert.deepEqual(h.notifications, []);
});
