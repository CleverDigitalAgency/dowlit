import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.js";
import { reconcileFiles } from "../src/file-identity.js";
import { scanDirectory } from "../src/local-files.js";
import {
  saveReading,
  loadReading,
  syncReading,
  moveReading,
} from "../src/reader-store.js";
import {
  MemoryDirectoryHandle,
  paths,
  read,
  seed,
} from "./helpers/memory-fs.mjs";

const path = "Автор/Город.txt";
const entry = (at = 900) => ({
  title: "Город",
  updatedAt: at,
  index: 27,
  offset: 0.3,
  progress: 0.4,
  bookmarks: [{ index: 9, offset: 0.1, progress: 0.14, createdAt: 45 }],
  history: [777, 40],
});
const key = (rootId) => "reading:" + rootId + ":" + path;
function setup(t) {
  const root = new MemoryDirectoryHandle(),
    meta = new Map();
  function enable(id, portable = true, history = false, libraryId = "example") {
    meta.set("library-root:" + id, { handle: root, rootId: id });
    meta.set("audio-config:" + id, {
      options: { portable, history },
      libraryId,
    });
  }
  t.mock.method(db, "get", async (store, key) => meta.get(key));
  t.mock.method(db, "put", async (store, row) =>
    meta.set(row.key, structuredClone(row)),
  );
  t.mock.method(db, "putMany", async (_, rows, remove = []) => {
    for (const key of remove) meta.delete(key);
    for (const row of rows) meta.set(row.key, structuredClone(row));
  });
  t.mock.method(db, "delete", async (store, key) => meta.delete(key));
  t.mock.method(db, "prefix", async (store, prefix) =>
    [...meta.values()].filter((row) => row.key?.startsWith(prefix)),
  );
  enable("old");
  enable("new");
  return { root, meta, enable };
}
test("reading stays in Chrome until portable storage is enabled, and reopens on another device", async (t) => {
  const { root, meta, enable } = setup(t);
  enable("old", false);
  await saveReading("old", root, path, entry());
  assert.deepEqual(await paths(root), []);
  enable("old");
  await syncReading("old", root, [{ path }]);
  const [file] = await paths(root);
  assert.match(file, /^\.dowlit\/reading\/[0-9a-f]{64}\.json$/);
  const disk = JSON.parse(await read(root, file));
  assert.equal(disk.history, undefined);
  assert.equal(disk.key, undefined);
  assert.deepEqual(disk.bookmarks, entry().bookmarks);
  await syncReading("new", root, [{ path: "Other.txt" }]);
  assert.equal(meta.get(key("new")), undefined);
  await syncReading("new", root, [{ path }]);
  assert.equal(meta.get(key("new")).index, 27);
  assert.deepEqual(meta.get(key("new")).history, []);
  assert.deepEqual(meta.get(key("new")).bookmarks, entry().bookmarks);
});
test("newer local position and removal win, an older scan never resurrects a bookmark", async (t) => {
  const { root, meta } = setup(t);
  await saveReading("old", root, path, entry());
  const latest = { ...entry(1200), bookmarks: [], progress: 0.9 };
  meta.set(key("new"), { key: key("new"), ...latest });
  await syncReading("new", root, [path]);
  const { record } = await loadReading("old", root, path);
  assert.equal(record.progress, 0.9);
  assert.deepEqual(record.bookmarks, []);
  assert.deepEqual(record.history, [777, 40]);
});
test("private reading history requires opt-in on both sides, merges when enabled", async (t) => {
  const { root, meta, enable } = setup(t);
  enable("old", true, true);
  await saveReading("old", root, path, entry());
  assert.deepEqual((await loadReading("new", root, path)).record.history, []);
  enable("new", true, true);
  await syncReading("new", root, [path]);
  assert.deepEqual(meta.get(key("new")).history, [777, 40]);
});
test("untrusted or foreign snapshots are neither imported nor overwritten; local state still saves", async (t) => {
  const { root, meta, enable } = setup(t);
  await saveReading("old", root, path, entry());
  const [file] = await paths(root),
    data = JSON.parse(await read(root, file));
  enable("new", true, true, "foreign");
  assert.ok((await loadReading("new", root, path)).warning);
  enable("new");
  for (const changes of [
    { path: "../wrong.txt" },
    { offset: -1e6 },
    { index: -100 },
    { progress: 22 },
    { bookmarks: [{}] },
    { history: ["bad"] },
    { updatedAt: Date.now() + 1e10 },
  ]) {
    await seed(root, file, JSON.stringify({ ...data, ...changes }));
    assert.ok((await syncReading("new", root, [path])).warning);
    assert.equal(meta.get(key("new")), undefined);
  }
  const before = await read(root, file);
  assert.ok((await saveReading("new", root, path, entry(1300))).warning);
  assert.equal(meta.get(key("new")).updatedAt, 1300);
  assert.equal(await read(root, file), before);
});
test("disabled storage and unlinked roots cannot bring back deleted reading data", async (t) => {
  const { root, meta, enable } = setup(t);
  await saveReading("old", root, path, entry());
  enable("new", false);
  assert.equal((await loadReading("new", root, path)).record, undefined);
  meta.delete("library-root:new");
  await assert.rejects(saveReading("new", root, path, entry()), /отключена/);
  assert.equal(meta.get(key("new")), undefined);
});

