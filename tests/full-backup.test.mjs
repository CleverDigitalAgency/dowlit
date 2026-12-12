import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { webcrypto } from "node:crypto";
import { memoryDatabase } from "../src/db.js";
import * as core from "../src/core.js";

const grouped = (extensions = ["epub"]) => [
  {
    file_type: "unknown",
    files: extensions.map((extension) => ({
      id: 13,
      filename: "story.zip",
      extension,
      size: 30,
    })),
  },
];
const book = (id = "10", overrides = {}) => ({
  ...core.normalizeBook({
    id,
    title: `Book ${id}`,
    art_type: 0,
    cover_url: "https://www.litres.ru/cover.jpg",
  }),
  id,
  key: `1:${id}`,
  accountId: "1",
  available: true,
  formatsLoaded: true,
  files: core.normalizeFiles(grouped()),
  ...overrides,
});
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function harness(options = {}) {
  const database = memoryDatabase(),
    queued = [],
    requests = [];
  const settings = {
    saveMetadata: false,
    saveCover: false,
    folder: "LitRes",
    ...(options.settings || {}),
  };
  const source = await readFile(
    new URL("../src/background.js", import.meta.url),
    "utf8",
  );
  const code =
    source.slice(
      source.indexOf("const formatFlights ="),
      source.indexOf("\nfunction enrichLibrary()"),
    ) +
    source.slice(
      source.indexOf("let nextPlanCleanupAt ="),
      source.indexOf("\nfunction cleanSettings("),
    );
  const dependencies = {
    db: database,
    downloads: { checkFilePresence: async () => options.presence || "missing" },
    ...core,
    crypto: webcrypto,
    settings,
    api: {
      fetchFiles: async (id) => {
        requests.push(id);
        return options.fetchFiles
          ? options.fetchFiles(id)
          : grouped(["epub", "txt"]);
      },
      fetchBook: async (id) => ({
        id,
        title: `Book ${id}`,
        art_type: 0,
        cover_url: "https://www.litres.ru/cover.jpg",
      }),
    },
    queue: {
      checkFiles: async () => {},
      enqueue: async (files) => {
        queued.push(...structuredClone(files));
        return { queued: files.length, skipped: 0 };
      },
    },
    getDestination: async () =>
      options.destination || { type: "downloads", name: "Загрузки Chrome" },
    changed: () => {},
  };
  const load = new Function(
    ...Object.keys(dependencies),
    `
    let account = { id: "1" };
    async function requireAccount() { if (!account) throw new Error("Нет аккаунта"); return {...account}; }
    ${code}
    return { loadFormats, planDownload, enqueue, switchAccount(id) { account = id ? {id} : null; } };
  `,
  );
  return {
    ...load(...Object.values(dependencies)),
    database,
    queued,
    requests,
    settings,
    setDestination(value) {
      options.destination = value;
    },
  };
}

test("full preview refreshes cached formats and persists exact credential-free per-format snapshot", async () => {
  const h = await harness();
  await h.database.put("books", book());
  const cached = await h.planDownload(["10"], { allFormats: true });
  assert.equal(cached.files.length, 1);
  assert.equal(h.requests.length, 0);
  const fresh = await h.planDownload(
    ["10"],
    { allFormats: true },
    { refreshFormats: true },
  );
  assert.deepEqual(
    fresh.files.map((f) => f.format),
    ["epub", "txt"],
  );
  assert.equal(new Set(fresh.files.map((f) => f.id)).size, 2);
  assert.equal(h.requests.length, 1);
  assert.equal(fresh.totalBytes, 60);
  assert.equal(fresh.expiresAt - fresh.createdAt, 30 * 60 * 1000);
  assert.deepEqual(
    (await h.database.get("meta", `plan:${fresh.planId}`)).files,
    fresh.files,
  );
  assert.ok(fresh.files.every((f) => !f.headers && !/sid=/i.test(f.url)));
});

test("simultaneous forced and normal format refresh share one owner-bound API flight", async () => {
  const started = deferred(),
    release = deferred();
  const h = await harness({
    fetchFiles: async () => {
      started.resolve();
      await release.promise;
      return grouped(["epub", "txt"]);
    },
  });
  await h.database.put("books", book());
  const first = h.loadFormats(["10"], { force: true });
  await started.promise;
  const second = h.loadFormats(["10"], { force: true });
  const third = h.loadFormats(["10"]);
  release.resolve();
  const results = await Promise.all([first, second, third]);
  assert.equal(h.requests.length, 1);
  assert.ok(results.every(([value]) => value.files.length === 2));
});

