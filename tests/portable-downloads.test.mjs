import test from "node:test";
import assert from "node:assert/strict";
import {
  decodeDownloads,
  encodeDownloads,
  verifyRestoredDownload,
} from "../src/portable-downloads.js";
import { downloadUrl, normalizeFiles, optimizedArchive } from "../src/core.js";
import { DownloadQueue } from "../src/queue.js";
import { memoryDatabase } from "../src/db.js";

const rootId = "old-folder";
const account = { id: "87", label: "Private", email: "Private" };
const [first, last, archive, text] = normalizeFiles([
  {
    file_type: "standard_quality_mp3",
    files: [
      { id: 121, filename: "01.mp3", track: 1, size: 901, bitrate: 128 },
      { id: 122, filename: "02.mp3", track: 2, size: 902, bitrate: 128 },
    ],
  },
  {
    file_type: "zip_with_mp3",
    files: [{ id: 333, filename: "all.zip", size: 4000 }],
  },
  {
    file_type: "full-text",
    files: [{ id: 444, filename: "book.epub", size: 240 }],
  },
]);
const book = {
  id: "50",
  accountId: account.id,
  title: "Архив",
  kind: "audio",
  authors: ["Автор"],
  narrators: ["Чтец"],
  series: [{ name: "Книги", order: 1, password: "Private" }],
  favorite: true,
  available: true,
  formatsLoaded: true,
  files: [last, first, archive, text],
  cover: "https://cdn.litres.ru/cover-Private",
  token: "Private",
};
const entry = (file) => ({
  fileKey: file.key,
  accountId: account.id,
  bookId: book.id,
  size: file.size,
  filename: file.filename,
  format: file.format,
  downloadId: "folder:Private",
  actualFilename: "/Users/Private/" + file.filename,
});
const job = (file, status = "queued") => ({
  ...entry(file),
  id: "old:Private:" + file.key,
  folderRootId: rootId,
  path: "Автор/Архив/" + file.format + "/" + file.filename,
  status,
  url: "https://example.org/Private",
  error: "Private",
  createdAt: "2026-12-27T03:00:00.000Z",
  bytesReceived: 128,
});
const saved = (file) => ({
  ...entry(file),
  key: "old:Private:" + file.key,
  localRootId: rootId,
  localPath: job(file).path,
  localRoot: "Private",
  localSize: file.size,
  state: "completed",
  presence: "present",
});
const snapshot = (overrides = {}) =>
  JSON.parse(
    JSON.stringify(
      encodeDownloads({
        rootId,
        account,
        books: [book],
        jobs: [job(first)],
        ...overrides,
      }),
    ),
  );
const read = (data) => decodeDownloads(data, "new-folder", "Книги");

test("portable downloads contain only the selected account and captured folder, with no live transfer IDs, source addresses or session data", () => {
  const disk = snapshot({
    books: [book, { ...book, id: "99", accountId: "123" }],
    jobs: [
      {
        ...job(first, "downloading"),
        runDuringPause: "Private",
        audio: {
          track: 1,
          total: 2,
          book: { token: "Private" },
          writeTags: true,
          coverUrl: "https://example.org/Private",
        },
      },
      { ...job(last), accountId: "123" },
      { ...job(last), folderRootId: "other" },
      { ...job(last), folderRootId: undefined },
    ],
    files: [
      saved(text),
      { ...saved(last), localRootId: "other" },
      { ...saved(first), accountId: "123" },
    ],
  });
  assert.doesNotMatch(
    JSON.stringify(disk),
    /Private|old-folder|https?:|downloadId|token|password|email|\/?Users/,
  );
  assert.equal(disk.omitted, undefined);
  const restored = read(disk);
  const { books, files, jobs } = restored;
  assert.equal(books.length, 1);
  assert.equal(books[0].favorite, true);
  assert.equal(books[0].formatsLoaded, false);
  assert.equal(files.length, 1);
  assert.equal(files[0].presence, "unknown");
  assert.equal(files[0].localRootId, "new-folder");
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, "87:50:" + first.key + ":folder:new-folder");
  assert.equal(jobs[0].folderRootName, "Книги");
  assert.equal(jobs[0].downloadId, null);
  assert.equal(jobs[0].bytesReceived, 0);
  assert.equal(jobs[0].status, "paused");
  assert.deepEqual(jobs[0].audio.book.narrators, ["Чтец"]);
  assert.equal(jobs[0].url, downloadUrl(book.id, first));
  assert.equal(
    snapshot({ ...restored, rootId: "new-folder" }).jobs[0].audio.cover,
    true,
  );
});

