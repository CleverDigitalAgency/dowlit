import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.js";
import { readMetadata, writeMetadata } from "../src/metadata.js";
import { parseMp3 } from "../src/metadata-id3.js";
import { mp4Box } from "../src/metadata-mp4.js";
import {
  chooseLibraryDirectory,
  getLibraryDirectory,
  getLibraryDirectoryById,
  listLibraryDirectories,
  selectLibraryDirectory,
  getLibraryRootId,
  scanDirectory,
  renderNameTemplate,
  previewRenames,
  applyRenames,
  applyAudioBatch,
  writeFileSafely,
  resolveFile,
  validateRelativePath,
  pathExists,
} from "../src/local-files.js";
import {
  MemoryDirectoryHandle,
  seed,
  read,
  paths,
} from "./helpers/memory-fs.mjs";

test("folder selection opens picker before database work and persists the handle", async (t) => {
  const root = new MemoryDirectoryHandle(),
    calls = [],
    oldPicker = globalThis.showDirectoryPicker,
    oldPut = db.put,
    oldGet = db.get,
    oldPrefix = db.prefix;
  t.after(() => {
    globalThis.showDirectoryPicker = oldPicker;
    db.put = oldPut;
    db.get = oldGet;
    db.prefix = oldPrefix;
  });
  globalThis.showDirectoryPicker = async (options) => {
    calls.push("picker");
    assert.deepEqual(options, { mode: "readwrite", id: "dowlit-library" });
    return root;
  };
  let saved;
  db.put = async (_store, row) => {
    calls.push("db");
    saved = row;
  };
  db.get = async () => saved;
  db.prefix = async () => [];
  assert.equal(await chooseLibraryDirectory(), root);
  assert.deepEqual(calls, ["picker", "db", "db"]);
  assert.equal(await getLibraryDirectory(), root);
  root.permission = "prompt";
  await assert.rejects(getLibraryDirectory(), /Подтвердите доступ/);
  assert.equal(await getLibraryDirectory({ requestPermission: true }), root);
});

test("multiple folder registry preserves queued roots and switches the active root only with permission", async (t) => {
  const old = {
    get: db.get,
    put: db.put,
    all: db.all,
    prefix: db.prefix,
    picker: globalThis.showDirectoryPicker,
  };
  t.after(() => {
    db.get = old.get;
    db.put = old.put;
    db.all = old.all;
    db.prefix = old.prefix;
    globalThis.showDirectoryPicker = old.picker;
  });
  const records = new Map();
  db.get = async (_store, key) => records.get(key);
  db.put = async (_store, value) => {
    records.set(value.key, value);
  };
  db.all = async () => [...records.values()];
  db.prefix = async (_store, prefix) =>
    [...records.values()].filter((entry) => entry.key.startsWith(prefix));
  const a = new MemoryDirectoryHandle("Library"),
    b = new MemoryDirectoryHandle("Library");
  globalThis.showDirectoryPicker = async () => a;
  await chooseLibraryDirectory();
  const aId = getLibraryRootId(a);
  globalThis.showDirectoryPicker = async () => b;
  await chooseLibraryDirectory();
  const bId = getLibraryRootId(b);
  assert.notEqual(aId, bId);
  assert.deepEqual(
    new Set((await listLibraryDirectories()).map((entry) => entry.rootId)),
    new Set([aId, bId]),
  );
  assert.equal(await getLibraryDirectoryById(aId), a);
  assert.equal(await getLibraryDirectory(), b);
  a.permission = "prompt";
  // Preview checks silently and restores write access without changing the default.
  await assert.rejects(getLibraryDirectoryById(aId), {
    code: "FOLDER_PERMISSION",
  });
  assert.equal(a.permission, "prompt");
  assert.equal(
    await getLibraryDirectoryById(aId, { requestPermission: true }),
    a,
  );
  assert.equal(await getLibraryDirectory(), b);
  a.permission = "prompt";
  await assert.rejects(selectLibraryDirectory(aId), /Подтвердите доступ/);
  assert.equal(await getLibraryDirectory(), b);
  assert.equal(
    await selectLibraryDirectory(aId, { requestPermission: true }),
    a,
  );
  assert.equal(await getLibraryDirectory(), a);
  assert.equal(await getLibraryDirectoryById("unknown"), null);
  globalThis.showDirectoryPicker = async () => b;
  await chooseLibraryDirectory();
  assert.equal(getLibraryRootId(b), bId);
  assert.equal((await listLibraryDirectories()).length, 2);
});

