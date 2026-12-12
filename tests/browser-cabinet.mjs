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
  ctx.setDefaultTimeout(7000);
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
    "chrome-extension://" + new URL(sw.url()).host + "/src/cabinet.html",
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
async function checkHall(folder, title, audio) {
  await top("view");
  const [hall] = await Promise.all([
    ctx.waitForEvent("page", { timeout: 15000 }),
    sheet("hall"),
  ]);
  try {
    hall.on("pageerror", (e) => errors.push(e.message));
    await hall.waitForURL(new URL("hall/index.html#cabinet", p.url()).href, {
      timeout: 15000,
    });
    await hall.waitForSelector(
      'body[data-ready="yes"], body[data-ready="list"]',
      {
        timeout: 20000,
      },
    );
    await hall.locator("#folder-name").filter({ hasText: folder }).waitFor();
    await hall.locator('[data-act="search"]').click();
    await hall.locator(".find input").fill(title);
    await hall.locator("#results .result").filter({ hasText: title }).click();
    // WebGL highlights the book on its shelf. The list opens the card directly.
    const card = hall.locator("#sheet[open] .book");
    if (!(await hall.locator("body.fallback").count())) {
      // The focus ring is transparent to mouse input. Click the book on the canvas.
      const marker = hall.locator("#found-book.in-view");
      await marker.waitFor({ timeout: 15000 });
      const rect = await marker.boundingBox();
      await hall.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
    }
    await card.waitFor();
    assert.equal(await card.locator("h3").textContent(), title);
    const open = card.locator('[data-act="open"]');
    assert.equal(await open.innerText(), audio ? "Слушать" : "Читать");
    await open.click();
    if (audio) {
      await hall.waitForSelector(
        '#console [data-act="play"][data-glyph="Pause"]',
      );
      await hall.waitForFunction(
        () => Number(document.querySelector("#seek").value) > 0,
      );
      await hall.locator('#console [data-act="play"]').click();
    } else {
      await hall
        .getByText(/За окном шёл снег/)
        .first()
        .waitFor();
    }
    console.log(
      "Hall opens local " +
        (audio ? "audio" : "text") +
        " from active folder OK",
    );
  } finally {
    await hall.close();
    await p.bringToFront();
  }
}
async function sqlite() {
  return p.evaluate(async () => {
    const root = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle("Моя коллекция");
    const folder = await root.getDirectoryHandle(".dowlit");
    const file = await (await folder.getFileHandle("library.sqlite")).getFile();
    return [await file.slice(0, 15).text(), file.size];
  });
}
try {
  await start();
  await p.evaluate(async () => {
    const top = await navigator.storage.getDirectory();
    const main = await top.getDirectoryHandle("Моя коллекция", {
      create: true,
    });
    const other = await top.getDirectoryHandle("В дорогу", { create: true });
    const target = await top.getDirectoryHandle("Ридер", { create: true });
    const put = async (dir, file, data) => {
      const w = await (
        await dir.getFileHandle(file, { create: true })
      ).createWritable();
      await w.write(data);
      await w.close();
    };
    const text = "За окном шёл снег. В комнате было тепло.\n\n".repeat(400);
    await put(other, "Другая книга.txt", text);
    for (const title of [
      "Зелёный мыс",
      "Острова",
      "У моря",
      "Архипелаг",
      "Летний день",
      "Атлас птиц",
      "Зеркало",
      "Кофейня",
      "Кедры",
      "Апрель",
      "Обсерватория",
      "Записки",
      "Ветер с юга",
      "Под парусом",
      "Цветы",
      "Путешествия",
      "Далёкая звезда",
      "Тайга",
      "Белые ночи",
      "Маяк",
    ]) {
      await put(main, title + ".txt", text);
    }
    const mp3 = new Uint8Array(2200 * 417);
    for (let i = 0; i < 2200; i++) mp3.set([255, 251, 144, 0], i * 417);
    for (const [i, title] of [
      "На краю света",
      "Летние грозы",
      "Колыбель гор",
      "Северный экспресс",
      "Листопад",
      "Письма из Японии",
      "Тихая гавань",
      "Тайны океана",
      "Вокруг света",
      "Северное сияние",
    ].entries()) {
      const dir = await main.getDirectoryHandle(title, { create: true });
      await put(
        dir,
        "book.json",
        JSON.stringify({
          title,
          authors: ["Виктор Лесной"],
          id: String(i + 10),
        }),
      );
      await put(dir, "01 Начало.mp3", mp3);
      await put(dir, "02 Финал.mp3", mp3);
    }
    let next = main;
    window.showDirectoryPicker = async ({ id }) => {
      if (id === "dowlit-device") return target;
      const folder = next;
      next = other;
      return folder;
    };
  });
  await screenshot("room-empty");
  await click(".welcome [data-do=pick]");
  await hasBooks();
  await p.waitForSelector(".roomNote");
  assert.ok(
    await p.evaluate(
      () =>
        document.querySelector(".roomNote").getBoundingClientRect().bottom <
        document.querySelector(".console").getBoundingClientRect().top,
    ),
  );
  await screenshot("room-books");
  await top("roots");
  await p.check("#portable");
  await p.check("#history");
  await screenshot("room-folders");
  await sheet("savePrefs");
  await p.waitForSelector("[data-do=refresh]:enabled");
  for (let i = 0; i < 60; i++) {
    if ((await sqlite().catch(() => []))[1] > 1024) break;
    await p.waitForTimeout(120);
  }
  assert.equal((await sqlite())[0], "SQLite format 3");
  console.log("Folder selection, catalog and SQLite OK");
  await click(".console .play");
  await p.waitForSelector(".playing");
  await click(".console .mark");
  await p.waitForFunction(
    () =>
      document.querySelector("#player").contentWindow.dowlitPlayer.snapshot()
        .bookmarks === 1,
  );
  await click(".console .timer");
  await sheet("sleep:5");
  await p.waitForSelector(".timer[aria-pressed=true]");
  await top("library");
  await p
    .frameLocator("#cloud")
    .getByText(/Войдите на ЛитРес/)
    .first()
    .waitFor();
  await screenshot("room-cloud");
  assert.ok(
    await p.evaluate(
      () =>
        document.querySelector("#player").contentWindow.dowlitPlayer.snapshot()
          .playing,
    ),
  );
  await top("cabinet");
  await click(".console .play");
  await p.waitForSelector(".dl-room:not(.playing)");
  await click(".console .more");
  await sheet("marks");
  await p.waitForSelector("#player:visible");
  assert.equal(await p.evaluate(() => document.activeElement.id), "player");
  await screenshot("room-player");
  await top("cabinet");
  console.log("Audio, timer, bookmark and LitRes transition OK");
  await checkHall("Моя коллекция", "На краю света", true);
  await top("search");
  await p.fill(".q input", "далекая звезда");
  await sheet("filter:1");
  await p.locator(".q input").press("Enter");
  await p.waitForSelector("[data-do=read]");
  await p.keyboard.press("Escape");
  await p.waitForSelector(".hits .option");
  assert.equal(await p.inputValue(".q input"), "далекая звезда");
  assert.equal(
    await p.locator('[data-do="filter:1"]').getAttribute("aria-pressed"),
    "true",
  );
  assert.ok(await p.locator(".hits .option:focus").count());
  await click(".hits .option");
  await sheet("read");
  const reader = p.frameLocator("#reader");
  await reader.locator("#pages").waitFor();
  await reader.locator("#viewport").evaluate((n) => (n.scrollTop = 1250));
  await reader.locator("#bookmark").click();
  await screenshot("room-reader");
  await reader.locator("#back").click();
  await hasBooks();
  await click(".audio .case");
  await sheet("send");
  await sheet("copy");
  await p.waitForSelector("dialog", { state: "hidden" });
  assert.equal(
    await p.evaluate(async () => {
      const dest = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle("Ридер");
      let n = 0;
      for await (const folder of dest.values())
        for await (const f of folder.values()) if (f.name.endsWith(".mp3")) n++;
      return n;
    }),
    2,
  );
  console.log("Reader and multi-file copy OK");
  await top("roots");
  await sheet("pick");
  await p.waitForFunction(
    () =>
      document.querySelector(".folder span").textContent === "В дорогу" &&
      document.querySelector(".texts .volume"),
  );
  assert.equal(await p.locator(".audio .case").count(), 0);
  await top("roots");
  assert.equal(await p.isChecked("#portable"), false);
  await sheet("close");
  await ctx.close();
  await start();
  await p.waitForSelector(".texts .volume");
  assert.equal(await p.textContent(".folder span"), "В дорогу");
  await top("roots");
  await click('dialog .option:has-text("Моя коллекция")');
  await hasBooks();
  const resumed = await p.evaluate(async () => {
    const { db } = await import("./db.js");
    const id = localStorage.getItem("cabinet-root");
    const reading = (await db.prefix("meta", "reading:" + id + ":"))[0];
    const listening = (await db.prefix("meta", "progress:" + id + ":")).find(
      (x) => x.state?.bookmarks?.length,
    );
    return {
      read: reading?.bookmarks.length,
      listen: listening?.state.bookmarks.length,
    };
  });
  assert.deepEqual(resumed, { read: 1, listen: 1 });
  await top("roots");
  assert.ok(
    (await p.isChecked("#portable")) && (await p.isChecked("#history")),
  );
  await sheet("close");
  console.log("Per-folder contents, settings and profile restart OK");
  for (const [width, height] of [
    [1280, 640],
    [1024, 560],
    [800, 550],
    [390, 780],
    [320, 360],
    [890, 400],
  ]) {
    await p.setViewportSize({ width, height });
    await screenshot("room-" + width);
    assert.ok(
      await p.evaluate(() => {
        const n = document.querySelector(".top");
        return (
          n.scrollWidth <= n.clientWidth + 1 &&
          n.scrollHeight <= n.clientHeight + 1
        );
      }),
    );
  }
  await p.setViewportSize({ width: 1380, height: 790 });
  await click(".texts .crest");
  await p.waitForSelector(".mini:visible");
  await screenshot("room-zoom");
  await top("back");
  await top("files");
  await p.frameLocator("#files").locator("#local-count").waitFor();
  await screenshot("room-files");
  const editor = p.frameLocator("#files");
  await p.waitForFunction(
    () => !document.querySelector("#files").contentWindow.dowlitFiles.busy(),
  );
  assert.ok(await editor.locator("#portable-history").isChecked());
  await top("cabinet");
  await hasBooks();
  await top("roots");
  await p.uncheck("#history");
  await sheet("savePrefs");
  // Switch immediately, even if the new preferences are still being written.
  await top("files");
  await p.waitForFunction(
    () =>
      !document
        .querySelector("#files")
        .contentDocument.querySelector("#portable-history").checked,
  );
  console.log("Folder history switch synchronized OK");
  await editor
    .locator('[data-action="select-folder"]')
    .filter({ hasText: "В дорогу" })
    .click();
  await p.waitForFunction(
    () => document.querySelector(".folder span").textContent === "В дорогу",
  );
  await top("cabinet");
  await p.waitForSelector(".texts .volume");
  assert.equal(await p.locator(".audio .case").count(), 0);
  const destination = await p.evaluate(async () => {
    const { db } = await import("./db.js");
    return (await db.get("meta", "local-library-root")).name;
  });
  assert.equal(destination, "Моя коллекция");
  // The hall follows the active cabinet folder even when downloads go elsewhere.
  await checkHall("В дорогу", "Другая книга", false);
  await top("roots");
  await sheet("default");
  await p.waitForSelector("dialog", { state: "hidden" });
  assert.equal(
    await p.evaluate(async () => {
      const { db } = await import("./db.js");
      return (await db.get("meta", "local-library-root")).name;
    }),
    "В дорогу",
  );
  await top("library");
  await p.evaluate(() =>
    chrome.runtime.sendMessage({ action: "openLibrary", hash: "#cabinet" }),
  );
  await p.waitForSelector("[data-section=cabinet]");
  // Use only the packaged synthetic catalog to check the signed-in controls.
  await top("library");
  await p
    .locator("#cloud")
    .evaluate((n) => (n.src = "library.html?demo=1#library"));
  const cloud = p.frameLocator("#cloud");
  await cloud.locator("#catalog-view").waitFor();
  await p.setViewportSize({ width: 1366, height: 615 });
  assert.ok(
    await cloud
      .locator(".selection-row")
      .evaluate(
        (row) => row.getBoundingClientRect().bottom + 100 <= window.innerHeight,
      ),
  );
  await cloud.locator("[data-kind=audio]").click();
  await cloud.locator("#filters-toggle").click();
  await cloud.locator("#filters-panel").waitFor();
  await cloud.locator("[data-kind=text]").click();
  await cloud.locator("#search").fill("тишина");
  await cloud.locator("#select-all").check();
  await cloud.locator("#save-selected-top").click();
  await cloud.locator("#preview-dialog").waitFor();
  const selected = await cloud.locator("#preview-scope").innerText();
  await cloud
    .locator("#preview-dialog [data-close=preview-dialog]")
    .last()
    .click();
  await cloud.locator("#backup-library").click();
  await cloud.locator("#preview-dialog").waitFor();
  assert.notEqual(await cloud.locator("#preview-scope").innerText(), selected);
  await screenshot("room-preview");
  console.log("LitRes demo: filters, selection, and full backup preview OK");
  assert.deepEqual(errors, []);
  console.log("Layouts and navigation OK");
} catch (e) {
  console.log(
    await p
      ?.locator("body")
      .innerText({ timeout: 1000 })
      .then((t) => t.slice(-450))
      .catch(() => ""),
  );
  await screenshot("room-error").catch(() => {});
  throw e;
} finally {
  await ctx?.close();
  rmSync(profile, { recursive: true, force: true });
}
