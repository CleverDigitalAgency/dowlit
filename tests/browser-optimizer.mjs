// Packaged extension, disposable OPFS library. Never opens a native picker or
// reads the user's music, extension profile, account or download history.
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
const profile = mkdtempSync(join(tmpdir(), "dowlit-optimizer-"));
const library = "Тест оптимизации",
  story = "Вечер на перевале",
  other = "Зимний лес";
const chapters = ["Встреча", "Поезд"];
const archive = story + "/mp3-zip/" + story + ".mp3.zip";
const errors = [];
let context, page;

async function seed() {
  await page.evaluate(
    async ({ library, story, other, chapters }) => {
      const { zipSync } = await import("./vendor/fflate.js");
      const root = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle(library, { create: true });
      async function put(path, data) {
        const parts = path.split("/");
        const name = parts.pop();
        let folder = root;
        for (const p of parts)
          folder = await folder.getDirectoryHandle(p, { create: true });
        const writable = await (
          await folder.getFileHandle(name, { create: true })
        ).createWritable();
        await writable.write(data);
        await writable.close();
      }
      for (const [index, title] of [story, other].entries()) {
        const files = [],
          entries = {};
        for (const [i, chapter] of chapters.entries()) {
          // Synthetic MPEG headers and different inert payloads in each track.
          const bytes = new Uint8Array(384 * 80).fill(index * 2 + i + 1);
          for (let n = 0; n < 80; n++) bytes.set([255, 251, 0x94, 0], n * 384);
          const filename = "0" + i + ".mp3";
          const path = title + "/mp3-128/" + filename;
          await put(path, bytes);
          entries["Audio/" + (2 - i) + ".mp3"] = bytes;
          files.push({
            key: title + "-" + i,
            kind: "audio",
            format: "mp3-128",
            filename,
            path,
            track: i + 1,
            chapter,
            size: bytes.length,
          });
        }
        if (title === story) {
          const filename = title + ".mp3.zip",
            path = title + "/mp3-zip/" + filename;
          const packed = zipSync(entries);
          await put(path, packed);
          files.push({
            key: "zip",
            kind: "audio",
            format: "mp3-zip",
            filename,
            path,
            size: packed.length,
          });
        }
        await put(
          title + "/book.json",
          JSON.stringify({
            schemaVersion: 1,
            id: String(501 + index),
            title,
            authors: ["Анна Лесная"],
            narrators: ["Игорь Ветров"],
            year: 2020,
            files,
          }),
        );
      }
      window.showDirectoryPicker = async () => root;
    },
    { library, story, other, chapters },
  );
}

async function inventory() {
  return page.evaluate(async (library) => {
    const root = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle(library);
    const files = {},
      backups = {};
    async function visit(folder, prefix = "") {
      for await (const [name, handle] of folder.entries()) {
        if (!prefix && name.startsWith(".") && name !== ".dowlit-backups")
          continue;
        const path = prefix + name;
        if (handle.kind === "directory") await visit(handle, path + "/");
        else {
          const file = await handle.getFile();
          const digest = await crypto.subtle.digest(
            "SHA-256",
            await file.arrayBuffer(),
          );
          (path.startsWith(".dowlit-backups/") ? backups : files)[path] =
            Array.from(new Uint8Array(digest));
        }
      }
    }
    await visit(root);
    return { files, backups };
  }, library);
}

// Only the synthetic OPFS library. Files alone cannot tell us whether a
// successful archive removal left its containing directory behind.
async function storyFolders(recreate = false) {
  return page.evaluate(
    async ({ library, story, recreate }) => {
      const root = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle(library);
      const book = await root.getDirectoryHandle(story);
      if (recreate) {
        await book.getDirectoryHandle("mp3-zip", { create: true });
        // This unrelated empty folder is not in the optimization journal.
        await book.getDirectoryHandle("Мои заметки", { create: true });
      }
      const names = [];
      for await (const [name, handle] of book.entries())
        if (handle.kind === "directory") names.push(name);
      return names.sort();
    },
    { library, story, recreate },
  );
}

