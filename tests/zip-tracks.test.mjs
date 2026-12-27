import test from "node:test";
import assert from "node:assert/strict";
import { memoryDatabase } from "../src/db.js";
import {
  MemoryDirectoryHandle,
  paths,
  seed,
  read,
} from "./helpers/memory-fs.mjs";
import {
  startFolderDownload,
  inspectFolderDownload,
} from "../src/folder-downloads.js";
import { zipSync } from "../src/vendor/fflate.js";
import { resolveFile } from "../src/local-files.js";
import { parseMp3 } from "../src/metadata-id3.js";
import { DownloadRouter } from "../src/download-router.js";
import { DownloadQueue } from "../src/queue.js";
import { updateManifestPaths } from "../src/manifest-paths.js";
import { optimizedArchive } from "../src/core.js";
import { inspectZipTracks, extractMp3Blob } from "../src/zip-tracks.js";
import { releaseAudioChecks } from "../src/audio-delivery.js";
import { groupDownloads, summarizeJobs } from "../src/download-groups.js";

// Silent MPEG-1 frames at 48 kHz. Memory-only folders and mock responses.
function mp3({ broken = false, rate = 128 } = {}) {
  const len = 3 * rate,
    out = new Uint8Array(100 * len);
  for (let i = 0; i < out.length; i += len)
    out.set([255, 251, rate === 192 ? 180 : 148, 0], i);
  if (broken) out.fill(0, len * 35, len * 38);
  return out;
}
const original = { "02.mp3": mp3(), "01.mp3": mp3() };
function fixture(entries = original) {
  const root = new MemoryDirectoryHandle(),
    database = memoryDatabase();
  database.prefix = async (store, prefix) =>
    (await database.all(store)).filter((r) => r.key.startsWith(prefix));
  const zip = zipSync(entries);
  const book = {
    id: "21",
    title: "Город",
    authors: ["Автор"],
    narrators: ["Чтец"],
  };
  const job = {
    id: "1:21:z:folder:disk",
    fileKey: "z",
    accountId: "1",
    bookId: "21",
    folderRootId: "disk",
    folderRootName: "Books",
    format: "mp3-zip",
    path: "Author/Book/mp3-zip/Book.mp3.zip",
    filename: "Book.mp3.zip",
    url: "https://www.litres.ru/download_book/21/99/Book.mp3.zip",
    size: zip.length,
    splitMp3: { book, writeTags: true },
  };
  const requests = [];
  const fetchImpl = async (url) => {
    requests.push(url);
    return new Response(zip, {
      headers: {
        "content-type": "application/zip",
        "content-length": String(zip.length),
      },
    });
  };
  const run = (options = {}) =>
    startFolderDownload(job, root, { database, fetchImpl, ...options });
  return { job, root, database, zip, requests, run, fetchImpl };
}
test("ZIP-only books are published as numbered MP3 tracks with tags, catalogue provenance and book.json", async () => {
  const { database, root, job, requests, run } = fixture();
  const router = new DownloadRouter({
    database,
    getRoot: async () => root,
    getHeaders: async () => ({}),
    start: (_job, _root, options) => run(options),
    inspect: inspectFolderDownload,
  });
  const queue = new DownloadQueue({
    database,
    downloads: router,
    getSettings: async () => ({ concurrency: 1 }),
    authorize: async () => {},
    getAccount: () => ({ id: "1" }),
  });
  await queue.enqueue([job]);
  await queue.pump();
  await Promise.all([...router.active.values()].map((op) => op.promise));
  const row = await database.get("jobs", job.id);
  await queue.onChanged({ id: row.downloadId });
  const done = await database.get("jobs", job.id);
  assert.equal(done.status, "completed", done.error);
  assert.equal(done.extractedCount, 2);
  const files = await database.all("files");
  const parent = files.find((f) => f.fileKey === "z");
  assert.equal(parent.presence, "missing");
  assert.equal(parent.localPath, job.path);
  const children = files
    .filter((f) => f.archiveKey === "z")
    .sort((a, b) => a.track - b.track);
  assert.deepEqual(
    children.map((f) => f.fileKey),
    parent.optimizedTo,
  );
  assert.equal(
    optimizedArchive(
      { key: "z", size: job.size, format: job.format },
      parent,
      (key) => files.find((f) => f.fileKey === key),
    ),
    true,
  );
  assert.equal(children.length, 2);
  for (const [i, child] of children.entries()) {
    assert.equal(child.format, "mp3-128");
    assert.equal(child.localPath, "Author/Book/mp3-128/00" + (i + 1) + ".mp3");
    const file = await (await resolveFile(root, child.localPath)).getFile();
    assert.equal(child.localSize, file.size);
    const { fields } = await parseMp3(file);
    assert.equal(fields.track, "00" + (i + 1) + "/2");
    assert.equal(fields.album, "Город");
    assert.equal(fields.narrator, "Чтец");
  }
  assert.ok(
    !(await paths(root)).some((path) => /\.zip$|part\.bin$/.test(path)),
  );
  const receipt = await inspectFolderDownload(job, root);
  assert.equal(receipt.complete, true);
  assert.equal(receipt.extractedTracks.length, 2);
  await run();
  assert.equal(requests.length, 1);
  assert.equal(
    (await paths(root)).filter((path) => path.endsWith(".mp3")).length,
    2,
  );
  const manifest = {
    schemaVersion: 1,
    id: "21",
    files: [
      {
        key: "z",
        path: job.path,
        format: job.format,
        filename: job.filename,
        size: job.size,
      },
    ],
  };
  const path = "Author/Book/book.json",
    text = JSON.stringify(manifest);
  await seed(root, path, text);
  const meta = {
    key: "1:21:metadata:folder:disk",
    fileKey: "metadata",
    bookId: "21",
    accountId: "1",
    format: "metadata",
    localRootId: "disk",
    localPath: path,
    state: "completed",
    downloadId: "folder:meta",
    presence: "present",
  };
  await database.put("files", meta);
  await database.put("jobs", {
    ...meta,
    id: meta.key,
    status: "completed",
    path,
    folderRootId: "disk",
    url: "data:application/json;base64," + btoa(text),
  });
  await updateManifestPaths(done, root, database);
  const saved = JSON.parse(await read(root, path));
  assert.deepEqual(
    saved.files.filter((f) => f.archiveKey === "z").map((f) => f.path),
    children.map((f) => f.localPath),
  );
});
test("ZIP-only extraction resumes without touching pre-existing files, and explicit ZIP requests remain independent", async () => {
  const { job, root, run, requests, fetchImpl } = fixture();
  const original = "Author/Book/mp3-128/001.mp3";
  await seed(root, original, "existing");
  const controller = new AbortController();
  await assert.rejects(
    run({
      signal: controller.signal,
      onProgress: (p) => {
        if (p.stage?.includes("2 из 2")) controller.abort();
      },
    }),
    { name: "AbortError" },
  );
  assert.equal((await inspectFolderDownload(job, root)).complete, false);
  const saved = await run();
  assert.equal(requests.length, 1);
  assert.equal(saved.extractedTracks.length, 2);
  assert.equal(await read(root, original), "existing");
  assert.equal(
    (await paths(root)).filter((path) => path.endsWith(".mp3")).length,
    3,
  );
  const explicit = await startFolderDownload(
    { ...job, splitMp3: undefined },
    root,
    { fetchImpl },
  );
  assert.equal(explicit.path, job.path);
  assert.equal(requests.length, 2);
});
test("ZIP with extra files or any damaged chapter keeps its only source and displays a warning", async () => {
  for (const entries of [
    { ...original, "01.mp3": mp3({ broken: true }) },
    { ...original, "book.pdf": new Uint8Array([1, 2, 3]) },
    { "01.mp3": mp3(), "03.mp3": mp3() },
  ]) {
    const { job, root, run, zip } = fixture(entries);
    const saved = await run();
    assert.equal(saved.path, job.path);
    assert.match(saved.healthWarning, /ZIP сохранён/);
    assert.equal(
      (await paths(root)).filter((path) => path.endsWith(".mp3")).length,
      0,
    );
    assert.deepEqual(
      new Uint8Array(
        await (
          await (await resolveFile(root, job.path)).getFile()
        ).arrayBuffer(),
      ),
      zip,
    );
  }
});
test("archive blob extraction validates CRC and reports progress", async () => {
  const { zip } = fixture();
  const archive = new Blob([zip]);
  const result = await inspectZipTracks(archive);
  assert.equal(result.outputFormat, "mp3-128");
  const track = result.tracks[0];
  let count = 0;
  const blob = await extractMp3Blob(archive, track, {
    onProgress: (p) => {
      count = p.bytes;
    },
  });
  assert.equal(count, track.size);
  assert.equal(blob.type, "audio/mpeg");
  await assert.rejects(
    extractMp3Blob(archive, { ...track, crc: track.crc + 1 }),
  );
});
for (const [label, seconds, expected, rate = 128, sizeDifference = 0] of [
  ["matching", 2.4, true],
  ["matching despite inaccurate catalogue size", 2.4, true, 128, 3000],
  ["unknown", 0, false],
  ["different", 100, false],
  ["matching but lower quality", 2.4, false, 192],
]) {
  test(
    "broken direct MP3 uses only a verified ZIP with " + label + " duration",
    async () => {
      const {
        job: archive,
        root,
        database,
        fetchImpl,
      } = fixture({ "01.mp3": mp3() });
      const damaged = mp3({ broken: true, rate });
      const key = "audio-check:" + crypto.randomUUID();
      const job = {
        ...archive,
        id: key + "-1",
        format: "mp3-" + rate,
        filename: "01.mp3",
        fileKey: "a",
        audioCheck: key,
        archiveIndex: 0,
        splitMp3: undefined,
        path: "Author/Book/mp3-" + rate + "/001.mp3",
        url: "https://www.litres.ru/download_book/21/92/01.mp3",
        size: damaged.length + sizeDifference,
        audio: {
          book: archive.splitMp3.book,
          track: 1,
          total: 1,
          writeTags: true,
        },
      };
      await database.put("meta", {
        key,
        accountId: job.accountId,
        folderRootId: "disk",
        bookId: "21",
        pending: [job.id],
        archive: { ...archive, id: key, splitMp3: undefined },
        tracks: [
          {
            filename: job.filename,
            format: job.format,
            size: job.size,
            seconds,
          },
        ],
      });
      const result = await startFolderDownload(job, root, {
        database,
        fetchImpl: async (url) =>
          url.endsWith(".zip") ? fetchImpl(url) : new Response(damaged),
      });
      assert.equal(result.audioSource, expected ? "zip" : "direct");
      assert.equal(result.tagsChanged, expected);
      assert.equal(!!result.healthWarning, !expected);
      if (!expected)
        assert.deepEqual(
          new Uint8Array(
            await (
              await (await resolveFile(root, result.path)).getFile()
            ).arrayBuffer(),
          ),
          damaged,
        );
      await releaseAudioChecks(
        [{ ...job, status: "completed" }],
        async () => {},
        database,
      );
    },
  );
}

