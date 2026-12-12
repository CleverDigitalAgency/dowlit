// Offline Chrome smoke test. Use the packaged extension, real OPFS handles and
// DataTransfer. Replace only the native directory picker in a disposable profile.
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
const profile = mkdtempSync(join(tmpdir(), "dowlit-import-"));
const errors = [];
let ctx, p;
async function screenshot(name) {
  if (!process.env.DOWLIT_QA) return;
  await p.waitForTimeout(230);
  await p.screenshot({ path: join(process.env.DOWLIT_QA, name + ".png") });
}
async function openImport() {
  await p.locator(".top [data-do=import]").click();
  await p.waitForSelector("#import-dialog");
}
async function commit() {
  await p.locator("#import-start").click();
  await p.waitForSelector("#import-dialog", { state: "detached" });
}
async function read(path) {
  return p.evaluate(async (name) => {
    const parts = name.split("/"),
      file = parts.pop();
    let dir = await navigator.storage.getDirectory();
    for (const part of parts) dir = await dir.getDirectoryHandle(part);
    return (await (await dir.getFileHandle(file)).getFile()).text();
  }, path);
}
try {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROME_BINARY || chromium.executablePath(),
    headless: true,
    viewport: { width: 1280, height: 700 },
    args: [
      "--load-extension=" + extension,
      "--disable-extensions-except=" + extension,
      "--disable-background-networking",
      "--no-first-run",
    ],
  });
  ctx.setDefaultTimeout(9000);
  await ctx.route(/^https?:/, (route) => route.abort());
  const worker =
    ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  p = await ctx.newPage();
  p.on("pageerror", (e) => errors.push(e.message));
  await p.goto(
    "chrome-extension://" + new URL(worker.url()).host + "/src/cabinet.html",
  );
  await p.evaluate(async () => {
    const fs = await navigator.storage.getDirectory();
    const create = async (dir, name) =>
      dir.getDirectoryHandle(name, { create: true });
    const put = async (dir, name, data) => {
      const stream = await (
        await dir.getFileHandle(name, { create: true })
      ).createWritable();
      await stream.write(data);
      await stream.close();
    };
    const library = await create(fs, "Полки"),
      source = await create(fs, "Новые");
    await put(library, "Первая.txt", "Старая книга");
    await put(await create(source, "Рассказы"), "Лес.txt", "Шумел лес");
    await put(await create(source, ".dowlit"), "secret.txt", "Служебный файл");
    await put(source, "scripts.js", "ignored");
    window.showDirectoryPicker = async ({ id }) =>
      id === "dowlit-import" ? source : library;
  });
  await p.locator(".welcome [data-do=pick]").click();
  await p.waitForSelector(".texts .volume");
  await openImport();
  assert.equal(await p.isChecked("#import-auto"), false);
  await p.locator("#import-files").setInputFiles([
    {
      name: "Первая.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Новая книга"),
    },
    {
      name: "Другая.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Старая книга"),
    },
  ]);
  await p.waitForSelector("#import-start:enabled");
  const plan = await p.innerText("#import-plan");
  assert.match(plan, /Первая \(2\)\.txt/);
  assert.match(plan, /Совпадает с «Первая\.txt»/);
  assert.equal(await p.locator("#import-plan :checked").count(), 1);
  await screenshot("room-import-conflicts");
  for (const [width, height] of [
    [420, 620],
    [1280, 520],
    [1280, 700],
  ]) {
    await p.setViewportSize({ width, height });
    if (width === 420) await screenshot("room-import-narrow");
    const usable = await p.locator("#import-dialog").evaluate((dialog) => {
      const button = dialog
        .querySelector("#import-start")
        .getBoundingClientRect();
      const panel = dialog.querySelector(".content");
      const first = dialog.querySelector(".import-row").getBoundingClientRect();
      return (
        button.bottom <= window.innerHeight &&
        button.top >= 0 &&
        first.bottom <= panel.getBoundingClientRect().bottom + 1 &&
        panel.scrollWidth <= panel.clientWidth + 1
      );
    });
    assert.ok(
      usable,
      "Visible preview and import button without horizontal overflow at " +
        width +
        "×" +
        height,
    );
  }
  await p.check("#import-include-duplicates");
  await p.waitForSelector("#import-start:enabled");
  assert.equal(await p.locator("#import-plan :checked").count(), 2);
  await p.uncheck("#import-include-duplicates");
  await p.waitForSelector("#import-start:enabled");
  assert.equal(await p.locator("#import-plan :checked").count(), 1);
  await commit();
  assert.equal(await read("Полки/Первая.txt"), "Старая книга");
  assert.equal(await read("Полки/Первая (2).txt"), "Новая книга");

  await openImport();
  await p.locator("#import-directory").click();
  await p.waitForSelector("#import-start:enabled");
  assert.equal(await p.locator(".import-row").count(), 1);
  assert.ok(await p.locator("#import-duplicates").isHidden());
  assert.match(await p.innerText("#import-plan"), /Новые\/Рассказы\/Лес.txt/);
  await commit();
  assert.equal(await read("Новые/Рассказы/Лес.txt"), "Шумел лес");
  assert.equal(await read("Полки/Новые/Рассказы/Лес.txt"), "Шумел лес");

  await p.evaluate(() => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(["Звёзды"], "О звёздах.txt"));
    const target = document.querySelector(".stage");
    for (const type of ["dragenter", "dragover", "drop"])
      target.dispatchEvent(
        new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer }),
      );
    dataTransfer.clearData();
  });
  await p.waitForSelector("#import-start:enabled");
  await p.fill("#import-mask", "../{filename}");
  await p.waitForSelector("#import-message");
  assert.ok(await p.isDisabled("#import-start"));
  await p.fill("#import-mask", "{ext}/{filename}");
  await p.waitForSelector("#import-start:enabled");
  assert.match(await p.innerText("#import-plan"), /txt\/О звёздах.txt/);
  await screenshot("room-import-mask");
  await commit();
  assert.equal(await read("Полки/txt/О звёздах.txt"), "Звёзды");

  await openImport();
  assert.equal(await p.inputValue("#import-mask"), "");
  await p.fill("#import-mask", "Собрание/{filename}");
  await p.check("#import-auto");
  await p.locator("#import-save").click();
  await p.waitForSelector("#import-save:disabled");
  await p.locator("#import-close").click();
  await p.reload();
  await p.waitForSelector(".texts .volume");
  await openImport();
  assert.equal(await p.inputValue("#import-mask"), "Собрание/{filename}");
  assert.ok(await p.isChecked("#import-auto"));
  await p.locator("#import-close").click();
  await p.evaluate(async () => {
    const root = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle("Полки");
    const stream = await (
      await root.getFileHandle("Из папки.txt", { create: true })
    ).createWritable();
    await stream.write("Только на диске");
    await stream.close();
  });
  // No refresh. Wait for the watcher to notice a completed external copy and
  // move only this new file through the normal rename + backup mechanism.
  await p.waitForFunction(
    async () => {
      const root = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle("Полки");
      try {
        const dir = await root.getDirectoryHandle("Собрание");
        const file = await (await dir.getFileHandle("Из папки.txt")).getFile();
        if ((await file.text()) !== "Только на диске") return false;
      } catch {
        return false;
      }
      return root.getFileHandle("Из папки.txt").then(
        () => false,
        (error) => error.name === "NotFoundError",
      );
    },
    null,
    { timeout: 15000 },
  );
  assert.equal(await read("Полки/Первая.txt"), "Старая книга");
  await openImport();
  await p.uncheck("#import-auto");
  await p.locator("#import-save").click();
  await p.locator("#import-close").click();
  await openImport();
  assert.equal(await p.isChecked("#import-auto"), false);
  await p.locator("#import-close").click();
  assert.deepEqual(errors, []);
  console.log(
    "Import files, directory, reserved names, duplicates, drag/drop, masks and opt-in automatic filing OK",
  );
} catch (error) {
  console.log(
    errors,
    await p
      ?.locator("body")
      .innerText({ timeout: 1000 })
      .then((s) => s.slice(-650))
      .catch(() => ""),
  );
  await screenshot("room-import-error").catch(() => {});
  throw error;
} finally {
  await ctx?.close();
  rmSync(profile, { recursive: true, force: true });
}
