import test from "node:test";
import assert from "node:assert/strict";
import {
  groupDownloads,
  matchesJob,
  summarizeJobs,
} from "../src/download-groups.js";

const books = [{ id: "42", title: "Долгая дорога", kind: "audio" }];
const job = (id, format, status, fields) => ({
  id,
  accountId: "reader",
  bookId: "42",
  format,
  status,
  ...fields,
});
const keys = (groups) => groups.map((group) => group.key);

test("a restored edition with old assets is neither a completed book nor an error", () => {
  const jobs = [
    job(1, "pdf", "restored", { size: 1000 }),
    job(2, "cover", "completed", { size: 20, asset: true }),
    job(3, "metadata", "completed", { size: 10, asset: true }),
  ];
  const summary = summarizeJobs(jobs);
  assert.equal(summary.onlyRestored, true);
  assert.equal(summary.total, 2);
  assert.equal(summary.bytes, 30);
  assert.equal(summary.failed, 0);
  for (const filter of ["failed", "active", "completed", "restricted"])
    assert.deepEqual(groupDownloads(jobs, books, filter), []);
});

test("300 MP3 tracks form one format row; status filters keep the full progress denominators", () => {
  const tracks = Array.from({ length: 300 }, (_, i) =>
    job(i, "mp3-128", i === 299 ? "downloading" : "completed", {
      totalBytes: 100,
      bytesReceived: i === 299 ? 50 : 100,
    }),
  );
  const jobs = [
    ...tracks,
    job(301, "m4b", "completed"),
    job(302, "cover", "completed"),
    job(303, "metadata", "completed"),
    job(304, "epub", "completed"),
  ];
  const [book] = groupDownloads(jobs, books);
  assert.equal(book.title, books[0].title);
  assert.deepEqual(keys(book.types), ["audio", "assets", "text"]);
  assert.deepEqual(keys(book.types[0].formats), ["mp3-128", "m4b"]);
  assert.deepEqual(keys(book.types[1].formats), ["cover", "metadata"]);
  const [active] = groupDownloads(jobs, books, "active");
  assert.equal(active.key, book.key);
  assert.deepEqual(active.jobs, jobs);
  assert.deepEqual(keys(active.types), ["audio"]);
  assert.equal(active.types[0].jobs.length, 301);
  assert.deepEqual(keys(active.types[0].formats), ["mp3-128"]);
  const [format] = active.types[0].formats;
  assert.deepEqual(format.jobs, tracks);
  assert.equal(format.folder, "Загрузки Chrome");
  const summary = summarizeJobs(format.jobs);
  assert.equal(summary.total, 300);
  assert.equal(summary.completed, 299);
  assert.equal(summary.active, 1);
  assert.equal(summary.bytes, 30000);
  assert.equal(summary.received, 29950);
  assert.equal(summary.percent, 99);
  assert.deepEqual(summary.transferring, [tracks.at(-1)]);
  assert.deepEqual(groupDownloads(jobs, books, "failed"), []);
});

test("one book across multiple destinations has distinct format rows even for folders named alike", () => {
  const a = { folderRootName: "Архив", folderRootId: "a" };
  const b = { folderRootName: "Архив", folderRootId: "b" };
  const jobs = [
    job(1, "mp3-64", "paused", a),
    job(2, "mp3-64", "queued", b),
    job(3, "mp3-64", "failed"),
    job(4, "mp3-64", "completed", a),
    job(5, "mp3-zip", "cancelled", a),
  ];
  const all = groupDownloads(jobs, books);
  assert.equal(all.length, 1);
  assert.equal(all[0].types.length, 1);
  assert.deepEqual(
    all[0].types[0].formats.map((f) => [
      f.folder,
      f.key,
      f.jobs.map((j) => j.id),
    ]),
    [
      ["Архив", "mp3-64", [1, 4]],
      ["Архив", "mp3-64", [2]],
      ["Загрузки Chrome", "mp3-64", [3]],
      ["Архив", "mp3-zip", [5]],
    ],
  );
  const [paused] = groupDownloads(jobs, books, "paused");
  assert.deepEqual(paused.types[0].formats, [all[0].types[0].formats[0]]);
  assert.equal(summarizeJobs(paused.jobs).total, jobs.length);
});

test("account and book identities are separate; orphan jobs never collapse by title", () => {
  const catalog = [{ accountId: "reader", id: 42, title: "Из каталога" }];
  const jobs = [
    job("a", "m4a", "queued"),
    job("b", "fb2.zip", "completed", {
      accountId: "other",
      bookTitle: "Другая",
    }),
    job("c", "a4.pdf", "queued", { bookId: "43", bookTitle: "Другая" }),
    job("d", "unknown", "failed", { bookId: null }),
    job("e", "image", "completed", { bookId: undefined, asset: true }),
  ];
  const all = groupDownloads(jobs, catalog);
  assert.equal(new Set(keys(all)).size, 5);
  assert.deepEqual(
    all.map((b) => b.title),
    ["Из каталога", "Другая", "Другая", "Книга", "Книга"],
  );
  assert.deepEqual(
    all.map((b) => b.types[0].key),
    ["audio", "text", "text", "other", "assets"],
  );
  assert.deepEqual(groupDownloads([], catalog), []);
});

