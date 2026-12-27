// Exercise the actual MV3 CSP, renderer preference and live shelf updates in
// a disposable extension profile. No real library handles or network access.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
const extension = fileURLToPath(
  new URL("../dist/dowlit-extension/", import.meta.url),
);
const profile = mkdtempSync(join(tmpdir(), "dowlit-hall-gpu-"));
const preference = "dowlit.gallery.v1.renderer";
const errors = [];
let ctx, page;
const action = (id) => page.locator('[data-act="' + id + '"]');
const pick = () => page.locator("#hall-renderer");
const settings = async () => {
  await action("themes").click();
  await pick().waitFor();
};
async function ready() {
  await page.waitForSelector("body[data-ready]");
  assert.equal(await page.locator("body").getAttribute("data-ready"), "yes");
}
async function settle(renderer, artwork) {
  // A click schedules the first camera update on the next animation frame.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => resolve())),
  );
  await page.waitForFunction(
    ({ renderer, artwork }) => {
      const state = window.testRoom?.stats;
      return (
        state?.renderer === renderer &&
        document.body.dataset.renderer === renderer &&
        !state.pending &&
        !state.active &&
        !state.loadingArt &&
        (artwork === undefined || state.artwork === artwork) &&
        (renderer !== "webgpu" || state.glyphs > 0)
      );
    },
    { renderer, artwork },
  );
  return page.evaluate(() => window.testRoom.stats.pose);
}
async function switchTo(setting, renderer) {
  const before = await page.evaluate(() => window.testRoom.stats.pose);
  await settings();
  await pick().selectOption(setting);
  const after = await settle(renderer);
  assert.deepEqual(after, before, "Changing renderer moved the camera");
  assert.equal(
    await page.evaluate((key) => localStorage.getItem(key), preference),
    setting,
  );
  assert.match(
    await page.locator("#hall-graphics").innerText(),
    new RegExp(renderer, "i"),
  );
  await action("close").click();
}
async function screenshot(name) {
  if (process.env.DOWLIT_QA)
    await page.screenshot({ path: join(process.env.DOWLIT_QA, name + ".png") });
}

