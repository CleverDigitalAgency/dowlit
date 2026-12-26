import test from "node:test";
import assert from "node:assert/strict";
import { db } from "../src/db.js";
import { scanFolder } from "../src/cabinet-catalog.js";
import {
  applyLibraryLayout,
  previewLibraryLayout,
} from "../src/library-migration.js";
import { readCatalog } from "../src/portable-store.js";
import { updateManifestPaths } from "../src/manifest-paths.js";
import { loadReading, saveReading } from "../src/reader-store.js";
import { saveProgress } from "../src/audio-catalog.js";
import { writeMetadata } from "../src/metadata.js";
import {
  MemoryDirectoryHandle,
  seed,
  read,
  paths,
} from "./helpers/memory-fs.mjs";

const portable = { portable: true, history: true };
const settings = {
  layout: "author-series",
  mp3Template: "",
  filenameTemplate: "",
};
const dest = "М. Лесная/Острова/03 — Север";
const audio = Uint8Array.of(255, 251, 144, 0, ...new Uint8Array(512));
const sampleBook = () => ({
  schemaVersion: 1,
  id: "44",
  title: "Север",
  authors: ["М. Лесная"],
  narrators: ["Чтец"],
  series: [{ name: "Острова", order: 3 }],
  files: [
    {
      key: "a",
      format: "mp3-128",
      filename: "00.mp3",
      path: "Север/mp3-128/001.mp3",
    },
    {
      key: "b",
      format: "mp3-128",
      filename: "01.mp3",
      path: "Север/mp3-128/002.mp3",
    },
    {
      key: "c",
      format: "txt",
      filename: "novel.txt",
      path: "Север/txt/Север.txt",
    },
  ],
});
async function fixture(
  t,
  { book = sampleBook(), connected = true, content = true } = {},
) {
  const root = new MemoryDirectoryHandle("Library");
  const meta = new Map(),
    links = [],
    jobs = [];
  for (const rootId of ["a", "b"])
    meta.set("library-root:" + rootId, { rootId, handle: root });
  const fake = {
    get: async (store, key) =>
      store === "files"
        ? structuredClone(links.find((r) => r.key === key))
        : store === "jobs"
          ? structuredClone(jobs.find((r) => r.id === key))
          : key.startsWith("library-root:")
            ? meta.get(key)
            : structuredClone(meta.get(key)),
    put: async (store, row) => {
      if (store === "files")
        Object.assign(
          links.find((r) => r.key === row.key),
          row,
        );
      else meta.set(row.key, structuredClone(row));
    },
    putMany: async (_, rows, remove = []) => {
      remove.forEach((k) => meta.delete(k));
      rows.forEach((r) => meta.set(r.key, structuredClone(r)));
    },
    all: async (store) =>
      store === "files" ? links : store === "jobs" ? jobs : [],
    prefix: async (store, prefix) =>
      store === "files"
        ? links.filter((r) => r.key?.startsWith(prefix))
        : [...meta.entries()]
            .filter(([k]) => k.startsWith(prefix))
            .map(([, v]) => structuredClone(v)),
  };
  for (const [name, fn] of Object.entries(fake)) t.mock.method(db, name, fn);
  const original = globalThis.chrome;
  globalThis.chrome = {
    runtime: {
      async sendMessage({ action, renames }) {
        if (action === "localFilesChanged")
          for (const move of renames)
            for (const link of links)
              if (link.localPath === move.from) {
                link.localPath = move.to;
                const job = jobs.find((j) => j.id === link.key);
                if (job) job.path = move.to;
              }
        return { ok: true };
      },
    },
  };
  t.after(() => {
    if (original) globalThis.chrome = original;
    else delete globalThis.chrome;
  });
  for (const [fileKey, localPath, format, data] of [
    ["metadata", "Север/book.json", "metadata", JSON.stringify(book)],
    ["cover", "Север/cover.jpg", "cover", "cover"],
    [
      "a",
      "Север/mp3-128/001.mp3",
      "mp3-128",
      await writeMetadata(
        audio,
        { title: "Вступление" },
        { filename: "00.mp3" },
      ),
    ],
    ["b", "Север/mp3-128/002.mp3", "mp3-128", audio],
    ["c", "Север/txt/Север.txt", "txt", "Сказка"],
  ]) {
    if (!content && fileKey === "a") continue;
    await seed(root, localPath, data);
    if (connected)
      links.push({
        accountId: "person",
        bookId: "44",
        fileKey,
        localRootId: "a",
        localPath,
        format,
        presence: "present",
      });
  }
  const scan = () => scanFolder("a", root, { options: portable });
  const preview = async (custom = settings) =>
    previewLibraryLayout("a", root, (await scan()).rows, custom);
  return { root, links, jobs, scan, preview, meta };
}

