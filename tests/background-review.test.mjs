import { coverJobUrl } from "../src/cover-source.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { memoryDatabase } from "../src/db.js";
import { DownloadQueue } from "../src/queue.js";
import { LibrarySync } from "../src/sync.js";
import { DownloadRouter } from "../src/download-router.js";
import { pathIndex } from "../src/manifest-paths.js";
import { extractedKey } from "../src/zip-tracks.js";
import * as core from "../src/core.js";

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const event = () => ({ addListener() {} });

async function backgroundHarness(database, folderLookup, configure) {
  const values = {
    activeAccount: { id: "1", label: "Fixture" },
    settings: { saveMetadata: false, saveCover: false },
  };
  const chrome = {
    runtime: {
      id: "fixture",
      onMessage: event(),
      onStartup: event(),
      sendMessage: async () => {},
      getURL: (value) => `chrome-extension://fixture/${value}`,
    },
    storage: {
      local: {
        get: async () => structuredClone(values),
        set: async (additions) => Object.assign(values, additions),
        remove: async (key) => {
          delete values[key];
        },
      },
    },
    declarativeNetRequest: {
      getDynamicRules: async () => [],
      updateDynamicRules: async () => {},
      getSessionRules: async () => [],
      updateSessionRules: async () => {},
    },
    cookies: {
      get: async () => ({ value: "fixture-session" }),
      onChanged: event(),
    },
    alarms: {
      get: async () => ({}),
      clear: async () => {},
      create: async () => {},
      onAlarm: event(),
    },
    action: {
      setBadgeText: async () => {},
      setBadgeBackgroundColor: async () => {},
    },
    downloads: {
      search: async () => [],
      onChanged: event(),
      onErased: event(),
      pause: async () => {},
    },
    permissions: { contains: async () => false },
    notifications: { onClicked: event() },
    tabs: { query: async () => [] },
  };
  const source = (
    await readFile(new URL("../src/background.js", import.meta.url), "utf8")
  ).replace(/^import[\s\S]*?;\r?\n/gm, "");
  const dependencies = {
    db: database,
    api: {
      getAccount: async () => values.activeAccount,
      fetchBook: async (id) => ({ id, is_drm: false }),
    },
    ...core,
    pathIndex,
    extractedKey,
    releaseAudioChecks: async () => {},
    coverJobUrl,
    DownloadQueue,
    LibrarySync,
    DownloadRouter,
    getLibraryDirectoryById: async (id) => {
      if (folderLookup) return folderLookup(id);
      throw new Error("Folder handles are not part of this fixture");
    },
    startFolderDownload: async () => {
      throw new Error("Unexpected folder download in fixture");
    },
    inspectFolderDownload: async () => null,
    discardFolderDownload: async () => {},
    chrome,
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  configure?.(dependencies);
  const load = new Function(
    ...Object.keys(dependencies),
    `return (async () => { ${source}\n await ready; return { getState, dispatch }; })();`,
  );
  return load(...Object.values(dependencies));
}

function sessionFixture() {
  const fixture = {
    sid: "fixture-session",
    identity: async () => ({ id: "1" }),
    rules: [{ id: 1001 }],
    installed: [],
    configure({ api, chrome }) {
      api.getAccount = () => fixture.identity();
      chrome.cookies.get = async () => ({ value: fixture.sid });
      chrome.cookies.onChanged.addListener = (listener) => {
        fixture.change = (sid) => {
          fixture.sid = sid;
          listener({ cookie: { name: "SID", domain: ".litres.ru" } });
        };
      };
      chrome.declarativeNetRequest.getSessionRules = async () => fixture.rules;
      chrome.declarativeNetRequest.updateSessionRules = async ({
        addRules,
        removeRuleIds,
      }) => {
        fixture.rules = fixture.rules
          .filter((rule) => !removeRuleIds.includes(rule.id))
          .concat(addRules);
        for (const rule of addRules)
          fixture.installed.push(
            rule.action.requestHeaders.find((h) => h.header === "Session-Id")
              .value,
          );
      };
    },
  };
  return fixture;
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("manual and scheduled scans offer restored books without starting old or new jobs", async () => {
  const database = memoryDatabase();
  const book = {
    id: "10",
    accountId: "1",
    key: "1:10",
    title: "Book",
    kind: "text",
    downloadRestricted: true,
    formatsLoaded: true,
    formats: [],
    files: [],
  };
  const job = {
    id: "1:10:pdf",
    bookId: "10",
    accountId: "1",
    format: "pdf",
    fileKey: "obsolete",
    status: "restricted",
    createdAt: "2025-01-01",
  };
  await database.put("books", book);
  await database.put("jobs", job);
  await database.put("jobs", {
    ...job,
    id: "1:10:cover",
    format: "cover",
    status: "completed",
    asset: true,
  });
  await database.put("meta", {
    key: "sync:1",
    baselineCompletedAt: "2025-01-01",
  });
  let alarm,
    permitted = true,
    transfers = 0;
  const notifications = [];
  const bg = await backgroundHarness(database, null, ({ api, chrome }) => {
    api.fetchLibrary = async () => [{ id: 10 }];
    api.fetchFiles = async () => [
      { file_type: "epub", files: [{ id: 123, filename: "fresh.epub" }] },
    ];
    chrome.alarms.onAlarm.addListener = (fn) => {
      alarm = fn;
    };
    chrome.permissions.contains = async () => permitted;
    chrome.notifications.create = async (id, payload) =>
      notifications.push({ id, ...payload });
    chrome.downloads.download = async () => ++transfers;
  });
  await bg.dispatch({
    action: "updateSettings",
    settings: { notifications: true, monitoring: true },
  });
  permitted = false;
  await bg.dispatch({ action: "syncLibrary" });
  await settle();
  const state = await bg.getState();
  assert.equal(state.stats.new, 1);
  assert.equal(state.stats.failed, 0);
  assert.equal(state.books[0].downloadRestored, true);
  assert.equal((await database.get("jobs", job.id)).status, "restored");
  assert.equal((await database.get("jobs", "1:10:cover")).status, "completed");
  assert.deepEqual(notifications, []);
  permitted = true;
  alarm({ name: "dowlit-library" });
  await settle();
  alarm({ name: "dowlit-library" });
  await settle();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].id, "dowlit-new-1");
  assert.match(notifications[0].message, /Снова доступны для скачивания — 1/);
  await bg.dispatch({ action: "retryFailed" });
  await bg.dispatch({ action: "resumeAll" });
  const preview = await bg.dispatch({
    action: "previewDownload",
    bookIds: ["10"],
  });
  assert.deepEqual(
    preview.files.map((file) => file.format),
    ["epub"],
  );
  await bg.dispatch({ action: "markSeen", bookIds: ["10"] });
  await bg.dispatch({ action: "syncLibrary" });
  await settle();
  assert.equal((await bg.getState()).stats.new, 0);
  assert.equal((await database.get("books", book.key)).downloadRestored, false);
  assert.equal(notifications.length, 1);
  assert.equal(transfers, 0);
});

