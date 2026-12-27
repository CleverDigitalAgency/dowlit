// Exercise the packaged app offline. Only the native picker UI is replaced:
// these are real DirectoryHandles in an isolated, disposable Chrome profile.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const extension = fileURLToPath(
  new URL("../dist/dowlit-extension/", import.meta.url),
);
const profile = mkdtempSync(join(tmpdir(), "dowlit-room-"));
let ctx, p;
const errors = [];
async function start() {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROME_BINARY || chromium.executablePath(),
    headless: true,
    viewport: { width: 1440, height: 850 },
    args: [
      "--load-extension=" + extension,
      "--disable-extensions-except=" + extension,
      "--disable-background-networking",
      "--no-first-run",
    ],
  });
  ctx.setDefaultTimeout(15000);
  await ctx.route(/^https?:/, (r) => r.abort());
  const sw =
    ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  p = await ctx.newPage();
  p.on("pageerror", (e) => {
    console.error(e.stack);
    errors.push(e.message);
  });
  p.on("console", (m) => {
    if (m.type() === "error") console.error(m.text().slice(0, 200));
  });
  await p.goto(
    "chrome-extension://" + new URL(sw.url()).host + "/src/cabinet.html#cabinet",
  );
}
async function screenshot(name) {
  if (!process.env.DOWLIT_QA) return;
  await p.waitForTimeout(430);
  await p.screenshot({ path: join(process.env.DOWLIT_QA, name + ".png") });
}
const click = (s) => p.locator(s).first().click();
const top = (s) => click('.top [data-do="' + s + '"]');
const sheet = (s) => click('dialog [data-do="' + s + '"]');
const hasBooks = async () => {
  await p.waitForSelector(".audio .case");
  await p.waitForSelector(".texts .volume");
};
const root = "Чистая папка";
const saveFiles = async (files) =>
  p.evaluate(
    async ({ root, files }) => {
      const main = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle(root, { create: true });
      window.showDirectoryPicker = async () => main;
      for (const [name, value] of Object.entries(files)) {
        let dir = main;
        const parts = name.split("/"),
          last = parts.pop();
        for (const sub of parts)
          dir = await dir.getDirectoryHandle(sub, { create: true });
        const w = await (
          await dir.getFileHandle(last, { create: true })
        ).createWritable();
        if (value === "mp3") {
          const m = new Uint8Array(1200 * 417);
          for (let i = 0; i < 1200; i++) m.set([255, 251, 144, 0], i * 417);
          await w.write(m);
        } else await w.write(value);
        await w.close();
      }
    },
    { root, files },
  );
const positions = () =>
  p.evaluate(async () => {
    const { db } = await import("./db.js");
    const id = localStorage.getItem("cabinet-root");
    return (await db.prefix("meta", "reading:" + id + ":")).map((x) => [
      x.key.split(":").slice(-1)[0],
      x.bookmarks?.length,
      x.progress,
    ]);
  });
