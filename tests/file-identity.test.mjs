import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.js";
import { scanDirectory } from "../src/local-files.js";
import {
  cachedInventory,
  fingerprintFile,
  reconcileFiles,
} from "../src/file-identity.js";
import { MemoryDirectoryHandle, seed } from "./helpers/memory-fs.mjs";

function fixture(t) {
  const root = new MemoryDirectoryHandle();
  const meta = new Map([["library-root:one", { rootId: "one", handle: root }]]);
  t.mock.method(db, "get", async (_, key) => meta.get(key));
  t.mock.method(db, "putMany", async (_, rows, remove = []) => {
    for (const key of remove) meta.delete(key);
    for (const row of rows) meta.set(row.key, structuredClone(row));
  });
  async function scan(options = {}) {
    const rows = await scanDirectory(root);
    const result = await reconcileFiles("one", root, rows, options);
    return {
      ...result,
      rows,
      file: (path) => rows.find((row) => row.path === path),
    };
  }
  return { root, meta, scan };
}

test("fingerprints cover every byte with bounded reads, ignoring filename and timestamp", async () => {
  const size = 13 * 1024 * 1024 + 7;
  const data = new Uint8Array(size);
  const mock = {
    size,
    slice(from, to) {
      assert.ok(to - from <= 4 * 1024 * 1024);
      return new Blob([data.subarray(from, to)]);
    },
  };
  const first = await fingerprintFile(mock);
  assert.equal(await fingerprintFile(new File([data], "other.m4b")), first);
  data[5 * 1024 * 1024 + 11] = 1;
  assert.notEqual(await fingerprintFile(mock), first);
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    fingerprintFile(
      {
        size,
        slice(from, to) {
          calls++;
          controller.abort();
          return mock.slice(from, to);
        },
      },
      { signal: controller.signal },
    ),
    { name: "AbortError" },
  );
  assert.equal(calls, 1);
  await assert.rejects(
    fingerprintFile({ size: 2, slice: () => new Blob(["x"]) }),
    /изменился/,
  );
});

test("a root has stable device-local IDs, cached fingerprints, additions and no persisted handles", async (t) => {
  const { root, scan, meta } = fixture(t);
  const file = await seed(root, "Story/Book.epub", "once");
  await seed(root, "Story/12.mp3", "twice");
  await seed(root, "Other.zip", "archive");
  await seed(root, "Art.jpg", "once");
  const first = await scan();
  assert.deepEqual(first.added, []);
  assert.equal(first.file("Art.jpg").localId, undefined);
  assert.equal((await cachedInventory("one")).files.length, 3);
  assert.equal((await cachedInventory("one")).files[0].handle, undefined);
  assert.ok(first.file("Story/Book.epub").addedAt > 0);
  const get = t.mock.method(file, "getFile");
  await seed(root, "New.txt", "new");
  const next = await scan();
  assert.equal(get.mock.callCount(), 1); // scanDirectory alone reads the unchanged file.
  assert.equal(
    first.file("Story/Book.epub").localId,
    next.file("Story/Book.epub").localId,
  );
  assert.deepEqual(
    next.added.map((row) => row.path),
    ["New.txt"],
  );
  meta.set("library-root:two", { handle: root, rootId: "two" });
  const rows = await scanDirectory(root);
  await reconcileFiles("two", root, rows);
  assert.notEqual(
    rows.find((row) => row.path === "New.txt").localId,
    next.file("New.txt").localId,
  );
  assert.deepEqual((await cachedInventory("unknown")).missing, []);
});

test("external folder moves, disappearance, reappearance, and replacement at the same name", async (t) => {
  const { root, scan } = fixture(t);
  await seed(root, "Old/1.mp3", "1");
  await seed(root, "Old/2.mp3", "2");
  await seed(root, "Old/Book.fb2.zip", "book");
  const start = await scan();
  const original = root.children.get("Old");
  root.children.delete("Old");
  root.children.set("New", original);
  const moved = await scan();
  assert.equal(moved.renames.length, 3);
  assert.deepEqual(moved.added, []);
  for (const row of start.rows) {
    const after = moved.file(row.path.replace("Old/", "New/"));
    assert.equal(after.localId, row.localId);
    assert.equal(after.addedAt, row.addedAt);
  }
  root.children.delete("New");
  const empty = await scan();
  assert.equal(empty.missing.length, 3);
  assert.equal(
    (await scan()).missing[0].missingSince,
    empty.missing[0].missingSince,
  );
  await seed(root, "Returned/3.mp3", "2");
  const back = await scan();
  assert.equal(
    back.file("Returned/3.mp3").localId,
    start.file("Old/2.mp3").localId,
  );
  assert.equal(back.missing.length, 2);
  assert.deepEqual(back.added, []);
  await seed(root, "Returned/3.mp3", "9");
  const changed = await scan();
  assert.notEqual(
    changed.file("Returned/3.mp3").localId,
    back.file("Returned/3.mp3").localId,
  );
  assert.equal(changed.missing.length, 3);
  assert.deepEqual(changed.added, []);
  await seed(root, "Returned/3.mp3", "2");
  assert.equal(
    (await scan()).file("Returned/3.mp3").localId,
    start.file("Old/2.mp3").localId,
  );
});

