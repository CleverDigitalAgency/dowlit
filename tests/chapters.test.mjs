import { test } from "node:test";
import assert from "node:assert/strict";
import { mp4Box as box } from "../src/metadata-mp4.js";
import { readChapters } from "../src/chapters.js";

function words(...ints) {
  const bytes = Buffer.alloc(ints.length * 4);
  ints.forEach((v, i) => bytes.writeUInt32BE(v, i * 4));
  return bytes;
}
function item(seconds, name) {
  const text = Buffer.from(name);
  const b = Buffer.alloc(9);
  b.writeBigUInt64BE(BigInt(seconds * 1e7));
  b[8] = text.length;
  return Buffer.concat([b, text]);
}
test("Nero chapter labels retain Cyrillic text and fractional seconds", async () => {
  const make = (start) =>
    new Blob([
      box(
        "moov",
        box(
          "udta",
          box(
            "chpl",
            words(0x01000000, 0),
            Buffer.from([2]),
            item(0, "Начало"),
            item(start, "Глава 2"),
          ),
        ),
      ),
    ]);
  assert.deepEqual(await readChapters(make(90.5)), [
    { title: "Начало", start: 0 },
    { title: "Глава 2", start: 90.5 },
  ]);
  assert.deepEqual(await readChapters(make(0)), []);
});
test("QuickTime chapter tracks use referenced text chunks and reject offsets outside media data", async () => {
  const source = box("trak", box("tref", box("chap", words(2))));
  const build = (off) => {
    const table = box(
      "stbl",
      box("stts", words(0, 1, 2, 59000)),
      box("stsz", words(0, 3, 2)),
      box("co64", words(0, 1, 0, off)),
      box("stsc", words(0, 1, 1, 2, 1)),
      box("stsd", words(0, 1), box("text")),
    );
    const text = box(
      "trak",
      box("tkhd", words(0, 0, 0, 2)),
      box("mdia", box("mdhd", words(0, 0, 0, 1000)), box("minf", table)),
    );
    return new Blob([
      box("mdat", Buffer.from([0, 1, 65, 0, 1, 66])),
      box("moov", source, text),
    ]);
  };
  assert.deepEqual(await readChapters(build(8)), [
    { start: 0, title: "A" },
    { start: 59, title: "B" },
  ]);
  assert.deepEqual(await readChapters(build(20)), []);
});
