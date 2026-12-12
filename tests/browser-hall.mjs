// Exercise the packaged public hall over an isolated origin, without a server.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const root = fileURLToPath(new URL("../dist/site/", import.meta.url));
const origin = "https://dowlit.invalid";
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BINARY,
  headless: true,
  args: [
    "--disable-background-networking",
    process.env.DOWLIT_QA_LIST
      ? "--disable-webgl"
      : "--enable-unsafe-swiftshader",
  ],
});
try {
  const page = await browser.newPage({
    offline: true,
    serviceWorkers: "block",
    viewport: { width: 1512, height: 828 },
    deviceScaleFactor: 1,
    reducedMotion: "reduce",
  });
  page.setDefaultTimeout(18000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("download", () => errors.push("Unexpected download"));
  await page.route(/^https?:/, (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = join(root, url.pathname);
    if (
      request.method() === "GET" &&
      url.origin === origin &&
      /^\/(?:[\w-]+\/)*[\w.-]+\.(html|css|js|webp)$/.test(url.pathname) &&
      existsSync(path)
    )
      return route.fulfill({ path });
    errors.push(url.href);
    return route.abort();
  });
  await page.goto(origin + "/hall/index.html#qa");
  await page.waitForSelector("body[data-ready]");
  assert.deepEqual(errors, []);
  const list =
    (await page.locator("body").getAttribute("data-ready")) === "list";
  if (list) {
    assert.equal(await page.locator("#catalog .result").count(), 12);
    assert.equal(
      await page.evaluate(
        () => !!document.createElement("canvas").getContext("webgl2"),
      ),
      false,
      "Unexpected fallback on a WebGL 2 device",
    );
  } else {
    await page.waitForFunction(() => !window.testRoom.stats.active);
    const units = await page.evaluate(() => window.testRoom.sections());
    assert.equal(
      units.reduce((sum, u) => sum + u.count, 0),
      192,
    );
    await page.mouse.move(2, 2);
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    );
    if (process.env.DOWLIT_QA)
      await page.screenshot({
        path: join(process.env.DOWLIT_QA, "web-hall.png"),
      });
  }

  const title = "Зов предков";
  const input = page.locator(".finder input");
  await input.click();
  await input.fill(title);
  const result = page
    .locator("#results .result:has(img.audio)")
    .filter({ hasText: title });
  await result.click();
  if (!list) {
    const marker = page.locator("#found-book.in-view");
    await marker.waitFor();
    assert.match(
      await marker.getAttribute("aria-label"),
      /^Зов предков · Шкаф \d+, полка \d+/,
    );
    await marker.press("Enter");
  }
  const card = page.locator("#sheet[open] .book");
  await card.waitFor();
  assert.equal(await card.locator("h3").innerText(), title);
  await card.locator('[data-act="open"]').click();
  await page.waitForSelector('#console [data-act="play"][data-glyph="Pause"]');
  await page.waitForFunction(
    () => Number(document.querySelector("#seek").value) > 0,
  );
  await page.locator('#console [data-act="play"]').click();
  await page.waitForSelector('#console [data-act="play"][data-glyph="Play"]');
  // A fresh visit restores the bookmark and the position without autoplay.
  await page.locator("#seek").evaluate((el) => {
    el.value = "4500";
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const saved = '#console [data-act="mark"][aria-pressed="true"]';
  await page.locator('#console [data-act="mark"]').click();
  await page.waitForSelector(saved);
  await page.reload();
  await page.waitForSelector(saved);
  await page.waitForSelector('#console [data-act="play"][data-glyph="Play"]');
  assert.ok(
    Math.abs(Number(await page.locator("#seek").inputValue()) - 4500) < 100,
  );
  assert.deepEqual(errors, []);
  console.log(
    "Hall: offline " +
      (list ? "list fallback" : "3D shelves and focus") +
      ", search, card, music, pause, position and bookmark OK",
  );
} finally {
  await browser.close();
}
