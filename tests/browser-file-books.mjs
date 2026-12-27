// Test the packaged Files page inside the cabinet. The source library and
// connected "device" are siblings in a disposable profile's private storage.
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
const profile = mkdtempSync(join(tmpdir(), "dowlit-file-books-"));
const library = "Домашняя библиотека",
  device = "Ридер";
const story = "За перевалом",
  other = "Дальние берега";
const chapters = ["Отъезд", "Ночной привал", "Рассвет"];
// File names deliberately disagree with playback order in the track tags.
const names = chapters.map((title, i) => [3, 1, 2][i] + " " + title + ".mp3");
const paths = names.map((name) => story + "/" + name);
const errors = [];
let ctx, page;

async function seed() {
  await page.evaluate(
    async ({ library, device, story, other, chapters, names }) => {
      const { writeMetadata } = await import("./metadata.js");
      const fs = await navigator.storage.getDirectory();
      const root = await fs.getDirectoryHandle(library, { create: true });
      await fs.getDirectoryHandle(device, { create: true });
      const put = async (dir, name, data) => {
        const out = await (
          await dir.getFileHandle(name, { create: true })
        ).createWritable();
        await out.write(data);
        await out.close();
      };
      for (const [album, trackTitles] of [
        [story, chapters],
        [other, ["Пристань", "Морской путь"]],
      ]) {
        const folder = await root.getDirectoryHandle(album, { create: true });
        for (const [i, title] of trackTitles.entries()) {
          const filename =
            album === story ? names[i] : i + 1 + " " + title + ".mp3";
          const frame = new Uint8Array(417);
          frame.set([255, 251, 144, 68]);
          const track = await writeMetadata(
            new Blob(Array(10 + i).fill(frame)),
            {
              title,
              album,
              artist: "Анна Туманова",
              narrator: album === story ? "Пётр Снегирёв" : "Ирина Ветрова",
              track: i + 1 + "/" + trackTitles.length,
            },
            { filename },
          );
          await put(folder, filename, track);
        }
      }
      await put(root, "Письма.pdf", "Второй формат книги");
      await put(root, "Письма.txt", "Книга в другом формате");
      window.showDirectoryPicker = async () => root;
    },
    { library, device, story, other, chapters, names },
  );
}

async function inventory(name) {
  const inventory = await page.evaluate(async (name) => {
    const root = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle(name);
    const files = {};
    async function visit(dir, prefix) {
      for await (const [n, entry] of dir.entries()) {
        if (entry.kind === "directory") await visit(entry, prefix + n + "/");
        else {
          const data = await (await entry.getFile()).arrayBuffer();
          files[prefix + n] = Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
          );
        }
      }
    }
    await visit(root, "");
    return files;
  }, name);
  // The source library now maintains its own catalog. Keep comparing every
  // user file and the complete destination, including any accidental exports.
  if (name === library) {
    for (const file of [
      "catalog.json",
      "interface.json",
      "profile.json",
      "library.sqlite",
    ]) {
      delete inventory[".dowlit/" + file];
    }
  }
  return inventory;
}

async function screenshot(name) {
  if (process.env.DOWLIT_QA)
    await page.screenshot({ path: join(process.env.DOWLIT_QA, name + ".png") });
}

async function usable(control) {
  await control.scrollIntoViewIfNeeded();
  assert.ok(
    await control.evaluate((button) => {
      const doc = button.ownerDocument;
      const rect = button.getBoundingClientRect();
      const hit = doc.elementFromPoint(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
      );
      return (
        !button.disabled &&
        rect.left >= 0 &&
        rect.right <= doc.documentElement.clientWidth + 1 &&
        rect.top >= 0 &&
        rect.bottom <= doc.documentElement.clientHeight + 1 &&
        button.contains(hit)
      );
    }),
    "Clipped, disabled or obscured control: " + control,
  );
}

