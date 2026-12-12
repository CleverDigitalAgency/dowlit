import test from "node:test";
import assert from "node:assert/strict";
import { memoryDatabase } from "../src/db.js";
import { DownloadQueue } from "../src/queue.js";
function harness({ concurrency = 2, authorize = async () => {} } = {}) {
  const database = memoryDatabase();
  let account = { id: "1" },
    changed = 0,
    sequence = 0;
  const items = new Map();
  const settings = { concurrency };
  const downloads = {
    async download(options) {
      const id = ++sequence;
      items.set(id, {
        id,
        url: options.url,
        filename: "/Downloads/" + options.filename,
        state: "in_progress",
        bytesReceived: 0,
        totalBytes: 10,
        fileSize: -1,
        exists: true,
        mime: "application/epub+zip",
      });
      return id;
    },
    async search(query) {
      return [...items.values()]
        .filter((item) => query.id == null || item.id === query.id)
        .map((item) => ({ ...item }));
    },
    async cancel(id) {
      Object.assign(items.get(id), {
        state: "interrupted",
        error: "USER_CANCELED",
      });
    },
    async pause(id) {
      items.get(id).paused = true;
    },
    async resume(id) {
      items.get(id).paused = false;
    },
  };
  const queue = new DownloadQueue({
    database,
    downloads,
    getAccount: () => account,
    getSettings: async () => settings,
    authorize,
    changed: () => changed++,
  });
  const entry = (id) => ({
    id: "1:2:" + id,
    accountId: "1",
    bookId: "2",
    bookTitle: "Book",
    fileKey: String(id),
    filename: id + ".epub",
    path: "LitRes/Book/" + id + ".epub",
    format: "epub",
    url: "https://www.litres.ru/download_book/2/" + id + "/book.epub",
    size: 10,
  });
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await queue.chain;
      await new Promise((r) => setTimeout(r, 2));
    }
  };
  return {
    database,
    queue,
    items,
    settings,
    entry,
    settle,
    get changes() {
      return changed;
    },
    switchAccount(value) {
      account = value;
    },
  };
}
test("queue bounds real in-flight downloads and deduplicates repeated clicks", async () => {
  const h = harness();
  const entries = Array.from({ length: 10 }, (_, i) => h.entry(i));
  await h.queue.enqueue(entries);
  await h.settle();
  assert.equal(h.items.size, 2);
  const result = await h.queue.enqueue(entries);
  assert.equal(result.queued, 0);
  assert.equal(result.skipped, 10);
  const first = h.items.get(1);
  Object.assign(first, { state: "complete", fileSize: 10, bytesReceived: 10 });
  await h.queue.onChanged({ id: 1, state: { current: "complete" } });
  await h.settle();
  assert.equal(h.items.size, 3);
  const file = await h.database.get("files", entries[0].id);
  assert.equal(file.presence, "present");
});

