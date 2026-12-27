// Optional integration test. Uses only synthetic data in disposable profiles.
import { tmpdir } from "node:os";
import { join } from "node:path";
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE || "playwright"
);
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const root = mkdtempSync(join(tmpdir(), "dowlit-qa-")) + "/";
const extension = fileURLToPath(
  new URL("../dist/dowlit-extension/", import.meta.url),
);
const errors = [],
  profiles = [],
  checks = [];
function ok(x) {
  checks.push(x);
  console.log(x);
}
async function browser() {
  const profile = mkdtempSync(root + "chrome-player-");
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath: process.env.CHROME_BINARY || chromium.executablePath(),
    headless: true,
    viewport: { width: 1430, height: 960 },
    args: [
      "--disable-extensions-except=" + extension,
      "--load-extension=" + extension,
      "--disable-background-networking",
      "--no-first-run",
    ],
  });
  profiles.push([ctx, profile]);
  ctx.setDefaultTimeout(6200);
  ctx.on("page", (p) =>
    p.on("pageerror", (e) => {
      errors.push(e.message);
      console.log("JS error", e.message);
    }),
  );
  await ctx.route(/^https?:/, (r) => r.abort());
  const worker =
    ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker"));
  const url = "chrome-extension://" + new URL(worker.url()).host + "/src/";
  const p = await ctx.newPage();
  await p.goto(url + "local.html");
  return { ctx, url, p };
}
async function add(p, copy) {
  await p.evaluate(async (copy) => {
    const storage = await navigator.storage.getDirectory();
    const root = await storage.getDirectoryHandle(copy ? "Архив" : "Книги", {
      create: true,
    });
    const put = async (path, data) => {
      let dir = root;
      const parts = path.split("/"),
        name = parts.pop();
      for (const part of parts)
        dir = await dir.getDirectoryHandle(part, { create: true });
      const stream = await (
        await dir.getFileHandle(name, { create: true })
      ).createWritable();
      await stream.write(data);
      await stream.close();
    };
    if (copy) {
      for (const [path, b64] of copy)
        await put(
          path,
          Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)),
        );
    } else {
      const mp3 = (n) => {
        const out = new Uint8Array(n * 417);
        for (let i = 0; i < n; i++) out.set([255, 251, 144, 0], 417 * i);
        return out;
      };
      for (const [i, title, author] of [
        [1, "За пределами карты", "Алексей Лунин"],
        [2, "Время для себя", "Елена Северина"],
      ]) {
        await put(
          i + "/book.json",
          JSON.stringify({ id: String(i + 100), title, authors: [author] }),
        );
        await put(i + "/01 Начало.mp3", mp3(4000 + i));
        if (i === 1) await put(i + "/02 Тихая гавань.mp3", mp3(2800));
        const canvas = document.createElement("canvas");
        canvas.width = 400;
        canvas.height = 520;
        const c = canvas.getContext("2d");
        c.fillStyle = "#aecfc4";
        c.fillRect(0, 0, 400, 520);
        c.fillStyle = "#ffee9c";
        c.beginPath();
        c.arc(265, 270, 68, 0, 7);
        c.fill();
        for (let j = 0; j < 3; j++) {
          c.fillStyle = ["#75a4a2", "#517581", "#234253"][j];
          c.beginPath();
          c.moveTo(0, 350 + j * 53);
          c.lineTo(170 - j * 54, 250 + j * 75);
          c.lineTo(300, 365 + j * 40);
          c.lineTo(400, 280 + j * 63);
          c.lineTo(400, 520);
          c.lineTo(0, 520);
          c.fill();
        }
        c.fillStyle = "#163630";
        c.font = "38px Georgia";
        c.fillText(title, 28, 115, 340);
        c.font = "18px Arial";
        c.fillText(author.toUpperCase(), 30, 50);
        await put(
          i + "/cover.jpg",
          await new Promise((r) => canvas.toBlob(r, "image/jpeg")),
        );
      }
    }
    window.showDirectoryPicker = async () => root;
    window.qaFolder = root;
  }, copy);
  await p.locator("#choose-destination").click();
  // Tracks are rendered only after the book is opened in the Files view.
  const books = p.locator("#local-files .local-book-toggle");
  await books.nth(1).waitFor();
  assert.equal(await books.count(), 2);
  for (const book of await books.all()) await book.click();
  await p.waitForFunction(
    () =>
      document.querySelectorAll(".listen-file").length === 3 &&
      !document.querySelector("#portable-enabled").disabled,
  );
  await p.locator("#portable summary").click();
  for (const id of ["portable-enabled", "portable-history"]) {
    await p.locator("#" + id).check();
    await p.waitForFunction(
      () => !document.querySelector("#portable-enabled").disabled,
    );
    assert.equal(await p.locator("#portable-error").innerText(), "");
  }
}
const list = (p) =>
  p.evaluate(async () => (await import("./audio-catalog.js")).listEditions());
