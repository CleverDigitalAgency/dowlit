import test from "node:test";
import assert from "node:assert/strict";
import { memoryDatabase } from "../src/db.js";
import { fingerprintFile } from "../src/file-identity.js";
import { resolveFile, scanDirectory } from "../src/local-files.js";
import {
  defaults,
  actionsFor,
  fitBooks,
  groupLibrary,
  openGroup,
  reviewBook,
  summarize,
} from "../src/optimizer.js";
import {
  applyOptimization,
  pendingOptimization,
  resumeOptimization,
  forgetOptimization,
  lastBatch,
  undoOptimization,
} from "../src/optimizer-write.js";
import { zipSync } from "../src/vendor/fflate.js";
import { MemoryDirectoryHandle, paths, seed } from "./helpers/memory-fs.mjs";

const id = "test";
const file = async (root, path) => (await resolveFile(root, path)).getFile();
const snapshot = async (root) =>
  Object.fromEntries(
    await Promise.all(
      (await paths(root))
        .filter((p) => !p.startsWith("."))
        .map(async (p) => [p, await fingerprintFile(await file(root, p))]),
    ),
  );
async function fixture(count = 1) {
  const root = new MemoryDirectoryHandle();
  const store = memoryDatabase();
  store.prefix = async (table, key) =>
    (await store.all(table)).filter((r) => r.key.startsWith(key));
  const updates = [];
  const opts = {
    store,
    refresh: async (r, id, moves) => {
      updates.push(moves);
    },
    confirmPermanent: true,
  };
  for (let n = 1; n <= count; n++) {
    const title = "Сказка " + n,
      files = [],
      packed = {};
    for (let t = 1; t <= 2; t++) {
      const name = t + ".mp3",
        path = title + "/mp3-128/" + name;
      const bytes = new Uint8Array(384 * 720).fill(t + n);
      for (let i = 0; i < bytes.length; i += 384)
        bytes.set([255, 251, 148, 0], i);
      await seed(root, path, bytes);
      packed[name] = bytes;
      files.push({
        key: "t" + t,
        format: "mp3-128",
        filename: name,
        size: bytes.length,
        path,
      });
    }
    const zip = zipSync(packed);
    const path = title + "/mp3-zip/Копия.mp3.zip";
    await seed(root, path, zip);
    files.push({
      key: "zip",
      format: "mp3-zip",
      filename: "Копия.mp3.zip",
      size: zip.length,
      path,
    });
    await seed(
      root,
      title + "/book.json",
      JSON.stringify({
        schemaVersion: 1,
        id: String(n),
        title,
        authors: ["Автор"],
        files,
      }),
    );
  }
  const rows = (await scanDirectory(root)).map((r, i) => ({
    ...r,
    localId: "id-" + i,
  }));
  const groups = groupLibrary(rows);
  const reviews = await Promise.all(
    groups.map(async (g) => reviewBook(g, await openGroup(root, g))),
  );
  const before = await snapshot(root);
  return {
    root,
    store,
    updates,
    opts,
    groups,
    reviews,
    before,
    apply: (settings = defaults, extra = {}) =>
      applyOptimization(root, id, reviews, groups, settings, {
        ...opts,
        ...extra,
      }),
    pending: () => pendingOptimization(id, store),
    last: () => lastBatch(id, store),
    resume: (batch, extra = {}) =>
      resumeOptimization(root, id, batch, { ...opts, ...extra }),
    undo: (batch) => undoOptimization(root, id, batch, opts),
  };
}
test("confirmed default keeps reversible tags and names but never backs up a proven ZIP duplicate", async () => {
  const f = await fixture();
  const plan = actionsFor(f.reviews[0], defaults);
  const summary = summarize([plan]);
  assert.equal(summary.permanent, 1);
  assert.equal(summary.compactCount, 2);
  assert.equal(summary.saved, plan.remove[0].size);
  assert.equal(fitBooks(f.reviews, defaults, summary.required - 1).length, 0);
  assert.equal(fitBooks(f.reviews, defaults, summary.required).length, 1);
  assert.throws(
    () => f.apply(defaults, { confirmPermanent: false }),
    /Подтвердите/,
  );
  assert.equal(await f.pending(), undefined);
  assert.deepEqual((await f.apply()).errors, []);
  const all = await paths(f.root),
    j = await f.last();
  assert.equal(j.books[0].steps.at(-1).permanent, true);
  assert.equal(all.filter((p) => p.endsWith(".dwl")).length, 2);
  assert.equal(all.filter((p) => p.endsWith(".mp3")).length, 2);
  assert.equal(
    all.some((p) => p.endsWith(".zip")),
    false,
  );
  assert.deepEqual((await f.undo(j.batch)).errors, []);
  delete f.before[plan.remove[0].from];
  assert.deepEqual(await snapshot(f.root), f.before);
});

