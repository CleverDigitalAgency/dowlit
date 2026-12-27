import test from "node:test";
import assert from "node:assert/strict";
import { db, memoryDatabase } from "../src/db.js";
import { reconcileFiles } from "../src/file-identity.js";
import { scanDirectory } from "../src/local-files.js";
import { infoForRows, saveBookInfo, localCover } from "../src/book-info.js";
import { captureUI, restoreUI, watchUI } from "../src/portable-ui.js";
import { MemoryDirectoryHandle, paths, seed } from "./helpers/memory-fs.mjs";

function setup(t) {
  const meta = memoryDatabase();
  for (const key of ["get", "put", "putMany"])
    t.mock.method(db, key, meta[key].bind(meta));
  t.mock.method(db, "prefix", async (name, prefix) =>
    (await meta.all(name)).filter((row) => row.key.startsWith(prefix)),
  );
  const saved = new Map();
  const window = new EventTarget();
  const storage = {
    get length() {
      return saved.size;
    },
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, val) => saved.set(key, String(val)),
    key: (i) => [...saved.keys()][i],
  };
  for (const [name, value] of Object.entries({
    localStorage: storage,
    window,
  })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (before) Object.defineProperty(globalThis, name, before);
      else delete globalThis[name];
    });
  }
  const root = new MemoryDirectoryHandle();
  async function scan(rootId) {
    await db.put("meta", {
      key: "library-root:" + rootId,
      rootId,
      handle: root,
    });
    const rows = await scanDirectory(root);
    const result = await reconcileFiles(rootId, root, rows);
    return { ...result, rows };
  }
  return { saved, root, scan, meta };
}
const text = (rootId, id) => "dowlit.3d.read." + JSON.stringify([rootId, id]);
const audio = (rootId, id) =>
  "dowlit.room3d.v1.audio." + JSON.stringify([rootId, id]);
const rules = (id) => "dowlit.gallery.v1.rules.folder." + id;
const set = (key, obj) => localStorage.setItem(key, JSON.stringify(obj));
const get = (key) => JSON.parse(localStorage.getItem(key));

test("the hall restores only the selected format of this folder and medium", async (t) => {
  const { saved } = setup(t);
  const key = (root, id) =>
    "dowlit.gallery.v1.variant." + JSON.stringify([root, id]);
  const textId = crypto.randomUUID(),
    fb2 = crypto.randomUUID(),
    m4b = "a".repeat(64),
    mp3 = "b".repeat(64);
  set(key("old", textId), ["old", fb2]);
  set(key("old", m4b), ["old", mp3]);
  set(key("foreign", textId), ["foreign", textId]);
  set(key("old", mp3), ["foreign", m4b]);
  set(key("old", fb2), ["old", m4b]);
  const data = await captureUI("old");
  assert.deepEqual(data.variants, { [textId]: fb2, [m4b]: mp3 });
  saved.clear();
  data.variants[fb2] = mp3;
  data.variants[mp3] = "/tmp/unsafe";
  await restoreUI("new", data);
  assert.deepEqual(get(key("new", textId)), ["new", fb2]);
  assert.deepEqual(get(key("new", m4b)), ["new", mp3]);
  assert.equal(get(key("new", fb2)), null);
  assert.equal(get(key("new", mp3)), null);
  set(key("new", textId), ["new", textId]);
  await restoreUI("new", data);
  assert.deepEqual(get(key("new", textId)), ["new", textId]);
});

