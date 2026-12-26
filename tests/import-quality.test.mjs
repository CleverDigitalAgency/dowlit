import test from "node:test";
import assert from "node:assert/strict";
import { zipSync } from "../src/vendor/fflate.js";
import { recommendImportMp3 } from "../src/import-quality.js";
import { writeMp3 } from "../src/metadata-id3.js";
import { inspectSources } from "../src/import-files.js";
import { MemoryDirectoryHandle } from "./helpers/memory-fs.mjs";
import { mp3Meter } from "../src/mp3-quality.js";

// Silent synthetic MPEG headers, no real audio files.
function mp3(bitrate, count = 100) {
  const bytes = new Uint8Array(3 * bitrate * count);
  const code = { 64: 0x54, 128: 0x94, 192: 0xb4, 256: 0xd4 }[bitrate];
  assert.ok(code);
  for (let i = 0; i < count; i++)
    bytes.set([255, 251, code, 0], i * bitrate * 3);
  return bytes;
}
const source = (path, data) => ({
  path,
  file: new File([data], path.split("/").at(-1)),
});
const zip = (entries, title = "Книга") =>
  source(title + "/" + title + ".mp3.zip", zipSync(entries));
const mp3s = () => [
  source("Книга/MP3/00.mp3", mp3(128)),
  source("Книга/MP3/01.mp3", mp3(128)),
];
const archive = (rate = 192) =>
  zip({ "01.mp3": mp3(rate), "00.mp3": mp3(rate) });

test("offline recommendations check actual MP3s and leave import rows and other formats untouched", async () => {
  for (const [rate, expected] of [
    [192, "archive"],
    [64, "tracks"],
    [128, "equal"],
  ]) {
    const sources = [
      ...mp3s(),
      archive(rate),
      source("Книга/Книга.m4b", "M4B"),
    ];
    const files = sources.map(({ file, path }) =>
      Object.defineProperty(file, "webkitRelativePath", { value: path }),
    );
    const rows = (await inspectSources(new MemoryDirectoryHandle(), files))
      .files;
    const original = JSON.stringify(rows);
    rows.forEach((row) => Object.freeze(row));
    const suggestions = await recommendImportMp3(Object.freeze(rows));
    assert.equal(suggestions.length, 1);
    const [advice] = suggestions;
    assert.equal(advice.better, expected);
    assert.equal(advice.archiveBitrate, rate);
    assert.equal(advice.directBitrate, 128);
    assert.equal(advice.archivePath, "Книга/Книга.mp3.zip");
    assert.deepEqual(
      advice.paths,
      mp3s().map((row) => row.path),
    );
    assert.equal(JSON.stringify(rows), original);
  }
});

test("unrelated folders, name collisions, generic ZIPs and duplicate sets are ignored without reading any bytes", async () => {
  let reads = 0;
  for (const rows of [
    [...mp3s(), { path: "Книга/Другой роман.zip" }],
    [...mp3s(), { path: "Книга/Текст.fb2.zip" }],
    [...mp3s(), { path: "Сосед/Книга/Книга.mp3.zip" }],
    [...mp3s(), archive(), archive()],
    [...mp3s(), archive(), { path: "Книга/MP3-64/01.mp3" }],
    [...mp3s(), archive(), { path: "Книга/MP3/00.MP3" }],
    [{ path: "Книга.zip" }, { path: "00.mp3" }],
    [
      { path: "Книга/Книга.zip" },
      { path: "Книга/00.mp3", error: "Ошибка чтения" },
    ],
  ]) {
    assert.deepEqual(
      await recommendImportMp3(rows, {
        getFile: () => {
          reads++;
        },
      }),
      [],
    );
  }
  assert.equal(reads, 0);
});

test("no advice for mixed quality, incomplete tracks, unrelated archive content, metadata conflict or corruption", async () => {
  for (const item of [
    zip({ "00.mp3": mp3(192), "01.mp3": mp3(64) }),
    zip({ "00.mp3": mp3(192), "01.mp3": mp3(192, 95) }),
    zip({ "00.mp3": mp3(192) }),
    zip({ "00.mp3": mp3(192), "01.mp3": mp3(192), "Книга.epub": mp3(64) }),
    zip({ "00.mp3": mp3(192), "01 — Чужая озвучка.mp3": mp3(192) }),
    zip({ "Другой роман/00.mp3": mp3(192), "Другой роман/01.mp3": mp3(192) }),
    zip({ "00.mp3": mp3(192), "01.mp3": new Uint8Array(500) }),
    source("Книга/Книга.zip", "Некорректный архив"),
    { ...archive(), size: 1 },
  ])
    assert.deepEqual(await recommendImportMp3([...mp3s(), item]), []);
  const bytes = zipSync(
    { "00.mp3": mp3(192), "01.mp3": mp3(192) },
    { level: 0 },
  );
  bytes[100] ^= 1;
  assert.deepEqual(
    await recommendImportMp3([...mp3s(), source("Книга/Книга.zip", bytes)]),
    [],
  );
});

test("matching numbered files cannot override a narrator or book tag conflict", async () => {
  async function tagged(rate, narrator) {
    return new Uint8Array(
      await (
        await writeMp3(new Blob([mp3(rate)]), {
          album: "Книга",
          narrator,
          albumArtist: "Автор",
        })
      ).arrayBuffer(),
    );
  }
  const direct = source("Книга/mp3-128/001.mp3", await tagged(128, "Первый"));
  for (const [reader, expected] of [
    ["Первый", 1],
    ["Второй", 0],
  ]) {
    const archive = source(
      "Книга/mp3-zip/Книга.zip",
      zipSync({ "Книга/MP3/001.mp3": await tagged(192, reader) }),
    );
    assert.equal(
      (await recommendImportMp3([direct, archive])).length,
      expected,
    );
  }
});

test("cancellation propagates and one broken album does not hide independent suggestions", async () => {
  const rows = [
    zip({ "00.mp3": new Uint8Array(100) }, "Роман"),
    source("Роман/00.mp3", mp3(128)),
    ...mp3s(),
    archive(),
  ];
  const result = await recommendImportMp3(rows);
  assert.equal(result.length, 1);
  const controller = new AbortController();
  await assert.rejects(
    recommendImportMp3(rows, {
      signal: controller.signal,
      onProgress: () => controller.abort(),
    }),
    { name: "AbortError" },
  );
});

test("frame measurements mark variable bitrate even when the mean rounds to a standard value", () => {
  const first = mp3(128),
    second = mp3(192);
  const meter = mp3Meter(first.length + second.length);
  meter.push(first);
  meter.push(second);
  assert.equal(meter.result().constant, false);
  const constant = mp3Meter(first.length);
  constant.push(first);
  assert.equal(constant.result().constant, true);
});