test("the review filter includes warnings without requeuing completed files", () => {
  const jobs = [
    {
      id: "a",
      bookId: "1",
      status: "completed",
      format: "mp3-vbr",
      healthWarning: "Дорожка неполная",
    },
    { id: "b", bookId: "1", status: "completed", format: "m4a" },
    { id: "c", bookId: "2", status: "completed", format: "mp3-128" },
  ];
  const stats = summarizeJobs(jobs);
  assert.equal(stats.review, 1);
  assert.equal(stats.failed, 0);
  assert.equal(stats.completed, 3);
  const visible = groupDownloads(jobs, [], "review");
  assert.equal(visible.length, 1);
  assert.deepEqual(
    visible[0].types.map((t) => t.key),
    ["audio"],
  );
  assert.deepEqual(
    visible[0].types[0].formats.map((f) => f.key),
    ["mp3-vbr"],
  );
});

test("M4A and M4B with invalid box structure stay unchanged and flagged even at the expected byte count", async () => {
  for (const format of ["m4a", "m4b"]) {
    const { root, job } = fixture();
    const bytes = new Uint8Array(80);
    const direct = {
      ...job,
      format,
      splitMp3: undefined,
      path: "Author/Book/" + format + "/title." + format,
      url: "https://www.litres.ru/download_book/21/125/title." + format,
      filename: "title." + format,
      audio: { book: job.splitMp3.book, writeTags: true },
      size: bytes.length,
    };
    const result = await startFolderDownload(direct, root, {
      fetchImpl: async () => new Response(bytes),
    });
    assert.ok(result.healthWarning.includes(format.toUpperCase()));
    assert.equal(result.tagsChanged, false);
    assert.equal(result.path, direct.path);
    assert.equal(
      (await inspectFolderDownload(direct, root)).healthWarning,
      result.healthWarning,
    );
  }
});
