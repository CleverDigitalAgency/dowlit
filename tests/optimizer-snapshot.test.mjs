import test from "node:test";
import assert from "node:assert/strict";
import {
  makeSnapshot,
  restoreSnapshot,
  snapshotSize,
} from "../src/optimizer-snapshot.js";
import { writeMp3, parseMp3 } from "../src/metadata-id3.js";
import { mp4Box, writeMp4, topAtoms } from "../src/metadata-mp4.js";
import { asciiBytes, syncSafe, uint32 } from "../src/metadata-common.js";
import { fingerprintFile } from "../src/file-identity.js";

// Synthetic MPEG frames, inert payloads. No disk handles are opened.
function frames(n = 32) {
  const bytes = new Uint8Array(n * 384).fill(35);
  for (let i = 0; i < bytes.length; i += 384)
    bytes.set([0xff, 0xfb, 0x94, 0], i);
  return bytes;
}
const bytes = async (file) => new Uint8Array(await file.arrayBuffer());
const replace = (blob, at, value) =>
  new Blob([blob.slice(0, at), Uint8Array.of(value), blob.slice(at + 1)]);
const digest = async (file) => await fingerprintFile(file);
async function roundTrip(a, b, name) {
  const estimate = await snapshotSize(a, name);
  const snapshot = await makeSnapshot(a, b, name);
  assert.ok(snapshot instanceof Blob);
  assert.ok(estimate >= snapshot.size);
  assert.ok(snapshot.size < 2048);
  const file = await restoreSnapshot(b, new Blob([snapshot]));
  assert.deepEqual(await bytes(file), await bytes(a));
  return snapshot;
}

test("ID3v2.3/2.4, footer, old padding and ID3v1.1 round-trip byte for byte", async () => {
  const legacy = new Uint8Array(128);
  legacy.set(asciiBytes("TAGold title"));
  legacy[126] = 9;
  const padding = new Uint8Array(57);
  const footer = (magic) => [
    asciiBytes(magic),
    Uint8Array.of(4, 0, 16),
    syncSafe(padding.length),
  ];
  for (const head of [
    [],
    [
      asciiBytes("ID3"),
      Uint8Array.of(3, 0, 0),
      syncSafe(padding.length),
      padding,
    ],
    [...footer("ID3"), padding, ...footer("3DI")],
  ]) {
    for (const tail of [[], [legacy]]) {
      const a = new Blob([...head, frames(), ...tail]);
      const b = await writeMp3(a, {
        title: "",
        track: "001/12",
        artist: "Автор",
      });
      await roundTrip(a, b, "Имя.MP3");
    }
  }
  const a = new Blob([frames(), legacy]);
  const b = await writeMp3(a, {
    title: "",
    artist: "",
    year: "",
    album: "",
    track: "",
    comment: "",
    genre: "",
  });
  assert.equal((await parseMp3(b)).legacy, null);
  await roundTrip(a, b, "name.mp3");
});

function container({
  first = false,
  open = false,
  large = false,
  meta = false,
} = {}) {
  const ftyp = mp4Box("ftyp", asciiBytes("M4A "));
  const moov = mp4Box(
    "moov",
    mp4Box("trak", mp4Box("tkhd", new Uint8Array(100))),
    mp4Box(
      "udta",
      mp4Box("chpl", asciiBytes("Chapter")),
      ...(meta ? [mp4Box("meta", uint32(0), mp4Box("ilst"))] : []),
    ),
  );
  const media = frames();
  const mdat = open
    ? [uint32(0), asciiBytes("mdat"), media]
    : large
      ? [
          uint32(1),
          asciiBytes("mdat"),
          uint32(0),
          uint32(16 + media.length),
          media,
        ]
      : [mp4Box("mdat", media)];
  return new Blob([ftyp, ...(first ? [moov, ...mdat] : [...mdat, moov])]);
}

test("trailing and relocated moov, open-ended mdat and 64-bit sizes preserve all original MP4 bytes", async () => {
  for (const config of [
    {},
    { first: true },
    { first: true, meta: true },
    { first: true, open: true },
    { first: true, large: true },
    { large: true },
  ]) {
    const a = container(config);
    const b = await writeMp4(a, { album: "Север", track: "2/12" });
    await roundTrip(a, b, config.open ? "book.m4a" : "audiobook.M4B");
    const again = await writeMp4(b, { album: "Юг" });
    await roundTrip(b, again, "second.mp4");
  }
});

