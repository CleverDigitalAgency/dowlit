import test from "node:test";
import assert from "node:assert/strict";
import { memoryDatabase } from "../src/db.js";
import { scanDirectory, resolveFile } from "../src/local-files.js";
import { readMetadata } from "../src/metadata.js";
import {
  groupLibrary,
  openGroup,
  reviewBook,
  actionsFor,
  fitBooks,
  summarize,
} from "../src/optimizer.js";
import {
  applyOptimization,
  lastBatch,
  undoOptimization,
} from "../src/optimizer-write.js";
import { zipSync } from "../src/vendor/fflate.js";
import {
  MemoryDirectoryHandle,
  paths,
  read,
  seed,
} from "./helpers/memory-fs.mjs";

const base = "Издания/Старое название";
const first = base + "/mp3-128/01.mp3";
const second = base + "/mp3-128/02.mp3";
const archive = base + "/mp3-zip/История.mp3.zip";
const side = base + "/book.json";
const rootId = "library";
const all = {
  names: true,
  folders: true,
  tags: true,
  numbers: true,
  credits: true,
  zip: true,
};
const activePaths = async (root) =>
  (await paths(root)).filter((p) => !p.startsWith(".dowlit-"));
const fileAt = async (root, path) => (await resolveFile(root, path)).getFile();
const bytesAt = async (root, path) =>
  new Uint8Array(await (await fileAt(root, path)).arrayBuffer());
const archivedKey = "download:zip";

function mp3(fill, rate = 128) {
  const bytes = new Uint8Array(3 * rate * 16).fill(fill);
  for (let i = 0; i < bytes.length; i += rate * 3)
    bytes.set([255, 251, rate === 128 ? 0x94 : 0x54, 0], i);
  return bytes;
}
function database() {
  const store = memoryDatabase();
  store.prefix = async (name, key) =>
    (await store.all(name)).filter((row) => row.key.startsWith(key));
  return store;
}
async function fixture({ different = false, lower = false } = {}) {
  const root = new MemoryDirectoryHandle();
  const store = database();
  const zip = zipSync({
    "Книга/b.mp3": mp3(different ? 3 : 2),
    "Книга/a.mp3": mp3(1),
  });
  const content = new Map([
    [first, mp3(1)],
    [second, mp3(2)],
    [archive, zip],
  ]);
  const files = [
    { key: "first", path: first, format: "mp3-128", chapter: "Начало" },
    { key: "second", path: second, format: "mp3-128", chapter: "Финал" },
    { key: "zip", path: archive, format: "mp3-zip" },
  ];
  if (lower) {
    for (const [i, high] of [first, second].entries()) {
      const path = high.replace("mp3-128", "mp3-64");
      content.set(path, mp3(i + 1, 64));
      files.push({ key: "lower" + i, path, format: "mp3-64" });
    }
  }
  const book = {
    schemaVersion: 1,
    id: "15",
    title: "История",
    authors: ["Автор"],
    narrators: ["Чтец"],
    year: 2020,
    files: files.map((f) => ({
      ...f,
      filename: f.path.split("/").at(-1),
      size: content.get(f.path).length,
    })),
  };
  const json = JSON.stringify(book);
  content.set(side, new TextEncoder().encode(json));
  for (const [path, bytes] of content) await seed(root, path, bytes);
  const meta = { key: "metadata", path: side, format: "metadata" };
  for (const { key, path, format } of [...files, meta]) {
    await store.put("files", {
      key: "download:" + key,
      fileKey: key,
      localPath: path,
      format,
      accountId: "1",
      bookId: book.id,
      localRootId: rootId,
      state: "completed",
      presence: "present",
      downloadId: "folder:" + key,
    });
  }
  await store.put("jobs", {
    id: "download:metadata",
    folderRootId: rootId,
    accountId: "1",
    bookId: book.id,
    status: "completed",
    path: side,
    downloadId: "folder:metadata",
    fileKey: "metadata",
    format: "metadata",
    url: "data:application/json;base64," + Buffer.from(json).toString("base64"),
  });
  const rows = await scanDirectory(root);
  for (const row of rows) row.localId = "local:" + row.path;
  const groups = groupLibrary(rows, [], new Set([first]));
  assert.equal(groups.length, 1);
  const review = await reviewBook(groups[0], await openGroup(root, groups[0]), {
    links: await store.all("files"),
  });
  const updates = [];
  const refresh = async (folder, id, moves, manifests) => {
    assert.equal(folder, root);
    assert.equal(id, rootId);
    updates.push({ moves, manifests });
  };
  const last = () => lastBatch(rootId, store);
  return {
    root,
    store,
    review,
    updates,
    last,
    content,
    apply: (options, opts = {}) =>
      applyOptimization(root, rootId, [review], groups, options, {
        store,
        refresh,
        ...opts,
      }),
    undo: (batch, opts = {}) =>
      undoOptimization(root, rootId, batch, { store, refresh, ...opts }),
  };
}

