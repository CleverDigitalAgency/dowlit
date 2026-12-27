// Offline smoke test. Only the local demo assets are served, directly by
// Playwright, with no server, extension profile, account or file downloads.
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BINARY,
  headless: true,
  args: ["--disable-background-networking"],
});
try {
  const page = await browser.newPage({
    offline: true,
    serviceWorkers: "block",
    acceptDownloads: false,
    viewport: { width: 1440, height: 850 },
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("download", () => errors.push("Unexpected download"));
  const origin = "https://dowlit.invalid";
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (
      url.origin !== origin ||
      (url.pathname !== "/src/hall/render-settings.js" &&
        !/^\/src\/(?:vendor\/)?[\w.-]+\.(js|css|html|svg|webp)$/.test(
          url.pathname,
        ))
    ) {
      errors.push(url.href);
      return route.abort();
    }
    return route.fulfill({
      path: fileURLToPath(new URL(".." + url.pathname, import.meta.url)),
    });
  });
  await page.goto(origin + "/src/library.html?demo=1");
  const el = (s) => page.locator(s);
  await el("#books .book-card").first().waitFor();
  assert.equal(await el("#books a.litres-link").count(), 0);
  const input = (mode) => el('input[name="previewMode"][value="' + mode + '"]');
  const check = async (mode, count) => {
    await input(mode).check();
    await page.waitForFunction(
      (total) =>
        document.querySelectorAll("#preview-files .preview-file").length ===
        total,
      count,
    );
    assert.ok(await input(mode).isChecked());
    assert.equal(
      await el("#preview-custom-formats").isVisible(),
      mode === "custom",
    );
    assert.equal(
      parseInt(await el("#preview-summary strong").first().textContent()),
      count,
    );
    assert.ok(await el("#enqueue-btn").isDisabled());
    return el("#preview-files code").allTextContents();
  };
  await el("#backup-library").click();
  assert.ok(await input("all").isChecked());
  const full = await check("all", 58);
  assert.equal(await el("#preview-restore-archives").isVisible(), false);
  assert.equal(await el("#preview-compare-zip").isVisible(), false);
  assert.match(
    await el("#preview-audio-note").innerText(),
    /архивы с MP3 от ЛитРес \(5 книг\)/,
  );
  const best = await check("best", 48);
  assert.equal(await el("#preview-restore-archives").isVisible(), false);
  assert.ok(await el("#preview-compare-zip").isVisible());
  assert.match(
    await el("#preview-audio-note").innerText(),
    /временно загрузим ZIP/,
  );
  await el("#preview-compare-zip").uncheck();
  await el("#preview-audio-note")
    .filter({ hasText: /без проверки ZIP/ })
    .waitFor();
  await el("#preview-compare-zip").check();
  await el("#preview-audio-note")
    .filter({ hasText: /временно загрузим ZIP/ })
    .waitFor();
  const economy = await check("economy", 38);
  assert.ok(economy.some((f) => f.includes("/m4b/")));
  assert.ok(!economy.some((f) => f.includes("/mp3-")));
  assert.deepEqual(
    best,
    full.filter(
      (path) => !path.includes("/mp3-zip/") && !path.includes("/mp3-64/"),
    ),
  );
  for (const format of ["mp3-128", "m4b", "m4a"]) {
    assert.equal(
      best.filter((path) => path.includes("/" + format + "/")).length,
      5,
    );
  }
  console.log("Complete preview", full.length, "best", best.length);
  const body = el("#preview-body");
  for (const [width, height] of [
    [1512, 828],
    [1280, 720],
    [1024, 600],
    [768, 480],
    [390, 730],
    [320, 620],
  ]) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({
      colorScheme: width === 1280 || width === 390 ? "dark" : "light",
    });
    assert.deepEqual(await check("all", 58), full);
    assert.deepEqual(await check("best", 48), best);
    await body.evaluate((node) => {
      node.scrollTop = 0;
    });
    if (width < 521)
      await el(".preview-mode.selected").evaluate((node) =>
        node.scrollIntoView({ block: "center" }),
      );
    const layout = await page.evaluate(() => {
      const find = (selector) => document.querySelector(selector);
      const box = (selector) => find(selector).getBoundingClientRect();
      const dialog = box("#preview-dialog"),
        foot = box(".preview-actions");
      const button = box("#enqueue-btn");
      const labels = [...document.querySelectorAll(".preview-mode")].map(
        (label) => label.getBoundingClientRect(),
      );
      return {
        overflow: [
          "#preview-dialog",
          "#preview-body",
          "#preview-format-options",
          ".preview-actions",
        ].map((s) => find(s).scrollWidth - find(s).clientWidth),
        outside:
          dialog.left < 0 ||
          dialog.top < 0 ||
          dialog.right > innerWidth ||
          dialog.bottom > innerHeight,
        covered:
          box("#preview-body").bottom > foot.top + 1 ||
          button.top < foot.top ||
          button.bottom > foot.bottom + 1 ||
          !find("#enqueue-btn").contains(
            document.elementFromPoint(
              button.x + button.width / 2,
              button.y + button.height / 2,
            ),
          ),
        overlap: labels.some((a, i) =>
          labels
            .slice(i + 1)
            .some(
              (b) =>
                a.left < b.right &&
                b.left < a.right &&
                a.top < b.bottom &&
                b.top < a.bottom,
            ),
        ),
        footer: foot.top,
      };
    });
    if (process.env.DOWLIT_QA) {
      await page.waitForTimeout(200);
      await page.screenshot({
        path: join(process.env.DOWLIT_QA, "formats-" + width + ".png"),
      });
    }
    console.log(width, height, "Footer top", layout.footer);
    assert.ok(!layout.outside && !layout.covered && !layout.overlap);
    assert.ok(layout.overflow.every((n) => n <= 1));
    await body.evaluate((node) => {
      node.scrollTop = node.scrollHeight;
    });
    const after = await el(".preview-actions").boundingBox();
    assert.equal(after.y, layout.footer);
  }
  await page.setViewportSize({ width: 1440, height: 850 });
  assert.deepEqual(await check("all", 58), full);
  const preferred = await check("preferred", 34);
  assert.deepEqual(await check("custom", 34), preferred);
  const auto = el('[name="previewAudioFormats"][value="best"]');
  assert.ok(await auto.isChecked());
  await el('[name="previewAudioFormats"][value="m4a"]').check();
  assert.ok(!(await auto.isChecked()));
  const custom = await check("custom", 24);
  assert.deepEqual(await check("best", 48), best);
  assert.deepEqual(await check("custom", 24), custom);
  await auto.check();
  assert.deepEqual(await check("custom", 34), preferred);
  assert.deepEqual(await check("preferred", 34), preferred);
  await page.keyboard.press("Escape");
  await el('[data-select-id="900002"]').check();
  await el("#save-selected-top").click();
  assert.ok(await input("preferred").isChecked());
  await check("best", 4);
  await check("all", 6);
  await page.keyboard.press("Escape");
  await el('.book-title-button[data-detail-id="900002"]').click();
  const detail = (value) => el('[name="detailAudio"][value="' + value + '"]');
  for (const format of ["mp3-128", "m4a", "m4b"])
    assert.ok(await detail(format).isChecked());
  for (const format of ["mp3-64", "mp3-zip"])
    assert.ok(!(await detail(format).isChecked()));
  await detail("mp3-zip").check();
  await el('[data-action="detail-preview"]').click();
  await check("custom", 5);
  assert.ok(await el("#preview-audio-note").isVisible());
  await page.keyboard.press("Escape");
  await el('.book-title-button[data-detail-id="900002"]').click();
  await el('[data-action="detail-preview"]').click();
  await check("custom", 4);
  assert.ok(await auto.isChecked());
  assert.match(
    await el("#preview-audio-note").innerText(),
    /временно загрузим ZIP/,
  );
  await check("economy", 2);
  await page.keyboard.press("Escape");
  await el('.book-title-button[data-detail-id="900002"]').click();
  await el("#detail-backup").click();
  await check("all", 6);
  await check("best", 4);
  await page.keyboard.press("Escape");
  await el('.nav-item[data-route="settings"]').click();
  const optimize = el('[name="autoOptimize"]');
  assert.equal(await optimize.isChecked(), false);
  const sample = el("#folder-example");
  const before = await sample.innerText();
  await optimize.check();
  assert.match(await sample.innerText(), /Автор \/ Серия \/ 01 — Название/);
  await el('select[name="destination"]').selectOption("downloads");
  assert.doesNotMatch(await sample.innerText(), /Серия/);
  await optimize.uncheck();
  await el('select[name="destination"]').selectOption("folder");
  assert.equal(await sample.innerText(), before);

  // The normal extension page with an isolated browser-private folder and
  // a mock worker. No real downloads, browser accounts or folder picker.
  await page.addInitScript(() => {
    let state;
    window.chrome ||= {};
    chrome.tabs = { onRemoved: { addListener() {} } };
    chrome.runtime = {
      getContexts: async () => [],
      onMessage: { addListener() {} },
      sendMessage: async ({ action, settings, overrides }) => {
        if (!state) {
          const { createDemoState } = await import("/src/demo.js");
          state = createDemoState();
          state.jobs = [];
          state.books = state.books.filter((b) => b.id === "900002");
        }
        if (action === "getState")
          return { ok: true, data: structuredClone(state) };
        if (action === "updateSettings") {
          state.settings = settings;
          window.lastSaved = settings;
          return { ok: true, data: settings };
        }
        if (action === "previewDownload") {
          return {
            ok: true,
            data: {
              planId: "plan",
              accountId: state.account.id,
              destination: state.destination,
              excludedArchives: overrides.allFormats ? 1 : 0,
              files: overrides.restoreArchives
                ? [
                    {
                      bookId: "900002",
                      path: "Архив/Книга.mp3.zip",
                      format: "mp3-zip",
                    },
                  ]
                : [],
            },
          };
        }
        throw Error("Unexpected request " + action);
      },
    };
  });
  await page.goto(origin + "/src/library.html#settings");
  await page.evaluate(async () => {
    const { db } = await import("/src/db.js");
    const handle = await navigator.storage.getDirectory();
    await db.put("meta", {
      key: "library-root:demo-books",
      rootId: "demo-books",
      handle,
    });
  });
  await el("#settings-account-label")
    .filter({ hasText: "Демонстрационная библиотека" })
    .waitFor();
  await optimize.check();
  await el("#settings-form [type=submit]").click();
  await page.waitForFunction(() => window.lastSaved?.autoOptimize === true);
  await el('.nav-item[data-route="library"]').click();
  await el("#backup-library").click();
  await el("#preview-restore-archives").waitFor();
  assert.equal(await el("#preview-compare-zip").isVisible(), false);
  assert.match(await el("#preview-restore-label").innerText(), /Снова скачать/);
  assert.ok(await el("#enqueue-btn").isDisabled());
  await el("#preview-restore-archives").check();
  await el("#preview-files code")
    .filter({ hasText: "Книга.mp3.zip" })
    .waitFor();
  await input("preferred").check();
  assert.match(await el("#preview-mode-help").innerText(), /Автооптимизация/);
  await el("#preview-restore-archives").waitFor({ state: "hidden" });
  await input("all").check();
  await el("#preview-restore-archives").waitFor();
  assert.equal(await el("#preview-restore-archives").isChecked(), false);
  assert.deepEqual(errors, []);
  console.log("OK · library, selected and single book previews");
} finally {
  await browser.close();
}
