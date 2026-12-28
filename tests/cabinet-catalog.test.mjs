import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.js";
import { listEditions, saveProgress } from "../src/audio-catalog.js";
import { saveReading } from "../src/reader-store.js";
import { matchingBooks } from "../src/cabinet-shelves.js";
import { writeMetadata } from "../src/metadata.js";
import {
  loadCabinet,
  coverFor,
  coverForEdition,
  indexFolder,
} from "../src/cabinet-catalog.js";
import { scanDirectory } from "../src/local-files.js";
import { MemoryDirectoryHandle, seed } from "./helpers/memory-fs.mjs";

function fixture(t) {
  const root = new MemoryDirectoryHandle("Books");
  const meta = new Map([["library-root:one", { rootId: "one", handle: root }]]);
  const links = [],
    books = new Map(),
    scans = [];
  const fake = {
    get: async (store, key) => (store === "books" ? books : meta).get(key),
    put: async (_, row) => meta.set(row.key, structuredClone(row)),
    putMany: async (_, rows) =>
      rows.forEach((r) => meta.set(r.key, structuredClone(r))),
    all: async (store) => (store === "files" ? links : []),
    prefix: async (_, key) =>
      [...meta.entries()]
        .filter(([k]) => k.startsWith(key))
        .map(([, v]) => structuredClone(v)),
  };
  for (const [name, fn] of Object.entries(fake)) t.mock.method(db, name, fn);
  const prior = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      async sendMessage(request) {
        if (request.event === "readingChanged") return;
        assert.equal(request.action, "recordLocalScan");
        assert.equal(request.rootId, "one");
        assert.ok(request.files.every((f) => !f.handle));
        scans.push(request);
        meta.set("local-index:one", {
          ...request,
          scannedAt: new Date().toISOString(),
        });
        return { ok: true };
      },
    },
  };
  t.after(() => {
    if (prior) globalThis.chrome = prior;
    else delete globalThis.chrome;
  });
  return { root, meta, links, books, scans };
}

test("an old AppleDouble scan refreshes once, retaining IDs and real progress without false missing files", async (t) => {
  const { root, scans, meta } = fixture(t);
  await seed(root, "Book/01.mp3", "chapter");
  await seed(root, "Book/._01.mp3", "sidecar");
  const first = await loadCabinet("one");
  const id = first.books[0].id;
  const [edition] = await listEditions({ rootId: "one" });
  const [track] = edition.tracks;
  await saveProgress(edition, {
    trackId: track.id,
    position: 11,
    updatedAt: 123,
  });
  const ghost = "Book/._01.mp3";
  const fake = { path: ghost, name: "._01.mp3", localId: "ghost" };
  const stale = meta.get("audio-index:one");
  stale.files.push({ ...stale.files[0], ...fake, trackId: "ghost" });
  stale.editions[0].tracks.unshift({ ...track, ...fake, id: "ghost" });
  stale.editions.push({
    ...stale.editions[0],
    id: "phantom",
    tracks: [stale.editions[0].tracks[0]],
  });
  const local = meta.get("local-index:one");
  local.files.push({ ...local.files[0], ...fake });
  const identity = meta.get("file-identity:one");
  identity.files.push({ ...identity.files[0], ...fake });
  identity.missing.push({ ...fake, path: "Book/._02.mp3" });
  const cached = await listEditions({ rootId: "one" });
  assert.equal(cached.length, 1);
  assert.deepEqual(
    cached[0].tracks.map((t) => t.id),
    [track.id],
  );
  for (let i = 0; i < 2; i++) {
    const snapshot = await loadCabinet("one");
    assert.equal(snapshot.books[0].id, id);
    assert.deepEqual(snapshot.books[0].paths, [track.path]);
    assert.deepEqual(snapshot.missing, []);
    assert.equal(scans.length, 2);
  }
  const [updated] = await listEditions({ rootId: "one" });
  assert.equal(updated.progress.position, 11);
  assert.equal(updated.tracks[0].id, track.id);
  assert.equal(updated.missingTracks, undefined);
  assert.equal(meta.get("file-identity:one").files.length, 1);
  assert.equal(meta.get("audio-index:one").files.length, 1);
  assert.deepEqual(meta.get("audio-index:one").unavailable, []);
});

