import test from "node:test";
import assert from "node:assert/strict";
import { zipSync } from "../src/vendor/fflate.js";
import { compareMp3Archive, writeMp3Entry } from "../src/mp3-quality.js";

// Synthetic MPEG headers with inert payloads, never real audiobook data.
function mp3(
  rate,
  {
    count = 100,
    mono = false,
    mpeg = 1,
    artwork = 0,
    footer = false,
    padding = false,
    fill = 0,
  } = {},
) {
  const hz = 48000 / mpeg;
  const values =
    mpeg === 1
      ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
      : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
  const head = artwork ? 10 + artwork : 0;
  const data = new Uint8Array(head + count * 2000 + (footer ? 128 : 0));
  if (artwork)
    data.set([
      73,
      68,
      51,
      4,
      0,
      0,
      (artwork >> 21) & 127,
      (artwork >> 14) & 127,
      (artwork >> 7) & 127,
      artwork & 127,
    ]);
  let offset = head;
  for (let i = 0; i < count; i++) {
    const kbps = Array.isArray(rate) ? rate[i % rate.length] : rate;
    const index = values.indexOf(kbps);
    assert.ok(index > 0);
    const pad = padding && i % 2;
    const length =
      Math.floor(((mpeg === 1 ? 144000 : 72000) * kbps) / hz) + Number(pad);
    data.fill(fill, offset, offset + length);
    data.set(
      [
        255,
        mpeg === 1 ? 251 : 243,
        (index << 4) | 4 | (pad ? 2 : 0),
        mono ? 192 : 0,
      ],
      offset,
    );
    offset += length;
  }
  if (footer) {
    data.set([84, 65, 71], offset);
    offset += 128;
  }
  return data.slice(0, offset);
}

function zip(entries, level = 6) {
  return new Blob([zipSync(entries, { level })]);
}

function direct(filename, bitrate = 128, count = 100) {
  return { filename, format: "mp3-" + bitrate, size: count * bitrate * 3 };
}

test("higher bitrate ZIP preserves the full edition in source order and streams verified tracks after restart", async () => {
  const first = mp3(192, { artwork: 16372, footer: true, padding: true });
  const last = mp3(128);
  for (const level of [0, 6]) {
    const file = zip(
      {
        "audio/01.mp3": last,
        "cover.jpg": new Uint8Array([1]),
        "audio/00.mp3": first,
      },
      level,
    );
    const events = [];
    const result = await compareMp3Archive(
      file,
      [direct("00.mp3"), direct("01.mp3")],
      { onProgress: (event) => events.push(event) },
    );
    assert.equal(result.useArchive, true, result.reason);
    assert.deepEqual(
      result.tracks.map((track) => track.name),
      ["audio/00.mp3", "audio/01.mp3"],
    );
    assert.equal(result.tracks[0].seconds, 2.4);
    assert.equal(result.tracks[0].channels, 2);
    assert.equal(result.tracks[0].sampleRate, 48000);
    assert.equal(result.tracks[0].bitrate, 192);
    assert.equal(events.at(-1).completed, 2);
    assert.equal(events.at(-1).bytes, first.length + last.length);
    const parts = [];
    await writeMp3Entry(
      new Blob([file]),
      JSON.parse(JSON.stringify(result.tracks[0])),
      (chunk) => parts.push(chunk),
    );
    assert.deepEqual(
      new Uint8Array(await new Blob(parts).arrayBuffer()),
      first,
    );
  }
});

test("matched direct quality, inferior chapters, missing parts, ambiguous names and truncated audio never displace direct MP3s", async () => {
  const better = mp3(192);
  for (const [entries, expected] of [
    [{ "00.mp3": mp3(128), "01.mp3": mp3(128) }, /выигрыша/],
    [{ "00.mp3": better, "01.mp3": mp3(96) }, /низкого/],
    [{ "00.mp3": better }, /число/],
    [{ "00.mp3": better, "01.mp3": better, "last.mp3": better }, /число/],
    [{ "00.mp3": better, "02.mp3": better }, /сопоставить/],
    [{ "cd1/00.mp3": better, "cd2/00.mp3": better }, /сопоставить/],
    [{ "00.mp3": better, "01.mp3": mp3(192, { count: 55 }) }, /длительность/],
    [{ "00.mp3": better, "01.mp3": better.slice(0, -1) }, /неполная/],
    [{ "00.mp3": better, "01.mp3": new Uint8Array(500) }, /подтвердить/],
    [{ "cover.jpg": better }, /нет дорожек/],
  ]) {
    const result = await compareMp3Archive(zip(entries), [
      direct("00.mp3"),
      direct("01.mp3"),
    ]);
    assert.equal(result.useArchive, false);
    assert.match(result.reason, expected);
  }
});