test("copies remain distinct; ambiguous moves never guess which copy was renamed", async (t) => {
  const { root, scan } = fixture(t);
  await seed(root, "B.txt", "same");
  const previous = await scan();
  await seed(root, "A.txt", "same");
  const pair = await scan();
  assert.equal(pair.file("A.txt").duplicateOf, "B.txt");
  assert.equal(pair.file("B.txt").localId, previous.file("B.txt").localId);
  assert.notEqual(pair.file("A.txt").localId, pair.file("B.txt").localId);
  root.children.clear();
  await seed(root, "X.txt", "same");
  await seed(root, "Y.txt", "same");
  const ambiguous = await scan();
  assert.match(ambiguous.warning, /однозначно/);
  assert.deepEqual(ambiguous.added, []);
  assert.equal(ambiguous.missing.length, 2);
  assert.deepEqual(ambiguous.renames, []);
  assert.ok(
    ambiguous.rows.every(
      (row) => !pair.rows.some((x) => x.localId === row.localId),
    ),
  );
  root.children.clear();
  await seed(root, "A.txt", "same");
  await seed(root, "B.txt", "same");
  const restored = await scan();
  assert.equal(restored.file("A.txt").localId, pair.file("A.txt").localId);
  assert.equal(restored.file("B.txt").localId, pair.file("B.txt").localId);
});

test("confirmed tag changes and batch renames retain identity even with changed bytes", async (t) => {
  const { root, scan } = fixture(t);
  await seed(root, "Old.mp3", "mp3");
  const original = await scan();
  await seed(root, "Old.mp3", "new tags");
  const edit = [{ from: "Old.mp3", to: "Old.mp3" }];
  const updated = await scan({ renames: edit });
  assert.deepEqual(updated.renames, edit);
  assert.equal(updated.rows[0].localId, original.rows[0].localId);
  assert.notEqual(updated.rows[0].fingerprint, original.rows[0].fingerprint);
  root.children.clear();
  await seed(root, "New.mp3", "more tags");
  const renames = [{ from: "Old.mp3", to: "New.mp3" }];
  const result = await scan({ renames });
  assert.deepEqual(result.renames, renames);
  assert.equal(result.rows[0].localId, original.rows[0].localId);
  assert.deepEqual(result.added, []);
});

test("tag edits follow the exact paths returned by the disk on a move and undo", async (t) => {
  const { root, scan } = fixture(t);
  const from = "Сергей/Шестой.mp3";
  const to = "Сергей/Дозоры/001 — Шестой.mp3";
  const original = from.normalize("NFD");
  const written = to.normalize("NFD");
  await seed(root, original, "old tags");
  const before = (await scan()).file(original);
  root.children.clear();
  await seed(root, written, "new tags");
  const moved = await scan({ renames: [{ from: original, to }] });
  assert.equal(moved.file(written).localId, before.localId);
  assert.notEqual(moved.file(written).fingerprint, before.fingerprint);
  assert.deepEqual(moved.renames, [{ from: original, to: written }]);
  assert.deepEqual(moved.missing, []);
  assert.deepEqual(moved.added, []);

  // The journal records NFC even when the previous scan observed NFD.
  root.children.clear();
  await seed(root, original, "old tags");
  const restored = await scan({ renames: [{ from: to, to: from }] });
  assert.equal(restored.file(original).localId, before.localId);
  assert.deepEqual(restored.renames, [{ from: written, to: original }]);
  assert.deepEqual(restored.missing, []);
  assert.deepEqual(restored.added, []);
});

test("a confirmed edit through a Unicode alias bypasses a stale same-size cache", async (t) => {
  const { root, scan } = fixture(t);
  const path = "Йога.mp3";
  const alias = path.normalize("NFD");
  const handle = await seed(root, path, "abc");
  const before = (await scan()).file(path);
  handle.data = new Blob(["def"]);
  const result = await scan({ renames: [{ from: alias, to: alias }] });
  assert.equal(result.file(path).localId, before.localId);
  assert.notEqual(result.file(path).fingerprint, before.fingerprint);
  assert.deepEqual(result.renames, [{ from: path, to: path }]);
});

