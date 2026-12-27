// Two genuinely separate extension profiles. The only bridge is the test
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
      "chrome-extension://" + new URL(sw.url()).host + "/src/cabinet.html#cabinet",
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
    files = await page.evaluate(async () => {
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
assert.deepEqual(errors, []);
console.log(
  "Settings, history, queue and catalog survived a new profile and a renamed folder. Corruption preserved.",
);