async function assertRestored({ root, content, last, store }) {
  assert.deepEqual(await activePaths(root), [...content.keys()].sort());
  for (const [path, original] of content)
    assert.deepEqual(await bytesAt(root, path), original, path);
  assert.equal(await last(), undefined);
  const record = await store.get("files", archivedKey);
  assert.equal(record.presence, "present");
  assert.equal(record.optimizedTo, undefined);
}
function success(result) {
  assert.deepEqual(result.errors, []);
  assert.equal(result.completed, 1);
}

test("unlisted personal files in a managed folder block moving or cleaning that edition", async () => {
  const f = await fixture();
  const path = base + "/Мои заметки.txt";
  await seed(f.root, path, new TextEncoder().encode("note"));
  const [group] = groupLibrary(
    await scanDirectory(f.root),
    [],
    new Set([first]),
  );
  const report = await reviewBook(group, await openGroup(f.root, group));
  assert.equal(report.blocked, true);
  assert.match(report.warnings[0], /book\.json/);
  assert.deepEqual(actionsFor(report, { ...all, permanent: true }), {
    edits: [],
    remove: [],
  });
});
test("a disk budget selects whole books, includes the largest intermediate file and skips warnings", async () => {
  const f = await fixture();
  const a = f.review,
    b = { ...a, key: "b" },
    flagged = { ...a, key: "x", warnings: ["check"] };
  const s = summarize([actionsFor(a, all)]);
  assert.deepEqual(fitBooks([a], all, s.required - 1), []);
  assert.deepEqual(fitBooks([flagged, b, a], all, s.required), ["b"]);
  assert.deepEqual(
    fitBooks([a, flagged, b], all, 2 * (s.backup + s.growth) + s.max),
    [a.key, "b"],
  );
});

test("a track selection checks its complete book, retains a verified ZIP backup and restores the download link", async () => {
  const f = await fixture();
  assert.equal(f.review.archives[0].exact, true);
  assert.equal(f.review.archives[0].matched, 2);
  success(await f.apply({ zip: true }));
  const journal = await f.last();
  assert.equal(journal.restorable, 1);
  assert.equal(journal.permanent, 0);
  const backups = await f.root.getDirectoryHandle(".dowlit-backups");
  const operation = await backups.getDirectoryHandle(
    journal.books[0].operation,
  );
  const originals = await operation.getDirectoryHandle("originals");
  assert.deepEqual(await bytesAt(originals, archive), f.content.get(archive));
  assert.deepEqual(await activePaths(f.root), [first, second, side].sort());
  const record = await f.store.get("files", archivedKey);
  assert.equal(record.presence, "missing");
  assert.deepEqual(record.optimizedTo.sort(), ["first", "second"]);
  success(await f.undo(journal.batch));
  await assertRestored(f);
});

test("one, selected and all local books stay distinct even when the titles match", async () => {
  const root = new MemoryDirectoryHandle();
  const store = database();
  const books = [];
  for (const dir of ["A", "B", "C"]) {
    const track = dir + "/1.mp3";
    const bytes = mp3(dir.charCodeAt(0));
    await seed(root, track, bytes);
    await seed(root, dir + "/Книга.zip", zipSync({ "01.mp3": bytes }));
    books.push({ key: dir, paths: [track], title: "Книга", kind: "audio" });
  }
  const before = await activePaths(root);
  const rows = await scanDirectory(root);
  assert.equal(groupLibrary(rows, books).length, 3);
  assert.equal(groupLibrary(rows, books, new Set(["C/1.mp3"])).length, 1);
  const groups = groupLibrary(rows, books, new Set(["A/1.mp3", "B/Книга.zip"]));
  assert.equal(groups.length, 2);
  const reviews = [];
  for (const g of groups)
    reviews.push(await reviewBook(g, await openGroup(root, g)));
  const opts = { store, refresh: async () => {} };
  const result = await applyOptimization(
    root,
    rootId,
    reviews,
    groups,
    { zip: true },
    opts,
  );
  assert.deepEqual(result.errors, []);
  assert.equal(result.completed, 2);
  assert.deepEqual(await activePaths(root), [
    "A/1.mp3",
    "B/1.mp3",
    "C/1.mp3",
    "C/Книга.zip",
  ]);
  const journal = await lastBatch(rootId, store);
  assert.equal(journal.books.length, 2);
  const undo = await undoOptimization(root, rootId, journal.batch, opts);
  assert.deepEqual(undo.errors, []);
  assert.equal(undo.completed, 2);
  assert.deepEqual(await activePaths(root), before);
});

