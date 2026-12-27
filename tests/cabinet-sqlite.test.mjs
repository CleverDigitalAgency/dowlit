import test from "node:test";
import assert from "node:assert/strict";
import { createContext, runInContext } from "node:vm";
import { readFileSync } from "node:fs";
import { db } from "../src/db.js";
import { scanDirectory } from "../src/local-files.js";
import { indexLibrary } from "../src/audio-catalog.js";
import { writeSnapshot } from "../src/cabinet-sqlite.js";
import { MemoryDirectoryHandle, paths, seed } from "./helpers/memory-fs.mjs";

const path = ".dowlit/library.sqlite";
const text = "Автор/Город.txt";
const config = "audio-config:first";

// Run the exact classic worker bundle without Node globals, dynamic code
// generation, WebAssembly, an external SQLite binary or a package install.
function workerForTest(t, beforeReply = () => {}) {
  const previous = globalThis.Worker;
  t.after(() => {
    if (previous) globalThis.Worker = previous;
    else delete globalThis.Worker;
  });
  const worker = new URL("../src/cabinet-sql-worker.js", import.meta.url);
  const context = createContext(
    {
      console,
      TextDecoder,
      TextEncoder,
      URL,
      setTimeout,
      clearTimeout,
      self: {},
      importScripts(file) {
        assert.equal(file, "./vendor/sql-asm.js");
        runInContext(readFileSync(new URL(file, worker), "utf8"), context);
      },
    },
    { codeGeneration: { strings: false, wasm: false } },
  );
  runInContext(readFileSync(worker, "utf8"), context);
  globalThis.Worker = class {
    constructor(url) {
      assert.equal(url.href, worker.href);
    }
    postMessage(data) {
      context.self.postMessage = (result) => {
        beforeReply();
        this.onmessage({ data: structuredClone(result) });
      };
      context.self.onmessage({ data });
    }
    terminate() {}
  };
  return async (root, sql, { saveFixture = false } = {}) => {
    const dir = await root.getDirectoryHandle(".dowlit");
    const file = await (await dir.getFileHandle("library.sqlite")).getFile();
    const engine = await context.initSqlJs();
    const snapshot = new engine.Database(
      new Uint8Array(await file.arrayBuffer()),
    );
    try {
      const rows = structuredClone(
        snapshot.exec(sql).map((table) => table.values),
      );
      if (saveFixture)
        await seed(root, path, new Uint8Array(snapshot.export()));
      return rows;
    } finally {
      snapshot.close();
    }
  };
}

async function setup(t) {
  const root = new MemoryDirectoryHandle();
  const meta = new Map([
    ["library-root:first", { rootId: "first", handle: root }],
  ]);
  t.mock.method(db, "get", async (_, key) =>
    key.startsWith("library-root:")
      ? meta.get(key)
      : structuredClone(meta.get(key)),
  );
  t.mock.method(db, "all", async () => []);
  t.mock.method(db, "putMany", async (_, rows) =>
    rows.forEach((row) => meta.set(row.key, row)),
  );
  t.mock.method(db, "prefix", async (_, prefix) =>
    [...meta.values()].filter((row) => row.key?.startsWith(prefix)),
  );
  for (const name of ["Роман/01.mp3", "Роман/02.mp3", text])
    await seed(root, name, name);
  await seed(
    root,
    "Роман/book.json",
    JSON.stringify({ narrators: ["Лев О'Нил", "Софья"] }),
  );
  const {
    editions: [edition],
  } = await indexLibrary("first", await scanDirectory(root), {
    options: { portable: true, history: true },
  });
  const trackId = edition.tracks[0].id;
  const put = (key, value) => meta.set(key, { key, ...value });
  put("progress:first:" + edition.id, {
    state: {
      trackId,
      position: 61.5,
      updatedAt: 1700000000000,
      order: [edition.tracks[1].id, trackId],
      history: [
        {
          startedAt: 200,
          events: [{ kind: "listen", trackId, from: 5, to: 10 }],
        },
      ],
      bookmarks: [
        { trackId, position: 6, note: "It's a quote", createdAt: 201 },
      ],
    },
  });
  put("reading:first:" + text, {
    title: "Город",
    index: 13,
    offset: 0.5,
    progress: 0.45,
    updatedAt: 400,
    history: [300],
    bookmarks: [{ index: 4, offset: 0, progress: 0.14, createdAt: 301 }],
  });
  put("reading:second:" + text, { title: "private", history: [111] });
  Object.assign(edition, {
    accountId: "private",
    url: "https://private",
    rootName: "/private",
  });
  Object.assign(meta.get("audio-index:first").files[0], {
    accountId: "private",
    url: "https://private",
    filename: "/private",
  });
  return { root, meta };
}

