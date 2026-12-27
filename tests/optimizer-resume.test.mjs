import test from "node:test";
import assert from "node:assert/strict";
import { memoryDatabase } from "../src/db.js";
import { fingerprintFile } from "../src/file-identity.js";
import {
  actionsFor,
  defaults,
  reviewBook,
  signature,
} from "../src/optimizer.js";
import {
  advanceBatch,
  batchEntries,
  beginBatch,
  forgetBatch,
  pendingBatch,
  rebaseBatch,
  rebaseReview,
} from "../src/optimizer-resume.js";
import { zipSync } from "../src/vendor/fflate.js";

function row(path, data, localId, lastModified = 100) {
  return {
    path,
    file: new File([data], path.split("/").at(-1), { lastModified }),
    localId,
  };
}

async function edition(id, { zipOnly = false } = {}) {
  const base = "Автор/Книга " + id;
  const path = base + "/mp3-128/01.mp3";
  const zip = base + "/mp3-zip/Книга.mp3.zip";
  const mp3 = new Uint8Array(128 * 3 * 16).fill(1);
  for (let i = 0; i < mp3.length; i += 128 * 3) mp3.set([255, 251, 0x94, 0], i);
  const bytes = zipSync({ "01.mp3": mp3 });
  const group = {
    key: "manifest:" + base,
    base,
    managed: true,
    title: "Книга " + id,
  };
  const book = {
    id,
    title: group.title,
    schemaVersion: 1,
    authors: ["Автор"],
    narrators: ["Чтец"],
    files: [
      {
        path: zip,
        key: "zip",
        format: "mp3-zip",
        filename: "Книга.mp3.zip",
        size: bytes.length,
      },
    ],
  };
  const files = [row(zip, bytes, "archive:" + id)];
  if (!zipOnly) {
    files.push(row(path, mp3, "track:" + id));
    book.files.push({
      path,
      key: "track",
      format: "mp3-128",
      filename: "01.mp3",
      size: mp3.length,
    });
  }
  files.push(row(base + "/book.json", JSON.stringify(book)));
  const review = await reviewBook(group, files);
  return { review, files };
}
const begin = (store, reviews, root = "root", options = defaults, signal) =>
  beginBatch(
    root,
    reviews,
    reviews.map((review) => actionsFor(review, options)),
    options,
    { store, signal },
  );

async function journal(
  store,
  batch,
  index,
  complete,
  steps = [{ from: "01.mp3" }],
) {
  const key = `optimizer:root:journal:${batch}:${index}`;
  await store.put("meta", { key, batch, index, complete, steps });
  return key;
}

test("checkpoint keeps only actionable books, IDs and accepted operations, never file handles or download jobs", async () => {
  const store = memoryDatabase();
  const { review, files } = await edition("1");
  const { review: other } = await edition("2", { zipOnly: true });
  assert.equal(review.archives[0].exact, true);
  assert.ok(other.delivery);
  review.file = files[0].file;
  review.job = { url: "https://server.invalid/private" };
  review.localCopy = { handle: { token: "private" } };
  const { batch, entries } = await begin(
    store,
    [{ ...review, blocked: true }, review, other],
    "root",
    { ...defaults, token: "private" },
  );
  const rows = await store.all("meta");
  assert.equal(rows.length, 3);
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  const state = await pendingBatch("root", store);
  assert.equal(state.total, 2);
  assert.equal(state.completed, 0);
  assert.deepEqual(
    state.remaining.map((r) => [r.title, r.permanent]),
    [
      ["Книга 1", 1],
      ["Книга 2", 0],
    ],
  );
  assert.ok(state.remaining.every((r) => !r.review && !r.items));
  assert.deepEqual(
    entries.map((e) => e.index),
    [1, 2],
  );
  assert.deepEqual(
    entries[0].group.rows,
    files.slice(0, 2).map(({ path, localId }) => ({ path, localId })),
  );
  review.items.splice(0);
  const loaded = await batchEntries("root", batch, store);
  assert.deepEqual(loaded, entries);
  assert.ok(!("file" in loaded[0].review));
  assert.ok(!("localCopy" in loaded[0].review));
  assert.ok(loaded[1].plan.edits[0].extract);
  assert.equal(loaded[1].plan.remove[0].permanent, false);
});

test("a local ZIP without book.json keeps its author and narrator when rechecking the extraction", async () => {
  const store = memoryDatabase();
  const { files } = await edition("1", { zipOnly: true });
  const group = {
    key: "path:Книга.zip",
    base: "",
    title: "Книга",
    author: "Автор",
    narrator: "Чтец",
    managed: false,
  };
  const archive = { ...files[0], path: "Книга.zip" };
  const review = await reviewBook(group, [archive]);
  const { batch } = await begin(store, [review]);
  const [entry] = await batchEntries("root", batch, store);
  assert.deepEqual(entry.group, {
    ...group,
    rows: [{ path: archive.path, localId: archive.localId }],
  });
  const fresh = await reviewBook(entry.group, [archive]);
  assert.ok(fresh.delivery);
  assert.equal(
    JSON.stringify(fresh.delivery),
    JSON.stringify(entry.review.delivery),
  );
});

