import assert from "node:assert/strict";
import test from "node:test";
import { cleanReceipts, planReceipts } from "../src/receipt-cleanup.js";
import {
  startFolderDownload,
  withIdleDownload,
} from "../src/folder-downloads.js";
import {
  blankSidecar,
  MemoryDirectoryHandle,
  read,
  seed,
} from "./helpers/memory-fs.mjs";

async function fixture({ zip = false, moved = false } = {}) {
  const root = new MemoryDirectoryHandle();
  const original = {
    accountId: "a",
    bookId: "123",
    folderRootId: "r",
    id: "job",
    fileKey: "source",
    format: zip ? "mp3-zip" : "txt",
    size: 10,
    path: zip ? "Old/mp3-zip/book.mp3.zip" : "Old/book.txt",
    url: "https://www.litres.ru/download_book/123/456/book.txt",
  };
  const result = await startFolderDownload(original, root, {
    fetchImpl: async () =>
      new Response("0123456789", {
        headers: {
          "content-type": "application/octet-stream",
          "content-length": "10",
        },
      }),
  });
  const key = result.receiptKey;
  const downloads = root.children.get(".dowlit-temp").children.get("downloads");
  const dir = downloads.children.get(key);
  const receipt = dir.children.get("receipt.json");
  const index = { rootId: "r", files: [] };
  const journal = { complete: true, indexed: true, steps: [] };
  const job = {
    ...original,
    downloadId: "folder:1",
    status: "completed",
    bytesReceived: 10,
    totalBytes: 10,
  };
  const file = {
    ...original,
    key: "job",
    downloadId: job.downloadId,
    state: "completed",
    localRootId: "r",
    presence: "present",
    localPath: original.path,
  };
  const transfer = {
    job: original,
    id: job.downloadId,
    path: original.path,
    state: "complete",
    bytesReceived: 10,
    totalBytes: 10,
  };
  const data = {
    jobs: new Map([[job.id, job]]),
    files: new Map([[file.key, file]]),
    meta: new Map([
      ["library-root:r", { rootId: "r", handle: root }],
      ["transfer:" + job.downloadId, transfer],
      ["local-index:r", index],
      ["optimizer:r:journal:1:0", journal],
    ]),
  };
  const store = {
    get: async (table, id) => data[table].get(id),
    prefix: async (table, prefix) =>
      [...data[table]]
        .filter(([key]) => key.startsWith(prefix))
        .map(([, v]) => v),
    all: async (table) => [...data[table].values()],
  };
  async function indexFile(f, handle) {
    const blob = await handle.getFile();
    f.localModifiedAt = blob.lastModified;
    f.localSize = blob.size;
    index.files.push({
      bookId: f.bookId,
      path: f.localPath,
      size: blob.size,
      lastModified: blob.lastModified,
    });
  }
  if (moved || zip) {
    const to = zip ? null : "Author/Сергей/Book.txt";
    journal.steps.push({ bookId: "123", from: original.path, to, done: true });
    const old = root.children.get("Old");
    if (zip) await old.children.get("mp3-zip").removeEntry("book.mp3.zip");
    else await old.removeEntry("book.txt");
    if (zip) {
      Object.assign(file, { presence: "missing", optimizedTo: ["1", "2"] });
      Object.assign(journal.steps[0], {
        savedKey: file.key,
        optimizedTo: ["1", "2"],
        permanent: true,
      });
      for (const n of file.optimizedTo) {
        const track = {
          accountId: "a",
          bookId: "123",
          key: n,
          fileKey: n,
          format: "mp3-128",
          localRootId: "r",
          presence: "present",
          state: "completed",
          localPath: "New/" + n + ".mp3",
        };
        data.files.set(n, track);
        await indexFile(track, await seed(root, track.localPath, "mp3"));
      }
    } else {
      file.localPath = job.path = to.normalize("NFD");
      await indexFile(file, await seed(root, file.localPath, "updated text"));
    }
  } else
    await indexFile(file, root.children.get("Old").children.get("book.txt"));
  return {
    root,
    dir,
    downloads,
    key,
    receipt,
    job,
    file,
    transfer,
    index,
    data,
    journal,
    plan: (opts) => planReceipts(root, "r", { store, ...opts }),
    clean: (plan, opts) => cleanReceipts(root, "r", plan, { store, ...opts }),
  };
}