test("clean installation restores user settings and only this folder's hall record", async (t) => {
  const { saved, meta } = setup(t);
  const edition = "a".repeat(64),
    file = crypto.randomUUID();
  const anchor = { index: 7, offset: 0.5, progress: 0.75 };
  const point = { track: 1, time: 45, at: 1000 };
  const audioState = {
    track: 2,
    time: 6,
    rate: 1.2,
    marks: [{ ...point, id: "a-1" }],
    history: [point],
    complete: false,
  };
  const style = { key: "reader-style", size: 24, night: true, sans: false };
  await db.put("meta", style);
  saved.set("dowlit-theme", "dark");
  saved.set("cabinet-view", "music");
  saved.set("dowlit.gallery.v1.renderer", "webgl");
  set("player-settings", { back: 20, forward: 60, rewind: true });
  set("dowlit-ui", { sort: "author", view: "list" });
  set("dowlit-import:old", { mask: "{album}/{filename}", auto: true });
  set("dowlit-audio-templates-v1", [
    {
      name: "Книги",
      rules: {
        rename: true,
        mask: "{album}/{n}",
        track: "total",
        values: { title: "Глава {n}", artist: null },
      },
    },
  ]);
  set(rules("old"), {
    threshold: 4,
    books: {
      [JSON.stringify(["old", file])]: "Тест",
      [JSON.stringify(["foreign", file])]: "Нельзя",
    },
    series: { рассказы: "Иван" },
  });
  set(text("old", file), { anchor, marks: [anchor] });
  set(audio("old", edition), audioState);
  set(audio("foreign", edition), { ...audioState, time: 789 });
  saved.set("private-key", "secret");
  saved.set("cabinet-root", "old");
  saved.set("player-awake", "yes");
  saved.set("folder-address:old", "/Volumes/secret");
  const serialized = JSON.stringify(await captureUI("old"));
  assert.doesNotMatch(
    serialized,
    /secret|foreign|player-awake|Нельзя|cabinet-root/,
  );
  saved.clear();
  await meta.delete("meta", "reader-style");
  const data = JSON.parse(serialized);
  assert.equal(await restoreUI("new", data), true);
  assert.equal(saved.get("dowlit-theme"), "dark");
  assert.equal(saved.get("cabinet-view"), "music");
  assert.equal(saved.get("dowlit.gallery.v1.renderer"), "webgl");
  assert.deepEqual(get("player-settings"), {
    back: 20,
    forward: 60,
    rewind: true,
  });
  assert.deepEqual(get("dowlit-ui"), { sort: "author", view: "list" });
  assert.deepEqual(get("dowlit-import:new"), {
    mask: "{album}/{filename}",
    auto: false,
  });
  assert.deepEqual(get("dowlit-audio-templates-v1")[0].rules.values, {
    title: "Глава {n}",
    artist: null,
  });
  assert.deepEqual(get(rules("new")), {
    threshold: 4,
    books: { [JSON.stringify(["new", file])]: "Тест" },
    series: { рассказы: "Иван" },
  });
  assert.deepEqual(get(audio("new", edition)), audioState);
  assert.deepEqual(get(text("new", file)), { anchor, marks: [anchor] });
  assert.deepEqual(await db.get("meta", "reader-style"), style);
  saved.set("dowlit-theme", "light");
  await db.put("meta", { ...style, size: 19 });
  assert.equal(await restoreUI("new", data), false);
  assert.equal(saved.get("dowlit-theme"), "light");
  assert.equal((await db.get("meta", "reader-style")).size, 19);
  assert.deepEqual(
    (await captureUI("new", { history: false })).hall[edition].history,
    [],
  );
  await restoreUI("third", data, { history: false });
  assert.deepEqual(get(audio("third", edition)).history, []);
  assert.deepEqual(get(audio("third", edition)).marks, audioState.marks);
});

test("custom covers and text bookmarks follow verified content through reinstall and rename", async (t) => {
  const { root, scan, saved } = setup(t);
  await seed(root, "Книга.txt", "История");
  const source = (await scan("old")).rows[0];
  const art = new Blob([new Uint8Array([255, 216, 255, 0, 1])], {
    type: "image/jpeg",
  });
  await saveBookInfo(
    { rootId: "old", localIds: [source.localId] },
    { title: "Личная книга" },
    art,
  );
  const anchor = { index: 1, offset: 0, progress: 1 };
  set(text("old", source.localId), { anchor, marks: [anchor] });
  const ui = JSON.parse(JSON.stringify(await captureUI("old", { root })));
  assert.match(ui.details[0].image, /^[a-f0-9]{64}\.jpeg$/);
  assert.deepEqual(
    (await paths(root)).filter((p) => p.startsWith(".dowlit/")),
    [".dowlit/art/" + ui.details[0].image],
  );
  saved.clear();
  await restoreUI("new", ui, { root });
  root.children.delete("Книга.txt");
  await seed(root, "Другая.txt", "История");
  const { rows, added, renames } = await scan("new");
  assert.equal(rows[0].localId, source.localId);
  assert.deepEqual(added, []);
  assert.deepEqual(renames, []);
  const info = (await infoForRows("new")).get(source.localId);
  assert.equal(info.fields.title, "Личная книга");
  assert.equal(
    (await localCover({ rootId: "new", customCover: info.cover })).type,
    "image/jpeg",
  );
  assert.deepEqual(get(text("new", rows[0].localId)), {
    anchor,
    marks: [anchor],
  });
  await restoreUI("another", ui, { root });
  root.children.delete("Другая.txt");
  await seed(root, "Книга.txt", "Чужая");
  assert.notEqual((await scan("another")).rows[0].localId, source.localId);
});