test("average frame bitrate beats misleading first headers, artwork and tags", async () => {
  const files = [direct("1.mp3")];
  for (const [rates, expected] of [
    [[320, 64, 64, 64, 64, 64, 64, 64], false],
    [[64, 192, 192, 192], true],
    [[320, 128, 128, 64, 64, 64], false],
  ]) {
    const file = zip({
      "Глава 001 — Начало.MP3": mp3(rates, { artwork: 30300, footer: true }),
    });
    const result = await compareMp3Archive(file, files);
    assert.equal(result.useArchive, expected, result.reason);
  }
});

test("direct MP3 headers override stale catalogue rates and veto lower sample rates or channel counts", async () => {
  const source = { ...direct("1.mp3", 64), blob: new Blob([mp3(128)]) };
  for (const [track, expected] of [
    [mp3(96), false],
    [mp3(192, { mono: true }), false],
    [mp3(160, { mpeg: 2 }), false],
    [mp3(160), true],
  ]) {
    const result = await compareMp3Archive(zip({ "1.mp3": track }), [source]);
    assert.equal(result.useArchive, expected, result.reason);
  }
});

test("higher ZIP bitrate must not downgrade a known channel count or sample rate before downloading the direct MP3", async () => {
  const base = direct("01.mp3");
  for (const [hints, track, expected] of [
    [{ channels: 2 }, mp3(192, { mono: true }), false],
    [{ sampleRate: 44100 }, mp3(160, { mpeg: 2 }), false],
    [{ sampleRate: 44100, channels: 2 }, mp3(192), true],
    [{}, mp3(192), true],
  ]) {
    const result = await compareMp3Archive(zip({ "01.mp3": track }), [
      { ...base, ...hints },
    ]);
    assert.equal(result.useArchive, expected, result.reason);
  }
});

test("catalogue durations allow accurate comparisons and guard against a shorter encode", async () => {
  const file = zip({ "001.mp3": mp3(192) });
  const track = { filename: "001.mp3", bitrate: 128000 };
  assert.equal((await compareMp3Archive(file, [track])).useArchive, false);
  assert.equal(
    (await compareMp3Archive(file, [{ ...track, seconds: 2 }])).useArchive,
    true,
  );
  assert.equal(
    (await compareMp3Archive(file, [{ ...track, seconds: 6 }])).useArchive,
    false,
  );
});

test("ZIP-only edition is checked and ordered naturally, excluding sidecars", async () => {
  const file = zip({
    "10.mp3": mp3(128),
    "2.mp3": mp3(64, { mpeg: 2 }),
    "__MACOSX/._2.mp3": new Uint8Array(5),
  });
  const result = await compareMp3Archive(file);
  assert.equal(result.useArchive, true, result.reason);
  assert.deepEqual(
    result.tracks.map((t) => t.name),
    ["2.mp3", "10.mp3"],
  );
  assert.equal(result.tracks[0].sampleRate, 24000);
});

test("CRC mismatch, changed archive and unsafe paths fail closed", async () => {
  const file = zip({ "1.mp3": mp3(192) }, 0);
  const { tracks } = await compareMp3Archive(file);
  const damaged = new Uint8Array(await file.arrayBuffer());
  damaged[100] ^= 1;
  const bad = new Blob([damaged]);
  assert.match((await compareMp3Archive(bad)).reason, /CRC/);
  await assert.rejects(
    writeMp3Entry(bad, tracks[0], () => {}),
    /CRC/,
  );
  await assert.rejects(
    writeMp3Entry(zip({ "1.mp3": mp3(192, { fill: 1 }) }), tracks[0], () => {}),
    /изменилось/,
  );
  assert.match(
    (await compareMp3Archive(zip({ "../1.mp3": mp3(192) }))).reason,
    /путь/,
  );
});

test("ZIP comparison is cancellable and never buffers the full archive", async () => {
  const file = zip({ "00.mp3": mp3(192, { count: 8000 }) }, 0);
  const source = {
    size: file.size,
    slice(start, end) {
      assert.ok(end - start <= 65557);
      return file.slice(start, end);
    },
  };
  const controller = new AbortController();
  let progress;
  await assert.rejects(
    compareMp3Archive(source, [], {
      signal: controller.signal,
      onProgress: (event) => {
        progress = event;
        controller.abort();
      },
    }),
    { name: "AbortError" },
  );
  assert.ok(progress.bytes < progress.totalBytes);
  const result = await compareMp3Archive(source);
  assert.equal(result.useArchive, true, result.reason);
  const stop = new AbortController();
  await assert.rejects(
    writeMp3Entry(source, result.tracks[0], () => stop.abort(), {
      signal: stop.signal,
    }),
    { name: "AbortError" },
  );
});
