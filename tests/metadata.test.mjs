import test from "node:test";
import assert from "node:assert/strict";
import {
  detectMetadataFormat,
  readMetadata,
  writeMetadata,
} from "../src/metadata.js";
import { parseMp3 } from "../src/metadata-id3.js";
import { parseMp4, mp4Box } from "../src/metadata-mp4.js";
import {
  concat,
  asciiBytes,
  uint32,
  syncSafe,
  utf8,
} from "../src/metadata-common.js";
import { readBookZip, writeBookZip } from "../src/metadata-zip.js";

const audio = concat(
  Uint8Array.of(255, 251, 144, 68),
  Uint8Array.from({ length: 512 }, (_, index) => index % 256),
);
const jpeg = Uint8Array.of(255, 216, 255, 224, 0, 0, 255, 217);
function id3Frame(id, data, version = 4, flags = [0, 0]) {
  return concat(
    asciiBytes(id),
    version === 4 ? syncSafe(data.length) : uint32(data.length),
    Uint8Array.from(flags),
    data,
  );
}
function mp3(frames, version = 4, flags = 0, prefix = new Uint8Array()) {
  const body = concat(prefix, ...frames),
    header = concat(
      asciiBytes("ID3"),
      Uint8Array.of(version, 0, flags),
      syncSafe(body.length),
    );
  const footer =
    flags & 0x10
      ? concat(asciiBytes("3DI"), header.subarray(3))
      : new Uint8Array();
  return new Blob([header, body, footer, audio], { type: "audio/mpeg" });
}
const id3Text = (value, version = 4) =>
  version === 4
    ? concat(Uint8Array.of(3), utf8.encode(value))
    : concat(
        Uint8Array.of(1, 255, 254),
        Uint8Array.from(
          [...value].flatMap((character) => [
            character.charCodeAt(0) & 255,
            character.charCodeAt(0) >>> 8,
          ]),
        ),
      );
const mpegOptions = { filename: "book.mp3" };
const mp4Options = { filename: "book.m4b" };
const bytes = async (blob) => new Uint8Array(await blob.arrayBuffer());

test("format detection is explicit and does not mistake ZIP/PDF for editable books", () => {
  assert.equal(detectMetadataFormat("BOOK.MP3"), "mp3");
  for (const name of ["a.m4b", "a.m4a", "a.mp4"])
    assert.equal(detectMetadataFormat(name), "m4b");
  assert.equal(detectMetadataFormat("book.fb2.zip"), null);
  assert.equal(detectMetadataFormat("book.pdf"), null);
});

test("ID3v2.4 rewrites selected Unicode fields while preserving unknown frames and exact audio bytes", async () => {
  const unknown = id3Frame("PRIV", Uint8Array.of(0, 255, 42, 99, 0));
  const original = mp3([id3Frame("TIT2", id3Text("Old")), unknown]);
  const changed = await writeMetadata(
    original,
    {
      title: "Новое название",
      artist: "Автор",
      albumArtist: "Коллектив",
      composer: "Composer",
      language: "rus",
      track: "3/12",
      disc: "1/2",
      series: "Цикл",
      seriesIndex: "3",
      comment: "Комментарий",
    },
    mpegOptions,
  );
  const result = await readMetadata(changed, mpegOptions),
    parsed = await parseMp3(changed);
  assert.equal(result.editable, true);
  assert.equal(result.fields.title, "Новое название");
  assert.equal(result.fields.series, "Цикл");
  assert.equal(result.fields.comment, "Комментарий");
  assert.equal(result.fields.track, "3/12");
  assert.equal(result.fields.disc, "1/2");
  assert.deepEqual(
    parsed.frames.find((frame) => frame.id === "PRIV").raw,
    unknown,
  );
  assert.deepEqual(await bytes(changed.slice(parsed.end)), audio);
  assert.equal((await readMetadata(original, mpegOptions)).fields.title, "Old");
});

