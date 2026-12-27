import assert from "node:assert/strict";
import test from "node:test";
import { indexLibrary, saveProgress } from "../src/audio-catalog.js";
import { db } from "../src/db.js";
import { reconcileFiles } from "../src/file-identity.js";
import { scanDirectory } from "../src/local-files.js";
import { recoveryCandidates } from "../src/optimizer-identities.js";
import { MemoryDirectoryHandle, read, seed } from "./helpers/memory-fs.mjs";

const from = "Old/01.mp3";
const to = "Сергей/01.mp3";
const path = to.normalize("NFD");

// Reproduce a completed edit followed by a 1.11.0 scan which missed the
// explicit rename. Both the profile and the player now have provisional IDs.
async function legacy(t, portable = false) {
  const root = new MemoryDirectoryHandle();
  const meta = new Map([["library-root:r", { rootId: "r", handle: root }]]);
  const download = {
    localRootId: "r",
    presence: "present",
    bookId: "123",
    fileKey: "mp3:1",
    localPath: from,
  };
  t.mock.method(db, "all", async () => [download]);
  t.mock.method(db, "get", async (_, key) => meta.get(key));
  t.mock.method(db, "prefix", async (_, prefix) =>
    [...meta].filter(([key]) => key.startsWith(prefix)).map(([, row]) => row),
  );
  t.mock.method(db, "put", async (_, row) =>
    meta.set(row.key, structuredClone(row)),
  );
  t.mock.method(db, "putMany", async (_, rows, remove = []) => {
    for (const key of remove) meta.delete(key);
    for (const row of rows) meta.set(row.key, structuredClone(row));
  });
  async function scan(recover) {
    const rows = await scanDirectory(root);
    const result = await reconcileFiles("r", root, rows, { recover });
    const { editions } = await indexLibrary("r", rows, {
      options: { portable, history: portable },
      renames: result.repairs,
    });
    return { ...result, rows, edition: editions[0] };
  }
  await seed(root, from, "old tags");
  const old = await scan();
  const trackId = old.edition.tracks[0].id;
  await saveProgress(old.edition, {
    trackId,
    position: 23,
    updatedAt: Date.now(),
    bookmarks: [{ id: "b", trackId, position: 17, note: "note", createdAt: 1 }],
  });
  await root.removeEntry("Old", { recursive: true });
  const file = await seed(root, path, "new tags");
  download.localPath = to;
  const current = await scan();
  assert.notEqual(current.rows[0].localId, old.rows[0].localId);
  assert.notEqual(current.edition.id, old.edition.id);
  assert.notEqual(current.edition.tracks[0].id, trackId);
  const step = {
    from,
    to,
    done: true,
    permanent: false,
    localId: old.rows[0].localId,
    bookId: download.bookId,
    original: old.rows[0].fingerprint,
    after: current.rows[0].fingerprint,
  };
  const journal = { complete: true, indexed: true, steps: [step] };
  meta.set("optimizer:r:journal:batch:0", journal);
  return {
    root,
    old,
    current,
    journal,
    file,
    meta,
    refresh: () => scan(recoveryCandidates),
  };
}

test("a verified journal restores Mac track, position and bookmark once without rewriting audio", async (t) => {
  const { root, old, refresh, file } = await legacy(t, true);
  const stamp = file.modified;
  const result = await refresh();
  assert.equal(result.repairs.length, 1);
  assert.equal(result.rows[0].localId, old.rows[0].localId);
  assert.deepEqual(result.missing, []);
  assert.equal(result.edition.id, old.edition.id);
  assert.equal(result.edition.tracks[0].id, old.edition.tracks[0].id);
  assert.equal(result.edition.progress.position, 23);
  assert.equal(result.edition.progress.bookmarks[0].note, "note");
  const next = await refresh();
  assert.equal(next.repairs?.length || 0, 0);
  assert.equal(next.edition.progress.position, 23);
  assert.equal(file.modified, stamp);
  assert.equal(await read(root, path), "new tags");
});

for (const portable of [false, true]) {
  const source = portable ? "the portable library" : "this profile";
  test(`a provisional position in ${source} prevents automatic rebinding`, async (t) => {
    const { current, refresh, meta } = await legacy(t, portable);
    const saved = await saveProgress(
      current.edition,
      {
        trackId: current.edition.tracks[0].id,
        position: 57,
        updatedAt: Date.now(),
      },
      { flush: portable },
    );
    if (portable) {
      assert.equal(saved.written, true);
      meta.delete("progress:r:" + current.edition.id);
    }
    const result = await refresh();
    assert.equal(result.edition.id, current.edition.id);
    assert.equal(result.edition.progress.position, 57);
    assert.equal(result.rows[0].localId, current.rows[0].localId);
  });
}

test("stale destination bytes invalidate a repair even with identical size and modification time", async (t) => {
  const { file, old, refresh, current } = await legacy(t);
  file.data = new Blob(["bad tags"]);
  const result = await refresh();
  assert.notEqual(result.rows[0].localId, old.rows[0].localId);
  assert.notEqual(result.rows[0].fingerprint, current.rows[0].fingerprint);
  assert.equal(result.repairs?.length || 0, 0);
});

test("two physical spellings of a journal destination are ambiguous", async (t) => {
  const { root, old, refresh } = await legacy(t);
  await seed(root, to, "new tags");
  const result = await refresh();
  assert.equal(result.rows.length, 2);
  assert.ok(result.rows.every((r) => r.localId !== old.rows[0].localId));
  assert.equal(result.repairs?.length || 0, 0);
});

test("recovery requires both a committed journal and the same LitRes file", async (t) => {
  const { journal, meta, refresh, current } = await legacy(t);
  journal.complete = false;
  assert.equal((await refresh()).rows[0].localId, current.rows[0].localId);
  journal.complete = true;
  meta.get("audio-index:r").absent[0].fileKey = "mp3:2";
  assert.equal((await refresh()).rows[0].localId, current.rows[0].localId);
});

test("3D hall bookmarks stay attached to the provisional edition", async (t) => {
  const { current, refresh } = await legacy(t);
  const key =
    "dowlit.room3d.v1.audio." + JSON.stringify(["r", current.edition.id]);
  const value = JSON.stringify({
    track: 0,
    time: 31,
    marks: [{ id: "mark-0", track: 0, time: 14, at: Date.now() }],
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: (k) => (k === key ? value : null) },
    configurable: true,
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  const result = await refresh();
  assert.equal(result.rows[0].localId, current.rows[0].localId);
  assert.equal(result.edition.id, current.edition.id);
});

test("a more recent portable catalog invalidates stale repair evidence", async (t) => {
  const { current, root, refresh } = await legacy(t, true);
  const name = ".dowlit/catalog.json";
  const catalog = JSON.parse(await read(root, name));
  catalog.revision = crypto.randomUUID();
  await seed(root, name, JSON.stringify(catalog));
  const result = await refresh();
  assert.equal(result.rows[0].localId, current.rows[0].localId);
  assert.equal(result.edition.id, current.edition.id);
});

test("custom title on the provisional recording keeps its identity", async (t) => {
  const { meta, current, refresh } = await legacy(t);
  const { localId } = current.rows[0];
  meta.set("book-info:r:" + localId, { localId, fields: { title: "Title" } });
  const result = await refresh();
  assert.equal(result.rows[0].localId, localId);
  assert.equal(result.edition.id, current.edition.id);
});
