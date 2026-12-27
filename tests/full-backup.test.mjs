import { coverJobUrl } from "../src/cover-source.js";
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
    coverJobUrl,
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
        is_drm: options.restricted,
        title: `Book ${id}`,
        art_type: 0,
        cover_url: "https://www.litres.ru/cover.jpg",
      }),
    },
    queue: {
      syncRestrictions: async () => {},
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

test("protected editions are excluded before file lookup, even with stale full variants and all-formats backup", async () => {
  const h = await harness({
    restricted: true,
    settings: { saveCover: true, saveMetadata: true },
  });
  await h.database.put("books", book());
  for (const refreshFormats of [false, true]) {
    const plan = await h.planDownload(
      ["10"],
      { allFormats: true },
      { refreshFormats },
    );
    assert.deepEqual(plan.files, []);
    assert.match(plan.unavailable[0].reason, /Только на ЛитРес/);
    assert.deepEqual(h.requests, []);
  }
  const row = await h.database.get("books", "1:10");
  assert.equal(row.downloadRestricted, true);
  assert.deepEqual(row.files, []);
  assert.deepEqual(
    core.selectFiles(
      { ...book(), downloadRestricted: true },
      { allFormats: true },
    ),
    [],
  );
  assert.equal(core.normalizeBook({ id: 10 }, row).downloadRestricted, true);
  assert.equal(
    core.normalizeBook({ id: 10, is_drm: false }, row).formatsLoaded,
    false,
  );
});

test("no matching audio format never queues a stray cover or book.json", async () => {
  const h = await harness({
    settings: { saveCover: true, saveMetadata: true },
  });
  const files = core.normalizeFiles([
    {
      file_type: "standard_quality_mp3",
      files: [{ id: 91, filename: "01.mp3" }],
    },
  ]);
  await h.database.put("books", book("10", { kind: "audio", files }));
  await h.database.put("books", book("11"));
  for (const overrides of [
    { audioFormat: "mp3-zip" },
    { audioFormats: [], textFormats: [] },
  ]) {
    const skipped = await h.planDownload(["10"], overrides);
    assert.equal(skipped.unavailable.length, 1);
    assert.deepEqual(skipped.files, []);
  }
  const mixed = await h.planDownload(["10", "11"], {
    audioFormats: ["m4b"],
    textFormats: ["epub"],
  });
  assert.deepEqual(
    mixed.files.map((f) => [f.bookId, f.format]),
    [
      ["11", "epub"],
      ["11", "metadata"],
      ["11", "cover"],
    ],
  );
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

test("best preview and enqueue select qualities independently for each book and preserve every chapter", async () => {
  const tracks = (file_type, id) => ({
    file_type,
    files: ["01", "02"].map((name, i) => ({
      id: id + i,
      filename: name + ".mp3",
      size: 100,
    })),
  });
  const low = tracks("standard_quality_mp3_64kbps", 10);
  const h = await harness({
    fetchFiles: async (id) =>
      id === "10"
        ? [
            low,
            tracks("standard_quality_mp3", 20),
            {
              file_type: "zip_with_mp3",
              files: [{ id: 30, filename: "audio.zip", size: 200 }],
            },
            {
              file_type: "mobile_version_mp4",
              files: [
                { id: 31, filename: "audio.m4b", size: 200 },
                { id: 32, filename: "audio.m4a", size: 150 },
              ],
            },
            tracks("introductory_fragment_mp3", 40),
          ]
        : id === "11"
          ? [low]
          : grouped(["fb2.zip", "epub", "a4.pdf"]),
  });
  for (const id of ["10", "11", "12"]) await h.database.put("books", book(id));
  const options = { bestAudio: true, saveMetadata: true, saveCover: true };
  const plan = await h.planDownload(["10", "11", "12"], options, {
    refreshFormats: true,
  });
  const books = (id) =>
    plan.files.filter((f) => f.bookId === id && !f.asset).map((f) => f.format);
  assert.deepEqual(books("10"), ["mp3-128", "mp3-128", "m4b", "m4a"]);
  assert.deepEqual(books("11"), ["mp3-64", "mp3-64"]);
  assert.deepEqual(books("12"), ["fb2.zip", "epub", "a4.pdf"]);
  assert.equal(plan.files.filter((f) => f.asset).length, 6);
  assert.equal(plan.unavailable.length, 0);
  assert.equal(new Set(plan.files.map((f) => f.path)).size, plan.files.length);
  const full = await h.planDownload(["10"], { allFormats: true });
  assert.equal(full.files.length, 7);
  await h.enqueue([], undefined, plan.planId);
  assert.deepEqual(h.queued, plan.files);
  assert.equal(h.requests.length, 3);
});

test("a legacy M4A mislabeled M4B is recognized in cached plans without replacing its download identity", async () => {
  const h = await harness();
  const file = {
    id: "5",
    key: "5:mobile_version_mp4:m4b",
    kind: "audio",
    filename: "book.m4a",
    format: "m4b",
  };
  await h.database.put(
    "books",
    book("10", { files: [file], formats: ["m4b"] }),
  );
  const [cached] = await h.loadFormats(["10"]);
  assert.deepEqual(cached.formats, ["m4a"]);
  const plan = await h.planDownload(["10"], { audioFormat: "m4a" });
  assert.equal(plan.files[0].format, "m4a");
  assert.equal(plan.files[0].fileKey, file.key);
  assert.ok(plan.files[0].path.includes("/m4a/"));
  assert.equal(h.requests.length, 0);
});

test("best preview switches independently from all, custom and preferences for the same selection", async () => {
  const source = await readFile(
    new URL("../src/library.js", import.meta.url),
    "utf8",
  );
  const apply = source.slice(
    source.indexOf("function applyPreviewMode()"),
    source.indexOf("function renderCustomFormats()"),
  );
  const nodes = {
    "preview-custom-formats": {},
    "preview-mode-help": {},
    "preview-format-options": {
      querySelectorAll: () => [],
      querySelector: () => null,
    },
  };
  const next = new Function(
    "$",
    "previewBase",
    "previewCustom",
    `
    let previewMode, previewOverrides, previewRootId = null;
    ${apply}
    return mode => {previewMode = mode; applyPreviewMode(); return previewOverrides;};
  `,
  )(
    (id) => nodes[id],
    { saveMetadata: true, saveCover: true },
    { audioFormats: ["m4a"], textFormats: ["fb2.zip"] },
  );
  const assets = { saveMetadata: true, saveCover: true };
  assert.deepEqual(next("all"), { ...assets, allFormats: true });
  assert.deepEqual(next("best"), { ...assets, bestAudio: true });
  assert.equal(nodes["preview-custom-formats"].hidden, true);
  assert.match(nodes["preview-mode-help"].textContent, /M4B и M4A/);
  assert.deepEqual(next("custom"), {
    ...assets,
    audioFormats: ["m4a"],
    textFormats: ["fb2.zip"],
  });
  assert.equal(nodes["preview-custom-formats"].hidden, false);
  assert.deepEqual(next("preferred"), assets);
});

test("cover is planned once per edition without a thumbnail, respecting opt-out and existing files", async () => {
  const h = await harness({ settings: { saveCover: true } });
  await h.database.put(
    "books",
    book("10", {
      cover: "",
      files: core.normalizeFiles(grouped(["epub", "pdf"])),
    }),
  );
  const plan = await h.planDownload(["10"], { allFormats: true });
  const covers = plan.files.filter((f) => f.format === "cover");
  assert.equal(covers.length, 1);
  assert.equal(covers[0].url, "https://cdn.litres.ru/pub/c/cover/10.jpg");
  assert.ok(covers[0].path.endsWith("/cover.jpg"));
  assert.equal(covers[0].asset, true);
  const disabled = await h.planDownload(["10"], {
    allFormats: true,
    saveCover: false,
  });
  assert.ok(disabled.files.every((f) => f.format !== "cover"));
  await h.database.put("files", {
    key: covers[0].id,
    accountId: "1",
    state: "completed",
    presence: "present",
  });
  const again = await h.planDownload(["10"], { allFormats: true });
  assert.ok(again.files.every((f) => f.format !== "cover"));
});

test("Managed plans probe ZIP only for best MP3, persist a single shared recipe and expose the estimated temporary traffic", async () => {
  const h = await harness({
    destination: { type: "folder", rootId: "test", name: "Полка" },
    settings: { saveMetadata: true, compareZip: true },
  });
  const files = core.normalizeFiles([
    {
      file_type: "standard_quality_mp3_128kbps",
      sample_rate: "44100",
      channels: 2,
      files: [
        { id: 11, filename: "00.mp3", size: 16000, seconds: 1 },
        {
          id: 12,
          filename: "01.mp3",
          size: 32000,
          seconds: 2,
          sample_rate: 48000,
          channels: "1",
          chapter: "Глава 2. Лес",
        },
      ],
    },
    {
      file_type: "mobile_version_mp4",
      files: [{ id: 2, filename: "book.m4b", size: 12345 }],
    },
    {
      file_type: "zip_with_mp3",
      files: [{ id: 3, filename: "book.mp3.zip", size: 45000 }],
    },
  ]);
  const a = book("10", {
    title: "Холмы",
    authors: ["Автор"],
    kind: "audio",
    files,
  });
  await h.database.put("books", a);
  const planned = await h.planDownload(["10"], { bestAudio: true });
  assert.equal(planned.checkCount, 1);
  assert.equal(planned.checkBytes, 45000);
  assert.equal(planned.files.length, 4);
  assert.equal(planned.files[0].audioCheck, planned.files[1].audioCheck);
  assert.equal(planned.audioChecks[0].tracks[1].seconds, 2);
  assert.deepEqual(
    planned.files.map((j) => j.path),
    [
      "Автор/Холмы/mp3-128/001.mp3",
      "Автор/Холмы/mp3-128/002 — Лес.mp3",
      "Автор/Холмы/m4b/Холмы.m4b",
      "Автор/Холмы/book.json",
    ],
  );
  assert.deepEqual(
    planned.files.slice(0, 3).map((j) => j.audio.track),
    [1, 2, 1],
  );
  const meta = JSON.parse(
    Buffer.from(planned.files.at(-1).url.split(",")[1], "base64"),
  );
  assert.ok(meta.files.every((f) => f.path && !f.url));
  const full = await h.planDownload(["10"], { allFormats: true });
  assert.ok(full.files.some((f) => f.format === "mp3-zip"));
  assert.equal(full.checkCount, 0);
  assert.equal(full.files[0].audio.writeTags, false);
  for (const params of [
    { bestAudio: true, compareZip: false },
    { audioFormats: ["mp3-128"] },
    { economy: true },
  ])
    assert.equal((await h.planDownload(["10"], params)).checkCount, 0);
  await h.enqueue(null, null, planned.planId);
  const recipe = await h.database.get("meta", planned.files[0].audioCheck);
  assert.equal(recipe.pending.length, 2);
  assert.deepEqual(
    recipe.tracks.map(({ sampleRate, channels }) => [sampleRate, channels]),
    [
      [44100, 2],
      [48000, 1],
    ],
  );
});

test("Identically named books in separate preview chunks receive different stable destinations", async () => {
  const h = await harness({
    destination: { type: "folder", rootId: "disk", name: "Диск" },
  });
  const common = { title: "Остров", authors: ["Автор"], kind: "audio" };
  await h.database.put(
    "books",
    book("11", { ...common, narrators: ["Второй чтец"] }),
  );
  await h.database.put(
    "books",
    book("10", { ...common, narrators: ["Первый чтец"] }),
  );
  const a = await h.planDownload(["11"]);
  const b = await h.planDownload(["10"]);
  assert.match(a.files[0].path, /Остров \(Второй чтец\)/);
  assert.notEqual(a.files[0].path, b.files[0].path);
});
