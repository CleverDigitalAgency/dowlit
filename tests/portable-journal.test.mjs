import test from "node:test";
import assert from "node:assert/strict";
import {
  MemoryDirectoryHandle,
  seed,
  read,
  paths,
} from "./helpers/memory-fs.mjs";
import { db } from "../src/db.js";
import {
  assertPortableUndo,
  encodeJournals,
  decodeJournals,
} from "../src/portable-journal.js";
import { prepareProfile, saveProfile } from "../src/portable-profile.js";
import { readSnapshot, storeSnapshot } from "../src/portable-snapshot.js";
import { persistCatalog } from "../src/portable-store.js";
import { fingerprintFile } from "../src/file-identity.js";

const hash = "d1:4:" + "a".repeat(64);
const step = {
  from: "Old/001.mp3",
  to: "New/001.mp3",
  original: hash,
  after: hash,
  reference: true,
  bookId: "42",
  done: true,
};
function journal(...steps) {
  return {
    batch: crypto.randomUUID(),
    index: 0,
    operation: crypto.randomUUID(),
    started: Date.now(),
    complete: true,
    steps,
  };
}

test("completed optimizer receipts survive a new browser profile without device keys, secrets or runnable plans", async (t) => {
  const root = new MemoryDirectoryHandle();
  const source = journal(
    {
      ...step,
      localId: "private-device",
      downloads: [{ url: "https://example.test/private" }],
    },
    {
      from: "Old/raw.zip",
      to: null,
      permanent: true,
      bookId: "42",
      done: true,
    },
  );
  source.title = "private";
  source.key = "optimizer:private:journal:" + source.batch + ":0";
  const meta = new Map([
    ["library-root:private", { handle: root }],
    ["local-library-root", { rootId: "private" }],
  ]);
  const methods = {
    get: async (_, key) => meta.get(key),
    put: async (_, item) => meta.set(item.key, structuredClone(item)),
    downloadSnapshot: async (rootId) => {
      assert.equal(rootId, "private");
      return { jobs: [], files: [], books: [], checks: [], journals: [source] };
    },
    importProfile: async (profile, downloads, journals) => {
      for (const item of [profile, ...journals])
        meta.set(item.key, structuredClone(item));
    },
  };
  for (const [key, fn] of Object.entries(methods)) t.mock.method(db, key, fn);
  const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { locks: { request: (...args) => args.at(-1)() } },
  });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, "navigator", old);
    else delete globalThis.navigator;
  });
  await prepareProfile("private", {});
  await saveProfile("private", {}, null);
  const profile = await readSnapshot(root, "profile.json");
  assert.doesNotMatch(JSON.stringify(profile.value), /private|https:|localId/);
  assert.deepEqual(profile.value.optimizer.journals[0].steps[0], step);
  meta.set("library-root:clean", { handle: root });
  const settings = { validate: (x) => x, apply: async () => {} };
  meta.set("audio-config:clean", {
    options: { portable: false },
    defaultsVersion: 1,
  });
  assert.equal(await prepareProfile("clean", settings), null);
  meta.delete("audio-config:clean");
  await prepareProfile("clean", settings);
  const restored = meta.get("optimizer:clean:journal:" + source.batch + ":0");
  assert.equal(restored.imported, true);
  assert.equal(restored.libraryId, profile.libraryId);
  assert.equal(restored.steps[1].permanent, true);
  assert.equal(restored.indexed, true);
  assert.deepEqual(encodeJournals([restored]).journals[0].steps[0], step);
});

