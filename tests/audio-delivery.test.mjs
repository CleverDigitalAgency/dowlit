import test from "node:test";
import assert from "node:assert/strict";
import { memoryDatabase } from "../src/db.js";
import { MemoryDirectoryHandle, paths } from "./helpers/memory-fs.mjs";
import {
  buildFilePath,
  normalizeFiles,
  selectFiles,
  audioPosition,
  fileChapter,
} from "../src/core.js";
import {
  startFolderDownload,
  discardFolderDownload,
  inspectFolderDownload,
} from "../src/folder-downloads.js";
import { releaseAudioChecks } from "../src/audio-delivery.js";
import { zipSync } from "../src/vendor/fflate.js";
import { resolveFile } from "../src/local-files.js";
import { parseMp3, writeMp3 } from "../src/metadata-id3.js";
import { DownloadRouter } from "../src/download-router.js";
import { DownloadQueue } from "../src/queue.js";

const book = {
  id: "777",
  title:
    "Почему одни страны богатые, а другие бедные. Происхождение власти, процветания и нищеты",
  authors: ["Автор"],
  narrators: ["Диктор"],
  series: [{ name: "Сборник", order: 2 }],
};
const names = (items, settings = {}) =>
  items.map((file) =>
    buildFilePath({ ...book, files: items }, file, {
      destination: "folder",
      ...settings,
    }),
  );

test("Chapter names and fixed numeric width survive skipped chapters, 00 starts and a thousand parts", () => {
  const files = normalizeFiles([
    {
      file_type: "standard_quality_mp3_128kbps",
      files: Array.from({ length: 1002 }, (_, id) => ({
        id,
        filename: id + ".mp3",
        seconds: 5,
        chapter: id === 9 ? "Глава 10. Шторм" : undefined,
      })),
    },
  ]);
  const result = names(files);
  assert.equal(
    result[0],
    "Автор/Почему одни страны богатые, а другие бедные/mp3-128/0001.mp3",
  );
  assert.ok(result[9].endsWith("/0010 — Шторм.mp3"));
  assert.ok(result[999].endsWith("/1000.mp3"));
  assert.deepEqual([...result].sort(), result);
  assert.equal(files[0].seconds, 5);
  const small = [files[2], files[0], files[1]];
  assert.deepEqual(
    names(small).map((p) => p.split("/").at(-1)),
    ["003.mp3", "001.mp3", "002.mp3"],
  );
  assert.deepEqual(
    names(small, { mp3Template: "{track:03} — {chapter}" }).map((p) =>
      p.split("/").at(-1),
    ),
    ["003.mp3", "001.mp3", "002.mp3"],
  );
  assert.equal(fileChapter(book, { filename: "02_Море.mp3" }), "Море");
  assert.match(names(small, { layout: "author-narrator" })[0], /Диктор\/mp3-/);
  assert.match(
    names(small, { layout: "author-series" })[0],
    /Сборник\/02 — Почему/,
  );
});
test("Economy chooses one whole edition. Other modes do not accidentally request both a ZIP and MP3", () => {
  const files = ["epub", "m4a", "mp3-64", "mp3-128", "m4b", "mp3-zip"].map(
    (format, i) => ({
      key: i,
      format,
      kind: i ? "audio" : "text",
      filename: i ? ".mp3" : "book.epub",
    }),
  );
  assert.deepEqual(
    selectFiles({ files }, { economy: true }).map((f) => f.format),
    ["epub", "m4b"],
  );
  assert.deepEqual(
    selectFiles(
      { files: files.filter((f) => f.format !== "m4b") },
      { economy: true },
    ).map((f) => f.format),
    ["epub", "mp3-128"],
  );
  assert.equal(selectFiles({ files }, { allFormats: true }).length, 6);
  assert.deepEqual(
    selectFiles({ files }, { bestAudio: true }).map((f) => f.format),
    ["epub", "m4a", "mp3-128", "m4b"],
  );
});