test("an unconfirmed preview is rechecked and cannot consume the restoration notice", async () => {
  const database = memoryDatabase();
  await database.put("books", {
    id: "10",
    key: "1:10",
    accountId: "1",
    title: "Book",
    downloadRestricted: true,
    formatsLoaded: true,
    formats: [],
    files: [],
  });
  let refreshes = 0;
  const bg = await backgroundHarness(database, null, ({ api }) => {
    api.fetchLibrary = async () => [{ id: 10 }];
    api.fetchFiles = async () => {
      refreshes++;
      return [
        {
          file_type: "epub",
          files: [{ id: refreshes, filename: "book.epub" }],
        },
      ];
    };
  });
  const preview = await bg.dispatch({
    action: "previewDownload",
    bookIds: ["10"],
    refreshFormats: true,
  });
  assert.equal(preview.files.length, 1);
  assert.equal((await bg.getState()).stats.new, 0);
  await bg.dispatch({ action: "syncLibrary" });
  await settle();
  const book = await database.get("books", "1:10");
  assert.equal(book.downloadRestored, true);
  assert.equal(book.files[0].id, "2");
  assert.equal((await bg.getState()).stats.new, 1);
  assert.deepEqual(await database.all("jobs"), []);
});

test("startup removes stale rules before validating the stored account", async () => {
  const fixture = sessionFixture();
  const pending = deferred();
  fixture.identity = () => pending.promise;
  const database = memoryDatabase();
  await database.put("jobs", {
    id: "1:10:audio",
    accountId: "1",
    downloadId: 42,
    status: "downloading",
    createdAt: new Date().toISOString(),
  });
  let paused;
  const background = await backgroundHarness(database, null, (deps) => {
    fixture.configure(deps);
    deps.chrome.downloads.search = async () => [
      { id: 42, state: "in_progress" },
    ];
    deps.chrome.downloads.pause = async (id) => {
      paused = id;
    };
  });
  assert.deepEqual(fixture.rules, []);
  assert.equal(paused, undefined);
  pending.resolve({ id: "2" });
  await settle();
  assert.deepEqual(fixture.installed, []);
  assert.equal(paused, 42);
  const state = await background.getState();
  assert.equal(state.connection.status, "account-changed");
  assert.equal(state.settings.queuePaused, true);
});

test("a cookie replaced during verification is never installed, even before onChanged", async () => {
  const fixture = sessionFixture();
  fixture.identity = async () => {
    fixture.sid = "fixture-replaced";
    return { id: "1" };
  };
  const background = await backgroundHarness(
    memoryDatabase(),
    null,
    fixture.configure,
  );
  await settle();
  assert.deepEqual(fixture.installed, []);
  assert.deepEqual(fixture.rules, []);
  assert.equal((await background.getState()).connection.status, "expired");
});

test("restart resumes interrupted downloads only with a verified session", async () => {
  const fixture = sessionFixture();
  const database = memoryDatabase();
  await database.put("jobs", {
    id: "1:10:audio",
    accountId: "1",
    downloadId: 42,
    status: "downloading",
    attempts: 1,
    createdAt: new Date().toISOString(),
  });
  let resumed = false;
  const background = await backgroundHarness(database, null, (deps) => {
    fixture.configure(deps);
    deps.chrome.downloads.search = async () => [
      {
        id: 42,
        state: resumed ? "in_progress" : "interrupted",
        canResume: true,
      },
    ];
    deps.chrome.downloads.resume = async (id) => {
      assert.equal(id, 42);
      assert.equal(fixture.installed.at(-1), fixture.sid);
      resumed = true;
    };
  });
  await settle();
  assert.equal(resumed, true);
  assert.equal(
    (await database.get("jobs", "1:10:audio")).status,
    "downloading",
  );
  assert.equal(fixture.rules.length, 1);
  assert.equal(
    JSON.stringify(await background.getState()).includes(fixture.sid),
    false,
  );
  await background.dispatch({ action: "disconnect" });
  assert.deepEqual(fixture.rules, []);
});

test("SID changes remove the rule until identity matches and ignore stale checks", async () => {
  const fixture = sessionFixture();
  const background = await backgroundHarness(
    memoryDatabase(),
    null,
    fixture.configure,
  );
  await settle();
  assert.deepEqual(fixture.installed, ["fixture-session"]);
  const pending = deferred();
  fixture.identity = () => pending.promise;
  fixture.change("fixture-intermediate");
  await settle();
  assert.deepEqual(fixture.rules, []);
  fixture.identity = async () => ({ id: "1" });
  fixture.change("fixture-renewed");
  await settle();
  pending.resolve({ id: "1" });
  await settle();
  assert.deepEqual(fixture.installed, ["fixture-session", "fixture-renewed"]);
  assert.equal(fixture.rules.length, 1);
  fixture.identity = async () => ({ id: "2" });
  fixture.change("fixture-other");
  await settle();
  assert.deepEqual(fixture.rules, []);
  assert.equal(fixture.installed.includes("fixture-other"), false);
  assert.equal(
    (await background.getState()).connection.status,
    "account-changed",
  );
});