test("ID3v2.3 UTF-16BE reads and writes UTF-16 without changing audio", async () => {
  const be = concat(
    Uint8Array.of(1, 254, 255),
    Uint8Array.from(
      [..."Тест"].flatMap((character) => [
        character.charCodeAt(0) >>> 8,
        character.charCodeAt(0) & 255,
      ]),
    ),
  );
  const original = mp3([id3Frame("TIT2", be, 3)], 3);
  assert.equal(
    (await readMetadata(original, mpegOptions)).fields.title,
    "Тест",
  );
  const changed = await writeMetadata(
    original,
    { title: "Книга", year: "2025", comment: "Текст", series: "Серия" },
    mpegOptions,
  );
  const parsed = await parseMp3(changed);
  assert.equal(parsed.version, 3);
  assert.equal(parsed.fields.title, "Книга");
  assert.equal(parsed.fields.year, "2025");
  assert.equal(parsed.fields.comment, "Текст");
  assert.equal(parsed.fields.series, "Серия");
  assert.deepEqual(await bytes(changed.slice(parsed.end)), audio);
});

test("APIC cover add/change/remove round trips without touching audio", async () => {
  const original = new Blob([audio]);
  const changed = await writeMetadata(
    original,
    { cover: { data: jpeg, mime: "image/jpeg" } },
    mpegOptions,
  );
  assert.deepEqual((await readMetadata(changed, mpegOptions)).cover.data, jpeg);
  const cleared = await writeMetadata(changed, { cover: null }, mpegOptions);
  assert.equal((await readMetadata(cleared, mpegOptions)).cover, undefined);
  assert.deepEqual(
    await bytes(cleared.slice((await parseMp3(cleared)).end)),
    audio,
  );
});

test("UTF-16BE user text inherits byte order when only description carries BOM", async () => {
  const be = (value) =>
    Uint8Array.from(
      [...value].flatMap((character) => [
        character.charCodeAt(0) >>> 8,
        character.charCodeAt(0) & 255,
      ]),
    );
  const data = concat(
    Uint8Array.of(1, 254, 255),
    be("SERIES"),
    new Uint8Array(2),
    be("Серия"),
  );
  const original = mp3([id3Frame("TXXX", data, 3)], 3);
  assert.equal(
    (await readMetadata(original, mpegOptions)).fields.series,
    "Серия",
  );
});

test("ID3 empty values clear only owned frames, including named comments", async () => {
  const comment = concat(
    Uint8Array.of(3),
    asciiBytes("eng"),
    utf8.encode("description"),
    Uint8Array.of(0),
    utf8.encode("Old comment"),
  );
  const original = mp3([
    id3Frame("COMM", comment),
    id3Frame("TIT2", id3Text("Old")),
    id3Frame(
      "TXXX",
      concat(
        Uint8Array.of(3),
        utf8.encode("CUSTOM"),
        Uint8Array.of(0),
        utf8.encode("Keep"),
      ),
    ),
  ]);
  const changed = await writeMetadata(
    original,
    { title: "", comment: "" },
    mpegOptions,
  );
  const parsed = await parseMp3(changed);
  assert.equal(parsed.fields.title, "");
  assert.equal(parsed.fields.comment, "");
  assert.equal(parsed.frames.filter((frame) => frame.id === "TXXX").length, 1);
});

test("ID3v2.4 footer is consumed and extended headers do not leak into MPEG payload", async () => {
  const extended = concat(syncSafe(6), Uint8Array.of(1, 0));
  const original = mp3(
    [id3Frame("TIT2", id3Text("Footer"))],
    4,
    0x50,
    extended,
  );
  const changed = await writeMetadata(original, { title: "New" }, mpegOptions),
    parsed = await parseMp3(changed);
  assert.deepEqual(await bytes(changed.slice(parsed.end)), audio);
});

test("ID3v2.3 global unsynchronization preserves decoded private frame bytes", async () => {
  const privateFrame = id3Frame(
    "PRIV",
    Uint8Array.of(1, 255, 224, 2, 255, 0, 3),
    3,
  );
  const stored = [];
  for (let index = 0; index < privateFrame.length; index++) {
    stored.push(privateFrame[index]);
    if (
      privateFrame[index] === 255 &&
      (privateFrame[index + 1] === 0 || privateFrame[index + 1] >= 224)
    )
      stored.push(0);
  }
  const original = new Blob([
    asciiBytes("ID3"),
    Uint8Array.of(3, 0, 128),
    syncSafe(stored.length),
    Uint8Array.from(stored),
    audio,
  ]);
  const changed = await writeMetadata(
      original,
      { title: "Title" },
      mpegOptions,
    ),
    parsed = await parseMp3(changed);
  assert.deepEqual(
    parsed.frames.find((frame) => frame.id === "PRIV").raw,
    privateFrame,
  );
  assert.deepEqual(await bytes(changed.slice(parsed.end)), audio);
});