test("a pure rename needs only the journal and refuses to undo a changed destination", async () => {
  const f = await fixture();
  assert.deepEqual((await f.apply({ names: true, compact: true })).errors, []);
  const journal = await f.last(),
    move = journal.books[0].steps.find((s) => s.reference);
  assert.ok(move);
  assert.equal(
    (await paths(f.root)).filter((p) => p.endsWith(".mp3")).length,
    2,
  );
  const original = await file(f.root, move.to);
  await seed(f.root, move.to, "manual");
  const after = await snapshot(f.root);
  assert.ok((await f.undo(journal.batch)).errors.length);
  assert.deepEqual(await snapshot(f.root), after);
  await seed(f.root, move.to, original);
  assert.deepEqual((await f.undo(journal.batch)).errors, []);
  assert.deepEqual(await snapshot(f.root), f.before);
});

test("a damaged compact patch aborts undo before restoring any file in its book", async () => {
  const f = await fixture();
  assert.deepEqual((await f.apply()).errors, []);
  const j = await f.last(),
    after = await snapshot(f.root);
  const patch = (await paths(f.root)).find((p) => p.endsWith(".dwl"));
  await seed(f.root, patch, "bad patch");
  assert.match((await f.undo(j.batch)).errors[0], /Резерв/);
  assert.deepEqual(await snapshot(f.root), after);
});

test("resume after an interruption inside book two keeps the first book and its journal, without touching an unverified ZIP", async () => {
  const f = await fixture(3);
  const cancel = new AbortController();
  const put = f.store.put.bind(f.store);
  f.store.put = async (table, row) => {
    await put(table, row);
    if (row.index === 1 && row.steps?.[0]?.done) cancel.abort();
  };
  const outcome = await f.apply(defaults, { signal: cancel.signal });
  assert.equal(outcome.completed, 1);
  assert.ok(outcome.errors.length);
  const pending = await f.pending();
  assert.equal(pending.remaining, 2);
  assert.equal(pending.completed, 1);
  const visible = await snapshot(f.root);
  const retained = Object.keys(visible).filter((p) => p.endsWith(".zip"));
  assert.equal(retained.length, 2);
  assert.ok(
    (await f.resume(pending.batch, { confirmPermanent: false })).errors.length,
  );
  assert.deepEqual(await snapshot(f.root), visible);
  const first = (await f.last()).books.at(-1);
  const resumed = await f.resume(pending.batch);
  assert.deepEqual(resumed.errors, []);
  assert.equal(resumed.completed, 2);
  assert.equal(await f.pending(), undefined);
  assert.deepEqual((await f.last()).books.at(-1), first);
  assert.deepEqual((await f.undo(pending.batch)).errors, []);
  for (const key of Object.keys(f.before))
    if (key.endsWith(".zip")) delete f.before[key];
  assert.deepEqual(await snapshot(f.root), f.before);
});

test("an interrupted index refresh replays stable IDs and never rewrites finished files", async () => {
  const f = await fixture(2);
  const outcome = await f.apply(defaults, {
    refresh: async () => {
      throw Error("closed");
    },
  });
  assert.match(outcome.errors[0], /closed/);
  const before = await paths(f.root),
    p = await f.pending();
  assert.equal(p.remaining, 1);
  assert.deepEqual((await f.resume(p.batch)).errors, []);
  assert.equal(await f.pending(), undefined);
  assert.deepEqual(await paths(f.root), before);
  assert.equal(
    new Set(
      f.updates
        .at(-1)
        .filter((m) => m.to.endsWith(".mp3"))
        .map((m) => m.localId),
    ).size,
    4,
  );
});

test("a changed pending book blocks resume, resetting the plan does not change files", async () => {
  const f = await fixture(2);
  const cancel = new AbortController();
  await f.apply(defaults, {
    signal: cancel.signal,
    onProgress: (_, i) => {
      if (i === 1) cancel.abort();
    },
  });
  const p = await f.pending();
  assert.equal(p.completed, 1);
  const target = f.reviews[1].items.find((i) => i.from.endsWith(".mp3"));
  await seed(f.root, target.from, "new bytes");
  const after = await snapshot(f.root);
  assert.ok((await f.resume(p.batch)).errors.length);
  assert.equal(await forgetOptimization(id, p.batch, f.store), true);
  assert.equal(await f.pending(), undefined);
  assert.deepEqual(await snapshot(f.root), after);
});