test("scanner inherits book metadata, skips internal/partial files and reads no audio payload", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(
    root,
    "Author/Book [123]/book.json",
    JSON.stringify({ id: "123", title: "Title", authors: ["Writer"] }),
  );
  const audio = await seed(root, "Author/Book [123]/audio/001.mp3", "audio");
  const original = audio.getFile.bind(audio);
  audio.getFile = async () => {
    const f = await original();
    f.arrayBuffer = () => {
      throw new Error("Audio body must not be read");
    };
    f.stream = () => {
      throw new Error("Audio body must not be read");
    };
    return f;
  };
  await seed(root, "Author/Book [123]/text/book.epub", "text");
  await seed(root, ".dowlit-backups/secret.mp3", "backup");
  await seed(root, ".dowlit-temp/a.mp3", "temp");
  await seed(root, "bad.mp3.part", "part");
  const progress = [],
    rows = await scanDirectory(root, { onProgress: (p) => progress.push(p) });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].bookId, "123");
  assert.equal(rows[0].title, "Title");
  assert.equal(rows[0].author, "Writer");
  assert.deepEqual(
    new Set(rows.map((r) => r.kind)),
    new Set(["audio", "text"]),
  );
  assert.equal(progress.length, 2);
  assert.equal(await resolveFile(root, rows[0].path), rows[0].handle);
});

test("scanner skips AppleDouble and OS folders before opening or counting their files", async () => {
  const root = new MemoryDirectoryHandle();
  for (const name of [
    "._01.mp3",
    "._Этюд.m4b",
    "._Книга.epub",
    "._fb2.zip",
    "._Море/01.mp3",
    ".DS_Store",
    ".AppleDouble/01.mp3",
    "__MACOSX/01.mp3",
    ".Trashes/501/01.mp3",
    ".Spotlight-V100/01.mp3",
    "Thumbs.db",
    "Desktop.ini",
    "$RECYCLE.BIN/x.mp3",
    "System Volume Information/test.epub",
  ]) {
    const handle = await seed(root, name, "metadata");
    handle.getFile = async () => assert.fail("opened " + name);
  }
  await seed(root, "01.mp3", "real track");
  await seed(root, "A._B.epub", "real book");
  const before = await paths(root);
  const rows = await scanDirectory(root, { maxFiles: 2, maxDepth: 0 });
  assert.deepEqual(rows.map((f) => f.path).sort(), ["01.mp3", "A._B.epub"]);
  assert.deepEqual(await paths(root), before);
});

test("scanner bounds recursion and supports cancellation", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(root, "a/b/c.mp3", "x");
  await assert.rejects(scanDirectory(root, { maxDepth: 1 }), /глубокая/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(scanDirectory(root, { signal: controller.signal }), {
    name: "AbortError",
  });
});

test("templates sanitize token values, support padded tracks and reject traversal/unknown fields", () => {
  assert.equal(
    renderNameTemplate("{author}/{track:03} - {title}.{ext}", {
      author: "A/B",
      track: "2/14",
      title: "My title",
      ext: "mp3",
    }),
    "A_B/002 - My title.mp3",
  );
  for (const mask of [
    "../{title}",
    "/{title}",
    "a//{title}",
    "{unknown}",
    "{track:999}",
    "{title",
  ])
    assert.throws(() => renderNameTemplate(mask, { title: "Test" }));
  for (const path of [
    "../outside",
    "a/../outside",
    "/absolute",
    "C:/absolute",
    "a\\b",
    "a/.dowlit-backups/x",
    "CON.txt",
    "a\u0000b",
  ])
    assert.throws(() => validateRelativePath(path));
});