async function progress(seed = false) {
  return page.evaluate(
    async ({ seed, story }) => {
      const { listEditions, saveProgress } = await import("./audio-catalog.js");
      const { normalizeProgress } = await import("./player-state.js");
      const rootId = document
        .querySelector("#files")
        .contentWindow.dowlitFiles.root();
      const editions = await listEditions({ rootId });
      const edition = editions.find((e) =>
        e.tracks.some((t) => t.path.startsWith(story + "/")),
      );
      if (!edition || edition.tracks.length !== 2)
        throw Error("Missing test edition");
      const trackId = edition.tracks[1].id;
      if (seed) {
        const state = normalizeProgress(edition, {
          trackId,
          position: 1,
          updatedAt: Date.now(),
          run: 1,
          bookmarks: [
            { id: "b", trackId, position: 0.5, note: "Тут", createdAt: 100 },
          ],
          history: [
            {
              id: "s",
              startedAt: 100,
              endedAt: 1100,
              events: [{ kind: "listen", trackId, from: 0, to: 1 }],
            },
          ],
        });
        await saveProgress(edition, state, { flush: true });
        return;
      }
      const {
        position,
        bookmarks,
        history,
        trackId: current,
      } = edition.progress;
      return {
        edition: edition.id,
        trackId,
        current,
        position,
        bookmarks,
        history,
      };
    },
    { story, seed },
  );
}

async function screenshot(name) {
  if (process.env.DOWLIT_QA)
    await page.screenshot({ path: join(process.env.DOWLIT_QA, name + ".png") });
}