test("state snapshot cannot return old account books or dereference null after disconnect", async () => {
  const database = memoryDatabase();
  await database.put("books", {
    key: "1:10",
    id: "10",
    accountId: "1",
    title: "Private fixture",
    files: [{ key: "f", format: "epub", kind: "text", fragment: false }],
    formatsLoaded: true,
  });
  const background = await backgroundHarness(database);
  const originalAll = database.all.bind(database),
    readStarted = deferred(),
    releaseRead = deferred();
  let intercept = true;
  database.all = async (store, accountId) => {
    const rows = await originalAll(store, accountId);
    if (intercept && store === "books" && accountId === "1") {
      intercept = false;
      readStarted.resolve();
      await releaseRead.promise;
    }
    return rows;
  };
  const stateRequest = background.getState();
  await readStarted.promise;
  await background.dispatch({ action: "disconnect" });
  releaseRead.resolve();
  const state = await stateRequest;
  assert.equal(state.account, null);
  assert.deepEqual(state.books, []);
  assert.deepEqual(state.jobs, []);
});

test("cancelled sync cannot notify or publish old account success after catalog commit completes", async () => {
  const database = memoryDatabase();
  await database.put("meta", {
    key: "sync:1",
    baselineCompletedAt: "2025-01-01",
  });
  const commitStarted = deferred(),
    releaseCommit = deferred();
  const originalCommit = database.commitCatalog.bind(database);
  database.commitCatalog = async (...args) => {
    commitStarted.resolve();
    await releaseCommit.promise;
    return originalCommit(...args);
  };
  let notifications = 0;
  const sync = new LibrarySync({
    database,
    normalizeBook: core.normalizeBook,
    api: {
      getAccount: async () => ({ id: "1" }),
      fetchLibrary: async () => [{ id: "11", title: "New book" }],
    },
    notify: async () => {
      notifications++;
      return true;
    },
  });
  const flight = sync.run({ id: "1" });
  await commitStarted.promise;
  sync.cancel();
  releaseCommit.resolve();
  await flight;
  assert.equal(notifications, 0);
  assert.equal(sync.state.lastSuccess, null);
});

test("imported catalog never trusts remote presence or restores download handles and credentials", async () => {
  const database = memoryDatabase();
  const background = await backgroundHarness(database);
  await background.dispatch({
    action: "importCatalog",
    catalog: {
      schemaVersion: 1,
      accounts: [{ id: "1", sid: "private-session" }],
      books: [
        {
          id: "10",
          accountId: "1",
          title: "Imported",
          authors: ["Author"],
          sid: "private-session",
          files: [{ url: "https://evil.test/token" }],
          formatsLoaded: true,
        },
      ],
      files: [
        {
          accountId: "1",
          bookId: "10",
          fileKey: "11:unknown:epub",
          format: "epub",
          filename: "book.epub",
          state: "completed",
          presence: "present",
          downloadId: 99,
          url: "https://evil.test/token",
          sid: "private-session",
        },
      ],
    },
  });
  const [file] = await database.all("files");
  assert.equal(file.presence, "unknown");
  assert.equal(file.downloadId, undefined);
  assert.equal(file.url, undefined);
  assert.equal(file.sid, undefined);
  const [book] = await database.all("books");
  assert.equal(book.formatsLoaded, false);
  assert.equal(book.sid, undefined);
  assert.deepEqual(book.files, []);
  const exported = await background.dispatch({ action: "exportCatalog" });
  assert.ok(!JSON.stringify(exported).includes("private-session"));
  assert.ok(!JSON.stringify(exported).includes("evil.test"));
});

test("preview retries unknown files and skips active intentions without writing new jobs", async () => {
  const database = memoryDatabase();
  const files = ["epub", "fb2.zip", "txt"].map((format, index) => ({
    id: String(index + 11),
    key: `k${index}`,
    format,
    filename: `book.${format}`,
    kind: "text",
    fragment: false,
    size: 100,
  }));
  await database.put("books", {
    key: "1:10",
    id: "10",
    accountId: "1",
    title: "Book",
    authors: ["Author"],
    files,
    formatsLoaded: true,
  });
  await database.put("files", {
    key: "1:10:k0",
    accountId: "1",
    bookId: "10",
    fileKey: "k0",
    state: "completed",
    presence: "unknown",
    downloadId: null,
  });
  await database.put("jobs", {
    id: "1:10:k1",
    accountId: "1",
    bookId: "10",
    status: "paused",
    url: "data:application/json;base64,dGVzdA==",
    downloadId: null,
    createdAt: "2025-01-01",
  });
  const background = await backgroundHarness(database);
  const plan = await background.dispatch({
    action: "previewDownload",
    bookIds: ["10"],
    overrides: { allFormats: true },
  });
  assert.equal(plan.skipped, 1);
  assert.ok(plan.files.every((file) => !("url" in file)));
  const stored = await database.get("meta", "plan:" + plan.planId);
  assert.ok(stored.files.every((file) => file.url));
  const { jobs, books } = await background.getState();
  assert.ok(!("url" in jobs[0]));
  assert.equal(books[0].active, true);
  assert.ok((await database.get("jobs", jobs[0].id)).url);
  assert.deepEqual(
    plan.files.map((file) => file.format),
    ["epub", "txt"],
  );
  assert.equal((await database.all("jobs")).length, 1);
});

test("upgrade checks old failures by edition, leaves a regular failure retryable and protects successful files", async () => {
  const database = memoryDatabase();
  const checked = [];
  const entry = (id, format, status) => ({
    id: "1:" + id + ":" + format,
    bookId: id,
    accountId: "1",
    format,
    status,
    createdAt: "2025-01-01",
    asset: format === "cover",
    attempts: 1,
    error:
      status === "failed"
        ? "Загрузка прервана: Войдите в ЛитРес и обновите библиотеку"
        : null,
  });
  for (const [id, format] of [
    ["10", "pdf"],
    ["11", "pdf"],
    ["12", "epub"],
    ["13", "html"],
    ["14", "pdf"],
  ]) {
    await database.put("books", {
      id,
      key: "1:" + id,
      accountId: "1",
      title: "Book " + id,
      kind: "text",
      formatsLoaded: true,
      files: [{ key: format, format, kind: "text" }],
    });
    await database.put(
      "jobs",
      entry(id, format, id === "14" ? "completed" : "failed"),
    );
    await database.put("jobs", entry(id, "cover", "completed"));
  }
  const bg = await backgroundHarness(database, null, ({ api }) => {
    api.fetchBook = async (id) => {
      checked.push(id);
      return { id, is_drm: id !== "13" };
    };
  });
  await settle();
  const state = await bg.getState();
  assert.deepEqual(checked.sort(), ["10", "11", "12", "13"]);
  assert.equal(state.stats.failed, 1);
  assert.equal(state.jobs.filter((j) => j.status === "restricted").length, 3);
  assert.equal(state.books.filter((b) => b.status === "restricted").length, 3);
  assert.equal(state.jobs.find((j) => j.format === "html").status, "failed");
  assert.equal(state.jobs.filter((j) => j.status === "completed").length, 6);
  await bg.dispatch({ action: "retryJob", id: "1:10:pdf" });
  await settle();
  assert.equal((await database.get("jobs", "1:10:pdf")).status, "restricted");
});