test("only the confirmed checkpoint is removed; queue and book remain", async () => {
  const x = await fixture();
  const plan = await x.plan();
  assert.equal(plan.length, 1);
  assert.equal(plan[0].key, x.key);
  assert.equal(plan[0].path, x.file.localPath);
  assert.ok(x.dir.children.has("receipt.json"));
  assert.deepEqual(await x.clean(plan), { removed: 1, skipped: 0 });
  assert.equal(x.downloads.children.size, 0);
  assert.equal(await read(x.root, x.file.localPath), "0123456789");
  assert.equal(x.data.meta.get("transfer:folder:1"), x.transfer);
  assert.deepEqual(await x.plan(), []);
});

test("a journal connects a Mac rename and retag to its immutable transfer", async () => {
  const x = await fixture({ moved: true });
  const plan = await x.plan();
  assert.equal(plan.length, 1);
  assert.equal(plan[0].path, x.transfer.path);
  x.journal.complete = false;
  assert.deepEqual(await x.clean(plan), { removed: 0, skipped: 1 });
  x.journal.complete = true;
  assert.equal((await x.clean(plan)).removed, 1);
  assert.equal(await read(x.root, x.file.localPath), "updated text");
});

test("an optimized ZIP needs its exact completed set of separate MP3s", async () => {
  const x = await fixture({ zip: true });
  const plan = await x.plan();
  assert.equal(plan.length, 1);
  await x.root.children.get("New").removeEntry("2.mp3");
  assert.equal((await x.clean(plan)).skipped, 1);
  assert.ok(x.dir.children.has("receipt.json"));
  const y = await fixture({ zip: true });
  assert.equal((await y.clean(await y.plan())).removed, 1);
  assert.equal(await read(y.root, "New/2.mp3"), "mp3");
  const z = await fixture({ zip: true });
  const before = await z.plan();
  await seed(z.root, z.file.localPath, "replacement");
  assert.equal((await z.clean(before)).skipped, 1);
  assert.ok(z.dir.children.has("receipt.json"));
});

test("revalidate the transfer, queue, index, bytes and every entry after preview", async () => {
  for (const change of [
    (x) => (x.job.status = "paused"),
    (x) => (x.job.postprocess = { status: "pending" }),
    (x) => (x.transfer.job.accountId = "other"),
    (x) => (x.job.downloadId = "folder:new"),
    (x) => (x.file.presence = "missing"),
    (x) => (x.transfer.state = "in_progress"),
    (x) => (x.transfer.job.url += "?other=1"),
    (x) => x.data.meta.delete("transfer:folder:1"),
    (x) => x.data.meta.delete("library-root:r"),
    (x) => x.index.files[0].size++,
    (x) => x.root.children.get("Old").removeEntry("book.txt"),
    (x) => seed(x.dir, "part.bin", "partial"),
    (x) => seed(x.dir, "extra", "user"),
    (x) => seed(x.dir, "._receipt.json", "other"),
    (x) => seed(x.downloads, "._" + x.key, "other"),
    (x) => x.dir.getDirectoryHandle("tracks", { create: true }),
    async (x) => {
      const r = JSON.parse(await x.receipt.data.text());
      r.state = "pending";
      x.receipt.data = new Blob([JSON.stringify(r)]);
    },
    async (x) => {
      const r = JSON.parse(await x.receipt.data.text());
      r.crc++;
      x.receipt.data = new Blob([JSON.stringify(r)]);
    },
    async (x) => {
      const copy = await seed(x.dir, "receipt.json", x.receipt.data);
      copy.modified = x.receipt.modified;
    },
  ]) {
    const x = await fixture();
    const plan = await x.plan();
    assert.equal(plan.length, 1);
    await change(x);
    assert.deepEqual(
      await x.clean(plan),
      { removed: 0, skipped: 1 },
      String(change),
    );
    assert.ok(x.dir.children.has("receipt.json"));
  }
});

