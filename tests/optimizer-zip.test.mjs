import test from "node:test";
import assert from "node:assert/strict";
import { zipSync } from "../src/vendor/fflate.js";
import { compareZip, redundantZip } from "../src/optimizer-zip.js";
import { fingerprintFile } from "../src/file-identity.js";

// Synthetic MPEG frames with inert payloads. The bit rate, duration and
// byte length are identical for different values of fill.
function track(fill, count = 8) {
  const bytes = new Uint8Array(384 * count).fill(fill);
  for (let n = 0; n < count; n++) bytes.set([255, 251, 0x94, 0], 384 * n);
  return bytes;
}
function withTags(audio, tag) {
  const bytes = new Uint8Array(audio.length + 196 + 128).fill(tag);
  bytes.set([73, 68, 51, 4, 0, 0, 0, 0, 1, 58]);
  bytes.set(audio, 196);
  bytes.set([84, 65, 71], 196 + audio.length);
  return bytes;
}
const local = (path, bytes, lastModified = 100) => ({
  path,
  file: new File([bytes], path.split("/").at(-1), { lastModified }),
});
const zip = (entries, level = 6) =>
  new File([zipSync(entries, { level })], "Книга.zip", { lastModified: 100 });

test("ZIP verification pairs changed names and arbitrary order by actual bytes", async () => {
  const a = withTags(track(1), 4),
    b = track(2);
  const tracks = [local("Глава/001.mp3", a), local("Глава/002.mp3", b)];
  for (const level of [0, 6]) {
    const archive = zip({ "ZIP/b.MP3": b, "ZIP/a.mp3": a }, level);
    const cache = new Map();
    let bytes = 0;
    const info = await compareZip(archive, tracks, {
      cache,
      onProgress(delta) {
        bytes += delta;
      },
    });
    assert.equal(info.exact, true, info.reason);
    assert.equal(info.matched, 2);
    assert.equal(info.total, 2);
    assert.deepEqual(info.pairs, [
      { path: "Глава/002.mp3", entry: "ZIP/b.MP3" },
      { path: "Глава/001.mp3", entry: "ZIP/a.mp3" },
    ]);
    assert.equal(bytes, (a.length + b.length) * 2);
    const fingerprint = await fingerprintFile(tracks[0].file);
    assert.equal(
      [...cache.values()].filter((v) => v.hash === fingerprint).length,
      2,
    );
  }
});

test("equal durations, bit rates and sizes do not prove a match", async () => {
  const archive = zip({ "001.mp3": track(1), "002.mp3": track(2) });
  const result = await compareZip(archive, [
    local("001.mp3", track(1)),
    local("002.mp3", track(3)),
  ]);
  assert.equal(result.exact, false);
  assert.equal(result.total, 2);
  assert.equal(result.matched, 1);
  assert.deepEqual(result.pairs, [{ path: "001.mp3", entry: "001.mp3" }]);
  assert.doesNotMatch(result.reason, /ID3/);
});

test("different ID3 tags are diagnostic only, including a split footer across 4 MiB", async () => {
  const body = track(1, 10922);
  const tagged = withTags(body, 2);
  const archive = zip({ "000.mp3": tagged });
  const fail = () => assert.fail("whole-file read");
  archive.arrayBuffer = fail;
  for (const bytes of [body, withTags(body, 3), tagged]) {
    const row = local("001.mp3", bytes);
    row.file.arrayBuffer = fail;
    const result = await compareZip(archive, [row]);
    if (bytes === tagged) {
      assert.equal(result.exact, true, result.reason);
    } else {
      assert.equal(result.exact, false);
      assert.equal(result.matched, 0);
      assert.match(result.reason, /ID3/);
    }
  }
  const changed = tagged.slice();
  changed[2 * 1024 * 1024] ^= 1;
  const different = await compareZip(archive, [local("001.mp3", changed)]);
  assert.equal(different.exact, false);
  assert.doesNotMatch(different.reason, /ID3/);
});