test("filesystem-verified renames and edits survive old download history events", async () => {
  const h = harness();
  await h.queue.enqueue([h.entry(1)]);
  await h.settle();
  Object.assign(h.items.get(1), {
    state: "complete",
    fileSize: 10,
    bytesReceived: 10,
  });
  await h.queue.onChanged({ id: 1 });
  const file = await h.database.get("files", "1:2:1");
  await h.database.put("files", {
    ...file,
    presenceSource: "filesystem",
    localPath: "Renamed.epub",
    localRoot: "LitRes",
    localRootId: "root-a",
    localSize: 25,
    locallyModified: true,
  });
  h.items.get(1).exists = false;
  await h.queue.onChanged({ id: 1, exists: { current: false } });
  await h.queue.onErased(1);
  await h.queue.checkFiles();
  const after = await h.database.get("files", "1:2:1");
  assert.equal(after.presence, "present");
  assert.equal(after.localRootId, "root-a");
  assert.equal(after.localSize, 25);
  assert.equal(after.localPath, "Renamed.epub");
  assert.equal(after.locallyModified, true);
});
test("short successful response is failed, not recorded as downloaded", async () => {
  const h = harness();
  await h.queue.enqueue([h.entry(1)]);
  await h.settle();
  Object.assign(h.items.get(1), {
    state: "complete",
    fileSize: 3,
    bytesReceived: 3,
  });
  await h.queue.onChanged({ id: 1 });
  assert.equal((await h.database.get("jobs", "1:2:1")).status, "failed");
  assert.equal(await h.database.get("files", "1:2:1"), undefined);
});
test("HTML login page is not a completed book", async () => {
  const h = harness();
  await h.queue.enqueue([h.entry(1)]);
  await h.settle();
  Object.assign(h.items.get(1), {
    state: "complete",
    fileSize: 10,
    mime: "text/html",
  });
  await h.queue.onChanged({ id: 1 });
  assert.equal((await h.database.get("jobs", "1:2:1")).status, "failed");
});
test("retry actually restarts the failed file and preserves its format/path", async () => {
  const h = harness();
  await h.queue.enqueue([h.entry(1)]);
  await h.settle();
  Object.assign(h.items.get(1), {
    state: "interrupted",
    error: "NETWORK_FAILED",
  });
  await h.queue.onChanged({ id: 1 });
  assert.equal((await h.database.get("jobs", "1:2:1")).status, "failed");
  await h.queue.control("1:2:1", "retry");
  await h.settle();
  assert.equal(h.items.size, 2);
  assert.equal(h.items.get(2).filename, h.items.get(1).filename);
});
test("cancel stops current Chrome transfer, not only UI state", async () => {
  const h = harness();
  await h.queue.enqueue([h.entry(1)]);
  await h.settle();
  await h.queue.control("1:2:1", "cancel");
  assert.equal(h.items.get(1).state, "interrupted");
  assert.equal((await h.database.get("jobs", "1:2:1")).status, "cancelled");
});
test("cleared Chrome history yields unknown presence, not missing", async () => {
  const h = harness();
  await h.queue.enqueue([h.entry(1)]);
  await h.settle();
  Object.assign(h.items.get(1), { state: "complete", fileSize: 10 });
  await h.queue.onChanged({ id: 1 });
  await h.queue.onErased(1);
  assert.equal((await h.database.get("files", "1:2:1")).presence, "unknown");
});
test("deleted physical file yields missing presence", async () => {
  const h = harness();
  await h.queue.enqueue([h.entry(1)]);
  await h.settle();
  Object.assign(h.items.get(1), { state: "complete", fileSize: 10 });
  await h.queue.onChanged({ id: 1 });
  h.items.get(1).exists = false;
  await h.queue.onChanged({ id: 1, exists: { current: false } });
  assert.equal((await h.database.get("files", "1:2:1")).presence, "missing");
});
test("restart reconciles completed download and does not redownload", async () => {
  const h = harness();
  await h.queue.enqueue([h.entry(1)]);
  await h.settle();
  Object.assign(h.items.get(1), {
    state: "complete",
    fileSize: 10,
    bytesReceived: 10,
  });
  await h.queue.reconcile();
  assert.equal((await h.database.get("jobs", "1:2:1")).status, "completed");
  assert.equal(h.items.size, 1);
});
test("another account cannot control a saved job", async () => {
  const h = harness();
  await h.queue.enqueue([h.entry(1)]);
  await h.settle();
  h.switchAccount({ id: "999" });
  await assert.rejects(() => h.queue.control("1:2:1", "cancel"), /аккаунта/);
  await h.queue.reconcile();
  assert.equal(h.items.get(1).paused, true);
});
test("unchanged progress does not cause an infinite UI notification loop", async () => {
  const h = harness();
  await h.queue.enqueue([h.entry(1)]);
  await h.settle();
  const before = h.changes;
  await h.queue.progress();
  await h.queue.progress();
  assert.equal(h.changes, before);
});
test("paused job not yet started stays paused after worker restart", async () => {
  const h = harness();
  await h.database.put("jobs", {
    ...h.entry(1),
    status: "paused",
    downloadId: null,
    createdAt: new Date().toISOString(),
  });
  await h.queue.reconcile();
  assert.equal((await h.database.get("jobs", "1:2:1")).status, "paused");
  assert.equal(h.items.size, 0);
});
test("resume respects the same concurrency limit as fresh downloads", async () => {
  const h = harness({ concurrency: 2 });
  await h.queue.enqueue([h.entry(1), h.entry(2), h.entry(3), h.entry(4)]);
  await h.settle();
  await h.queue.control("1:2:1", "pause");
  await h.settle();
  assert.equal(
    (await h.database.all("jobs")).filter((j) => j.status === "downloading")
      .length,
    2,
  );
  await h.queue.control("1:2:1", "resume");
  await h.settle();
  assert.equal(
    (await h.database.all("jobs")).filter((j) => j.status === "downloading")
      .length,
    2,
  );
  assert.equal((await h.database.get("jobs", "1:2:1")).status, "queued");
});

