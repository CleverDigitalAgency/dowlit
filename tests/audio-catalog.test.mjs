import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.js";
import { scanDirectory, validateRelativePath } from "../src/local-files.js";
import { buildIndex } from "../src/audio-index.js";
import { writeMetadata } from "../src/metadata.js";
import {
  getProgress,
  indexLibrary,
  listEditions,
  saveProgress,
} from "../src/audio-catalog.js";
import {
  MemoryDirectoryHandle,
  paths,
  read,
  seed,
} from "./helpers/memory-fs.mjs";

function fixture(t, root = new MemoryDirectoryHandle()) {
  const meta = new Map();
  const downloads = [];
  function connect(id, dir = root) {
    meta.set("library-root:" + id, { rootId: id, handle: dir });
  }
  const fake = {
    get: async (store, key) =>
      key.startsWith("library-root:")
        ? meta.get(key)
        : structuredClone(meta.get(key)),
    put: async (store, row) => meta.set(row.key, structuredClone(row)),
    putMany: async (store, rows) =>
      rows.forEach((row) => meta.set(row.key, structuredClone(row))),
    prefix: async (store, key) =>
      [...meta.entries()]
        .filter(([k]) => k.startsWith(key))
        .map(([, v]) => structuredClone(v)),
    all: async () => downloads,
  };
  for (const [name, fn] of Object.entries(fake)) t.mock.method(db, name, fn);
  const scan = async (id, options, renames) =>
    indexLibrary(
      id,
      await scanDirectory(meta.get("library-root:" + id).handle),
      { options, renames },
    );
  return { connect, root, scan, meta, downloads };
}
const portable = { portable: true, history: true };
function state(edition, position = 123) {
  const trackId = edition.tracks[0].id;
  return {
    trackId,
    position,
    updatedAt: Date.now(),
    run: 1,
    speed: 1.25,
    history: [
      {
        id: "private session",
        startedAt: 12345,
        endedAt: 12355,
        events: [{ kind: "listen", trackId, from: 0, to: 8 }],
      },
    ],
    coverage: { [trackId]: [[0, 8]] },
    completions: [12000],
    bookmarks: [
      { id: "b", trackId, position: 30, note: "note", createdAt: 12346 },
    ],
  };
}
async function save(edition, position, resolve = false) {
  return saveProgress(edition, state(edition, position), {
    flush: true,
    resolve,
  });
}
test("LitRes variants sorted naturally, ZIP archive excluded, nearest cover, tags and progress IDs survive rename", async (t) => {
  const { root, scan, connect } = fixture(t);
  connect("a");
  for (const path of [
    "mp3-128/2.mp3",
    "mp3-128/10.mp3",
    "mp3-64/1.mp3",
    "mp3-zip/raw.zip",
    "mp3-zip/raw/1.mp3",
    "m4b/story.m4b",
    "cover.jpg",
  ])
    await seed(root, "Story [123]/" + path, path);
  await seed(
    root,
    "Story [123]/book.json",
    JSON.stringify({ title: "Title", id: 123, authors: ["Author"] }),
  );
  const { editions } = await scan("a");
  assert.equal(editions.length, 4);
  const e = editions.find((e) => e.tracks.length === 2);
  assert.equal(e.coverPath, "Story [123]/cover.jpg");
  assert.equal(e.title, "Title");
  assert.equal(e.bookId, "123");
  assert.deepEqual(
    e.tracks.map((t) => t.name),
    ["2.mp3", "10.mp3"],
  );
  await save(e, 17);
  const dir = await (
    await root.getDirectoryHandle("Story [123]")
  ).getDirectoryHandle("mp3-128");
  await dir.removeEntry("2.mp3");
  const renamed = "Story [123]/mp3-128/new.mp3";
  await seed(root, renamed, "new tags");
  const after = await scan("a", undefined, [
    { from: e.tracks[0].path, to: renamed },
  ]);
  const book = after.editions.find((a) => a.id === e.id);
  assert.equal(
    book.tracks.find((track) => track.id === book.progress.trackId).path,
    renamed,
  );
  assert.equal(book.progress.position, 17);
  assert.ok(!(await paths(root)).some((p) => p.startsWith(".dowlit/")));
});
test("unambiguous external rename follows the sample; duplicate audio isn't guessed", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(root, "1.mp3", "original");
  const original = await buildIndex(root, await scanDirectory(root));
  await root.removeEntry("1.mp3");
  await seed(root, "2.mp3", "original");
  const scan = async () =>
    buildIndex(root, await scanDirectory(root), { previous: original.files });
  assert.equal((await scan()).files[0].trackId, original.files[0].trackId);
  await seed(root, "3.mp3", "original");
  assert.ok(
    (await scan()).files.every((f) => f.trackId !== original.files[0].trackId),
  );
});
test("portable catalog adopted after first browser-only scan; private history stays in profile", async (t) => {
  const { root, connect, scan, downloads } = fixture(t);
  connect("a");
  connect("b");
  await seed(root, "1.mp3", "test");
  await seed(root, "book.json", JSON.stringify({ id: 12 }));
  downloads.push({
    localRootId: "a",
    accountId: "secret",
    localPath: "book.json",
    bookId: "12",
    fileKey: "metadata",
    presence: "present",
  });
  let edition = (await scan("a", { portable: true })).editions[0];
  await save(edition, 33);
  const catalog = await read(root, ".dowlit/catalog.json");
  assert.ok(catalog.includes("metadata"));
  assert.ok(!catalog.includes("secret"));
  const file = (await paths(root)).find((p) =>
    p.startsWith(".dowlit/progress/"),
  );
  const { state: stored } = JSON.parse(await read(root, file));
  assert.equal(stored.history, undefined);
  assert.equal(stored.coverage, undefined);
  assert.equal(stored.completions, undefined);
  assert.equal(stored.bookmarks[0].note, "note");
  assert.equal((await getProgress(edition)).history.length, 1);
  assert.equal((await scan("b")).editions[0].progress, null);
  assert.equal((await scan("b", portable)).editions[0].progress.position, 33);
  await scan("a", portable);
  assert.equal((await scan("b")).editions[0].progress.history.length, 1);
  assert.equal((await scanDirectory(root)).length, 1);
  assert.throws(() => validateRelativePath(".DOWLIT/x"));
});
test("independent offline progress survives as alternatives until explicit resolution", async (t) => {
  const { root, scan, connect } = fixture(t);
  connect("a");
  connect("b");
  await seed(root, "book/1.mp3", "original");
  const a = (await scan("a", portable)).editions[0];
  await save(a, 70);
  const b = (await scan("b", portable)).editions[0];
  assert.equal(b.progress.position, 70);
  await save(a, 75);
  const report = await save(b, 150);
  assert.deepEqual(
    report.conflicts.map((p) => p.position),
    [75],
  );
  assert.equal((await getProgress(b)).position, 150);
  assert.equal((await save(b, 75, true)).conflicts.length, 0);
  const a2 = (await scan("a")).editions[0];
  assert.equal(a2.progress.position, 75);
  assert.equal(a2.conflicts.length, 0);
  const all = await listEditions();
  assert.equal(all.length, 2);
});
test("disconnected volume keeps dirty progress in browser and retries on scan", async (t) => {
  const { root, scan, connect } = fixture(t);
  connect("a");
  connect("b");
  await seed(root, "book/1.mp3", "original");
  const a = (await scan("a", portable)).editions[0];
  root.permission = "denied";
  assert.match((await save(a, 103)).warning, /Chrome/);
  assert.equal((await getProgress(a)).position, 103);
  root.permission = "granted";
  await scan("a");
  assert.equal((await scan("b", portable)).editions[0].progress.position, 103);
});
test("unknown schema or unsafe path never overwritten", async (t) => {
  const { root, scan, connect } = fixture(t);
  connect("a");
  await seed(root, "1.mp3", "test");
  for (const content of [
    JSON.stringify({ schema: 12 }),
    JSON.stringify({
      schema: 1,
      revision: crypto.randomUUID(),
      libraryId: crypto.randomUUID(),
      files: [{ path: "../x" }],
    }),
  ]) {
    await seed(root, ".dowlit/catalog.json", content);
    const result = await scan("a", portable);
    assert.ok(result.warning);
    assert.ok((await save(result.editions[0], 70)).warning);
    assert.equal(await read(root, ".dowlit/catalog.json"), content);
  }
});
test("renamed tracks stay identifiable through a missing scan and transfer", async (t) => {
  const { root, scan, connect } = fixture(t);
  connect("a");
  connect("b");
  await seed(root, "Book/1.mp3", "one");
  await seed(root, "Book/2.mp3", "two");
  const first = (await scan("a", portable)).editions[0];
  await save(first, 30);
  const dir = await root.getDirectoryHandle("Book");
  await dir.removeEntry("1.mp3");
  const partial = (await scan("a")).editions[0];
  assert.equal(partial.missingTracks[0].name, "1.mp3");
  await seed(root, "Book/one.mp3", "one");
  const moved = (await scan("b", portable)).editions[0];
  assert.equal(
    moved.tracks.find((t) => t.id === moved.progress.trackId).name,
    "one.mp3",
  );
  assert.equal(moved.progress.position, 30);
});
test("bitrate labels separate two versions sharing a local folder", async () => {
  const root = new MemoryDirectoryHandle();
  for (const track of [1, 2])
    for (const rate of [64, 128]) {
      await seed(root, "Book/" + track + " (" + rate + " kbps).mp3", "sample");
    }
  const { editions } = await buildIndex(root, await scanDirectory(root));
  assert.equal(editions.length, 2);
  assert.equal(editions[0].bookId, editions[1].bookId);
  assert.notEqual(editions[0].version, editions[1].version);
});