test("active transfers are skipped immediately and cancellation returns partial progress", async () => {
  const x = await fixture();
  const plan = await x.plan();
  await withIdleDownload(x.root, x.key, async () => {
    assert.deepEqual(await x.clean(plan), { removed: 0, skipped: 1 });
  });
  const abort = new AbortController();
  const result = await x.clean([...plan, ...plan], {
    signal: abort.signal,
    onProgress: () => abort.abort(),
  });
  assert.deepEqual(result, { removed: 1, skipped: 0, cancelled: true });
});

test("a racing file blocks directory removal, even after the last entries check", async () => {
  const x = await fixture();
  const plan = await x.plan();
  const remove = x.downloads.removeEntry.bind(x.downloads);
  x.downloads.removeEntry = async (name, opts) => {
    await seed(x.dir, "part.bin", "do not delete");
    return remove(name, opts);
  };
  assert.deepEqual(await x.clean(plan), { removed: 0, skipped: 1 });
  assert.equal(await read(x.dir, "part.bin"), "do not delete");
});

test("empty Chrome AppleDouble companions can disappear with their files on exFAT", async () => {
  for (const auto of [false, true]) {
    const x = await fixture();
    await seed(x.dir, "._receipt.json", blankSidecar());
    await seed(x.downloads, "._" + x.key, blankSidecar());
    if (auto)
      for (const dir of [x.dir, x.downloads]) {
        const remove = dir.removeEntry.bind(dir);
        dir.removeEntry = async (name, opts) => {
          await remove(name, opts);
          dir.children.delete("._" + name);
        };
      }
    const plan = await x.plan();
    assert.equal(plan.length, 1);
    assert.equal((await x.clean(plan)).removed, 1);
    assert.equal(x.downloads.children.size, 0);
  }
});

test("changed Finder metadata prevents any cleanup", async () => {
  const x = await fixture();
  const handle = await seed(x.dir, "._receipt.json", blankSidecar());
  const plan = await x.plan();
  assert.equal(plan.length, 1);
  const custom = blankSidecar();
  custom[51] = 1;
  handle.data = new Blob([custom]);
  assert.deepEqual(await x.clean(plan), { removed: 0, skipped: 1 });
  assert.equal(x.dir.children.size, 2);
});

async function reinstalled(options) {
  const x = await fixture(options);
  x.data.meta.delete("transfer:folder:1");
  x.data.meta.delete("optimizer:r:journal:1:0");
  x.job.downloadId = null;
  Object.assign(x.file, {
    downloadId: "folder:imported",
    presenceSource: "filesystem",
  });
  return x;
}

test("reinstalled legacy library matches completed receipts without browser IDs or an optimizer log", async () => {
  const x = await reinstalled();
  const plan = await x.plan();
  assert.equal(plan.length, 1);
  assert.equal(plan[0].restored, true);
  assert.deepEqual(await x.clean(plan), { removed: 1, skipped: 0 });
  assert.equal(await read(x.root, x.file.localPath), "0123456789");
  assert.equal(x.data.jobs.size, 1);
  assert.equal(x.data.files.size, 1);
  assert.deepEqual(await x.plan(), []);
});

test("no restored cleanup on mismatched content, owners, ambiguous links or interrupted downloads", async () => {
  for (const change of [
    (x) => (x.job.status = "paused"),
    (x) => (x.file.presenceSource = "snapshot"),
    (x) => (x.file.accountId = "b"),
    (x) => (x.file.localRootId = "other"),
    (x) => (x.job.downloadId = "folder:missing"),
    (x) => (x.job.postprocess = { status: "processing" }),
    (x) => x.job.totalBytes++,
    (x) => (x.job.folderRootId = "other"),
    (x) => (x.job.splitMp3 = true),
    (x) => x.data.files.set("other", { ...x.file, key: "other" }),
    (x) => x.index.files.push({ ...x.index.files[0] }),
    (x) =>
      (x.root.children.get("Old").children.get("book.txt").data = new Blob([
        "9876543210",
      ])),
    (x) => seed(x.dir, "part.bin", "download"),
    async (x) => {
      const r = JSON.parse(await x.receipt.data.text());
      r.state = "committing";
      x.receipt.data = new Blob([JSON.stringify(r)]);
    },
  ]) {
    const x = await reinstalled();
    const plan = await x.plan();
    assert.equal(plan.length, 1);
    await change(x);
    assert.deepEqual(await x.plan(), [], String(change));
    assert.deepEqual(
      await x.clean(plan),
      { removed: 0, skipped: 1 },
      String(change),
    );
    assert.ok(x.dir.children.has("receipt.json"));
  }
  const x = await reinstalled();
  const r = JSON.parse(await x.receipt.data.text());
  const second = "b".repeat(64);
  await seed(
    x.downloads,
    second + "/receipt.json",
    JSON.stringify({ ...r, key: second }),
  );
  assert.deepEqual(await x.plan(), []);
  const moved = await reinstalled({ moved: true });
  assert.deepEqual(await moved.plan(), []);
});