function coverFixture(t) {
  const h = harness();
  const job = {
    ...h.entry("cover"),
    asset: true,
    format: "cover",
    size: 0,
    filename: "cover.jpg",
    path: "LitRes/Book/cover.jpg",
    url: "https://cdn.litres.ru/pub/c/cover_415/2",
  };
  const original = Object.getOwnPropertyDescriptor(
    globalThis,
    "createImageBitmap",
  );
  globalThis.createImageBitmap = async () => ({
    width: 800,
    height: 800,
    close() {},
  });
  t.after(() => {
    if (original)
      Object.defineProperty(globalThis, "createImageBitmap", original);
    else delete globalThis.createImageBitmap;
  });
  return { ...h, job };
}

test("native Chrome downloads use validated cover bytes and recover from truncated URLs", async (t) => {
  const h = coverFixture(t);
  const bytes = new Uint8Array(56001);
  bytes.set([255, 216, 255]);
  bytes[bytes.length - 1] = 217;
  const network = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(bytes, { headers: { "Content-Type": "image/jpeg" } }),
  );
  await h.queue.enqueue([h.job]);
  await h.settle();
  assert.equal(network.mock.callCount(), 1);
  const [url, options] = network.mock.calls[0].arguments;
  assert.equal(url, "https://cdn.litres.ru/pub/c/cover/2.jpg");
  assert.equal(options.credentials, "omit");
  const item = h.items.get(1);
  const saved = await h.database.get("jobs", h.job.id);
  assert.equal(saved.status, "downloading");
  assert.equal(saved.size, bytes.length);
  assert.equal(saved.url, h.job.url);
  assert.ok(
    item.url.startsWith(
      "data:image/jpeg;dowlit=" + saved.coverToken + ";base64,",
    ),
  );
  assert.deepEqual(
    Buffer.from(item.url.split(",")[1], "base64"),
    Buffer.from(bytes),
  );
  Object.assign(item, {
    url: item.url.slice(0, 8191),
    state: "complete",
    fileSize: bytes.length,
    mime: "image/jpeg",
  });
  await h.database.put("jobs", {
    ...saved,
    downloadId: null,
    status: "starting",
  });
  await h.queue.reconcile();
  await h.settle();
  assert.equal((await h.database.get("jobs", h.job.id)).status, "completed");
  assert.equal(h.items.size, 1);
});
test("cancelling an unresolved cover never starts a browser download or stalls the queue", async (t) => {
  const h = coverFixture(t);
  let signal;
  t.mock.method(globalThis, "fetch", (_, options) => {
    signal = options.signal;
    return new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      }),
    );
  });
  await h.queue.enqueue([h.job, h.entry(1)]);
  await h.settle();
  assert.equal(h.items.size, 1);
  await h.queue.reconcile();
  assert.equal((await h.database.get("jobs", h.job.id)).status, "starting");
  await h.queue.control(h.job.id, "cancel");
  await h.settle();
  assert.ok(signal.aborted);
  assert.equal(h.items.size, 1);
  assert.equal((await h.database.get("jobs", h.job.id)).status, "cancelled");
});