test("permanent removal requires explicit confirmation and only removes the duplicate ZIP", async () => {
  const f = await fixture();
  const options = { zip: true, permanent: true };
  await assert.rejects(async () => f.apply(options), /Подтвердите/);
  await assertRestored(f);
  success(await f.apply(options, { confirmPermanent: true }));
  assert.deepEqual(await paths(f.root), [first, second, side].sort());
  const journal = await f.last();
  assert.equal(journal.permanent, 1);
  assert.equal(journal.restorable, 0);
  const record = await f.store.get("files", archivedKey);
  assert.deepEqual(record.optimizedTo.sort(), ["first", "second"]);
  assert.deepEqual(await bytesAt(f.root, first), f.content.get(first));
  assert.deepEqual(await bytesAt(f.root, second), f.content.get(second));
});

test("lower bitrate files always have restorable copies even with permanent ZIP cleanup", async () => {
  const f = await fixture({ lower: true });
  assert.equal(f.review.lower.length, 2);
  const options = { zip: true, lower: true, permanent: true };
  const { remove } = actionsFor(f.review, options);
  assert.deepEqual(
    remove.filter((r) => r.permanent).map((r) => r.from),
    [archive],
  );
  success(await f.apply(options, { confirmPermanent: true }));
  const journal = await f.last();
  assert.equal(journal.permanent, 1);
  assert.equal(journal.restorable, 2);
  assert.deepEqual(await activePaths(f.root), [first, second, side].sort());
  success(await f.undo(journal.batch));
  assert.deepEqual(
    await activePaths(f.root),
    [...f.content.keys()].filter((p) => p !== archive).sort(),
  );
  for (const path of f.review.lower)
    assert.deepEqual(await bytesAt(f.root, path), f.content.get(path));
  assert.equal((await f.store.get("files", archivedKey)).presence, "missing");
});

test("different MP3 content blocks cleanup in review and after a same-size replacement with preserved mtime", async () => {
  const mismatch = await fixture({ different: true });
  assert.equal(mismatch.review.archives[0].exact, false);
  assert.equal(mismatch.review.archives[0].matched, 1);
  assert.equal(actionsFor(mismatch.review, { zip: true }).remove.length, 0);
  assert.equal((await mismatch.apply({ zip: true })).completed, 0);
  await assertRestored(mismatch);
  const f = await fixture();
  const track = await resolveFile(f.root, first);
  track.data = new Blob([mp3(4)]);
  const result = await f.apply(
    { zip: true, permanent: true },
    { confirmPermanent: true },
  );
  assert.equal(result.completed, 0);
  assert.ok(result.errors.length);
  assert.deepEqual(await bytesAt(f.root, archive), f.content.get(archive));
  assert.deepEqual(await bytesAt(f.root, first), mp3(4));
  assert.equal(await f.last(), undefined);
  assert.equal((await f.store.get("files", archivedKey)).presence, "present");
});

test("changed files, occupied targets and active jobs stop before the first change", async () => {
  for (const situation of ["changed", "occupied", "busy"]) {
    const f = await fixture();
    if (situation === "changed") await seed(f.root, first, "edited");
    if (situation === "occupied")
      await seed(
        f.root,
        f.review.items.find((i) => i.from === first).to,
        "other",
      );
    if (situation === "busy")
      await f.store.put("jobs", {
        id: "busy",
        folderRootId: rootId,
        bookId: "15",
        status: "paused",
      });
    const before = await paths(f.root);
    const result = await f.apply(all);
    assert.equal(result.completed, 0);
    assert.ok(result.errors.length, situation);
    assert.deepEqual(await paths(f.root), before);
    assert.deepEqual(await bytesAt(f.root, archive), f.content.get(archive));
    assert.equal(await f.last(), undefined);
  }
});