test("rename preview preserves directory and compound extension and detects collisions/cycles", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(root, "Book/one.fb2.zip", "a");
  await seed(root, "Book/two.fb2.zip", "b");
  const rows = await scanDirectory(root);
  rows[0].tags = { fields: { title: "New title" } };
  const good = previewRenames([rows[0]], "{title}");
  assert.equal(good[0].to, "Book/New title.fb2.zip");
  assert.equal(good[0].changed, true);
  const same = previewRenames(rows, "same.{ext}");
  assert.ok(same.every((x) => x.conflict));
  const cycle = previewRenames(rows, "{title}.{ext}", { title: "two" });
  assert.ok(cycle[0].conflict);
  const reorganized = previewRenames([rows[0]], "{author}/{title}.{ext}", {
    author: "New Author",
  });
  assert.equal(reorganized[0].to, "New Author/New title.fb2.zip");
});

test("rename preflight prevents any writes when an unrelated target exists", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(root, "old.mp3", "original");
  await seed(root, "new.mp3", "unrelated");
  const plan = previewRenames(
    (await scanDirectory(root)).filter((r) => r.name === "old.mp3"),
    "new",
  );
  const result = await applyRenames(root, plan);
  assert.equal(result.renamed.length, 0);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(await paths(root), ["new.mp3", "old.mp3"]);
  assert.equal(await read(root, "new.mp3"), "unrelated");
});

test("renaming copies bytes, keeps original backup and writes a recovery journal", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(root, "Author/old.mp3", "original payload");
  const plan = previewRenames(await scanDirectory(root), "{title}", {
      title: "new",
    }),
    result = await applyRenames(root, plan);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.renamed, [
    { from: "Author/old.mp3", to: "Author/new.mp3" },
  ]);
  assert.equal(await read(root, "Author/new.mp3"), "original payload");
  assert.equal(await pathExists(root, "Author/old.mp3"), false);
  const all = await paths(root),
    backup = all.find((p) => p.endsWith("/originals/Author/old.mp3"));
  assert.ok(backup);
  assert.equal(await read(root, backup), "original payload");
  const journal = JSON.parse(
    await read(
      root,
      all.find((p) => p.endsWith("/rename-journal.json")),
    ),
  );
  assert.equal(journal.complete, true);
  assert.equal((await scanDirectory(root)).length, 1);
});

test("stale previews and cancelled renames preserve source files", async () => {
  const root = new MemoryDirectoryHandle();
  const old = await seed(root, "old.mp3", "old");
  const plan = previewRenames(await scanDirectory(root), "new");
  old.modified++;
  const stale = await applyRenames(root, plan);
  assert.match(stale.errors[0].message, /изменился/);
  assert.equal(await read(root, "old.mp3"), "old");
  const controller = new AbortController();
  controller.abort();
  const cancelled = await applyRenames(
    root,
    previewRenames(await scanDirectory(root), "new"),
    { signal: controller.signal },
  );
  assert.equal(cancelled.renamed.length, 0);
});

test("safe metadata writes back up existing payload and reject overwriting when requested", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(root, "book.mp3", "original");
  const result = await writeFileSafely(root, "book.mp3", new Blob(["updated"]));
  assert.equal(await read(root, "book.mp3"), "updated");
  assert.equal(await read(root, result.backupPath), "original");
  await assert.rejects(
    writeFileSafely(root, "book.mp3", new Blob(["bad"]), { overwrite: false }),
    /существует/,
  );
  await assert.rejects(writeFileSafely(root, "../outside", new Blob(["bad"])));
});

test("write failures preserve original and do not leak partially created new files", async () => {
  const root = new MemoryDirectoryHandle();
  const original = await seed(root, "book.mp3", "original");
  original.failWrite = true;
  await assert.rejects(
    writeFileSafely(root, "book.mp3", new Blob(["updated"])),
    /failure/,
  );
  assert.equal(await read(root, "book.mp3"), "original");
  const get = root.getFileHandle.bind(root);
  root.getFileHandle = async (name, opts) => {
    const h = await get(name, opts);
    if (name === "new.mp3") h.failWrite = true;
    return h;
  };
  await assert.rejects(
    writeFileSafely(root, "new.mp3", new Blob(["updated"])),
    /failure/,
  );
  assert.equal(await pathExists(root, "new.mp3"), false);
});