// Synthetic MPEG headers, silent payloads. No requests leave this test.
function mp3(rate) {
  const len = 3 * rate,
    out = new Uint8Array(100 * len);
  for (let i = 0; i < out.length; i += len)
    out.set([255, 251, rate === 192 ? 180 : 148, 0], i);
  return out;
}
async function fixture(rate, { broken = false, withTags = false } = {}) {
  const root = new MemoryDirectoryHandle(),
    database = memoryDatabase(),
    requests = [],
    stages = [];
  const originals = [mp3(128), mp3(128)];
  if (withTags)
    originals[0] = new Uint8Array(
      await (
        await writeMp3(new Blob([originals[0]]), { title: "Глава 1. Гавань" })
      ).arrayBuffer(),
    );
  const files = normalizeFiles([
    {
      file_type: "standard_quality_mp3_128kbps",
      files: originals.map((bytes, i) => ({
        id: i + 1,
        filename: "0" + i + ".mp3",
        size: bytes.length,
        seconds: 2.4,
      })),
    },
  ]);
  const zip = broken
    ? new Uint8Array([1, 2, 3])
    : zipSync({ "00.mp3": mp3(rate), "01.mp3": mp3(rate) });
  const base = "https://www.litres.ru/download_book/777/";
  const key = "audio-check:" + crypto.randomUUID();
  const jobs = files.map((f, i) => ({
    id: key + "-" + i,
    fileKey: f.key,
    accountId: "u",
    bookId: book.id,
    folderRootId: "disk",
    folderRootName: "Books",
    format: f.format,
    size: f.size,
    filename: f.filename,
    path: names(files)[i],
    url: base + (i + 1) + "/" + f.filename,
    audioCheck: key,
    archiveIndex: i,
    audio: {
      book,
      ...audioPosition({ ...book, files }, f),
      writeTags: withTags,
      filename: f.filename,
    },
  }));
  await database.put("meta", {
    key,
    bookId: book.id,
    accountId: "u",
    folderRootId: "disk",
    pending: jobs.map((j) => j.id),
    archive: {
      id: key,
      bookId: book.id,
      url: base + "99/all.zip",
      format: "mp3-zip",
      path: "Book/zip/all.zip",
      size: zip.length,
    },
    tracks: files,
  });
  const fetchImpl = async (url) => {
    requests.push(url);
    const bytes = url.endsWith(".zip") ? zip : originals[Number(url.at(-5))];
    return new Response(bytes, {
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(bytes.length),
      },
    });
  };
  const run = (job, options = {}) =>
    startFolderDownload(job, root, {
      database,
      fetchImpl,
      onProgress: (p) => stages.push(p.stage),
      ...options,
    });
  const release = (items) =>
    releaseAudioChecks(
      items,
      (archive) => discardFolderDownload(archive, root),
      database,
    );
  return {
    root,
    database,
    requests,
    stages,
    key,
    jobs,
    fetchImpl,
    run,
    release,
  };
}
for (const [label, rate, broken] of [
  ["higher", 192, false],
  ["equal", 128, false],
  ["damaged", 192, true],
]) {
  test(
    "Shared " +
      label +
      " ZIP probe selects one complete edition, never publishes the ZIP, recovers without refetching and cleans up",
    async () => {
      const h = await fixture(rate, { broken });
      const results = await Promise.all(h.jobs.map((j) => h.run(j)));
      const win = rate === 192 && !broken;
      assert.equal(h.requests.filter((u) => u.endsWith(".zip")).length, 1);
      assert.equal(h.requests.length, win ? 1 : 3);
      assert.deepEqual(
        results.map((r) => r.audioSource),
        win ? ["zip", "zip"] : ["direct", "direct"],
      );
      for (const [i, out] of results.entries()) {
        assert.ok(
          out.path.endsWith(
            "/mp3-" + (win ? "192" : "128") + "/00" + (i + 1) + ".mp3",
          ),
        );
        assert.equal(out.size, mp3(win ? 192 : 128).length);
        const recovered = await inspectFolderDownload(h.jobs[i], h.root);
        assert.equal(recovered.complete, true);
        assert.equal(recovered.audioSource, out.audioSource);
        assert.equal((await h.run(h.jobs[i])).path, out.path);
      }
      assert.ok(h.stages.some((s) => s?.includes("ZIP")));
      await h.release(h.jobs.map((j) => ({ ...j, status: "completed" })));
      assert.equal(await h.database.get("meta", h.key), undefined);
      const stored = await paths(h.root);
      assert.equal(stored.filter((x) => x.endsWith(".mp3")).length, 2);
      assert.ok(
        !stored.some((x) => x.endsWith(".zip") || x.endsWith("part.bin")),
      );
    },
  );
}
test("Concurrent pause cancels only one subscriber. ID3 chapter replaces placeholder and sizes survive recovery", async () => {
  const h = await fixture(128, { withTags: true });
  const controller = new AbortController();
  const first = h.run(h.jobs[0], {
    signal: controller.signal,
    onProgress: () => controller.abort(),
  });
  const second = h.run(h.jobs[1]);
  await assert.rejects(first, { name: "AbortError" });
  await second;
  const out = await h.run(h.jobs[0]);
  assert.match(out.path, /001 — Гавань\.mp3$/);
  assert.equal(out.tagsChanged, true);
  const blob = await (await resolveFile(h.root, out.path)).getFile();
  const { fields } = await parseMp3(blob);
  assert.equal(fields.album, book.title);
  assert.equal(fields.narrator, "Диктор");
  assert.equal(Number(fields.track.split("/")[0]), 1);
  assert.equal(
    (await inspectFolderDownload(h.jobs[0], h.root)).totalBytes,
    blob.size,
  );
  await h.release(h.jobs.map((j) => ({ ...j, status: "completed" })));
});
test("Queue and folder router keep the delivered size, metadata and selected source when the original asset size differs", async () => {
  const h = await fixture(192, { withTags: true });
  const router = new DownloadRouter({
    database: h.database,
    getRoot: async () => h.root,
    getHeaders: async () => ({}),
    start: (job, root, opts) => h.run(job, opts),
    inspect: inspectFolderDownload,
    discard: discardFolderDownload,
    release: h.release,
  });
  const queue = new DownloadQueue({
    database: h.database,
    downloads: router,
    getSettings: async () => ({ concurrency: 2 }),
    authorize: async () => {},
    getAccount: () => ({ id: "u" }),
  });
  await queue.enqueue(h.jobs);
  await queue.pump();
  await Promise.all([...router.active.values()].map((r) => r.promise));
  for (const job of h.jobs) {
    const row = await h.database.get("jobs", job.id);
    await queue.onChanged({ id: row.downloadId });
    const done = await h.database.get("jobs", job.id);
    assert.equal(done.status, "completed", done.error);
    const stored = await h.database.get("files", job.id);
    assert.equal(stored.audioSource, "zip");
    assert.notEqual(stored.size, stored.expectedSize);
    assert.equal(stored.outputFormat, "mp3-192");
    assert.ok(stored.localPath.includes("/mp3-192/"));
  }
  assert.equal(h.requests.length, 1);
});

test("Cancelling the last subscriber discards temporary data, but a later retry can restore a verified edition", async () => {
  const h = await fixture(192);
  await h.run(h.jobs[0]);
  const settled = h.jobs.map((j, i) => ({
    ...j,
    status: i ? "cancelled" : "completed",
  }));
  await h.release(settled);
  assert.ok(!(await paths(h.root)).some((p) => p.endsWith("part.bin")));
  await h.release([{ ...h.jobs[1], status: "queued" }]);
  const result = await h.run(h.jobs[1]);
  assert.equal(result.audioSource, "zip");
  assert.equal(result.outputFormat, "mp3-192");
  await h.release([{ ...h.jobs[1], status: "completed" }]);
  assert.equal(await h.database.get("meta", h.key), undefined);
  assert.equal(h.requests.filter((u) => u.endsWith(".zip")).length, 2);
});