test("cabinet uses the real player edition and track order, keeping audio versions separate", async (t) => {
  const { root, scans } = fixture(t);
  for (const path of [
    "mp3-128/10.mp3",
    "mp3-128/2.mp3",
    "mp3-64/1.mp3",
    "cover.jpg",
  ])
    await seed(root, "Book [23]/" + path, path);
  await seed(
    root,
    "Book [23]/book.json",
    JSON.stringify({ title: "Island", authors: ["Ada"], id: 23 }),
  );
  const { books } = await loadCabinet("one");
  assert.equal(books.length, 2);
  const album = books.find((x) => x.paths.length === 2);
  assert.deepEqual(album.paths, [
    "Book [23]/mp3-128/2.mp3",
    "Book [23]/mp3-128/10.mp3",
  ]);
  assert.equal(album.author, "Ada");
  assert.equal(album.title, "Island");
  assert.equal(await (await coverFor(album)).text(), "cover.jpg");
  const edition = (await listEditions({ rootId: "one" })).find(
    (x) => x.id === album.id,
  );
  const [first, second] = edition.tracks;
  await saveProgress(edition, {
    trackId: first.id,
    position: 5,
    updatedAt: 123,
    order: [second.id, first.id],
    durations: { [first.id]: 10, [second.id]: 20 },
  });
  const [recent] = (await loadCabinet("one")).books;
  assert.equal(recent.id, album.id);
  assert.equal(recent.lastPlayed, 123);
  assert.equal(recent.progress, 25 / 30);
  assert.equal(recent.approximate, false);
  assert.deepEqual(recent.paths, [second.path, first.path]);
  assert.equal(scans.length, 1);
});

test("text variants group by book with the most recently read path preferred and unsupported archives retained", async (t) => {
  const { root, meta } = fixture(t);
  for (const path of [
    "Story [99]/epub/full.epub",
    "Story [99]/fb2/another.fb2.zip",
    "Story [99]/pdf/one.pdf",
    "Story [99]/mp3-zip/book.zip",
    "foo/story.txt",
    "foo/story.fb2",
    "other/story.txt",
    "other/story.jpg",
    "irrelevant.js",
  ])
    await seed(root, path, path);
  const entry = {
    key: "reading:one:Story [99]/fb2/another.fb2.zip",
    progress: 0.72,
    updatedAt: 169,
  };
  meta.set(entry.key, entry);
  const { books } = await loadCabinet("one");
  assert.equal(books.length, 4);
  const story = books[0];
  assert.equal(story.title, "Story");
  assert.equal(story.readable, true);
  assert.equal(story.paths.length, 3);
  assert.equal(story.extension, "fb2.zip");
  assert.equal(story.progress, 0.72);
  assert.equal(story.lastPlayed, 169);
  assert.equal(books.find((x) => x.extension === "zip").readable, false);
  assert.equal(books.find((x) => x.path.startsWith("foo/")).paths.length, 2);
  const other = books.find((x) => x.path.startsWith("other/"));
  assert.equal(other.coverPath, "other/story.jpg");
  assert.equal(await (await coverFor(other)).text(), "other/story.jpg");
});

test("cabinet uses matched download metadata without selecting a different account or folder", async (t) => {
  const { root, books, links } = fixture(t);
  await seed(root, "ebook.txt", "a");
  for (const [accountId, localRootId] of [
    ["other", "not-one"],
    ["owner", "one"],
  ]) {
    links.push({
      localPath: "ebook.txt",
      localRootId,
      bookId: "24",
      accountId,
      presence: "present",
    });
    books.set(accountId + ":24", { title: accountId, authors: ["Author"] });
  }
  const result = await loadCabinet("one");
  assert.equal(result.books[0].title, "owner");
  assert.equal(result.books[0].author, "Author");
  assert.equal(result.books[0].bookId, "24");
});

test("missing permission never prompts or shows cached entries, aborted scans never publish partial rows", async (t) => {
  const { root, scans } = fixture(t);
  await seed(root, "story.txt", "plain");
  await loadCabinet("one");
  root.permission = "prompt";
  await assert.rejects(loadCabinet("one"), { code: "FOLDER_PERMISSION" });
  assert.equal(root.permission, "prompt");
  root.permission = "granted";
  const abort = new AbortController();
  await assert.rejects(
    loadCabinet("one", {
      rescan: true,
      signal: abort.signal,
      onProgress: () => abort.abort(),
    }),
    { name: "AbortError" },
  );
  assert.equal(scans.length, 1);
  await assert.rejects(loadCabinet("missing"), /не подключена/);
});

