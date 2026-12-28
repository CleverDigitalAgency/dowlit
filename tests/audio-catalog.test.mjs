import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.js";
import { scanDirectory, validateRelativePath } from "../src/local-files.js";
import { buildIndex, groupTracks } from "../src/audio-index.js";
import { writeMetadata } from "../src/metadata.js";
import {
  getCatalogStatus,
  getProgress,
  indexLibrary,
  listEditions,
  regroupAudio,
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
test("legacy system tracks do not reappear in a new profile or steal a real missing chapter's position", async (t) => {
  const { root, scan, connect, meta } = fixture(t);
  connect("old");
  await seed(root, "Book/01.mp3", "one");
  await seed(root, "Book/02.mp3", "two");
  await seed(root, "Book/._02.mp3", "metadata");
  const [edition] = (await scan("old")).editions;
  const id = edition.tracks[1].id;
  const path = ".dowlit/catalog.json";
  const catalog = JSON.parse(await read(root, path));
  const ghost = {
    ...catalog.files[1],
    path: "Book/._02.mp3",
    trackId: "a".repeat(64),
  };
  catalog.files.push(ghost);
  await seed(root, path, JSON.stringify(catalog));
  const stale = meta.get("audio-index:old");
  stale.files.push(ghost);
  const shadow = { id: ghost.trackId, path: ghost.path };
  stale.editions[0].tracks.unshift(shadow);
  await saveProgress(
    edition,
    {
      ...state(edition, 19),
      trackId: shadow.id,
    },
    { flush: true },
  );
  const [preview] = await listEditions({ rootId: "old" });
  assert.equal(preview.tracks.length, 2);
  assert.equal(preview.progress.trackId, id);
  assert.equal(preview.progress.position, 0);

  meta.clear();
  connect("fresh");
  for (let i = 0; i < 2; i++) {
    const [recovered] = (await scan("fresh")).editions;
    assert.equal(recovered.tracks.length, 2);
    assert.equal(recovered.progress.trackId, id);
    assert.equal(recovered.progress.position, 0);
    assert.equal(recovered.progress.bookmarks[0].note, "note");
    assert.equal(recovered.progress.history.length, 1);
    assert.equal(recovered.missingTracks, undefined);
  }
  assert.equal(await read(root, ghost.path), "metadata");
  const refreshed = JSON.parse(await read(root, path));
  assert.deepEqual(refreshed.absent, []);
  assert.equal(refreshed.files.length, 2);
  connect("next");
  const [next] = (await scan("next")).editions;
  assert.equal(next.progress.trackId, id);
  assert.equal(next.progress.position, 0);
  const [real] = await listEditions({ rootId: "fresh" });
  await save(real, 42);
  await (await root.getDirectoryHandle("Book")).removeEntry("01.mp3");
  const [missing] = (await scan("fresh")).editions;
  assert.deepEqual(missing.missingTracks, [
    { id: real.tracks[0].id, name: "01.mp3" },
  ]);
  assert.equal(missing.progress.trackId, real.tracks[0].id);
  assert.equal(missing.progress.position, 42);
});

test("first scan saves positions, bookmarks and listening history for a new profile without setup", async (t) => {
  const { root, scan, connect, meta } = fixture(t);
  connect("a");
  await seed(root, "Book/01.mp3", "one");
  assert.deepEqual((await getCatalogStatus("a")).options, portable);
  const result = await scan("a");
  assert.deepEqual(result.options, portable);
  const [edition] = result.editions;
  assert.equal((await save(edition, 12)).written, true);
  meta.clear();
  connect("new");
  const restored = await scan("new");
  assert.equal(restored.warning, undefined);
  assert.equal(restored.needsScan, false);
  const [book] = restored.editions;
  assert.equal(book.id, edition.id);
  assert.equal(book.progress.position, 12);
  assert.equal(book.progress.speed, 1.25);
  assert.equal(book.progress.bookmarks[0].note, "note");
  assert.equal(book.progress.history[0].events[0].to, 8);
  assert.equal(book.progress.completions[0], 12000);
  assert.deepEqual(book.progress.coverage[book.tracks[0].id], [[0, 8]]);
});

test("a restored profile sets the first catalog ID and can keep history private", async (t) => {
  const { root, scan, connect, meta } = fixture(t);
  const libraryId = crypto.randomUUID();
  connect("a");
  meta.set("profile:a", { libraryId, history: false });
  await seed(root, "01.mp3", "audio");
  const options = { portable: true, history: false };
  assert.deepEqual((await getCatalogStatus("a")).options, options);
  const result = await scan("a");
  assert.deepEqual(result.options, options);
  assert.equal(
    JSON.parse(await read(root, ".dowlit/catalog.json")).libraryId,
    libraryId,
  );
  await save(result.editions[0], 42);
  connect("b");
  const restored = (await scan("b")).editions[0].progress;
  assert.equal(restored.position, 42);
  assert.equal(restored.history, undefined);
  assert.deepEqual((await scan("a", portable)).options, portable);
});

test("swapping a restored folder before the first catalog scan blocks writes even on retry", async (t) => {
  const { root, scan, connect, meta } = fixture(t);
  connect("a");
  await seed(root, "book/01.mp3", "one");
  await scan("a");
  const original = await read(root, ".dowlit/catalog.json");
  meta.clear();
  connect("b");
  meta.set("profile:b", { libraryId: crypto.randomUUID() });
  await seed(root, "book/02.mp3", "two");
  for (let i = 0; i < 2; i++) {
    const result = await scan("b");
    assert.equal(result.blocked, true);
    assert.ok((await save(result.editions[0], 17)).warning);
    assert.equal(await read(root, ".dowlit/catalog.json"), original);
    assert.equal(
      (await paths(root)).some((path) => path.startsWith(".dowlit/progress/")),
      false,
    );
  }
});

test("legacy browser-only positions migrate on scan and a subsequent opt-out survives upgrades", async (t) => {
  const { root, scan, connect, meta } = fixture(t);
  connect("old");
  const disabled = { portable: false, history: false };
  await seed(root, "Book/01.mp3", "one");
  const [edition] = (await scan("old", disabled)).editions;
  assert.equal((await save(edition, 42)).written, false);
  assert.deepEqual((await scan("old")).options, disabled);
  assert.deepEqual(await paths(root), ["Book/01.mp3"]);
  delete meta.get("audio-config:old").portabilityVersion;
  assert.equal((await getCatalogStatus("old")).needsScan, true);
  assert.deepEqual((await scan("old")).options, portable);
  connect("new");
  const restored = (await scan("new")).editions[0].progress;
  assert.equal(restored.position, 42);
  assert.equal(restored.history[0].events[0].to, 8);
  assert.equal(restored.bookmarks[0].note, "note");
  await scan("old", disabled);
  // The legacy format retained a revision after disabling an enabled folder.
  delete meta.get("audio-config:old").portabilityVersion;
  assert.equal((await getCatalogStatus("old")).needsScan, false);
  assert.deepEqual((await scan("old")).options, disabled);
  assert.equal((await save(edition, 56)).written, false);
  assert.equal((await scan("new")).editions[0].progress.position, 42);
});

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
  const { editions } = await scan("a", { portable: false });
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
  const privateScan = await scan("b", { portable: false });
  assert.equal(privateScan.editions[0].progress, null);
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

test("a tagged move between NFC and NFD paths keeps progress, chapters and download links across profiles", async (t) => {
  const { root, scan, connect, downloads } = fixture(t);
  connect("a");
  const from = "Первый трек.mp3";
  const to = "Семён/001 — Пролог.mp3";
  const physical = to.normalize("NFD");
  await seed(root, from.normalize("NFD"), audioBytes);
  const [original] = (await scan("a")).editions;
  await save(original, 37);
  await root.removeEntry(from.normalize("NFD"));
  await seed(root, physical, await tagged({ title: "Пролог" }));
  await seed(root, "Семён/book.json".normalize("NFD"), '{"id":42}');
  for (const localPath of [to, "Семён/book.json"])
    downloads.push({
      localRootId: "a",
      localPath,
      bookId: "42",
      fileKey: localPath === to ? "chapter" : "metadata",
      presence: "present",
    });
  const after = await scan("a", portable, [{ from, to }]);
  connect("b");
  for (const result of [after, await scan("b")]) {
    assert.equal(result.editions.length, 1);
    const [edition] = result.editions;
    assert.equal(edition.id, original.id);
    assert.equal(edition.tracks[0].path, physical);
    assert.equal(edition.tracks[0].id, original.tracks[0].id);
    assert.equal(edition.progress.position, 37);
    assert.equal(edition.progress.bookmarks[0].trackId, original.tracks[0].id);
    assert.equal(
      edition.progress.history[0].events[0].trackId,
      original.tracks[0].id,
    );
    assert.equal(edition.missingTracks, undefined);
  }
  const catalog = JSON.parse(await read(root, ".dowlit/catalog.json"));
  assert.deepEqual(catalog.absent, []);
  assert.deepEqual(catalog.files.map((f) => f.fileKey).sort(), [
    "chapter",
    "metadata",
  ]);
  assert.equal(downloads[0].localPath, to);
});

test("old Mac aliases for one book.json retain its download key under the enumerated spelling", async (t) => {
  const root = new MemoryDirectoryHandle();
  const target = "Мой дом/book.json";
  const actual = target.normalize("NFD");
  const metadata = await seed(root, actual, '{"id":22}');
  await seed(root, actual.replace("book.json", "cover.jpg"), "art");
  const rows = await scanDirectory(root);
  const same = t.mock.fn(async (other) => other === metadata);
  const lookup = root.getDirectoryHandle.bind(root);
  t.mock.method(root, "getDirectoryHandle", async (name) =>
    name === "Мой дом"
      ? {
          getFileHandle: async () => ({
            getFile: () => metadata.getFile(),
            isSameEntry: same,
          }),
        }
      : lookup(name),
  );
  const stale = {
    kind: "asset",
    extension: "json",
    path: target,
    bookId: "22",
    fileKey: "metadata",
    size: (await metadata.getFile()).size,
  };
  const exact = { ...stale, path: actual, fileKey: "" };
  const scan = async (previous) => {
    const { files } = await buildIndex(root, rows, { previous });
    const manifests = files.filter((f) => f.extension === "json");
    assert.deepEqual(
      manifests.map((f) => [f.path, f.fileKey]),
      [[actual, "metadata"]],
    );
    return files;
  };
  const repaired = await scan([exact, stale]);
  assert.equal(same.mock.callCount(), 1);
  await scan(repaired);
  assert.equal(same.mock.callCount(), 1);
  await scan([stale, exact]);
});

test("a distinct book.json in an otherwise empty folder is not merged by Unicode spelling", async () => {
  const root = new MemoryDirectoryHandle();
  const one = "Мой дом/book.json";
  const two = one.normalize("NFD");
  for (const name of [one, two]) await seed(root, name, "{}");
  await seed(root, two.replace("book.json", "chapter.txt"), "text");
  const rows = await scanDirectory(root);
  assert.equal(rows.length, 1);
  const saved = [one, two].map((localPath, i) => ({
    localPath,
    fileKey: "metadata-" + i,
  }));
  const { files } = await buildIndex(root, rows, { saved });
  assert.deepEqual(
    files.filter((f) => f.extension === "json").map((f) => [f.path, f.fileKey]),
    [
      [one, "metadata-0"],
      [two, "metadata-1"],
    ],
  );
});

test("an isolated book.json follows the resolved physical name even without visible rows", async (t) => {
  const root = new MemoryDirectoryHandle();
  const path = "Мой дом/book.json";
  const actual = path.normalize("NFD");
  const handle = await seed(root, actual, "{}");
  const lookup = root.getDirectoryHandle.bind(root);
  t.mock.method(root, "getDirectoryHandle", (name) =>
    lookup(name.normalize("NFD")),
  );
  root.resolve = async (file) => (file === handle ? actual.split("/") : null);
  const rows = await scanDirectory(root);
  assert.equal(rows.length, 0);
  const { files } = await buildIndex(root, rows, {
    previous: [{ path: actual, kind: "asset", size: 2 }],
    saved: [{ localPath: path, fileKey: "metadata" }],
  });
  assert.deepEqual(
    files.map((f) => [f.path, f.fileKey]),
    [[actual, "metadata"]],
  );
});

test("canonical spellings keep identical tracks distinct after copying a library", async () => {
  const root = new MemoryDirectoryHandle();
  const names = ["Первый.mp3", "Второй.mp3"];
  for (const name of names) await seed(root, name.normalize("NFD"), audioBytes);
  const initial = await buildIndex(root, await scanDirectory(root));
  const copy = new MemoryDirectoryHandle();
  for (const name of names) await seed(copy, name, audioBytes);
  const updated = await buildIndex(copy, await scanDirectory(copy), {
    previous: initial.files,
  });
  assert.deepEqual(updated.absent, []);
  for (const file of updated.files)
    assert.equal(
      file.trackId,
      initial.files.find((f) => f.path === file.path.normalize("NFD")).trackId,
    );
});

test("exact paths take priority and ambiguous Unicode variants never share a chapter or saved download", async () => {
  const root = new MemoryDirectoryHandle();
  const nfc = "Мой трёхтомник.mp3";
  const nfd = nfc.normalize("NFD");
  const mixed = nfc.replace("ё", "ё".normalize("NFD"));
  await seed(root, "old.mp3", audioBytes);
  const original = await buildIndex(root, await scanDirectory(root));
  await root.removeEntry("old.mp3");
  for (const path of [nfc, nfd]) await seed(root, path, "new tags");
  const rows = await scanDirectory(root);
  const ambiguous = await buildIndex(root, rows, {
    previous: original.files,
    renames: [{ from: "old.mp3", to: mixed }],
    saved: [{ localPath: mixed, fileKey: "unknown" }],
  });
  assert.equal(ambiguous.absent[0].trackId, original.files[0].trackId);
  assert.ok(ambiguous.files.every((f) => !f.fileKey));
  const exact = await buildIndex(root, rows, {
    previous: original.files,
    renames: [{ from: "old.mp3", to: nfd }],
    saved: [{ localPath: nfd, fileKey: "exact" }],
  });
  const found = exact.files.find((f) => f.path === nfd);
  const other = exact.files.find((f) => f.path === nfc);
  assert.equal(found.fileKey, "exact");
  assert.equal(found.trackId, original.files[0].trackId);
  assert.notEqual(other.trackId, found.trackId);
  assert.equal(other.fileKey, "");
  const single = await buildIndex(
    root,
    rows.filter((r) => r.path === nfd),
    {
      previous: exact.files,
      saved: [
        { localPath: nfd, fileKey: "exact" },
        { localPath: nfc, fileKey: "different" },
      ],
    },
  );
  assert.equal(single.files[0].fileKey, "exact");
  assert.equal(single.files[0].trackId, found.trackId);
  assert.equal(single.absent[0].trackId, other.trackId);
});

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

const picks = (books) =>
  books.flatMap((e) => e.tracks.map((t) => ({ ...t, editionId: e.id })));

test("manual groups carry positions, journals and bookmarks through rename, transfer and split", async (t) => {
  const { root, scan, connect } = fixture(t);
  connect("a");
  connect("b");
  await seed(root, "Море/01.mp3", "first");
  await seed(root, "Море/02.mp3", "second");
  await seed(root, "Горы/03.mp3", "third");
  const before = (await scan("a", portable)).editions;
  const sea = before.find((e) => e.title === "Море"),
    hills = before.find((e) => e !== sea);
  const [first, second] = sea.tracks;
  const left = {
    ...state(sea, 9),
    updatedAt: 123456,
    order: [second.id, first.id],
  };
  left.bookmarks.push({
    id: "mark",
    trackId: second.id,
    position: 3,
    note: "Глава",
    createdAt: 12345,
  });
  left.history[0].events.push({
    kind: "listen",
    trackId: second.id,
    from: 0,
    to: 12,
  });
  await saveProgress(sea, left, { flush: true });
  await saveProgress(
    hills,
    { ...state(hills, 20), updatedAt: 123999 },
    { flush: true },
  );
  await regroupAudio("a", picks(before), { mode: "named", title: "Места" });
  const {
    editions: [merged],
  } = await scan("a");
  assert.equal(merged.title, "Места");
  assert.equal(merged.tracks.length, 3);
  assert.equal(merged.progress.position, 20);
  assert.equal(merged.progress.trackId, hills.tracks[0].id);
  assert.deepEqual(merged.progress.order, [second.id, first.id]);
  assert.ok(
    merged.progress.bookmarks.some(
      (b) => b.position === 9 && b.trackId === first.id,
    ),
  );
  assert.deepEqual(merged.progress.coverage[first.id], [[0, 8]]);
  assert.equal(merged.progress.history.flatMap((s) => s.events).length, 3);
  const to = "Урал [123]/09.mp3";
  await (await root.getDirectoryHandle("Море")).removeEntry("01.mp3");
  await seed(root, to, "first");
  await seed(root, "Море/05.mp3", "a new ungrouped track");
  const moved = await scan("a", undefined, [
    { from: first.path, to, external: true },
  ]);
  assert.equal(moved.editions.length, 2);
  const book = moved.editions.find((e) => e.id === merged.id);
  assert.equal(book.title, "Места");
  assert.equal(book.tracks[0].path, to);
  assert.equal(book.tracks[0].id, first.id);
  assert.equal(await read(root, to), "first");
  assert.equal(await read(root, second.path), "second");
  const copy = (await scan("b", portable)).editions.find(
    (e) => e.id === book.id,
  );
  assert.equal(copy.title, book.title);
  assert.equal(copy.progress.position, 20);
  await regroupAudio("b", picks([copy]), { mode: "files" });
  const divided = (await scan("b")).editions;
  assert.equal(divided.length, 4);
  const one = divided.find((e) => e.tracks[0].id === first.id);
  const two = divided.find((e) => e.tracks[0].id === second.id);
  assert.ok(one.progress.bookmarks.every((b) => b.trackId === first.id));
  assert.equal(two.progress.bookmarks.length, 1);
  assert.equal(two.progress.bookmarks[0].note, "Глава");
  assert.equal(two.progress.history[0].events.length, 1);
  assert.equal(two.progress.history[0].events[0].trackId, second.id);
  assert.equal(two.progress.position, 12);
  assert.equal(
    divided.find((e) => e.tracks[0].id === hills.tracks[0].id).progress
      .position,
    20,
  );
});

test("extract selected tracks preserving the rest, reject stale and linked selections", async (t) => {
  const { root, scan, connect } = fixture(t);
  connect("a");
  for (const path of [
    "Шум/01.mp3",
    "Шум/02.mp3",
    "Шум/03.mp3",
    "Книга [22]/04.mp3",
  ])
    await seed(root, path, path);
  const before = (await scan("a")).editions;
  const book = before.find((e) => e.title === "Шум");
  await save(book, 37);
  const all = picks(before);
  assert.equal(groupTracks(all, "folders", "", "").length, 2);
  await assert.rejects(regroupAudio("a", all, { mode: "folders" }), /ЛитРес/);
  assert.equal((await listEditions({ rootId: "a" })).length, 2);
  const subset = picks([book]).slice(1);
  await regroupAudio("a", subset, { mode: "named", title: "Тишина" });
  await assert.rejects(
    regroupAudio("a", subset, { mode: "files" }),
    /изменился/,
  );
  const result = (await scan("a")).editions;
  assert.equal(result.length, 3);
  assert.equal(result.find((e) => e.title === "Шум").progress.position, 37);
  assert.equal(result.find((e) => e.title === "Тишина").tracks.length, 2);
  const prior = picks(result.filter((e) => e.title === "Тишина"));
  await seed(root, prior[0].path, "replacement");
  await assert.rejects(
    regroupAudio("a", prior, { mode: "files" }),
    /Аудиофайл изменился/,
  );
  assert.equal((await listEditions({ rootId: "a" })).length, 3);
});

test("full-file fingerprints distinguish replacements from edits and prevent ambiguous duplicate moves", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(root, "Книга/01.mp3", "sound");
  const rows = await scanDirectory(root);
  rows[0].localId = "initial";
  rows[0].fingerprint = "first";
  const initial = await buildIndex(root, rows);
  assert.equal(initial.editions[0].tracks[0].localId, "initial");
  assert.ok(!("localId" in initial.files[0]));
  rows[0].localId = "other";
  rows[0].fingerprint = "second";
  const changed = await buildIndex(root, rows, { previous: initial.files });
  assert.notEqual(changed.editions[0].id, initial.editions[0].id);
  assert.notEqual(changed.files[0].trackId, initial.files[0].trackId);
  const tagged = await buildIndex(root, rows, {
    previous: initial.files,
    renames: [{ from: rows[0].path, to: rows[0].path }],
  });
  assert.equal(tagged.editions[0].id, initial.editions[0].id);
  await seed(root, "Копия/01.mp3", "sound");
  const both = await buildIndex(root, await scanDirectory(root));
  await (await root.getDirectoryHandle("Книга")).removeEntry("01.mp3");
  await seed(root, "Книга/02.mp3", "sound");
  const after = await buildIndex(root, await scanDirectory(root), {
    previous: both.files,
  });
  assert.notEqual(
    after.files.find((f) => f.path === "Книга/02.mp3").trackId,
    both.files.find((f) => f.path === "Книга/01.mp3").trackId,
  );
});

