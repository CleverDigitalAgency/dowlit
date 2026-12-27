import test from "node:test";
import assert from "node:assert/strict";
import {
  changedFile,
  planNames,
  readyChanges,
} from "../src/optimizer-names.js";
import { readMetadata, writeMetadata } from "../src/metadata.js";
import { asciiBytes, uint32 } from "../src/metadata-common.js";
import { mp4Box } from "../src/metadata-mp4.js";

const audio = Uint8Array.of(255, 251, 144, 0, ...new Uint8Array(413));
const mp3 = new File([audio], "a.mp3");
const jpg = new File(
  [Uint8Array.of(255, 216, 255, 224, 0, 0, 255, 217)],
  "cover.jpg",
);
const m4b = new File(
  [
    mp4Box("ftyp", asciiBytes("M4A ")),
    mp4Box(
      "moov",
      mp4Box(
        "udta",
        mp4Box("chpl", Uint8Array.of(1, 2, 3)),
        mp4Box("meta", uint32(0), mp4Box("ilst")),
      ),
    ),
    mp4Box("mdat", audio),
  ],
  "a.m4b",
);
const book = {
  base: "Автор/Старое имя",
  title: "Звезд не хватит на всех. Коллапс Буферной Зоны",
  series: [{ name: "Звезд не хватит на всех", order: 4 }],
  id: "65260901",
  editionSuffix: "65260901",
  authors: ["Автор"],
  narrators: ["Чтец"],
  year: 2020,
};
const dest = "Автор/Звезд не хватит на всех/04 — Коллапс Буферной Зоны";
const row = (path, file = mp3) => ({ path: book.base + "/" + path, file });

test("one edition moves as a unit, sorting 00-based tracks per tier and preserving non-audio files", async () => {
  const rows = [
    row("mp3-128/01 [12345678-abcdef01].mp3"),
    row("mp3-128/00. Вступление.mp3"),
    row("mp3-64/01.mp3"),
    row("book.json", new Blob(["{}"])),
    row("cover.jpg", jpg),
    row("epub/Книга.epub", new Blob()),
    row("mp3-zip/Книга.zip", new Blob()),
  ];
  const { items, warnings } = await planNames(book, rows);
  assert.deepEqual(warnings, []);
  assert.deepEqual(
    items.map((i) => i.from),
    rows.map((r) => r.path),
  );
  assert.deepEqual(
    items.map((i) => i.to),
    [
      "mp3-128/002.mp3",
      "mp3-128/001 — Вступление.mp3",
      "mp3-64/001.mp3",
      "book.json",
      "cover.jpg",
      "epub/Книга.epub",
      "mp3-zip/Книга.zip",
    ].map((p) => dest + "/" + p),
  );
  assert.deepEqual(items[1].changes, {
    title: "Вступление",
    track: "001/2",
    artist: "Автор",
    albumArtist: "Автор",
    album: book.title,
    narrator: "Чтец",
    year: "2020",
    series: book.series[0].name,
    seriesIndex: "4",
    cover: true,
  });
  assert.equal(items[2].changes.track, "001/1");
  assert.deepEqual(
    items.slice(3).map((i) => i.changes),
    [{}, {}, {}, {}],
  );
  assert.deepEqual(JSON.parse(JSON.stringify(items)), items);
  assert.equal(items[1].fields.cover, false);
});

test("selected fields only, no source mutation, cover does not get replaced on subsequent passes", async () => {
  const file = await writeMetadata(
    mp3,
    { title: "01. Лес", artist: "Имя", comment: "Заметка" },
    { filename: "one.mp3" },
  );
  const {
    items: [item],
  } = await planNames(book, [row("001.mp3", file), row("cover.jpg", jpg)]);
  assert.equal(item.fields.title, "01. Лес");
  assert.equal(item.to, dest + "/001 — Лес.mp3");
  assert.equal(item.changes.title, undefined);
  const selection = { year: item.changes.year, cover: true };
  const result = await changedFile(file, item.from, selection, jpg);
  const read = (f) => readMetadata(f, { filename: item.from });
  const original = await read(file),
    updated = await read(result);
  assert.equal(original.cover, undefined);
  assert.equal(original.fields.year, "");
  assert.deepEqual(updated.fields, { ...original.fields, year: "2020" });
  assert.equal(updated.cover.mime, "image/jpeg");
  assert.deepEqual(
    new Uint8Array(await result.slice(-audio.length).arrayBuffer()),
    audio,
  );
  assert.deepEqual(selection, { year: "2020", cover: true });
  assert.equal((await readyChanges(selection, jpg)).cover.mime, "image/jpeg");
  const again = await planNames({ ...book, base: dest }, [
    { path: item.to, file: result },
    { path: dest + "/cover.jpg", file: jpg },
  ]);
  assert.equal(again.items[0].changes.cover, undefined);
  assert.equal(again.items[0].fields.cover, true);
  assert.equal(again.items[0].to, item.to);
  await assert.rejects(readyChanges(selection, null), /обложку/);
});

