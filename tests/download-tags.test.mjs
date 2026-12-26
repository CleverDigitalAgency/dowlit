import test from "node:test";
import assert from "node:assert/strict";
import { chapterName } from "../src/chapter-name.js";
import { prepareDownloadAudio, readMp3Chapter } from "../src/download-tags.js";
import {
  asciiBytes,
  concat,
  syncSafe,
  uint32,
  utf8,
} from "../src/metadata-common.js";
import { parseMp3, writeMp3 } from "../src/metadata-id3.js";
import { mp4Box, parseMp4 } from "../src/metadata-mp4.js";

const book = {
  title: "Сады. История садов",
  authors: ["Автор Первый", "Автор Второй"],
  narrators: ["Голос Первый", "Голос Второй"],
  series: [{ name: "Путешествия", order: 3 }],
  year: 2025,
};
const jpeg = Uint8Array.of(255, 216, 255, 224, 0, 0, 255, 217);
const sample = concat(Uint8Array.of(255, 251, 144, 68), new Uint8Array(413));
const options = {
  format: "mp3-128",
  book,
  track: 2,
  total: 16,
  cover: new Blob([jpeg]),
};
const bytes = async (blob) => new Uint8Array(await blob.arrayBuffer());
function frame(type, data, flags = 0) {
  return concat(
    asciiBytes(type),
    syncSafe(data.length),
    Uint8Array.of(flags, 0),
    data,
  );
}
function mp3(...frames) {
  const tags = concat(...frames);
  return new Blob([
    asciiBytes("ID3"),
    Uint8Array.of(4, 0, 0),
    syncSafe(tags.length),
    tags,
    sample,
  ]);
}
const title = (value) =>
  frame("TIT2", concat(Uint8Array.of(3), utf8.encode(value)));
const m4a = (...entries) =>
  new Blob([
    mp4Box("ftyp", asciiBytes("M4A ")),
    mp4Box(
      "moov",
      mp4Box(
        "udta",
        mp4Box("chpl", Uint8Array.of(1, 2, 3)),
        mp4Box("meta", uint32(0), mp4Box("ilst", ...entries)),
      ),
    ),
    mp4Box("mdat", sample),
  ]);

test("chapter names discard technical labels, album repetitions and control characters", () => {
  for (const text of [
    "",
    null,
    "00",
    "01.mp3",
    "Глава 01",
    "Часть 0001",
    "track002",
    "Track 01/16",
    "CD1_Track03",
    "01 [12345678-abcdef01].mp3",
    book.title,
    "Сады",
    "01 — Сады. История садов",
    "Сады — Трек 02",
    "Без названия",
    "unknown track",
    "https://example.org/audio.mp3",
    "../other",
  ])
    assert.equal(chapterName(text, book), "", String(text));
  for (const [raw, expected] of [
    ["001 — Предисловие.mp3", "Предисловие"],
    ["1 Введение.mp3", "Введение"],
    ["Глава 3: Письма к другу", "Письма к другу"],
    ["Часть 01 — Глава 2. Сады Европы", "Сады Европы"],
    ["01_Городские_сады.mp3", "Городские сады"],
    ["Сады. История садов — Пролог", "Пролог"],
    ["12 стульев", "12 стульев"],
    ["1984 год", "1984 год"],
    ["Глава 4 — Ночь\u0000в\u202eсаду", "Ночь в саду"],
  ])
    assert.equal(chapterName(raw, book), expected, raw);
});

test("MP3 download reads a chapter even with tags disabled and does not mutate the Blob", async () => {
  const original = mp3(title("Глава 4. Истоки"));
  assert.equal(await readMp3Chapter(original, book), "Истоки");
  const result = await prepareDownloadAudio(original, {
    ...options,
    writeTags: false,
  });
  assert.equal(result.chapter, "Истоки");
  assert.equal(result.blob, original);
  assert.equal(result.changed, false);
  assert.equal(result.warning, "");
  assert.equal(await readMp3Chapter(mp3(title(book.title)), book), "");
  assert.equal(await readMp3Chapter(new Blob(["invalid"]), book), "");
});