async function copyFolder(p) {
  return p.evaluate(async () => {
    const result = [];
    async function walk(dir, prefix) {
      for await (const [n, h] of dir.entries()) {
        if (h.kind === "directory") await walk(h, prefix + n + "/");
        else {
          const file = await h.getFile();
          const b64 = await new Promise((r) => {
            const f = new FileReader();
            f.onload = () => r(f.result.split(",")[1]);
            f.readAsDataURL(file);
          });
          result.push([prefix + n, b64]);
        }
      }
    }
    const id = (await (await import("./audio-catalog.js")).listEditions())[0]
      .rootId;
    await navigator.locks.request("dowlit-index:" + id, () =>
      navigator.locks.request("dowlit-audio:" + id, () =>
        walk(window.qaFolder, ""),
      ),
    );
    return result;
  });
}
const first = (p) => p.locator('[data-file-id^="1/01"] .listen-file');
const ready = (p) =>
  p.waitForFunction(() => document.querySelector("audio")?.readyState >= 2);
const playing = (p) =>
  p.evaluate(() => !document.querySelector("audio").paused);
async function pause(p) {
  if (await playing(p)) await p.locator("#play").click();
  await p.waitForFunction(() => document.querySelector("audio").paused);
}
async function key(p, k) {
  await p.evaluate(() => document.activeElement?.blur());
  await p.keyboard.press(k);
}
const pos = (p) =>
  p.evaluate(() => document.querySelector("audio").currentTime);
