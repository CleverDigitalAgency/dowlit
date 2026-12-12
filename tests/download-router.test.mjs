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
test("completion before saving queue download ID recovers without downloading twice", async () => {
  const h = setup({
    inspect: {
      bytesCommitted: 10,
      totalBytes: 10,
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
