import assert from "node:assert/strict";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const root = fileURLToPath(new URL("../dist/site/", import.meta.url));
const widths = [
  1920, 1440, 1280, 1180, 1024, 981, 980, 844, 834, 830, 768, 731, 730, 600,
  444, 443, 412, 390, 389, 375, 368, 367, 360, 320,
];
const { version } = JSON.parse(
  readFileSync(new URL("../manifest.json", import.meta.url)),
);
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BINARY,
  headless: true,
  args: ["--disable-background-networking"],
});
try {
  const p = await browser.newPage();
  p.setDefaultTimeout(5000);
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.route(/^https?:/, (route) => {
    errors.push(route.request().url());
    return route.abort();
  });
  const photo = async (name) => {
    await p.waitForTimeout(230);
    if (process.env.DOWLIT_QA)
      await p.screenshot({
        path: join(process.env.DOWLIT_QA, "web-" + name + ".png"),
      });
  };
  for (const filename of [
    "index.html",
    "guide.html",
    "privacy.html",
    "changes.html",
  ]) {
    await p.goto(pathToFileURL(join(root, filename)).href);
    if (filename === "guide.html")
      assert.equal(await p.locator("#optimize").count(), 1);
    assert.equal(await p.locator("html").getAttribute("lang"), "ru");
    assert.equal(await p.locator("h1").count(), 1);
    if (filename === "changes.html")
      assert.equal(await p.title(), await p.locator("h1").innerText());
    for (const width of widths) {
      await p.setViewportSize({ width, height: width > 900 ? 850 : 760 });
      const label = filename + " " + width + "px";
      const clipped = await p.evaluate(() =>
        [
          ...document.querySelectorAll(
            "html, .nav, .actions, .btn, .copy-row, h1, h2, h3, .guide-body, .tour-nav, .hall-links, .highlights, .hall-intro, .upgrade, .upgrade p",
          ),
        ]
          .filter((e) => e.scrollWidth > e.clientWidth + 1)
          .map((e) => e.id || e.className || e.tagName),
      );
      assert.deepEqual(clipped, [], label);
      if (filename !== "index.html") continue;
      // A counter can cover the heading even if the page fits the viewport.
      const gaps = await p.locator(".steps li").evaluateAll((items) =>
        items.map((item) => {
          const badge = getComputedStyle(item, "::before");
          const heading = item.querySelector("h3").getBoundingClientRect();
          const start = item.getBoundingClientRect().left;
          return heading.left - start - parseFloat(badge.width);
        }),
      );
      assert.equal(gaps.length, 3);
      assert.ok(
        gaps.every((gap) => gap >= 8),
        label + " step gaps " + gaps,
      );
      if (width === 360 && process.env.DOWLIT_QA)
        await p.locator(".steps").screenshot({
          path: join(process.env.DOWLIT_QA, "web-install-360.png"),
        });
      if ([1440, 390].includes(width)) await photo(width);
    }
    if (filename !== "index.html") continue;
    const update = p.locator("#hall");
    assert.ok((await update.innerText()).includes(version));
    assert.ok(await p.locator("#install .upgrade").isVisible());
    assert.match(
      await p.locator("#install .upgrade").innerText(),
      /chrome:\/\/extensions/,
    );
    assert.equal(await update.locator(".highlights h3").count(), 3);
    const preview = update.locator(".hall-preview img");
    await preview.scrollIntoViewIfNeeded();
    await preview.evaluate((n) => n.decode());
    assert.equal(
      await preview.getAttribute("src"),
      await update.locator(".hall-preview").getAttribute("href"),
    );
    for (const width of [1440, 390]) {
      await p.setViewportSize({ width, height: 850 });
      if (process.env.DOWLIT_QA)
        await update.screenshot({
          path: join(process.env.DOWLIT_QA, "web-updates-" + width + ".png"),
        });
    }
    await p.setViewportSize({ width: 1300, height: 850 });
    await p.locator(".interior img").evaluate((n) => n.decode());
    assert.ok(
      (await p.locator("link[rel='stylesheet']").getAttribute("href")).match(
        /style\.css\?v=[0-9a-f]{12}$/,
      ),
    );
    assert.ok(
      (await p.locator("script[src]").getAttribute("src")).match(
        /site\.js\?v=[0-9a-f]{12}$/,
      ),
    );
    const demo = p.locator(".actions a[href='hall/index.html']");
    assert.equal(await demo.getAttribute("target"), "_blank");
    await p.setViewportSize({ width: 360, height: 760 });
    await p.locator(".menu-toggle").click();
    await p.locator("#menu").waitFor();
    await p.keyboard.press("Escape");
    await p.locator("#menu").waitFor({ state: "hidden" });
    await p.setViewportSize({ width: 844, height: 390 });
    await p.locator(".menu-toggle").click();
    await p.locator("#menu a[href='#features']").click();
    await p.locator("#menu").waitFor({ state: "hidden" });
    await p.setViewportSize({ width: 1300, height: 850 });
    await p.locator("a[href='#features']").last().click();
    const links = p.locator(".tour-nav a");
    assert.equal(await links.count(), 8);
    assert.match(
      await links.filter({ hasText: "Оптимизация" }).getAttribute("href"),
      /^tour-optimizer\.png\?v=[0-9a-f]{12}$/,
    );
    assert.equal((await links.first().innerText()).trim(), "Кабинет");
    for (const link of await links.all()) {
      await link.click();
      const img = p.locator(".cabinet-preview img");
      await img.evaluate((n) => n.decode());
      assert.ok(await img.evaluate((n) => n.naturalWidth >= 1440));
      assert.equal(
        await p.locator("#caption").innerText(),
        await link.getAttribute("data-caption"),
      );
      assert.equal(
        await img.getAttribute("alt"),
        await link.getAttribute("data-alt"),
      );
      assert.ok(
        (await img.getAttribute("src")).endsWith(
          await link.getAttribute("href"),
        ),
      );
    }
    await p.locator(".pager [data-move='1']").click();
    assert.equal(await links.first().getAttribute("aria-current"), "true");
    await links.first().focus();
    await p.keyboard.press("ArrowRight");
    await p.locator(".cabinet-preview img").evaluate((n) => n.decode());
    await photo("gallery");
    await p.locator(".cabinet-preview img").click();
    const modal = p.locator("#tour-dialog");
    await modal.waitFor();
    assert.equal(await p.locator("#tour-title").innerText(), "Плеер");
    await p.keyboard.press("ArrowRight");
    assert.equal(await p.locator("#tour-title").innerText(), "Читалка");
    await p.keyboard.press("Escape");
    await modal.waitFor({ state: "hidden" });
    await p.locator(".faq summary").first().click();
    assert.ok(await p.locator(".faq details[open] p").first().isVisible());
    await p.setViewportSize({ width: 320, height: 568 });
    const cleanup = p
      .locator(".faq details")
      .filter({ hasText: "Как навести порядок" });
    await cleanup.locator("summary").click();
    assert.match(await cleanup.innerText(), /удаляются навсегда/);
    assert.ok(
      await cleanup.locator('a[href="guide.html#optimize"]').isVisible(),
    );
    assert.ok(await cleanup.evaluate((n) => n.scrollWidth <= n.clientWidth));
    await links.last().click();
    await p.locator(".frame").click();
    assert.equal(await p.locator("#tour-title").innerText(), "3D-зал");
    await p.locator("dialog [data-move='1']").click();
    assert.equal(await p.locator("#tour-title").innerText(), "Кабинет");
    for (const link of (await links.all()).slice(1)) {
      await p.locator("dialog [data-move='1']").click();
      assert.equal(
        await p.locator("#tour-title").innerText(),
        await link.innerText(),
      );
      assert.ok(await modal.evaluate((n) => n.scrollWidth <= n.clientWidth));
      await p.locator("#tour-close").click({ trial: true });
    }
    await p.locator("#tour-close").click();
    await p.setViewportSize({ width: 1300, height: 850 });
    for (const type of ["extension", "source"]) {
      const name = "dowlit-" + type + "-" + version + ".zip";
      const [download] = await Promise.all([
        p.waitForEvent("download"),
        p
          .locator('a[href="' + name + '"]')
          .first()
          .click(),
      ]);
      assert.equal(download.suggestedFilename(), name);
      const hash = createHash("sha256")
        .update(readFileSync(await download.path()))
        .digest("hex");
      assert.equal(
        readFileSync(join(root, name + ".sha256"), "utf8").trim(),
        hash + "  " + name,
      );
    }
  }
  assert.deepEqual(errors, []);
  console.log(
    `Site: four pages at ${widths.length} widths, installation steps, eight screenshots, mobile menu, keyboard, FAQ, two local ZIPs and SHA-256 OK`,
  );
} finally {
  await browser.close();
}