test("layout changes preserve track identity, bookmarks, history and text progress on this device and on a portable copy", async (t) => {
  const { root, links, preview, scan, meta } = await fixture(t);
  const before = await scan();
  const source = before.rows.find((row) => row.path.endsWith("002.mp3"));
  const tagKey = (path) => "local-tags:a:" + encodeURIComponent(path);
  meta.set(tagKey(source.path), {
    key: tagKey(source.path),
    size: source.size,
    lastModified: source.lastModified,
    fields: { artist: "М. Лесная" },
  });
  const [edition] = before.editions;
  const trackId = edition.tracks[1].id;
  const position = {
    trackId,
    position: 25,
    run: 1,
    updatedAt: Date.now(),
    history: [
      {
        id: "s",
        startedAt: 12345,
        endedAt: 12355,
        events: [{ kind: "listen", trackId, from: 5, to: 25 }],
      },
    ],
    bookmarks: [
      { id: "b", trackId, position: 11, note: "Здесь", createdAt: 12346 },
    ],
  };
  await saveProgress(edition, position, { flush: true });
  await saveReading("a", root, "Север/txt/Север.txt", {
    title: "Север",
    updatedAt: 905,
    index: 3,
    offset: 0.2,
    progress: 0.62,
    history: [803],
    bookmarks: [{ index: 1, offset: 0.3, progress: 0.22, createdAt: 700 }],
  });
  const previous = await paths(root);
  const groups = await preview();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].conflict, undefined);
  assert.deepEqual(await paths(root), previous);
  const result = await applyLibraryLayout("a", root, groups);
  assert.deepEqual(result.errors, []);
  assert.equal(result.renamed.length, 5);
  assert.equal(
    links.every((link) => link.localPath.startsWith(dest + "/")),
    true,
  );
  const manifest = JSON.parse(await read(root, dest + "/book.json"));
  assert.equal(manifest.files[0].path, dest + "/mp3-128/001 — Вступление.mp3");
  assert.equal(manifest.files[1].path, dest + "/mp3-128/002.mp3");
  assert.equal(meta.has(tagKey(source.path)), false);
  assert.equal(
    meta.get(tagKey(manifest.files[1].path)).fields.artist,
    "М. Лесная",
  );
  assert.equal(manifest.files[2].path, dest + "/txt/Север.txt");
  assert.equal(await read(root, dest + "/cover.jpg"), "cover");
  const old = (await paths(root)).filter(
    (x) => x.startsWith(".dowlit-backups/") && x.includes("/originals/"),
  );
  assert.equal(old.length, 5);
  assert.equal(
    (await readCatalog(root)).files.some(
      (f) => f.path === manifest.files[1].path,
    ),
    true,
  );
  const next = await preview();
  assert.equal(next[0].conflict, undefined);
  assert.deepEqual(next[0].items, []);
  for (const id of ["a", "b"]) {
    const [updated] = (
      id === "a"
        ? result.scan
        : await scanFolder(id, root, { options: portable })
    ).editions;
    assert.equal(updated.id, edition.id);
    assert.equal(updated.tracks[1].id, trackId);
    assert.equal(updated.progress.position, 25);
    assert.equal(updated.progress.bookmarks[0].note, "Здесь");
    assert.equal(updated.progress.history[0].events[0].trackId, trackId);
    const record = (await loadReading(id, root, manifest.files[2].path)).record;
    assert.equal(record.index, 3);
    assert.deepEqual(record.history, [803]);
    assert.equal(record.bookmarks[0].index, 1);
  }
});

test("portable manifest only, no account; missing tracks do not change numbering and a loose file remains alone", async (t) => {
  const { root, preview } = await fixture(t, {
    connected: false,
    content: false,
  });
  await seed(root, "Север/mp3-128/личная запись.mp3", "не трогать");
  const groups = await preview({
    layout: "author-narrator",
    mp3Template: "{track:03} — {title}",
  });
  assert.equal(groups[0].conflict, undefined);
  assert.equal(groups[0].items.length, 4);
  const result = await applyLibraryLayout("a", root, groups);
  assert.deepEqual(result.errors, []);
  assert.ok(
    (await paths(root)).includes(
      "М. Лесная/Север/Чтец/mp3-128/002 — Север.mp3",
    ),
  );
  assert.equal(
    await read(root, "Север/mp3-128/личная запись.mp3"),
    "не трогать",
  );
});