test("rescan catches new files and handles an interrupted audio index", async (t) => {
  const { root, meta, scans } = fixture(t);
  await seed(root, "1.mp3", "start");
  await loadCabinet("one");
  await seed(root, "2.mp3", "next");
  const { books } = await loadCabinet("one", { rescan: true });
  assert.equal(books[0].paths.length, 2);
  meta.get("audio-index:one").files.pop();
  const repaired = await loadCabinet("one");
  assert.equal(repaired.books[0].id, books[0].id);
  assert.equal(scans.length, 3);
});

test("downloads completed after an earlier scan appear automatically, including metadata reconciliation", async (t) => {
  const { root, scans, links } = fixture(t);
  assert.equal((await loadCabinet("one")).books.length, 0);
  const files = [
    [
      "Story/book.json",
      "metadata",
      '{"title":"Fiction","authors":["Jane"],"id":123}',
    ],
    ["Story/Story.txt", "txt", "sample"],
  ];
  for (const [localPath, format, data] of files) {
    await seed(root, localPath, data);
    links.push({
      localRootId: "one",
      localPath,
      format,
      presence: "present",
      bookId: "123",
      accountId: "owner",
    });
  }
  const { books } = await loadCabinet("one");
  assert.equal(books.length, 1);
  assert.equal(books[0].title, "Fiction");
  assert.equal(books[0].author, "Jane");
  assert.equal(scans.length, 2);
  assert.ok(
    scans[1].files.some(
      (row) => row.path === "Story/book.json" && row.kind === "asset",
    ),
  );
  await loadCabinet("one");
  assert.equal(scans.length, 2);
});

test("a Mac cabinet scan publishes book.json once at its physical path and reuses the cache", async (t) => {
  const { root, scans, links, meta } = fixture(t);
  const sidecar = "Мой дом/book.json";
  const story = "Мой дом/story.txt";
  for (const [localPath, format, data] of [
    [sidecar, "metadata", '{"id":22}'],
    [story, "txt", "story"],
  ]) {
    await seed(root, localPath.normalize("NFD"), data);
    links.push({
      localRootId: "one",
      localPath,
      format,
      presence: "present",
      bookId: "22",
      fileKey: format,
    });
  }
  const lookup = root.getDirectoryHandle.bind(root);
  t.mock.method(root, "getDirectoryHandle", (name, options) =>
    lookup(name.normalize("NFD"), options),
  );
  links.push({ ...links[0], localPath: sidecar.normalize("NFD") });
  await loadCabinet("one");
  const manifests = (files) => files.filter((r) => r.kind === "asset");
  const actual = sidecar.normalize("NFD");
  assert.deepEqual(
    manifests(scans[0].files).map((r) => r.path),
    [actual],
  );
  const indexed = manifests(meta.get("audio-index:one").files);
  assert.deepEqual(
    indexed.map((r) => [r.path, r.fileKey]),
    [[actual, "metadata"]],
  );
  await loadCabinet("one");
  assert.equal(scans.length, 1);
});

test("cached legacy shelves publish the catalog, bookmarks and history once, then respect opt-out", async (t) => {
  const { root, scans, meta } = fixture(t);
  await seed(root, "story.txt", "plain");
  const before = await loadCabinet("one", {
    options: { portable: false, history: false },
  });
  delete meta.get("audio-config:one").portabilityVersion;
  assert.deepEqual(before.options, { portable: false, history: false });
  assert.equal(root.children.has(".dowlit"), false);
  const key = "reading:one:story.txt";
  const position = { index: 0, offset: 0.25, progress: 0.42 };
  meta.set(key, {
    key,
    ...position,
    title: "Story",
    updatedAt: 100,
    history: [88],
    bookmarks: [{ ...position, createdAt: 88 }],
  });
  const options = { portable: true, history: true };
  const enabled = await loadCabinet("one");
  assert.deepEqual(enabled.options, options);
  assert.equal(root.children.has(".dowlit"), true);
  assert.equal(enabled.warning, undefined);
  assert.equal(enabled.books[0].progress, 0.42);
  const dir = await (
    await root.getDirectoryHandle(".dowlit")
  ).getDirectoryHandle("reading");
  const stored = JSON.parse(
    await (await [...dir.children.values()][0].getFile()).text(),
  );
  assert.equal(stored.path, "story.txt");
  assert.equal(stored.progress, 0.42);
  assert.deepEqual(stored.history, [88]);
  assert.equal(stored.bookmarks.length, 1);
  assert.deepEqual((await loadCabinet("one")).options, options);
  assert.equal(scans.length, 2);
  const disabled = await loadCabinet("one", {
    options: { portable: false, history: true },
  });
  assert.deepEqual(disabled.options, { portable: false, history: false });
  assert.deepEqual((await loadCabinet("one")).options, disabled.options);
  assert.equal(scans.length, 3);
});

