import assert from "node:assert/strict";
import test from "node:test";
import { memoryDatabase } from "../src/db.js";
import { updateManifestPaths } from "../src/manifest-paths.js";
import {
  MemoryDirectoryHandle,
  read,
  seed,
  paths,
} from "./helpers/memory-fs.mjs";

const folder = "Автор/Книга";
const path = folder + "/book.json";
const asUrl = (text) =>
  "data:application/json;base64," + Buffer.from(text).toString("base64");

async function fixture() {
  const root = new MemoryDirectoryHandle("Книги");
  const db = memoryDatabase();
  db.prefix = async (name, prefix) =>
    (await db.all(name)).filter((r) => r.key.startsWith(prefix));
  const book = {
    id: "15",
    title: "Книга",
    schemaVersion: 1,
    files: [
      {
        key: "first",
        format: "mp3-128",
        filename: "00.mp3",
        size: 10,
        path: folder + "/mp3-128/001.mp3",
      },
      {
        key: "second",
        format: "mp3-128",
        filename: "01.mp3",
        size: 20,
        path: folder + "/mp3-128/002.mp3",
      },
      {
        key: "frag",
        fragment: true,
        format: "mp3-128",
        filename: "preview.mp3",
      },
    ],
  };
  const original = JSON.stringify(book, null, 2);
  const base = {
    accountId: "1",
    bookId: "15",
    localRootId: "root",
    state: "completed",
    presence: "present",
  };
  const meta = {
    ...base,
    key: "1:15:metadata:folder:root",
    format: "metadata",
    fileKey: "metadata",
    localPath: path,
    downloadId: "folder:15-meta",
    localSize: Buffer.byteLength(original),
    asset: true,
  };
  const owner = {
    id: meta.key,
    folderRootId: "root",
    accountId: "1",
    bookId: "15",
    fileKey: "metadata",
    format: "metadata",
    status: "completed",
    downloadId: meta.downloadId,
    url: asUrl(original),
    path,
  };
  const track = {
    ...base,
    key: "1:15:first:folder:root",
    format: "mp3-128",
    fileKey: "first",
    localPath: folder + "/mp3-256/001 — Пролог.mp3",
    localSize: 37,
    outputFormat: "mp3-256",
    chapter: "Пролог",
    audioSource: "zip",
  };
  const handle = await seed(root, path, original);
  await seed(root, folder + "/cover.jpg", "обложка");
  await seed(root, track.localPath, new Uint8Array(37));
  await db.put("jobs", owner);
  await db.putMany("files", [meta, track]);
  const update = (job = owner) => updateManifestPaths(job, root, db);
  return { root, db, meta, owner, track, book, original, handle, update };
}
test("manifest uses the committed archive paths and size without replacing original selection keys or foreign media", async () => {
  const { root, update, db, meta, track, book } = await fixture();
  await db.putMany("files", [
    { ...track, key: "1:15:first:folder:else", localRootId: "else" },
    { ...track, key: "2:15:first:folder:root", accountId: "2" },
    {
      ...track,
      key: "1:15:second:folder:root",
      fileKey: "second",
      presence: "missing",
    },
    { ...track, key: "1:15:frag:folder:root", fileKey: "frag" },
  ]);
  const before = await paths(root);
  assert.equal(await update(), true);
  const current = await read(root, path);
  const parsed = JSON.parse(current);
  assert.deepEqual(parsed.files[0], {
    ...book.files[0],
    path: track.localPath,
    outputFormat: "mp3-256",
    localSize: 37,
    chapter: "Пролог",
  });
  assert.deepEqual(parsed.files.slice(1), book.files.slice(1));
  const record = await db.get("files", meta.key);
  assert.equal(record.localSize, Buffer.byteLength(current));
  assert.equal(record.size, record.localSize);
  assert.equal(await read(root, folder + "/cover.jpg"), "обложка");
  assert.deepEqual(await paths(root), before);
  assert.equal(await update(), false);
});
test("later batches can finish with any asset, commit once, and never overwrite user edits", async () => {
  const { root, update, db, owner, track } = await fixture();
  assert.equal(await update(), true);
  const last = { ...owner, fileKey: "cover", format: "cover" };
  const second = {
    ...track,
    key: "1:15:second:folder:root",
    fileKey: "second",
    localPath: folder + "/mp3-256/002.mp3",
    chapter: "",
  };
  await db.put("files", second);
  await seed(root, second.localPath, new Uint8Array(37));
  const done = await Promise.all([update(last), update(last)]);
  assert.equal(done.filter(Boolean).length, 1);
  const text = await read(root, path);
  assert.equal(JSON.parse(text).files[1].path, second.localPath);
  const edited = text.replace("Пролог", "Привал");
  await seed(root, path, edited);
  assert.equal(await update(last), false);
  assert.equal(await read(root, path), edited);
});
test("wrong paths, account, job, root or book ID cannot claim a manifest", async () => {
  for (const bad of [
    "../outside.mp3",
    "/music/a.mp3",
    "Автор/Другой/mp3-256/a.mp3",
    folder + "/mp3-256/../bad.mp3",
    folder + "/mp3-128/bad.mp3",
    folder + "/mp3-256/book.json",
  ]) {
    const { root, db, track, original, update } = await fixture();
    await db.put("files", { ...track, localPath: bad });
    assert.equal(await update(), false, bad);
    assert.equal(await read(root, path), original);
  }
  for (const mutation of [
    { folderRootId: "else" },
    { accountId: "other" },
    { path: "Книга/book.json" },
    { downloadId: "changed" },
    { url: "invalid" },
  ]) {
    const { root, db, owner, original, update } = await fixture();
    await db.put("jobs", { ...owner, ...mutation });
    assert.equal(await update(), false);
    assert.equal(await read(root, path), original);
  }
  const { root, db, owner, book, update } = await fixture();
  const replaced = JSON.stringify({ ...book, id: "123" });
  await db.put("jobs", { ...owner, url: asUrl(replaced) });
  await seed(root, path, replaced);
  assert.equal(await update(), false);
  assert.equal(await read(root, path), replaced);
});
test("external replacements between writing and commit win, and failed closes leave the original intact", async () => {
  const { root, handle, update } = await fixture();
  const create = handle.createWritable.bind(handle);
  handle.createWritable = async () => {
    const stream = await create();
    const write = stream.write;
    stream.write = async (chunk) => {
      await write(chunk);
      await seed(root, path, "новое содержимое");
    };
    return stream;
  };
  assert.equal(await update(), false);
  assert.equal(await read(root, path), "новое содержимое");
  const failed = await fixture();
  failed.handle.failClose = true;
  await assert.rejects(failed.update(), /close failure/);
  assert.equal(await read(failed.root, path), failed.original);
  assert.equal(
    (await failed.db.get("files", failed.meta.key)).manifestDigest,
    undefined,
  );
});

