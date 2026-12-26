import test from "node:test";
import assert from "node:assert/strict";
import { DownloadRouter } from "../src/download-router.js";
import { DownloadQueue } from "../src/queue.js";
import { memoryDatabase } from "../src/db.js";
import { MemoryDirectoryHandle, seed } from "./helpers/memory-fs.mjs";
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};
function setup(options = {}) {
  const database = memoryDatabase(),
    roots = {
      a: new MemoryDirectoryHandle("Books"),
      b: new MemoryDirectoryHandle("Books"),
    },
    started = [],
    chromeCalls = [];
  const chrome = {
    download: async (options) => {
      chromeCalls.push(options);
      return 91;
    },
    search: async () => [],
    resume: async () => {},
    pause: async () => {},
    cancel: async () => {},
  };
  const router = new DownloadRouter({
    database,
    downloads: chrome,
    getRoot: async (id) => {
      if (!roots[id]) throw new Error("Permission needed");
      return roots[id];
    },
    getHeaders: async () => ({ "Session-Id": "test-secret" }),
    start: async (job, root, settings) => {
      started.push({ id: job.id, root, headers: settings.headers });
      return options.start
        ? options.start(job, root, settings)
        : { path: job.path, size: 10, mime: "application/epub+zip" };
    },
    inspect: async () =>
      options.inspect || { bytesCommitted: 5, totalBytes: 10, complete: false },
    discard: async () => {},
    onChanged: (delta) => {
      void queue.onChanged(delta);
    },
  });
  const settings = { concurrency: 2 },
    account = { id: "1" };
  const queue = new DownloadQueue({
    database,
    downloads: router,
    getAccount: () => account,
    getSettings: async () => settings,
    authorize: async () => {},
  });
  const entry = (root = "a") => ({
    id: `1:2:k:folder:${root}`,
    accountId: "1",
    bookId: "2",
    fileKey: "k",
    folderRootId: root,
    folderRootName: "Books",
    path: "Author/Book.epub",
    filename: "Book.epub",
    format: "epub",
    url: "https://www.litres.ru/download_book/2/3/book.epub",
    size: 10,
  });
  const settle = async () => {
    for (let i = 0; i < 15; i++) {
      await queue.chain;
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  return {
    database,
    roots,
    started,
    chromeCalls,
    router,
    queue,
    settings,
    entry,
    settle,
  };
}
async function failedHtml({ jobFields, transferFields, savedFields } = {}) {
  const mime = "text/html, text/html";
  const path = "Author/Book.html";
  const saved = {
    complete: true,
    path,
    bytesCommitted: 10,
    totalBytes: 10,
    verifiedSize: 10,
    mime,
    ...savedFields,
  };
  const h = setup({ inspect: saved });
  const job = {
    ...h.entry(),
    path,
    filename: "Book.html",
    format: "html",
    url: "https://www.litres.ru/download_book/2/3/book.html",
    downloadId: "folder:original",
    status: "failed",
    error: "old error",
    bytesReceived: 10,
    totalBytes: 10,
    attempts: 1,
    ...jobFields,
  };
  await h.database.put("jobs", job);
  await h.database.put("meta", {
    key: h.router.key(job.downloadId),
    id: job.downloadId,
    job: { ...job },
    state: "complete",
    path,
    mime,
    bytesReceived: 10,
    totalBytes: 10,
    verifiedSize: 10,
    ...transferFields,
  });
  return { ...h, job };
}
test("reconciliation repairs only an existing verified HTML file and preserves its transfer", async () => {
  const h = await failedHtml();
  await h.queue.reconcile();
  const repaired = await h.database.get("jobs", h.job.id);
  assert.equal(repaired.status, "completed");
  assert.equal(repaired.error, null);
  assert.equal(repaired.downloadId, h.job.downloadId);
  assert.equal(repaired.attempts, 1);
  assert.equal(repaired.verifiedSize, 10);
  const file = await h.database.get("files", h.job.id);
  assert.equal(file.localPath, h.job.path);
  assert.equal(file.presence, "present");
  await h.queue.reconcile();
  assert.deepEqual(await h.database.get("jobs", h.job.id), repaired);
  assert.equal(h.started.length + h.chromeCalls.length, 0);
});
test("retry checks the existing HTML again after folder access is restored", async () => {
  for (const batch of [true, false]) {
    const h = await failedHtml();
    const root = h.roots.a;
    delete h.roots.a;
    await h.queue.reconcile();
    assert.deepEqual(await h.database.get("jobs", h.job.id), h.job);
    h.roots.a = root;
    if (batch)
      assert.deepEqual(await h.queue.controlAll("retry", "1"), { updated: 1 });
    else await h.queue.control(h.job.id, "retry");
    assert.equal((await h.database.get("jobs", h.job.id)).status, "completed");
    assert.equal(h.started.length + h.chromeCalls.length, 0);
  }
});
test("reconciliation never credits a failed job from a different, incomplete or unverified file", async () => {
  for (const options of [
    { jobFields: { accountId: "other" } },
    { jobFields: { bytesReceived: 0 } },
    { jobFields: { format: "pdf" } },
    { jobFields: { status: "restricted" } },
    { transferFields: { state: "interrupted" } },
    { transferFields: { job: { id: "different" } } },
    { transferFields: { verifiedSize: undefined } },
    { transferFields: { mime: "text/html, application/json" } },
    { savedFields: { complete: false } },
    { savedFields: { path: "Different.html" } },
    { savedFields: { mime: "application/json" } },
    { savedFields: { verifiedSize: undefined } },
    { savedFields: { bytesCommitted: 9 } },
  ]) {
    const h = await failedHtml(options);
    await h.queue.reconcile();
    assert.deepEqual(await h.database.get("jobs", h.job.id), h.job);
    assert.equal(await h.database.get("files", h.job.id), undefined);
    assert.equal(h.started.length + h.chromeCalls.length, 0);
  }
});
test("folder jobs route to captured roots independently and record real local destinations", async () => {
  const h = setup();
  await h.queue.enqueue([h.entry("a"), h.entry("b")]);
  await h.settle();
  assert.equal(h.chromeCalls.length, 0);
  assert.equal(h.started.length, 2);
  assert.equal(h.started[0].root, h.roots.a);
  assert.equal(h.started[1].root, h.roots.b);
  const files = await h.database.all("files");
  assert.equal(files.length, 2);
  assert.ok(
    files.every(
      (f) => f.presenceSource === "filesystem" && f.presence === "present",
    ),
  );
  assert.deepEqual(files.map((f) => f.localRootId).sort(), ["a", "b"]);
  assert.ok(
    !JSON.stringify(await h.database.all("meta")).includes("test-secret"),
  );
});
test("legacy Chrome jobs keep their native transport", async () => {
  const h = setup();
  const entry = h.entry();
  delete entry.folderRootId;
  await h.queue.enqueue([entry]);
  await h.settle();
  assert.equal(h.chromeCalls.length, 1);
  assert.equal(h.started.length, 0);
});
test("pause keeps the checkpoint and resume goes through queue concurrency gates", async () => {
  let call = 0;
  const h = setup({
    start: async (job, root, { signal, onProgress }) => {
      if (++call === 1) {
        onProgress({ bytesReceived: 5, totalBytes: 10 });
        await new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          }),
        );
      }
      return { path: job.path, size: 10, mime: "application/epub+zip" };
    },
  });
  await h.queue.enqueue([h.entry()]);
  await h.settle();
  await h.queue.control(h.entry().id, "pause");
  await h.settle();
  assert.equal((await h.database.get("jobs", h.entry().id)).status, "paused");
  await h.queue.control(h.entry().id, "resume");
  await h.settle();
  assert.equal(
    (await h.database.get("jobs", h.entry().id)).status,
    "completed",
  );
  assert.equal(call, 2);
});
test("worker restart inspects saved checkpoints and resumes automatically", async () => {
  const h = setup();
  const job = {
    ...h.entry(),
    status: "downloading",
    downloadId: "folder:lost-worker",
    createdAt: new Date().toISOString(),
    attempts: 1,
  };
  await h.database.put("jobs", job);
  await h.database.put("meta", {
    key: "transfer:folder:lost-worker",
    id: "folder:lost-worker",
    job,
    state: "in_progress",
    bytesReceived: 7,
    totalBytes: 10,
  });
  await h.queue.reconcile();
  await h.settle();
  assert.equal((await h.database.get("jobs", job.id)).status, "completed");
  assert.equal(h.started.length, 1);
});
test("retry after upgrade uses the original folder and verified output size, leaving other jobs and settings alone", async () => {
  const h = setup({
    inspect: { bytesCommitted: 0, totalBytes: 10, complete: false },
    start: async (job) => ({
      path: job.path,
      size: 12,
      verifiedSize: 12,
      mime: "application/zip",
    }),
  });
  // A 1.8.0 transfer and its queue row survive an in-place extension update.
  const entry = {
    ...h.entry("a"),
    path: "Author/Book.fb2.zip",
    filename: "Book.fb2.zip",
    format: "fb2.zip",
    url: "https://www.litres.ru/download_book/2/3/book.fb2.zip",
    extractArchives: true,
  };
  const id = "folder:old",
    error = "Размер ответа отличается от размера в библиотеке";
  await h.database.put("meta", {
    key: h.router.key(id),
    id,
    job: entry,
    state: "interrupted",
    canResume: true,
    error,
  });
  const saved = { ...h.entry("b"), status: "completed", attempts: 1 };
  const file = {
    key: saved.id,
    state: "completed",
    presence: "present",
    localRootId: "b",
    localPath: "Renamed.epub",
  };
  const waiting = { ...h.entry(), id: "other", status: "paused" };
  await h.database.put("files", file);
  await h.database.putMany("jobs", [
    saved,
    waiting,
    {
      ...entry,
      status: "failed",
      downloadId: id,
      createdAt: new Date().toISOString(),
      attempts: 1,
      error: "Загрузка прервана: " + error,
    },
  ]);
  Object.assign(h.settings, { queuePaused: true, queuePauseId: "p" });
  const settings = { ...h.settings };
  await h.queue.reconcile();
  await h.settle();
  assert.equal(h.started.length, 0);
  assert.deepEqual(await h.queue.controlAll("retry", "1"), { updated: 1 });
  await h.settle();
  assert.equal(h.chromeCalls.length, 0);
  assert.equal(h.started.length, 1);
  assert.equal(h.started[0].root, h.roots.a);
  const job = await h.database.get("jobs", entry.id);
  assert.equal(job.status, "completed", job.error);
  assert.equal(job.downloadId, id);
  assert.equal(job.attempts, 2);
  assert.equal(job.size, 10);
  assert.equal(job.verifiedSize, 12);
  assert.equal(job.totalBytes, 12);
  assert.equal(job.extractArchives, true);
  assert.equal(job.runDuringPause, undefined);
  const result = await h.database.get("files", entry.id);
  assert.equal(result.localRootId, entry.folderRootId);
  assert.equal(result.localPath, entry.path);
  assert.equal(result.size, 12);
  assert.equal(result.localSize, 12);
  assert.equal(result.expectedSize, 10);
  assert.deepEqual(await h.database.get("jobs", waiting.id), waiting);
  assert.deepEqual(await h.database.get("jobs", saved.id), saved);
  assert.deepEqual(await h.database.get("files", saved.id), file);
  assert.deepEqual(h.settings, settings);
  assert.deepEqual(await h.queue.controlAll("retry", "1"), { updated: 0 });
  await h.settle();
  assert.equal(h.started.length, 1);
});
test("failed verification stays failed across reconciliation and permits one attempt per retry", async () => {
  const h = setup({
    start: async () => {
      throw new Error("Файл получен не полностью");
    },
  });
  const job = h.entry();
  await h.queue.enqueue([job]);
  await h.settle();
  await h.queue.controlAll("retry", "1");
  await h.settle();
  await h.queue.reconcile();
  await h.settle();
  assert.equal(h.started.length, 2);
  assert.equal((await h.database.get("jobs", job.id)).status, "failed");
  assert.equal(await h.database.get("files", job.id), undefined);
});
test("completion before saving queue download ID recovers without downloading twice", async () => {
  const h = setup({
    inspect: {
      bytesCommitted: 9,
      totalBytes: 9,
      verifiedSize: 9,
      path: "Author/Book.epub",
      complete: true,
      mime: "application/epub+zip",
    },
  });
  const job = {
    ...h.entry(),
    status: "starting",
    downloadId: null,
    createdAt: new Date().toISOString(),
    attempts: 1,
  };
  await h.database.put("jobs", job);
  await h.database.put("meta", {
    key: "transfer:folder:done",
    id: "folder:done",
    job,
    state: "in_progress",
  });
  await h.queue.reconcile();
  await h.settle();
  assert.equal((await h.database.get("jobs", job.id)).status, "completed");
  assert.equal((await h.database.get("jobs", job.id)).verifiedSize, 9);
  assert.equal((await h.database.get("files", job.id)).localSize, 9);
  assert.equal(h.started.length, 0);
});
test("physical checks distinguish missing files, known roots and unavailable permissions", async () => {
  const h = setup();
  await seed(h.roots.a, "book.epub", "file");
  assert.equal(
    await h.router.checkFilePresence({
      localRootId: "a",
      localPath: "book.epub",
    }),
    "present",
  );
  assert.equal(
    await h.router.checkFilePresence({
      localRootId: "b",
      localPath: "book.epub",
    }),
    "missing",
  );
  assert.equal(
    await h.router.checkFilePresence({
      localRootId: "unknown",
      localPath: "book.epub",
    }),
    "unknown",
  );
});

test("a transient progress persistence failure does not suppress the final completed state", async () => {
  const h = setup({
    start: async (job, root, { onProgress }) => {
      onProgress({ bytesReceived: 5, totalBytes: 10 });
      await new Promise((r) => setTimeout(r, 1));
      return { path: job.path, size: 10, mime: "application/epub+zip" };
    },
  });
  const put = h.database.put.bind(h.database);
  let failed = false;
  h.database.put = async (name, row) => {
    if (
      name === "meta" &&
      row.state === "in_progress" &&
      row.bytesReceived === 5 &&
      !failed
    ) {
      failed = true;
      throw new Error("Temporary IDB failure");
    }
    return put(name, row);
  };
  await h.queue.enqueue([h.entry()]);
  await h.settle();
  assert.equal(failed, true);
  const [record] = (await h.database.all("meta")).filter((r) =>
    r.key.startsWith("transfer:"),
  );
  assert.equal(record.state, "complete");
  assert.equal(
    (await h.database.get("jobs", h.entry().id)).status,
    "completed",
  );
});
