import test from "node:test";
import assert from "node:assert/strict";
import { inspectMp3, inspectMp3Stream, repairMp3 } from "../src/mp3-health.js";
import { parseMp3 } from "../src/metadata-id3.js";
import { fingerprintFile } from "../src/file-identity.js";

// Inert fixed-size MPEG-1 Layer III frames, 128 kb/s, 48 kHz.
function mp3(n = 24, xing = true) {
  const data = new Uint8Array(n * 384).fill(33);
  for (let i = 0; i < n; i++) data.set([255, 251, 0x94, 0], 384 * i);
  if (xing) {
    const view = new DataView(data.buffer);
    view.setUint32(36, 0x496e666f);
    view.setUint32(40, 3);
    view.setUint32(44, n - 1);
    view.setUint32(48, data.length);
  }
  return data;
}
const head = Uint8Array.of(73, 68, 51, 3, 0, 0, 0, 0, 0, 3, 0, 0, 0);
const tail = new Uint8Array(128);
tail.set([84, 65, 71]);
const blob = (...parts) => new Blob(parts, { type: "audio/mpeg" });

test("checks full MPEG sequence with ID3 headers, footers and precise concatenation boundaries", async () => {
  const body = mp3(10);
  const file = blob(head, body, tail, head, body, tail);
  const result = await inspectMp3(file);
  assert.equal(result.status, "ok", result.reason);
  assert.equal(result.frames, 20);
  assert.equal(result.seconds, 0.48);
  assert.equal(result.bitrate, 128);
  assert.equal(result.channels, 2);
  assert.equal(result.sampleRate, 48000);
  assert.equal(result.bridges, 1);
  assert.equal(result.hash, await fingerprintFile(file));
  const data = new Uint8Array(await file.arrayBuffer());
  const split = await inspectMp3Stream(data.length, async (write) => {
    for (let i = 0; i < data.length; i++) await write(data.subarray(i, i + 1));
  });
  assert.deepEqual(split, result);
  for (const broken of [
    blob(body, tail, body),
    blob(body, tail, head),
    blob(body, tail, head, body.slice(0, -384)),
    blob(body, tail, new Uint8Array(3), head, body),
    blob(body, head, body),
  ])
    assert.equal((await inspectMp3(broken)).status, "damaged");
});

test("Info declarations catch frame-aligned truncation, incomplete frames and wrong totals", async () => {
  const body = mp3(40);
  for (const removed of [1, 384, 2 * 384]) {
    const check = await inspectMp3(blob(body.slice(0, -removed)));
    assert.equal(check.status, "damaged");
    assert.equal(check.truncated, true);
    assert.equal(
      check.seconds,
      (Math.floor((body.length - removed) / 384) * 1152) / 48000,
    );
  }
  const view = new DataView(body.buffer);
  view.setUint32(44, 80);
  assert.equal((await inspectMp3(blob(body))).status, "damaged");
});

test("recreates missing tag header only for a complete independently verified MPEG stream", async () => {
  const prefix = new Uint8Array(31817);
  prefix.fill(47, 2048);
  const body = mp3(140);
  const original = blob(prefix, body);
  const before = await fingerprintFile(original);
  const check = await inspectMp3(original);
  assert.equal(check.status, "header", check.reason);
  assert.equal(check.offset, prefix.length);
  assert.equal(check.seconds, 3.36);
  assert.equal(check.hash, before);
  const output = await repairMp3(original, check, {
    title: "Глава",
    track: "004",
  });
  assert.equal((await inspectMp3(output)).status, "ok");
  const tag = await parseMp3(output);
  assert.equal(tag.fields.title, "Глава");
  assert.equal(tag.version, 3);
  assert.deepEqual(
    new Uint8Array(await output.slice(tag.end).arrayBuffer()),
    body,
  );
  assert.equal(await fingerprintFile(original), before);
  await assert.rejects(
    repairMp3(original, { ...check, offset: 1 }, {}),
    /изменилась/,
  );
  body[243] ^= 1;
  await assert.rejects(repairMp3(blob(prefix, body), check, {}), /изменилась/);
});

test("unknown data, missing audio, embedded stream and damaged payload never qualify for repair", async () => {
  const gap = new Uint8Array(320);
  const body = mp3(30);
  const broken = body.slice();
  broken.fill(0, 384 * 10, 384 * 13);
  for (const file of [
    blob(),
    blob(gap),
    blob(gap, mp3(10, false)),
    blob(gap, broken),
    blob(gap, body.slice(0, -384)),
    blob(gap, body, body),
    blob(new Uint8Array(250).fill(1), body),
    blob(gap, body, tail),
    blob(head, head, body),
  ]) {
    const check = await inspectMp3(file);
    assert.equal(check.status, "unknown", check.reason);
    await assert.rejects(repairMp3(file, check, {}), /только/);
  }
});

test("records all recoverable gap timestamps and confirms a long zero tail to EOF", async () => {
  const body = mp3(720);
  for (const [i, j] of [
    [40, 42],
    [160, 165],
    [500, 720],
  ])
    body.fill(0, 384 * i, 384 * j);
  const file = blob(head, body);
  const result = await inspectMp3(file);
  assert.equal(result.status, "damaged");
  assert.deepEqual(
    result.issues.map((x) => Math.round(x.at * 1000)),
    [960, 3840, 12000],
  );
  assert.match(result.issues[0].reason, /Внутри/);
  assert.match(result.issues[2].reason, /Конец/);
  await assert.rejects(repairMp3(file, result, {}), /только/);
});

test("reports byte progress, supports cancellation and never caches partial reads", async () => {
  const file = blob(mp3(11500));
  const cache = new Map();
  const c = new AbortController();
  let n = 0;
  await assert.rejects(
    inspectMp3(file, {
      cache,
      signal: c.signal,
      onProgress: (bytes) => {
        n += bytes;
        c.abort();
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(n, 4 * 1024 * 1024);
  assert.equal(cache.size, 0);
  file.arrayBuffer = () => assert.fail("whole-file read");
  n = 0;
  const result = await inspectMp3(file, {
    cache,
    onProgress: (bytes) => {
      n += bytes;
    },
  });
  assert.equal(result.status, "ok");
  assert.equal(n, file.size);
  assert.equal(
    result,
    await inspectMp3(file, {
      cache,
      onProgress: () => assert.fail("duplicate read"),
    }),
  );
  await assert.rejects(inspectMp3(file, { cache, signal: c.signal }), {
    name: "AbortError",
  });
});