try {
  await start();
  const text =
    "Проверка ручного добавления. Книги хранятся в локальной папке.\n\n".repeat(
      220,
    );
  await saveFiles({
    "Проза/Старый маяк.txt": "Пролог\n" + text,
    "Аудио/Северный ветер/01 Начало.mp3": "mp3",
    "Аудио/Северный ветер/02 Финал.mp3": "mp3",
  });
  await click(".welcome [data-do=pick]");
  await hasBooks();
  await p.waitForSelector("[data-do=refresh]:enabled");
  await p.keyboard.press("Escape");
  await saveFiles({
    "Проза/Добавлена вручную.txt": text,
    "Другая/Ледяной остров.fb2":
      '<?xml version="1.0" encoding="UTF-8"?><FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"><description><title-info><author><first-name>Елена</first-name><last-name>Озёрная</last-name></author><book-title>Синий берег</book-title><lang>ru</lang></title-info></description><body><section><p>Жила на острове маленькая птица.</p></section></body></FictionBook>',
  });

  await p.locator(".texts .volume").nth(2).waitFor();
  const find = async (query) => {
    await p.waitForSelector("[data-do=refresh]:enabled");
    await top("search");
    await p.fill(".q input", query);
    await click(".hits .option");
  };
  await top("search");
  await sheet("collection:recent");
  assert.ok(
    (await p.locator(".hits .option").first().innerText()).includes(
      "Добавлена",
    ) ||
      (await p.locator(".hits .option").first().innerText()).includes(
        "Синий берег",
      ),
  );
  await p.keyboard.press("Escape");
  await find("Добавлена вручную");
  await sheet("info");
  await p.fill("#book-info [name=title]", "Тихий город");
  await p.fill("#book-info [name=author]", "Мария Лесная");
  await p.fill("#book-info [name=genre]", "Фантастика");
  await p.fill("#book-info [name=series]", "Север");
  await p.fill("#book-info [name=seriesIndex]", "7");
  await p.setInputFiles("#info-picture", {
    name: "cover.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  await p.locator(".info-photo img").waitFor();
  for (const [width, height] of [
    [320, 420],
    [400, 690],
    [1280, 720],
  ]) {
    await p.setViewportSize({ width, height });
    await screenshot("info-" + width);
    assert.ok(
      await p
        .locator("dialog .content")
        .evaluate((n) => n.scrollWidth <= n.clientWidth + 1),
    );
  }
  await click("#book-info [type=submit]");
  await p.locator(".pair h3").filter({ hasText: "Тихий город" }).waitFor();
  await screenshot("card-text");
  await sheet("read");
  const reader = p.frameLocator("#reader");
  await reader.locator("#pages").waitFor();
  assert.equal(await reader.locator("#title").innerText(), "Тихий город");
  await reader.locator("#viewport").evaluate((n) => (n.scrollTop = 1250));
  await reader.locator("#bookmark").click();
  await reader.locator("#back").click();
  await hasBooks();
  await find("Лесная Фантастика");
  const before = await positions();
  assert.ok(
    before.some(
      ([path, count, progress]) =>
        path.endsWith("Добавлена вручную.txt") && count === 1 && progress > 0,
    ),
  );
  await sheet("rename");
  const files = p.frameLocator("#files");
  await files
    .locator("#rename-summary")
    .filter({ hasText: "Изменений" })
    .waitFor();
  const preview = async (mask) => {
    await files.locator("#rename-template").fill(mask);
    await files.locator("[data-action=preview-renames]").click();
  };
  await preview("Старый маяк");
  assert.ok(await files.locator("#apply-renames").isDisabled());
  await preview("Новый рассказ");
  await files.locator("#apply-renames").click();
  await files.locator("#result-dialog .button-primary").click();
  const withMark = (items, name) =>
    items.some(
      ([path, n, value]) => path.endsWith(name) && n === 1 && value > 0,
    );
  assert.ok(withMark(await positions(), "Новый рассказ.txt"));
  console.log(
    "Automatic scan, local metadata, search, reader and internal rename OK",
  );
  await files.locator('[data-view="list"]').click();
  await saveFiles({ "Пополнение/Ещё одна.txt": "Короткое дополнение" });
  await files
    .getByRole("button", { name: "Переименовать Ещё одна.txt", exact: true })
    .waitFor();
  await top("cabinet");
  await hasBooks();
  await p.waitForSelector("[data-do=refresh]:enabled");
  async function move(from, to) {
    await p.evaluate(
      async ({ root, from, to }) => {
        const main = await (
          await navigator.storage.getDirectory()
        ).getDirectoryHandle(root);
        const dir = await main.getDirectoryHandle("Проза");
        const old = await dir.getFileHandle(from);
        const renamed = await dir.getFileHandle(to, { create: true });
        const out = await renamed.createWritable();
        await out.write(await old.getFile());
        await out.close();
        await dir.removeEntry(from);
      },
      { root, from, to },
    );
  }
  await move("Новый рассказ.txt", "Через Finder.txt");
  // Keep search open during discovery. The user shouldn't have to close and
  // reopen it or press the reload button to see an updated match.
  await find("Через Finder");
  assert.ok(withMark(await positions(), "Через Finder.txt"));
  assert.match(await p.locator(".pair").innerText(), /Тихий город/);
  await sheet("read");
  await reader.locator("#pages").waitFor();
  await reader.locator("#viewport").evaluate(
    (n) =>
      new Promise((resolve, reject) => {
        let attempts = 0;
        const t = setInterval(() => {
          if (n.scrollTop > 100) {
            clearInterval(t);
            resolve();
          } else if (++attempts > 50) {
            clearInterval(t);
            reject(Error("Missing reading position"));
          }
        }, 100);
      }),
  );
  await reader.locator("#back").click();
  await hasBooks();
  await p.waitForSelector("[data-do=refresh]:enabled");
  await p.evaluate(async (root) => {
    const main = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle(root);
    const dir = await main.getDirectoryHandle("Проза");
    await dir.removeEntry("Старый маяк.txt");
  }, root);
  await saveFiles({ "Копия.txt": text });
  await top("search");
  await sheet("collection:issues");
  await p.locator(".missing-path").filter({ hasText: "Старый маяк" }).waitFor();
  const attention = await p.locator(".hits").innerText();
  assert.match(attention, /Старый маяк/);
  assert.match(attention, /Дубликат/);
  await screenshot("issues");
  await p.keyboard.press("Escape");
  await ctx.close();
  await start();
  await hasBooks();
  await find("Лесная Север");
  assert.match(await p.locator(".pair").innerText(), /Фантастика/);
  assert.ok(withMark(await positions(), "Через Finder.txt"));
  await sheet("info");
  await p.locator(".info-photo img").waitFor();
  await click("#reset-info");
  await click("#reset-info");
  await p.locator(".pair h3").filter({ hasText: "Через Finder" }).waitFor();
  assert.ok(withMark(await positions(), "Через Finder.txt"));
  console.log(
    "External rename, bookmarks, duplicates, missing files and metadata after restart OK",
  );
  await sheet("close");
  // A portable LitRes manifest, no account or download queue in this profile.
  const manifest = {
    schemaVersion: 1,
    id: "123",
    title: "Янтарное море",
    authors: ["А. Морева"],
    narrators: ["Е. Ветер"],
    files: [
      {
        key: "a",
        format: "mp3-128",
        filename: "00.mp3",
        chapter: "Парус",
        path: "Море/mp3-128/001.mp3",
      },
      {
        key: "b",
        format: "mp3-128",
        filename: "01.mp3",
        path: "Море/mp3-128/002.mp3",
      },
    ],
  };
  await saveFiles({
    "Море/book.json": JSON.stringify(manifest),
    "Море/mp3-128/001.mp3": "mp3",
    "Море/mp3-128/002.mp3": "mp3",
  });
  await top("files");
  const layout = p.frameLocator("#files");
  await layout.locator("#organize-library:enabled").waitFor();
  await layout.locator("[data-action=scan]").click();
  await layout.locator("#organize-library:enabled").click();
  await layout.locator("#layout-style").selectOption("author-narrator");
  const expected = "А. Морева/Янтарное море/Е. Ветер/mp3-128/001 — Парус.mp3";
  await layout
    .locator("#layout-list")
    .getByText(expected, { exact: false })
    .waitFor();
  await screenshot("library-layout");
  await p.setViewportSize({ width: 390, height: 730 });
  assert.ok(
    await layout
      .locator("#layout-dialog")
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
  );
  await screenshot("library-layout-mobile");
  await p.setViewportSize({ width: 1440, height: 850 });
  await layout.locator("#layout-apply").click();
  await layout.locator("#result-dialog[open]").waitFor();
  assert.equal(
    await layout.locator("#result-title").innerText(),
    "Книги разложены",
  );
  assert.ok(
    (await layout.locator("#result-list").innerText()).includes(expected),
  );
  assert.ok(withMark(await positions(), "Через Finder.txt"));
  console.log(
    "Local layout preview, folders, MP3 chapter naming and backups OK",
  );
  assert.deepEqual(errors, []);
} catch (err) {
  if (p && !p.isClosed()) await screenshot("local-debug");
  throw err;
} finally {
  await ctx?.close();
  rmSync(profile, { recursive: true, force: true });
}