test("a preview can target a saved folder without changing the default or falling back when access is lost", async () => {
  const database = memoryDatabase();
  await database.put("books", {
    key: "1:10",
    id: "10",
    accountId: "1",
    title: "Example",
    authors: ["Author"],
    formatsLoaded: true,
    files: [
      {
        id: "11",
        key: "k",
        format: "epub",
        kind: "text",
        filename: "example.epub",
        size: 100,
      },
    ],
  });
  let available = true;
  const bg = await backgroundHarness(database, (id) =>
    available && id === "disk" ? { name: "Books" } : null,
  );
  const request = {
    action: "previewDownload",
    bookIds: ["10"],
    overrides: { allFormats: true },
  };
  const plan = await bg.dispatch({ ...request, destinationRootId: "disk" });
  assert.equal(plan.files[0].folderRootId, "disk");
  assert.ok(!plan.files[0].path.startsWith("LitRes/"));
  const standard = await bg.dispatch(request);
  assert.equal(standard.destination.type, "downloads");
  assert.ok(standard.files[0].path.startsWith("LitRes/"));
  available = false;
  await assert.rejects(
    bg.dispatch({ action: "enqueue", planId: plan.planId, makeDefault: true }),
    /Папка отключена/,
  );
  assert.equal((await database.all("jobs")).length, 0);
  assert.equal((await bg.getState()).destination.type, "downloads");
});

test("only an opted-in, accepted plan changes the default folder, without redirecting earlier jobs", async () => {
  const database = memoryDatabase();
  for (const id of ["a", "b"])
    await database.put("meta", {
      key: "library-root:" + id,
      rootId: id,
      name: "Books",
      handle: { name: "Books" },
    });
  await database.put("books", {
    key: "1:10",
    id: "10",
    accountId: "1",
    title: "Example",
    authors: [],
    formatsLoaded: true,
    files: [
      {
        id: "11",
        key: "k",
        format: "epub",
        kind: "text",
        filename: "book.epub",
        size: 100,
      },
    ],
  });
  const bg = await backgroundHarness(
    database,
    async (id) => (await database.get("meta", "library-root:" + id))?.handle,
  );
  await bg.dispatch({ action: "pauseAll" });
  const queue = async (destinationRootId, makeDefault) => {
    const plan = await bg.dispatch({
      action: "previewDownload",
      bookIds: ["10"],
      destinationRootId,
      overrides: { allFormats: true },
    });
    const result = await bg.dispatch({
      action: "enqueue",
      planId: plan.planId,
      makeDefault,
    });
    assert.equal(result.defaultError, undefined);
    assert.equal(result.queued, 1);
    return (await bg.getState()).destination;
  };
  assert.equal((await queue("a", true)).rootId, "a");
  assert.equal((await queue("b", false)).rootId, "a");
  assert.equal((await queue("", true)).type, "downloads");
  assert.deepEqual(
    (await database.all("jobs")).map((j) => j.folderRootId || "").sort(),
    ["", "a", "b"],
  );
});

test("local scan tracks edited and renamed books and distinguishes folders with identical names", async () => {
  const database = memoryDatabase();
  const background = await backgroundHarness(database);
  await database.put("meta", {
    key: "local-library-root",
    name: "LitRes",
    rootId: "root-a",
  });
  await database.put("files", {
    key: "1:10:f",
    accountId: "1",
    bookId: "10",
    fileKey: "f",
    state: "completed",
    size: 100,
    path: "LitRes/A/book.epub",
    presence: "present",
  });
  const scan = async (files) =>
    background.dispatch({
      action: "recordLocalScan",
      files,
      rootId: (await database.get("meta", "local-library-root")).rootId,
    });
  assert.equal(
    (await scan([{ path: "book.epub", name: "book.epub", size: 100 }])).matched,
    0,
  );
  assert.equal(
    (
      await scan([
        { path: "A/book.epub", name: "book.epub", size: 100, bookId: "10" },
      ])
    ).matched,
    1,
  );
  assert.equal(
    (
      await scan([
        { path: "A/book.epub", name: "book.epub", size: 125, bookId: "10" },
      ])
    ).matched,
    1,
  );
  let file = await database.get("files", "1:10:f");
  assert.equal(file.presence, "present");
  assert.equal(file.locallyModified, true);
  assert.equal(file.localSize, 125);
  await background.dispatch({
    action: "localFilesChanged",
    rootId: "root-a",
    renames: [{ from: "A/book.epub", to: "Renamed.epub" }],
  });
  await scan([{ path: "Renamed.epub", name: "Renamed.epub", size: 125 }]);
  file = await database.get("files", "1:10:f");
  assert.equal(file.localPath, "Renamed.epub");
  assert.equal(file.presence, "present");
  await database.put("meta", {
    key: "local-library-root",
    name: "LitRes",
    rootId: "root-b",
  });
  await assert.rejects(
    background.dispatch({
      action: "recordLocalScan",
      rootId: "root-a",
      files: [],
    }),
    /папка изменилась/,
  );
  await assert.rejects(
    background.dispatch({
      action: "localFilesChanged",
      rootId: "root-a",
      renames: [],
    }),
    /папка изменилась/,
  );
  await scan([]);
  assert.equal((await database.get("files", "1:10:f")).presence, "present");
  await database.put("meta", {
    key: "local-library-root",
    name: "LitRes",
    rootId: "root-a",
  });
  await scan([]);
  assert.equal((await database.get("files", "1:10:f")).presence, "missing");
});