test("a restored modern receipt must match its bound key, original path and checksum", async () => {
  for (const change of [
    (r) => (r.key = "0".repeat(64)),
    (r) => (r.path = "other.txt"),
    (r) => r.crc++,
  ]) {
    const x = await reinstalled();
    const { key, crc, path } = JSON.parse(await x.receipt.data.text());
    x.file.receipt = { key, crc, path };
    const plan = await x.plan();
    assert.equal(plan.length, 1);
    change(x.file.receipt);
    assert.deepEqual(await x.plan(), []);
    assert.deepEqual(await x.clean(plan), { removed: 0, skipped: 1 });
    assert.ok(x.dir.children.has("receipt.json"));
  }
});

test("after reinstall a removed archive still requires every indexed MP3 on disk", async () => {
  const x = await reinstalled({ zip: true });
  const plan = await x.plan();
  assert.equal(plan.length, 1);
  await x.root.children.get("New").removeEntry("2.mp3");
  assert.deepEqual(await x.clean(plan), { removed: 0, skipped: 1 });
  assert.deepEqual(await x.plan(), []);
  assert.ok(x.dir.children.has("receipt.json"));
  const y = await reinstalled({ zip: true });
  assert.equal((await y.clean(await y.plan())).removed, 1);
  assert.equal(await read(y.root, "New/2.mp3"), "mp3");
});

test("a renamed, retagged chapter requires matching old and current manifests and the book's own backup", async () => {
  const x = await reinstalled({ moved: true });
  const format = "mp3-128";
  const old = "Old/mp3-128/007 - 007 Глава.mp3";
  const path = "New/mp3-128/007 - Глава.mp3";
  const track = await seed(x.root, path, "edited MP3 bytes");
  const { size, lastModified } = await track.getFile();
  const after = "d1:" + size + ":" + "a".repeat(64);
  Object.assign(x.file, {
    format,
    localPath: path,
    localSize: size,
    localModifiedAt: lastModified,
  });
  Object.assign(x.job, { format, path });
  Object.assign(x.index.files[0], {
    path,
    size,
    lastModified,
    fingerprint: after,
  });
  const r = JSON.parse(await x.receipt.data.text());
  x.receipt.data = new Blob([JSON.stringify({ ...r, path: old })]);
  x.data.files.set("meta", {
    ...x.file,
    key: "meta",
    fileKey: "metadata",
    format: "metadata",
    localPath: "New/book.json",
  });
  const book = (path) =>
    JSON.stringify({
      schemaVersion: 1,
      id: "123",
      files: [{ key: "source", path, size: 10, format }],
    });
  const base = ".dowlit-backups/" + crypto.randomUUID() + "/originals/";
  await seed(x.root, "New/book.json", book(path));
  await seed(
    x.root,
    base + "Old/book.json",
    book("Old/mp3-128/007 - Глава.mp3"),
  );
  assert.deepEqual(await x.plan(), []);
  const header = new TextEncoder().encode(
    JSON.stringify({ before: "d1:10:" + "b".repeat(64), after, patches: [] }),
  );
  const length = new ArrayBuffer(4);
  new DataView(length).setUint32(0, header.length);
  const backup = await seed(
    x.root,
    base + "snapshots/1.dwl",
    new Blob(["DLM1", length, header]),
  );
  const plan = await x.plan();
  assert.equal(plan.length, 1);
  backup.data = new Blob(["invalid"]);
  assert.deepEqual(await x.clean(plan), { removed: 0, skipped: 1 });
  assert.deepEqual(await x.plan(), []);
  assert.ok(x.dir.children.has("receipt.json"));
});