try {
  ctx = await chromium.launchPersistentContext(profile, {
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
  ctx.setDefaultTimeout(12000);
  await ctx.route(/^https?:/, (route) => route.abort());
  const worker =
    ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  page = await ctx.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(
    "chrome-extension://" + new URL(worker.url()).host + "/src/cabinet.html#cabinet",
  );
  await seed();
  const before = await inventory(library);
  assert.equal(Object.keys(before).length, 7);
  assert.deepEqual(await inventory(device), {});
  await page.locator(".welcome [data-do=pick]").click();
  await page.locator(".audio .case").nth(1).waitFor();
  await page.locator(".top [data-do=files]").click();
  const files = page.frameLocator("#files");
  const groups = files.locator("#local-files .local-book");
  const book = groups.filter({ hasText: story });
  const neighbor = groups.filter({ hasText: other });
  const toggle = book.locator("button.local-book-toggle");
  const group = book.locator("input.local-book-select");
  const adjacent = neighbor.locator("input.local-book-select");
  const edit = book.locator("button.local-book-edit");
  const send = book.locator("button.local-book-send");
  const picks = book.locator(".local-file-row [data-select-id]");
  const picked = book.locator(".local-file-row [data-select-id]:checked");
  const books = files.locator('[data-view="books"]');
  await toggle.waitFor();
  await page.waitForFunction(
    () => !document.querySelector("#files").contentWindow.dowlitFiles.busy(),
  );
  assert.equal(await books.getAttribute("aria-pressed"), "true");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await adjacent.waitFor();
  await screenshot("files-books");

  await group.check();
  assert.equal(await adjacent.isChecked(), false);
  await toggle.click();
  await picks.nth(2).waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.equal(await picked.count(), 3);
  await picks.nth(1).uncheck();
  assert.ok(await group.evaluate((node) => node.indeterminate));
  assert.equal(await picked.count(), 2);
  await screenshot("files-books-open");
  const dialog = files.locator("#audio-batch-dialog[open]");
  const batchRows = dialog.locator(".ab-row");
  const editorPaths = () =>
    batchRows.evaluateAll((rows) => rows.map((row) => row.dataset.from));
  await files.locator("#audio-batch").click();
  await batchRows.nth(1).waitFor();
  assert.deepEqual(await editorPaths(), [paths[0], paths[2]]);
  await dialog.locator("#ab-close").click();
  await dialog.waitFor({ state: "hidden" });

  // The old flat file view must remain usable with current partial choices.
  await files.locator('[data-view="list"]').click();
  const flat = files.locator("#local-files .local-file-row");
  await flat.nth(6).waitFor();
  assert.equal(await flat.count(), 7);
  assert.equal(await flat.locator("[data-select-id]:checked").count(), 2);
  await books.click();
  await toggle.waitFor();
  assert.ok(await group.evaluate((node) => node.indeterminate));
  await group.check();
  await group.uncheck();

  const search = files.locator("#local-search");
  await search.fill("туманова снегирев");
  await toggle.waitFor();
  assert.equal(await neighbor.count(), 0);
  await search.fill("Ночной привал");
  await group.check();
  assert.equal(await picked.count(), 1);
  assert.equal(await picks.count(), 1);
  assert.equal(
    await book.locator(".local-book-scope").innerText(),
    "Вся книга",
  );
  await search.clear();
  await adjacent.waitFor();
  assert.ok(await group.evaluate((node) => node.indeterminate));
  await group.check();
  await group.uncheck();
  await adjacent.check();
  assert.equal(await group.isChecked(), false);
  // A direct book action must ignore global selections and use the player's
  // order, including when the clicked book is collapsed.
  if ((await toggle.getAttribute("aria-expanded")) === "true")
    await toggle.click();
  await edit.click();
  await batchRows.nth(2).waitFor();
  assert.deepEqual(await editorPaths(), paths);
  await dialog.locator("#ab-close").click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(await inventory(library), before);

  await page.setViewportSize({ width: 1024, height: 600 });
  await usable(edit);
  await usable(send);
  const selectTarget = (target) =>
    send.evaluate((button, device) => {
      const win = button.ownerDocument.defaultView;
      win.showDirectoryPicker = async ({ id, mode }) => {
        if (id !== "dowlit-device" || mode !== "readwrite")
          throw new Error("Unexpected directory request");
        return (await win.navigator.storage.getDirectory()).getDirectoryHandle(
          device,
        );
      };
    }, target);
  await selectTarget(library);
  await send.click();
  const transfer = files.locator("#device-dialog[open]");
  await transfer.waitFor();
  assert.match(await transfer.innerText(), new RegExp(story));
  assert.doesNotMatch(await transfer.innerText(), new RegExp(other));
  const choose = transfer.locator("#device-pick");
  await usable(transfer.locator("#device-close"));
  await usable(choose);
  await screenshot("files-device");
  await choose.click();
  await transfer
    .locator("#device-status")
    .filter({ hasText: "Выберите другую папку" })
    .waitFor();
  assert.deepEqual(await inventory(library), before);
  await selectTarget(device);
  await choose.click();
  await transfer
    .locator("#device-status")
    .filter({ hasText: /Скопировано\D*3\D+3/iu })
    .waitFor();
  await transfer.locator("#device-close").click();
  await transfer.waitFor({ state: "hidden" });

  const after = await inventory(device);
  const copied = Object.keys(after).sort();
  assert.equal(copied.length, 3);
  const folders = new Set(
    copied.map((path) => path.split("/").slice(0, -1).join("/")),
  );
  assert.equal(folders.size, 1);
  assert.match([...folders][0], new RegExp(story));
  for (const [index, path] of copied.entries()) {
    assert.equal(
      path.split("/").at(-1),
      "00" + (index + 1) + " — " + chapters[index] + ".mp3",
    );
    assert.deepEqual(after[path], before[paths[index]]);
  }
  assert.deepEqual(await inventory(library), before);
  // Choose just one text format. Repeated transfers keep the first copy.
  const text = groups.filter({ hasText: "Письма" });
  assert.equal(await text.count(), 1);
  await page.setViewportSize({ width: 790, height: 560 });
  const sendText = text.locator(".local-book-send");
  await usable(sendText);
  for (let i = 0; i < 2; i++) {
    await sendText.click();
    await transfer.waitFor();
    const formats = transfer.locator("#device-format");
    assert.equal(await formats.locator("option").count(), 2);
    await formats.selectOption("Письма.txt");
    await usable(choose);
    await choose.click();
    await transfer
      .locator("#device-status")
      .filter({ hasText: /Скопировано\D*1\D+1/iu })
      .waitFor();
    await transfer.locator("#device-close").click();
    await transfer.waitFor({ state: "hidden" });
  }
  assert.deepEqual(await inventory(device), {
    ...after,
    "Письма.txt": before["Письма.txt"],
    "Письма (2).txt": before["Письма.txt"],
  });
  assert.deepEqual(await inventory(library), before);
  // A custom player order must refresh in the existing Files view, even
  // though no on-disk file timestamp has changed.
  await page.setViewportSize({ width: 1366, height: 840 });
  await page.evaluate(async (story) => {
    const { listEditions, saveProgress } = await import("./audio-catalog.js");
    const { normalizeProgress } = await import("./player-state.js");
    const api = document.querySelector("#files").contentWindow.dowlitFiles;
    const editions = await listEditions({ rootId: api.root() });
    const edition = editions.find((item) => item.title === story);
    const order = edition.tracks.map((t) => t.id).reverse();
    await saveProgress(edition, normalizeProgress(edition, { order }));
    await api.resume();
  }, story);
  await edit.click();
  await batchRows.nth(2).waitFor();
  assert.deepEqual(await editorPaths(), [...paths].reverse());
  await dialog.locator("#ab-close").click();
  await dialog.waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
  console.log(
    "Files: book and per-track selection, flat view, narrator search, editor scope and ordered device copy OK",
  );
} catch (error) {
  if (page && !page.isClosed())
    await screenshot("files-books-error").catch(() => {});
  throw error;
} finally {
  await ctx?.close();
  rmSync(profile, { recursive: true, force: true });
}