test("a restored queue remains paused across worker reconciliation until explicitly resumed; it uses a fresh authenticated transfer", async () => {
  const db = memoryDatabase();
  const restored = read(snapshot({ jobs: [job(text, "starting")] }));
  const [row] = restored.jobs;
  await db.put("jobs", row);
  await db.put("books", restored.books[0]);
  let requests = [];
  const queue = new DownloadQueue({
    database: db,
    downloads: {
      async download(options, j) {
        verifyRestoredDownload(j, book);
        requests.push([options.url, j.folderRootId]);
        return "folder:new";
      },
      async search({ id }) {
        return [
          {
            id,
            folderRootId: "new-folder",
            state: "complete",
            filename: row.path,
            localPath: row.path,
            fileSize: row.size,
            totalBytes: row.size,
            bytesReceived: row.size,
          },
        ];
      },
    },
    getAccount: () => account,
    getSettings: async () => ({}),
    authorize: async (id) => requests.push(id),
  });
  await queue.reconcile();
  await queue.pump();
  assert.deepEqual(requests, []);
  await queue.controlAll("resume", account.id);
  await queue.pump();
  assert.deepEqual(requests, [
    "87",
    [downloadUrl(book.id, text), "new-folder"],
  ]);
  assert.equal((await db.get("jobs", row.id)).status, "completed");
  assert.equal((await db.get("files", row.id)).localRootId, "new-folder");
});

test("restored MP3 plans recheck the matching ZIP, archive index and quality across chapters", () => {
  const disk = snapshot({
    jobs: [job(last, "failed"), job(first, "paused")].map((j) => ({
      ...j,
      audioCheck: "audio-check:Private",
      audio: { track: 1, total: 2, writeTags: true },
    })),
    audioChecks: [
      {
        key: "audio-check:Private",
        requiredFormat: "mp3-192",
        folderRootId: rootId,
        accountId: "87",
      },
    ],
  });
  assert.doesNotMatch(JSON.stringify(disk), /Private/);
  const { meta, jobs } = read(disk);
  assert.equal(meta.length, 1);
  assert.equal(meta[0].folderRootId, "new-folder");
  assert.equal(meta[0].archive.url, downloadUrl("50", archive));
  assert.equal(meta[0].requiredFormat, "mp3-192");
  assert.deepEqual(meta[0].pending, [jobs[1].id]);
  assert.deepEqual(meta[0].retryable, [jobs[0].id]);
  assert.equal(jobs[0].audioCheck, meta[0].key);
  assert.equal(jobs[0].status, "failed");
  assert.equal(jobs[0].archiveIndex, 1);
  assert.equal(jobs[1].archiveIndex, 0);
  assert.doesNotThrow(() => verifyRestoredDownload(jobs[1], book));
  assert.throws(() =>
    verifyRestoredDownload(jobs[1], { ...book, files: [first, last] }),
  );
});

test("restored jobs reject changed account, missing variant, lost rights, fragments or forged destination suffix", () => {
  const disk = snapshot();
  disk.jobs[0].url = "https://outside.test/forged";
  disk.jobs[0].folderRootId = "forged";
  disk.jobs[0].folderPath = "../forged";
  disk.jobs[0].asset = true;
  const {
    jobs: [row],
    books: [cached],
  } = read(disk);
  assert.equal(row.asset, false);
  assert.equal(row.folderPath, undefined);
  assert.equal(row.url, downloadUrl(book.id, first));
  assert.equal(row.folderRootId, "new-folder");
  for (const invalid of [
    cached,
    { ...book, accountId: "123" },
    { ...book, available: false },
    { ...book, downloadRestricted: true },
    { ...book, files: [] },
    { ...book, files: [{ ...first, fragment: true }] },
    { ...book, files: [{ ...first, id: "321" }] },
  ])
    assert.throws(() => verifyRestoredDownload(row, invalid));
  assert.throws(() =>
    verifyRestoredDownload({ ...row, path: "book.command" }, book),
  );
  for (const patch of [
    { path: "/host/book.mp3" },
    { path: "../book.mp3" },
    { path: ".dowlit/catalog.json" },
    { fileKey: "x:folder:123" },
    { bookId: "a:b" },
    { status: "run" },
    { size: -1 },
    { fileKey: "cover", format: "cover" },
  ])
    assert.throws(() =>
      read({ ...disk, jobs: [{ ...disk.jobs[0], ...patch }] }),
    );
  assert.throws(() => read({ ...disk, jobs: [...disk.jobs, ...disk.jobs] }));
});

