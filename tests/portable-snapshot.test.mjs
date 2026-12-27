import test from "node:test";
import assert from "node:assert/strict";
import { MemoryDirectoryHandle, seed } from "./helpers/memory-fs.mjs";
import { readSnapshot, storeSnapshot } from "../src/portable-snapshot.js";
import { db } from "../src/db.js";
import {
  prepareProfile,
  saveProfile,
  portableSettings,
} from "../src/portable-profile.js";

const name = "profile.json";
function fixture() {
  return {
    root: new MemoryDirectoryHandle(),
    initial: { libraryId: crypto.randomUUID() },
  };
}
test("portable settings are an explicit projection and reject unsafe paths", () => {
  assert.deepEqual(
    portableSettings({
      monitoring: true,
      concurrency: 4,
      downloadId: "id",
      SID: "s",
      name: "x",
      queuePauseId: "live",
    }),
    { monitoring: true, concurrency: 4 },
  );
  for (const input of [
    { folder: "/Users/test" },
    { filenameTemplate: "https://example.org" },
    { notifications: "false" },
    { textFormats: [{}] },
  ])
    assert.throws(() => portableSettings(input));
});
test("portable snapshot is unchanged on repeated saves and detects concurrent and foreign writers", async () => {
  const { root, initial } = fixture();
  assert.equal(await readSnapshot(root, name), null);
  const first = await storeSnapshot(root, name, initial, { jobs: [1] });
  assert.strictEqual(
    await storeSnapshot(root, name, first, { jobs: [1] }),
    first,
  );
  await assert.rejects(storeSnapshot(root, name, initial, { jobs: [] }));
  const next = await storeSnapshot(root, name, first, { jobs: [1, 2] });
  await assert.rejects(storeSnapshot(root, name, first, { jobs: [1, 3] }));
  await assert.rejects(
    storeSnapshot(
      root,
      name,
      { ...next, libraryId: crypto.randomUUID() },
      { jobs: [] },
    ),
  );
  assert.deepEqual((await readSnapshot(root, name)).value.jobs, [1, 2]);
});
test("broken, replaced and missing snapshots are never overwritten", async () => {
  const { root, initial } = fixture();
  const first = await storeSnapshot(root, name, initial, { jobs: [1] });
  const data = await readSnapshot(root, name);
  data.value.jobs = [];
  await seed(root, ".dowlit/" + name, JSON.stringify(data));
  await assert.rejects(readSnapshot(root, name));
  await assert.rejects(storeSnapshot(root, name, first, { jobs: [2] }));
  const dir = await root.getDirectoryHandle(".dowlit");
  assert.equal(
    await (await (await dir.getFileHandle(name)).getFile()).text(),
    JSON.stringify(data),
  );
  await dir.removeEntry(name);
  await assert.rejects(storeSnapshot(root, name, first, { jobs: [3] }));
  assert.equal(await readSnapshot(root, name), null);
});
test("failed disk close keeps previous snapshot and retry succeeds", async () => {
  const { root, initial } = fixture();
  const first = await storeSnapshot(root, name, initial, { jobs: [1] });
  const dir = await root.getDirectoryHandle(".dowlit");
  const handle = await dir.getFileHandle(name);
  handle.failClose = true;
  await assert.rejects(storeSnapshot(root, name, first, { jobs: [] }));
  assert.deepEqual((await readSnapshot(root, name)).value.jobs, [1]);
  handle.failClose = false;
  await storeSnapshot(root, name, first, { jobs: [] });
  assert.deepEqual((await readSnapshot(root, name)).value.jobs, []);
});

function bindings(t, root) {
  const meta = new Map([
    ["library-root:home", { handle: root, rootId: "home" }],
    ["local-library-root", { rootId: "home" }],
  ]);
  const override = {
    get: async (store, k) => meta.get(k),
    put: async (store, item) => meta.set(item.key, structuredClone(item)),
    downloadSnapshot: async () => ({
      jobs: [],
      files: [],
      books: [{ id: "1", accountId: "87", title: "Книга", favorite: true }],
      checks: [],
    }),
    importProfile: async (profile) => {
      assert.ok(!meta.has(profile.key));
      meta.set(profile.key, structuredClone(profile));
    },
  };
  for (const [method, fn] of Object.entries(override))
    t.mock.method(db, method, fn);
  // Node 20 has no global navigator. Restore the original descriptor on newer runtimes.
  const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request(...args) {
          return args.at(-1)();
        },
      },
    },
  });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, "navigator", old);
    else delete globalThis.navigator;
  });
  return meta;
}
test("a worker restart between the file and IndexedDB commits accepts only its own exact pending write", async (t) => {
  const { root, initial } = fixture(),
    meta = bindings(t, root);
  const first = await storeSnapshot(
    root,
    name,
    { ...initial, key: "profile:home" },
    { count: 1 },
  );
  const interrupted = meta.get("profile:home");
  const recovered = await storeSnapshot(root, name, interrupted, { count: 1 });
  assert.deepEqual(first, recovered);
  const next = await storeSnapshot(root, name, recovered, { count: 2 });
  const pending = meta.get("profile:home");
  await storeSnapshot(root, name, next, { count: 3 });
  await assert.rejects(storeSnapshot(root, name, pending, { count: 4 }));
  assert.equal((await readSnapshot(root, name)).value.count, 3);
});
test("incomplete settings restore survives retries and blocks background saves until it finishes", async (t) => {
  const { root, initial } = fixture(),
    meta = bindings(t, root);
  await storeSnapshot(root, name, initial, {
    settings: { concurrency: 5 },
    downloads: [],
    catalogAccounts: [],
    history: false,
  });
  const validate = (p) => p;
  await assert.rejects(
    prepareProfile("home", {
      validate,
      apply: async () => {
        throw Error("interrupted");
      },
    }),
    /interrupted/,
  );
  assert.equal(meta.get("profile:home").restorePending, true);
  assert.equal(await saveProfile("home", { concurrency: 2 }, null), null);
  let installed;
  const result = await prepareProfile("home", {
    validate,
    apply: (value) => (installed = value),
  });
  assert.equal(installed.concurrency, 5);
  assert.equal(result.history, false);
  assert.equal((await readSnapshot(root, name)).value.settings.concurrency, 5);
  assert.ok(!meta.get("profile:home").restorePending);
});
test("switching primary folders never drops the previous catalog or replaces its settings", async (t) => {
  const { root } = fixture(),
    meta = bindings(t, root);
  await prepareProfile("home", {});
  await saveProfile("home", { concurrency: 4 }, { id: "87" });
  meta.set("local-library-root", { rootId: "other" });
  await saveProfile("home", { concurrency: 1 }, { id: "76" });
  const disk = await readSnapshot(root, name);
  assert.equal(disk.value.settings.concurrency, 4);
  assert.deepEqual(
    disk.value.downloads.map((d) => d.account.id),
    ["87"],
  );
  assert.equal(disk.value.downloads[0].books[0].favorite, true);
});