test("unsafe ID3 frames, malformed tags and mislabeled non-MPEG files refuse writes", async () => {
  for (const original of [
    mp3([id3Frame("TIT2", id3Text("Compressed"), 4, [0, 8])]),
    mp3([id3Frame("CHAP", Uint8Array.of(1, 2))]),
    new Blob(["not MPEG"]),
  ]) {
    assert.equal((await readMetadata(original, mpegOptions)).editable, false);
    await assert.rejects(writeMetadata(original, { title: "No" }, mpegOptions));
  }
  await assert.rejects(
    writeMetadata(
      new Blob([audio]),
      { cover: { data: utf8.encode("fake"), mime: "image/png" } },
      mpegOptions,
    ),
    /Обложка|обложки/,
  );
});

function mp4Fixture({ trailing = false, zeroMdat = false } = {}) {
  const ftyp = mp4Box(
    "ftyp",
    asciiBytes("M4B "),
    new Uint8Array(4),
    asciiBytes("isom"),
  );
  const unknown = mp4Box(
    "----",
    mp4Box("mean", new Uint8Array(4), utf8.encode("com.example")),
    mp4Box("name", new Uint8Array(4), utf8.encode("CUSTOM")),
    mp4Box("data", uint32(1), new Uint8Array(4), utf8.encode("Preserve")),
  );
  const title = mp4Box(
    "©nam",
    mp4Box("data", uint32(1), new Uint8Array(4), utf8.encode("Old")),
  );
  const chapter = mp4Box(
    "chpl",
    Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 1, 7, 8, 9),
  );
  const track = mp4Box(
    "trak",
    mp4Box(
      "mdia",
      mp4Box(
        "minf",
        mp4Box(
          "stbl",
          mp4Box("stco", new Uint8Array(4), uint32(1), uint32(1234)),
        ),
      ),
    ),
  );
  const moov = mp4Box(
    "moov",
    track,
    mp4Box(
      "udta",
      chapter,
      mp4Box("meta", new Uint8Array(4), mp4Box("ilst", title, unknown)),
    ),
  );
  const mdat = zeroMdat
    ? concat(new Uint8Array(4), asciiBytes("mdat"), audio)
    : mp4Box("mdat", audio);
  return {
    file: new Blob(trailing ? [ftyp, mdat, moov] : [ftyp, moov, mdat]),
    unknown,
    chapter,
    track,
  };
}

test("MP4 edits preserve mdat offsets, audio bytes, chapter atoms and unknown metadata", async () => {
  const original = mp4Fixture();
  const before = await parseMp4(original.file);
  const changed = await writeMetadata(
    original.file,
    {
      title: "Новое",
      artist: "Автор",
      album: "Книга",
      albumArtist: "Авторы",
      composer: "Composer",
      year: "2026",
      track: "2/9",
      disc: "1",
      comment: "Notes",
      language: "rus",
      series: "Цикл",
      seriesIndex: "2",
      cover: { data: jpeg, mime: "image/jpeg" },
    },
    mp4Options,
  );
  const after = await parseMp4(changed);
  const oldMdat = before.top.find((atom) => atom.type === "mdat"),
    newMdat = after.top.find((atom) => atom.type === "mdat");
  assert.equal(newMdat.start, oldMdat.start);
  assert.deepEqual(
    await bytes(changed.slice(newMdat.start, newMdat.end)),
    await bytes(original.file.slice(oldMdat.start, oldMdat.end)),
  );
  assert.deepEqual(
    after.path.moovChildren.find((atom) => atom.type === "trak").raw,
    original.track,
  );
  assert.deepEqual(
    after.path.udtaChildren.find((atom) => atom.type === "chpl").raw,
    original.chapter,
  );
  assert.deepEqual(
    after.entries.find(
      (atom) =>
        atom.type === "----" &&
        new TextDecoder().decode(atom.raw).includes("com.example"),
    ).raw,
    original.unknown,
  );
  assert.equal(after.fields.title, "Новое");
  assert.equal(after.fields.track, "2/9");
  assert.equal(after.fields.seriesIndex, "2");
  assert.deepEqual(after.cover.data, jpeg);
  const again = await writeMetadata(
    changed,
    { title: "Other", cover: null },
    mp4Options,
  );
  const twice = await parseMp4(again);
  assert.equal(twice.top.filter((atom) => atom.type === "free").length, 1);
  assert.equal(twice.cover, undefined);
});