test("persistent root identifiers distinguish separate directories with the same display name", async (t) => {
  const oldPicker = globalThis.showDirectoryPicker,
    oldPut = db.put,
    oldGet = db.get,
    oldAll = db.all,
    oldPrefix = db.prefix;
  let saved;
  t.after(() => {
    globalThis.showDirectoryPicker = oldPicker;
    db.put = oldPut;
    db.get = oldGet;
    db.all = oldAll;
    db.prefix = oldPrefix;
  });
  db.get = async () => saved;
  db.all = async () => (saved ? [saved] : []);
  db.prefix = undefined;
  db.put = async (_store, value) => {
    saved = value;
  };
  const first = new MemoryDirectoryHandle("Books"),
    second = new MemoryDirectoryHandle("Books");
  globalThis.showDirectoryPicker = async () => first;
  await chooseLibraryDirectory();
  const id = saved.rootId;
  assert.ok(id);
  await chooseLibraryDirectory();
  assert.equal(saved.rootId, id);
  globalThis.showDirectoryPicker = async () => second;
  await chooseLibraryDirectory();
  assert.notEqual(saved.rootId, id);
});

test("literal braces inside metadata values are not mistaken for template syntax", () => {
  assert.equal(
    renderNameTemplate("{author}/{title}.{ext}", {
      author: "A {Writer}",
      title: "{Book}",
      ext: "epub",
    }),
    "A {Writer}/{Book}.epub",
  );
});

const audioFrame = Uint8Array.of(255, 251, 144, 68, 1, 2, 3, 4, 5);
const artwork = {
  mime: "image/jpeg",
  data: Uint8Array.of(255, 216, 255, 224, 0, 0, 255, 217),
};
async function trackPlan(root, from, changes, to = from) {
  const file = await (await resolveFile(root, from)).getFile();
  return {
    from,
    to,
    sourceSize: file.size,
    sourceLastModified: file.lastModified,
    changes,
  };
}
async function bytesAt(root, path) {
  const parts = path.split("/");
  const name = parts.pop();
  for (const part of parts) root = await root.getDirectoryHandle(part);
  return new Uint8Array(
    await (await (await root.getFileHandle(name)).getFile()).arrayBuffer(),
  );
}

test("audio batch combines metadata and new paths, backs up once and journals only reviewed files", async () => {
  const root = new MemoryDirectoryHandle();
  const original = await writeMetadata(
    audioFrame,
    { album: "Книга", title: "Пролог" },
    { filename: "1.mp3" },
  );
  await seed(root, "1.mp3", original);
  await seed(root, "2.mp3", audioFrame);
  await seed(root, "3.flac", "opaque");
  await seed(root, "4.mp3", audioFrame);
  const plan = [
    await trackPlan(
      root,
      "1.mp3",
      { track: "1/2", artist: "Андрей", cover: artwork },
      "Книга/01 Пролог.mp3",
    ),
    await trackPlan(root, "2.mp3", {
      track: "2/2",
      title: "Глава 2",
      artist: "Андрей",
      cover: artwork,
    }),
    await trackPlan(root, "3.flac", {}, "Книга/03.flac"),
    await trackPlan(root, "4.mp3", {}),
  ];
  const progress = [],
    checked = [];
  const result = await applyAudioBatch(root, plan, {
    onProgress: (event) => progress.push(event),
    onCheck: (event) => checked.push(event),
  });
  assert.deepEqual(
    checked,
    plan.map((row, i) => ({
      completed: i + 1,
      total: plan.length,
      path: row.from,
    })),
  );
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.renamed, [
    { from: "1.mp3", to: "Книга/01 Пролог.mp3" },
    { from: "3.flac", to: "Книга/03.flac" },
  ]);
  assert.deepEqual(
    result.successes.map((row) => row.path),
    ["Книга/01 Пролог.mp3", "2.mp3", "Книга/03.flac"],
  );
  assert.deepEqual(
    progress.map(({ completed, total }) => [completed, total]),
    [
      [1, 3],
      [2, 3],
      [3, 3],
    ],
  );
  for (const { from, to, changes } of plan.slice(0, 2)) {
    const file = await (await resolveFile(root, to)).getFile();
    const tags = await readMetadata(file);
    assert.equal(tags.fields.artist, "Андрей");
    assert.equal(tags.fields.track, changes.track);
    assert.deepEqual(tags.cover, artwork);
    assert.deepEqual(
      new Uint8Array(
        await file.slice((await parseMp3(file)).end).arrayBuffer(),
      ),
      audioFrame,
    );
    if (from === "1.mp3") {
      assert.equal(tags.fields.title, "Пролог");
      assert.equal(tags.fields.album, "Книга");
    }
  }
  assert.equal(await pathExists(root, "1.mp3"), false);
  assert.equal(await read(root, "Книга/03.flac"), "opaque");
  const base = ".dowlit-backups/" + result.operationId;
  assert.equal(
    (await paths(root)).filter((path) => path.includes("/originals/")).length,
    3,
  );
  assert.deepEqual(
    await bytesAt(root, base + "/originals/1.mp3"),
    new Uint8Array(await original.arrayBuffer()),
  );
  assert.deepEqual(await bytesAt(root, base + "/originals/2.mp3"), audioFrame);
  const journal = JSON.parse(await read(root, base + "/audio-journal.json"));
  assert.equal(journal.complete, true);
  assert.equal(journal.completed, 3);
  assert.deepEqual(journal.renamed, result.renamed);
  const saved = JSON.parse(await read(root, base + "/audio-plan.json"));
  assert.deepEqual(
    saved.plan,
    plan.slice(0, 3).map(({ from, to }) => ({ from, to })),
  );
});