test("same-folder metadata updates, selected ZIP bitrate and chapter survive applying a mask twice", async (t) => {
  const { root, links, preview } = await fixture(t);
  for (const record of links.filter((r) => r.format === "mp3-128"))
    record.outputFormat = "mp3-256";
  links.find((r) => r.fileKey === "b").chapter = "После дождя";
  const custom = { layout: "title", mp3Template: "{track:03} — {chapter}" };
  const groups = await preview(custom);
  const result = await applyLibraryLayout("a", root, groups);
  assert.deepEqual(result.errors, []);
  const book = JSON.parse(await read(root, "Север/book.json"));
  assert.equal(book.files[1].path, "Север/mp3-256/002 — После дождя.mp3");
  assert.equal(book.files[1].outputFormat, "mp3-256");
  assert.deepEqual((await preview(custom))[0].items, []);
  const mask = (
    await preview({ ...custom, mp3Template: "{track:03} {format}" })
  )[0];
  assert.ok(mask.items.some((item) => item.to.endsWith("002 mp3-256.mp3")));
});

test("a collision, active queue or stale review never overwrites files", async (t) => {
  const { root, preview, jobs } = await fixture(t);
  const collision = await preview({ ...settings, mp3Template: "{title}" });
  assert.match(collision[0].conflict, /совпадают/);
  await assert.rejects(applyLibraryLayout("a", root, collision));
  const valid = await preview();
  jobs.push({ folderRootId: "a", bookId: "44", status: "paused" });
  assert.match((await preview())[0].conflict, /загрузки/);
  await assert.rejects(applyLibraryLayout("a", root, valid), /загрузки/);
  jobs.length = 0;
  await seed(root, dest + "/txt/Север.txt", "Занято");
  const before = await paths(root);
  const result = await applyLibraryLayout("a", root, valid);
  assert.ok(result.errors.length);
  assert.deepEqual(await paths(root), before);
  assert.equal(await read(root, dest + "/txt/Север.txt"), "Занято");
  assert.match((await preview())[0].conflict, /занят/);
});

test("when cancelled halfway a scan still records the accepted moves with stable local IDs", async (t) => {
  const { root, preview, scan } = await fixture(t);
  const before = await scan();
  const signal = new AbortController();
  const groups = await preview();
  const result = await applyLibraryLayout("a", root, groups, {
    signal: signal.signal,
    onProgress: ({ completed }) => {
      if (completed === 2) signal.abort();
    },
  });
  assert.equal(result.renamed.length, 2);
  assert.ok(result.errors.length);
  for (const move of result.renamed) {
    const old = before.rows.find((r) => r.path === move.from);
    const row = result.scan.rows.find((r) => r.path === move.to);
    assert.equal(row.localId, old.localId);
  }
  assert.equal(result.scan.editions[0].id, before.editions[0].id);
  assert.equal(await read(root, "Север/txt/Север.txt"), "Сказка");
});

test("after moving a managed book the next completed download can refresh its own manifest", async (t) => {
  const { root, links, jobs, preview } = await fixture(t);
  for (const file of links) {
    file.key = "person:44:" + file.fileKey + ":folder:a";
    file.downloadId = "folder:" + file.fileKey;
    file.state = "completed";
  }
  const metadata = links.find((f) => f.fileKey === "metadata");
  const job = {
    id: metadata.key,
    accountId: "person",
    folderRootId: "a",
    bookId: "44",
    downloadId: metadata.downloadId,
    status: "completed",
    format: "metadata",
    fileKey: "metadata",
    path: metadata.localPath,
    url:
      "data:application/json;base64," +
      Buffer.from(await read(root, metadata.localPath)).toString("base64"),
  };
  jobs.push(job);
  const result = await applyLibraryLayout("a", root, await preview());
  assert.deepEqual(result.errors, []);
  assert.match(metadata.manifestDigest, /^[0-9a-f]{64}$/);
  const prior = metadata.manifestDigest;
  const second = links.find((f) => f.fileKey === "b");
  second.localSize = audio.length;
  second.chapter = "Снег";
  assert.equal(await updateManifestPaths(job, root, db), true);
  const book = JSON.parse(await read(root, dest + "/book.json"));
  assert.equal(book.files[1].chapter, "Снег");
  assert.notEqual(metadata.manifestDigest, prior);
});