test("trailing MP4 moov is replaced without adding another free block", async () => {
  const original = mp4Fixture({ trailing: true });
  const changed = await writeMetadata(
    original.file,
    { title: "New" },
    mp4Options,
  );
  assert.equal(
    (await parseMp4(changed)).top.filter((atom) => atom.type === "free").length,
    0,
  );
  assert.equal(changed.size, original.file.size);
});

test("zero-sized final mdat becomes bounded before appending moov", async () => {
  const original = mp4Fixture({ zeroMdat: true });
  const changed = await writeMetadata(
    original.file,
    { title: "New" },
    mp4Options,
  );
  const parsed = await parseMp4(changed),
    mdat = parsed.top.find((atom) => atom.type === "mdat");
  assert.equal(mdat.originalSize, audio.length + 8);
  assert.deepEqual(await bytes(changed.slice(mdat.start + 8, mdat.end)), audio);
});

test("fragmented/encrypted MP4 and invalid track values refuse edits", async () => {
  const fragmented = new Blob([
    mp4Box("ftyp", asciiBytes("isom")),
    mp4Box("moof"),
    mp4Box("mdat", audio),
  ]);
  assert.equal((await readMetadata(fragmented, mp4Options)).editable, false);
  await assert.rejects(
    writeMetadata(fragmented, { title: "No" }, mp4Options),
    /Фрагментированный/,
  );
  await assert.rejects(
    writeMetadata(mp4Fixture().file, { track: "bad" }, mp4Options),
    /Номер дорожки/,
  );
});

test("EPUB ZIP preserves arbitrary member bytes and stores mimetype first without compression", async () => {
  const files = {
    mimetype: utf8.encode("application/epub+zip"),
    123: Uint8Array.of(0, 255, 1),
    "OPS/body.xhtml": utf8.encode("<p>Content &amp; text</p>"),
  };
  const zip = writeBookZip(files),
    raw = await bytes(zip),
    view = new DataView(raw.buffer);
  assert.equal(view.getUint16(8, true), 0);
  assert.equal(
    new TextDecoder().decode(raw.subarray(30, 30 + view.getUint16(26, true))),
    "mimetype",
  );
  const read = await readBookZip(zip);
  assert.deepEqual(read["123"], files["123"]);
  assert.deepEqual(read["OPS/body.xhtml"], files["OPS/body.xhtml"]);
});

test("EPUB ZIP CRC detects corruption and refuses zip-slip names", async () => {
  const archive = writeBookZip({
    mimetype: utf8.encode("application/epub+zip"),
    "book.txt": utf8.encode("abc"),
  });
  const raw = await bytes(archive);
  raw[38] ^= 1;
  await assert.rejects(readBookZip(new Blob([raw])), /контрольная сумма/);
  assert.throws(
    () =>
      writeBookZip({
        mimetype: utf8.encode("application/epub+zip"),
        "../bad": Uint8Array.of(1),
      }),
    /небезопасный/,
  );
});

test("EPUB decompression enforces actual sizes when the central directory lies", async () => {
  const archive = writeBookZip({
    mimetype: utf8.encode("application/epub+zip"),
    "OPS/large.xml": utf8.encode("x".repeat(200000)),
  });
  const raw = await bytes(archive),
    view = new DataView(raw.buffer);
  let offset = view.getUint32(raw.length - 6, true);
  for (let index = 0; index < 2; index++) {
    const length = view.getUint16(offset + 28, true);
    const name = new TextDecoder().decode(
      raw.subarray(offset + 46, offset + 46 + length),
    );
    if (name === "OPS/large.xml") view.setUint32(offset + 24, 1, true);
    offset +=
      46 +
      length +
      view.getUint16(offset + 30, true) +
      view.getUint16(offset + 32, true);
  }
  await assert.rejects(readBookZip(new Blob([raw])), /безопасного размера/);
});

test("ebook unsupported fields fail explicitly, and unsupported file types remain read-only", async () => {
  await assert.rejects(
    writeMetadata(
      new Blob(["XML"]),
      { album: "Not standard" },
      { filename: "book.fb2" },
    ),
    /не поддерживается/,
  );
  const result = await readMetadata(new Blob(["PDF"]), {
    filename: "book.pdf",
  });
  assert.equal(result.supported, false);
  assert.equal(result.editable, false);
  assert.deepEqual(result.editableFields, []);
});