test("folder scans prefer exact paths and never mix equally sized variants of a book", async () => {
  const database = memoryDatabase();
  const background = await backgroundHarness(database);
  await database.put("meta", {
    key: "local-library-root",
    name: "LitRes",
    rootId: "root-a",
  });
  const file = (folder, format, name = "01.mp3") => ({
    path: `${folder}/${format}/${name}`,
    bookId: "10",
    name,
    size: 100,
  });
  const save = (format, name) =>
    database.put("files", {
      ...file("LitRes/Book", format, name),
      key: format,
      format,
      state: "completed",
    });
  await save("mp3-128");
  await save("mp3-64");
  await save("mp3-320");
  await save("a4.pdf", "same.pdf");
  await save("a6.pdf", "same.pdf");
  await database.put("files", {
    ...file("LitRes/Book", "m4b", "book.m4b"),
    key: "m4b",
    format: "m4b",
    actualFilename: "/Downloads/LitRes/Book/m4b/book (1).m4b",
    state: "completed",
  });
  const result = await background.dispatch({
    action: "recordLocalScan",
    rootId: "root-a",
    files: [
      file("Moved", "mp3-64"),
      file("Duplicate", "mp3-128"),
      file("Book", "mp3-128"),
      file("Moved", "a6.pdf", "same.pdf"),
      file("Book", "m4b", "book.m4b"),
      file("Book", "m4b", "book (1).m4b"),
    ],
  });
  const linked = async (key) => (await database.get("files", key)).localPath;
  assert.equal(result.matched, 4);
  assert.equal(await linked("mp3-128"), "Book/mp3-128/01.mp3");
  assert.equal(await linked("mp3-64"), "Moved/mp3-64/01.mp3");
  assert.equal(await linked("mp3-320"), undefined);
  assert.equal(await linked("a6.pdf"), "Moved/a6.pdf/same.pdf");
  assert.equal(await linked("a4.pdf"), undefined);
  assert.equal(await linked("m4b"), "Book/m4b/book (1).m4b");
});

test("an inferred scan match must be unique in both directions and yield to exact paths", async () => {
  const database = memoryDatabase();
  const background = await backgroundHarness(database);
  await database.put("meta", {
    key: "local-library-root",
    name: "LitRes",
    rootId: "root-a",
  });
  const file = (dir, name) => ({
    path: dir + "/mp3-128/" + name,
    bookId: "10",
    name,
    size: 100,
  });
  const save = (key, dir, name) =>
    database.put("files", {
      ...file("LitRes/" + dir, name),
      key,
      format: "mp3-128",
      state: "completed",
    });
  await save("two-copies", "Old", "01.mp3");
  await save("other", "Old", "02.mp3");
  await save("exact", "Book", "02.mp3");
  await save("candidate-a", "Old", "03.mp3");
  await save("candidate-b", "Old", "03.mp3");
  const result = await background.dispatch({
    action: "recordLocalScan",
    rootId: "root-a",
    files: [
      file("Book", "01.mp3"),
      file("Copy", "01.mp3"),
      file("Book", "02.mp3"),
      file("Book", "03.mp3"),
    ],
  });
  assert.equal(result.matched, 1);
  assert.equal(
    (await database.get("files", "exact")).localPath,
    "Book/mp3-128/02.mp3",
  );
  for (const key of ["two-copies", "other", "candidate-a", "candidate-b"])
    assert.equal((await database.get("files", key)).localPath, undefined);
});

test("controlJobs rejects malformed and mixed-owner requests before touching any jobs", async () => {
  const database = memoryDatabase();
  const bg = await backgroundHarness(database);
  await bg.dispatch({ action: "pauseAll" });
  const jobs = ["1", "2"].map((accountId) => ({
    accountId,
    id: accountId + ":10:track",
    createdAt: new Date().toISOString(),
    status: "paused",
  }));
  await database.putMany("jobs", jobs);
  const send = (ids, command = "cancel") =>
    bg.dispatch({ action: "controlJobs", ids, command });
  const own = jobs[0].id;
  for (const ids of [undefined, null, [], [""], [123], own, [own, {}]])
    await assert.rejects(send(ids), /список загрузок/);
  await assert.rejects(send([own], "cancelAll"), /команда/);
  await assert.rejects(send([own, jobs[1].id]), /аккаунта/);
  await assert.rejects(send([own, "stale"]), /аккаунта/);
  assert.deepEqual(await database.all("jobs"), jobs);
  assert.deepEqual(await send([own]), { updated: 1 });
  assert.equal((await database.get("jobs", own)).status, "cancelled");
  assert.deepEqual(await database.get("jobs", jobs[1].id), jobs[1]);
});

test("selective resume leaves global pause enabled and a second pause stops the group", async () => {
  const database = memoryDatabase();
  const started = [];
  const stopped = [];
  const bg = await backgroundHarness(database, null, ({ chrome }) => {
    chrome.downloads.download = async (options) =>
      started.push(options.filename);
    chrome.downloads.pause = async (id) => stopped.push(id);
  });
  const jobs = ["other", "selected"].map((id) => ({
    id,
    accountId: "1",
    path: id + ".mp3",
    status: "queued",
    attempts: 0,
    createdAt: new Date().toISOString(),
  }));
  await database.putMany("jobs", jobs);
  await bg.dispatch({ action: "pauseAll" });
  const before = (await bg.getState()).settings.queuePauseId;
  await bg.dispatch({
    action: "controlJobs",
    ids: ["selected"],
    command: "resume",
  });
  await settle();
  assert.deepEqual(started, ["selected.mp3"]);
  assert.equal((await bg.getState()).settings.queuePaused, true);
  assert.equal((await database.get("jobs", "other")).status, "paused");
  await bg.dispatch({ action: "pauseAll" });
  assert.deepEqual(stopped, [1]);
  assert.notEqual((await bg.getState()).settings.queuePauseId, before);
  assert.equal((await database.get("jobs", "selected")).status, "paused");
});