test("displaced recordings recover their manual groups after a different file claims the same path", async (t) => {
  const { root, connect } = fixture(t);
  connect("a");
  const scan = async (ids) => {
    const rows = await scanDirectory(root);
    for (const r of rows) {
      r.localId = ids[r.path];
      r.fingerprint = "content-" + r.localId;
    }
    return (await indexLibrary("a", rows, { options: portable })).editions;
  };
  await seed(root, "old.mp3", "first");
  const [initial] = await scan({ "old.mp3": "first" });
  await regroupAudio("a", picks([initial]), {
    mode: "named",
    title: "Книга с закладкой",
  });
  await save(initial, 31);
  await seed(root, "old.mp3", "second");
  const [replacement] = await scan({ "old.mp3": "second" });
  assert.equal(replacement.progress, null);
  assert.notEqual(replacement.id, initial.id);
  await seed(root, "new.mp3", "first");
  const ready = await scan({ "old.mp3": "second", "new.mp3": "first" });
  const original = ready.find((book) => book.id === initial.id);
  assert.equal(original.title, "Книга с закладкой");
  assert.equal(original.tracks[0].path, "new.mp3");
  assert.equal(original.progress.position, 31);
  assert.equal(original.progress.bookmarks[0].trackId, original.tracks[0].id);
  assert.equal(ready.find((book) => book.id === replacement.id).progress, null);
  assert.equal(
    JSON.parse(await read(root, ".dowlit/catalog.json")).unavailable,
    undefined,
  );
});

test("a second tab scanning an in-place tag edit cannot leave a phantom missing chapter", async (t) => {
  const { root, connect } = fixture(t);
  connect("a");
  const path = "Роман/01.mp3";
  const scan = async (localId, renames) => {
    const rows = await scanDirectory(root);
    for (const row of rows) {
      row.localId = row.path === path ? localId : "chapter2";
      row.fingerprint = "payload-" + row.size;
    }
    return (await indexLibrary("a", rows, { renames })).editions[0];
  };
  await seed(root, path, "one");
  await seed(root, "Роман/02.mp3", "second");
  const original = await scan("chapter1");
  await save(original, 8);
  await seed(root, path, "the same chapter with tags");
  await scan("provisional");
  const fixed = await scan("chapter1", [
    { from: path, to: path, localId: "chapter1" },
  ]);
  assert.equal(fixed.id, original.id);
  assert.equal(fixed.tracks[0].id, original.tracks[0].id);
  assert.equal(fixed.progress.position, 8);
  assert.equal(fixed.missingTracks, undefined);
});