// Use the normal local file import path. One front has an actual image and
// the second must still display a typeset title alongside it.
async function importCovers(cabinet = false) {
  await page.evaluate(async (cabinet) => {
    const files = new DataTransfer();
    const title = "Туман над проливом";
    for (const name of [title, "Обсерватория"])
      files.items.add(
        new File([name + "\nШумело море."], name + ".txt", {
          type: "text/plain",
        }),
      );
    const canvas = document.createElement("canvas");
    canvas.width = 240;
    canvas.height = 320;
    const g = canvas.getContext("2d");
    g.fillStyle = "#0adbc9";
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = "#271337";
    g.font = "bold 18px Arial";
    g.fillText(title, 12, 48);
    const image = await new Promise((resolve) => canvas.toBlob(resolve));
    files.items.add(new File([image], title + ".png", { type: "image/png" }));
    if (cabinet) {
      const root = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle("На полке", { create: true });
      for (const file of files.files) {
        const handle = await root.getFileHandle(file.name, { create: true });
        const out = await handle.createWritable();
        await out.write(file);
        await out.close();
      }
      window.showDirectoryPicker = async () => root;
      return;
    }
    const input = document.querySelector("#root-input");
    input.files = files.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, cabinet);
  if (cabinet) {
    await page.locator(".welcome [data-do=pick]").click();
    await page.waitForSelector(".texts .volume");
    await page.locator(".top [data-do=view]").click();
    assert.equal(await pick().inputValue(), "auto");
    await pick().selectOption("webgl");
    await page.goto(new URL("hall/index.html#cabinet", page.url()).href);
    await ready();
    await page
      .locator("#folder-name")
      .filter({ hasText: "На полке" })
      .waitFor();
  }
  await action("covers").waitFor();
  assert.equal(await action("covers").getAttribute("aria-pressed"), "true");
}

try {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROME_BINARY || chromium.executablePath(),
    headless: true,
    viewport: { width: 1366, height: 800 },
    deviceScaleFactor: Number(process.env.DOWLIT_QA_DPR || 1),
    offline: true,
    reducedMotion: "reduce",
    args: [
      "--load-extension=" + extension,
      "--disable-extensions-except=" + extension,
      "--disable-background-networking",
      "--no-first-run",
    ],
  });
  ctx.setDefaultTimeout(30000);
  await ctx.route(/^https?:/, (route) => {
    errors.push("Unexpected request: " + route.request().url());
    return route.abort();
  });
  const sw =
    ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("download", () => errors.push("Unexpected download"));
  page.on("console", (msg) => {
    if (
      /GPUValidationError|invalid shader|Error while parsing WGSL|Content Security Policy/i.test(
        msg.text(),
      )
    )
      errors.push(msg.text().slice(0, 200));
  });
  // Keep the real GPU device so the test can trigger an actual device loss.
  await page.addInitScript(() => {
    const proto = globalThis.GPUAdapter?.prototype;
    if (!proto) return;
    const request = proto.requestDevice;
    proto.requestDevice = async function (...args) {
      const device = await request.apply(this, args);
      window.__hallDevice = device;
      return device;
    };
  });
  const base = "chrome-extension://" + new URL(sw.url()).host + "/src/";
  const hall = base + "hall/index.html#qa";
  await page.goto(hall);
  await ready();
  const canGPU = await page.evaluate(async () => {
    try {
      return !!(await navigator.gpu?.requestAdapter({
        powerPreference: "high-performance",
      }));
    } catch {
      return false;
    }
  });
  const automatic = canGPU ? "webgpu" : "webgl";
  const initial = await settle(automatic);
  assert.equal(
    await page.evaluate(() => window.testRoom.stats.quality),
    Number(process.env.DOWLIT_QA_DPR || 1),
  );
  await screenshot("hall-auto");
  // Replacing the visible cabinets must also retire their old text layers.
  await action("view:text").click();
  await settle(automatic);
  await action("case:0").click();
  const first = await settle(automatic);
  assert.ok(first.x < initial.x);
  await screenshot("hall-books");
  await action("view:audio").click();
  assert.equal((await settle(automatic)).x, initial.x);
  await action("closer").click();
  await settle(automatic);
  await switchTo("webgl", "webgl");

  await page.reload();
  await ready();
  await settle("webgl");
  assert.equal(await page.evaluate(() => !!window.__hallDevice), false);
  await settings();
  assert.equal(await pick().inputValue(), "webgl");
  // Rapidly changing one's mind while an adapter is being requested
  // must leave the final selection in charge.
  await pick().evaluate((el) => {
    for (const value of ["auto", "webgl"]) {
      el.value = value;
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  await settle("webgl");
  assert.equal(await page.locator("#gpu-stage").count(), 0);
  await action("close").click();
  await switchTo("auto", automatic);
  await settings();
  await screenshot("hall-settings");
  if (canGPU)
    assert.match(
      await page.locator("#hall-graphics").innerText(),
      /Ultra Text/,
    );
  await action("theme:jazz").click();
  await page.waitForSelector('body[data-theme="jazz"]');
  await settle(automatic);

  // If the browser reclaims an idle WebGL context, it must not disturb
  // WebGPU. Choosing WebGL before restoration should keep the list usable.
  if (
    canGPU &&
    (await page.evaluate(() => {
      const canvas = document.querySelector("#stage");
      const ext = canvas
        .getContext("webgl2")
        ?.getExtension("WEBGL_lose_context");
      if (!ext) return false;
      window.__restoreGL = () => ext.restoreContext();
      return new Promise((resolve) => {
        canvas.addEventListener("webglcontextlost", () => resolve(true), {
          once: true,
        });
        ext.loseContext();
      });
    }))
  ) {
    const pose = await settle("webgpu");
    await settings();
    await pick().selectOption("webgl");
    await page.waitForSelector('body[data-ready="list"]');
    await page.evaluate(() => window.__restoreGL());
    assert.deepEqual(await settle("webgl"), pose);
    await action("close").click();
    await switchTo("auto", "webgpu");
    console.log("Hall MV3: hidden WebGL loss and restoration OK");
  }
  await importCovers();
  await settle(automatic, 1);
  await screenshot("hall-art");
  await action("covers").click();
  assert.equal(await action("covers").getAttribute("aria-pressed"), "false");
  await settle(automatic, 0);
  await screenshot("hall-type");
  await action("covers").click();
  await settle(automatic, 1);
  assert.equal(
    await page.evaluate(() =>
      window.testRoom.sections().reduce((n, x) => n + x.count, 0),
    ),
    2,
  );
  console.log(
    "Hall MV3: " +
      automatic +
      " by default, preference, camera, theme and mixed artwork OK",
  );
  if (canGPU) {
    const pose = await settle("webgpu", 1);
    await page.evaluate(() => window.__hallDevice.destroy());
    assert.deepEqual(await settle("webgl", 1), pose);
    assert.equal(
      await page.evaluate((key) => localStorage.getItem(key), preference),
      "auto",
    );
    console.log("Hall MV3: live WebGL recovery after device loss OK");
  }

  // Exercise the separate connected-folder path through openCabinet() as well.
  await page.goto(base + "cabinet.html#cabinet");
  await importCovers(true);
  await page.waitForSelector('body[data-renderer="webgl"]');
  await settings();
  assert.equal(await pick().inputValue(), "webgl");
  await pick().selectOption("auto");
  await page.waitForSelector('body[data-renderer="' + automatic + '"]');
  await page
    .locator("#hall-graphics")
    .filter({ hasText: new RegExp(automatic, "i") })
    .waitFor();
  await action("close").click();
  await action("covers").click();
  assert.equal(await action("covers").getAttribute("aria-pressed"), "false");
  await action("covers").click();
  assert.equal(await action("covers").getAttribute("aria-pressed"), "true");
  await screenshot("hall-cabinet");
  // Change the preference in an ordinary cabinet tab with the hall open.
  const cabinet = await ctx.newPage();
  await cabinet.goto(base + "cabinet.html#cabinet");
  await cabinet.locator(".top [data-do=view]").click();
  await cabinet.locator("#hall-renderer").selectOption("webgl");
  await page.waitForSelector('body[data-renderer="webgl"]');
  await cabinet.locator("#hall-renderer").selectOption("auto");
  await page.waitForSelector('body[data-renderer="' + automatic + '"]');
  await cabinet.close();
  console.log("Hall MV3: connected folder, artwork and shared preference OK");

  if (canGPU) {
    // The API may exist while no compatible adapter is available.
    await page.goto("about:blank");
    await page.addInitScript(() => {
      if (navigator.gpu) navigator.gpu.requestAdapter = async () => null;
    });
    await page.goto(hall);
    await ready();
    await settle("webgl");
    assert.equal(await page.locator("#gpu-stage").count(), 0);
    console.log("Hall MV3: no compatible adapter, original WebGL renderer OK");
  }

  // Leave automatic mode selected. Simulate a fresh browser without WebGPU
  // and ensure the built-in WebGL renderer remains fully usable.
  await page.goto("about:blank");
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "gpu", { value: undefined }),
  );
  await page.goto(hall);
  await ready();
  assert.equal(await page.evaluate(() => !!navigator.gpu), false);
  await settle("webgl");
  await settings();
  assert.equal(await pick().inputValue(), "auto");
  assert.match(await page.locator("#hall-graphics").innerText(), /WebGL/i);
  await screenshot("hall-fallback");
  await action("close").click();
  const before = await settle("webgl");
  await action("closer").click();
  const after = await settle("webgl");
  assert.ok(after.z < before.z);
  assert.deepEqual(errors, []);
  console.log(
    "Hall MV3: automatic WebGL fallback without overwriting the preference OK",
  );
} catch (e) {
  console.error("Hall errors", errors);
  if (page && !page.isClosed()) {
    console.error(
      await page
        .evaluate(() => ({
          ready: document.body?.dataset.ready,
          stats: window.testRoom?.stats,
          graphics: document.querySelector("#hall-graphics")?.innerText,
        }))
        .catch(String),
    );
    await screenshot("hall-renderer-error").catch(() => {});
  }
  throw e;
} finally {
  await ctx?.close();
  rmSync(profile, { recursive: true, force: true });
}