try {
  context = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROME_BINARY || chromium.executablePath(),
    headless: true,
    viewport: { width: 1366, height: 840 },
    args: [
      "--load-extension=" + extension,
      "--disable-extensions-except=" + extension,
      "--disable-background-networking",
      "--no-first-run",
    ],
  });
  context.setDefaultTimeout(15000);
  await context.route(/^https?:/, (route) => route.abort());
  const worker =
    context.serviceWorkers()[0] ||
    (await context.waitForEvent("serviceworker"));
  page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(
    "chrome-extension://" +
      new URL(worker.url()).host +
      "/src/cabinet.html#cabinet",
  );
  await seed();
  const before = await inventory();
  assert.equal(Object.keys(before.files).length, 7);
  await page.locator(".welcome [data-do=pick]").click();
  await page.locator(".audio .case").nth(1).waitFor();
  await page.locator(".top [data-do=files]").click();
  const frame = page.frameLocator("#files");
  const books = frame
    .locator("#local-files .local-book")
    .filter({ hasText: "Имена и теги" });
  const first = books.filter({ hasText: story }),
    second = books.filter({ hasText: other });
  await second.locator(".local-book-select").waitFor();
  const idle = () =>
    page.waitForFunction(
      () => !document.querySelector("#files").contentWindow.dowlitFiles.busy(),
    );
  await idle();
  await progress(true);
  const originalState = await progress();
  assert.equal(originalState.position, 1);
  assert.equal(originalState.current, originalState.trackId);
  assert.equal(originalState.bookmarks[0].note, "Тут");
  assert.equal(
    originalState.history[0].events[0].trackId,
    originalState.trackId,
  );

  const optimize = frame.locator("#optimize-library");
  const dialog = frame.locator("#optimizer-dialog[open]");
  const plans = dialog.locator(".opt-book");
  const close = async () => {
    await dialog.locator("#opt-close").click();
    await dialog.waitFor({ state: "hidden" });
    await idle();
  };
  const confirm = async () => {
    await dialog.locator("#opt-confirm").click();
    await dialog.locator("#opt-done").waitFor();
    assert.match(await dialog.locator("#opt-summary").innerText(), /книг · 1$/);
  };
  // No selection means all books. A row button takes priority over a
  // selection on a different book. Reviewing either must leave OPFS intact.
  await optimize.click();
  await plans.nth(1).waitFor();
  assert.equal(await plans.count(), 2);
  for (const title of [story, other])
    assert.equal(await plans.filter({ hasText: title }).count(), 1);
  assert.ok(!(await dialog.locator("#opt-options").isVisible()));
  assert.match(await dialog.locator("#opt-plan").innerText(), /ZIP · 1/);
  assert.match(await dialog.locator("#opt-needed").innerText(), /временно/);
  assert.equal(
    (await dialog.locator("#opt-backup").innerText()) === "0 Б",
    false,
  );
  await screenshot("optimizer-all");
  await dialog.locator("#opt-apply").click();
  assert.match(
    await dialog.locator("#opt-summary").innerText(),
    /компактным резервом/,
  );
  assert.match(
    await dialog.locator("#opt-confirm").innerText(),
    /удалить 1 ZIP навсегда/,
  );
  await screenshot("optimizer-confirm-default");
  await dialog.locator("#opt-back").click();
  assert.deepEqual(await inventory(), before);
  await dialog.locator("#opt-only-zip").click();
  assert.equal(await plans.count(), 1);
  assert.equal(await dialog.locator("#opt-permanent").isChecked(), true);
  assert.equal(await dialog.locator("#opt-numbers").isChecked(), false);
  assert.equal(await dialog.locator("#opt-relink").isChecked(), true);
  await dialog.locator("#opt-apply").click();
  assert.match(await dialog.locator("#opt-summary").innerText(), /навсегда/);
  assert.match(
    await dialog.locator("#opt-confirm").innerText(),
    /удалить 1 ZIP навсегда/,
  );
  await dialog.locator(".opt-removed summary").click();
  assert.ok(
    (await dialog.locator(".opt-removed").innerText()).includes(archive),
  );
  assert.deepEqual(await inventory(), before);
  await dialog.locator("#opt-back").click();
  await dialog.locator("#opt-defaults").click();
  assert.equal(await dialog.locator("#opt-permanent").isChecked(), true);
  await dialog.locator("#opt-budget summary").click();
  await dialog.locator("#opt-limit").fill("0");
  assert.ok(await dialog.locator("#opt-apply").isDisabled());
  await dialog.locator("#opt-limit").fill("1");
  await dialog.locator("#opt-fit").click();
  assert.ok(await dialog.locator("#opt-apply").isEnabled());
  assert.equal(await plans.count(), 2);
  await close();
  await second.locator(".local-book-select").check();
  await first.locator(".local-book-optimize").click();
  await plans.filter({ hasText: story }).waitFor();
  assert.equal(await plans.count(), 1);
  await close();
  await second.locator(".local-book-select").uncheck();
  await first.locator(".local-book-select").check();
  await optimize.click();
  await plans.filter({ hasText: story }).waitFor();
  assert.equal(await plans.count(), 1);
  assert.ok(await plans.locator('input[type="checkbox"]').first().isChecked());
  for (const id of [
    "names",
    "numbers",
    "zip",
    "folders",
    "permanent",
    "compact",
    "relink",
  ])
    assert.equal(
      await dialog.locator("#opt-" + id).isChecked(),
      id !== "folders",
      id,
    );
  await dialog.locator("#opt-rules summary").click();
  await dialog.locator("#opt-permanent").uncheck();
  assert.equal(await dialog.locator("#opt-size").innerText(), "0 Б");
  await dialog.locator("#opt-apply").click();
  await dialog.locator("#opt-confirm").waitFor();
  assert.doesNotMatch(
    await dialog.locator("#opt-confirm").innerText(),
    /удалить/,
  );
  assert.deepEqual(await inventory(), before);
  await screenshot("optimizer-confirm");
  await confirm();
  await screenshot("optimizer-applied");
  await close();
  const after = await inventory();
  const restoredZip = Object.keys(after.backups).find((p) =>
    p.endsWith("/originals/" + archive),
  );
  assert.ok(restoredZip, "ZIP must be in backup");
  assert.deepEqual(after.backups[restoredZip], before.files[archive]);
  assert.equal(after.files[archive], undefined);
  assert.equal(Object.keys(after.files).length, 6);
  for (const [path, digest] of Object.entries(before.files)) {
    if (path.startsWith(other + "/"))
      assert.deepEqual(after.files[path], digest, path);
    if (path.startsWith(story + "/mp3-128/"))
      assert.equal(after.files[path], undefined, path);
  }
  const targets = chapters.map(
    (chapter, i) => story + "/mp3-128/00" + (i + 1) + " — " + chapter + ".mp3",
  );
  for (const path of targets) assert.ok(after.files[path], path);
  const details = await page.evaluate(
    async ({ library, story, targets }) => {
      const { readMetadata } = await import("./metadata.js");
      const { resolveFile } = await import("./local-files.js");
      const root = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle(library);
      const read = async (path) => (await resolveFile(root, path)).getFile();
      const json = JSON.parse(await (await read(story + "/book.json")).text());
      const fields = [];
      for (const path of targets)
        fields.push((await readMetadata(await read(path))).fields);
      return {
        paths: json.files
          .filter((f) => f.format === "mp3-128")
          .map((f) => f.path),
        fields,
      };
    },
    { library, story, targets },
  );
  assert.deepEqual(details.paths, targets);
  for (const [i, fields] of details.fields.entries()) {
    assert.equal(fields.title, chapters[i]);
    assert.equal(fields.track, "00" + (i + 1) + "/2");
    assert.equal(fields.album, story);
    assert.equal(fields.artist, "Анна Лесная");
    assert.equal(fields.narrator, "Игорь Ветров");
  }
  assert.deepEqual(await progress(), originalState);
  await optimize.click();
  await dialog.locator("#opt-undo").click();
  assert.ok((await dialog.locator("#opt-summary").innerText()).includes(story));
  await confirm();
  await close();
  assert.deepEqual((await inventory()).files, before.files);
  assert.deepEqual(await progress(), originalState);
  // Simulate reopening with an approved but unstarted checkpoint. Even when
  // opened from another book, resume needs its own explicit confirmation.
  const checkpoint = () =>
    page.evaluate(
      async ({ library, story }) => {
        const { beginBatch } = await import("./optimizer-resume.js");
        const { pendingOptimization } = await import("./optimizer-write.js");
        const { scanDirectory } = await import("./local-files.js");
        const { defaults, actionsFor, groupLibrary, reviewBook, openGroup } =
          await import("./optimizer.js");
        const rootId = document
          .querySelector("#files")
          .contentWindow.dowlitFiles.root();
        const root = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle(library);
        const group = groupLibrary(await scanDirectory(root)).find(
          (g) => g.base === story,
        );
        const report = await reviewBook(group, await openGroup(root, group));
        await beginBatch(
          rootId,
          [report],
          [actionsFor(report, defaults)],
          defaults,
        );
        return pendingOptimization(rootId);
      },
      { library, story },
    );
  const pending = await checkpoint();
  assert.equal(pending?.title, story);
  assert.equal(pending.permanent, 1);
  const beforePending = await inventory();
  await second.locator(".local-book-optimize").click();
  await dialog.locator("#opt-resume").waitFor();
  assert.ok(await dialog.locator("#opt-apply").isHidden());
  await dialog.locator("#opt-resume").click();
  assert.match(
    await dialog.locator("#opt-confirm").innerText(),
    /удалить 1 ZIP навсегда/,
  );
  await dialog.locator("#opt-back").click();
  await dialog.locator("#opt-forget").click();
  await plans.filter({ hasText: other }).waitFor();
  assert.equal(await plans.count(), 1);
  await close();
  assert.deepEqual(await inventory(), beforePending);
  // Only this test profile owns these OPFS files. Complete a fresh checkpoint
  // and verify the destructive branch without writing a second archive.
  await checkpoint();
  await optimize.click();
  await dialog.locator("#opt-resume").click();
  await confirm();
  await close();
  const permanent = await inventory();
  assert.equal(permanent.files[archive], undefined);
  for (const target of targets) assert.ok(permanent.files[target]);
  for (const [name, data] of Object.entries(permanent.backups)) {
    if (name.endsWith(".zip"))
      assert.deepEqual(beforePending.backups[name], data);
  }
  assert.deepEqual(await storyFolders(), ["mp3-128"]);

  // Recreate a leftover from an older version. The whole-library preview
  // must show the journaled path even with a different book selected.
  const leftovers = await storyFolders(true);
  assert.deepEqual(leftovers, ["mp3-128", "mp3-zip", "Мои заметки"]);
  await second.locator(".local-book-select").check();
  const cleanup = frame.locator("#cleanup-library");
  const review = frame.locator("#cleanup-dialog[open]");
  const remove = review.locator("#cleanup-confirm");
  await cleanup.click();
  await remove.waitFor();
  assert.match(
    await review.locator("#cleanup-scope").innerText(),
    /Вся библиотека/,
  );
  assert.equal(await review.locator("#cleanup-folders").innerText(), "1");
  assert.equal(await review.locator("#cleanup-receipts").innerText(), "0");
  await review.locator("#cleanup-details summary").click();
  await review.locator("#cleanup-list li").waitFor();
  assert.deepEqual(await review.locator("#cleanup-list li").allTextContents(), [
    story + "/mp3-zip",
  ]);
  await screenshot("cleanup");
  await review.locator("#cleanup-cancel").click();
  await idle();
  assert.deepEqual(await storyFolders(), leftovers);
  assert.deepEqual(await inventory(), permanent);

  await cleanup.click();
  await remove.click();
  await review.locator("#cleanup-result").waitFor();
  assert.match(
    await review.locator("#cleanup-result").innerText(),
    /Удалено папок · 1/,
  );
  await review.locator("#cleanup-done").click();
  await idle();
  assert.deepEqual(await storyFolders(), ["mp3-128", "Мои заметки"]);
  assert.deepEqual(await inventory(), permanent);
  await cleanup.click();
  await review.locator("#cleanup-done").waitFor();
  assert.equal(
    await review.locator("#cleanup-status").innerText(),
    "Нечего удалять",
  );
  assert.ok(await remove.isHidden());
  await page.keyboard.press("Escape");
  await idle();
  await second.locator(".local-book-select").uncheck();
  console.log(
    "Cleanup: automatic removal, preview, cancel, apply and empty repeat OK",
  );
  assert.deepEqual(await progress(), originalState);
  await optimize.click();
  await dialog.locator("#opt-undo").click();
  await confirm();
  await close();
  const remaining = { ...before.files };
  delete remaining[archive];
  assert.deepEqual((await inventory()).files, remaining);
  assert.deepEqual(await progress(), originalState);
  // A file changed between the library scan and the review. An error on
  // this edition must not suppress the plans for all the other books.
  await page.evaluate(
    async ({ library, story }) => {
      const root = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle(library);
      const file = await (
        await (
          await root.getDirectoryHandle(story)
        ).getDirectoryHandle("mp3-128")
      ).getFileHandle("00.mp3");
      const stream = await file.createWritable();
      await stream.write("changed");
      await stream.close();
    },
    { library, story },
  );
  await optimize.click();
  await plans.nth(1).waitFor();
  assert.equal(
    await plans.filter({ hasText: story }).locator("input").isDisabled(),
    true,
  );
  assert.equal(
    await plans.filter({ hasText: other }).locator("input").isChecked(),
    true,
  );
  await close();
  // Exercise a real OPFS receipt, catalog refresh, IndexedDB records, and
  // both Web Locks in the packaged extension. No network or user profile.
  const receipt = await page.evaluate(async (other) => {
    const { db } = await import("./db.js");
    const { startFolderDownload } = await import("./folder-downloads.js");
    const { getLibraryDirectoryById, scanDirectory } =
      await import("./local-files.js");
    const rootId = document
      .querySelector("#files")
      .contentWindow.dowlitFiles.root();
    const root = await getLibraryDirectoryById(rootId);
    const path = other + "/example.txt";
    const id = "test-receipt",
      downloadId = "folder:example";
    const job = {
      id,
      folderRootId: rootId,
      accountId: "demo",
      bookId: "502",
      fileKey: "test",
      format: "txt",
      path,
      size: 10,
      url: "https://www.litres.ru/download_book/502/456/example.txt",
    };
    const transfer = await startFolderDownload(job, root, {
      fetchImpl: async () =>
        new Response("0123456789", {
          headers: {
            "content-type": "application/octet-stream",
            "content-length": "10",
          },
        }),
    });
    const details = { bytesReceived: transfer.size, totalBytes: transfer.size };
    await db.put("jobs", {
      ...job,
      ...details,
      downloadId,
      status: "completed",
    });
    await db.put("meta", {
      key: "transfer:" + downloadId,
      id: downloadId,
      ...details,
      path: transfer.path,
      job,
      state: "complete",
    });
    await db.put("files", {
      ...job,
      key: id,
      downloadId,
      state: "completed",
      localRootId: rootId,
      presence: "present",
      presenceSource: "filesystem",
      localPath: transfer.path,
    });
    const files = (await scanDirectory(root)).map(({ handle, ...row }) => row);
    const updated = await chrome.runtime.sendMessage({
      action: "recordLocalScan",
      rootId,
      files,
    });
    if (!updated?.ok) throw Error(updated?.error || "Missing index");
    return { rootId, key: transfer.receiptKey, id, path };
  }, other);
  const afterWrite = await inventory();
  await cleanup.click();
  await review.locator("#cleanup-progress").waitFor({ state: "hidden" });
  assert.equal(await review.locator("#cleanup-receipts").innerText(), "1");
  const viewport = page.viewportSize();
  for (const width of [760, 950, 1050, 1250]) {
    await page.setViewportSize({ width, height: 560 });
    assert.ok(await remove.isVisible());
    const bounds = await remove.boundingBox();
    assert.ok(
      bounds &&
        bounds.y + bounds.height <= 560 &&
        bounds.x + bounds.width <= width,
    );
    assert.ok(await review.evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
  }
  await page.setViewportSize(viewport);
  await screenshot("cleanup-receipt");
  await remove.click();
  await review.locator("#cleanup-result").waitFor();
  assert.match(
    await review.locator("#cleanup-result").innerText(),
    /Квитанций · 1/,
  );
  await review.locator("#cleanup-done").click();
  await idle();
  assert.deepEqual(await inventory(), afterWrite);
  assert.ok(
    await page.evaluate(async ({ id, rootId, key }) => {
      const { db } = await import("./db.js");
      const { getLibraryDirectoryById } = await import("./local-files.js");
      const root = await getLibraryDirectoryById(rootId);
      const downloads = await (
        await root.getDirectoryHandle(".dowlit-temp")
      ).getDirectoryHandle("downloads");
      for await (const name of downloads.keys()) if (name === key) return false;
      return (
        (await db.get("jobs", id))?.status === "completed" &&
        (await db.get("files", id))?.presence === "present"
      );
    }, receipt),
  );
  console.log(
    "Cleanup: OPFS receipt, IndexedDB, queue, saved files and compact layouts OK",
  );
  // A separate, synthetic OPFS library exercises the standalone ZIP plan,
  // the local-only status and a single repair in a book with two problems.
  await page.goto(
    "chrome-extension://" + new URL(worker.url()).host + "/src/local.html",
  );
  await page.evaluate(async () => {
    const { zipSync } = await import("./vendor/fflate.js");
    const { scanDirectory } = await import("./local-files.js");
    const { openOptimizer } = await import("./optimizer-ui.js");
    const root = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle("Опыт", { create: true });
    const put = async (path, body) => {
      let dir = root;
      const parts = path.split("/"),
        name = parts.pop();
      for (const d of parts)
        dir = await dir.getDirectoryHandle(d, { create: true });
      const writer = await (
        await dir.getFileHandle(name, { create: true })
      ).createWritable();
      await writer.write(body);
      await writer.close();
    };
    const bytes = new Uint8Array(40 * 384).fill(9);
    for (let i = 0; i < bytes.length; i += 384)
      bytes.set([255, 251, 148, 0], i);
    const view = new DataView(bytes.buffer);
    view.setUint32(36, 0x496e666f);
    view.setUint32(40, 3);
    view.setUint32(44, 39);
    view.setUint32(48, bytes.length);
    const damaged = bytes.slice();
    damaged.fill(0, 15 * 384);
    const header = new Uint8Array(bytes.length + 64);
    header.set(bytes, 64);
    const archive = zipSync({ "001.mp3": bytes });
    for (const [title, id, format, sources] of [
      ["Архив", "812", "mp3-zip", [["Тест.mp3.zip", archive]]],
      [
        "Ремонт",
        "813",
        "mp3-128",
        [
          ["001.mp3", header],
          ["002.mp3", damaged],
        ],
      ],
      ["Издание", "814", "pdf", [["Текст.pdf", null]]],
    ]) {
      const files = [];
      for (const [filename, data] of sources) {
        const path = [title, format, filename].join("/");
        files.push({
          key: filename,
          filename,
          path,
          format,
          kind: format === "pdf" ? "text" : "audio",
          size: data?.length || 0,
        });
        if (data) await put(path, data);
      }
      if (id === "813") {
        const filename = "Книга.mp3.zip";
        const path = title + "/mp3-zip/" + filename;
        const data = zipSync(Object.fromEntries(sources));
        files.push({
          key: "zip",
          filename,
          path,
          format: "mp3-zip",
          kind: "audio",
          size: data.length,
        });
        await put(path, data);
      }
      if (!sources[0][1])
        await put(
          title + "/cover.jpg",
          new Uint8Array([255, 216, 255, 224, 0, 0, 255, 217]),
        );
      await put(
        title + "/book.json",
        JSON.stringify({
          title,
          id,
          authors: ["Анна"],
          schemaVersion: 1,
          files,
        }),
      );
    }
    window.checkHealth = async () =>
      openOptimizer({
        root,
        rootId: "synthetic",
        rows: await scanDirectory(root),
        books: [],
        writableRoot: async () => root,
        after: async () => {},
      });
    await window.checkHealth();
  });
  const health = page.locator("#optimizer-dialog");
  await health.locator("#opt-filter").selectOption("damaged");
  const broken = health.locator(".opt-book");
  assert.equal(await broken.count(), 1);
  assert.equal(
    await broken.locator('input[type="checkbox"]').isChecked(),
    true,
  );
  await health.locator("#opt-apply").click();
  const summary = await health.locator("#opt-summary").innerText();
  assert.match(summary, /Теги · 2/);
  assert.match(summary, /Восстановить ID3 · 1/);
  assert.match(
    await health.locator(".opt-removed").textContent(),
    /Те же дефекты в обеих копиях/,
  );
  assert.match(
    await health.locator("#opt-confirm").innerText(),
    /удалить 1 ZIP навсегда/,
  );
  await health.locator("#opt-back").click();
  await broken.locator("summary").click();
  await broken.getByText("Восстановить заголовок ID3").click();
  assert.match(await health.locator("#opt-summary").innerText(), /001.mp3/);
  assert.doesNotMatch(
    await health.locator("#opt-summary").innerText(),
    /002.mp3/,
  );
  await health.locator("#opt-back").click();
  await health.locator("#opt-filter").selectOption("missing");
  await health.locator(".opt-book summary").click();
  await health.getByText("Добавить свою копию").waitFor();
  await health.locator("#opt-filter").selectOption("optimize");
  assert.ok(await health.locator("#opt-extract").isChecked());
  await health.locator("#opt-apply").click();
  assert.match(
    await health.locator("#opt-summary").innerText(),
    /MP3 из ZIP · 1/,
  );
  await health.locator("#opt-close").click();
  assert.deepEqual(errors, []);
  console.log(
    "Optimizer: all, row and selection, ZIP backup, names, tags, player progress and byte-for-byte undo OK",
  );
} catch (error) {
  if (page && !page.isClosed())
    await screenshot("optimizer-error").catch(() => {});
  if (errors.length) console.error(errors);
  throw error;
} finally {
  await context?.close();
  rmSync(profile, { recursive: true, force: true });
}