test("failed first reader write can be retried without deleting preexisting or replaced files", async (t) => {
  const { root } = setup(t);
  const dir = await (
    await root.getDirectoryHandle(".dowlit", { create: true })
  ).getDirectoryHandle("reading", { create: true });
  const get = dir.getFileHandle.bind(dir);
  let name;
  const mock = t.mock.method(dir, "getFileHandle", async (n, options) => {
    const file = await get(n, options);
    if (options?.create) {
      name = n;
      file.failClose = true;
    }
    return file;
  });
  assert.ok((await saveReading("old", root, path, entry())).warning);
  assert.deepEqual(await paths(root), []);
  mock.mock.restore();
  assert.equal(
    (await saveReading("old", root, path, entry())).warning,
    undefined,
  );
  assert.deepEqual(
    (await loadReading("new", root, path)).record.bookmarks,
    entry().bookmarks,
  );
  const preexisting = await seed(dir, name, "");
  assert.ok((await saveReading("old", root, path, entry(1200))).warning);
  assert.equal(await get(name), preexisting);
});

test("a completed in-app rename preserves reading data locally and when moving back, including portable restores", async (t) => {
  const { root, meta, enable } = setup(t);
  const to = "Романы/Книга.txt";
  enable("old", false);
  await saveReading("old", root, path, entry());
  assert.deepEqual(await moveReading("old", root, [{ from: path, to }]), []);
  assert.equal(meta.has(key("old")), false);
  assert.deepEqual(await paths(root), []);
  const moved = (await loadReading("old", root, to)).record;
  assert.deepEqual(moved.bookmarks, entry().bookmarks);
  assert.deepEqual(moved.history, entry().history);
  assert.equal(moved.index, entry().index);
  enable("old", true, false);
  await syncReading("old", root, [to]);
  assert.deepEqual(
    await moveReading("old", root, [{ from: to, to: path }]),
    [],
  );
  assert.equal((await paths(root)).length, 2);
  assert.deepEqual((await loadReading("new", root, path)).record.history, []);
  assert.deepEqual(
    (await loadReading("new", root, path)).record.bookmarks,
    entry().bookmarks,
  );
  await saveReading("old", root, path, { ...entry(1600), index: 113 });
  assert.deepEqual(await moveReading("old", root, [{ from: path, to }]), []);
  assert.equal((await loadReading("new", root, to)).record.index, 113);
});

test("reading moves leave unrelated destinations, unconfirmed moves and disabled folders alone", async (t) => {
  const { root, meta } = setup(t);
  const to = "Другой автор/Книга.txt";
  await saveReading("old", root, path, entry());
  await saveReading("new", root, to, { ...entry(600), index: 111 });
  const warnings = await moveReading("old", root, [{ from: path, to }]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /обе записи/i);
  assert.equal((await loadReading("new", root, to)).record.index, 111);
  assert.equal((await loadReading("old", root, path)).record.index, 27);
  assert.deepEqual(
    await moveReading("old", root, [{ from: path, to: "Тест.fb2" }]),
    [],
  );
  assert.equal(meta.has(key("old")), true);
  meta.delete("library-root:old");
  assert.equal(
    (await moveReading("old", root, [{ from: path, to: "Книга.txt" }])).length,
    1,
  );
  assert.equal(meta.has("reading:old:Книга.txt"), false);
});

async function reconcile(root, rootId = "old", options = {}) {
  const rows = await scanDirectory(root);
  const identity = await reconcileFiles(rootId, root, rows, options);
  const result = await syncReading(rootId, root, rows);
  return { rows, ...identity, syncWarning: result.warning };
}

