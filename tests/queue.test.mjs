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
test("queued plans honor new restrictions and lifting them never restarts a transfer automatically", async () => {
  const h = harness();
  const row = { key: "1:2", id: "2", accountId: "1", downloadRestricted: true };
  await h.database.put("books", row);
  await h.queue.enqueue([h.entry(1)]);
  await h.settle();
  await h.queue.controlAll("retry", "1");
  await h.settle();
  assert.equal((await h.database.get("jobs", "1:2:1")).status, "restricted");
  assert.equal(h.items.size, 0);
  await h.queue.syncRestrictions("1", [{ ...row, downloadRestricted: false }]);
  assert.equal((await h.database.get("jobs", "1:2:1")).status, "restricted");
  const restored = {
    ...row,
    downloadRestricted: false,
    formatsLoaded: true,
    formats: ["pdf"],
  };
  await h.database.put("books", restored);
  await h.queue.syncRestrictions("1", [restored]);
  await h.queue.controlAll("retry", "1");
  await h.queue.controlAll("resume", "1");
  await h.settle();
  assert.equal((await h.database.get("jobs", "1:2:1")).status, "restored");
  await h.queue.syncRestrictions("1", [row]);
  assert.equal((await h.database.get("jobs", "1:2:1")).status, "restricted");
  assert.equal(h.items.size, 0);
});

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
test("a different size needs matching folder, verified byte counts and a valid content type", async () => {
  const h = harness();
  const job = { ...h.entry(1), folderRootId: "books", status: "downloading" };
  const item = {
    id: "folder:result",
    folderRootId: "books",
    state: "complete",
    bytesReceived: 8,
    totalBytes: 8,
    fileSize: 8,
    verifiedSize: 8,
    mime: "application/epub+zip",
  };
  const invalid = [
    { verifiedSize: undefined },
    { verifiedSize: 7 },
    { folderRootId: "elsewhere" },
    { bytesReceived: 7 },
    { totalBytes: 9 },
    { mime: "text/html" },
    { mime: "text/html, text/html" },
    { mime: "application/json" },
  ];
  for (const change of invalid) {
    await h.database.put("jobs", job);
    await h.queue.applyItem(job, { ...item, ...change });
    assert.equal((await h.database.get("jobs", job.id)).status, "failed");
    assert.equal(await h.database.get("files", job.id), undefined);
  }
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
test("only an explicitly verified HTML book in its original folder can use text/html", async () => {
  const h = harness();
  const job = {
    ...h.entry(1),
    format: "html",
    folderRootId: "books",
    status: "downloading",
  };
  const item = {
    id: "folder:html",
    folderRootId: "books",
    state: "complete",
    bytesReceived: 10,
    totalBytes: 10,
    fileSize: 10,
    verifiedSize: 10,
    mime: "text/html; charset=utf-8",
  };
  for (const change of [
    { verifiedSize: undefined },
    { mime: "application/json" },
    { mime: "text/html; charset=utf-8, application/json" },
    { mime: "application/problem+json, text/html" },
    { mime: "text/html; charset=utf-8, application/pdf" },
    { mime: "text/html, text/html", verifiedSize: undefined },
    { folderRootId: "other" },
  ]) {
    await h.database.put("jobs", job);
    await h.queue.applyItem(job, { ...item, ...change });
    assert.equal((await h.database.get("jobs", job.id)).status, "failed");
    assert.equal(await h.database.get("files", job.id), undefined);
  }
  for (const mime of [
    item.mime,
    "text/html, text/html",
    " TEXT/HTML , text/html; charset=UTF-8",
  ]) {
    await h.database.put("jobs", job);
    await h.queue.applyItem(job, { ...item, mime });
    assert.equal((await h.database.get("jobs", job.id)).status, "completed");
    assert.equal((await h.database.get("files", job.id)).format, "html");
  }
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
test("a late progress poll cannot undo a pause, cancellation or completion", async () => {
  for (const status of ["paused", "cancelled", "completed"]) {
    const h = harness();
    const job = h.entry(1);
    await h.queue.enqueue([job]);
    await h.settle();
    const search = h.queue.downloads.search;
    let release, started;
    const lookup = new Promise((resolve) => (started = resolve));
    h.queue.downloads.search = async (query) => {
      const snapshot = await search(query);
      h.queue.downloads.search = search;
      await new Promise((resolve) => {
        release = resolve;
        started();
      });
      return snapshot;
    };
    const poll = h.queue.progress();
    await lookup;
    if (status === "completed") {
      Object.assign(h.items.get(1), { state: "complete", fileSize: 10 });
      await h.queue.onChanged({ id: 1 });
    } else {
      await h.queue.controlAll(status === "paused" ? "pause" : "cancel", "1");
    }
    release();
    await poll;
    assert.equal((await h.database.get("jobs", job.id)).status, status);
  }
});
test("mass controls use one batch per command and never start files during cancellation", async (t) => {
  const h = harness();
  await h.queue.enqueue([h.entry(1)]);
  await h.settle();
  // The reported queue had one transfer, 3,248 paused files and 28 completed.
  await h.database.putMany("jobs", [
    ...Array.from({ length: 3276 }, (_, index) => ({
      ...h.entry(index + 2),
      createdAt: new Date().toISOString(),
      attempts: 0,
      status: index < 3248 ? "paused" : "completed",
    })),
    { ...h.entry("other"), accountId: "2", status: "paused" },
  ]);
  const batch = t.mock.method(h.database, "putMany");
  const pump = t.mock.method(h.queue, "pump");
  h.settings.queuePaused = true;
  await h.queue.controlAll("pause", "1");
  assert.equal(h.items.get(1).paused, true);
  assert.equal(batch.mock.callCount(), 1);
  assert.equal(pump.mock.callCount(), 0);
  h.settings.queuePaused = false;
  await h.queue.controlAll("resume", "1");
  await h.settle();
  assert.equal(batch.mock.callCount(), 2);
  assert.equal(pump.mock.callCount(), 1);
  assert.equal(h.items.size, 2);
  assert.equal(h.items.get(1).paused, false);
  await h.queue.controlAll("cancel", "1");
  await h.settle();
  assert.equal(batch.mock.callCount(), 3);
  assert.equal(pump.mock.callCount(), 1);
  assert.equal(h.items.size, 2);
  for (const item of h.items.values()) assert.equal(item.state, "interrupted");
  const jobs = await h.database.all("jobs", "1");
  assert.equal(jobs.filter((j) => j.status === "cancelled").length, 3249);
  assert.equal(jobs.filter((j) => j.status === "completed").length, 28);
  await assert.rejects(() => h.queue.controlAll("cancel", "2"), /Аккаунт/);
  assert.equal((await h.database.get("jobs", "1:2:other")).status, "paused");
});
test("a failed pause still stops other transfers and the pending queue", async () => {
  const h = harness();
  await h.queue.enqueue([h.entry(1), h.entry(2), h.entry(3)]);
  await h.settle();
  h.settings.queuePaused = true;
  const pause = h.queue.downloads.pause;
  h.queue.downloads.pause = async (id) => {
    if (id === 1) throw new Error("Cannot pause");
    await pause(id);
  };
  await assert.rejects(() => h.queue.controlAll("pause", "1"), /Cannot pause/);
  assert.equal(h.items.get(2).paused, true);
  assert.deepEqual(
    (await h.database.all("jobs")).map((job) => job.status),
    ["downloading", "paused", "paused"],
  );
});
test("cancel all preserves a just-finished file and reports any transfer Chrome could not stop", async () => {
  const h = harness();
  await h.queue.enqueue([h.entry(1), h.entry(2), h.entry(3)]);
  await h.settle();
  Object.assign(h.items.get(1), { state: "complete", fileSize: 10 });
  h.queue.downloads.cancel = async () => {
    throw new Error("Cannot cancel");
  };
  await assert.rejects(
    () => h.queue.controlAll("cancel", "1"),
    /Cannot cancel/,
  );
  assert.equal(h.items.size, 2);
  assert.equal((await h.database.get("files", "1:2:1")).presence, "present");
  assert.deepEqual(
    (await h.database.all("jobs")).map((job) => job.status),
    ["completed", "downloading", "cancelled"],
  );
});
test("retry failed leaves cancellations alone and respects concurrency", async () => {
  const h = harness({ concurrency: 1 });
  await h.database.putMany(
    "jobs",
    ["failed", "cancelled", "failed"].map((status, index) => ({
      ...h.entry(index + 1),
      createdAt: new Date().toISOString(),
      attempts: 1,
      status,
    })),
  );
  await h.queue.controlAll("retry", "1");
  await h.settle();
  assert.equal(h.items.size, 1);
  assert.deepEqual(
    (await h.database.all("jobs")).map((job) => job.status),
    ["downloading", "cancelled", "queued"],
  );
});
test("during a global pause only the selected jobs run, using the normal slots and account checks", async () => {
  const authorized = [];
  const h = harness({
    concurrency: 1,
    authorize: async (owner) => authorized.push(owner),
  });
  h.settings.queuePaused = true;
  const [other, first, second, added, later] = [1, 2, 3, 4, 5].map(h.entry);
  await h.queue.enqueue([other, first, second]);
  await h.queue.controlAll("pause", "1");
  // Queue entries created after the global pause still say "queued".
  await h.queue.enqueue([added, later]);
  await h.settle();
  assert.equal(h.items.size, 0);
  const status = async (job) => (await h.database.get("jobs", job.id)).status;
  assert.deepEqual(
    await h.queue.controlJobs("resume", "1", [first.id, second.id, added.id]),
    { updated: 3 },
  );
  await h.settle();
  assert.equal(h.settings.queuePaused, true);
  assert.equal(h.items.size, 1);
  assert.equal(h.items.get(1).url, first.url);
  assert.equal(await status(second), "queued");
  await h.queue.controlJobs("pause", "1", [first.id]);
  await h.settle();
  assert.equal(h.items.get(1).paused, true);
  assert.equal(h.items.get(2).url, second.url);
  await h.queue.controlJobs("cancel", "1", [second.id]);
  await h.settle();
  assert.equal(h.items.get(2).state, "interrupted");
  assert.equal(h.items.get(3).url, added.url);
  Object.assign(h.items.get(3), { state: "complete", fileSize: 10 });
  await h.queue.onChanged({ id: 3 });
  await h.settle();
  assert.equal(await status(first), "paused");
  assert.equal(await status(other), "paused");
  assert.equal(await status(later), "queued");
  assert.equal(h.items.size, 3);
  assert.deepEqual(authorized, ["1", "1", "1"]);
});
test("group retry only requeues failed files within the selection", async () => {
  const h = harness();
  h.settings.queuePaused = true;
  h.settings.queuePauseId = "pause-a";
  await h.database.putMany(
    "jobs",
    ["failed", "cancelled", "failed", "completed"].map((status, i) => ({
      ...h.entry(i),
      status,
      attempts: 1,
      createdAt: new Date().toISOString(),
    })),
  );
  const ids = [0, 1, 3, 0].map((i) => h.entry(i).id);
  assert.deepEqual(await h.queue.controlJobs("retry", "1", ids), {
    updated: 1,
  });
  await h.settle();
  assert.equal(h.items.size, 1);
  assert.deepEqual(
    (await h.database.all("jobs")).map((job) => job.status),
    ["downloading", "cancelled", "failed", "completed"],
  );
});
test("a new global pause during authorization revokes the selected group before any transfer", async () => {
  let attempts = 0;
  const h = harness({
    authorize: async () => {
      attempts++;
      h.settings.queuePauseId = "pause-b";
    },
  });
  h.settings.queuePaused = true;
  h.settings.queuePauseId = "pause-a";
  const jobs = [1, 2, 3].map(h.entry);
  await h.queue.enqueue(jobs);
  await h.queue.controlJobs(
    "resume",
    "1",
    jobs.map((job) => job.id),
  );
  await h.settle();
  await h.queue.reconcile();
  await h.settle();
  assert.equal(attempts, 1);
  assert.equal(h.items.size, 0);
});
test("single resume and retry work during global pause without carrying permission after cancellation or failure", async () => {
  const h = harness({ concurrency: 1 });
  h.settings.queuePaused = true;
  h.settings.queuePauseId = "pause-a";
  const [other, chosen] = [1, 2].map(h.entry);
  await h.queue.enqueue([other, chosen]);
  await h.queue.controlAll("pause", "1");
  const read = () => h.database.get("jobs", chosen.id);
  const command = async (action) => {
    await h.queue.control(chosen.id, action);
    await h.settle();
  };
  await command("resume");
  assert.equal(h.items.get(1).url, chosen.url);
  await command("pause");
  assert.equal((await read()).runDuringPause, undefined);
  await command("resume");
  assert.equal(h.items.get(1).paused, false);
  await command("cancel");
  assert.equal((await read()).runDuringPause, undefined);
  await command("retry");
  assert.equal(h.items.get(2).url, chosen.url);
  Object.assign(h.items.get(2), {
    state: "interrupted",
    error: "NETWORK_FAILED",
  });
  await h.queue.onChanged({ id: 2 });
  assert.equal((await read()).status, "failed");
  assert.equal((await read()).runDuringPause, undefined);
  await command("retry");
  assert.equal(h.items.get(3).url, chosen.url);
  await command("cancel");
  await h.queue.enqueue([chosen]);
  await h.settle();
  assert.equal((await read()).status, "queued");
  assert.equal((await read()).runDuringPause, undefined);
  assert.equal(h.items.size, 3);
  assert.equal(h.settings.queuePaused, true);
  assert.equal((await h.database.get("jobs", other.id)).status, "paused");
});
test("worker restart respects selected jobs only for the same global pause", async () => {
  const h = harness({ concurrency: 1 });
  h.settings.queuePaused = true;
  h.settings.queuePauseId = "pause-a";
  const [other, first, next, last] = [1, 2, 3, 4].map(h.entry);
  await h.queue.enqueue([other, first, next, last]);
  await h.queue.control(first.id, "resume");
  await h.queue.controlJobs("resume", "1", [next.id, last.id]);
  await h.settle();
  assert.equal(h.items.size, 1);
  assert.equal(h.items.get(1).url, first.url);
  const restartAfter = async (id) => {
    Object.assign(h.items.get(id), { state: "complete", fileSize: 10 });
    const restarted = new DownloadQueue(h.queue);
    await restarted.reconcile();
    await restarted.chain;
  };
  await restartAfter(1);
  assert.equal(h.items.get(2).url, next.url);
  assert.equal(
    (await h.database.get("jobs", first.id)).runDuringPause,
    undefined,
  );
  h.settings.queuePauseId = "pause-b";
  await restartAfter(2);
  assert.equal(h.items.size, 2);
  assert.equal((await h.database.get("jobs", other.id)).status, "queued");
  assert.equal((await h.database.get("jobs", last.id)).status, "queued");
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