test("only unambiguous records matching the restored book, path and root can supply new keys", () => {
  const f = {
    key: "old-folder-key",
    bookId: "42",
    fileKey: "metadata",
    format: "metadata",
    localPath: "New/book.json",
  };
  const raw = journal({
    ...step,
    from: "Old/book.json",
    to: f.localPath,
    metaKey: f.key,
  });
  const data = encodeJournals([raw], [f]);
  assert.doesNotMatch(JSON.stringify(data), /old-folder-key/);
  const restored = { ...f, key: "new-folder-key", localRootId: "home" };
  const link = (...files) =>
    decodeJournals(data, "home", crypto.randomUUID(), [{ books: [], files }])[0]
      .steps[0].metaKey;
  assert.equal(link(restored), restored.key);
  for (const changed of [
    { localRootId: "other" },
    { localPath: "Other/book.json" },
    { bookId: "43" },
  ])
    assert.equal(link({ ...restored, ...changed }), undefined);
  assert.equal(link(restored, restored), undefined);
});

test("an old profile is accepted, incomplete or malformed batches are never exported, and forged paths cannot be imported", () => {
  const raw = journal(step);
  const decode = (data) =>
    decodeJournals(data, "home", crypto.randomUUID(), []);
  assert.deepEqual(decode(undefined), []);
  assert.equal(encodeJournals([raw], [], raw.batch), undefined);
  assert.equal(
    encodeJournals([raw, { ...raw, index: 1, complete: false }]),
    undefined,
  );
  assert.throws(() => decode({ schema: 1, journals: [raw, raw] }));
  for (const bad of [
    { done: false },
    { from: "../1.mp3" },
    { from: ".dowlit/1.mp3" },
    { from: "Old/._a.mp3" },
    { after: "bad" },
    { to: "old/001.mp3" },
    { from: "a.pdf" },
    { reference: false, snapshotPath: "../key", snapshotHash: hash },
  ]) {
    const row = journal({ ...step, ...bad });
    assert.equal(encodeJournals([row]), undefined);
    assert.throws(() => decode({ schema: 1, journals: [row] }));
  }
  const edit = {
    ...step,
    reference: false,
    snapshotPath: "snapshots/0.dwl",
    snapshotHash: hash,
  };
  assert.equal(
    decode(encodeJournals([journal(edit)]))[0].steps[0].snapshotHash,
    hash,
  );
});

test("preflight binds imported undo to the live folder, profile, file and edition without writing", async () => {
  const root = new MemoryDirectoryHandle(),
    libraryId = crypto.randomUUID();
  const file = await seed(root, step.to, "song");
  const digest = await fingerprintFile(await file.getFile());
  const media = {
    path: step.to,
    bookId: step.bookId,
    kind: "audio",
    size: 4,
    fingerprint: digest,
    format: "mp3",
    extension: "mp3",
    fileKey: "1",
    trackId: "1".repeat(64),
    editionId: "2".repeat(64),
    localBookId: "local:" + "3".repeat(64),
    sample: "4".repeat(64),
    tags: { title: "", artist: "", album: "", disc: 1, track: 1 },
  };
  const revision = await persistCatalog(root, libraryId, {
    files: [media],
    absent: [],
  });
  const source = journal({ ...step, after: digest, original: digest });
  const optimizer = encodeJournals([source]);
  const binding = await storeSnapshot(
    root,
    "profile.json",
    { libraryId },
    { optimizer },
  );
  const [restored] = decodeJournals(optimizer, "home", libraryId, []);
  const config = { libraryId, revision, options: { portable: true } };
  const meta = {
    "profile:home": binding,
    "audio-config:home": config,
    "library-root:home": { handle: root },
  };
  const store = { get: async (_, key) => meta[key] };
  const check = (steps = restored.steps) =>
    assertPortableUndo(root, "home", [{ ...restored, steps }], store);
  const before = await paths(root);
  await check();
  await assert.rejects(check([...restored.steps, ...restored.steps]));
  for (const change of [
    { bookId: "99" },
    { original: hash, after: hash },
    { created: true, from: undefined, committed: true },
  ]) {
    await assert.rejects(check([{ ...restored.steps[0], ...change }]));
  }
  config.options.portable = false;
  await assert.rejects(check());
  config.options.portable = true;
  config.revision = crypto.randomUUID();
  await assert.rejects(check());
  config.revision = revision;
  assert.deepEqual(await paths(root), before);
  await seed(root, step.from, "occupied");
  await assert.rejects(check());
  assert.equal(await read(root, step.from), "occupied");
  assert.equal(await read(root, step.to), "song");
});