test("metadata and cover repairs are planned even when content is already saved, honoring overrides", async () => {
  const h = await harness();
  const current = book();
  current.files[0].url = "https://www.litres.ru/test?sid=private";
  current.files[0].sid = "private";
  await h.database.put("books", current);
  await h.database.put("files", {
    key: `1:10:${current.files[0].key}`,
    accountId: "1",
    state: "completed",
    presence: "present",
  });
  const plan = await h.planDownload(["10"], {
    allFormats: true,
    saveMetadata: true,
    saveCover: true,
  });
  assert.equal(plan.skipped, 1);
  assert.deepEqual(
    plan.files.map((f) => f.format),
    ["metadata", "cover"],
  );
  assert.ok(plan.files.every((f) => f.asset));
  assert.equal(plan.unknownSizeCount, 1);
  const metadata = JSON.parse(
    Buffer.from(plan.files[0].url.split(",")[1], "base64").toString(),
  );
  assert.ok(!("url" in metadata.files[0]));
  assert.ok(!("sid" in metadata.files[0]));
  await h.enqueue([], undefined, plan.planId);
  assert.equal(h.queued.length, 2);
});

test("enqueue uses the reviewed snapshot after catalog and preferences change without another API request", async () => {
  const h = await harness();
  await h.database.put("books", book());
  const plan = await h.planDownload(["10"], { allFormats: true });
  await h.database.put(
    "books",
    book("10", {
      title: "Changed",
      files: core.normalizeFiles(grouped(["epub", "txt", "fb2.zip"])),
    }),
  );
  h.settings.folder = "Elsewhere";
  h.settings.saveMetadata = true;
  const result = await h.enqueue([], undefined, plan.planId);
  assert.equal(result.queued, 1);
  assert.deepEqual(h.queued, plan.files);
  assert.equal(h.requests.length, 0);
});

test("a plan cannot be enqueued under another account or after expiry", async () => {
  const h = await harness();
  await h.database.put("books", book());
  const plan = await h.planDownload(["10"], { allFormats: true });
  h.switchAccount("2");
  await assert.rejects(
    h.enqueue([], undefined, plan.planId),
    /текущего аккаунта/,
  );
  h.switchAccount("1");
  const stored = await h.database.get("meta", `plan:${plan.planId}`);
  await h.database.put("meta", { ...stored, expiresAt: Date.now() - 1 });
  await assert.rejects(h.enqueue([], undefined, plan.planId), /устарел/);
  assert.equal(h.queued.length, 0);
});

test("switching account during forced metadata fetch aborts the plan without publishing or saving results", async () => {
  const started = deferred(),
    release = deferred();
  const h = await harness({
    fetchFiles: async () => {
      started.resolve();
      await release.promise;
      return grouped(["txt"]);
    },
  });
  await h.database.put("books", book());
  const preview = h.planDownload(
    ["10"],
    { allFormats: true },
    { refreshFormats: true },
  );
  await started.promise;
  h.switchAccount("2");
  release.resolve();
  await assert.rejects(preview, (error) => error.code === "AUTH_MISMATCH");
  assert.deepEqual(
    (await h.database.get("books", "1:10")).files.map((f) => f.format),
    ["epub"],
  );
  assert.equal((await h.database.all("meta")).length, 0);
});

test("unavailable catalog books are reported instead of scheduling stale cached files", async () => {
  const h = await harness();
  await h.database.put("books", book("10", { available: false }));
  const plan = await h.planDownload(["10", "11"], {
    allFormats: true,
    saveMetadata: true,
    saveCover: true,
  });
  assert.equal(plan.files.length, 0);
  assert.equal(plan.unavailable.length, 2);
  assert.equal(h.requests.length, 0);
});