test("portable SQLite snapshot includes only this folder's books and bookmarks; history is opt-in", async (t) => {
  const { root, meta } = await setup(t);
  const old = meta.get("audio-index:first");
  old.files.push({ kind: "text", path: "Автор/._Город.txt", extension: "txt" });
  old.editions[0].tracks.push({ id: "legacy", path: "Роман/._01.mp3" });
  old.editions.push({
    id: "system",
    tracks: [{ id: "ghost", path: "__MACOSX/01.mp3" }],
  });
  const query = workerForTest(t);
  assert.deepEqual(await writeSnapshot("first"), { written: true });
  assert.deepEqual(
    await query(
      root,
      `
    PRAGMA integrity_check;
    PRAGMA application_id;
    PRAGMA user_version;
    SELECT kind,title,narrator FROM books ORDER BY kind;
    SELECT path FROM files ORDER BY ordinal;
    SELECT seconds,paragraph,updated_at FROM positions ORDER BY paragraph;
    SELECT note,paragraph FROM bookmarks ORDER BY paragraph;
    SELECT kind FROM history ORDER BY started_at;
  `,
    ),
    [
      [["ok"]],
      [[0x44574c54]],
      [[2]],
      [
        ["audio", "Роман", "Лев О'Нил, Софья"],
        ["text", "Город", null],
      ],
      [[text], ["Роман/02.mp3"], ["Роман/01.mp3"]],
      [
        [61.5, null, 1700000000000],
        [null, 13, 400],
      ],
      [
        ["It's a quote", null],
        [null, 4],
      ],
      [["listen"], ["read"]],
    ],
  );
  meta.get(config).options.history = false;
  assert.deepEqual(await writeSnapshot("first"), { written: true });
  assert.deepEqual(
    await query(
      root,
      "SELECT COUNT(*) FROM history; SELECT COUNT(*) FROM bookmarks;",
    ),
    [[[0]], [[2]]],
  );
  const dir = await root.getDirectoryHandle(".dowlit");
  const bytes = await (
    await (await dir.getFileHandle("library.sqlite")).getFile()
  ).text();
  assert.ok(!bytes.includes("private"));
});

test("revocation, missing configuration and blocked catalogs never create a snapshot", async (t) => {
  const { root, meta } = await setup(t);
  assert.equal((await writeSnapshot("other")).written, false);
  meta.get(config).blocked = "untrusted catalog";
  assert.equal((await writeSnapshot("first")).written, false);
  delete meta.get(config).blocked;
  workerForTest(t, () => {
    meta.get(config).options.portable = false;
  });
  assert.equal((await writeSnapshot("first")).written, false);
  assert.equal((await writeSnapshot("first")).written, false);
  assert.ok(!(await paths(root)).includes(path));
});

test("existing snapshots survive write failures and foreign SQLite files are never replaced", async (t) => {
  const { root } = await setup(t);
  workerForTest(t);
  await writeSnapshot("first");
  const dir = await root.getDirectoryHandle(".dowlit");
  const handle = await dir.getFileHandle("library.sqlite");
  const original = await handle.getFile();
  handle.failClose = true;
  await assert.rejects(writeSnapshot("first"), /close failure/);
  assert.equal((await handle.getFile()).lastModified, original.lastModified);
  const bytes = await original.arrayBuffer();
  new DataView(bytes).setUint32(68, 0);
  const foreign = await seed(root, path, bytes);
  await assert.rejects(writeSnapshot("first"), /Незнакомый файл/);
  assert.deepEqual(await (await foreign.getFile()).arrayBuffer(), bytes);
});

test("failed first SQLite creation leaves a retryable directory and preserves concurrent replacements", async (t) => {
  const { root } = await setup(t);
  const query = workerForTest(t);
  const dir = await root.getDirectoryHandle(".dowlit");
  const get = dir.getFileHandle.bind(dir);
  let replace = false;
  const mock = t.mock.method(dir, "getFileHandle", async (name, options) => {
    const file = await get(name, options);
    if (name === "library.sqlite" && options?.create) {
      file.createWritable = async () => {
        if (replace) await seed(dir, name, "other program");
        throw Error("No space left");
      };
    }
    return file;
  });
  await assert.rejects(writeSnapshot("first"), /No space left/);
  assert.ok(!(await paths(root)).includes(path));
  replace = true;
  await assert.rejects(writeSnapshot("first"), /No space left/);
  mock.mock.restore();
  assert.equal(
    await (await (await get("library.sqlite")).getFile()).text(),
    "other program",
  );
  await dir.removeEntry("library.sqlite");
  assert.deepEqual(await writeSnapshot("first"), { written: true });
  assert.deepEqual(await query(root, "PRAGMA integrity_check;"), [[["ok"]]]);
});

test("a v1 snapshot upgrades on successful replacement only, and newer schemas stay untouched", async (t) => {
  const { root } = await setup(t);
  const query = workerForTest(t);
  await writeSnapshot("first");
  // Make a real, readable v1 database from the new test fixture. Only
  // test code executes SQL on existing files; production checks the header.
  await query(
    root,
    "ALTER TABLE books DROP COLUMN narrator; PRAGMA user_version = 1;",
    { saveFixture: true },
  );
  const v1 = await query(
    root,
    "PRAGMA user_version; SELECT name FROM pragma_table_info('books');",
  );
  assert.deepEqual(v1, [
    [[1]],
    [["id"], ["kind"], ["title"], ["author"], ["version"]],
  ]);
  const dir = await root.getDirectoryHandle(".dowlit");
  const handle = await dir.getFileHandle("library.sqlite");
  const original = await (await handle.getFile()).arrayBuffer();
  handle.failClose = true;
  await assert.rejects(writeSnapshot("first"), /close failure/);
  assert.deepEqual(await (await handle.getFile()).arrayBuffer(), original);
  handle.failClose = false;
  assert.deepEqual(await writeSnapshot("first"), { written: true });
  assert.deepEqual(
    await query(
      root,
      "PRAGMA integrity_check; PRAGMA user_version; SELECT narrator FROM books WHERE kind='audio'; SELECT COUNT(*) FROM bookmarks; SELECT seconds FROM positions WHERE track_id IS NOT NULL;",
    ),
    [[["ok"]], [[2]], [["Лев О'Нил, Софья"]], [[2]], [[61.5]]],
  );
  for (const version of [0, 3, 0xffffffff]) {
    const bytes = original.slice();
    new DataView(bytes).setUint32(60, version);
    const unknown = await seed(root, path, bytes);
    await assert.rejects(writeSnapshot("first"), /Незнакомый файл/);
    assert.deepEqual(await (await unknown.getFile()).arrayBuffer(), bytes);
  }
});