test("M4B holds its own track, Russian series subtitle, year and narrator, preserving chapter atoms", async () => {
  const title = "Трансерфинг реальности. Ступень III: Вперед в прошлое";
  const input = {
    ...book,
    title,
    series: [{ name: "Трансерфинг реальности: ступени I-V", order: 3 }],
    editionSuffix: "175713",
  };
  const rows = [
    row("m4b/Книга.m4b", m4b),
    row("mp3-128/01.mp3"),
    row("mp3-128/02.mp3"),
  ];
  const {
    items: [item],
    warnings,
  } = await planNames(input, rows);
  assert.deepEqual(warnings, []);
  assert.match(item.to, /03 — Вперед в прошлое\/m4b\/Книга\.m4b$/u);
  assert.equal(item.changes.track, "1/1");
  const result = await changedFile(m4b, item.from, item.changes);
  const tags = await readMetadata(result, { filename: item.to });
  assert.equal(tags.fields.narrator, "Чтец");
  assert.equal(tags.fields.seriesIndex, "3");
  assert.equal(tags.fields.title, title);
  assert.ok(
    Buffer.from(await result.arrayBuffer()).includes(
      Buffer.from("chpl\x01\x02\x03"),
    ),
  );
  const again = await planNames(
    { ...input, base: item.to.split("/").slice(0, -2).join("/") },
    [{ path: item.to, file: result }],
  );
  assert.deepEqual(again.items[0].changes, {});
});

test("manifest keys preserve missing chapter numbers without mixing alternate versions", async () => {
  const files = [1, 2, 3].map((n) => ({
    format: "mp3-128",
    key: "k" + n,
    track: n,
    filename: "track.mp3",
    chapter: n === 3 ? "Ветер" : "",
  }));
  const selected = [
    { ...row("mp3-128/x.mp3"), fileKey: "k3" },
    { ...row("mp3-128/y.mp3"), fileKey: "k1" },
  ];
  const { items, warnings } = await planNames({ ...book, files }, selected);
  assert.deepEqual(warnings, []);
  assert.equal(items[0].to, dest + "/mp3-128/003 — Ветер.mp3");
  assert.equal(items[0].changes.track, "003/3");
  assert.equal(items[1].to, dest + "/mp3-128/001.mp3");
});

test("ambiguous groups are left alone with a warning and book.json is not moved away", async () => {
  const other = await writeMetadata(
    mp3,
    { album: "Другой том" },
    { filename: "two.mp3" },
  );
  const one = await writeMetadata(
    mp3,
    { album: "Первый том" },
    { filename: "one.mp3" },
  );
  for (const rows of [
    [row("01.mp3"), row("01 — Введение.mp3")],
    [row("01.mp3"), row("03.mp3")],
    [row("01.mp3", one), row("02.mp3", other)],
    [row("01.mp3", new Blob(["bad"]))],
    [row("../01.mp3")],
    [{ path: "Иная книга/01.mp3", file: mp3 }],
    [{ ...row("01.mp3"), bookId: 45 }],
  ]) {
    const result = await planNames(book, [
      ...rows,
      row("book.json", new Blob(["{}"])),
    ]);
    assert.ok(result.warnings.length);
    for (const item of result.items) {
      assert.equal(item.from, item.to);
      assert.deepEqual(item.changes, {});
    }
  }
});