test("external rename moves a legacy reading, and a late tab save follows its ID even if the original path is reused", async (t) => {
  const { root, meta, enable } = setup(t);
  enable("old", false);
  await seed(root, path, "before");
  await saveReading("old", root, path, entry());
  await reconcile(root);
  const { localId, record } = await loadReading("old", root, path);
  const to = "Новая папка/Новый город.txt";
  await seed(root, to, "before");
  await seed(root, path, "another");
  const moved = await reconcile(root);
  assert.deepEqual(moved.renames, [{ from: path, to }]);
  assert.equal(meta.has(key("old")), false);
  const reopened = await loadReading("old", root, to);
  assert.equal(reopened.record.readingId, record.readingId);
  assert.equal(reopened.localId, localId);
  assert.equal(reopened.record.progress, 0.4);
  assert.deepEqual(reopened.record.bookmarks, entry().bookmarks);
  assert.deepEqual(reopened.record.history, entry().history);
  assert.equal((await loadReading("old", root, path)).record, undefined);
  await saveReading("old", root, path, { ...entry(990), index: 2 });
  await saveReading("old", root, path, {
    ...record,
    localId,
    updatedAt: 1000,
    index: 99,
  });
  assert.equal((await loadReading("old", root, to)).record.index, 99);
  assert.equal((await loadReading("old", root, path)).record.index, 2);
});

test("temporary removal preserves a book, including its first ever save while missing", async (t) => {
  const { root, meta, enable } = setup(t);
  enable("old", false);
  await seed(root, path, "read");
  await reconcile(root);
  const { localId } = await loadReading("old", root, path);
  assert.ok(localId);
  root.children.clear();
  await reconcile(root);
  await saveReading("old", root, path, { ...entry(), localId });
  assert.equal(meta.has(key("old")), false);
  await seed(root, "После возврата.txt", "read");
  await reconcile(root);
  const returned = await loadReading("old", root, "После возврата.txt");
  assert.equal(returned.localId, localId);
  assert.equal(returned.record.index, 27);
  assert.deepEqual(returned.record.bookmarks, entry().bookmarks);
  assert.equal(meta.has("detached-reading:old:" + localId), false);
});

test("swapping names preserves two books and restored originals never inherit a replacement's history", async (t) => {
  const { root, enable } = setup(t);
  enable("old", false);
  const a = "A.txt",
    b = "B.txt";
  await seed(root, a, "alpha");
  await seed(root, b, "beta");
  await reconcile(root);
  await saveReading("old", root, a, { ...entry(), index: 1, history: [1] });
  await saveReading("old", root, b, { ...entry(), index: 2, history: [2] });
  await seed(root, a, "beta");
  await seed(root, b, "alpha");
  await reconcile(root);
  assert.equal((await loadReading("old", root, a)).record.index, 2);
  assert.equal((await loadReading("old", root, b)).record.index, 1);
  await seed(root, a, "new");
  await reconcile(root);
  assert.equal((await loadReading("old", root, a)).record, undefined);
  await saveReading("old", root, a, { ...entry(), index: 3, history: [3] });
  await seed(root, a, "beta");
  await reconcile(root);
  assert.deepEqual((await loadReading("old", root, a)).record.history, [2]);
  await seed(root, "C.txt", "new");
  await reconcile(root);
  assert.deepEqual(
    (await loadReading("old", root, "C.txt")).record.history,
    [3],
  );
});

test("portable-only reading follows a move, restores on another profile and guards a reused name", async (t) => {
  const { root, meta, enable } = setup(t);
  enable("old", true, true);
  enable("new", true, true);
  const to = "Романы/Переезд.txt";
  await seed(root, path, "book");
  await reconcile(root);
  await saveReading("old", root, path, entry());
  meta.delete(key("old"));
  root.children.delete("Автор");
  await seed(root, to, "book");
  const moved = await reconcile(root);
  assert.equal(moved.warning, undefined);
  assert.equal(moved.syncWarning, undefined);
  const result = await reconcile(root, "new");
  assert.equal(result.syncWarning, undefined);
  const restored = await loadReading("new", root, to);
  assert.equal(restored.record.index, 27);
  assert.deepEqual(restored.record.history, entry().history);
  assert.deepEqual(restored.record.bookmarks, entry().bookmarks);
  await seed(root, path, "new bytes");
  await reconcile(root);
  assert.equal((await loadReading("old", root, path)).record, undefined);
  const save = await saveReading("old", root, path, {
    ...entry(1100),
    index: 55,
  });
  assert.equal(save.warning, undefined);
  assert.equal((await loadReading("old", root, to)).record.index, 27);
  assert.equal((await loadReading("old", root, path)).record.index, 55);
  const another = await reconcile(root, "new");
  assert.equal(another.syncWarning, undefined);
  assert.equal((await loadReading("new", root, to)).record.index, 27);
  assert.equal((await loadReading("new", root, path)).record.index, 55);
  assert.equal(
    (await paths(root)).filter((p) => p.startsWith(".dowlit/reading/")).length,
    3,
  );
});

