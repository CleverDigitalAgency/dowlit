// Disposable Chrome profile only. Every book, its source and its neighbours
// live inside OPFS. The real library and real file pickers are never used.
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
const profile = mkdtempSync(join(tmpdir(), "dowlit-originals-"));
const errors = [];
let ctx, page;
const first = "Маяк.txt",
  second = "Лес.txt";
const original = (name) => "Новые/Рассказы/" + name;
const copy = (name) => "Полки/" + original(name);
const initial = {
  "Полки/Первая.txt": "Другая книга на полке",
  "Вне/Сад.txt": "Зелёный сад",
  [original(first)]: "Горел маяк",
  [original(second)]: "Шумел лес",
  "Новые/Рассказы/Заметки.bin": "Соседний файл",
};
const expected = {
  ...initial,
  [copy(first)]: initial[original(first)],
  [copy(second)]: initial[original(second)],
};

async function verifyFiles() {
  const actual = await page.evaluate(async (names) => {
    const fs = await navigator.storage.getDirectory();
    const values = {};
    for (const name of names) {
      const parts = name.split("/"),
        filename = parts.pop();
      let dir = fs;
      try {
        for (const part of parts) dir = await dir.getDirectoryHandle(part);
        const file = await (await dir.getFileHandle(filename)).getFile();
        values[name] = filename.endsWith(".mp3")
          ? Array.from(
              new Uint8Array(
                await crypto.subtle.digest("SHA-256", await file.arrayBuffer()),
              ),
            )
          : await file.text();
      } catch (error) {
        if (error.name !== "NotFoundError") throw error;
        values[name] = null;
      }
    }
    return values;
  }, Object.keys(expected));
  assert.deepEqual(actual, expected);
}

async function screenshot(name) {
  if (!process.env.DOWLIT_QA) return;
  await page.screenshot({ path: join(process.env.DOWLIT_QA, name + ".png") });
}

// Filenames can be hidden inside a collapsed book. Narrow the search to a
// specific track before opening its book rather than relying on shelf order.
async function findLocalFile(files, filename) {
  await files.locator('[data-view="books"][aria-pressed="true"]').waitFor();
  await files.locator("#local-search").fill(filename);
  const toggle = files.locator(
    "#local-files .local-book button.local-book-toggle",
  );
  await toggle.waitFor();
  await page.waitForFunction(
    () => !document.querySelector("#files").contentWindow.dowlitFiles.busy(),
  );
  if ((await toggle.getAttribute("aria-expanded")) === "false")
    await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  const row = files
    .locator("#local-files .local-book .local-file-row")
    .filter({ hasText: filename });
  await row.waitFor();
  return row;
}

async function review(dialog, name) {
  const row = dialog.locator(".original-item").filter({ hasText: name });
  await row.locator('input[type="checkbox"]').check();
  assert.equal(
    await dialog
      .locator('.original-item input[type="checkbox"]:checked')
      .count(),
    1,
  );
  await dialog.locator("#originals-check").click();
  await dialog.locator("#originals-review:enabled").click();
  const accept = dialog.locator("#originals-accept");
  await accept.waitFor();
  assert.equal(await accept.isChecked(), false);
  assert.ok(await dialog.locator("#originals-delete").isDisabled());
  await verifyFiles();
}