test("connecting a folder to an empty profile restores reading positions, bookmarks and history by default", async (t) => {
  const { root, meta } = fixture(t);
  const path = "Книги/Время.txt";
  await seed(root, path, "text");
  const first = await loadCabinet("one");
  assert.deepEqual(first.options, { portable: true, history: true });
  const position = { index: 3, offset: 0.5, progress: 0.42 };
  const record = {
    ...position,
    title: "Время",
    updatedAt: 100,
    bookmarks: [{ ...position, createdAt: 95 }],
    history: [90, 55],
  };
  const saved = await saveReading("one", root, path, record);
  assert.equal(saved.warning, undefined);
  const original = meta.get("reading:one:" + path);
  const libraryId = meta.get("audio-config:one").libraryId;
  // Simulate a fresh installation; only the user-selected handle survives.
  meta.clear();
  meta.set("library-root:one", { rootId: "one", handle: root });
  const restored = await loadCabinet("one");
  assert.equal(restored.warning, undefined);
  assert.equal(restored.books[0].progress, position.progress);
  assert.equal(meta.get("audio-config:one").libraryId, libraryId);
  const current = meta.get("reading:one:" + path);
  assert.equal(current.readingId, original.readingId);
  assert.notEqual(current.localId, original.localId);
  assert.deepEqual(current.bookmarks, record.bookmarks);
  assert.deepEqual(current.history, record.history);
});

test("interrupted first import retries audio and reader positions before using cached shelves", async (t) => {
  const { root, meta, scans } = fixture(t);
  const path = "Новелла.txt";
  await seed(root, path, "text");
  await seed(root, "История/01.mp3", "one");
  await loadCabinet("one");
  const [book] = await listEditions();
  await saveProgress(
    book,
    { trackId: book.tracks[0].id, position: 16, updatedAt: 200 },
    { flush: true },
  );
  await saveReading("one", root, path, {
    title: "Новелла",
    index: 12,
    offset: 0,
    progress: 0.44,
    updatedAt: 90,
    bookmarks: [],
    history: [76],
  });
  meta.clear();
  meta.set("library-root:one", { rootId: "one", handle: root });
  const abort = new AbortController();
  const save = meta.set.bind(meta);
  const intercept = t.mock.method(meta, "set", (key, row) => {
    if (key === "audio-config:one" && row.pendingImport) abort.abort();
    return save(key, row);
  });
  await assert.rejects(loadCabinet("one", { signal: abort.signal }), {
    name: "AbortError",
  });
  intercept.mock.restore();
  assert.ok(meta.get("audio-config:one").pendingImport);
  assert.equal(meta.has("reading:one:" + path), false);
  assert.equal((await listEditions())[0].progress, null);
  const restored = await loadCabinet("one");
  assert.equal(restored.warning, undefined);
  assert.equal((await listEditions())[0].progress.position, 16);
  assert.equal(meta.get("reading:one:" + path).index, 12);
  assert.equal(meta.get("audio-config:one").pendingImport, undefined);
  await loadCabinet("one");
  assert.equal(scans.length, 3);
});

test("a text-only extraction updates the portable catalog even when the local scan was already published", async (t) => {
  const { root, meta, scans } = fixture(t);
  const archive = "paper.zip",
    path = "extracted/story.txt";
  await seed(root, archive, "zip");
  await loadCabinet("one", { options: { portable: true } });
  const publishFiles = async () => {
    const rows = await scanDirectory(root);
    meta.get("local-index:one").files = rows.map(({ handle, ...row }) => row);
  };
  await seed(root, path, "new");
  await publishFiles();
  await loadCabinet("one");
  assert.equal(scans.length, 2);
  assert.equal(
    meta.get("audio-index:one").files.find((f) => f.path === path).size,
    3,
  );
  await seed(root, path, "new content");
  await publishFiles();
  await loadCabinet("one");
  assert.equal(scans.length, 3);
  assert.equal(
    meta.get("audio-index:one").files.find((f) => f.path === path).size,
    11,
  );
  await root.removeEntry(archive);
  await publishFiles();
  await loadCabinet("one");
  assert.equal(scans.length, 4);
  assert.deepEqual(
    meta.get("audio-index:one").files.map((f) => f.path),
    [path],
  );
  await loadCabinet("one");
  assert.equal(scans.length, 4);
});