test("folder plans skip present files only in that root while unknown, missing and failed files remain retryable", async () => {
  const h = await harness({
    destination: { type: "folder", rootId: "new-root", name: "Library" },
  });
  const current = book("10", {
    files: core.normalizeFiles(grouped(["epub", "txt", "fb2.zip", "rtf.zip"])),
  });
  await h.database.put("books", current);
  const [epub, txt, fb2, rtf] = current.files;
  await h.database.put("files", {
    key: `1:10:${epub.key}`,
    accountId: "1",
    bookId: "10",
    fileKey: epub.key,
    state: "completed",
    presence: "present",
    localRootId: "old-root",
  });
  await h.database.put("files", {
    key: `1:10:${txt.key}`,
    accountId: "1",
    bookId: "10",
    fileKey: txt.key,
    state: "completed",
    presence: "present",
    localRootId: "new-root",
  });
  await h.database.put("files", {
    key: `1:10:${fb2.key}`,
    accountId: "1",
    bookId: "10",
    fileKey: fb2.key,
    state: "completed",
    presence: "unknown",
    localRootId: "new-root",
  });
  await h.database.put("jobs", {
    id: `1:10:${rtf.key}`,
    accountId: "1",
    status: "failed",
  });
  const plan = await h.planDownload(["10"], { allFormats: true });
  assert.equal(plan.skipped, 1);
  assert.deepEqual(
    plan.files.map((f) => f.format),
    ["epub", "fb2.zip", "rtf.zip"],
  );
  assert.ok(
    plan.files.every(
      (f) => f.folderRootId === "new-root" && f.folderRootName === "Library",
    ),
  );
});

test("authorization failure stops preparation rather than masquerading as an unavailable book", async () => {
  const h = await harness({
    fetchFiles: async () => {
      throw Object.assign(new Error("Session expired"), { code: "AUTH" });
    },
  });
  await h.database.put("books", book("10", { formatsLoaded: false }));
  await assert.rejects(
    h.planDownload(["10"], { allFormats: true }),
    (error) => error.code === "AUTH",
  );
  assert.equal((await h.database.all("meta")).length, 0);
});

test("two folder previews have independent job identities and saved or active copies never suppress another root", async () => {
  const h = await harness({
    destination: { type: "folder", rootId: "root-a", name: "A" },
  });
  const current = book();
  await h.database.put("books", current);
  const planA = await h.planDownload(["10"], {
    allFormats: true,
    saveMetadata: true,
    saveCover: true,
  });
  assert.ok(planA.files.every((file) => file.id.endsWith(":folder:root-a")));
  for (const file of planA.files) {
    await h.database.put("jobs", { ...file, status: "downloading" });
    await h.database.put("files", {
      ...file,
      key: file.id,
      state: "completed",
      presence: "present",
      localRootId: "root-a",
    });
  }
  h.setDestination({ type: "folder", rootId: "root-b", name: "B" });
  const planB = await h.planDownload(["10"], {
    allFormats: true,
    saveMetadata: true,
    saveCover: true,
  });
  assert.equal(planB.skipped, 0);
  assert.equal(planB.files.length, 3);
  assert.ok(planB.files.every((file) => file.id.endsWith(":folder:root-b")));
  assert.equal(
    new Set([...planA.files, ...planB.files].map((file) => file.id)).size,
    6,
  );
  await h.enqueue([], undefined, planA.planId);
  await h.enqueue([], undefined, planB.planId);
  assert.deepEqual(
    h.queued.map((file) => file.folderRootId),
    ["root-a", "root-a", "root-a", "root-b", "root-b", "root-b"],
  );
});

test("portable backups are adopted only when the matching file is physically present", async () => {
  for (const presence of ["missing", "present"]) {
    const h = await harness({
      destination: { type: "folder", rootId: "transferred", name: "Library" },
      presence,
    });
    const b = book(),
      f = b.files[0];
    await h.database.put("books", b);
    await h.database.put("meta", {
      key: "audio-index:transferred",
      files: [
        {
          bookId: b.id,
          fileKey: f.key,
          format: f.format,
          path: "custom.epub",
          size: f.size,
        },
      ],
    });
    const plan = await h.planDownload([b.id], { allFormats: true });
    assert.equal(plan.skipped, presence === "present" ? 1 : 0);
    const records = await h.database.all("files");
    if (presence === "present")
      assert.equal(records[0].localPath, "custom.epub");
    else assert.deepEqual(records, []);
  }
});
