import assert from "node:assert/strict";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const root = fileURLToPath(new URL("../dist/site/", import.meta.url));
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
    assert.equal(await p.locator("html").getAttribute("lang"), "ru");
    assert.equal(await p.locator("h1").count(), 1);
    for (const width of [1440, 1024, 834, 768, 390, 320]) {
      await p.setViewportSize({ width, height: width > 900 ? 850 : 760 });
      const overflow = await p.evaluate(
        () => document.documentElement.scrollWidth - innerWidth,
      );
      assert.equal(overflow, 0, filename + " " + width + "px");
      if (filename === "index.html" && [1440, 390].includes(width))
        await photo(width);
    }
    if (filename !== "index.html") continue;
    await p.setViewportSize({ width: 1300, height: 850 });
    await p.locator(".cover.right").click();
    await p.locator("a[href='#features']").last().click();
    const links = p.locator(".tour-nav a");
    for (const link of await links.all()) {
      await link.click();
      const img = p.locator(".cabinet-preview img");
      await img.evaluate((n) => n.decode());
      assert.ok(
        (await img.getAttribute("src")).endsWith(
          await link.getAttribute("href"),
        ),
      );
    }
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
    "Site: four pages at six widths, gallery, keyboard, FAQ, two local ZIPs and SHA-256 OK",
  );
} finally {
  await browser.close();
}