test("non-portable paths and retained sidecars do not force repeated scans", async (t) => {
  const { root, meta, scans } = fixture(t);
  await seed(root, "CON.txt", "local only");
  await seed(root, "story.txt", "text");
  await loadCabinet("one");
  const index = meta.get("audio-index:one");
  assert.deepEqual(
    index.files.map((f) => f.path),
    ["story.txt"],
  );
  index.files.push({ path: "book.json", kind: "asset" });
  await loadCabinet("one");
  assert.equal(scans.length, 1);
});

test("Files scans and the cabinet exchange positions and bookmarks under the same portability settings", async (t) => {
  const { root, meta } = fixture(t);
  const path = "paper.txt";
  await seed(root, path, "text");
  const rows = await scanDirectory(root);
  const key = "reading:one:" + path;
  const place = { index: 5, offset: 0.2, progress: 0.6 };
  meta.set(key, {
    key,
    ...place,
    title: "Paper",
    updatedAt: 100,
    history: [90],
    bookmarks: [{ ...place, createdAt: 90 }],
  });
  await indexFolder("one", root, rows, { options: { portable: false } });
  assert.ok(!root.children.has(".dowlit"));
  const result = await indexFolder("one", root, rows, {
    options: { portable: true, history: false },
  });
  assert.equal(result.warning, undefined);
  meta.delete(key);
  const { books } = await loadCabinet("one");
  assert.equal(books[0].progress, 0.6);
  assert.equal(meta.get(key).bookmarks[0].index, 5);
  assert.deepEqual(meta.get(key).history, []);
  meta.delete(key);
  await indexFolder("one", root, rows);
  assert.equal(meta.get(key).progress, 0.6);
});

test("cached shelves keep the catalog warning until a successful rescan or opt-out", async (t) => {
  const { root, scans } = fixture(t);
  await seed(root, "Story.txt", "text");
  await seed(root, ".dowlit/catalog.json", "invalid");
  const options = { portable: true, history: false };
  const initial = await loadCabinet("one", { options });
  assert.equal(initial.blocked, true);
  assert.match(initial.warning, /в Chrome/);
  const cached = await loadCabinet("one");
  assert.equal(cached.blocked, true);
  assert.equal(cached.warning, initial.warning);
  assert.equal(cached.books.length, 1);
  assert.equal(scans.length, 1);
  const disabled = await loadCabinet("one", { options: { portable: false } });
  assert.equal(disabled.blocked, false);
  assert.equal(disabled.warning, undefined);
  await (await root.getDirectoryHandle(".dowlit")).removeEntry("catalog.json");
  assert.equal((await loadCabinet("one", { options })).blocked, false);
  assert.equal((await loadCabinet("one")).warning, undefined);
});

test("cabinet and player prefer edited tags and the embedded jacket to stale sidecars and linked downloads", async (t) => {
  const { root, links, books } = fixture(t);
  const path = "Story/01.mp3";
  await seed(
    root,
    "Story/book.json",
    JSON.stringify({ id: 17, title: "Original", authors: ["Old"] }),
  );
  await seed(root, "Story/cover.jpg", "stale cover");
  books.set("owner:17", { title: "LitRes", authors: ["Published"] });
  links.push({
    localPath: path,
    bookId: "17",
    accountId: "owner",
    localRootId: "one",
    presence: "present",
  });
  const cover = {
    mime: "image/jpeg",
    data: Uint8Array.of(255, 216, 255, 224, 0, 0, 255, 217),
  };
  const body = Uint8Array.of(255, 251, 144, 0, ...new Uint8Array(512));
  await seed(root, path, body);
  const [original] = (await loadCabinet("one")).books;
  assert.equal(original.title, "Original");
  assert.equal(await (await coverFor(original)).text(), "stale cover");
  await seed(
    root,
    path,
    await writeMetadata(
      body,
      { title: "Chapter", album: "New title", artist: "New author", cover },
      { filename: path },
    ),
  );
  const [updated] = (await loadCabinet("one", { rescan: true })).books;
  assert.equal(updated.id, original.id);
  assert.equal(updated.title, "New title");
  assert.equal(updated.author, "New author");
  assert.deepEqual(
    new Uint8Array(await (await coverFor(updated)).arrayBuffer()),
    cover.data,
  );
  const [edition] = await listEditions({ rootId: "one" });
  assert.equal(edition.tracks[0].title, "Chapter");
  assert.deepEqual(
    new Uint8Array(await (await coverForEdition(edition)).arrayBuffer()),
    cover.data,
  );
  const [cached] = (await loadCabinet("one")).books;
  assert.equal(cached.title, "New title");
  assert.equal(cached.author, "New author");
});