test("rename and tag updates retain MPEG data, relink stable IDs and book.json, and roll back to exact originals", async () => {
  const f = await fixture();
  const applied = await f.apply(all);
  success(applied);
  assert.deepEqual(applied.cleanup, { removed: 4, skipped: 0 });
  await assert.rejects(f.root.getDirectoryHandle("Издания"), {
    name: "NotFoundError",
  });
  const target = "Автор/История";
  const a = target + "/mp3-128/001 — Начало.mp3";
  const b = target + "/mp3-128/002 — Финал.mp3";
  const meta = target + "/book.json";
  assert.deepEqual(await activePaths(f.root), [a, b, meta].sort());
  const manifest = JSON.parse(await read(f.root, meta));
  for (const [i, path] of [a, b].entries()) {
    const file = await fileAt(f.root, path);
    const { fields } = await readMetadata(file, { filename: path });
    assert.equal(fields.album, "История");
    assert.equal(fields.artist, "Автор");
    assert.equal(fields.narrator, "Чтец");
    assert.equal(fields.track, "00" + (i + 1) + "/2");
    assert.equal(manifest.files[i].path, path);
    assert.equal(manifest.files[i].localSize, file.size);
    const from = [first, second][i];
    const body = f.content.get(from);
    assert.deepEqual(
      new Uint8Array(await file.slice(-body.length).arrayBuffer()),
      body,
    );
    assert.ok(
      f.updates[0].moves.some(
        (m) =>
          m.from === from && m.to === path && m.localId === "local:" + from,
      ),
    );
  }
  assert.equal(f.updates[0].manifests[0].path, meta);
  const journal = await f.last();
  assert.equal(journal.restorable, 4);
  success(await f.undo(journal.batch));
  await assertRestored(f);
  await assert.rejects(f.root.getDirectoryHandle("Автор"), {
    name: "NotFoundError",
  });
  assert.ok(f.updates[1].moves.some((m) => m.from === a && m.to === first));
});

test("undo preflight preserves the whole moved book on manual edits or a replaced backup", async () => {
  for (const situation of ["current", "source", "backup", "manifest"]) {
    const f = await fixture();
    success(await f.apply(all));
    const journal = await f.last();
    const path = {
      current: f.review.items.find((i) => i.from === first).to,
      source: first,
      backup:
        ".dowlit-backups/" + journal.books[0].operation + "/originals/" + first,
      manifest: f.review.items.find((i) => i.from === side).to,
    }[situation];
    await seed(f.root, path, "external edit");
    const before = await paths(f.root);
    const snapshots = new Map();
    for (const active of await activePaths(f.root))
      snapshots.set(active, await bytesAt(f.root, active));
    const result = await f.undo(journal.batch);
    assert.equal(result.completed, 0);
    assert.ok(result.errors.length, situation);
    assert.equal(await read(f.root, path), "external edit");
    // A conflict in an earlier track must not move the manifest or any
    // later track back to the previous folder before reporting the conflict.
    assert.deepEqual(await paths(f.root), before, situation);
    for (const [active, bytes] of snapshots)
      assert.deepEqual(await bytesAt(f.root, active), bytes, active);
    assert.deepEqual(await f.last(), journal);
  }
});

test("a failed second write leaves a recoverable journal including the removed ZIP", async () => {
  const f = await fixture();
  const failing = await resolveFile(f.root, second);
  failing.failWrite = true;
  const result = await f.apply({ zip: true, tags: true });
  assert.equal(result.completed, 0);
  assert.ok(result.errors.length);
  assert.deepEqual(await bytesAt(f.root, second), f.content.get(second));
  const journal = await f.last();
  assert.ok(journal.restorable >= 2);
  assert.equal((await activePaths(f.root)).includes(archive), false);
  failing.failWrite = false;
  success(await f.undo(journal.batch));
  await assertRestored(f);
});

test("cancellation before any work leaves the library and journal untouched", async () => {
  const f = await fixture();
  const controller = new AbortController();
  controller.abort();
  const result = await f.apply(all, { signal: controller.signal });
  assert.equal(result.completed, 0);
  assert.ok(result.errors.length);
  await assertRestored(f);
});

test("cancellation immediately after the ZIP removal is recoverable across separate calls", async () => {
  const f = await fixture();
  const controller = new AbortController();
  const put = f.store.put.bind(f.store);
  f.store.put = async (name, row) => {
    const result = await put(name, row);
    if (
      name === "files" &&
      row.key === archivedKey &&
      row.presence === "missing"
    )
      controller.abort();
    return result;
  };
  const result = await f.apply(all, { signal: controller.signal });
  assert.equal(result.completed, 0);
  assert.ok(result.errors.length);
  assert.equal((await activePaths(f.root)).includes(archive), false);
  const journal = await f.last();
  assert.ok(journal.restorable);
  const wrongBatch = await f.undo("earlier-batch");
  assert.equal(wrongBatch.completed, 0);
  assert.equal((await f.last()).batch, journal.batch);
  success(await f.undo(journal.batch));
  await assertRestored(f);
});