test("resume skips a committed book after a tab crash but never skips the unfinished journal", async () => {
  const store = memoryDatabase();
  const { review: a } = await edition("1"),
    { review: b } = await edition("2");
  const { batch } = await begin(store, [a, b]);
  await assert.rejects(advanceBatch("root", batch, 0, store), /План/);
  await journal(store, batch, 0, true);
  await journal(store, batch, 1, false);
  const snapshot = await store.all("meta");
  const pending = await pendingBatch("root", store);
  assert.equal(pending.completed, 1);
  assert.equal(pending.partial, true);
  assert.deepEqual(
    (await batchEntries("root", batch, store)).map((e) => e.index),
    [1],
  );
  assert.deepEqual(await store.all("meta"), snapshot);
  await assert.rejects(advanceBatch("root", batch, 1, store), /План/);
  await journal(store, batch, 1, true);
  assert.equal(await pendingBatch("root", store), undefined);
  await advanceBatch("root", batch, 1, store);
  assert.equal((await store.all("meta")).length, 2);
});

test("forgetting is scoped to the selected library and batch, and never removes the undo journal", async () => {
  const store = memoryDatabase();
  const { review: a } = await edition("1"),
    { review: b } = await edition("2");
  const { batch } = await begin(store, [a, b]);
  const other = await begin(store, [b], "other");
  const key = await journal(store, batch, 0, true);
  await advanceBatch("root", batch, 0, store);
  assert.equal((await pendingBatch("root", store)).remaining.length, 1);
  await assert.rejects(begin(store, [b]), /предыдущую/);
  await assert.rejects(batchEntries("other", batch, store), /План/);
  assert.equal(await forgetBatch("root", other.batch, store), false);
  assert.equal(await forgetBatch("root", batch, store), true);
  assert.equal(await forgetBatch("root", batch, store), false);
  assert.equal((await pendingBatch("other", store)).batch, other.batch);
  assert.ok((await store.get("meta", key)).complete);
  assert.equal((await store.all("meta")).length, 3);
});

test("a cancelled or inconsistent selection is never queued, and plan drift blocks resume", async () => {
  const store = memoryDatabase();
  const { review } = await edition("1");
  await assert.rejects(
    begin(store, [review], "root", defaults, AbortSignal.abort()),
    { name: "AbortError" },
  );
  await assert.rejects(begin(store, [review, review]), /План/);
  const plan = actionsFor(review, defaults);
  plan.remove = [];
  await assert.rejects(
    beginBatch("root", [review], [plan], defaults, { store }),
    /План/,
  );
  assert.deepEqual(await store.all("meta"), []);
  const { batch } = await begin(store, [review]);
  const records = await store.all("meta");
  const item = records.find((i) => i.review);
  item.review.items[0].to = "unexpected.mp3";
  await store.put("meta", item);
  await assert.rejects(batchEntries("root", batch, store), /План/);
  await store.delete("meta", item.key);
  await assert.rejects(batchEntries("root", batch, store), /План/);
});

test("a full-backup batch resumes with exactly the approved options even when defaults differ", async () => {
  const store = memoryDatabase();
  const { review } = await edition("1");
  const options = { ...defaults, compact: false, permanent: false };
  const { batch } = await begin(store, [review], "root", options);
  options.permanent = true;
  const [entry] = await batchEntries("root", batch, store);
  assert.equal(entry.plan.compact, false);
  assert.equal(entry.plan.remove[0].permanent, false);
  const pointer = (await store.all("meta")).find((row) => row.remaining);
  pointer.options.permanent = true;
  await store.put("meta", pointer);
  await assert.rejects(batchEntries("root", batch, store), /План/);
});

test("rollback accepts only byte-verified restores and swaps the partial journal for the new signature atomically", async () => {
  const store = memoryDatabase();
  const { review, files } = await edition("1");
  const { batch, entries } = await begin(store, [review]);
  const original = entries[0].review;
  const track = files[1];
  const steps = [
    {
      from: track.path,
      original: await fingerprintFile(track.file),
      bookId: "1",
    },
  ];
  const key = await journal(store, batch, 0, false, steps);
  const restored = files.slice();
  restored[1] = row(track.path, track.file, track.localId, 200);
  const updated = await rebaseReview(original, restored, steps);
  assert.notEqual(original.signature, updated.signature);
  assert.equal(updated.signature, signature(restored));
  const bad = row(
    track.path,
    new Uint8Array(track.file.size),
    track.localId,
    200,
  );
  await assert.rejects(
    rebaseReview(original, [files[0], bad, files[2]], steps),
    /План/,
  );
  await assert.rejects(rebaseReview(original, restored, []), /План/);
  const touched = row(files[0].path, files[0].file, files[0].localId, 300);
  await assert.rejects(
    rebaseReview(original, [touched, ...restored.slice(1)], steps),
    /План/,
  );
  await assert.rejects(
    rebaseReview(original, restored, steps, { signal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
  await assert.rejects(
    rebaseReview(original, restored.slice(1), steps),
    /План/,
  );
  await assert.rejects(
    rebaseReview(original, [...restored, track], steps),
    /План/,
  );
  await assert.rejects(
    rebaseBatch("root", batch, 0, { ...updated, title: "other" }, store),
    /План/,
  );
  await assert.rejects(
    rebaseBatch("root", batch, 0, updated, {
      ...store,
      putMany: async () => {
        throw Error("disk full");
      },
    }),
    /disk full/,
  );
  assert.ok(await store.get("meta", key));
  assert.deepEqual(await batchEntries("root", batch, store), entries);
  const entry = await rebaseBatch("root", batch, 0, updated, store);
  assert.equal(await store.get("meta", key), undefined);
  assert.equal((await pendingBatch("root", store)).partial, false);
  assert.equal(entry.review.signature, updated.signature);
  assert.deepEqual(await batchEntries("root", batch, store), [entry]);
});
