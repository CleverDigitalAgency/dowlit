// The real downloads UI with an offline queue. No accounts, network or files.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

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
    viewport: { width: 1512, height: 766 },
    colorScheme: "dark",
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("download", () => errors.push("Unexpected download"));
  const origin = "https://dowlit.invalid";
  // Intercept the new tab's first request before it has a Page handler.
  await page.context().route("https://www.litres.ru/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<title>ЛитРес</title>",
    }),
  );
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
  await page.addInitScript(() => {
    // The only in-progress download is last, outside the first page of "All".
    const jobs = Array.from({ length: 3277 }, (_, i) => ({
      id: String(i),
      bookId: String(10000 + i),
      bookTitle: "Книга " + i,
      status: i < 3248 ? "paused" : i < 3276 ? "completed" : "downloading",
      filename: i + ".mp3",
      path: "Аудио/" + i + " — Глава.mp3",
      format: "mp3-128",
      totalBytes: 10000,
      bytesReceived: 2500,
    }));
    const listeners = new Set();
    let queuePaused = true;
    const books = [];
    const refresh = () => {
      for (const listener of listeners) listener({ event: "stateChanged" });
    };
    window.loadBookPage = () => {
      books.push({
        id: "10000",
        title: "Книга 0",
        kind: "audio",
        url: "/audiobook/test/test-10000/",
        authors: ["Тестовый автор"],
        formatsLoaded: true,
        downloadRestricted: false,
        isNew: true,
        favorite: true,
      });
      refresh();
    };
    window.addTextBook = () => {
      books.push({
        id: "10001",
        title: "Рассказ у моря",
        authors: ["Тестовый автор"],
        kind: "text",
        url: "/book/test/story-10001/?from=test",
        formatsLoaded: true,
        downloadRestricted: false,
        status: "downloaded",
      });
      refresh();
    };
    window.setQueue = (statuses) => {
      jobs.splice(
        0,
        jobs.length,
        ...statuses.map((status, i) => ({ ...jobs[i], status })),
      );
      if (jobs.length >= 3) {
        delete jobs[1].path;
        jobs[2].actualFilename = "C:\\Books\\Глава (1).mp3";
      }
      refresh();
    };
    window.restrictBook = () => {
      Object.assign(
        books.find((b) => b.id === "10001"),
        {
          downloadRestricted: true,
          status: "restricted",
        },
      );
      refresh();
    };
    window.restoreBook = () => {
      const book = books.find((b) => b.id === "10001");
      Object.assign(book, {
        downloadRestricted: false,
        downloadRestored: true,
        isNew: true,
        status: "new",
        formats: ["epub"],
      });
      jobs.push({
        id: "old-pdf",
        bookId: book.id,
        bookTitle: book.title,
        status: "restored",
        format: "pdf",
      });
      refresh();
    };
    window.unpause = () => {
      queuePaused = false;
      refresh();
    };
    window.progress = (bytes = 7500) => {
      jobs[2].bytesReceived = bytes;
      refresh();
    };
    window.showBook = (completed) => {
      const book = { bookId: "50000", bookTitle: "Большая книга" };
      const tracks = Array.from({ length: 300 }, (_, i) => {
        const number = String(i + 1).padStart(3, "0");
        const done = i < completed;
        const active = i === completed || i === completed + 1;
        return {
          ...book,
          id: "track-" + number,
          format: "mp3-128",
          filename: "source-" + number + ".mp3",
          path: "Аудио/Часть " + number + ".mp3",
          status: done ? "completed" : active ? "downloading" : "queued",
          bytesReceived: done ? 10000 : active ? 2500 : 0,
          totalBytes: 10000,
        };
      });
      const files = [
        ["epub", "Книга.epub"],
        ["a4.pdf", "Книга.pdf"],
        ["cover", "cover.jpg"],
        ["metadata", "book.json"],
      ].map(([format, filename]) => ({
        ...book,
        id: format,
        format,
        filename,
        path: filename,
        asset: ["cover", "metadata"].includes(format),
        status: "completed",
        totalBytes: 1000,
        bytesReceived: 1000,
      }));
      jobs.splice(0, jobs.length, ...tracks, ...files);
      refresh();
    };
    window.chrome ||= {};
    chrome.tabs = { onRemoved: { addListener() {} } };
    chrome.runtime = {
      getContexts: async () => [],
      onMessage: {
        addListener: (fn) => listeners.add(fn),
        removeListener: (fn) => listeners.delete(fn),
      },
      sendMessage: async ({ action, command, ids, bookIds }) => {
        if (action === "previewDownload") {
          return {
            ok: true,
            data: {
              planId: "demo",
              accountId: "test",
              destination: { type: "downloads" },
              files: bookIds.map((bookId) => ({
                bookId,
                bookTitle: books.find((b) => b.id === bookId).title,
                format: bookId === "10000" ? "m4b" : "epub",
                path: "Книги/Тест/Файл",
                size: 100,
              })),
              unavailable: [{ id: "10002", title: "Другая книга" }],
            },
          };
        }
        if (action === "controlJobs") {
          window.lastCommand = { command, ids };
          for (const j of jobs)
            if (ids.includes(j.id))
              j.status = command === "pause" ? "paused" : "queued";
          return { ok: true, data: { updated: ids.length } };
        }
        if (action !== "getState")
          throw new Error("Unexpected action " + action);
        return {
          ok: true,
          data: {
            account: { id: "test", label: "Тестовая библиотека" },
            books: structuredClone(books),
            jobs: structuredClone(jobs),
            settings: { queuePaused },
          },
        };
      },
    };
  });
  await page.goto(origin + "/src/library.html#downloads");
  const el = (selector) => page.locator(selector);
  const filter = async (name) => {
    const tab = el(`[data-job-filter="${name}"]`);
    await tab.click();
    assert.ok(
      await el("#global-error").isHidden(),
      await el("#global-error-text").textContent(),
    );
    assert.equal(await tab.getAttribute("aria-pressed"), "true");
    assert.equal(await el('[data-job-filter][aria-pressed="true"]').count(), 1);
  };
  const open = async (toggle) => {
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  };
  const openAudio = async (card) => {
    await open(card.locator(".job-toggle"));
    await open(card.locator(".job-type-toggle").filter({ hasText: /аудио/i }));
  };
  await el("#downloads-view").waitFor();
  assert.equal(await el("#jobs-count").textContent(), "3277");
  assert.equal(await el("#nav-active").textContent(), "3249");
  assert.ok(await el("#queue-paused").isVisible());
  assert.match(await el("#queue-paused").innerText(), /Продолжить все/);
  assert.deepEqual(await el(".queue-stat strong").allTextContents(), [
    "1",
    "28",
    "3248",
    "0",
  ]);
  await page.evaluate(() =>
    document.documentElement.classList.add("in-cabinet"),
  );
  for (const [width, height] of [
    [1024, 620],
    [1512, 766],
  ]) {
    await page.setViewportSize({ width, height });
    assert.ok(
      await page.evaluate(() => {
        const box = (selector) =>
          document.querySelector(selector).getBoundingClientRect();
        const controls = [
          ...document.querySelectorAll(".queue-toolbar button:not([hidden])"),
        ].map((b) => b.getBoundingClientRect());
        return (
          document.documentElement.scrollWidth <= innerWidth &&
          box(".queue-toolbar").bottom <= box("#queue-paused").top &&
          box("#queue-paused").bottom <= box(".job-pages").top &&
          box(".job-pages").bottom <= box(".job-card").top &&
          !controls.some((a, i) =>
            controls
              .slice(i + 1)
              .some(
                (b) =>
                  a.left < b.right &&
                  a.right > b.left &&
                  a.top < b.bottom &&
                  a.bottom > b.top,
              ),
          )
        );
      }),
    );
    if (process.env.DOWLIT_QA)
      await page.screenshot({
        path: join(process.env.DOWLIT_QA, "queue-" + width + ".png"),
      });
  }
  const bookIcon = ".job-heading a.job-file-icon";
  const firstCard = el(".job-card").first();
  const link = firstCard.locator(bookIcon);
  const openPage = async (url, activate) => {
    const [tab] = await Promise.all([
      page.context().waitForEvent("page", { timeout: 5000 }),
      activate(),
    ]);
    await tab.waitForLoadState("domcontentloaded");
    assert.equal(tab.url(), url);
    assert.equal(await tab.evaluate(() => window.opener), null);
    await tab.close();
    assert.equal(
      await firstCard.locator(".job-toggle").getAttribute("aria-expanded"),
      "false",
    );
    assert.equal(page.url(), origin + "/src/library.html#downloads");
  };
  assert.ok(await link.isVisible());
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.ok(
    await link.evaluate((a) => a.tabIndex === 0 && !a.closest("button")),
  );
  assert.equal(
    await firstCard.getByRole("link", { name: /ЛитРес/i }).count(),
    1,
  );
  await openPage("https://www.litres.ru/pages/biblio_book/?art=10000", () =>
    link.click(),
  );
  // The catalogue may arrive later, with no change to the queue or title.
  await page.evaluate(() => window.loadBookPage());
  const canonical = "https://www.litres.ru/audiobook/test/test-10000/";
  await firstCard.locator(bookIcon + '[href="' + canonical + '"]').waitFor();
  await openPage(canonical, () => link.press("Enter"));
  await page.evaluate(() => window.unpause());
  await el("#queue-paused").waitFor({ state: "hidden" });
  await filter("active");
  assert.equal(await el(".job-card").count(), 1);
  assert.equal(await el(".job-title").textContent(), "Книга 3276");
  assert.equal(await el(".job-status").textContent(), "Скачивается");
  assert.equal(
    await el('[role="progressbar"]:visible')
      .first()
      .getAttribute("aria-valuenow"),
    "25",
  );
  await openAudio(el(".job-card"));
  assert.match(await el(".job-card").innerText(), /3276 — Глава\.mp3/);
  await filter("completed");
  assert.equal(await el(".job-card").count(), 28);
  await filter("failed");
  assert.equal(await el(".job-card").count(), 0);
  assert.ok(await el("#empty-jobs").isVisible());
  assert.ok(await el("#empty-jobs [data-route]").isHidden());
  await filter("paused");
  assert.equal(await el(".job-card").count(), 50);
  assert.equal(await el('[data-action="resume-job"]:visible').count(), 50);
  assert.ok(
    (await el(".job-status:visible").allTextContents()).every(
      (s) => s === "На паузе",
    ),
  );
  await filter("all");
  assert.equal(await el(".job-card").count(), 50);
  await el(".job-pages select").first().selectOption({ index: 65 });
  assert.equal(await el(".job-card").count(), 27);
  assert.equal(await el(".job-title").last().textContent(), "Книга 3276");
  await el(".job-pages").last().getByRole("button", { name: "Назад" }).click();
  assert.equal(await el(".job-title").first().textContent(), "Книга 3200");
  assert.equal(
    await el(".job-pages select")
      .first()
      .evaluate((n) => n === document.activeElement),
    true,
  );
  await el(".job-pages").first().getByRole("button", { name: "Далее" }).click();
  assert.equal(await el(".job-title").first().textContent(), "Книга 3250");
  await page.evaluate(() =>
    window.setQueue([
      "queued",
      "starting",
      "downloading",
      "paused",
      "completed",
      "failed",
      "cancelled",
    ]),
  );
  await page.waitForFunction(
    () => document.getElementById("jobs-count").textContent === "7",
  );
  assert.equal(await el(".job-card").count(), 7);
  assert.equal(await el(".job-pages:visible").count(), 0);
  await filter("active");
  assert.deepEqual((await el(".job-title").allTextContents()).sort(), [
    "Книга 0",
    "Книга 1",
    "Книга 2",
  ]);
  const current = el(".job-card").filter({ hasText: "Книга 2" });
  await current.locator(bookIcon).focus();
  await page.evaluate(() => window.progress(5000));
  await current.locator('[role="progressbar"][aria-valuenow="50"]').waitFor();
  assert.ok(
    await current
      .locator(bookIcon)
      .evaluate(
        (a) => a === document.activeElement && a.href.endsWith("?art=10002"),
      ),
  );
  await current.locator('[data-action="pause-job"]:visible').first().focus();
  await page.evaluate(() => window.progress());
  await current
    .locator('[role="progressbar"][aria-valuenow="75"]')
    .first()
    .waitFor();
  assert.equal(
    await page.evaluate(() => document.activeElement.dataset.jobId),
    "2",
  );
  await openAudio(current);
  assert.match(await current.innerText(), /Глава \(1\)\.mp3/);
  const starting = el(".job-card").filter({ hasText: "Книга 1" });
  await openAudio(starting);
  assert.match(await starting.innerText(), /1\.mp3/);
  await filter("failed");
  assert.equal(await el(".job-status").textContent(), "Ошибка");
  assert.match(
    await el("#queue-retry-hint").innerText(),
    /только файлы с ошибками \(1\)/,
  );
  assert.ok(await el("#queue-retry-hint").isVisible());
  await filter("cancelled");
  assert.equal(await el(".job-status").textContent(), "Отменено");
  assert.ok(await el("#queue-retry-hint").isHidden());
  await page.evaluate(() =>
    window.setQueue(["restricted", "completed", "failed"]),
  );
  await filter("restricted");
  assert.equal(await el(".job-status").textContent(), "Только на ЛитРес");
  assert.equal(await el(".job-progress").count(), 0);
  assert.ok(await el('[data-action="retry-failed"]').isHidden());
  assert.equal(
    await el(".job-heading .job-actions a").getAttribute("href"),
    canonical,
  );
  assert.equal(await el(".job-heading .job-actions button").count(), 0);
  await open(el(".job-toggle"));
  assert.equal(await el(".job-type-count").textContent(), "Только на ЛитРес");
  if (process.env.DOWLIT_QA)
    await el("#downloads-view").screenshot({
      path: join(process.env.DOWLIT_QA, "restricted-queue.png"),
    });
  await filter("all");
  await page.evaluate(() => window.showBook(17));
  await el(".job-title").filter({ hasText: "Большая книга" }).waitFor();
  assert.equal(await el("#jobs-count").textContent(), "1");
  assert.equal(await el("#nav-active").textContent(), "1");
  assert.deepEqual(await el(".queue-stat strong").allTextContents(), [
    "283",
    "21",
    "0",
    "0",
  ]);
  assert.equal(await el(".job-card").count(), 1);
  assert.equal(await el(".job-pages:visible").count(), 0);
  assert.equal(await el('[data-action="pause-group"]:visible').count(), 1);
  assert.equal(await el(".job-type-toggle:visible").count(), 0);
  await open(el(".job-toggle"));
  const types = el(".job-type-toggle:visible");
  assert.equal(await types.count(), 3);
  const audio = types.filter({ hasText: /аудио/i });
  const text = types.filter({ hasText: /текст|электронн/i });
  const extras = types.filter({ hasNotText: /аудио|текст|электронн/i });
  await open(audio);
  assert.equal(await el(".job-format:visible").count(), 1);
  assert.match(await el(".job-format:visible").innerText(), /MP3/);
  const tracks = el(".job-tracks:visible").filter({ hasText: "MP3" });
  assert.equal(await tracks.count(), 1);
  assert.match(await tracks.innerText(), /17 из 300/);
  assert.match(await tracks.innerText(), /Часть 018\.mp3/);
  assert.match(await tracks.innerText(), /Часть 019\.mp3/);
  assert.doesNotMatch(await tracks.innerText(), /Часть (001|300)\.mp3|source-/);
  await open(text);
  assert.equal(await el(".job-format:visible").count(), 3);
  assert.match(await el(".job-card").innerText(), /EPUB/);
  assert.match(await el(".job-card").innerText(), /PDF/);
  await open(extras);
  assert.match(await el(".job-card").innerText(), /cover\.jpg/);
  assert.match(await el(".job-card").innerText(), /book\.json/);
  await page.evaluate(() => window.showBook(18));
  await tracks.filter({ hasText: "18 из 300" }).waitFor();
  assert.match(await tracks.innerText(), /Часть 019\.mp3/);
  assert.match(await tracks.innerText(), /Часть 020\.mp3/);
  assert.doesNotMatch(await tracks.innerText(), /Часть 018\.mp3/);
  assert.equal(await el(".job-toggle").getAttribute("aria-expanded"), "true");
  assert.equal(await el('.job-type-toggle[aria-expanded="true"]').count(), 3);
  for (const [width, height] of [
    [1024, 620],
    [390, 730],
    [1320, 1070],
  ]) {
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: width === 1024 ? "light" : "dark" });
    await el(bookIcon).click({ trial: true });
    assert.ok(
      await el(".job-card").evaluate((card) => {
        const bounds = card.getBoundingClientRect();
        const controls = [...card.querySelectorAll("button")].map((b) =>
          b.getBoundingClientRect(),
        );
        return (
          bounds.left >= 0 &&
          bounds.right <= innerWidth &&
          card.scrollWidth <= card.clientWidth + 1 &&
          controls.every((a, i) =>
            controls
              .slice(i + 1)
              .every(
                (b) =>
                  a.right <= b.left ||
                  b.right <= a.left ||
                  a.bottom <= b.top ||
                  b.bottom <= a.top,
              ),
          )
        );
      }),
    );
    if (width === 1320 && process.env.DOWLIT_QA) {
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({
        path: join(process.env.DOWLIT_QA, "queue-book.png"),
      });
    }
  }
  await el('[data-action="inspect-files"]').click();
  assert.equal(await el("#job-picker select option").count(), 300);
  await el("#job-picker select").selectOption({ index: 299 });
  assert.match(await el(".job-picked").innerText(), /Часть 300\.mp3/);
  await page.keyboard.press("Escape");
  await filter("active");
  assert.equal(await el(".job-type-toggle").count(), 1);
  assert.match(await tracks.innerText(), /18 из 300/);
  await el('.job-format [data-action="pause-group"]').click();
  await el("#empty-jobs").waitFor();
  const pause = await page.evaluate(() => window.lastCommand);
  assert.equal(pause.command, "pause");
  assert.equal(pause.ids.length, 282);
  assert.ok(pause.ids.every((id) => id.startsWith("track-")));
  await filter("paused");
  await el('.job-heading [data-action="resume-group"]').click();
  await el("#empty-jobs").waitFor();
  const resume = await page.evaluate(() => window.lastCommand);
  assert.equal(resume.command, "resume");
  assert.deepEqual(resume.ids, pause.ids);
  await filter("all");
  await el(".job-toggle").click();
  assert.equal(await types.count(), 0);
  assert.equal(await tracks.count(), 0);
  await page.evaluate(() => window.setQueue([]));
  await el("#empty-jobs [data-route]").waitFor();
  assert.equal(await el(".job-card").count(), 0);
  assert.ok(await el("#global-error").isHidden());
  await page.evaluate(() => window.addTextBook());
  await page.setViewportSize({ width: 1200, height: 875 });
  const audioBook = el('.book-card[data-book-id="10000"]');
  const textBook = el('.book-card[data-book-id="10001"]');
  const story = "https://www.litres.ru/book/test/story-10001/";
  for (const route of ["new", "favorites", "library"]) {
    await el('#navigation [data-route="' + route + '"]').click();
    await audioBook.locator("a.kind").waitFor();
    assert.equal(
      await audioBook.locator("a.kind").getAttribute("href"),
      canonical,
    );
  }
  for (const mode of ["grid", "list"]) {
    await el('[data-view="' + mode + '"]').click();
    const badge = textBook.locator("a.kind");
    assert.equal(await badge.getAttribute("href"), story);
    await audioBook.locator(".book-select").check();
    const [tab] = await Promise.all([
      page.context().waitForEvent("page", { timeout: 5000 }),
      badge.click(),
    ]);
    await tab.waitForLoadState("domcontentloaded");
    assert.equal(tab.url(), story);
    await tab.close();
    assert.equal(await el("#detail-dialog").isVisible(), false);
    assert.equal(await audioBook.locator(".book-select").isChecked(), true);
    assert.equal(await textBook.locator(".book-select").isChecked(), false);
    await audioBook.locator(".book-select").uncheck();
    if (process.env.DOWLIT_QA)
      await el("#books").screenshot({
        path: join(process.env.DOWLIT_QA, "links-" + mode + ".png"),
      });
    await textBook.locator(".cover-button").click();
    await el("#detail-content .detail-cover").waitFor();
    assert.equal(await el(".detail-cover").getAttribute("href"), story);
    assert.equal(await el(".detail-actions a").getAttribute("href"), story);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 390, height: 810 });
    await badge.click({ trial: true });
    await page.setViewportSize({ width: 1200, height: 875 });
  }
  await audioBook.locator("[data-preview-id]").click();
  await el("#preview-files a").first().waitFor();
  assert.equal(await el("#preview-scope a").getAttribute("href"), canonical);
  assert.equal(await el("#preview-files a").getAttribute("href"), canonical);
  assert.equal(
    await el("#preview-unavailable a").getAttribute("href"),
    "https://www.litres.ru/pages/biblio_book/?art=10002",
  );
  await page.keyboard.press("Escape");
  await el('[data-action="preview-library"]').click();
  await el("#preview-files a").nth(1).waitFor();
  assert.equal(await el("#preview-scope a").count(), 0);
  assert.deepEqual(
    (
      await el("#preview-files a").evaluateAll((links) =>
        links.map((a) => a.href),
      )
    ).sort(),
    [canonical, story],
  );
  assert.equal(await el("button a, a button").count(), 0);
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.restrictBook());
  await textBook
    .locator(".book-select:disabled")
    .waitFor({ state: "attached" });
  assert.equal(await textBook.locator("[data-preview-id]").count(), 0);
  await el("#select-all").check();
  assert.equal(await audioBook.locator(".book-select").isChecked(), true);
  assert.equal(await textBook.locator(".book-select").isChecked(), false);
  await textBook.locator(".cover-button").click();
  await el("#detail-content .no-files-message").waitFor();
  assert.equal(
    await el(
      "#detail-content [data-action=detail-backup],#detail-content [data-action=detail-preview]",
    ).count(),
    0,
  );
  assert.equal(await el(".detail-actions a").getAttribute("href"), story);
  if (process.env.DOWLIT_QA)
    await el("#detail-dialog").screenshot({
      path: join(process.env.DOWLIT_QA, "restricted-detail.png"),
    });
  await page.keyboard.press("Escape");
  await page.evaluate(() => window.restoreBook());
  await el('#navigation [data-route="new"]').click();
  await textBook.locator(".book-select:enabled").waitFor({ state: "attached" });
  assert.equal(
    await textBook.locator(".book-state").innerText(),
    "Снова доступно",
  );
  await el('[data-view="grid"]').click();
  await textBook.locator(".cover-tag.new").waitFor();
  assert.equal(
    await textBook.locator(".cover-tag.new").innerText(),
    "Снова доступно",
  );
  await textBook.locator(".cover-button").click();
  await el("#detail-content .detail-tag")
    .filter({ hasText: "Снова можно скачать" })
    .waitFor();
  await page.keyboard.press("Escape");
  await el('#navigation [data-route="downloads"]').click();
  await filter("all");
  const restored = el(".job-card").filter({ hasText: "Снова доступно" });
  await restored.locator('[data-preview-id="10001"]').click();
  await el("#preview-files a").first().waitFor();
  assert.equal(await el("#preview-scope a").getAttribute("href"), story);
  await page.keyboard.press("Escape");
  await page.goto(origin + "/src/library.html#settings");
  const renderer = el("#hall-renderer");
  await renderer.waitFor();
  assert.equal(await renderer.inputValue(), "auto");
  await renderer.selectOption("webgl");
  assert.match(await el("#hall-graphics").innerText(), /WebGL/);
  assert.equal(
    await page.evaluate(() =>
      localStorage.getItem("dowlit.gallery.v1.renderer"),
    ),
    "webgl",
  );
  assert.deepEqual(errors, []);
  console.log(
    "Downloads: 3,277 jobs, book links, keyboard focus, filters, pagination, grouped 300-track book and live updates OK",
  );
} finally {
  await browser.close();
}