test("direct MP4 tags between two media boxes preserve both streams", async () => {
  const original = new Blob([
    mp4Box("ftyp", asciiBytes("M4B ")),
    mp4Box("mdat", frames(12)),
    mp4Box("moov", mp4Box("meta", uint32(0), mp4Box("ilst"))),
    mp4Box("mdat", frames(7)),
    mp4Box("free", new Uint8Array(4)),
  ]);
  const output = await writeMp4(original, { title: "Часть 1" });
  await roundTrip(original, output, "test.m4b");
  for (const atom of await topAtoms(output)) {
    if (atom.type === "mdat")
      await assert.rejects(
        makeSnapshot(original, replace(output, atom.end - 1, 0), "test.m4b"),
        /изменились/,
      );
  }
});

test("reject changed media and chapter tables even when the layout and sizes remain compatible", async () => {
  const a = container({ first: true });
  const b = await writeMp4(a, { album: "Звезда" });
  const top = await topAtoms(b);
  const mdat = top.find((atom) => atom.type === "mdat");
  const offset = Buffer.from(await b.arrayBuffer()).indexOf("Chapter");
  assert.ok(offset > 0);
  for (const position of [mdat.start + 200, offset]) {
    await assert.rejects(
      makeSnapshot(a, replace(b, position, 10), "file.m4b"),
      /изменились/,
    );
  }
  const original = new Blob([frames()]);
  const edited = await writeMp3(original, { title: "Перевал" });
  await assert.rejects(
    makeSnapshot(original, replace(edited, edited.size - 190, 11), "file.mp3"),
    /изменились/,
  );
});

test("no whole-file reads, reuses fresh hashes and protects against replaced outputs or damaged patches", async () => {
  const original = await writeMp3(new Blob([frames(12000)]), {
    title: "Первая",
  });
  const output = await writeMp3(original, { title: "Вторая" });
  const originalHash = await digest(original),
    outputHash = await digest(output);
  original.arrayBuffer = output.arrayBuffer = () =>
    assert.fail("read entire audio");
  const copy = await makeSnapshot(original, output, "001.mp3", {
    originalHash,
    outputHash,
  });
  const back = await restoreSnapshot(output, copy, {
    originalHash,
    outputHash,
  });
  assert.equal(await digest(back), originalHash);
  assert.ok(copy.size < 2048);
  const changed = await writeMp3(output, { title: "Третья" });
  await assert.rejects(restoreSnapshot(changed, copy), /изменён/);
  await assert.rejects(
    restoreSnapshot(output, copy, { originalHash: outputHash }),
    /резерв/,
  );
  for (const damaged of [
    copy.slice(0, 2),
    replace(copy, 0, 1),
    replace(copy, 4, 66),
    replace(copy, copy.size - 2, 77),
    copy.slice(0, -3),
    new Blob([copy, "extra"]),
  ]) {
    await assert.rejects(restoreSnapshot(output, damaged), /резерв/);
  }
});

test("unknown formats and damaged input have no compact estimate, cancellations propagate", async () => {
  const original = new Blob([frames()]);
  assert.equal(await makeSnapshot(original, original, "book.epub"), null);
  assert.equal(await snapshotSize(original, "book.epub"), null);
  assert.equal(await snapshotSize(new Blob(["bad"]), "book.mp3"), null);
  assert.equal(await snapshotSize(new Blob(["bad"]), "book.m4a"), null);
  const invalid = new Blob([
    mp4Box("ftyp", asciiBytes("M4A ")),
    mp4Box("mdat", frames()),
    mp4Box("moov", mp4Box("meta", uint32(1))),
  ]);
  assert.equal(await snapshotSize(invalid, "bad.m4a"), null);
  const options = { signal: AbortSignal.abort() };
  await assert.rejects(snapshotSize(original, "book.mp3", options), {
    name: "AbortError",
  });
  await assert.rejects(makeSnapshot(original, original, "book.mp3", options), {
    name: "AbortError",
  });
  await assert.rejects(restoreSnapshot(original, original, options), {
    name: "AbortError",
  });
});