test("MP3 download fills book metadata, preserves named chapter, private frames and audio", async () => {
  const privateFrame = frame("PRIV", Uint8Array.of(0, 1, 0, 255, 12));
  const original = mp3(title("03. Глава 4. Истоки"), privateFrame);
  const result = await prepareDownloadAudio(original, {
    ...options,
    chapter: "Другое название",
  });
  assert.equal(result.warning, "");
  assert.equal(result.changed, true);
  assert.equal(result.chapter, "Истоки");
  const edited = await parseMp3(result.blob);
  assert.equal(edited.fields.title, "03. Глава 4. Истоки");
  assert.equal(edited.fields.artist, book.authors.join(", "));
  assert.equal(edited.fields.albumArtist, edited.fields.artist);
  assert.equal(edited.fields.album, book.title);
  assert.equal(edited.fields.narrator, book.narrators.join(", "));
  assert.equal(edited.fields.track, "002/16");
  assert.equal(edited.fields.series, "Путешествия");
  assert.equal(edited.fields.seriesIndex, "3");
  assert.equal(edited.fields.year, "2025");
  assert.deepEqual(edited.cover.data, jpeg);
  assert.deepEqual(
    edited.frames.find((f) => f.id === "PRIV").raw,
    privateFrame,
  );
  assert.deepEqual(await bytes(result.blob.slice(edited.end)), sample);
  const repeated = await prepareDownloadAudio(result.blob, options);
  assert.equal(repeated.changed, false);
  assert.equal(repeated.blob, result.blob);
});

test("numeric placeholders never become guessed chapter names, and existing art stays untouched", async () => {
  const picture = Uint8Array.of(255, 216, 255, 12, 255, 217);
  const original = await writeMp3(mp3(title("Track 01")), {
    cover: { data: picture, mime: "image/jpeg" },
    year: "2025-03-07",
  });
  const result = await prepareDownloadAudio(original, options);
  const edited = await parseMp3(result.blob);
  assert.equal(result.chapter, "");
  assert.equal(edited.fields.title, "Часть 002");
  assert.equal(edited.fields.year, "2025-03-07");
  assert.deepEqual(edited.cover.data, picture);
  assert.equal(await readMp3Chapter(result.blob, book), "");
  const named = await prepareDownloadAudio(original, {
    ...options,
    chapter: "Глава 5. Обратно домой",
  });
  assert.equal(named.chapter, "Обратно домой");
  assert.equal((await parseMp3(named.blob)).fields.title, named.chapter);
});

test("M4B and M4A metadata retain original media offsets, audio, chapter table and opaque metadata", async () => {
  const unknown = mp4Box(
    "xtra",
    mp4Box("data", uint32(1), uint32(0), utf8.encode("other")),
  );
  const original = m4a(unknown);
  const before = await parseMp4(original);
  for (const format of ["m4b", "m4a"]) {
    const result = await prepareDownloadAudio(original, {
      ...options,
      format,
      track: 1,
      total: 1,
    });
    assert.equal(result.warning, "");
    assert.equal(result.changed, true);
    const parsed = await parseMp4(result.blob);
    assert.equal(parsed.fields.title, book.title);
    assert.equal(parsed.fields.artist, book.authors.join(", "));
    assert.equal(parsed.fields.narrator, book.narrators.join(", "));
    assert.equal(parsed.fields.album, book.title);
    assert.equal(parsed.fields.seriesIndex, "3");
    assert.equal(parsed.fields.track, "1/1");
    assert.deepEqual(parsed.cover.data, jpeg);
    const data = parsed.top.find((a) => a.type === "mdat");
    assert.equal(data.start, before.top.find((a) => a.type === "mdat").start);
    assert.deepEqual(
      await bytes(result.blob.slice(data.start + data.header, data.end)),
      sample,
    );
    assert.deepEqual(
      parsed.entries.find((a) => a.type === "xtra").raw,
      unknown,
    );
    assert.deepEqual(
      parsed.path.udtaChildren.find((a) => a.type === "chpl").raw,
      before.path.udtaChildren.find((a) => a.type === "chpl").raw,
    );
  }
});

test("unrecognized MP4 artwork is retained even when a replacement image is available", async () => {
  const art = mp4Box(
    "covr",
    mp4Box("data", uint32(12), uint32(0), Uint8Array.of(12, 34, 56)),
  );
  const original = m4a(art);
  const result = await prepareDownloadAudio(original, {
    ...options,
    format: "m4b",
  });
  const parsed = await parseMp4(result.blob);
  assert.deepEqual(
    parsed.entries
      .filter((entry) => entry.type === "covr")
      .map((entry) => entry.raw),
    [art],
  );
  assert.equal(parsed.fields.album, book.title);
});

