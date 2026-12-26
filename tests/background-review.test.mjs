import { coverJobUrl } from "../src/cover-source.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { memoryDatabase } from "../src/db.js";
import { DownloadQueue } from "../src/queue.js";
import { LibrarySync } from "../src/sync.js";
import { DownloadRouter } from "../src/download-router.js";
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