test("failed first catalog or audio progress write leaves the browser state retryable", async (t) => {
  const { root, scan, connect } = fixture(t);
  connect("a");
  connect("b");
  await seed(root, "01.mp3", "chapter");
  const dir = await root.getDirectoryHandle(".dowlit", { create: true });
  function failOnce(folder) {
    const get = folder.getFileHandle.bind(folder);
    return t.mock.method(folder, "getFileHandle", async (name, options) => {
      const file = await get(name, options);
      if (options?.create) file.failWrite = true;
      return file;
    });
  }
  const failedCatalog = failOnce(dir);
  assert.ok((await scan("a", portable)).warning);
  failedCatalog.mock.restore();
  assert.deepEqual(await paths(root), ["01.mp3"]);
  const result = await scan("a");
  assert.equal(result.warning, undefined);
  const edition = result.editions[0];
  const p = await (
    await dir.getDirectoryHandle("progress", { create: true })
  ).getDirectoryHandle(edition.id, { create: true });
  const failedSave = failOnce(p);
  assert.ok((await save(edition, 42)).warning);
  failedSave.mock.restore();
  assert.deepEqual(await paths(p), []);
  assert.equal((await getProgress(edition)).position, 42);
  assert.equal((await scan("a")).warning, undefined);
  assert.equal((await scan("b", portable)).editions[0].progress.position, 42);
});