function oldTag() {
  const v1 = new Uint8Array(128);
  v1.set(asciiBytes("TAG"));
  v1.set(asciiBytes("First"), 3);
  v1.set(asciiBytes("Author"), 33);
  v1.set(asciiBytes("Album"), 63);
  v1.set(asciiBytes("2003"), 93);
  v1.set(asciiBytes("Narration"), 97);
  v1[126] = 7;
  v1[127] = 101;
  return v1;
}

test("adding ID3v2 to an ID3v1.1 track keeps unedited tags visible and the tail intact", async () => {
  const tail = oldTag();
  const original = new Blob([audio, tail]);
  assert.equal((await parseMp3(original)).fields.track, "7");
  const changed = await writeMetadata(
    original,
    { track: "01/10" },
    mpegOptions,
  );
  const parsed = await parseMp3(changed);
  assert.equal(parsed.fields.title, "First");
  assert.equal(parsed.fields.artist, "Author");
  assert.equal(parsed.fields.album, "Album");
  assert.equal(parsed.fields.year, "2003");
  assert.equal(parsed.fields.genre, "101");
  assert.equal(parsed.fields.comment, "Narration");
  assert.equal(parsed.fields.track, "01/10");
  assert.deepEqual(await bytes(changed.slice(parsed.end)), concat(audio, tail));
});

test("selective clearing also affects ID3v1, retaining unselected legacy fields and MPEG bytes", async () => {
  const tail = oldTag();
  const original = new Blob([audio, tail]);
  const dual = await writeMetadata(
    original,
    { artist: "New author" },
    mpegOptions,
  );
  const cleared = await writeMetadata(
    dual,
    { title: "", genre: "", comment: "" },
    mpegOptions,
  );
  const parsed = await parseMp3(cleared);
  assert.equal(parsed.fields.artist, "New author");
  assert.equal(parsed.fields.track, "7");
  assert.equal(parsed.fields.title, "");
  assert.equal(parsed.fields.genre, "");
  assert.equal(parsed.fields.comment, "");
  tail.fill(0, 3, 33);
  tail.fill(0, 97, 125);
  tail[127] = 255;
  assert.deepEqual(await bytes(cleared.slice(parsed.end)), concat(audio, tail));
  const all = await writeMetadata(
    cleared,
    {
      title: "",
      artist: "",
      album: "",
      comment: "",
      genre: "",
      track: "",
      year: "",
    },
    mpegOptions,
  );
  const clean = await parseMp3(all);
  assert.equal(clean.legacy, null);
  assert.deepEqual(await bytes(all.slice(clean.end)), audio);
});

test("ID3v1.0 comments use all 30 bytes and a track clear never truncates one", async () => {
  const tail = oldTag();
  const comment = "012345678901234567890123456789";
  tail.set(asciiBytes(comment), 97);
  const changed = await writeMetadata(
    new Blob([audio, tail]),
    { track: "" },
    mpegOptions,
  );
  const parsed = await parseMp3(changed);
  assert.equal(parsed.fields.comment, comment);
  assert.equal(parsed.fields.track, "");
  assert.deepEqual(await bytes(changed.slice(parsed.end)), concat(audio, tail));
});

test("a TAG marker embedded in binary payload is never stripped as ID3v1", async () => {
  const tail = oldTag();
  tail[70] = 0x1c;
  const changed = await writeMetadata(
    new Blob([audio, tail]),
    {
      title: "",
      artist: "",
      album: "",
      comment: "",
      genre: "",
      track: "",
      year: "",
    },
    mpegOptions,
  );
  const parsed = await parseMp3(changed);
  assert.equal(parsed.legacy, null);
  assert.deepEqual(await bytes(changed.slice(parsed.end)), concat(audio, tail));
});