test("damaged, protected, chapter-offset or read-only sources keep their exact original bytes", async () => {
  for (const [original, format] of [
    [new Blob(["not MP3"]), "mp3"],
    [mp3(frame("CHAP", Uint8Array.of(1))), "mp3"],
    [mp3(frame("TIT2", Uint8Array.of(3, 65), 0x10)), "mp3"],
    [new Blob([m4a(), mp4Box("moof")]), "m4b"],
    [new Blob([m4a(), mp4Box("pssh")]), "m4a"],
  ]) {
    const result = await prepareDownloadAudio(original, { ...options, format });
    assert.equal(result.changed, false);
    assert.equal(result.blob, original);
    assert.ok(result.warning);
  }
  const archive = new Blob(["PK"]);
  assert.equal(
    (await prepareDownloadAudio(archive, { ...options, format: "mp3-zip" }))
      .blob,
    archive,
  );
});

test("bad optional artwork does not prevent the ordinary tags from being saved", async () => {
  const result = await prepareDownloadAudio(mp3(), {
    ...options,
    cover: new Blob(["not an image"]),
  });
  assert.ok(result.warning);
  const parsed = await parseMp3(result.blob);
  assert.equal(parsed.cover, undefined);
  assert.equal(parsed.fields.album, book.title);
});

test("a large cover is reduced only once for all tracks without replacing the source image", async (t) => {
  let decoded = 0,
    closed = 0;
  function replace(name, value) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() =>
      original
        ? Object.defineProperty(globalThis, name, original)
        : delete globalThis[name],
    );
  }
  const cover = new Blob([jpeg, new Uint8Array(512 * 1024)]);
  replace("createImageBitmap", async (input) => {
    assert.equal(input, cover);
    decoded++;
    return {
      width: 1800,
      height: 2400,
      close() {
        closed++;
      },
    };
  });
  replace(
    "OffscreenCanvas",
    class {
      constructor(width, height) {
        assert.deepEqual([width, height], [576, 768]);
      }
      getContext() {
        return { fillRect() {}, drawImage() {} };
      }
      convertToBlob() {
        return new Blob([jpeg]);
      }
    },
  );
  const prepared = await Promise.all(
    [1, 2].map((track) =>
      prepareDownloadAudio(mp3(), { ...options, track, cover }),
    ),
  );
  assert.equal(decoded, 1);
  assert.equal(closed, 1);
  assert.equal(cover.size, 512 * 1024 + jpeg.length);
  for (const item of prepared)
    assert.deepEqual((await parseMp3(item.blob)).cover.data, jpeg);
});

test("a fresh MP3 gets ID3v2.3, Cyrillic UTF-16 and a four-digit track in a 1000-part edition", async () => {
  const source = new Blob([sample]);
  const result = await prepareDownloadAudio(source, {
    ...options,
    track: 1,
    total: 1000,
  });
  const parsed = await parseMp3(result.blob);
  assert.equal(parsed.version, 3);
  assert.equal(parsed.fields.track, "0001/1000");
  assert.equal(parsed.fields.title, "Часть 0001");
  assert.equal(parsed.fields.album, book.title);
  assert.equal(parsed.frames.find((frame) => frame.id === "TALB").data[0], 1);
  assert.deepEqual(await bytes(result.blob.slice(parsed.end)), sample);
  const modern = await prepareDownloadAudio(mp3(title("Послесловие")), options);
  assert.equal((await parseMp3(modern.blob)).version, 4);
});

test("reads metadata slices only, respects cancellation before and during preparation", async () => {
  let maxRead = 0;
  class MonitoredBlob extends Blob {
    arrayBuffer() {
      throw new Error("Attempted to buffer all audio");
    }
    slice(...args) {
      const part = super.slice(...args);
      const read = part.arrayBuffer.bind(part);
      part.arrayBuffer = () => {
        maxRead = Math.max(maxRead, part.size);
        return read();
      };
      return part;
    }
  }
  const original = new MonitoredBlob([sample, new Uint8Array(1024 * 1024)]);
  const result = await prepareDownloadAudio(original, options);
  assert.equal(result.changed, true);
  assert.ok(maxRead <= 138);
  const controller = new AbortController();
  const pending = prepareDownloadAudio(original, {
    ...options,
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(
    prepareDownloadAudio(original, { signal: controller.signal }),
    { name: "AbortError" },
  );
  await assert.rejects(readMp3Chapter(original, book, controller.signal), {
    name: "AbortError",
  });
});