test("a catalog sidecar with no bookId must identify its own edition, and an imported creation cannot authorize deletion", async () => {
  const root = new MemoryDirectoryHandle(),
    libraryId = crypto.randomUUID();
  const path = "New/book.json";
  const data = (id) => JSON.stringify({ id, schemaVersion: 1, files: [] });
  const file = await (await seed(root, path, data("42"))).getFile();
  const digest = await fingerprintFile(file);
  const media = {
    path,
    bookId: "",
    kind: "asset",
    size: file.size,
    format: "metadata",
    extension: "json",
    fileKey: "metadata",
  };
  const revision = await persistCatalog(root, libraryId, {
    files: [media],
    absent: [],
  });
  const source = journal({
    ...step,
    from: path,
    to: path,
    after: digest,
    reference: false,
  });
  const creation = journal({
    bookId: "42",
    created: true,
    committed: true,
    done: true,
    to: "New/001.mp3",
    after: hash,
  });
  const optimizer = encodeJournals([source, creation]);
  const binding = await storeSnapshot(
    root,
    "profile.json",
    { libraryId },
    { optimizer },
  );
  const [restored, created] = decodeJournals(optimizer, "home", libraryId, []);
  const config = { libraryId, revision, options: { portable: true } };
  const meta = {
    "profile:home": binding,
    "audio-config:home": config,
    "library-root:home": { handle: root },
  };
  const store = { get: async (_, key) => meta[key] };
  const check = (j) => assertPortableUndo(root, "home", [j], store);
  await check(restored);
  await assert.rejects(check(created), /созданные файлы/);
  await seed(root, path, data("43"));
  await assert.rejects(check(restored));
});

test("preserves every supported format in one batch and rejects OS metadata", () => {
  const rows = [
    "html.zip",
    "ios.epub",
    "a4.pdf",
    "a6.pdf",
    "mobi.prc",
    "prc",
    "fb2.zip",
    "fb3",
    "m4b",
    "m4a",
    "html",
  ].map((ext) =>
    journal({ ...step, from: "Old/book." + ext, to: "New/book." + ext }),
  );
  const batch = crypto.randomUUID();
  for (const [index, row] of rows.entries()) {
    row.index = index;
    row.batch = batch;
  }
  assert.equal(encodeJournals(rows).journals.length, rows.length);
  for (const dir of ["__MACOSX", "System Volume Information", "$RECYCLE.BIN"])
    assert.equal(
      encodeJournals([journal({ ...step, from: dir + "/001.mp3" })]),
      undefined,
    );
});

test("an unindexed manually supplied manifest must identify active content inside its own directory", async () => {
  const root = new MemoryDirectoryHandle(),
    libraryId = crypto.randomUUID();
  const path = "New/book.json";
  const child = "New/Book.txt";
  const media = {
    path: child,
    bookId: "42",
    kind: "text",
    size: 4,
    format: "txt",
    extension: "txt",
    fileKey: "txt",
  };
  await seed(root, child, "text");
  const data = JSON.stringify({
    schemaVersion: 1,
    id: "42",
    files: [{ path: child, key: "txt" }],
  });
  const side = await seed(root, path, data);
  const source = journal({
    ...step,
    reference: false,
    from: "Old/book.json",
    to: path,
    after: await fingerprintFile(await side.getFile()),
  });
  const optimizer = encodeJournals([source]);
  const binding = await storeSnapshot(
    root,
    "profile.json",
    { libraryId },
    { optimizer },
  );
  const books = decodeJournals(optimizer, "home", libraryId, []);
  let previous;
  for (const row of [
    media,
    { ...media, bookId: "43" },
    { ...media, path: "Other/Book.txt" },
    { ...media, fileKey: "other" },
  ]) {
    const files = [row];
    const revision = await persistCatalog(
      root,
      libraryId,
      { files, absent: [] },
      previous,
    );
    previous = { files, revision, absent: [] };
    const config = { libraryId, revision, options: { portable: true } };
    const meta = {
      "profile:home": binding,
      "audio-config:home": config,
      "library-root:home": { handle: root },
    };
    const check = assertPortableUndo(root, "home", books, {
      get: async (_, key) => meta[key],
    });
    if (row === media) await check;
    else await assert.rejects(check);
  }
});