test("ambiguous copies keep their separate positions and recover them when original names return", async (t) => {
  const { root, enable } = setup(t);
  enable("old", false);
  for (const name of ["A.txt", "B.txt"]) await seed(root, name, "identical");
  await reconcile(root);
  await saveReading("old", root, "A.txt", { ...entry(), index: 1 });
  await saveReading("old", root, "B.txt", { ...entry(), index: 2 });
  root.children.clear();
  await seed(root, "C.txt", "identical");
  await reconcile(root);
  assert.equal((await loadReading("old", root, "C.txt")).record, undefined);
  await seed(root, "A.txt", "identical");
  await seed(root, "B.txt", "identical");
  await reconcile(root);
  assert.equal((await loadReading("old", root, "A.txt")).record.index, 1);
  assert.equal((await loadReading("old", root, "B.txt")).record.index, 2);
});

test("portable same-path tag edits keep the original reading while an unconfirmed content change does not", async (t) => {
  const { root } = setup(t);
  await seed(root, path, "old");
  await reconcile(root);
  await saveReading("old", root, path, entry());
  await seed(root, path, "new metadata");
  const result = await reconcile(root, "old", {
    renames: [{ from: path, to: path }],
  });
  assert.equal(result.warning, undefined);
  assert.equal(result.syncWarning, undefined);
  await reconcile(root, "new");
  assert.equal((await loadReading("new", root, path)).record.index, 27);
  await seed(root, path, "unrelated");
  await reconcile(root);
  assert.equal((await loadReading("old", root, path)).record, undefined);
});

test("a reader opened between a path replacement and rescan cannot save over the former owner", async (t) => {
  const { root, enable, meta } = setup(t);
  enable("old", false);
  await seed(root, path, "first");
  await reconcile(root);
  await saveReading("old", root, path, entry());
  const snapshot = await (await seed(root, path, "other")).getFile();
  await assert.rejects(
    loadReading("old", root, path, { snapshot }),
    /Файл изменился/,
  );
  assert.equal(meta.get(key("old")).index, 27);
  await reconcile(root);
  assert.equal(
    (await loadReading("old", root, path, { snapshot })).record,
    undefined,
  );
});

test("a copy dropped at an earlier name does not silently import the original's backup", async (t) => {
  const { root } = setup(t);
  const to = "Current.txt";
  await seed(root, path, "same bytes");
  await reconcile(root);
  await saveReading("old", root, path, entry());
  root.children.delete("Автор");
  await seed(root, to, "same bytes");
  await reconcile(root);
  await seed(root, path, "same bytes");
  await reconcile(root);
  const copy = await loadReading("old", root, path);
  assert.equal(copy.record, undefined);
  assert.ok(copy.warning);
  assert.equal((await loadReading("old", root, to)).record.index, 27);
});

test("an editor can confirm a same-path change after another scan detached an open reader", async (t) => {
  const { root, enable } = setup(t);
  enable("old", false);
  await seed(root, path, "content");
  await reconcile(root);
  const { localId } = await loadReading("old", root, path);
  await saveReading("old", root, path, { ...entry(), localId });
  await seed(root, path, "content with edited tags");
  await reconcile(root);
  assert.equal((await loadReading("old", root, path)).record, undefined);
  await saveReading("old", root, path, { ...entry(1210), localId, index: 44 });
  const result = await reconcile(root, "old", {
    renames: [{ from: path, to: path, localId }],
  });
  const confirmed = await loadReading("old", root, path);
  assert.equal(confirmed.localId, localId);
  assert.equal(confirmed.record.index, 44);
  assert.deepEqual(confirmed.record.bookmarks, entry().bookmarks);
  assert.deepEqual(result.missing, []);
});