test("archive processing leases prevent duplicate work and allow explicit retry after failure", async () => {
  const database = memoryDatabase();
  const background = await backgroundHarness(database);
  await database.put("jobs", {
    id: "1:10:f",
    accountId: "1",
    status: "completed",
    extractArchives: true,
    postprocess: { status: "pending" },
  });
  const call = (action) => background.dispatch({ action, id: "1:10:f" });
  let claim = await call("claimProcessing");
  assert.equal(claim.claimed, true);
  assert.equal((await call("claimProcessing")).claimed, false);
  await assert.rejects(call("retryProcessing"), /уже распаковывается/);
  await background.dispatch({
    action: "finishProcessing",
    id: "1:10:f",
    token: claim.token,
    error: "Test failure",
  });
  assert.equal((await call("claimProcessing")).claimed, false);
  await call("retryProcessing");
  claim = await call("claimProcessing");
  assert.equal(claim.claimed, true);
  const reclaimed = await background.dispatch({
    action: "claimProcessing",
    id: "1:10:f",
    reclaimAbandoned: true,
  });
  assert.equal(reclaimed.claimed, true);
  assert.equal(
    (
      await background.dispatch({
        action: "finishProcessing",
        id: "1:10:f",
        token: claim.token,
      })
    ).ignored,
    true,
  );
  await background.dispatch({ action: "disconnect" });
  await background.dispatch({
    action: "finishProcessing",
    id: "1:10:f",
    token: reclaimed.token,
  });
  assert.equal(
    (await database.get("jobs", "1:10:f")).postprocess.status,
    "completed",
  );
});

test("separate folder scans and late rename acknowledgements remain bound to their own root", async () => {
  const database = memoryDatabase(),
    background = await backgroundHarness(database);
  await database.put("meta", {
    key: "local-library-root",
    name: "Books",
    rootId: "root-b",
  });
  await database.put("meta", {
    key: "library-root:root-a",
    name: "Books",
    rootId: "root-a",
  });
  await database.put("meta", {
    key: "library-root:root-b",
    name: "Books",
    rootId: "root-b",
  });
  for (const rootId of ["root-a", "root-b"])
    await database.put("files", {
      key: `1:10:f:folder:${rootId}`,
      accountId: "1",
      bookId: "10",
      fileKey: "f",
      state: "completed",
      size: 100,
      path: "A/book.epub",
      localPath: "A/book.epub",
      localRootId: rootId,
      presence: "present",
      presenceSource: "filesystem",
    });
  await background.dispatch({
    action: "localFilesChanged",
    rootId: "root-a",
    renames: [{ from: "A/book.epub", to: "Renamed.epub" }],
  });
  await background.dispatch({
    action: "recordLocalScan",
    rootId: "root-a",
    files: [
      { path: "Renamed.epub", name: "Renamed.epub", size: 101, bookId: "10" },
    ],
  });
  assert.equal(
    (await database.get("files", "1:10:f:folder:root-a")).localPath,
    "Renamed.epub",
  );
  assert.equal(
    (await database.get("files", "1:10:f:folder:root-b")).localPath,
    "A/book.epub",
  );
  await background.dispatch({
    action: "recordLocalScan",
    rootId: "root-b",
    files: [],
  });
  assert.equal(
    (await database.get("files", "1:10:f:folder:root-a")).presence,
    "present",
  );
  assert.equal(
    (await database.get("files", "1:10:f:folder:root-b")).presence,
    "missing",
  );
  assert.equal(
    (await database.get("meta", "local-index:root-a")).files.length,
    1,
  );
  assert.equal(
    (await database.get("meta", "local-index:root-b")).files.length,
    0,
  );
});

test("catalog export keeps relative metadata without session URLs or absolute host paths", async () => {
  const data = memoryDatabase();
  const background = await backgroundHarness(data);
  await data.put("accounts", {
    id: "1",
    label: "Fixture",
    token: "private-fixture",
  });
  await data.put("books", {
    key: "1:42",
    accountId: "1",
    id: "42",
    title: "Зима",
    favorite: true,
    cover: "https://example.invalid/private-fixture",
    url: "https://example.invalid/?sid=private-fixture",
    files: [
      {
        id: "10",
        filename: "/private-fixture/Зима.epub?sid=private-fixture",
        url: "private-fixture",
        format: "epub",
        token: "private-fixture",
      },
    ],
  });
  for (const [i, path] of [
    "Книги/Зима.epub",
    "/private-fixture/file",
    "C:\\private-fixture\\file",
    "\\\\private-fixture\\file",
    "../private-fixture",
  ].entries()) {
    await data.put("files", {
      key: "1:42:" + i,
      bookId: "42",
      accountId: "1",
      fileKey: String(i),
      filename: "C:\\private-fixture\\Зима.epub",
      actualFilename: "/private-fixture/book",
      localRoot: "private-fixture",
      path,
      downloadId: 77,
    });
  }
  const exported = await background.dispatch({ action: "exportCatalog" });
  assert.doesNotMatch(JSON.stringify(exported), /private-fixture|downloadId/);
  assert.equal(exported.books[0].files[0].format, "epub");
  assert.equal(exported.books[0].files[0].filename, "Зима.epub");
  assert.equal(exported.files[0].filename, "Зима.epub");
  assert.deepEqual(exported.files.map((f) => f.path).filter(Boolean), [
    "Книги/Зима.epub",
  ]);
  const restore = await backgroundHarness(memoryDatabase());
  assert.deepEqual(
    await restore.dispatch({ action: "importCatalog", catalog: exported }),
    { books: 1, files: 5 },
  );
});