test("audio batch verifies MP4 track/disc pairs and explicit deletion of cover and title", async () => {
  const root = new MemoryDirectoryHandle();
  const file = new Blob([
    mp4Box("ftyp", new Uint8Array(4)),
    mp4Box("mdat", audioFrame),
    mp4Box("moov"),
  ]);
  await seed(
    root,
    "a.m4b",
    await writeMetadata(
      file,
      { title: "Old", artist: "Keep", cover: artwork },
      { filename: "a.m4b" },
    ),
  );
  const plan = [
    await trackPlan(root, "a.m4b", {
      cover: null,
      title: "",
      track: "02/010",
      disc: "003",
    }),
  ];
  const result = await applyAudioBatch(root, plan);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.renamed, []);
  const tags = await readMetadata(
    await (await resolveFile(root, "a.m4b")).getFile(),
  );
  assert.equal(tags.fields.title, "");
  assert.equal(tags.fields.artist, "Keep");
  assert.equal(tags.fields.track, "2/10");
  assert.equal(tags.fields.disc, "3");
  assert.equal(tags.cover, undefined);
});

test("the last audio conflict, stale source, invalid mask or unsafe tag prevents all writes", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(root, "1.mp3", audioFrame);
  await seed(root, "2.mp3", audioFrame);
  await seed(root, "bad.mp3", "broken");
  await seed(root, "a.ogg", "opaque");
  const item = await trackPlan(root, "1.mp3", { title: "First" }, "01.mp3");
  const second = await trackPlan(root, "2.mp3", { title: "Next" }, "02.mp3");
  const before = await paths(root);
  for (const invalid of [
    { ...second, sourceSize: undefined },
    { ...second, sourceLastModified: 0 },
    { ...second, conflict: "Проверьте дубль" },
    { ...second, to: "01.MP3" },
    { ...second, to: "1.mp3" },
    { ...second, to: "bad.mp3" },
    { ...second, to: "01.mp3/chapter.mp3" },
    { ...second, to: "../outside.mp3" },
    { ...second, to: ".dowlit/2.mp3" },
    { ...second, to: "02.epub" },
    { ...second, changes: { unknown: "Test" } },
    await trackPlan(root, "bad.mp3", { track: "1" }),
    await trackPlan(root, "a.ogg", { track: "1" }),
  ]) {
    const result = await applyAudioBatch(root, [item, invalid]);
    assert.ok(result.errors.length);
    assert.equal(result.successes.length, 0);
    assert.equal(result.operationId, null);
    assert.deepEqual(await paths(root), before);
    assert.deepEqual(await bytesAt(root, "1.mp3"), audioFrame);
  }
});