test("rejects unsafe preference records and untrusted file names", async (t) => {
  const { root, saved } = setup(t);
  const id = crypto.randomUUID();
  const dangerous = {
    version: 1,
    mask: "/Volumes/private",
    prefs: {
      "player-awake": "yes",
      "cabinet-root": "foreign",
      "cabinet-view": "<script>",
      "player-settings": { back: 3000 },
      "dowlit-theme": "invalid",
    },
    identities: [
      {
        localId: id,
        path: "../bad.txt",
        addedAt: 1,
        fingerprint: "d1:5:" + "a".repeat(64),
      },
    ],
    details: [
      {
        localId: id,
        fields: { title: "A", url: "/secret" },
        updatedAt: 1,
        image: "../bad.jpg",
      },
    ],
    rules: {
      threshold: 3,
      series: { constructor: "dangerous" },
      books: { "/Users/bad": "demo" },
    },
    hall: { [id]: { anchor: { index: -1, progress: 1, offset: 1 } } },
  };
  await restoreUI("safe", dangerous, { root });
  assert.deepEqual([...saved.keys()], [rules("safe")]);
  assert.deepEqual(get(rules("safe")), { threshold: 3, series: {}, books: {} });
  assert.equal(await db.get("meta", "file-identity:safe"), undefined);
  const row = (await infoForRows("safe")).get(id);
  assert.deepEqual(row.fields, { title: "A" });
  assert.equal(row.cover, "");
  assert.deepEqual(await paths(root), []);
  assert.equal(await restoreUI("safe", { version: 2 }), false);
});
test("watcher handles own writes, cross-tab scoped keys, cleanup and ignores unrelated storage", (t) => {
  setup(t);
  const calls = [];
  const stop = watchUI((root) => calls.push(root));
  const send = (key) =>
    window.dispatchEvent(Object.assign(new Event("storage"), { key }));
  send("unrelated");
  send("dowlit-import:home");
  send(audio("library", "a".repeat(64)));
  send("player-settings");
  window.dispatchEvent(new Event("dowlit-ui-change"));
  stop();
  send("dowlit-theme");
  assert.deepEqual(calls, ["home", "library", undefined, undefined]);
});

test("a missing customized duplicate cannot donate its notes to the remaining copy", async (t) => {
  const { root, scan } = setup(t);
  await seed(root, "First.txt", "Chapter");
  await seed(root, "Second.txt", "Chapter");
  const { rows } = await scan("old");
  const first = rows.find((r) => r.path === "First.txt"),
    second = rows.find((r) => r.path === "Second.txt");
  await saveBookInfo(
    { rootId: "old", localIds: [first.localId] },
    { title: "Edited" },
    undefined,
  );
  const snapshot = await captureUI("old", { root });
  root.children.delete("First.txt");
  await restoreUI("new", snapshot, { root });
  const next = await scan("new");
  assert.equal(next.rows[0].localId, second.localId);
  assert.equal((await infoForRows("new")).has(second.localId), false);
});

test("artwork corruption does not overwrite disk files or import arbitrary data", async (t) => {
  const { root, scan } = setup(t);
  await seed(root, "story.epub", "Story");
  const { rows } = await scan("old");
  const blob = new Blob([new Uint8Array([255, 216, 255, 0, 1])], {
    type: "image/jpeg",
  });
  const id = rows[0].localId;
  await saveBookInfo(
    { rootId: "old", localIds: [id] },
    { author: "Петров" },
    blob,
  );
  const snapshot = await captureUI("old", { root });
  assert.deepEqual(await captureUI("old", { root }), snapshot);
  const file = await seed(
    root,
    ".dowlit/art/" + snapshot.details[0].image,
    "wrong",
  );
  await assert.rejects(captureUI("old", { root }), /обложку/);
  assert.equal(await (await file.getFile()).text(), "wrong");
  await restoreUI("new", snapshot, { root });
  assert.equal((await infoForRows("new")).get(id).cover, "");
  assert.equal((await infoForRows("new")).get(id).fields.author, "Петров");
});
test("single-document watcher scopes 3D changes and avoids duplicate saves in other frames", (t) => {
  setup(t);
  const calls = [];
  const stop = watchUI((id) => calls.push(id), { crossTab: false });
  const id = crypto.randomUUID();
  const changed = (key) =>
    window.dispatchEvent(
      new CustomEvent("dowlit-ui-change", { detail: { key } }),
    );
  window.dispatchEvent(
    Object.assign(new Event("storage"), { key: "dowlit-theme" }),
  );
  changed(rules(id));
  changed(rules("demo"));
  changed(audio(id, "a".repeat(64)));
  changed(text(id, crypto.randomUUID()));
  window.dispatchEvent(new CustomEvent("dowlit-ui-change", { detail: id }));
  window.dispatchEvent(new Event("dowlit-ui-change"));
  stop();
  assert.deepEqual(calls, [id, id, id, id, undefined]);
});
