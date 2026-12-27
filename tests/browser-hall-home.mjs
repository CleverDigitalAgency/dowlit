// Exercise the packaged app offline. Only the native picker UI is replaced:
// these are real DirectoryHandles in an isolated, disposable Chrome profile.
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
const profile = mkdtempSync(join(tmpdir(), "dowlit-hall-home-"));
let ctx, p;
const errors = [];
async function start() {
  ctx = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROME_BINARY || chromium.executablePath(),
    headless: true,
    viewport: { width: 1440, height: 850 },
    args: [
      "--load-extension=" + extension,
      "--disable-extensions-except=" + extension,
      "--disable-background-networking",
      "--no-first-run",
    ],
  });
  ctx.setDefaultTimeout(15000);
  await ctx.route(/^https?:/, (r) => r.abort());
  const sw =
    ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  p = await ctx.newPage();
  p.on("pageerror", (e) => {
    console.error(e.stack);
    errors.push(e.message);
  });
  p.on("console", (m) => {
    if (m.type() === "error") console.error(m.text().slice(0, 200));
  });
  await p.goto(
    "chrome-extension://" + new URL(sw.url()).host + "/src/cabinet.html",
  );
}
async function screenshot(name) {
  if (!process.env.DOWLIT_QA) return;
  await p.waitForTimeout(430);
  await p.screenshot({ path: join(process.env.DOWLIT_QA, name + ".png") });
}
const click = (s) => p.locator(s).first().click();
const top = (s) => click('.top [data-do="' + s + '"]');
const sheet = (s) => click('dialog [data-do="' + s + '"]');
const hall = () => p.frameLocator("#hall");
const player = () => p.frameLocator("#player");
async function hallReady() {
  await p.waitForSelector("[data-section=hall] #hall:visible");
  await hall().locator("body[data-ready]").waitFor();
}
async function chooseMp3(select) {
  const options = await select.locator("option").allTextContents();
  const index = options.findIndex((t) => t.includes("MP3"));
  assert.ok(index >= 0, JSON.stringify(options));
  assert.ok(options.some((t) => t.includes("M4B")));
  assert.ok(options.some((t) => t.includes("M4A")));
  await select.selectOption({ index });
}
async function playback(isHall, playing) {
  await p.waitForFunction(
    ({ isHall, playing }) => {
      const state = document
        .querySelector("#player")
        .contentWindow.dowlitPlayer.snapshot();
      const live =
        !!document.querySelector("#hall").contentWindow.dowlitHall?.playing;
      return (
        live === (isHall && playing) && !!state.playing === (!isHall && playing)
      );
    },
    { isHall, playing },
  );
}
try {
  await start();
  await hallReady();
  assert.equal(
    await p.locator(".top [data-do=hall]").getAttribute("aria-pressed"),
    "true",
  );
  await screenshot("home-first");
  await top("player");
  await player().locator("#empty").waitFor();
  await top("hall");
  await hallReady();
  await p.evaluate(async () => {
    const fs = await navigator.storage.getDirectory();
    const lib = await fs.getDirectoryHandle("Мои книги", { create: true });
    const device = await fs.getDirectoryHandle("Ридер", { create: true });
    window.showDirectoryPicker = async ({ id }) =>
      id === "dowlit-device" ? device : lib;
    const put = async (path, data) => {
      let dir = lib;
      const parts = path.split("/"),
        name = parts.pop();
      for (const part of parts)
        dir = await dir.getDirectoryHandle(part, { create: true });
      const w = await (
        await dir.getFileHandle(name, { create: true })
      ).createWritable();
      await w.write(data);
      await w.close();
    };
    const mp3 = new Uint8Array(1700 * 417);
    for (let i = 0; i < 1700; i++) mp3.set([255, 251, 144, 0], i * 417);
    const meta = (id, title) =>
      JSON.stringify({ id, title, authors: ["Виктор Лесной"] });
    await put("Ночной поезд/book.json", meta("101", "Ночной поезд"));
    await put("Ночной поезд/mp3-128/0001.mp3", mp3);
    await put("Ночной поезд/mp3-128/0002.mp3", mp3);
    await put("Ночной поезд/mp3-128/._0001.mp3", "AppleDouble");
    await put("Ночной поезд/m4b/._Поезд.m4b", "AppleDouble");
    await put("Ночной поезд/m4b/Поезд.m4b", "bad recording");
    await put("Ночной поезд/m4a/Поезд.m4a", "another unavailable recording");
    await put("Ночной поезд/pdf/Приложение.pdf", "%PDF-1.4\n%%EOF");
    await put("Записки/book.json", meta("102", "Записки"));
    await put("Записки/txt/Записки.txt", "Встреча на станции. ".repeat(500));
    await put("Записки/txt/._Записки.txt", "AppleDouble");
    await put(
      "Записки/fb2/Записки.fb2",
      "<FictionBook><body><section><p>Встреча</p></section></body></FictionBook>",
    );
    await put("Записки/rtf/Записки.rtf", "{\\rtf1}");
  });
  await hall().locator("#top .directory").click();
  await hall()
    .locator(".hall-count")
    .filter({ hasText: /Книги · 1.*Аудио · 1/ })
    .waitFor();
  await hallReady();
  assert.equal(await hall().locator("#seek").count(), 0);
  assert.equal(
    await p.evaluate(() =>
      window.dowlitShell
        .hallSnapshot()
        .files.some((f) => f.path.includes("._")),
    ),
    false,
  );
  await screenshot("home-connected");
  await top("library");
  await p.waitForSelector("[data-section=cloud]");
  await top("player");
  const entries = player().locator("#content .entry");
  await entries.first().waitFor();
  assert.equal(await entries.count(), 1);
  assert.equal(await player().locator("#error").isVisible(), false);
  assert.equal(
    await p.evaluate(
      () =>
        document.querySelector("#player").contentWindow.dowlitPlayer.snapshot()
          .loaded,
    ),
    false,
  );
  await screenshot("home-player");
  assert.match(
    await entries.locator("select option:checked").innerText(),
    /MP3/,
  );
  await chooseMp3(entries.locator("select"));
  await entries.getByText(/Слушать/).click();
  await playback(false, true);
  await top("hall");
  await hallReady();
  const choose = () => hall().locator("[data-act=choose-audio]").click();
  await choose();
  const rows = hall().locator("#sheet .row");
  assert.equal(await rows.count(), 1);
  await rows.click();
  const card = hall().locator("#sheet .book");
  await card.locator("summary").click();
  assert.match(
    await card.locator("#variant option:checked").innerText(),
    /MP3/,
  );
  await chooseMp3(card.locator("#variant"));
  await screenshot("home-card");
  await card.locator("[data-act=send-book]").click();
  const copy = p.locator("#copy-format");
  assert.equal(await copy.locator("option").count(), 4);
  assert.match(await copy.locator("option:checked").innerText(), /MP3/);
  assert.match(await p.locator("#copy-count").innerText(), /— 2 /);
  await sheet("copy");
  await p.waitForSelector("dialog[open]", { state: "hidden" });
  assert.deepEqual(
    await p.evaluate(async () => {
      const out = await (
        await navigator.storage.getDirectory()
      ).getDirectoryHandle("Ридер");
      const files = [];
      for await (const dir of out.values())
        for await (const file of dir.values()) files.push(file.name);
      return files.sort();
    }),
    ["001.mp3", "002.mp3"],
  );
  await choose();
  await rows.click();
  // An explicitly selected invalid recording must offer another encoding.
  await card.locator("summary").click();
  const m4b = (
    await card.locator("#variant option").allTextContents()
  ).findIndex((t) => t.includes("M4B"));
  await card.locator("#variant").selectOption({ index: m4b });
  await card.locator("[data-act=open]").click();
  await card.getByRole("alert").filter({ hasText: /M4B/ }).waitFor();
  assert.match(
    await card.locator("#variant option:checked").innerText(),
    /MP3/,
  );
  await chooseMp3(card.locator("#variant"));
  await card.locator("[data-act=open]").click();
  await playback(true, true);
  await hall()
    .locator("#seek")
    .evaluate((el) => {
      el.value = "4500";
      el.dispatchEvent(new Event("input"));
    });
  await p.waitForFunction(
    () =>
      Number(
        document.querySelector("#hall").contentDocument.querySelector("#seek")
          .value,
      ) > 4000,
  );
  await hall().locator("#console [data-act=mark]").click();
  await hall().locator("#console [data-act=play]").click();
  await playback(true, false);
  await hall().locator("#console [data-act=play]").click();
  await playback(true, true);
  await top("cabinet");
  await playback(true, false);
  await p.waitForSelector(".audio .case");
  assert.equal(await p.locator(".audio .case").count(), 1);
  assert.equal(
    await p.locator(".texts .display [data-do^='item:']").count(),
    1,
  );
  await click(".audio .case");
  await p.locator("dialog .audio-format summary").click();
  assert.match(
    await p.locator("dialog .audio-format option:checked").innerText(),
    /MP3/,
  );
  await chooseMp3(p.locator("dialog .audio-format select"));
  await sheet("supplement");
  await p.getByRole("button", { name: "Открыть PDF" }).waitFor();
  await sheet("close");
  await click(".texts .display [data-do^='item:']");
  const formats = p.locator(".pick-format select");
  assert.equal(await formats.locator("option").count(), 3);
  await formats.selectOption({
    label: await formats
      .locator("option")
      .filter({ hasText: "TXT" })
      .innerText(),
  });
  await sheet("read");
  await p.waitForSelector("#reader:visible");
  await top("cabinet");
  const home = p.url().split("#")[0];
  await p.goto("about:blank");
  await p.goto(home);
  await p.waitForSelector("[data-section=cabinet] .audio .case");
  await top("hall");
  await hallReady();
  await p.goto("about:blank");
  await p.goto(home + "#home");
  await hallReady();
  await hall().locator("#seek").waitFor();
  await playback(true, false);
  await p.waitForFunction(
    () =>
      Number(
        document.querySelector("#hall").contentDocument.querySelector("#seek")
          .value,
      ) > 4000,
  );
  assert.ok(
    await p.evaluate(() =>
      Object.entries(localStorage).some(
        ([k, v]) =>
          k.startsWith("dowlit.room3d.v1.audio.") &&
          JSON.parse(v).marks.length === 1,
      ),
    ),
  );
  await screenshot("home-resume");
  assert.deepEqual(errors, []);
  console.log(
    "Home, one card per book, speaker switching, playback, seek, bookmark, transfer and resume OK",
  );
} catch (e) {
  await screenshot("home-error").catch(() => {});
  console.log(
    await p
      ?.evaluate(() =>
        ["#hall", "#player"].map((s) =>
          document
            .querySelector(s)
            .contentDocument?.body?.innerText.slice(0, 480),
        ),
      )
      .catch(() => {}),
  );
  throw e;
} finally {
  await ctx?.close();
  rmSync(profile, { recursive: true, force: true });
}