test("a swapped catalog cannot receive new reading or listening data before rescan", async (t) => {
  const { root, scan, connect, meta } = fixture(t);
  connect("a");
  await seed(root, "01.mp3", "chapter");
  await seed(root, "Novel.txt", "book");
  const edition = (await scan("a", portable)).editions[0];
  const path = ".dowlit/catalog.json";
  const original = JSON.parse(await read(root, path));
  await seed(
    root,
    path,
    JSON.stringify({ ...original, libraryId: crypto.randomUUID() }),
  );
  assert.ok((await save(edition, 12)).warning);
  const { saveReading } = await import("../src/reader-store.js");
  const result = await saveReading("a", root, "Novel.txt", {
    title: "Novel",
    updatedAt: 42,
    index: 2,
    offset: 0,
    progress: 0.2,
    bookmarks: [],
    history: [40],
  });
  assert.ok(result.warning);
  assert.equal((await getProgress(edition)).position, 12);
  assert.equal(meta.get("reading:a:Novel.txt").index, 2);
  assert.deepEqual(
    (await paths(root)).filter((x) => x.startsWith(".dowlit/")),
    [path],
  );
});

const audioBytes = Uint8Array.of(255, 251, 144, 0, ...new Uint8Array(512));
const tagged = (fields) =>
  writeMetadata(audioBytes, fields, { filename: "chapter.mp3" });