test("the real writer requires a path review, checks every imported book before writing, and backs up an in-place edit", async () => {
  const { memoryDatabase } = await import("../src/db.js");
  const { lastBatch, undoOptimization } =
    await import("../src/optimizer-write.js");
  const root = new MemoryDirectoryHandle(),
    libraryId = crypto.randomUUID(),
    store = memoryDatabase();
  const get = store.get.bind(store);
  store.get = (name, key) =>
    key === "library-root:home" ? { handle: root } : get(name, key);
  store.prefix = async (name, prefix) =>
    (await store.all(name)).filter((r) => r.key.startsWith(prefix));
  const original = await fingerprintFile(new Blob(["prev"]));
  const after = await fingerprintFile(new Blob(["song"]));
  const first = journal({
    ...step,
    original,
    after,
    from: step.to,
    reference: false,
  });
  const other = "Other/Book.txt";
  const second = journal({
    ...step,
    bookId: "43",
    to: other,
    from: "Start/Book.txt",
    original: after,
    after,
  });
  Object.assign(second, {
    index: 1,
    batch: first.batch,
    started: first.started,
  });
  const optimizer = encodeJournals([first, second]);
  await seed(root, step.to, "song");
  await seed(root, other, "song");
  await seed(
    root,
    ".dowlit-backups/" + first.operation + "/originals/" + step.to,
    "prev",
  );
  const media = {
    path: step.to,
    bookId: step.bookId,
    kind: "audio",
    size: 4,
    fingerprint: after,
    format: "mp3",
    extension: "mp3",
    fileKey: "1",
    trackId: "1".repeat(64),
    editionId: "2".repeat(64),
    localBookId: "local:" + "3".repeat(64),
    sample: "4".repeat(64),
    tags: { title: "", artist: "", album: "", disc: 1, track: 1 },
  };
  const text = {
    path: other,
    bookId: "43",
    kind: "text",
    size: 4,
    format: "txt",
    extension: "txt",
    fileKey: "txt",
  };
  const revision = await persistCatalog(root, libraryId, {
    files: [media, text],
    absent: [],
  });
  const binding = await storeSnapshot(
    root,
    "profile.json",
    { libraryId },
    { optimizer },
  );
  await store.putMany("meta", [
    { ...binding, key: "profile:home" },
    {
      key: "audio-config:home",
      libraryId,
      revision,
      options: { portable: true },
    },
    ...decodeJournals(optimizer, "home", libraryId, []),
  ]);
  const last = await lastBatch("home", store);
  const undo = (reviewedBooks) =>
    undoOptimization(root, "home", last.batch, {
      store,
      reviewedBooks,
      refresh: async () => {},
    });
  assert.equal((await undo()).completed, 0);
  const before = await paths(root);
  await seed(root, step.to, "oops");
  const rejected = await undo(last.books);
  assert.equal(rejected.completed, 0);
  assert.deepEqual(await paths(root), before);
  await seed(root, step.to, "song");
  const result = await undo(last.books);
  assert.deepEqual(result.errors, []);
  assert.equal(result.completed, 2);
  assert.equal(await read(root, step.to), "prev");
  assert.equal(await read(root, "Start/Book.txt"), "song");
  const copy = (await paths(root)).find(
    (p) =>
      p.startsWith(".dowlit-backups/") &&
      !p.includes(first.operation) &&
      p.endsWith(step.to),
  );
  assert.ok(copy);
  assert.equal(await read(root, copy), "song");
  assert.equal(await lastBatch("home", store), undefined);
});