test("failed tag writes and moves keep the original audio and report the unfinished operation", async () => {
  for (const to of ["source.mp3", "target.mp3"]) {
    const root = new MemoryDirectoryHandle();
    const handle = await seed(root, "source.mp3", audioFrame);
    const op = await trackPlan(root, "source.mp3", { title: "Changed" }, to);
    const get = root.getFileHandle.bind(root);
    root.getFileHandle = async (name, opts) => {
      const h = await get(name, opts);
      if (name === to) h.failWrite = true;
      return h;
    };
    const result = await applyAudioBatch(root, [op]);
    assert.equal(result.successes.length, 0);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0].message, /failure/);
    assert.equal(result.errors[0].path, handle.name);
    assert.deepEqual(await bytesAt(root, "source.mp3"), audioFrame);
    assert.equal(await pathExists(root, "target.mp3"), false);
    const journal = JSON.parse(
      await read(
        root,
        ".dowlit-backups/" + result.operationId + "/audio-journal.json",
      ),
    );
    assert.equal(journal.complete, false);
    assert.equal(journal.completed, 0);
  }
});

test("cancellation records finished audio moves and leaves later tracks untouched", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(root, "1.mp3", audioFrame);
  await seed(root, "2.mp3", audioFrame);
  const controller = new AbortController();
  const result = await applyAudioBatch(
    root,
    [
      await trackPlan(root, "1.mp3", { track: "1" }, "01.mp3"),
      await trackPlan(root, "2.mp3", { track: "2" }, "02.mp3"),
    ],
    { signal: controller.signal, onProgress: () => controller.abort() },
  );
  assert.deepEqual(result.renamed, [{ from: "1.mp3", to: "01.mp3" }]);
  assert.equal(result.successes.length, 1);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(await bytesAt(root, "2.mp3"), audioFrame);
  assert.equal(await pathExists(root, "02.mp3"), false);
  const base = ".dowlit-backups/" + result.operationId;
  assert.equal((await paths(root)).includes(base + "/originals/2.mp3"), false);
  const journal = JSON.parse(await read(root, base + "/audio-journal.json"));
  assert.equal(journal.complete, false);
  assert.equal(journal.completed, 1);
});

test("queued audio operations are immutable, serialize on the library and reject stale metadata", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(root, "1.mp3", audioFrame);
  const initial = await trackPlan(root, "1.mp3", { title: "Reviewed" });
  const first = applyAudioBatch(root, [initial]);
  initial.changes.title = "Modified after submission";
  const second = applyAudioBatch(root, [initial]);
  assert.equal((await first).successes.length, 1);
  assert.match((await second).errors[0].message, /изменился/);
  const tags = await readMetadata(
    await (await resolveFile(root, "1.mp3")).getFile(),
  );
  assert.equal(tags.fields.title, "Reviewed");
});

test("a concurrent path replacement survives in-flight audio writes and cleanup", async () => {
  for (const to of ["original.mp3", "next.mp3"]) {
    const root = new MemoryDirectoryHandle();
    await seed(root, "original.mp3", audioFrame);
    const plan = [await trackPlan(root, "original.mp3", { title: "New" }, to)];
    const get = root.getFileHandle.bind(root);
    let wrapped = false;
    root.getFileHandle = async (name, options) => {
      const h = await get(name, options);
      if (name === to && !wrapped) {
        wrapped = true;
        const open = h.createWritable.bind(h);
        h.createWritable = async () => {
          const writer = await open();
          const append = writer.write.bind(writer);
          writer.write = async (chunk) => {
            await append(chunk);
            await seed(root, to, "external edit");
          };
          return writer;
        };
      }
      return h;
    };
    const result = await applyAudioBatch(root, plan);
    assert.equal(result.successes.length, 0);
    assert.ok(result.errors.length);
    assert.equal(await read(root, to), "external edit");
    if (to !== "original.mp3")
      assert.deepEqual(await bytesAt(root, "original.mp3"), audioFrame);
  }
});

test("cancelling while backing up the first audio file leaves no empty recovery file", async () => {
  const root = new MemoryDirectoryHandle();
  const handle = await seed(root, "first.mp3", audioFrame);
  const plan = [await trackPlan(root, "first.mp3", {}, "renamed.mp3")];
  const controller = new AbortController();
  const getFile = handle.getFile.bind(handle);
  handle.getFile = async () => {
    const file = await getFile();
    const stream = file.stream.bind(file);
    file.stream = () => {
      controller.abort();
      return stream();
    };
    return file;
  };
  const result = await applyAudioBatch(root, plan, {
    signal: controller.signal,
  });
  assert.equal(result.errors.length, 1);
  assert.equal(result.successes.length, 0);
  assert.deepEqual(await paths(root), ["first.mp3"]);
  assert.deepEqual(await bytesAt(root, "first.mp3"), audioFrame);
});

