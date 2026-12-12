import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.js";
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