test("every track contributes its own narrator and searchable metadata without relabeling the composer", async (t) => {
  const { root, scans, meta } = fixture(t);
  const body = Uint8Array.of(255, 251, 144, 0, ...new Uint8Array(512));
  await seed(
    root,
    "Лес/book.json",
    JSON.stringify({
      id: 987,
      title: "Лес",
      narrators: ["Голос из папки"],
      series: [{ name: "Северные сказки", order: 2 }],
    }),
  );
  const narrators = ["Артём Лукин", "Софья Степанова", "АРТЕМ Лукин", ""];
  for (const [i, narrator] of narrators.entries()) {
    const path = "Лес/" + i + ".mp3";
    await seed(
      root,
      path,
      await writeMetadata(
        body,
        {
          narrator,
          album: "Лес",
          title: "Глава " + i,
          composer: "Фёдор Славин",
          ...(i === 1
            ? { series: "Весна", genre: "юмор", year: "1998", title: "Сумерки" }
            : {}),
        },
        { filename: path },
      ),
    );
  }
  const [book] = (await loadCabinet("one")).books;
  const [edition] = await listEditions({ rootId: "one" });
  assert.equal(book.narrator, "Артём Лукин, Софья Степанова, Голос из папки");
  assert.equal(edition.narrator, book.narrator);
  assert.deepEqual(
    edition.tracks.map((t) => t.narrator),
    [...narrators.slice(0, 3), "Голос из папки"],
  );
  assert.ok(edition.tracks.every((t) => t.lastModified > 0));
  assert.match(edition.tracks[1].searchTags, /Сумерки/);
  assert.deepEqual(
    matchingBooks([book], "артем СОФЬЯ весна сумерки 1998 юмор северные"),
    [book],
  );
  assert.deepEqual(matchingBooks([book], "Славин Федор"), [book]);
  assert.doesNotMatch(book.narrator, /Славин/);
  await saveProgress(edition, {
    trackId: edition.tracks[1].id,
    position: 15,
    updatedAt: 5,
  });
  // Simulate an older profile: timestamps and sizes match, but audio tags
  // and the cabinet view have no narrator/search fields yet.
  const index = meta.get("audio-index:one");
  for (const file of index.files) {
    delete file.tags.narrator;
    delete file.tags.searchTags;
  }
  for (const e of index.editions) {
    delete e.narrator;
    delete e.searchTags;
    for (const track of e.tracks) {
      delete track.narrator;
      delete track.lastModified;
      delete track.searchTags;
    }
  }
  const [repaired] = (await loadCabinet("one")).books;
  assert.equal(repaired.narrator, book.narrator);
  assert.equal(repaired.lastPlayed, 5);
  assert.equal(scans.length, 2);
  assert.equal((await loadCabinet("one")).books[0].narrator, book.narrator);
  assert.equal(scans.length, 2);
});

test("a linked credit is scoped to the matching local file and never written to the portable catalog", async (t) => {
  const { root, books, links } = fixture(t);
  await seed(root, "Book/book.json", JSON.stringify({ id: 27 }));
  await seed(root, "Book/01.mp3", "a");
  await seed(root, "Book/02.mp3", "b");
  for (const [accountId, localRootId, presence] of [
    ["owner", "one", "present"],
    ["other", "elsewhere", "present"],
    ["gone", "one", "missing"],
  ]) {
    links.push({
      accountId,
      bookId: "27",
      localRootId,
      localPath: "Book/02.mp3",
      presence,
    });
    books.set(accountId + ":27", {
      title: "Online",
      narrators: [accountId + " Voice"],
      genres: ["Эпос"],
      series: [{ name: "Первая серия" }],
    });
  }
  const [book] = (await loadCabinet("one", { options: { portable: true } }))
    .books;
  const [edition] = await listEditions({ rootId: "one" });
  assert.equal(edition.narrator, "owner Voice");
  assert.equal(edition.tracks[0].narrator, "owner Voice");
  assert.equal(book.narrator, edition.narrator);
  assert.deepEqual(matchingBooks([book], "owner серия эпос"), [book]);
  assert.deepEqual(matchingBooks([book], "other"), []);
  const catalog = await (
    await (
      await root.getDirectoryHandle(".dowlit")
    ).getFileHandle("catalog.json")
  ).getFile();
  assert.doesNotMatch(await catalog.text(), /owner Voice|Первая серия/);
});