test("scanner reads multiple narrators and keeps the first series and its order paired through subfolders", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(
    root,
    "Книга/book.json",
    JSON.stringify({
      schemaVersion: 1,
      id: "42",
      authors: ["Иванов"],
      narrators: [" Анна ", "Борис", "Анна", "", null],
      series: [
        { name: "Путешествия", order: 0 },
        { name: "Другой цикл", order: 12 },
      ],
    }),
  );
  await seed(root, "Книга/mp3/часть 1.mp3", audioFrame);
  await seed(
    root,
    "Книга/mp3/Диск 1/book.json",
    JSON.stringify({ id: 42, title: "Том 1" }),
  );
  await seed(root, "Книга/mp3/Диск 1/А.mp3", audioFrame);
  await seed(
    root,
    "Книга/Другая/book.json",
    JSON.stringify({ id: 43, title: "Другая" }),
  );
  await seed(root, "Книга/Другая/Б.mp3", audioFrame);
  const rows = await scanDirectory(root);
  for (const row of rows.filter((row) => row.bookId === "42")) {
    assert.equal(row.narrator, "Анна, Борис");
    assert.equal(row.series, "Путешествия");
    assert.equal(row.seriesIndex, "0");
  }
  const different = rows.find((row) => row.bookId === "43");
  assert.equal(different.narrator, "");
  assert.equal(different.series, "");
  assert.equal(different.seriesIndex, "");
});

test("legacy sidecars accept nested book credits, reader roles and string series with an explicit index", async () => {
  const root = new MemoryDirectoryHandle();
  const samples = [
    [
      {
        book: {
          narrators: [{ full_name: "Аня" }, { name: "Борис" }],
          series: ["Роман"],
          seriesIndex: "02",
        },
      },
      "Аня, Борис",
      "Роман",
      "02",
    ],
    [
      {
        payload: {
          data: {
            persons: [
              { role: "author", full_name: "Автор" },
              { role: "reader", full_name: "Олег" },
            ],
            series: [{ name: "Цикл", art_order: 2.5 }],
          },
        },
      },
      "Олег",
      "Цикл",
      "2.5",
    ],
    [
      { reader: "Вера", series: "Пьесы", series_index: 3 },
      "Вера",
      "Пьесы",
      "3",
    ],
    [
      { narrator: "Сергей", series: { name: "Остров", order: 5 } },
      "Сергей",
      "Остров",
      "5",
    ],
    [
      {
        readers: [{ name: ["bad"] }, { full_name: 7 }, {}],
        series: [false, {}],
      },
      "",
      "",
      "",
    ],
  ];
  for (const [i, [metadata]] of samples.entries()) {
    await seed(root, i + "/book.json", JSON.stringify(metadata));
    await seed(root, i + "/001.mp3", audioFrame);
  }
  const rows = await scanDirectory(root);
  assert.equal(rows.length, samples.length);
  for (const [i, [, narrator, series, index]] of samples.entries()) {
    const row = rows.find((row) => row.relativeDirectory === String(i));
    assert.deepEqual(
      [row.narrator, row.series, row.seriesIndex],
      [narrator, series, index],
    );
  }
});

test("rename tokens prefer embedded narrator, then book.json without substituting composer", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(
    root,
    "book.json",
    JSON.stringify({
      narrators: ["Чтец книги"],
      series: [{ name: "Истории", order: 4 }],
    }),
  );
  await seed(root, "01.mp3", audioFrame);
  const [row] = await scanDirectory(root);
  const preview = () =>
    previewRenames([row], "{series}/{seriesIndex} — {narrator}.{ext}")[0].to;
  row.tags = { fields: { narrator: "Чтец файла", composer: "Композитор" } };
  assert.equal(preview(), "Истории/4 — Чтец файла.mp3");
  row.tags.fields.narrator = "";
  assert.equal(preview(), "Истории/4 — Чтец книги.mp3");
  row.narrator = "";
  assert.notEqual(preview(), "Истории/4 — Композитор.mp3");
  assert.equal(
    previewRenames([row], "{composer}.{ext}")[0].to,
    "Композитор.mp3",
  );
});