async function verifyBookSelection(files, dialog) {
  const album = "За перевалом",
    neighbour = "Дальние берега";
  const tracks = await page.evaluate(
    async ({ album, neighbour }) => {
      const { writeMetadata } = await import("./metadata.js");
      const root = await navigator.storage.getDirectory();
      const source = await root.getDirectoryHandle("Фонотека", {
        create: true,
      });
      const artist = "Анна Туманова";
      const tracks = [];
      // Two books share an author and track numbers. Neither the other book
      // nor the earlier text imports may get selected along with this album.
      for (const [title, chapters] of [
        [album, ["Отъезд", "Ночной привал", "Рассвет"]],
        [neighbour, ["Пристань", "Морской путь"]],
      ]) {
        const folder = await source.getDirectoryHandle(title, { create: true });
        for (const [i, chapter] of chapters.entries()) {
          const n = i + 1;
          const filename = "0" + n + ".mp3";
          const frame = new Uint8Array(417);
          frame.set([255, 251, 144, 68]);
          const audio = await writeMetadata(
            new Blob(Array(n + 5).fill(frame)),
            {
              artist,
              album: title,
              title: chapter,
              track: n + "/" + chapters.length,
            },
            { filename },
          );
          const output = await (
            await folder.getFileHandle(filename, { create: true })
          ).createWritable();
          await output.write(audio);
          await output.close();
          tracks.push({
            title,
            source: `Фонотека/${title}/${filename}`,
            copy: `Полки/${artist}/${title}/mp3-128/00${n} — ${chapter}.mp3`,
            digest: Array.from(
              new Uint8Array(
                await crypto.subtle.digest(
                  "SHA-256",
                  await audio.arrayBuffer(),
                ),
              ),
            ),
          });
        }
      }
      window.showDirectoryPicker = async ({ id }) => {
        if (id !== "dowlit-import") throw new Error("Неожиданный выбор папки");
        return source;
      };
      return tracks;
    },
    { album, neighbour },
  );
  await page.locator(".top [data-do=cabinet]:visible").first().click();
  await page.locator(".top [data-do=import]").click();
  await page.locator("#import-directory").click();
  await page.locator("#import-start:enabled").click();
  await page.waitForSelector("#import-dialog", { state: "detached" });
  for (const track of tracks) {
    expected[track.source] = expected[track.copy] = track.digest;
  }
  await verifyFiles();
  await page.locator(".top [data-do=files]").click();
  await findLocalFile(files, "Рассвет.mp3");
  await files.locator("#local-search").clear();
  await files.locator("#import-originals:enabled").click();
  const books = dialog.locator(".original-book");
  const book = books.filter({ hasText: album });
  const other = books.filter({ hasText: neighbour });
  const toggle = book.locator("button.original-book-toggle");
  const group = book.locator("input.original-book-select");
  const selected = book.locator(".original-item input:checked");
  async function expand() {
    if ((await toggle.getAttribute("aria-expanded")) === "false")
      await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    await book.locator(".original-item").nth(2).waitFor();
  }
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await book.locator(".original-item").count(), 0);
  await screenshot("import-originals-collapsed");
  assert.equal(
    await other.locator("input.original-book-select").isChecked(),
    false,
  );
  await group.check();
  assert.equal(
    await other.locator("input.original-book-select").isChecked(),
    false,
  );
  assert.equal(await dialog.locator("#originals-all").isChecked(), false);
  await expand();
  assert.equal(await selected.count(), 3);
  await book
    .locator(".original-item")
    .filter({ hasText: "Отъезд" })
    .locator("input")
    .uncheck();
  assert.equal(await selected.count(), 2);
  assert.ok(await group.evaluate((node) => node.indeterminate));
  await screenshot("import-originals-books");

  // The filter leaves just the middle track. The global checkbox must not
  // extend its selection to an entire album or any hidden source.
  const search = dialog.locator("#originals-search");
  await search.fill("ночной привал");
  const all = dialog.locator("#originals-all");
  await all.uncheck();
  await group.check();
  assert.equal(await selected.count(), 1);
  await group.uncheck();
  await all.check();
  await search.clear();
  await expand();
  assert.equal(await selected.count(), 1);
  assert.ok(await group.evaluate((node) => node.indeterminate));
  assert.equal(
    await other.locator("input.original-book-select").isChecked(),
    false,
  );
  await group.check();
  assert.equal(await selected.count(), 3);
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await dialog.locator("#originals-check").click();
  await dialog.locator("#originals-review:enabled").click();
  assert.equal(await other.count(), 0);
  assert.ok(await dialog.locator("#originals-delete").isDisabled());
  await expand();
  assert.equal(await dialog.locator(".original-item").count(), 3);
  await screenshot("import-originals-book-confirm");
  const size = page.viewportSize();
  await page.setViewportSize({ width: 960, height: 540 });
  await dialog.evaluate((node) => {
    node.ownerDocument.documentElement.dataset.theme = "dark";
  });
  await screenshot("import-originals-book-dark");
  assert.ok(
    await dialog.evaluate((node) => {
      const { top, bottom } = node.getBoundingClientRect();
      const rect = (selector) =>
        node.querySelector(selector).getBoundingClientRect();
      const body = node.querySelector(".originals-body");
      return (
        rect("#originals-delete").bottom <= bottom &&
        rect("#originals-accept").top >= top &&
        body.clientWidth >= body.scrollWidth &&
        node.clientWidth >= node.scrollWidth &&
        node.clientHeight >= node.scrollHeight
      );
    }),
    "Confirmation and delete controls fit in a short window",
  );
  await page.setViewportSize(size);
  await dialog.locator("#originals-back").click();
  await verifyFiles();
  assert.ok(await group.isChecked());
  if (await dialog.locator("#originals-check").isVisible())
    await dialog.locator("#originals-check").click();
  await dialog.locator("#originals-review:enabled").click();
  await dialog.locator("#originals-accept").check();
  await dialog.locator("#originals-delete:enabled").click();
  await dialog
    .locator("#originals-status")
    .filter({ hasText: /Удалено\D*3(?!\d)/i })
    .waitFor();
  for (const track of tracks) {
    if (track.title === album) expected[track.source] = null;
  }
  await verifyFiles();
  await dialog.locator("#originals-back").click();
  assert.equal(await book.count(), 0);
  assert.equal(
    await other.locator("input.original-book-select").isChecked(),
    false,
  );
  // Opening a single source should not implicitly select the rest of the book.
  await dialog.locator("#originals-close").click();
  const pier = await findLocalFile(files, "Пристань.mp3");
  await pier.locator(".original-link").click();
  assert.equal(await other.locator(".original-item :checked").count(), 1);
  const neighborCheck = other.locator(".original-book-select");
  assert.ok(await neighborCheck.evaluate((node) => node.indeterminate));
  await neighborCheck.check();
  // A changed file blocks the whole selection until explicitly excluded.
  const damaged = tracks.find((t) => t.title === neighbour);
  expected[damaged.source] = await page.evaluate(async (path) => {
    const parts = path.split("/"),
      name = parts.pop();
    let dir = await navigator.storage.getDirectory();
    for (const part of parts) dir = await dir.getDirectoryHandle(part);
    const file = await dir.getFileHandle(name);
    const data = new Uint8Array(await (await file.getFile()).arrayBuffer());
    data[data.length - 1] ^= 1;
    const writable = await file.createWritable();
    await writable.write(data);
    await writable.close();
    return Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
    );
  }, damaged.source);
  await dialog.locator("#originals-check").click();
  await other.locator(".original-item .danger").waitFor();
  assert.ok(await dialog.locator("#originals-review").isHidden());
  await other
    .locator(".original-item")
    .filter({ hasText: "Пристань" })
    .locator("input")
    .uncheck();
  await dialog.locator("#originals-review:enabled").click();
  assert.equal(await dialog.locator(".original-item").count(), 1);
  assert.match(await dialog.innerText(), /Морской путь/);
  assert.doesNotMatch(await dialog.innerText(), /Пристань/);
  await dialog.locator("#originals-back").click();
  await verifyFiles();
  console.log(
    "Whole audiobook, per-track selection, filtered selection and verified multi-file deletion OK",
  );
}