async function archiveFixture({ preview = false } = {}) {
  const state = await fixture();
  const { book, db, root, owner, meta, track } = state;
  const localPath = folder + "/mp3-zip/Книга.mp3.zip";
  const parent = { key: "zip", path: localPath, format: "mp3-zip", size: 99 };
  book.files = [parent];
  if (preview)
    book.files.push({ key: "fragment", fragment: true, path: track.localPath });
  const original = JSON.stringify(book, null, 2);
  await seed(root, path, original);
  await db.put("jobs", { ...owner, url: asUrl(original) });
  await db.put("files", { ...meta, localSize: Buffer.byteLength(original) });
  const source = {
    ...track,
    format: "mp3-zip",
    fileKey: "zip",
    expectedSize: 99,
    localPath,
    key: "1:15:zip:folder:root",
    presence: "missing",
    optimizedTo: ["a", "b"],
  };
  const children = ["a", "b"].map((fileKey, i) => ({
    ...track,
    fileKey,
    key: "1:15:" + fileKey + ":folder:root",
    archiveKey: "zip",
    format: "mp3-256",
    outputFormat: "mp3-256",
    track: i + 1,
    total: 2,
    bitrate: 256,
    filename: "0" + i + ".mp3",
    chapter: i ? "Продолжение" : "Пролог",
    localPath: i ? folder + "/mp3-256/002 — Продолжение.mp3" : track.localPath,
  }));
  await seed(root, children[1].localPath, new Uint8Array(37));
  await db.putMany("files", [source, ...children]);
  return { ...state, original, source, children, parent };
}

test("a verified ZIP-only edition gains every MP3 row in track order, without replacing the original ZIP entry", async () => {
  const { root, update, children, parent, db } = await archiveFixture();
  assert.equal(await update(), true);
  const parsed = JSON.parse(await read(root, path));
  assert.deepEqual(parsed.files[0], parent);
  assert.equal(parsed.files.length, 3);
  for (const r of children) {
    assert.deepEqual(parsed.files[r.track], {
      key: r.fileKey,
      archiveKey: "zip",
      kind: "audio",
      format: "mp3-256",
      outputFormat: "mp3-256",
      filename: r.filename,
      track: r.track,
      total: 2,
      bitrate: 256,
      size: 37,
      localSize: 37,
      fragment: false,
      path: r.localPath,
      chapter: r.chapter,
    });
  }
  assert.equal(await update(), false);
  await db.put("files", { ...children[1], chapter: "Новая глава" });
  assert.equal(await update(), true);
  const current = JSON.parse(await read(root, path));
  assert.equal(current.files.length, 3);
  assert.equal(current.files[2].chapter, "Новая глава");
});

test("a planned preview path does not conceal a full extracted track", async () => {
  const { root, update, children } = await archiveFixture({ preview: true });
  assert.equal(await update(), true);
  const current = JSON.parse(await read(root, path));
  assert.deepEqual(
    current.files.map((f) => f.key),
    ["zip", "fragment", "a", "b"],
  );
  assert.equal(current.files[2].path, children[0].localPath);
});

test("a missing track, repeated ordinal, conflicting key or foreign edition cannot publish a partial ZIP set", async () => {
  for (const mutate of [
    (_, children) => (children[0].presence = "missing"),
    (_, children) => (children[0].track = 2),
    (_, children) => (children[0].localRootId = "other"),
    (_, children) => (children[0].localPath = "Другой/Книга/mp3-256/001.mp3"),
    (_, children) => (children[0].localPath = children[1].localPath),
    (_, children) => (children[0].archiveKey = "other"),
    (_, children) => (children[0].filename = "../danger.mp3"),
    (source) => (source.optimizedTo = ["a", "a"]),
    (source) => (source.localPath = "Другая/Книга.mp3.zip"),
    (source) => (source.expectedSize = 77),
  ]) {
    const { root, db, children, update, source, original } =
      await archiveFixture();
    mutate(source, children);
    await db.putMany("files", [source, ...children]);
    assert.equal(await update(), false, mutate.toString());
    assert.equal(await read(root, path), original);
  }
});
