// Exercise both entry points of the packaged editor in a disposable profile.
// Only the picker is replaced. Reads and writes use Chrome's private filesystem.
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
const profile = mkdtempSync(join(tmpdir(), "dowlit-audio-batch-"));
const originals = ["1 Intro.mp3", "2 Winter.mp3", "10 End.mp3"];
const destinations = ["001 — Intro.mp3", "002 — Winter.mp3", "003 — End.mp3"];
const paths = (names) => names.map((name) => "Роман/" + name);
const mask = "{n:03} — {chapter}.{ext}";
const failures = [];
let ctx, page;

async function seed() {
  await page.evaluate(async (names) => {
    const { writeMetadata } = await import("./metadata.js");
    const root = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle("Тестовая коллекция", { create: true });
    const folder = await root.getDirectoryHandle("Роман", { create: true });
    const write = async (name, content) => {
      const stream = await (
        await folder.getFileHandle(name, { create: true })
      ).createWritable();
      await stream.write(content);
      await stream.close();
    };
    // Put 10 ahead of 2. Different durations identify each audio payload.
    for (const i of [0, 2, 1]) {
      const frames = new Uint8Array((60 + i) * 417);
      for (let offset = 0; offset < frames.length; offset += 417)
        frames.set([255, 251, 144, 0], offset);
      await write(
        names[i],
        await writeMetadata(
          frames,
          { comment: "Заметка " + i },
          { filename: names[i] },
        ),
      );
    }
    await write("book.json", JSON.stringify({ narrators: ["Ольга Петрова"] }));
    await write("Заметки.txt", "Сохранить без изменений.");
    window.showDirectoryPicker = async () => root;
  }, originals);
}

async function snapshot() {
  return page.evaluate(async () => {
    const { parseMp3 } = await import("./metadata-id3.js");
    const root = await (
      await navigator.storage.getDirectory()
    ).getDirectoryHandle("Тестовая коллекция");
    const hash = async (file) =>
      Array.from(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", await file.arrayBuffer()),
        ),
      );
    const inspect = async (dir) => {
      const files = {};
      const folder = await dir.getDirectoryHandle("Роман");
      for await (const [name, entry] of folder.entries()) {
        const file = await entry.getFile();
        if (name.endsWith(".mp3")) {
          const { fields, end } = await parseMp3(file);
          files[name] = {
            digest: await hash(file),
            audio: await hash(file.slice(end)),
            fields,
          };
        } else files[name] = await file.text();
      }
      return files;
    };
    const backups = [];
    for await (const [name, entry] of root.entries()) {
      if (name !== ".dowlit-backups") continue;
      for await (const operation of entry.values()) {
        backups.push(
          await inspect(await operation.getDirectoryHandle("originals")),
        );
      }
    }
    return { files: await inspect(root), backups };
  });
}

async function expectRows(dialog, names) {
  const rows = dialog.locator(".ab-row");
  await rows.nth(names.length - 1).waitFor();
  assert.deepEqual(
    await rows.evaluateAll((items) => items.map((row) => row.dataset.from)),
    paths(names),
  );
}
async function openFromFiles() {
  await page.locator('[data-view="list"]').click();
  await page.locator("#local-files .local-file-row").nth(3).waitFor();
  await page.locator('.kind-tabs [data-kind="audio"]').click();
  await page.locator("#select-all-local").check();
  await page.locator("#audio-batch").click();
  const dialog = page.locator("#audio-batch-dialog");
  await dialog.waitFor();
  return dialog;
}