test("extra files, missing tracks, empty entries and ambiguous matches always retain ZIP", async () => {
  const a = track(1),
    b = track(2),
    empty = new Uint8Array();
  const one = local("1.mp3", a),
    two = local("2.mp3", b);
  for (const [entries, tracks] of [
    [{ "1.mp3": a, "cover.jpg": b }, [one]],
    [{ "1.mp3": a, "2.mp3": b }, [one]],
    [{ "1.mp3": a }, [one, two]],
    [{ "1.mp3": a }, []],
    [{ "1.mp3": empty }, [local("1.mp3", empty)]],
    [{ "1.mp3": a, "2.mp3": a }, [one, local("2.mp3", a)]],
    [{ "1.mp3": a, "2.mp3": b }, [one, local("1.MP3", b)]],
    [{ "1.mp3": a }, [local("../1.mp3", a)]],
    [{ "1.mp3": a }, [local(".dowlit/1.mp3", a)]],
    [{ "1.mp3": a }, [local("1.m4b", a)]],
    [{ "cover.jpg": b }, [one]],
    [{}, []],
  ]) {
    const result = await compareZip(zip(entries), tracks);
    assert.equal(result.exact, false, JSON.stringify(Object.keys(entries)));
    assert.ok(result.reason);
  }
});

test("CRC mismatch invalidates the archive even when the loose file matches damaged data", async () => {
  const original = track(1);
  const bytes = zipSync({ "1.mp3": original }, { level: 0 });
  const offset = 30 + "1.mp3".length + 27;
  bytes[offset] ^= 1;
  original[27] ^= 1;
  const cache = new Map();
  const result = await compareZip(
    new File([bytes], "broken.zip"),
    [local("1.mp3", original)],
    { cache },
  );
  assert.equal(result.exact, false);
  assert.match(result.reason, /CRC/);
  assert.equal(cache.size, 0);
});

test("bulk Deflate verifies both size and CRC for tracks and sidecars", async () => {
  const bytes = track(1, 500);
  for (const field of ["crc", "size"]) {
    for (const sidecar of [false, true]) {
      const entries = sidecar
        ? { "notes.txt": bytes, "1.mp3": bytes }
        : { "1.mp3": bytes };
      const data = zipSync(entries);
      // Keep both headers consistent while contradicting the actual payload.
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
      assert.equal(view.getUint16(8, true), 8);
      const directory = view.getUint32(data.length - 6, true);
      const offset = field === "crc" ? 14 : 22;
      const value = view.getUint32(offset, true) - 1;
      view.setUint32(offset, value, true);
      view.setUint32(directory + offset + 2, value, true);
      const result = await compareZip(new File([data], "track.zip"), [
        local("1.mp3", bytes),
      ]);
      assert.equal(result.exact, false);
      assert.match(result.reason, field === "crc" ? /CRC/ : /размера/);
    }
  }
});

test("bulk Store has bounded slices and Deflate works with an arrayBuffer-only reader", async () => {
  const bytes = track(5, 2300);
  for (const level of [0, 6]) {
    const archive = zip({ "1.mp3": bytes }, level);
    const calls = [];
    const source = {
      name: archive.name,
      size: archive.size,
      slice(start, end) {
        calls.push(end - start);
        return { arrayBuffer: () => archive.slice(start, end).arrayBuffer() };
      },
    };
    const result = await compareZip(source, [local("1.mp3", bytes)]);
    assert.equal(result.exact, true, result.reason);
    if (level === 0) {
      assert.equal(Math.max(...calls), 256 * 1024);
      assert.ok(calls.length < 12);
    }
  }
});

test("the preview cache avoids repeat reads, changes invalidate it and apply is uncached", async () => {
  const archive = zip({ "1.mp3": track(1) });
  const first = local("a.mp3", track(1));
  const cache = new Map();
  assert.ok((await compareZip(archive, [first], { cache })).exact);
  let consumed = 0;
  const onProgress = (delta) => {
    consumed += delta;
  };
  assert.ok((await compareZip(archive, [first], { cache, onProgress })).exact);
  assert.equal(consumed, 0);
  for (const changed of [
    local("a.mp3", track(2), 101),
    local("b.mp3", track(2)),
    local("a.mp3", track(1, 12)),
  ])
    assert.equal(
      (await compareZip(archive, [changed], { cache })).exact,
      false,
    );
  const replacement = local("a.mp3", track(2));
  assert.equal(
    (await compareZip(archive, [replacement], { onProgress })).exact,
    false,
  );
  assert.equal(consumed, first.file.size * 2);
});