test("an ambiguous Unicode target never claims a confirmed edit without an exact match", async (t) => {
  const { root, scan } = fixture(t);
  const from = "old.mp3";
  const to = "Йога/Май.mp3";
  const a = "Йога".normalize("NFD") + "/Май.mp3";
  const b = "Йога/" + "Май.mp3".normalize("NFD");
  await seed(root, from, "original");
  const before = (await scan()).file(from);
  root.children.clear();
  await seed(root, a, "first");
  await seed(root, b, "second");
  const ambiguous = await scan({ renames: [{ from, to }] });
  assert.deepEqual(ambiguous.renames, []);
  assert.equal(ambiguous.missing[0].localId, before.localId);
  const exact = await scan({
    renames: [{ from, to: a, localId: before.localId }],
  });
  assert.equal(exact.file(a).localId, before.localId);
  assert.equal(exact.file(b).localId, ambiguous.file(b).localId);
  assert.deepEqual(exact.missing, []);
});

test("conflicting Unicode aliases in a batch cannot displace exact edits", async (t) => {
  const { root, scan } = fixture(t);
  const from = "Май.mp3";
  const to = "Чай.mp3";
  await seed(root, from, "old");
  await seed(root, "A.mp3", "first");
  await seed(root, "B.mp3", "second");
  const before = await scan();
  root.children.clear();
  await seed(root, "001.mp3", "unrelated");
  await seed(root, "002.mp3", "retagged");
  await seed(root, to, "new");
  const moved = await scan({
    renames: [
      { from: from.normalize("NFD"), to: "001.mp3" },
      { from, to: "002.mp3" },
      { from: "A.mp3", to },
      { from: "B.mp3", to: to.normalize("NFD") },
    ],
  });
  assert.notEqual(moved.file("001.mp3").localId, before.file(from).localId);
  assert.equal(moved.file("002.mp3").localId, before.file(from).localId);
  assert.equal(moved.file(to).localId, before.file("A.mp3").localId);
  assert.equal(moved.missing.length, 1);
  assert.equal(moved.missing[0].localId, before.file("B.mp3").localId);
});

test("external moves between Unicode spellings still require matching contents", async (t) => {
  const { root, scan } = fixture(t);
  const path = "Чай.txt";
  const alias = path.normalize("NFD");
  await seed(root, path, "story");
  const before = (await scan()).file(path);
  root.children.clear();
  await seed(root, alias, "story");
  const moved = await scan();
  assert.equal(moved.file(alias).localId, before.localId);
  assert.deepEqual(moved.renames, [{ from: path, to: alias }]);
  root.children.clear();
  await seed(root, path, "replacement");
  const changed = await scan();
  assert.notEqual(changed.file(path).localId, before.localId);
  assert.equal(changed.missing[0].localId, before.localId);
});

test("cancellation, read errors and unlinking do not publish incomplete inventories", async (t) => {
  const { root, scan, meta } = fixture(t);
  await seed(root, "a.txt", "a");
  await scan();
  const before = await cachedInventory("one");
  await seed(root, "b.txt", "b");
  const controller = new AbortController();
  await assert.rejects(
    scan({ signal: controller.signal, onProgress: () => controller.abort() }),
    { name: "AbortError" },
  );
  const stale = await scanDirectory(root);
  root.children.get("b.txt").modified++;
  await assert.rejects(reconcileFiles("one", root, stale), /изменился/);
  meta.delete("library-root:one");
  await assert.rejects(scan(), /отключена/);
  assert.deepEqual(await cachedInventory("one"), before);
});

test("a watcher racing a confirmed tag edit cannot take the original ID or create a phantom duplicate", async (t) => {
  const { root, scan } = fixture(t);
  await seed(root, "Audio.mp3", "old");
  const start = await scan();
  const localId = start.rows[0].localId;
  await seed(root, "Audio.mp3", "new");
  const watcher = await scan();
  assert.notEqual(watcher.rows[0].localId, localId);
  const confirmed = await scan({
    renames: [{ from: "Audio.mp3", to: "Audio.mp3", localId }],
  });
  assert.equal(confirmed.rows[0].localId, localId);
  assert.deepEqual(confirmed.missing, []);
  root.children.clear();
  await seed(root, "Moved.mp3", "new");
  const after = await scan();
  assert.equal(after.rows[0].localId, localId);
  const again = await scan({
    renames: [{ from: "Audio.mp3", to: "Moved.mp3", localId }],
  });
  assert.deepEqual(again.renames, [{ from: "Audio.mp3", to: "Moved.mp3" }]);
});