try {
  ctx = await chromium.launchPersistentContext(profile, {
    headless: true,
    executablePath: process.env.CHROME_BINARY || chromium.executablePath(),
    args: [
      "--load-extension=" + extension,
      "--disable-extensions-except=" + extension,
      "--disable-background-networking",
      "--no-first-run",
    ],
  });
  ctx.setDefaultTimeout(8000);
  await ctx.route(/^https?:/, (route) => {
    failures.push("Unexpected network request");
    return route.abort();
  });
  const worker =
    ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  const src = "chrome-extension://" + new URL(worker.url()).host + "/src/";
  page = await ctx.newPage();
  page.on("pageerror", (e) => failures.push(e.message));
  await page.goto(src + "cabinet.html#cabinet");
  await seed();
  const before = await snapshot();
  assert.equal(before.backups.length, 0);
  await page.locator(".welcome [data-do=pick]").click();
  await page.locator(".audio .case").first().click();
  await page.locator("dialog [data-do=audioBatch]").click();
  const fromBook = page.frameLocator("#files").locator("#audio-batch-dialog");
  await expectRows(fromBook, originals);
  await fromBook.locator("#ab-jump [data-jump=tags]").click();
  await fromBook.locator("#ab-credit").click();
  assert.equal(
    await fromBook.locator("#ab-narrator").inputValue(),
    "{narrator}",
  );
  await fromBook.locator("#ab-mask").fill("{narrator} — " + mask);
  assert.match(
    await fromBook.locator(".ab-target").first().innerText(),
    /Ольга Петрова/,
  );
  await fromBook.locator("#ab-review").click();
  await fromBook.locator("#ab-back").click();
  await fromBook.locator("#ab-close").click();
  await fromBook.waitFor({ state: "hidden" });
  assert.deepEqual(await snapshot(), before);
  console.log(
    "Audio batch: book selection, natural track order, review and cancellation OK",
  );

  await page.goto(src + "local.html");
  const dialog = await openFromFiles();
  await expectRows(dialog, originals);
  await dialog.locator("#ab-close").click();
  await dialog.waitFor({ state: "hidden" });
  // Apply the actual rename and tag write from the book row.
  await page.locator('[data-view="books"]').click();
  await page.locator("#local-files .local-book-edit").click();
  await expectRows(dialog, originals);
  await dialog.locator("#ab-order").selectOption("name");
  await dialog.locator("#ab-rename").check();
  await dialog.locator("#ab-mask").fill("Одинаковое имя.{ext}");
  await dialog
    .locator(".ab-target")
    .filter({ hasText: "Одинаковое имя.mp3" })
    .nth(2)
    .waitFor();
  await dialog.locator("#ab-review:disabled").waitFor();
  assert.deepEqual(await snapshot(), before);
  await dialog.locator("#ab-mask").fill(mask);
  await dialog.locator("#ab-start").fill("5");
  await dialog.locator("#ab-step").fill("2");
  await dialog.locator("#ab-digits").selectOption("3");
  await dialog
    .locator(".ab-target")
    .filter({ hasText: "009 — End.mp3" })
    .waitFor();
  assert.deepEqual(
    await dialog.locator(".ab-target").allTextContents(),
    paths(["005 — Intro.mp3", "007 — Winter.mp3", "009 — End.mp3"]),
  );
  await dialog.locator("#ab-start").fill("1");
  await dialog.locator("#ab-step").fill("1");
  await dialog.locator("#ab-track").selectOption("number");
  await dialog.locator("#ab-jump [data-jump=tags]").click();
  await dialog.locator("#ab-narrator").fill("Артём Чтецов");
  await dialog.locator("#ab-album").fill("Зимние рассказы");
  await dialog.locator("#ab-title").fill("Глава {n:03}");
  await dialog.locator("#ab-artist").fill("Анна Снежная");
  await dialog
    .locator(".ab-target")
    .filter({ hasText: "003 — End.mp3" })
    .waitFor();
  assert.deepEqual(
    await dialog.locator(".ab-target").allTextContents(),
    paths(destinations),
  );
  if (process.env.DOWLIT_QA)
    await page.screenshot({
      path: join(process.env.DOWLIT_QA, "audio-batch.png"),
    });
  await dialog.locator("#ab-review").click();
  await dialog.locator("#ab-apply").waitFor();
  assert.deepEqual(await snapshot(), before);
  await dialog.locator("#ab-apply").click();
  await page.locator("#result-dialog").waitFor();
  assert.equal(await page.locator("#result-list .error").count(), 0);

  const after = await snapshot();
  const { "Заметки.txt": note, "book.json": card, ...mp3 } = before.files;
  assert.deepEqual(after.backups, [mp3]);
  assert.equal(after.files["Заметки.txt"], note);
  assert.equal(after.files["book.json"], card);
  assert.deepEqual(
    Object.keys(after.files).sort(),
    [...destinations, "Заметки.txt", "book.json"].sort(),
  );
  for (const [i, name] of destinations.entries()) {
    const { fields, audio } = after.files[name];
    assert.equal(fields.track, String(i + 1).padStart(3, "0"));
    assert.equal(fields.album, "Зимние рассказы");
    assert.equal(fields.title, "Глава 00" + (i + 1));
    assert.equal(fields.artist, "Анна Снежная");
    assert.equal(fields.narrator, "Артём Чтецов");
    assert.equal(fields.comment, "Заметка " + i);
    assert.deepEqual(audio, before.files[originals[i]].audio);
  }
  console.log(
    "Audio batch: duplicate names blocked, numbering, tags, original audio, backups and unrelated file OK",
  );
  await page.locator("#result-dialog .button-primary").click();
  await page.reload();
  const reopened = await openFromFiles();
  await expectRows(reopened, destinations);
  await reopened.locator("#ab-close").click();
  assert.deepEqual(await snapshot(), after);
  const query = page.locator("#local-search");
  await query.fill("аРТЕМ Чтецов зимние");
  const tracks = page.locator("#local-files .local-file-row");
  await tracks.nth(2).waitFor();
  assert.match(await tracks.first().innerText(), /Артём Чтецов/);
  await query.fill("Ольга Петрова");
  await tracks.first().waitFor({ state: "hidden" });
  await query.fill("артем глава 002");
  await tracks.first().waitFor();
  assert.equal(await tracks.count(), 1);
  await page.goto(src + "cabinet.html#cabinet");
  await page.locator(".audio .case").first().waitFor();
  await page.locator("[data-do=search]").first().click();
  const voices = page.locator("#shelf-narrator");
  await voices.selectOption("Артём Чтецов");
  await page.locator(".q input").fill("рассказы аРТЕМ");
  const hit = page.locator(".hits .option");
  await hit.first().click();
  assert.match(await page.locator("dialog .pair").innerText(), /Артём Чтецов/);
  await page.keyboard.press("Escape");
  await voices.waitFor();
  assert.equal(await voices.inputValue(), "Артём Чтецов");
  console.log(
    "Audio batch: narrator search, single track, book card and restored filter OK",
  );
  assert.deepEqual(failures, []);
  console.log("Audio batch: reopened edited files in a fresh view, offline OK");
} finally {
  await ctx?.close();
  rmSync(profile, { recursive: true, force: true });
}