test("auto optimization applies only to new local plans and honors explicit formats and original backups", async () => {
  const database = memoryDatabase();
  const formats = ["mp3-64", "mp3-128", "mp3-zip", "m4b", "m4a", "epub", "pdf"];
  await database.put("books", {
    key: "1:18",
    id: "18",
    accountId: "1",
    title: "Серия. Домой",
    authors: ["Автор"],
    narrators: ["Чтец"],
    series: [{ name: "Серия", order: 2 }],
    files: formats.map((format, i) => ({
      key: format,
      id: String(100 + i),
      filename: [
        "01.mp3",
        "01.mp3",
        "book.mp3.zip",
        "book.m4b",
        "book.m4a",
        "book.epub",
        "book.pdf",
      ][i],
      kind: i < 5 ? "audio" : "text",
      format,
      size: 123 + i,
      chapter: "Начало",
    })),
    formatsLoaded: true,
    downloadRestricted: false,
  });
  const bg = await backgroundHarness(database, () => ({ name: "Test" }));
  assert.equal((await bg.getState()).settings.autoOptimize, true);
  await bg.dispatch({
    action: "updateSettings",
    settings: {
      autoOptimize: true,
      textFormats: ["epub"],
      audioFormat: "m4b",
      compareZip: false,
      writeAudioTags: false,
      layout: "flat",
    },
  });
  const preview = (overrides = {}, destinationRootId = "disk") =>
    bg.dispatch({
      action: "previewDownload",
      bookIds: ["18"],
      destinationRootId,
      overrides,
    });
  const local = await preview();
  const chosen = (plan) => plan.files.map((r) => r.format);
  const recipe = async (plan) => database.get("meta", "plan:" + plan.planId);
  assert.deepEqual(chosen(local), [
    "mp3-128",
    "m4b",
    "m4a",
    "epub",
    "pdf",
    "metadata",
    "cover",
  ]);
  assert.equal(
    local.files[0].path,
    "Автор/Серия/02 — Домой/mp3-128/001 — Начало.mp3",
  );
  assert.equal(local.checkCount, 1);
  assert.equal((await recipe(local)).files[0].audio.writeTags, true);
  assert.equal((await recipe(local)).files[0].audio.singleDisc, true);
  assert.equal((await preview({ compareZip: false })).checkCount, 0);
  const custom = await preview({ audioFormats: ["m4a"], textFormats: [] });
  assert.deepEqual(chosen(custom), ["m4a", "metadata", "cover"]);
  const full = await preview({ allFormats: true });
  assert.deepEqual(chosen(full), formats);
  assert.equal((await recipe(full)).files[0].audio.writeTags, false);
  assert.equal(full.checkCount, 0);
  assert.deepEqual(chosen(await preview({}, "")), ["m4b", "epub"]);
  await bg.dispatch({
    action: "updateSettings",
    settings: { autoOptimize: false },
  });
  assert.deepEqual(chosen(await preview()), ["m4b", "epub"]);
  assert.equal((await recipe(local)).files[0].audio.writeTags, true);
  assert.deepEqual(await database.all("jobs"), []);
});

test("M4A and M4B count chapters within the chosen encoding, including already saved parts", async () => {
  const database = memoryDatabase();
  const bg = await backgroundHarness(database, () => ({
    name: "Test",
    async getDirectoryHandle() {
      return this;
    },
    async getFileHandle() {
      return { getFile: async () => ({ size: 123 }) };
    },
  }));
  const files = core.normalizeFiles(
    [64, 128].map((bitrate) => ({
      file_type: "mobile_version_mp4",
      bitrate,
      files: ["book.m4b", "01.m4a", "02.m4a"].map((filename, i) => ({
        id: bitrate * 10 + i,
        filename,
        size: 123,
      })),
    })),
  );
  await database.put("books", {
    key: "1:19",
    id: "19",
    accountId: "1",
    title: "Книга",
    authors: ["Автор"],
    files,
    formatsLoaded: true,
    downloadRestricted: false,
  });
  await bg.dispatch({
    action: "updateSettings",
    settings: { autoOptimize: true },
  });
  async function preview(overrides = {}) {
    const visible = await bg.dispatch({
      action: "previewDownload",
      bookIds: ["19"],
      destinationRootId: "disk",
      overrides,
    });
    return (await database.get("meta", "plan:" + visible.planId)).files;
  }
  const planned = await preview();
  const tracks = planned.filter((job) => job.audio);
  assert.deepEqual(
    tracks.map((j) => [j.path, j.audio.track, j.audio.total]),
    [
      ["Автор/Книга/m4b/Книга.m4b", 1, 1],
      ["Автор/Книга/m4a/001 — Книга.m4a", 1, 2],
      ["Автор/Книга/m4a/002 — Книга.m4a", 2, 2],
    ],
  );
  const side = planned.find((j) => j.format === "metadata");
  const manifest = JSON.parse(Buffer.from(side.url.split(",")[1], "base64"));
  assert.equal(manifest.files.length, files.length);
  for (const job of tracks) {
    const entry = manifest.files.find((f) => f.key === job.fileKey);
    assert.equal(entry.bitrate, 128);
    assert.equal(entry.path, job.path);
    assert.equal(manifest.files.filter((f) => f.path === job.path).length, 1);
    assert.deepEqual(core.audioPosition(manifest, entry), {
      track: job.audio.track,
      total: job.audio.total,
    });
  }
  const full = (await preview({ allFormats: true })).filter((j) => j.audio);
  assert.equal(full.length, 6);
  assert.equal(new Set(full.map((j) => j.path)).size, 6);
  assert.ok(full.every((j) => !j.audio.writeTags));
  const first = tracks[1];
  await database.put("files", {
    key: first.id,
    bookId: "19",
    accountId: "1",
    fileKey: first.fileKey,
    state: "completed",
    format: first.format,
    presenceSource: "filesystem",
    localPath: first.path,
    localRootId: "disk",
  });
  const remaining = (await preview()).filter((j) => j.format === "m4a");
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].path, tracks[2].path);
  assert.equal(remaining[0].audio.track, 2);
  assert.equal(remaining[0].audio.total, 2);
});