test("migrated and optimized archives keep chapter links; existing jobs never trigger automatic extraction", () => {
  const track = {
    ...first,
    key: archive.key + ":extracted:1",
    format: "mp3-192",
  };
  const zip = {
    ...saved(archive),
    optimizedTo: [track.key],
    presence: "missing",
    extractedCount: 1,
  };
  const chapter = {
    ...saved(track),
    archiveKey: archive.key,
    track: 1,
    total: 1,
    localPath: "Автор/Книги/01 — Архив/mp3-192/001.mp3",
    locallyModified: true,
  };
  const disk = snapshot({
    jobs: [
      {
        ...job(archive, "completed"),
        extractArchives: true,
        postprocess: { status: "processing", token: "Private" },
      },
      job(first, "restricted"),
      job(last, "restored"),
      job(text, "cancelled"),
    ],
    files: [zip, chapter],
  });
  const { jobs, files } = read(disk);
  assert.deepEqual(
    jobs.map((j) => j.status),
    ["completed", "restricted", "restored", "cancelled"],
  );
  assert.equal(jobs[0].postprocess.status, "failed");
  assert.equal(files[1].key, "87:50:" + track.key + ":folder:new-folder");
  assert.equal(files[1].localPath, chapter.localPath);
  assert.equal(files[1].locallyModified, true);
  assert.equal(
    optimizedArchive(archive, files[0], () => files[1]),
    false,
  );
  files[1].presence = "present";
  assert.equal(
    optimizedArchive(archive, files[0], () => files[1]),
    true,
  );
});

test("pending metadata, cover and MP3-only archive are reconstructed from allowed fields", () => {
  const asset = (format, filename) => ({
    ...job({ key: format, filename, format }),
    path: "Книга/" + filename,
    asset: true,
  });
  const disk = snapshot({
    jobs: [
      asset("metadata", "book.json"),
      asset("cover", "cover.jpg"),
      {
        ...job(archive),
        splitMp3: { writeTags: true, coverUrl: "Private" },
      },
    ],
    files: [saved(last)],
  });
  const {
    jobs: [manifest, cover, zip],
  } = read(disk);
  const text = Buffer.from(manifest.url.split(",")[1], "base64").toString();
  const json = JSON.parse(text);
  assert.doesNotMatch(text, /Private|https?:/);
  assert.equal(json.id, book.id);
  assert.equal(json.files[0].path, saved(last).localPath);
  assert.equal(Buffer.byteLength(text), manifest.size);
  assert.match(cover.url, /^https:\/\/cdn\.litres\.ru\//);
  assert.equal(zip.splitMp3.writeTags, true);
  assert.equal(zip.splitMp3.coverUrl, cover.url);
  assert.equal(zip.url, downloadUrl("50", archive));
});

test("one malformed old entry leaves valid books, files and jobs restorable with an omission count", () => {
  const disk = snapshot({
    books: [
      {
        ...book,
        files: [...book.files, { ...first, id: null, key: "unknown" }],
      },
    ],
    jobs: [job(first), { ...job(last), path: "../Private" }],
    files: [saved(last), { ...saved(text), localPath: "/Users/Private" }],
  });
  assert.equal(disk.omitted, 3);
  assert.doesNotMatch(JSON.stringify(disk), /Private/);
  const { jobs, files, books } = read(disk);
  assert.equal(jobs.length, 1);
  assert.equal(files.length, 1);
  assert.equal(books[0].files.length, 4);
});

test("portable backup scales to 3277 files with compound, escaped, migrated and extracted keys", () => {
  const books = [],
    files = [],
    jobs = [];
  for (let i = 0; i < 124; i++) {
    const id = String(i + 1);
    const variants = Array.from({ length: i < 53 ? 27 : 26 }, (_, n) => ({
      ...first,
      id: String(n + 101),
      key: n + 101 + ":mp3_128-%D0%90:mp3",
      filename: n + ".mp3",
    }));
    books.push({ ...book, id, files: variants });
    for (const file of variants) {
      jobs.push({ ...job(file, "completed"), bookId: id });
      files.push({
        ...saved(file),
        bookId: id,
        localPath: "Автор/Том " + id + "/mp3-128/" + file.filename,
      });
    }
  }
  const disk = snapshot({ books, files, jobs });
  assert.equal(disk.omitted, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(disk)) < 64 * 1024 * 1024);
  const restored = read(disk);
  assert.equal(restored.jobs.length, 3277);
  assert.equal(restored.files.length, 3277);
  assert.equal(restored.books.length, 124);
  assert.equal(restored.jobs.at(-1).id, restored.files.at(-1).key);
});