test("explicit batch edits preserve changed-size chapters across an intervening scan and portable transfer", async (t) => {
  const { root, connect, scan, downloads } = fixture(t);
  connect("a");
  connect("b");
  const old = "Книга [44]";
  await seed(
    root,
    old + "/book.json",
    JSON.stringify({ title: "До", id: 44, authors: ["Автор"] }),
  );
  for (const name of ["01", "02"]) {
    const localPath = old + "/" + name + ".mp3";
    await seed(root, localPath, audioBytes);
    downloads.push({
      localPath,
      localRootId: "a",
      bookId: "44",
      fileKey: "chapter-" + name,
      presence: "present",
    });
  }
  const [original] = (await scan("a", portable)).editions;
  await save(original, 11);
  const prior = original.tracks[0];
  const moves = [];
  for (const [i, track] of original.tracks.entries()) {
    const to = "Новое [777]/" + (i + 1) + ".mp3";
    await seed(
      root,
      to,
      await tagged({
        title: "Трек " + i,
        track: 2 - i + "/2",
        album: "После",
        artist: "Актёр",
        albumArtist: "Новый автор",
      }),
    );
    await (await root.getDirectoryHandle(old)).removeEntry(track.name);
    moves.push({ from: track.path, to });
  }
  downloads.length = 0;
  // A background scan may have already registered the destinations with other IDs.
  await scan("a");
  const { editions, warning } = await scan("a", undefined, moves);
  assert.equal(warning, undefined);
  assert.equal(editions.length, 1);
  const copied = await scan("b", portable);
  assert.equal(copied.warning, undefined);
  for (const [book] of [editions, copied.editions]) {
    assert.equal(book.title, "После");
    assert.equal(book.author, "Новый автор");
    assert.equal(book.id, original.id);
    assert.equal(book.bookId, "44");
    assert.deepEqual(
      book.tracks.map((t) => t.title),
      ["Трек 1", "Трек 0"],
    );
    assert.equal(book.tracks[1].id, prior.id);
    assert.notEqual(book.tracks[1].size, prior.size);
    assert.equal(book.progress.position, 11);
    assert.equal(book.progress.trackId, prior.id);
    assert.equal(book.progress.bookmarks[0].trackId, prior.id);
    assert.equal(book.progress.history[0].events[0].trackId, prior.id);
    assert.deepEqual(book.progress.coverage[prior.id], [[0, 8]]);
  }
  const catalog = JSON.parse(await read(root, ".dowlit/catalog.json"));
  assert.equal(
    catalog.files.find((f) => f.trackId === prior.id).fileKey,
    "chapter-01",
  );
  assert.equal(catalog.absent.length, 0);
});

