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