test("abort propagates and the partial result is not cached", async () => {
  const archive = zip({ "1.mp3": track(1) });
  const cache = new Map();
  const controller = new AbortController();
  const compare = () =>
    compareZip(archive, [local("a.mp3", track(1))], {
      signal: controller.signal,
      cache,
      onProgress: () => controller.abort(),
    });
  await assert.rejects(compare(), { name: "AbortError" });
  assert.equal(cache.size, 0);
  await assert.rejects(compare(), { name: "AbortError" });
});

test("a truncated ZIP is redundant only with an unambiguous full-length healthy local counterpart for every entry", async () => {
  const a = track(1, 23),
    b = track(2, 25),
    c = track(3, 28);
  const tracks = [local("11.mp3", a), local("22.mp3", b), local("33.mp3", c)];
  const entries = {
    "three.mp3": c.slice(0, 384 * 7 + 20),
    "one.mp3": a,
    "two.mp3": b.slice(0, 384 * 9),
  };
  const result = await compareZip(zip(entries), tracks);
  assert.equal(result.exact, false);
  assert.equal(result.matched, 1);
  assert.equal(result.unsafe, false);
  assert.equal(result.subsetOnly, true, result.reason);
  assert.equal(redundantZip(result), true);
  assert.deepEqual(result.truncated, [
    { entry: "three.mp3", path: "33.mp3", at: 0.168, seconds: 0.672 },
    { entry: "two.mp3", path: "22.mp3", at: 0.216, seconds: 0.6 },
  ]);
  const common = b.slice();
  common.set(a.slice(0, 11 * 384));
  const changed = c.slice(0, 384 * 7 + 20);
  changed[99] ^= 1;
  const broken = c.slice();
  broken.fill(0, 384 * 25);
  for (const [members, loose] of [
    [{ ...entries, "extra.txt": new Uint8Array(1) }, tracks],
    [{ ...entries, "three.mp3": changed }, tracks],
    [{ ...entries, "three.mp3": c.slice(0, 350) }, tracks],
    [
      { ...entries, "two.mp3": a.slice(0, 384 * 9) },
      [tracks[0], local("22.mp3", common), tracks[2]],
    ],
    [entries, [tracks[0], tracks[1], local("33.mp3", broken)]],
    [entries, tracks.slice(0, 2)],
    [{ ...entries, "two.mp3": entries["three.mp3"] }, tracks],
  ]) {
    const check = await compareZip(zip(members), loose);
    assert.equal(check.subsetOnly, false, check.reason);
    assert.equal(redundantZip(check), false);
    assert.equal(check.exact, false);
    assert.deepEqual(check.truncated, []);
  }
});

test("identical damaged MP3s prove redundancy independently of playback health", async () => {
  const data = track(3, 30);
  data.fill(0, 384 * 20);
  const result = await compareZip(zip({ "one.mp3": data }), [
    local("001.mp3", data),
  ]);
  assert.equal(result.exact, true);
  assert.equal(result.unsafe, true);
  assert.equal(redundantZip(result), true);
  assert.equal(result.subsetOnly, false);
  assert.equal(result.pairs[0].path, "001.mp3");
});

test("unrecognized bytes and different tags never qualify for permanent ZIP cleanup", async () => {
  const bytes = new Uint8Array(1500).fill(13);
  for (const [packed, file] of [
    [bytes, bytes],
    [withTags(track(1), 3), withTags(track(1), 4)],
    [track(1, 28), track(1, 20)],
  ]) {
    const result = await compareZip(zip({ "1.mp3": packed }), [
      local("1.mp3", file),
    ]);
    assert.equal(redundantZip(result), false);
  }
});

test("health preview and ZIP comparison share a single read of each immutable file", async () => {
  const data = track(8, 36);
  const trackFile = local("001.mp3", data);
  const archive = zip({ "one.mp3": data });
  const cache = new Map();
  const { inspectMp3 } = await import("../src/mp3-health.js");
  await inspectMp3(trackFile.file, { cache });
  trackFile.file.slice = () => assert.fail("duplicate read");
  const result = await compareZip(archive, [trackFile], { cache });
  assert.equal(result.exact, true, result.reason);
  assert.equal(result.unsafe, false);
  assert.equal(result.subsetOnly, false);
});