test("completed ZIP-sourced chapters pin the quality required for the remaining chapter after reinstall", () => {
  const complete = {
    ...job(first, "completed"),
    audioCheck: "old",
    audioSource: "zip",
    outputFormat: "mp3-192",
  };
  const paused = { ...job(last, "paused"), audioCheck: "old" };
  const restored = read(snapshot({ jobs: [complete, paused] }));
  assert.equal(restored.meta.length, 1);
  assert.equal(restored.meta[0].requiredFormat, "mp3-192");
  assert.equal(restored.jobs[0].audioCheck, undefined);
  assert.equal(restored.jobs[1].archiveIndex, 1);
});

test("a linked native entry does not displace the explicit folder copy", () => {
  const folderCopy = {
    ...saved(first),
    key: "87:50:" + first.key + ":folder:" + rootId,
  };
  const nativeCopy = {
    ...saved(first),
    key: "87:50:" + first.key,
    localPath: "Linked/01.mp3",
  };
  for (const copies of [
    [folderCopy, nativeCopy],
    [nativeCopy, folderCopy],
  ]) {
    const disk = snapshot({ files: copies });
    assert.equal(disk.omitted, 1);
    const restored = read(disk);
    assert.equal(restored.files.length, 1);
    assert.equal(restored.files[0].localPath, folderCopy.localPath);
  }
});

test("Chrome and folder jobs for the same file restore independently without native download IDs", () => {
  const chromeJobs = [
    { ...job(first), folderRootId: undefined, path: "Litres/01.mp3" },
    { ...job(text, "completed"), folderRootId: undefined },
  ];
  const data = snapshot({ chromeJobs });
  const restored = read(data);
  assert.equal(restored.jobs.length, 3);
  const [local, native, done] = restored.jobs;
  assert.notEqual(local.id, native.id);
  assert.equal(native.id, [account.id, book.id, first.key].join(":"));
  assert.equal(native.status, "paused");
  assert.equal(native.folderRootId, undefined);
  assert.equal(native.downloadId, null);
  assert.equal(native.portableRetry, true);
  verifyRestoredDownload(native, book);
  assert.equal(done.status, "completed");
  assert.equal(restored.files[0].key, done.id);
  assert.equal(restored.files[0].presence, "unknown");
  assert.doesNotMatch(JSON.stringify(data), /Private/);
  data.chromeJobs[0].path = "../escape.mp3";
  assert.throws(() => read(data));
});

test("a portable receipt keeps only the opaque key, original relative path and CRC", () => {
  const receipt = { key: "c".repeat(64), crc: 0, path: "Книги/Первое имя.txt" };
  const disk = snapshot({
    jobs: [job(text, "completed")],
    files: [
      {
        ...saved(text),
        receipt: {
          ...receipt,
          url: "https://example.org/Private",
          downloadId: "Private",
        },
      },
    ],
  });
  assert.deepEqual(disk.files[0].receipt, receipt);
  assert.deepEqual(read(disk).files[0].receipt, receipt);
  for (const bad of [
    { key: "untrusted" },
    { path: "../item.txt" },
    { crc: 4294967296 },
    { crc: -1 },
  ]) {
    disk.files[0].receipt = { ...receipt, ...bad };
    assert.throws(() => read(disk));
  }
});