test("ID3v2.3/2.4 narrator reads aliases and edits the canonical TXXX independently from TCOM", async () => {
  for (const version of [3, 4]) {
    const custom = (name, value) =>
      id3Frame("TXXX", id3Text(name + "\0" + value, version), version);
    const original = mp3(
      [
        custom("Reader", "Ольга"),
        custom("Narrator", "Иван"),
        custom("NARRATOR", "Иван"),
        custom("Reader ID", "keep"),
        id3Frame("TCOM", id3Text("Композитор", version), version),
      ],
      version,
    );
    const before = await readMetadata(original, mpegOptions);
    assert.ok(before.editableFields.includes("narrator"));
    assert.equal(before.fields.narrator, "Ольга; Иван");
    assert.equal(before.fields.composer, "Композитор");
    const unrelated = await writeMetadata(
      original,
      { title: "Другая глава" },
      mpegOptions,
    );
    assert.equal(
      (await readMetadata(unrelated, mpegOptions)).fields.narrator,
      "Ольга; Иван",
    );
    const changed = await writeMetadata(
      unrelated,
      { narrator: "Новый чтец" },
      mpegOptions,
    );
    const parsed = await parseMp3(changed);
    assert.equal(parsed.fields.narrator, "Новый чтец");
    assert.equal(parsed.fields.composer, "Композитор");
    assert.deepEqual(
      parsed.frames.filter((f) => f.id === "TXXX").map((f) => f.description),
      ["Reader ID", "NARRATOR"],
    );
    assert.deepEqual(await bytes(changed.slice(parsed.end)), audio);
    const cleared = await writeMetadata(changed, { narrator: "" }, mpegOptions);
    const after = await parseMp3(cleared);
    assert.equal(after.fields.narrator, "");
    assert.equal(after.fields.composer, "Композитор");
    assert.deepEqual(
      after.frames.filter((f) => f.id === "TXXX").map((f) => f.description),
      ["Reader ID"],
    );
  }
});

test("M4B, M4A and MP4 keep narrator in an iTunes freeform independent of the composer", async () => {
  const original = mp4Fixture().file;
  for (const extension of ["m4b", "m4a", "mp4"]) {
    const options = { filename: "Том 2." + extension };
    const added = await writeMetadata(
      original,
      { composer: "Музыка", narrator: "Читает Иван" },
      options,
    );
    const readBack = await readMetadata(added, options);
    assert.ok(readBack.editableFields.includes("narrator"));
    assert.equal(readBack.fields.narrator, "Читает Иван");
    assert.equal(readBack.fields.composer, "Музыка");
    const parsed = await parseMp4(added);
    assert.ok(
      parsed.entries.some(
        (entry) =>
          entry.type === "----" &&
          new TextDecoder().decode(entry.raw).includes("NARRATOR"),
      ),
    );
    const changed = await writeMetadata(
      added,
      { composer: "Другой композитор" },
      options,
    );
    assert.equal(
      (await readMetadata(changed, options)).fields.narrator,
      "Читает Иван",
    );
    const cleared = await writeMetadata(changed, { narrator: "" }, options);
    const after = await parseMp4(cleared);
    assert.equal(after.fields.narrator, "");
    assert.equal(after.fields.composer, "Другой композитор");
    const mdat = after.top.find((atom) => atom.type === "mdat");
    assert.deepEqual(
      await bytes(cleared.slice(mdat.start + mdat.header, mdat.end)),
      audio,
    );
  }
});

test("MP4 reader aliases honor the metadata namespace and retain unrelated freeforms", async () => {
  const item = (namespace, name, value) =>
    mp4Box(
      "----",
      mp4Box("mean", new Uint8Array(4), utf8.encode(namespace)),
      mp4Box("name", new Uint8Array(4), utf8.encode(name)),
      mp4Box("data", uint32(1), new Uint8Array(4), utf8.encode(value)),
    );
  const keep = item("com.other", "READER", "Private");
  const original = new Blob([
    mp4Box("ftyp", asciiBytes("M4A ")),
    mp4Box("mdat", audio),
    mp4Box(
      "moov",
      mp4Box(
        "udta",
        mp4Box(
          "meta",
          new Uint8Array(4),
          mp4Box(
            "ilst",
            item("com.apple.iTunes", "reader", "Первый"),
            item("com.apple.iTunes", "Narrator", "Второй"),
            keep,
          ),
        ),
      ),
    ),
  ]);
  const before = await parseMp4(original);
  assert.equal(before.fields.narrator, "Первый; Второй");
  const after = await parseMp4(
    await writeMetadata(original, { narrator: "Новый" }, mp4Options),
  );
  assert.equal(after.fields.narrator, "Новый");
  assert.equal(after.entries.length, 2);
  assert.deepEqual(after.entries[0].raw, keep);
});

test("narrator cannot be written to text books", async () => {
  for (const filename of ["book.epub", "book.fb2"]) {
    await assert.rejects(
      writeMetadata(new Blob(), { narrator: "Имя" }, { filename }),
      /не поддерживается/,
    );
  }
});
