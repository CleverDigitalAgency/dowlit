// Optional integration check with a disposable Chrome profile and synthetic files.
// Run after npm run build, using the same Chrome/Playwright settings as browser-player.mjs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const profile = mkdtempSync(join(tmpdir(), "dowlit-reader-"));
const extension = fileURLToPath(
  new URL("../dist/dowlit-extension/", import.meta.url),
);
let browser;
try {
  browser = await chromium.launchPersistentContext(profile, {
    headless: true,
    executablePath: process.env.CHROME_BINARY || chromium.executablePath(),
    args: [
      "--disable-extensions-except=" + extension,
      "--load-extension=" + extension,
      "--disable-background-networking",
    ],
  });
  const failures = [];
  await browser.route(/^https?:/, (r) => {
    failures.push("Unexpected network request");
    return r.abort();
  });
  const worker =
    browser.serviceWorkers()[0] ||
    (await browser.waitForEvent("serviceworker"));
  const src = "chrome-extension://" + new URL(worker.url()).host + "/src/";
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  page.on("pageerror", (error) => failures.push(error.message));
  await page.goto(src + "popup.html");
  // Both EPUB spine order and text extraction are tested. The reader should never
  // attach the scripted nodes or interpret ebook styles and external resources.
  await page.evaluate(async () => {
    const { db } = await import("./db.js"),
      { writeBookZip } = await import("./metadata-zip.js"),
      { zipSync } = await import("./vendor/fflate.js");
    const storage = await navigator.storage.getDirectory();
    const handle = await storage.getDirectoryHandle("books", { create: true });
    const put = async (name, data) => {
      const file = await handle.getFileHandle(name, { create: true });
      const stream = await file.createWritable();
      await stream.write(data);
      await stream.close();
    };
    const text = (x) => new TextEncoder().encode(x);
    const repeated = "<p>На краю деревни стоял пустой дом.</p>".repeat(450);
    await put(
      "demo.epub",
      writeBookZip({
        "META-INF/container.xml": text(
          '<container><rootfile full-path="OPS/content.opf"/></container>',
        ),
        "OPS/content.opf": text(
          '<package><metadata><title>Лес</title></metadata><manifest><item id="last" href="end.xhtml"/><item id="first" href="start.xhtml"/></manifest><spine><itemref idref="first"/><itemref idref="last"/></spine></package>',
        ),
        "OPS/end.xhtml": text(
          "<html><body><h2>Конец</h2>" + repeated + "</body></html>",
        ),
        "OPS/start.xhtml": text(
          '<html xmlns="http://www.w3.org/1999/xhtml"><body><h1>Начало</h1><script>window.attack=1</script><img src="https://example.invalid/x"/><style>p{display:none}</style>' +
            repeated +
            "</body></html>",
        ),
      }),
    );
    await put(
      "demo.fb2.zip",
      zipSync({
        "book.fb2": text(
          "<FictionBook><body><section><title><p>Озеро</p></title>" +
            repeated +
            "</section></body></FictionBook>",
        ),
      }),
    );
    await db.put("meta", {
      key: "library-root:test",
      rootId: "test",
      handle,
      name: handle.name,
    });
    await db.put("meta", {
      key: "audio-config:test",
      rootId: "test",
      libraryId: crypto.randomUUID(),
      options: { portable: true, history: true },
    });
    const frame = document.createElement("iframe");
    frame.id = "test";
    frame.width = "750";
    frame.height = "530";
    frame.src = "reader.html?root=test&file=demo.epub";
    document.body.replaceChildren(frame);
  });
  const frame = page.frameLocator("#test"),
    view = frame.locator("#viewport");
  await frame.locator("#pages").waitFor();
  assert.deepEqual(await frame.locator("#pages h2").allTextContents(), [
    "Начало",
    "Конец",
  ]);
  assert.equal(
    await frame.locator("#pages script, #pages img, #pages style").count(),
    0,
  );
  assert.equal(
    await frame
      .locator("#pages")
      .evaluate((node) => node.textContent.includes("window.attack")),
    false,
  );
  await view.evaluate((v) => (v.scrollTop = 2500));
  await frame.locator("#bookmark").click();
  await page.evaluate(() =>
    document.querySelector("#test").contentWindow.dowlitReader.flush(),
  );
  await page.evaluate(async () => {
    const f = document.querySelector("#test");
    f.hidden = true;
    f.width = "0";
    f.height = "0";
    await f.contentWindow.dowlitReader.flush();
    f.width = "750";
    f.height = "530";
    f.hidden = false;
  });
  await view.evaluate(
    (el) =>
      new Promise((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => resolve(el.scrollTop)),
        ),
      ),
  );
  assert.equal(await view.evaluate((el) => el.scrollTop), 2500);
  await page.evaluate(async () => {
    const f = document.querySelector("#test");
    const { db } = await import("./db.js");
    await f.contentWindow.dowlitReader.flush();
    f.remove();
    await db.delete("meta", "reading:test:demo.epub");
    const storage = await navigator.storage.getDirectory(),
      dir = await (
        await (
          await storage.getDirectoryHandle("books")
        ).getDirectoryHandle(".dowlit")
      ).getDirectoryHandle("reading");
    let snapshot;
    for await (const file of dir.values())
      snapshot = JSON.parse(await (await file.getFile()).text());
    if (snapshot?.bookmarks.length !== 1 || snapshot.history.length !== 1)
      throw new Error("Missing portable record");
  });
  // Compare the restored pixel position at the same viewport size. On a
  // wider screen the same paragraph should still carry the bookmark.
  await page.setViewportSize({ width: 750, height: 530 });
  await page.goto(src + "reader.html?root=test&file=demo.epub");
  await page.locator("#pages").waitFor();
  assert.equal(
    await page.locator("#viewport").evaluate((v) => v.scrollTop),
    2500,
  );
  assert.equal(
    await page.locator("#bookmark").getAttribute("aria-pressed"),
    "true",
  );
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  assert.equal(
    await page.locator("#bookmark").getAttribute("aria-pressed"),
    "true",
  );
  await page.locator("#viewport").focus();
  const start = await page.locator("#viewport").evaluate((n) => n.scrollTop);
  await page.keyboard.press("PageDown");
  const moved = await page.locator("#viewport").evaluate(
    (n, from) => ({
      distance: n.scrollTop - from,
      page: n.clientHeight,
      line: parseFloat(
        getComputedStyle(document.getElementById("pages")).lineHeight,
      ),
    }),
    start,
  );
  assert.ok(
    moved.distance > 0 && moved.distance <= moved.page - moved.line + 1,
  );
  await page.keyboard.press("t");
  await page.locator("#drawer").waitFor();
  await page.keyboard.press("Escape");
  await page.locator("#drawer").waitFor({ state: "hidden" });
  await page
    .locator("#viewport")
    .evaluate((n) => (n.scrollTop = n.scrollHeight));
  await page.keyboard.press("b");
  await page.locator('#bookmark[aria-pressed="true"]').waitFor();
  await page.locator("#type").click();
  await page.locator("#inc").click();
  await page.locator("#sans").click();
  await page.keyboard.press("Escape");
  // An action can arrive before ResizeObserver has processed the new width.
  const rapid = await page.evaluate(() => {
    const view = document.querySelector("#viewport"),
      mark = document.querySelector("#bookmark");
    const toggle = (width) => {
      view.style.width = width;
      mark.click();
      return [
        mark.getAttribute("aria-pressed"),
        document.querySelector("#bar").value,
      ];
    };
    return [toggle("230px"), toggle("")];
  });
  assert.deepEqual(rapid, [
    ["false", 1],
    ["true", 1],
  ]);
  await page.setViewportSize({ width: 320, height: 390 });
  await page.waitForFunction(() => document.querySelector("#bar").value === 1);
  assert.equal(
    await page.locator("#bookmark").getAttribute("aria-pressed"),
    "true",
  );
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await page.keyboard.press("b");
  await page.locator('#bookmark[aria-pressed="false"]').waitFor();
  await page.goto(src + "reader.html?root=test&file=demo.fb2.zip");
  await page.locator("#pages").waitFor();
  assert.equal(await page.locator("#pages h2").first().textContent(), "Озеро");
  assert.deepEqual(failures, []);
  console.log(
    "Reader: EPUB order, inert text, iframe position, portable bookmark, FB2 ZIP and offline checks passed.",
  );
} finally {
  await browser?.close();
  rmSync(profile, { recursive: true, force: true });
}