test("editing tags in place invalidates equal-length equal-timestamp tag and sample caches", async (t) => {
  const { root, connect, scan } = fixture(t);
  connect("a");
  connect("b");
  const path = "01.mp3";
  const handle = await seed(
    root,
    path,
    await tagged({ album: "Old", title: "Before" }),
  );
  const [original] = (await scan("a", portable)).editions;
  const oldHash = JSON.parse(await read(root, ".dowlit/catalog.json")).files[0]
    .sample;
  await save(original, 7);
  const replacement = await tagged({ album: "New", title: "Update" });
  assert.equal(replacement.size, handle.data.size);
  handle.data = replacement;
  const [edited] = (await scan("a", undefined, [{ from: path, to: path }]))
    .editions;
  assert.equal(edited.id, original.id);
  assert.equal(edited.title, "New");
  assert.equal(edited.tracks[0].title, "Update");
  assert.equal(edited.progress.position, 7);
  const snapshot = JSON.parse(await read(root, ".dowlit/catalog.json"))
    .files[0];
  assert.notEqual(snapshot.sample, oldHash);
  assert.equal(snapshot.tags.album, "New");
  const [remote] = (await scan("b", portable)).editions;
  assert.equal(remote.title, "New");
  assert.equal(remote.progress.trackId, edited.tracks[0].id);
});

test("new filename numbering takes effect after confirmed renames without changing chapter identities", async (t) => {
  const { root, connect, scan } = fixture(t);
  connect("a");
  await seed(root, "01.mp3", "first");
  await seed(root, "02.mp3", "second");
  const [original] = (await scan("a")).editions;
  await save(original, 18);
  await root.removeEntry("01.mp3");
  await seed(root, "03.mp3", "first");
  const [updated] = (
    await scan("a", undefined, [{ from: "01.mp3", to: "03.mp3" }])
  ).editions;
  assert.deepEqual(
    updated.tracks.map((t) => t.path),
    ["02.mp3", "03.mp3"],
  );
  assert.equal(updated.progress.trackId, updated.tracks[1].id);
  assert.equal(updated.progress.position, 18);
});

test("reusing a folder after moving the original audiobook does not attach new tracks to its progress", async (t) => {
  const { root, connect, scan } = fixture(t);
  connect("a");
  await seed(root, "Queue/01.mp3", "first");
  const [original] = (await scan("a")).editions;
  await save(original, 21);
  await (await root.getDirectoryHandle("Queue")).removeEntry("01.mp3");
  await seed(root, "Finished/01.mp3", "first");
  await scan("a", undefined, [{ from: "Queue/01.mp3", to: "Finished/01.mp3" }]);
  await seed(root, "Queue/01.mp3", "a different story");
  await seed(root, "Queue/02.mp3", "the next chapter");
  const { editions } = await scan("a");
  assert.equal(editions.length, 2);
  const first = editions.find((b) => b.id === original.id),
    second = editions.find((b) => b.id !== original.id);
  assert.deepEqual(
    first.tracks.map((t) => t.path),
    ["Finished/01.mp3"],
  );
  assert.equal(first.progress.position, 21);
  assert.equal(second.progress, null);
  assert.equal(second.tracks.length, 2);
  assert.notEqual(first.bookId, second.bookId);
});

test("zero track introductions and legacy composer search survive a portable transfer without a false reader credit", async (t) => {
  const { root, scan, connect } = fixture(t);
  connect("a");
  connect("b");
  await seed(
    root,
    "Book/1.mp3",
    await tagged({
      album: "Зима",
      title: "Основная часть",
      track: "1",
      composer: "Александров",
    }),
  );
  await seed(
    root,
    "Book/intro.mp3",
    await tagged({
      album: "Зима",
      title: "Авторское предисловие",
      track: "0",
      composer: "Александров",
    }),
  );
  for (const id of ["a", "b"]) {
    const [edition] = (await scan(id, portable)).editions;
    assert.equal(edition.narrator, "");
    assert.equal(edition.tracks[0].narrator, "");
    assert.equal(edition.tracks[0].name, "intro.mp3");
    assert.match(edition.searchTags, /Александров/);
  }
});