try {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROME_BINARY || chromium.executablePath(),
    headless: true,
    viewport: { width: 1320, height: 820 },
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
  await page.evaluate(async (samples) => {
    const fs = await navigator.storage.getDirectory();
    for (const [name, data] of Object.entries(samples)) {
      const parts = name.split("/"),
        filename = parts.pop();
      let dir = fs;
      for (const part of parts)
        dir = await dir.getDirectoryHandle(part, { create: true });
      const stream = await (
        await dir.getFileHandle(filename, { create: true })
      ).createWritable();
      await stream.write(data);
      await stream.close();
    }
    const source = await fs.getDirectoryHandle("Новые");
    const outside = await fs.getDirectoryHandle("Вне");
    window.showOpenFilePicker = async ({ multiple }) => {
      if (!multiple) throw new Error("Нужен множественный выбор");
      return [await outside.getFileHandle("Сад.txt")];
    };
    const library = await fs.getDirectoryHandle("Полки");
    window.showDirectoryPicker = async ({ id }) =>
      id === "dowlit-import" ? source : library;
  }, initial);
  await page.locator(".welcome [data-do=pick]").click();
  await page.waitForSelector(".texts .volume");
  await page.locator(".top [data-do=import]").click();
  await page.locator("#import-directory").click();
  await page.waitForSelector("#import-start:enabled");
  assert.equal(await page.locator("#import-plan .import-row").count(), 2);
  await page.locator("#import-start").click();
  await page.waitForSelector("#import-dialog", { state: "detached" });
  await verifyFiles();

  await page.locator(".top [data-do=files]").click();
  const files = page.frameLocator("#files");
  await files.locator("#import-originals:enabled").click();
  const dialog = files.locator("#originals-dialog[open]");
  await dialog.waitFor();
  const search = dialog.locator("#originals-search");
  await search.fill("Рассказы");
  await dialog.locator("#originals-all").check();
  assert.equal(await dialog.locator(".original-item :checked").count(), 2);
  await dialog.locator("#originals-check").click();
  await dialog.locator("#originals-review:enabled").click();
  assert.equal(await dialog.locator(".original-item").count(), 2);
  await dialog.locator("#originals-back").click();
  await verifyFiles();
  await search.fill("ЛЕС");
  assert.equal(await dialog.locator(".original-item").count(), 1);
  await search.fill("");
  assert.equal(await dialog.locator(".original-item :checked").count(), 1);
  await dialog.locator(".original-item :checked").uncheck();
  await screenshot("import-originals-list");
  await review(dialog, first);
  await screenshot("import-originals-confirm");
  await dialog.locator("#originals-accept").check();
  await verifyFiles();
  await dialog.locator("#originals-delete:enabled").click();
  await dialog.locator("#originals-delete").waitFor({ state: "hidden" });
  await dialog
    .locator("#originals-status")
    .filter({ hasText: /Удалено\D*1(?!\d)/i })
    .waitFor();
  expected[original(first)] = null;
  await verifyFiles();
  await dialog.locator("#originals-back").click();

  // Change the source *after* the check, keeping exactly the same byte length.
  // Neither its older copy nor any of the other files may be touched.
  await review(dialog, second);
  await dialog.locator("#originals-accept").check();
  const changed = "Шумел сад";
  assert.equal(
    Buffer.byteLength(changed),
    Buffer.byteLength(initial[original(second)]),
  );
  await page.evaluate(
    async ({ name, data }) => {
      const fs = await navigator.storage.getDirectory();
      const source = await fs.getDirectoryHandle("Новые");
      const dir = await source.getDirectoryHandle("Рассказы");
      const out = await (await dir.getFileHandle(name)).createWritable();
      await out.write(data);
      await out.close();
    },
    { name: second, data: changed },
  );
  expected[original(second)] = changed;
  await verifyFiles();
  await dialog.locator("#originals-delete:enabled").click();
  await dialog.locator("#originals-delete").waitFor({ state: "hidden" });
  await dialog
    .locator("#originals-status")
    .filter({ hasText: /Удалено\D*0(?!\d)/i })
    .waitFor();
  assert.match(await dialog.innerText(), /изменил/iu);
  await verifyFiles();
  await dialog.locator("#originals-done").click();
  await page.locator(".top [data-do=cabinet]:visible").first().click();
  await page.locator(".top [data-do=import]").click();
  await page.locator("#import-pick").click();
  await page.locator("#import-start:enabled").click();
  await page.waitForSelector("#import-dialog", { state: "detached" });
  expected["Полки/Сад.txt"] = expected["Вне/Сад.txt"];
  await verifyFiles();
  await page.reload();
  await page.waitForSelector(".texts .volume");
  await page.locator(".top [data-do=files]").click();
  const garden = await findLocalFile(files, "Сад.txt");
  await garden.locator(".original-link").click();
  assert.equal(await dialog.locator(".original-item :checked").count(), 1);
  await dialog.locator("#originals-check").click();
  await dialog.locator("#originals-review:enabled").click();
  assert.match(await dialog.innerText(), /Сад\.txt/u);
  await dialog.locator("#originals-back").click();
  page.once("dialog", async (native) => {
    await native.accept();
  });
  const link = dialog.locator(".original-item").filter({ hasText: "Сад.txt" });
  await link.locator(".original-link").click();
  await link.waitFor({ state: "detached" });
  await verifyFiles();
  await dialog.locator("#originals-close").click();
  await files.locator("#local-search").clear();
  await verifyBookSelection(files, dialog);
  assert.deepEqual(errors, []);
  console.log(
    "Manual directory import, explicit source deletion, changed-source refusal and untouched copies OK",
  );
} catch (error) {
  if (page && !page.isClosed())
    await screenshot("import-originals-error").catch(() => {});
  throw error;
} finally {
  await ctx?.close();
  rmSync(profile, { recursive: true, force: true });
}
