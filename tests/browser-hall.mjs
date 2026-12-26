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
    ...(process.env.DOWLIT_QA_LIST
      ? ["--disable-webgl", "--disable-webgpu"]
      : ["--enable-unsafe-swiftshader"]),
  ],
});
try {
  const page = await browser.newPage({
    offline: true,
    serviceWorkers: "block",
    viewport: { width: 1512, height: 828 },
    deviceScaleFactor: 1,
    hasTouch: true,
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
  if (process.env.DOWLIT_QA_LIST) {
    // Chrome can expose a hardware WebGPU device even with WebGL disabled.
    await page.addInitScript(() =>
      Object.defineProperty(navigator, "gpu", { value: undefined }),
    );
  }
  await page.goto(origin + "/hall/index.html#qa");
  await page.waitForSelector("body[data-ready]");
  const jackets = await page.evaluate(async () => {
    const { paintCover } = await import("/hall/bindings.js");
    const { REVISION } = await import("/hall/vendor/three.module.min.js");
    const cases = [];
    for (const kind of ["audio", "text"]) {
      for (const scale of [1, 2]) {
        const w = kind === "audio" ? 497 : 270;
        const canvas = document.createElement("canvas");
        canvas.width = w * scale;
        canvas.height = 380 * scale;
        const g = canvas.getContext("2d", { willReadFrequently: true });
        let calls = 0;
        const original = g.measureText.bind(g);
        g.measureText = (text) => {
          calls++;
          return original(text);
        };
        const b = {
          kind,
          title: "Путешествие по большой реке " + scale,
          author: "Автор " + scale,
        };
        const draw = () => {
          calls = 0;
          g.clearRect(0, 0, canvas.width, canvas.height);
          g.save();
          g.scale(scale, scale);
          paintCover(g, b, 3, w, 380);
          g.restore();
          return g.getImageData(0, 0, canvas.width, canvas.height).data;
        };
        const first = draw(),
          cold = calls;
        const second = draw(),
          warm = calls;
        b.title += " · Том второй";
        const changed = draw();
        cases.push({
          cold,
          warm,
          same: first.every((v, i) => second[i] === v),
          updated: changed.some((v, i) => second[i] !== v),
        });
      }
    }
    return { revision: REVISION, cases };
  });
  assert.equal(jackets.revision, "188");
  for (const sample of jackets.cases)
    assert.ok(sample.cold > 0 && !sample.warm && sample.same && sample.updated);
  console.log(
    "Jackets: r188, unchanged pixels at 1x and 2x, zero repeat measurements",
  );
  assert.deepEqual(errors, []);
  const list =
    (await page.locator("body").getAttribute("data-ready")) === "list";
  if (process.env.DOWLIT_QA_LIST) assert.ok(list, "Expected the list view");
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
  if (!list) {
    await page.setViewportSize({ width: 768, height: 1024 });
    if (!(await input.isVisible()))
      await page.locator(".find button").first().tap();
    await input.tap();
    await input.fill(title);
    await result.tap();
    const marker = page.locator("#found-book.in-view");
    await marker.waitFor();
    await page.waitForFunction(() => !window.testRoom.stats.active);
    // Tap the canvas itself. The focus marker only handles keyboard events.
    const box = await marker.boundingBox();
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await card.waitFor();
    assert.equal(await card.locator("h3").innerText(), title);
    await page.touchscreen.tap(3, 4);
    await card.waitFor({ state: "hidden" });
  }
  for (const [width, height] of [
    [320, 568],
    [568, 320],
    [1024, 768],
  ]) {
    await page.setViewportSize({ width, height });
    await page.locator(saved).tap({ trial: true });
    if (list) continue;
    assert.ok(
      await page
        .locator("#place")
        .evaluate((e) => e.scrollWidth <= e.clientWidth + 1),
      "Clipped cabinet number at " + width,
    );
    const nav = await page.locator(".wayfinder").boundingBox();
    const player = await page.locator("#console").boundingBox();
    assert.ok(
      nav.y + nav.height <= player.y || nav.x + nav.width <= player.x,
      "Player covers navigation at " + width,
    );
  }
  assert.deepEqual(errors, []);
  console.log(
    "Hall: offline " +
      (list ? "list fallback" : "3D shelves and focus") +
      ", search, card, music, pause, position, bookmark and touch layout OK",
  );
} finally {
  await browser.close();
}