test("active view prioritizes transfers over queued books and formats without mutating the queue", () => {
  const jobs = [
    job(1, "mp3-128", "queued"),
    job(2, "fb3", "queued", { bookId: 7 }),
    job(3, "m4b", "starting", { bookId: 7 }),
    job(4, "mp3-64", "queued", { bookId: 9 }),
    job(5, "mp3-256", "downloading", { bookId: 9 }),
    job(6, "cover", "paused", { bookId: 7 }),
  ];
  const before = structuredClone(jobs);
  const all = groupDownloads(jobs, books);
  assert.deepEqual(
    all.map((b) => b.jobs[0].id),
    [1, 2, 4],
  );
  const active = groupDownloads(jobs, books, "active");
  assert.deepEqual(
    active.map((b) => b.jobs[0].id),
    [2, 4, 1],
  );
  assert.deepEqual(keys(active[0].types), ["audio", "text"]);
  assert.deepEqual(keys(active[1].types[0].formats), ["mp3-256", "mp3-64"]);
  assert.deepEqual(jobs, before);
});

test("summary counts all statuses, weighs known files by bytes and distinguishes ongoing transfers", () => {
  const statuses = [
    "completed",
    "queued",
    "starting",
    "downloading",
    "paused",
    "failed",
    "cancelled",
  ];
  const jobs = statuses.map((status, i) =>
    job(i, "mp3-128", status, {
      size: i ? 100 : 400,
      bytesReceived: i === 3 ? 50 : 0,
    }),
  );
  for (const filter of statuses) {
    assert.equal(jobs.filter((j) => matchesJob(j, filter)).length, 1);
  }
  assert.deepEqual(
    jobs.filter((j) => matchesJob(j, "active")),
    jobs.slice(1, 4),
  );
  assert.ok(jobs.every((j) => matchesJob(j)));
  assert.deepEqual(summarizeJobs(jobs), {
    total: 7,
    completed: 1,
    paused: 1,
    failed: 1,
    cancelled: 1,
    active: 3,
    transferring: jobs.slice(2, 4),
    received: 450,
    bytes: 1000,
    percent: 45,
    unknown: 0,
  });
});

test("unknown lengths use file fractions, completed lengths can be inferred, and invalid counters are bounded", () => {
  const jobs = [
    job(1, "cover", "completed", { bytesReceived: 30 }),
    job(2, "mp3-64", "downloading", { bytesReceived: 10, totalBytes: 20 }),
    job(3, "mp3-64", "downloading", { bytesReceived: 70, totalBytes: -1 }),
  ];
  const result = summarizeJobs(jobs);
  assert.equal(result.bytes, 50);
  assert.equal(result.received, 110);
  assert.equal(result.unknown, 1);
  assert.equal(result.percent, 50);
  assert.equal(summarizeJobs([]).percent, 0);
  assert.equal(summarizeJobs([{ status: "completed" }]).percent, 100);
  assert.equal(
    summarizeJobs([
      { status: "failed", totalBytes: Infinity, bytesReceived: -1 },
    ]).percent,
    0,
  );
  assert.equal(
    summarizeJobs([
      { status: "downloading", totalBytes: 10, bytesReceived: 15 },
    ]).percent,
    99,
  );
});

test("a restricted book with saved artwork and metadata is not a finished book or a failed transfer", () => {
  const jobs = [
    job(1, "pdf", "restricted", { size: 52594362, bytesReceived: 4000 }),
    job(2, "cover", "completed", { size: 400 }),
    job(3, "metadata", "completed", { size: 100 }),
  ];
  const summary = summarizeJobs(jobs);
  assert.equal(summary.onlyRestricted, true);
  assert.equal(summary.restricted, 1);
  assert.equal(summary.completed, 2);
  assert.equal(summary.total, 2);
  assert.equal(summary.failed, 0);
  assert.equal(summary.bytes, 500);
  assert.equal(summary.received, 500);
  assert.equal(summary.percent, 0);
  assert.deepEqual(groupDownloads(jobs, books, "completed"), []);
  assert.deepEqual(groupDownloads(jobs, books, "failed"), []);
  assert.deepEqual(groupDownloads(jobs, books, "active"), []);
  const [book] = groupDownloads(jobs, books, "restricted");
  assert.deepEqual(keys(book.types), ["text"]);
  const blocked = summarizeJobs(book.types[0].jobs);
  assert.equal(blocked.total, 0);
  assert.equal(blocked.onlyRestricted, true);
  assert.equal(blocked.percent, 0);
});

test("mixed availability counts only downloadable files towards progress and retry", () => {
  const jobs = [
    job(1, "epub", "restricted"),
    job(2, "pdf", "failed", { size: 200 }),
    job(3, "m4b", "completed", { size: 800 }),
  ];
  const summary = summarizeJobs(jobs);
  assert.equal(summary.restricted, 1);
  assert.equal(summary.total, 2);
  assert.equal(summary.unknown, 0);
  assert.equal(summary.percent, 80);
  assert.equal(summary.failed, 1);
  const [failed] = groupDownloads(jobs, books, "failed");
  assert.deepEqual(keys(failed.types[0].formats), ["pdf"]);
  const [restricted] = groupDownloads(jobs, books, "restricted");
  assert.deepEqual(keys(restricted.types[0].formats), ["epub"]);
  jobs[1].status = "completed";
  assert.equal(summarizeJobs(jobs).percent, 100);
  assert.ok(!summarizeJobs(jobs).onlyRestricted);
});