let player, local;
try {
  const { p, ctx } = await browser();
  local = p;
  await add(p);
  const a = (await list(p)).find((e) => e.bookId === "101");
  assert.equal(a.tracks.length, 2);
  ok("indexed 2 books and 3 tracks");

  const win = ctx.waitForEvent("page");
  await first(p).click();
  player = await win;
  await ready(player);
  if (!(await playing(player))) await player.locator("#play").click();
  await player.waitForFunction(
    () => document.querySelector("audio").currentTime > 2.7,
  );
  await key(player, "Space");
  await player.waitForFunction(() => document.querySelector("audio").paused);
  await key(player, "ArrowRight");
  await player.waitForFunction(
    () => document.querySelector("audio").currentTime > 30,
  );
  const saved = await pos(player);
  await key(player, "b");
  await player.locator("#bookmark-note").fill("Вернуться к этому месту");
  await player.getByRole("button", { name: "Сохранить закладку" }).click();
  await player.locator("#speed").selectOption("1.25");
  await player.waitForFunction(async () => {
    const p = (await (await import("./audio-catalog.js")).listEditions()).find(
      (e) => e.bookId === "101",
    ).progress;
    return p?.bookmarks.length && p.speed === 1.25;
  });
  const st = (await list(p)).find((e) => e.id === a.id).progress;
  assert.ok(st.history.length);
  assert.ok(st.coverage[a.tracks[0].id][0][1] < 7);
  ok(
    "real MP3 playback, keyboard pause and seek, bookmark, speed and heard coverage",
  );
  await player.locator('[data-pane="history"]').click();
  console.log(
    "history",
    (await player.locator("#content").innerText()).slice(0, 250),
  );
  await player
    .locator("#content details")
    .first()
    .evaluate((d) => (d.open = true));
  await player.locator("#content details button.item").first().waitFor();
  await player.screenshot({ path: root + "player-history.png" });
  await player.locator("#content details button.item").first().click();
  await player.locator("#restore").waitFor();
  await ready(player);
  assert.ok(
    Math.abs(
      (await list(p)).find((e) => e.id === a.id).progress.position - saved,
    ) < 1,
  );
  await player.locator("#restore").click();
  await player.locator("#preview").waitFor({ state: "hidden" });
  await ready(player);
  assert.ok(Math.abs((await pos(player)) - saved) < 1);
  ok("replaying a historical excerpt does not overwrite the main position");
  await player.locator('[data-pane="chapters"]').click();
  await player.screenshot({ path: root + "player-light.png" });
  await player.locator("#theme-select").selectOption("dark");
  await player.screenshot({ path: root + "player-dark.png" });
  for (const width of [390, 320]) {
    await player.setViewportSize({ width, height: 820 });
    assert.ok(
      await player.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  }
  await player.setViewportSize({ width: 1430, height: 960 });
  await player.evaluate(() => {
    const long = "Многотомник".repeat(70);
    for (const id of ["author", "title", "track-title"])
      document.getElementById(id).textContent = long;
  });
  for (const [width, height] of [
    [1440, 741],
    [1024, 566],
    [850, 506],
    [768, 481],
  ]) {
    await player.setViewportSize({ width, height });
    assert.ok(
      await player.evaluate(
        () =>
          document.querySelector(".stage").getBoundingClientRect().bottom <=
            innerHeight && document.documentElement.scrollWidth <= innerWidth,
      ),
      "long player labels at " + width + " × " + height,
    );
  }
  await player.setViewportSize({ width: 1430, height: 960 });
  await player.locator("#position").focus();
  const beforeSeek = await pos(player);
  await player.keyboard.press("ArrowLeft");
  await player.waitForFunction(
    (start) => document.querySelector("audio").currentTime <= start - 9,
    beforeSeek,
  );
  await player.keyboard.press("ArrowRight");
  await player.waitForFunction(
    (start) => document.querySelector("audio").currentTime >= start + 19,
    beforeSeek,
  );
  await player.evaluate((start) => {
    const slider = document.querySelector("#position");
    slider.value = start;
    slider.dispatchEvent(new Event("change"));
  }, beforeSeek);
  await player.waitForFunction(
    (start) =>
      Math.abs(document.querySelector("audio").currentTime - start) < 1,
    beforeSeek,
  );
  ok(
    "theme, small screens, long metadata and keyboard seeking while the slider is focused",
  );
  await p.bringToFront();
  await p.locator('[data-file-id^="2/01"] .listen-file').click();
  await player.waitForFunction(
    () => document.querySelector("#title").textContent === "Время для себя",
  );
  await ready(player);
  await pause(player);
  await key(player, "Shift+ArrowRight");
  await player.waitForFunction(
    () => document.querySelector("audio").currentTime >= 59,
  );
  await player.waitForFunction(
    async () =>
      !!(await (await import("./audio-catalog.js")).listEditions()).find(
        (e) => e.bookId === "102",
      ).progress?.position,
  );
  await p.bringToFront();
  await p
    .locator(".listen-card")
    .filter({ hasText: a.title })
    .locator("button")
    .first()
    .click();
  await player.waitForFunction(
    () => document.querySelector("#title").textContent === "За пределами карты",
  );
  await ready(player);
  await pause(player);
  assert.ok(Math.abs((await pos(player)) - saved) < 3);
  ok("same player tab resumes each book independently");
  await player.locator("[data-pane=history]").click();
  await player.getByRole("button", { name: "Все книги", exact: true }).click();
  assert.match(await player.locator("#content").innerText(), /Время для себя/);
  assert.match(
    await player.locator("#content").innerText(),
    /За пределами карты/,
  );
  ok("combined listening timeline has both titles");
  await player.waitForFunction(() =>
    document.querySelector("#saved").textContent.includes("сохранена в папке"),
  );
  // Rename outside Dowlit and rescan to exercise fingerprint matching.
  await p.evaluate(async () => {
    const dir = await window.qaFolder.getDirectoryHandle("1");
    await (await dir.getFileHandle("01 Начало.mp3")).move("01 Отправление.mp3");
  });
  await p.bringToFront();
  await p.locator("[data-action=scan]").first().click();
  await p.waitForFunction(
    async () =>
      !document.querySelector("#portable-enabled").disabled &&
      (await (await import("./audio-catalog.js")).listEditions()).some((e) =>
        e.tracks[0].path.includes("Отправление"),
      ),
  );
  const track = (await list(p)).find((e) => e.id === a.id).tracks[0];
  assert.equal(track.id, a.tracks[0].id);
  const copied = await copyFolder(p);
  ok("renamed track keeps its identity after scan");
  const second = await browser();
  local = second.p;
  await add(local, copied);
  const other = await list(local);
  for (const [bookId, approx] of [
    ["101", saved],
    ["102", 60],
  ]) {
    const e = other.find((e) => e.bookId === bookId);
    assert.ok(e.progress && Math.abs(e.progress.position - approx) < 3);
    assert.ok(e.progress.history.length > 0);
    if (bookId === "101") {
      assert.equal(e.progress.bookmarks.length, 1);
      assert.equal(e.progress.speed, 1.25);
    }
  }
  ok(
    "copied .dowlit into new Chrome profile, restored two positions, history, bookmark and speed",
  );
  const again = second.ctx.waitForEvent("page");
  await local
    .locator(".listen-card")
    .filter({ hasText: a.title })
    .locator("button")
    .first()
    .click();
  player = await again;
  await ready(player);
  await player.waitForFunction(
    () => document.querySelector("audio").currentTime > 30,
  );
  await pause(player);
  await key(player, "]");
  await player.waitForFunction(() =>
    document.querySelector("#track-title").textContent.includes("гавань"),
  );
  await ready(player);
  await pause(player);
  await key(player, "ArrowLeft");
  await player.waitForFunction(() =>
    document.querySelector("#track-title").textContent.includes("Отправление"),
  );
  await ready(player);
  assert.ok((await pos(player)) > 85);
  ok("playback resumes in second profile and seeks across track boundaries");
  await player.locator("[data-pane=history]").click();
  const previous = await pos(player);
  player.once("dialog", (d) => d.accept());
  await player.getByRole("button", { name: "Очистить историю" }).click();
  await player.waitForFunction(
    async () =>
      !(await (await import("./audio-catalog.js")).listEditions()).find(
        (e) => e.bookId === "101",
      ).progress.history.length,
  );
  const after = (await list(local)).find((e) => e.bookId === "101").progress;
  assert.ok(Math.abs(after.position - previous) < 2);
  assert.equal(after.bookmarks.length, 1);
  assert.ok(
    (await list(local)).find((e) => e.bookId === "102").progress.history.length,
  );
  ok("clearing one history preserves position, bookmark and the other book");
  await player.close();
  const testEdition = other.find((e) => e.bookId === "101");
  const initial = await local.evaluate(async () => {
    localStorage.setItem("player-settings", "{");
    for (const number of [1, 2]) {
      const frame = document.createElement("iframe");
      frame.hidden = true;
      frame.id = "embedded-" + number;
      const loaded = new Promise((done) => {
        frame.onload = done;
      });
      frame.src = "player.html";
      document.body.append(frame);
      await loaded;
      window["embedded" + number] = frame.contentWindow.dowlitPlayer;
      await window["embedded" + number].ready;
    }
    return (await navigator.locks.query()).held.some(
      (l) => l.name === "dowlit-player",
    );
  });
  assert.equal(initial, false);
  const chooser = await local.evaluate(async ({ rootId, id }) => {
    const { db } = await import("./db.js");
    const index = await db.get("meta", "audio-index:" + rootId);
    const source = index.editions.find((e) => e.id === id);
    const unavailable = "f".repeat(64);
    const appleDouble = "e".repeat(64);
    // Simulate a recent recording still present in the index but missing on
    // disk. Opening the player must not try to restore or play it.
    index.editions.push({
      ...source,
      id: unavailable,
      version: "M4B",
      tracks: [{ id: "unavailable", path: "1/Удалённая книга.m4b" }],
    });
    index.editions.push({
      ...source,
      id: appleDouble,
      version: "M4B",
      tracks: [{ id: "sidecar", path: "1/._Удалённая книга.m4b" }],
    });
    await db.put("meta", index);
    await db.put("meta", {
      key: "progress:" + rootId + ":" + unavailable,
      state: { trackId: "unavailable", position: 32, updatedAt: Date.now() },
    });
    await db.put("meta", {
      key: "progress:" + rootId + ":" + appleDouble,
      state: { trackId: "sidecar", position: 1, updatedAt: Date.now() + 1 },
    });
    const doc = document.getElementById("embedded-1").contentDocument;
    const api = window.embedded1;
    const initial = await api.showPane("books");
    const cards = doc.querySelectorAll("#content .entry").length;
    const versions = doc.querySelectorAll(
      "#content .entry select option",
    ).length;
    const clean = !initial.loaded && !initial.error && !initial.id;
    await api.showPane("history");
    const history = !!doc.querySelector("#content details");
    let failed = false;
    try {
      await api.load(unavailable, { rootId });
    } catch (err) {
      failed = /Удалённая книга/.test(err.message);
    }
    const state = api.snapshot();
    const reset =
      !state.loaded &&
      !state.id &&
      !state.trackId &&
      !doc.querySelector("audio").getAttribute("src") &&
      !!doc.querySelector(
        '#layout.choosing [data-pane="books"][aria-current="true"]',
      ) &&
      doc.querySelector("#content .entry select")?.value === id &&
      doc.querySelectorAll("#content .entry").length === 2;
    // The same edition now exists but contains no playable media.
    const folder = await window.qaFolder.getDirectoryHandle("1");
    const file = await folder.getFileHandle("Удалённая книга.m4b", {
      create: true,
    });
    const output = await file.createWritable();
    await output.write("not audio");
    await output.close();
    const corrupt = await api.load(unavailable, { rootId }).then(
      () => false,
      (err) => /прочитать аудио/.test(err.message) && !api.snapshot().id,
    );
    index.editions.splice(-2);
    await db.put("meta", index);
    await api.refresh();
    return { cards, versions, clean, history, failed, reset, corrupt };
  }, testEdition);
  assert.deepEqual(chooser, {
    cards: 2,
    versions: 2,
    clean: true,
    history: true,
    failed: true,
    reset: true,
    corrupt: true,
  });
  ok(
    "grouped chooser ignores AppleDouble and survives missing and invalid recordings",
  );
  const secondTrack = testEdition.tracks[1].id;
  const status = await local.evaluate(
    ({ id, rootId, trackId }) =>
      window.embedded1.load(id, { rootId, trackId, play: true }),
    {
      id: testEdition.id,
      rootId: testEdition.rootId,
      trackId: secondTrack,
    },
  );
  assert.equal(status.playing, true);
  assert.equal(status.trackId, secondTrack);
  assert.equal(status.error, "");
  assert.equal(status.back, 10);
  assert.equal(status.forward, 30);
  const blocked = await local.evaluate(async () => {
    try {
      await window.embedded2.toggle();
    } catch (err) {
      return err.code;
    }
  });
  assert.equal(blocked, "PLAYER_BUSY");
  const resumed = await local.evaluate(async () => {
    const api = window.embedded1;
    await api.seek(22);
    await api.speed(1.25);
    await api.bookmark("Из кабинета");
    await api.refresh();
    await api.showPane("history");
    return api.skip(-3);
  });
  assert.equal(resumed.playing, true);
  assert.equal(resumed.bookmarks, 2);
  assert.ok(resumed.position >= 18);
  ok(
    "embedded player acquires ownership only on demand, supports exact tracks, bookmarks and history during playback",
  );
  await local.evaluate(async () => {
    await window.embedded1.setSleep(5);
    const win = document.getElementById("embedded-1").contentWindow;
    const elapsed = Date.now() + 301000;
    win.Date.now = () => elapsed;
  });
  await local.waitForFunction(() => !window.embedded1.snapshot().playing);
  assert.equal(
    await local.evaluate(() => window.embedded1.snapshot().sleep),
    0,
  );
  await local.evaluate(() => document.getElementById("embedded-1").remove());
  await local.waitForFunction(
    async () =>
      !(await navigator.locks.query()).held.some(
        (l) => l.name === "dowlit-player",
      ),
  );
  const recovered = await local.evaluate(
    ({ id, rootId }) => window.embedded2.load(id, { rootId, play: true }),
    testEdition,
  );
  assert.equal(recovered.playing, true);
  assert.equal(recovered.bookmarks, 2);
  ok(
    "timer pauses in the hidden frame and a second player recovers after the first closes",
  );
  await local.evaluate(async (first) => {
    const api = window.embedded2;
    const playing = await api.load(first.id, {
      rootId: first.rootId,
      trackId: first.tracks[0].id,
      play: true,
    });
    await api.setSleep("chapter");
    await api.seek(playing.duration - 0.5);
  }, testEdition);
  await local.waitForFunction((id) => {
    const snapshot = window.embedded2.snapshot();
    return (
      snapshot.loaded &&
      snapshot.trackId === id &&
      !snapshot.playing &&
      snapshot.sleep === 0 &&
      snapshot.position < 0.1
    );
  }, secondTrack);
  ok("end-of-chapter timer holds the next track at zero");
  assert.deepEqual(errors, []);
} catch (e) {
  for (const p of [local, player])
    if (p && !p.isClosed())
      console.log("page", (await p.locator("body").innerText()).slice(0, 900));
  throw e;
} finally {
  for (const [ctx, profile] of profiles) {
    await ctx.close();
    rmSync(profile, { recursive: true, force: true });
  }
  if (process.env.DOWLIT_QA_OUTPUT) {
    const { copyFileSync, mkdirSync, readdirSync } = await import("node:fs");
    mkdirSync(process.env.DOWLIT_QA_OUTPUT, { recursive: true });
    for (const n of readdirSync(root))
      if (n.endsWith(".png"))
        copyFileSync(root + n, join(process.env.DOWLIT_QA_OUTPUT, n));
    writeFileSync(
      join(process.env.DOWLIT_QA_OUTPUT, "player-results.json"),
      JSON.stringify({ checks, errors }, null, 2),
    );
  }
  rmSync(root, { recursive: true, force: true });
}
