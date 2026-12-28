// Each installation gets a fresh extension profile. The only bridge is the test
// library and its .dowlit files. No Chrome data or credentials are copied.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const extension = fileURLToPath(
  new URL("../dist/dowlit-extension/", import.meta.url),
);
const errors = [];
async function install(library, test) {
  const profile = mkdtempSync(join(tmpdir(), "dowlit-reinstall-"));
  let ctx;
  try {
    ctx = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.CHROME_BINARY || chromium.executablePath(),
      headless: true,
      args: [
        "--load-extension=" + extension,
        "--disable-extensions-except=" + extension,
        "--disable-background-networking",
        "--no-first-run",
      ],
    });
    await ctx.route(/^https?:/, (route) => route.abort());
    const sw =
      ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
    const page = await ctx.newPage();
    page.setDefaultTimeout(12000);
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(
      "chrome-extension://" +
        new URL(sw.url()).host +
        "/src/cabinet.html#cabinet",
    );
    await page.evaluate(async (files) => {
      const root = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle(files ? "После переустановки" : "Полка", {
        create: true,
      });
      for (const [path, text] of files || [["Роман.txt", "Тестовое издание"]]) {
        const parts = path.split("/"),
          name = parts.pop();
        let dir = root;
        for (const part of parts)
          dir = await dir.getDirectoryHandle(part, { create: true });
        const stream = await (
          await dir.getFileHandle(name, { create: true })
        ).createWritable();
        await stream.write(text);
        await stream.close();
      }
      window.showDirectoryPicker = async () => root;
      // A fresh installation may already have saved defaults while opening
      // LitRes. This must not suppress the first restore.
      if (files) {
        const response = await chrome.runtime.sendMessage({
          action: "updateSettings",
          settings: { destination: "downloads" },
        });
        if (!response.ok) throw Error(response.error);
      }
    }, library);
    await page.locator(".welcome [data-do=pick]").click();
    await page.waitForSelector(".texts .volume");
    await page.waitForSelector("[data-do=refresh]:enabled");
    return await test(page);
  } finally {
    await ctx?.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

async function copyLibrary(page) {
  return page.evaluate(async () => {
    const result = [];
    async function walk(dir, prefix = "") {
      for await (const [name, item] of dir.entries()) {
        if (item.kind === "directory") await walk(item, prefix + name + "/");
        else if (name.endsWith(".json") || name.endsWith(".txt"))
          result.push([prefix + name, await (await item.getFile()).text()]);
      }
    }
    await walk(await showDirectoryPicker());
    return result;
  });
}

const copy = await install(null, async (page) => {
  const oldId = await page.evaluate(async () => {
    const { db } = await import("./db.js");
    const { saveReading } = await import("./reader-store.js");
    const { normalizeFiles } = await import("./core.js");
    const { handle, rootId } = await db.get("meta", "local-library-root");
    const accountId = "1234",
      bookId = "123",
      createdAt = new Date().toISOString();
    const variants = normalizeFiles([
      {
        file_type: "full-text",
        files: [
          { id: 44, filename: "novel.txt", size: 29 },
          { id: 45, filename: "novel.epub", size: 321 },
        ],
      },
    ]);
    await db.put("books", {
      key: accountId + ":" + bookId,
      id: bookId,
      accountId,
      title: "Роман",
      favorite: true,
      kind: "text",
      authors: ["Тест"],
      files: variants,
    });
    const jobs = variants.map((file, i) => ({
      id: [accountId, bookId, file.key, "folder", rootId].join(":"),
      folderRootId: rootId,
      accountId,
      bookId,
      fileKey: file.key,
      path: i ? "Роман.epub" : "Роман.txt",
      format: file.format,
      size: file.size,
      createdAt,
      status: i ? "downloading" : "completed",
      filename: file.filename,
      downloadId: "fixture-download",
      url: "https://example.invalid/private",
      private: "fixture-private",
    }));
    await db.putMany("jobs", [
      ...jobs,
      {
        ...jobs[1],
        id: accountId + ":" + bookId + ":" + variants[1].key,
        folderRootId: undefined,
        path: "LitRes/Роман.epub",
        status: "queued",
      },
    ]);
    await db.put("files", {
      ...jobs[0],
      key: jobs[0].id,
      localRootId: rootId,
      localPath: "Роман.txt",
      state: "completed",
      presence: "present",
    });
    const pos = { index: 0, offset: 0, progress: 0.42 };
    await saveReading(rootId, handle, "Роман.txt", {
      ...pos,
      title: "Роман",
      updatedAt: Date.now(),
      bookmarks: [{ ...pos, createdAt: Date.now() }],
      history: [Date.now()],
    });
    localStorage.setItem("cabinet-view", "pair");
    localStorage.setItem("dowlit-library-view", "cabinet");
    localStorage.setItem("dowlit-theme", "dark");
    localStorage.setItem("fixture-private", "private");
    window.dispatchEvent(new Event("dowlit-ui-change"));
    const response = await chrome.runtime.sendMessage({
      action: "updateSettings",
      settings: {
        layout: "author-series",
        folder: "Мои книги",
        concurrency: 5,
        textFormats: ["epub"],
        audioFormat: "m4b",
      },
    });
    if (!response.ok) throw new Error(response.error);
    return rootId;
  });
  // Wait for actual automatic saves, not an explicit backup button.
  let files;
  for (let attempt = 0; attempt < 60; attempt++) {
    files = await copyLibrary(page);
    const get = (name) =>
      JSON.parse(files.find(([k]) => k === ".dowlit/" + name + ".json")[1])
        .value;
    const profile = get("profile"),
      ui = get("interface");
    if (
      profile.downloads[0]?.jobs.length === 2 &&
      profile.downloads[0]?.chromeJobs?.length === 1 &&
      ui.prefs["cabinet-view"] === "pair" &&
      ui.prefs["dowlit-library-view"] === "cabinet" &&
      profile.settings.concurrency === 5
    )
      break;
    if (attempt === 59)
      assert.fail(
        JSON.stringify({
          profile,
          ui,
          reason: await page.evaluate(
            () => document.querySelector(".roomNote").textContent,
          ),
        }).slice(0, 1200),
      );
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.doesNotMatch(
    JSON.stringify(files),
    /fixture-download|example.invalid|fixture-private/,
  );
  return { oldId, files };
});
await install(copy.files, async (page) => {
  async function inspect() {
    return page.evaluate(async () => {
      const { db } = await import("./db.js");
      const { rootId } = await db.get("meta", "local-library-root");
      const { data: s, error } = await chrome.runtime.sendMessage({
        action: "getState",
      });
      if (!s) throw new Error(error);
      const reading = await db.get("meta", "reading:" + rootId + ":Роман.txt");
      const files = await db.all("files");
      return {
        rootId,
        folder: s.settings.folder,
        concurrency: s.settings.concurrency,
        owner: s.account?.id,
        login: s.connection.status,
        destination: s.destination.rootId,
        view: localStorage.getItem("dowlit-library-view"),
        layout: document.querySelector(".dl-room").dataset.layout,
        theme: localStorage.getItem("dowlit-theme"),
        favorite: s.books[0]?.favorite,
        statuses: s.jobs.map((j) => j.status).sort(),
        rebound: s.jobs.every(
          (j) =>
            (j.path === "LitRes/Роман.epub"
              ? !j.folderRootId
              : j.folderRootId === rootId) && !j.downloadId,
        ),
        exists: files[0]?.presence,
        bookmarks: reading?.bookmarks.length,
        history: reading?.history?.length,
        error: document.querySelector(".roomNote").textContent,
      };
    });
  }
  const { rootId, error, ...data } = await inspect();
  assert.doesNotMatch(error, /Не удалось|ошибка/i);
  assert.notEqual(rootId, copy.oldId);
  assert.deepEqual(data, {
    folder: "Мои книги",
    concurrency: 5,
    owner: "1234",
    login: "restored",
    destination: rootId,
    layout: "pair",
    view: "cabinet",
    theme: "dark",
    favorite: true,
    statuses: ["completed", "paused", "paused"],
    rebound: true,
    exists: "present",
    bookmarks: 1,
    history: 1,
  });
  await page.reload();
  await page.waitForSelector(".texts .volume");
  assert.deepEqual((await inspect()).statuses, [
    "completed",
    "paused",
    "paused",
  ]);
  await page.locator(".top [data-do=roots]").click();
  await page.waitForSelector(".prefs .profile-status:not(:empty)");
  assert.match(
    await page.locator(".prefs .profile-status").innerText(),
    /Настройки и очередь сохранены/,
  );
  await page.keyboard.press("Escape");
  // A damaged file is left intact on the next refresh.
  await page.evaluate(async () => {
    const { db } = await import("./db.js");
    const { handle } = await db.get("meta", "local-library-root");
    const dir = await handle.getDirectoryHandle(".dowlit");
    const stream = await (
      await dir.getFileHandle("profile.json")
    ).createWritable();
    await stream.write("damaged");
    await stream.close();
  });
  await page.locator(".tools [data-do=refresh]").click();
  await page.waitForFunction(() =>
    document.querySelector(".roomNote").textContent.includes("profile.json"),
  );
  assert.equal(
    await page.evaluate(async () => {
      const { db } = await import("./db.js");
      const { handle } = await db.get("meta", "local-library-root");
      const dir = await handle.getDirectoryHandle(".dowlit");
      return (await (await dir.getFileHandle("profile.json")).getFile()).text();
    }),
    "damaged",
  );
});
console.log(
  "Settings, history, queue and catalog survived a new profile and a renamed folder. Corruption preserved.",
);

// Real OPFS checkpoints from two generations of saved-file records. Only the
// second book moves, so the checkpoint still refers to its old path.
const downloadCopy = await install(null, async (page) => {
  const original = await page.evaluate(async () => {
    const { db } = await import("./db.js");
    const { normalizeFiles, downloadUrl } = await import("./core.js");
    const { startFolderDownload } = await import("./folder-downloads.js");
    const { getLibraryDirectoryById } = await import("./local-files.js");
    const { scanFolder } = await import("./cabinet-catalog.js");
    const { defaults, groupLibrary, openGroup, reviewBook } =
      await import("./optimizer.js");
    const { applyOptimization, lastBatch } =
      await import("./optimizer-write.js");
    const { rootId } = await db.get("meta", "local-library-root");
    const root = await getLibraryDirectoryById(rootId);
    const accountId = "1234",
      keys = [];
    async function download(bookId, title, folder, legacy) {
      const text = "sample-" + bookId;
      const [file] = normalizeFiles([
        {
          file_type: "full-text",
          files: [{ id: 44, filename: "sample.txt", size: text.length }],
        },
      ]);
      const path = folder + "/sample.txt";
      const book = { id: bookId, title, authors: ["Автор"], kind: "text" };
      await db.put("books", {
        ...book,
        accountId,
        key: accountId + ":" + bookId,
        files: [file],
      });
      const job = {
        id: [accountId, bookId, file.key, "folder", rootId].join(":"),
        folderRootId: rootId,
        accountId,
        bookId,
        fileKey: file.key,
        format: file.format,
        filename: file.filename,
        size: file.size,
        path,
        url: downloadUrl(bookId, file),
        createdAt: new Date().toISOString(),
      };
      const transfer = await startFolderDownload(job, root, {
        fetchImpl: async () =>
          new Response(text, {
            headers: {
              "content-type": "application/octet-stream",
              "content-length": String(text.length),
            },
          }),
      });
      keys.push(transfer.receiptKey);
      const downloadId = "folder:" + crypto.randomUUID();
      const bytes = { bytesReceived: transfer.size, totalBytes: transfer.size };
      await db.put("jobs", {
        ...job,
        ...bytes,
        downloadId,
        status: "completed",
      });
      await db.put("meta", {
        key: "transfer:" + downloadId,
        id: downloadId,
        job,
        ...bytes,
        path: transfer.path,
        state: "complete",
      });
      await db.put("files", {
        ...job,
        key: job.id,
        downloadId,
        state: "completed",
        localRootId: rootId,
        localPath: transfer.path,
        presence: "present",
        presenceSource: "filesystem",
        ...(!legacy && {
          receipt: {
            key: transfer.receiptKey,
            crc: transfer.receiptCrc,
            path: transfer.path,
          },
        }),
      });
      if (legacy) return;
      const dir = await root.getDirectoryHandle(folder);
      const manifest = await dir.getFileHandle("book.json", { create: true });
      const stream = await manifest.createWritable();
      await stream.write(
        JSON.stringify({
          schemaVersion: 1,
          ...book,
          files: [{ ...file, path }],
        }),
      );
      await stream.close();
      return path;
    }
    await download("123", "Первая", "Первая [123]", true);
    const oldPath = await download("124", "Вторая", "До переноса", false);
    const { rows } = await scanFolder(rootId, root, { organize: false });
    const groups = groupLibrary(rows, [], new Set([oldPath]));
    const [group] = groups;
    const review = await reviewBook(group, await openGroup(root, group), {
      links: await db.all("files"),
    });
    const result = await applyOptimization(root, rootId, [review], groups, {
      ...defaults,
      folders: true,
    });
    if (result.errors.length) throw Error(result.errors.join(" "));
    const last = await lastBatch(rootId);
    const warning = result.journalWarning;
    if (warning) throw Error(warning);
    return {
      rootId,
      keys: keys.sort(),
      batch: last.batch,
      restorable: last.restorable,
    };
  });
  assert.equal(original.restorable, 2);
  const files = await copyLibrary(page);
  const profile = JSON.parse(
    files.find(([p]) => p === ".dowlit/profile.json")[1],
  ).value;
  assert.equal(profile.optimizer.journals[0].batch, original.batch);
  assert.equal(profile.downloads[0].jobs.length, 2);
  const records = profile.downloads[0].files;
  assert.equal(records.length, 2);
  assert.equal(records.find((f) => f.bookId === "123").receipt, undefined);
  const moved = records.find((f) => f.bookId === "124");
  assert.equal(moved.localPath, "Автор/Вторая/sample.txt");
  assert.equal(moved.receipt.path, "До переноса/sample.txt");
  assert.ok(original.keys.includes(moved.receipt.key));
  assert.ok(Number.isInteger(moved.receipt.crc));
  assert.deepEqual(
    files
      .filter(([p]) => p.endsWith("/receipt.json"))
      .map(([, raw]) => JSON.parse(raw).key)
      .sort(),
    original.keys,
  );
  return { ...original, files };
});

await install(downloadCopy.files, async (page) => {
  const restored = await page.evaluate(async () => {
    const { db } = await import("./db.js");
    const { getLibraryDirectoryById, resolveFile } =
      await import("./local-files.js");
    const { scanFolder } = await import("./cabinet-catalog.js");
    const { planCleanup, applyCleanup } = await import("./library-cleanup.js");
    const { lastBatch } = await import("./optimizer-write.js");
    const { rootId } = await db.get("meta", "local-library-root");
    const root = await getLibraryDirectoryById(rootId);
    await scanFolder(rootId, root, { organize: false });
    const transfers = (await db.prefix("meta", "transfer:")).length;
    const before = await db.all("jobs");
    const preview = await planCleanup(root, rootId);
    const result = await applyCleanup(root, rootId, preview);
    const again = await planCleanup(root, rootId);
    const last = await lastBatch(rootId);
    const files = await db.all("files");
    const saved = await Promise.all(
      files.map(async (f) => ({
        path: f.localPath,
        presence: f.presence,
        text: await (
          await (await resolveFile(root, f.localPath)).getFile()
        ).text(),
      })),
    );
    return {
      rootId,
      transfers,
      before,
      after: await db.all("jobs"),
      keys: preview.receipts.map((r) => r.key).sort(),
      result,
      again,
      batch: last?.batch,
      restorable: last?.restorable,
      imported: last?.books[0].imported,
      saved,
    };
  });
  assert.notEqual(restored.rootId, downloadCopy.rootId);
  assert.equal(restored.transfers, 0);
  assert.equal(restored.before.length, 2);
  assert.ok(
    restored.before.every(
      (j) =>
        j.status === "completed" &&
        !j.downloadId &&
        j.folderRootId === restored.rootId,
    ),
  );
  assert.deepEqual(restored.after, restored.before);
  assert.equal(restored.batch, downloadCopy.batch);
  assert.equal(restored.restorable, downloadCopy.restorable);
  assert.equal(restored.imported, true);
  assert.deepEqual(restored.keys, downloadCopy.keys);
  assert.deepEqual(restored.result.receipts, { removed: 2, skipped: 0 });
  assert.deepEqual(restored.result.warnings, []);
  assert.deepEqual(restored.again, { folders: [], receipts: [], warnings: [] });
  assert.deepEqual(restored.saved, [
    {
      path: "Первая [123]/sample.txt",
      presence: "present",
      text: "sample-123",
    },
    {
      path: "Автор/Вторая/sample.txt",
      presence: "present",
      text: "sample-124",
    },
  ]);
  const files = await copyLibrary(page);
  assert.ok(!files.some(([p]) => p.endsWith("/receipt.json")));
  const preserved = (rows) =>
    rows
      .filter(
        ([p]) => p.startsWith(".dowlit-backups/") || p.endsWith("/book.json"),
      )
      .sort();
  assert.deepEqual(preserved(files), preserved(downloadCopy.files));
  const undo = await page.evaluate(async () => {
    const { db } = await import("./db.js");
    const { getLibraryDirectoryById, resolveFile } =
      await import("./local-files.js");
    const { lastBatch, undoOptimization } =
      await import("./optimizer-write.js");
    const { readSnapshot } = await import("./portable-snapshot.js");
    const { rootId } = await db.get("meta", "local-library-root");
    const root = await getLibraryDirectoryById(rootId);
    const last = await lastBatch(rootId);
    const refused = await undoOptimization(root, rootId, last.batch);
    if (!refused.errors.length)
      throw Error("Missing imported undo confirmation");
    const result = await undoOptimization(root, rootId, last.batch, {
      reviewedBooks: last.books,
    });
    if (result.errors.length) throw Error(result.errors.join(" "));
    const text = await (
      await (await resolveFile(root, "До переноса/sample.txt")).getFile()
    ).text();
    return [
      text,
      (await readSnapshot(root, "profile.json")).value.optimizer?.journals
        .length || 0,
    ];
  });
  assert.deepEqual(undo, ["sample-124", 0]);
});
assert.deepEqual(errors, []);
console.log(
  "Reinstalled library retained its optimization history, books and queue after receipt cleanup.",
);