test("an excluded MP3 ZIP stays out of the plan until explicitly restored or a replacement track disappears", async () => {
  const database = memoryDatabase();
  const fileSet = new Set(["book.json", "001.mp3"]);
  const root = {
    name: "Test",
    async getDirectoryHandle() {
      return this;
    },
    async getFileHandle(name) {
      if (!fileSet.has(name))
        throw new DOMException("No file", "NotFoundError");
      return { getFile: async () => ({ size: 100 }) };
    },
  };
  const bg = await backgroundHarness(database, () => root);
  const files = [
    {
      key: "a",
      id: "1",
      filename: "01.mp3",
      format: "mp3-128",
      kind: "audio",
      size: 123,
    },
    {
      key: "b",
      id: "2",
      filename: "book.mp3.zip",
      format: "mp3-zip",
      kind: "audio",
      size: 87,
    },
  ];
  await database.put("books", {
    key: "1:10",
    id: "10",
    accountId: "1",
    title: "Book",
    authors: ["Author"],
    files,
    formatsLoaded: true,
    downloadRestricted: false,
  });
  for (const [fileKey, format, localPath] of [
    ["a", "mp3-128", "Renamed/mp3-128/001.mp3"],
    ["b", "mp3-zip", "Old/mp3-zip/book.mp3.zip"],
    ["metadata", "metadata", "Renamed/book.json"],
  ])
    await database.put("files", {
      key: "1:10:" + fileKey + ":folder:disk",
      bookId: "10",
      accountId: "1",
      fileKey,
      state: "completed",
      format,
      presenceSource: "filesystem",
      localPath,
      localRootId: "disk",
      ...(format === "mp3-zip" ? { optimizedTo: ["a"], expectedSize: 87 } : {}),
    });
  const zip = {
    id: "1:10:b:folder:disk",
    bookId: "10",
    accountId: "1",
    fileKey: "b",
    format: "mp3-zip",
    folderRootId: "disk",
    createdAt: "2025-01-01",
    status: "completed",
  };
  await database.put("jobs", zip);
  const preview = (restoreArchives, destinationRootId = "disk") =>
    bg.dispatch({
      action: "previewDownload",
      bookIds: ["10"],
      destinationRootId,
      overrides: { allFormats: true, restoreArchives },
    });
  const plan = await preview(false);
  assert.equal(plan.excludedArchives, 1);
  assert.equal(plan.files.length, 0);
  assert.equal(plan.skipped, 1);
  assert.deepEqual((await bg.getState()).jobs, []);
  assert.equal((await database.get("jobs", zip.id)).status, "completed");
  const other = await preview(false, "other-disk");
  assert.equal(other.files.length, 2);
  const restore = await preview(true);
  assert.equal(restore.excludedArchives, 1);
  assert.equal(restore.files[0].path, "Renamed/mp3-zip/Book.mp3.zip");
  assert.deepEqual(
    (await database.get("files", "1:10:b:folder:disk")).optimizedTo,
    ["a"],
  );
  // A restore in progress, or a completed undo, must be visible again.
  await database.put("jobs", { ...zip, status: "queued" });
  assert.equal((await bg.getState()).jobs[0].status, "queued");
  await database.put("jobs", zip);
  fileSet.add("book.mp3.zip");
  assert.equal((await preview(false)).excludedArchives, 0);
  assert.equal((await bg.getState()).jobs[0].status, "completed");
  fileSet.delete("book.mp3.zip");
  fileSet.delete("001.mp3");
  assert.equal((await preview(false)).files.length, 2);
});

test("ZIP-only audio splits for normal local downloads, original names and bytes remain available explicitly", async () => {
  const database = memoryDatabase();
  const bg = await backgroundHarness(database, () => ({
    name: "Books",
    async getDirectoryHandle() {
      return this;
    },
    async getFileHandle() {
      return { getFile: async () => ({ size: 99 }) };
    },
  }));
  const archive = {
    key: "z",
    id: "99",
    filename: "tracks.mp3.zip",
    size: 123,
    kind: "audio",
    format: "mp3-zip",
  };
  const book = {
    key: "1:10",
    id: "10",
    accountId: "1",
    title: "Book",
    authors: ["Author"],
    files: [archive],
    formatsLoaded: true,
    downloadRestricted: false,
  };
  await database.put("books", book);
  const preview = (overrides = {}, destinationRootId = "disk") =>
    bg.dispatch({
      action: "previewDownload",
      bookIds: ["10"],
      destinationRootId,
      overrides,
    });
  const first = await preview({ extractArchives: true });
  assert.equal(first.files[0].splitMp3, true);
  assert.equal(first.files[0].extractArchives, false);
  assert.equal(first.files[0].postprocess, null);
  for (const result of [
    await preview({ allFormats: true }),
    await preview({ audioFormats: ["mp3-zip"] }),
    await preview({}, ""),
  ])
    assert.equal(result.files[0].splitMp3, undefined);
  const row = {
    accountId: "1",
    bookId: "10",
    localRootId: "disk",
    state: "completed",
    presenceSource: "filesystem",
  };
  await database.put("files", {
    ...row,
    key: "1:10:z:folder:disk",
    fileKey: "z",
    format: "mp3-zip",
    extractedCount: 1,
    localPath: first.files[0].path,
    optimizedTo: ["z:extracted:1"],
    presence: "missing",
    expectedSize: 123,
  });
  await database.put("files", {
    ...row,
    key: "1:10:z:extracted:1:folder:disk",
    fileKey: "z:extracted:1",
    format: "mp3-vbr",
    localPath: "Author/Book/mp3-vbr/001.mp3",
    presence: "present",
    size: 99,
  });
  const repeat = await preview();
  assert.equal(
    repeat.files.some((file) => file.format === "mp3-zip"),
    false,
  );
  assert.equal(repeat.skipped, 1);
  assert.equal(repeat.excludedArchives, 0);
  assert.equal(
    (await preview({ allFormats: true, restoreArchives: true })).files[0]
      .format,
    "mp3-zip",
  );
});

test("local scan matches NFC and NFD, never reattaches ambiguous paths", async () => {
  const database = memoryDatabase(),
    bg = await backgroundHarness(database);
  await database.put("meta", {
    key: "local-library-root",
    rootId: "disk",
    name: "Books",
  });
  const path = "Автор/Мой дом/mp3-128/001.mp3";
  const key = "1:10:f:folder:disk";
  await database.put("files", {
    key,
    accountId: "1",
    bookId: "10",
    fileKey: "f",
    format: "mp3-128",
    size: 12,
    state: "completed",
    localRootId: "disk",
    presenceSource: "filesystem",
    localPath: path,
    presence: "present",
  });
  const scan = (...names) =>
    bg.dispatch({
      action: "recordLocalScan",
      rootId: "disk",
      files: names.map((name) => ({
        path: name,
        name: "001.mp3",
        size: 12,
        bookId: "10",
      })),
    });
  await scan(path.normalize("NFD"));
  assert.equal((await database.get("files", key)).presence, "present");
  await bg.dispatch({
    action: "localFilesChanged",
    rootId: "disk",
    renames: [{ from: path, to: path.replace("001", "002") }],
  });
  assert.equal(
    (await database.get("files", key)).localPath,
    path.replace("001", "002"),
  );
  const moved = path.replace("001", "002");
  await scan(moved, moved.normalize("NFD"));
  assert.equal((await database.get("files", key)).presence, "unknown");
});