test("aborting before analysis reads no tracks", async () => {
  await assert.rejects(
    planNames(book, [row("01.mp3")], { signal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
});

test("global manifest positions supersede imported CD numbers, never touching audio inside ZIP", async () => {
  const rows = [];
  const files = [];
  for (let n = 1; n <= 3; n++) {
    const tagged = await writeMetadata(
      mp3,
      {
        title:
          n === 1
            ? "1 Введение"
            : n === 2
              ? "02 — Глава 2. Основы"
              : "Часть 003",
        album: "Диск " + n,
        track: "1/1",
        ...(n === 3 ? {} : { disc: n + "/3" }),
      },
      { filename: "track.mp3" },
    );
    const track = row("mp3-128/00" + n + ".mp3", tagged);
    rows.push(track);
    files.push({
      key: "key" + n,
      format: "mp3-128",
      path: track.path,
      track: n,
    });
  }
  const archive = row("mp3-zip/Запись.mp3.zip", new Blob(["unchanged"]));
  const result = await planNames({ ...book, files }, [...rows, archive]);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(
    result.items.map((i) => i.changes.disc),
    ["1/1", "1/1", undefined, undefined],
  );
  assert.deepEqual(
    result.items.map((i) => i.changes.track),
    ["001/3", "002/3", "003/3", undefined],
  );
  assert.deepEqual(
    result.items.map((i) => i.to.split("/").pop()),
    ["001 — Введение.mp3", "002 — Основы.mp3", "003.mp3", "Запись.mp3.zip"],
  );
  assert.deepEqual(result.items[3].changes, {});
  const partial = await planNames({ ...book, files }, rows.slice(0, 2));
  assert.ok(partial.warnings.length);
  assert.ok(partial.items.every((i) => !Object.keys(i.changes).length));
  const next = await changedFile(
    rows[1].file,
    rows[1].path,
    result.items[1].changes,
  );
  const parsed = await readMetadata(next, { filename: "second.mp3" });
  assert.equal(parsed.fields.disc, "1/1");
  assert.equal(parsed.fields.track, "002/3");
});

test("a broken cover does not prevent renaming or pollute the plan with binary data", async () => {
  const result = await planNames(book, [
    row("00.mp3"),
    row("cover.jpg", new Blob(["no"])),
  ]);
  assert.match(result.warnings.join(" "), /cover.jpg/);
  assert.equal(result.items[0].changes.cover, undefined);
  assert.equal(result.items[0].to, dest + "/001.mp3");
});

test("a whole-book MP4 uses the full title, never a stripped number or provider label", async () => {
  for (const ext of ["m4b", "m4a", "mp4"]) {
    const title = "7 дорог. История экспедиции";
    const file = await writeMetadata(
      m4b,
      { title, album: title },
      { filename: "a." + ext },
    );
    const path = "7 дорог. История экспедиции." + ext;
    const first = await planNames({ ...book, title }, [row(path, file)]);
    assert.deepEqual(first.warnings, []);
    assert.equal(first.items[0].changes.track, "1/1");
    assert.equal(first.items[0].changes.title, undefined);
    const source = row("Запись." + ext, file);
    const input = {
      ...book,
      title: "Семь дорог",
      files: [
        {
          key: "file",
          format: ext,
          path: source.path,
          filename: "123_the_roads." + ext,
          chapter: "the roads",
        },
      ],
    };
    const {
      items: [item],
    } = await planNames(input, [source]);
    assert.equal(item.changes.title, input.title);
    const updated = await changedFile(file, item.from, item.changes);
    const next = await planNames(input, [{ ...source, file: updated }]);
    assert.deepEqual(next.items[0].changes, {});
  }
});

test("single MP3 keeps a numeric book title and drops a provider date from autogenerated names", async () => {
  const base = "7 дорог. История экспедиции";
  const file = await writeMetadata(mp3, { title: base }, { filename: "a.mp3" });
  const {
    items: [first],
  } = await planNames({ ...book, title: base + ". Рассказы" }, [
    row("001 — История экспедиции.mp3", file),
  ]);
  assert.equal(first.to.split("/").pop(), "001 — " + base + ".mp3");
  assert.equal(first.changes.title, undefined);
  const full = await planNames({ ...book, title: base }, [
    row(base + ".mp3", file),
  ]);
  assert.deepEqual(full.warnings, []);
  assert.equal(full.items[0].changes.title, undefined);
  assert.equal(full.items[0].to.split("/").pop(), "001.mp3");
  const original = row("001 — 2000 02 14 Audio.mp3");
  const files = [
    {
      key: "k",
      format: "mp3",
      path: original.path,
      filename: "2000_02_14_Audio.mp3",
      chapter: "2000 02 14 Audio",
    },
  ];
  const {
    items: [item],
  } = await planNames({ ...book, files }, [original]);
  assert.equal(item.changes.title, book.title);
  assert.equal(item.to.split("/").pop(), "001.mp3");
});

test("legacy Russian ID3 titles are readable without touching foreign names, chapter and disc numbers", async () => {
  const names = [
    "Ïèñüìî 12",
    "Ãëàâà 4. ×àñòü 2.",
    "Часть 1. Глава 5",
    "À bientôt",
    "01 07",
  ];
  const rows = await Promise.all(
    names.map(async (title, i) =>
      row(
        "00" + (i + 1) + ".mp3",
        await writeMetadata(mp3, { title }, { filename: "a.mp3" }),
      ),
    ),
  );
  const { items } = await planNames(book, rows);
  assert.deepEqual(
    items.map((i) => i.changes.title),
    ["Письмо 12", "Глава 4. Часть 2.", undefined, undefined, undefined],
  );
  assert.deepEqual(
    items.map((i) => i.to.split("/").pop()),
    [
      "001 — Письмо 12.mp3",
      "002.mp3",
      "003.mp3",
      "004 — À bientôt.mp3",
      "005.mp3",
    ],
  );
  const nextRows = await Promise.all(
    items.map(async (i, n) =>
      row(
        i.to.split("/").pop(),
        await changedFile(rows[n].file, i.from, i.changes),
      ),
    ),
  );
  const next = await planNames(book, nextRows);
  assert.ok(next.items.every((i) => Object.keys(i.changes).length === 0));
  const foreign = await planNames({ ...book, title: "The voyage" }, [rows[0]]);
  assert.equal(foreign.items[0].changes.title, undefined);
});

test("a collection preserves each story's author alongside the album credits", async () => {
  const authors = ["Первый автор", "Второй автор"];
  const rows = await Promise.all(
    authors.map(async (artist, i) =>
      row(
        "00" + (i + 1) + ".mp3",
        await writeMetadata(mp3, { artist }, { filename: "a.mp3" }),
      ),
    ),
  );
  const { items } = await planNames({ ...book, authors }, rows);
  for (const item of items) {
    assert.equal(item.changes.artist, undefined);
    assert.equal(item.changes.albumArtist, authors.join(", "));
  }
});
