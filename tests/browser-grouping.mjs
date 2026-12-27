// Run against the packaged extension, with real OPFS handles in a clean profile.
// No LitRes account, network traffic, picker dialogs or user files involved.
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
const profile = mkdtempSync(join(tmpdir(), "dowlit-grouping-"));
const errors = [];
let ctx;
try {
  ctx = await chromium.launchPersistentContext(profile, {
    headless: true,
    viewport: { width: 1280, height: 720 },
    executablePath: process.env.CHROME_BINARY || chromium.executablePath(),
    args: [
      "--load-extension=" + extension,
      "--disable-extensions-except=" + extension,
      "--disable-background-networking",
      "--no-first-run",
    ],
  });
  ctx.setDefaultTimeout(10000);
  await ctx.route(/^https?:/, (route) => route.abort());
  const worker =
    ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(
    "chrome-extension://" + new URL(worker.url()).host + "/src/cabinet.html#cabinet",
  );
  await page.evaluate(async () => {
    const root = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle("Записи", { create: true });
    for (const n of [1, 2, 3]) {
      const dir = await root.getDirectoryHandle(n === 3 ? "Финал" : "Начало", {
        create: true,
      });
      const audio = new Uint8Array((400 + n) * 417);
      for (let offset = 0; offset < audio.length; offset += 417)
        audio.set([255, 251, 144, 0], offset);
      const stream = await (
        await dir.getFileHandle(n + ".mp3", { create: true })
      ).createWritable();
      await stream.write(audio);
      await stream.close();
    }
    window.showDirectoryPicker = async () => root;
  });
  await page.locator(".welcome [data-do=pick]").click();
  await page.locator(".audio .case").nth(1).waitFor();
  const current = await page.evaluate(async () => {
    const { listEditions, saveProgress } = await import("./audio-catalog.js");
    const edition = (await listEditions()).find((e) => e.tracks.length === 2);
    const trackId = edition.tracks[0].id,
      now = Date.now();
    await saveProgress(edition, {
      trackId,
      position: 3,
      updatedAt: now,
      bookmarks: [
        { id: "b", trackId, position: 1, note: "Важно", createdAt: now },
      ],
      history: [
        {
          id: "h",
          startedAt: now,
          endedAt: now,
          events: [{ kind: "listen", trackId, from: 0, to: 3 }],
        },
      ],
    });
    return trackId;
  });
  const editor = page.frameLocator("#files");
  await page.locator(".top [data-do=files]").click();
  await editor.locator('[data-view="list"]').click();
  await editor.locator("#local-files .local-file-row").nth(2).waitFor();
  await editor.locator("#select-all-local").check();
  const dialog = editor.locator("#audio-groups-dialog");
  const open = async () => {
    await editor.locator("#audio-groups").click();
    await dialog.waitFor();
    assert.equal(await dialog.locator("#ag-list label").count(), 3);
  };
  const apply = async () => {
    await dialog.locator("#ag-apply").click();
    await dialog.waitFor({ state: "hidden" });
  };
  const books = () =>
    page.evaluate(async () =>
      (await import("./audio-catalog.js")).listEditions(),
    );
  const verify = (book) => {
    assert.equal(book.progress.trackId, current);
    assert.equal(book.progress.position, 3);
    assert.equal(book.progress.bookmarks[0].note, "Важно");
    assert.equal(book.progress.history[0].events[0].trackId, current);
  };
  await open();
  assert.ok(await dialog.locator("#ag-all").isChecked());
  await dialog.locator("#ag-search").fill("Финал");
  assert.equal(await dialog.locator("#ag-list label").count(), 1);
  await dialog.locator("#ag-search").clear();
  await dialog.locator("#ag-title").fill("Три главы");
  if (process.env.DOWLIT_QA)
    await page.screenshot({
      path: join(process.env.DOWLIT_QA, "grouping.png"),
    });
  await apply();
  const merged = await books();
  assert.equal(merged.length, 1);
  assert.equal(merged[0].title, "Три главы");
  verify(merged[0]);
  // Move directly on disk, without telling Dowlit about the new location.
  await page.evaluate(async () => {
    const root = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle("Записи");
    const dir = await root.getDirectoryHandle("Начало");
    await (await dir.getFileHandle("1.mp3")).move("9.mp3");
  });
  await editor
    .getByText("9.mp3", { exact: false })
    .first()
    .waitFor({ timeout: 18000 });
  const moved = (await books())[0];
  assert.equal(moved.id, merged[0].id);
  assert.equal(moved.tracks[0].path, "Начало/9.mp3");
  verify(moved);
  await open();
  await dialog.locator("#ag-all").check();
  await dialog.locator('[value="folders"]').check();
  assert.equal(await dialog.locator("#ag-preview > div").count(), 2);
  await dialog.locator('[value="files"]').check();
  await apply();
  const separated = await books();
  assert.equal(separated.length, 3);
  verify(separated.find((e) => e.tracks[0].id === current));
  assert.deepEqual(errors, []);
  console.log(
    "Offline grouping, automatic rename detection, position, bookmark and history transfer OK",
  );
} finally {
  await ctx?.close();
  rmSync(profile, { recursive: true, force: true });
}
