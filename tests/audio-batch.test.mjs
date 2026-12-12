import { test } from "node:test";
import assert from "node:assert/strict";
import {
  audioInventory,
  audioPlan,
  orderAudio,
  cleanChapter,
  extractName,
} from "../src/audio-batch.js";

const source = (path, fields = {}, format = "mp3") => {
  const name = path.split("/").at(-1);
  return {
    row: {
      kind: "audio",
      name,
      path,
      relativeDirectory: path.slice(0, -name.length).replace(/\/$/, ""),
      size: 30,
      lastModified: 5,
    },
    tags: { fields, format, editable: !!format },
  };
};
test("audio masks use the final tags, escape paths and preserve the original extension", () => {
  const row = source("Один/01 Intro.MP3", {
    title: "01 Глава {2}",
    album: "Было",
    artist: "А/Б",
    track: "4/20",
  });
  const [edit] = audioPlan([row], {
    mask: "{author}/{album}/{n:03} — {title}",
    values: {
      album: "Роман",
      title: "{album} · {chapter}",
      comment: "Глава {n} из {count}",
    },
    track: "number",
  });
  assert.equal(edit.to, "А_Б/Роман/001 — Роман · Глава {2}.MP3");
  assert.deepEqual(edit.changes, {
    title: "Роман · Глава {2}",
    album: "Роман",
    comment: "Глава 01 из 1",
    track: "1",
  });
  assert.equal(row.tags.fields.album, "Было");
  assert.equal(edit.sourceLastModified, 5);
  assert.equal(edit.sourceSize, 30);
  assert.equal(
    audioPlan([row], { mask: "{track:02} — {chapter}.{ext}" })[0].to,
    "Один/04 — Глава {2}.MP3",
  );
});
test("order is numeric, stable, reversible and respects discs", () => {
  const rows = [
    source("10.mp3", { track: "1", disc: "2" }),
    source("2.mp3", { track: "10", disc: "1" }),
    source("3.mp3", { track: "2/8", disc: "1" }),
  ];
  const names = (by) => orderAudio(rows, by).map((s) => s.row.name);
  assert.deepEqual(names("name"), ["2.mp3", "3.mp3", "10.mp3"]);
  assert.deepEqual(names("track"), ["3.mp3", "2.mp3", "10.mp3"]);
  assert.deepEqual(names("source"), ["10.mp3", "2.mp3", "3.mp3"]);
});
test("start, step and counter scope are independent from a file's original name", () => {
  const rows = ["I/1 a.mp3", "II/1 b.mp3", "I/2 c.mp3"].map((p) => source(p));
  const entries = audioPlan(rows, {
    digits: 3,
    start: 5,
    step: 2,
    reset: true,
    track: "number",
  });
  assert.deepEqual(
    entries.map((x) => x.to),
    ["I/005 — a.mp3", "II/005 — b.mp3", "I/007 — c.mp3"],
  );
  assert.deepEqual(
    entries.map((x) => x.changes.track),
    ["5", "5", "7"],
  );
  assert.deepEqual(
    audioPlan(rows, { reset: true, track: "total" }).map(
      (x) => x.changes.track,
    ),
    ["1/2", "1/1", "2/2"],
  );
  assert.ok(
    audioPlan(rows, { start: 2, track: "total" }).every((x) => x.conflict),
  );
});
test("extract tags from file names using delimiters without regular expressions", () => {
  const sample = "01 - Автор - Название - продолжение";
  assert.deepEqual(extractName(sample, "{track} - {artist} - {title}"), {
    track: "01",
    artist: "Автор",
    title: "Название - продолжение",
  });
  assert.deepEqual(extractName("[старое] Книга", "[{skip}] {album}"), {
    album: "Книга",
  });
  for (const tpl of [
    "{title}{album}",
    "{title} - {title}",
    "{missing}",
    "{title} / {artist}",
    "{artist",
  ]) {
    assert.throws(() => extractName(sample, tpl));
  }
  const [item] = audioPlan([source(sample + ".mp3")], {
    parse: "{track} - {artist} - {title}",
    track: "number",
    mask: "{author}/{title}",
  });
  assert.equal(item.to, "Автор/Название - продолжение.mp3");
  assert.deepEqual(item.changes, {
    track: "1",
    artist: "Автор",
    title: "Название - продолжение",
  });
});
test("only-empty mode preserves per-track values, embedded art and explicit zeros", () => {
  const row = source("a.mp3", { track: "0", artist: "Автор", album: "Море" });
  row.hasCover = true;
  const opts = {
    rename: false,
    emptyOnly: true,
    track: "number",
    cover: null,
    values: { artist: "Другой", album: null, genre: "Роман" },
  };
  const [edit] = audioPlan([row], opts);
  assert.equal(edit.to, row.row.path);
  assert.deepEqual(edit.changes, { genre: "Роман" });
  assert.deepEqual(audioPlan([row], { ...opts, emptyOnly: false })[0].changes, {
    artist: "Другой",
    album: "",
    track: "1",
    genre: "Роман",
    cover: null,
  });
  assert.ok(!audioPlan([row], { rename: false })[0].changed);
});
test("chapter cleanup, literal replace and title exceptions are confined to the chosen track", () => {
  assert.equal(cleanChapter("003 - Зима [137-2fbb31af]"), "Зима");
  assert.equal(cleanChapter("00 [137-2fbb31af]"), "00");
  assert.equal(cleanChapter("1984"), "1984");
  const result = audioPlan(
    [
      source("04 Радио.Ночь.mp3", { title: "Tag" }),
      source("05 Радио.День.mp3"),
    ],
    {
      find: "Радио.",
      chapterFrom: "filename",
      values: { title: "{chapter}" },
      overrides: new Map([["05 Радио.День.mp3", "Рассвет"]]),
    },
  );
  assert.deepEqual(
    result.map((r) => r.to),
    ["01 — Ночь.mp3", "02 — Рассвет.mp3"],
  );
  assert.deepEqual(
    result.map((r) => r.changes.title),
    ["Ночь", "Рассвет"],
  );
});
test("invalid masks, missing fields, non-portable targets and collisions block application", () => {
  const rows = [source("A.mp3"), source("B.mp3")];
  for (const mask of [
    "../{n}",
    "/tmp/x",
    "C:/foo",
    "{n:07}",
    "{n:2:2}",
    "{title",
    "{artist}",
    "{bad}",
    "{constructor}",
    ".dowlit/{n}",
    "",
  ]) {
    assert.ok(
      audioPlan(rows, { mask }).every((r) => r.conflict),
      mask,
    );
  }
  assert.ok(audioPlan(rows, { mask: "same" }).every((r) => r.conflict));
  const inv = audioInventory([
    ...rows.map((r) => r.row),
    { path: "Occupied.mp3" },
    { path: "foo.mp3/sub.txt" },
  ]);
  for (const mask of ["occupied", "b", "FOO.mp3", "Occupied.mp3/{n}"]) {
    assert.ok(audioPlan(rows.slice(0, 1), { mask }, inv)[0].conflict, mask);
  }
});
test("unsupported containers remain usable for rename-only, while MP4 ordinals must be valid", () => {
  const row = source("1 Озеро.flac", {}, null);
  assert.equal(audioPlan([row])[0].to, "01 — Озеро.flac");
  assert.ok(audioPlan([row], { track: "number" })[0].conflict);
  const mp4 = source("1 a.m4b", {}, "m4b");
  for (const o of [
    { start: 0, track: "number" },
    { step: 0 },
    { digits: 0 },
    { start: "" },
    { start: "1e3" },
    { values: { disc: "129999" } },
    { values: { disc: "3/2" } },
  ]) {
    assert.ok(audioPlan([mp4], o)[0].conflict);
  }
  assert.equal(
    audioPlan([mp4], { values: { disc: "02/04" } })[0].changes.disc,
    "2/4",
  );
});

test("separate narrator in tags, masks and reverse parsing, with card fallback", () => {
  const s = source("01 - Анна Голосова - Река.mp3", {
    album: "Реки",
    composer: "Павел",
  });
  s.row.narrator = "Дмитрий";
  const opts = { mask: "{album} ({narrator})/{n} — {composer}.{ext}" };
  assert.equal(audioPlan([s], opts)[0].to, "Реки (Дмитрий)/01 — Павел.mp3");
  const [edit] = audioPlan([s], {
    ...opts,
    values: { narrator: "Елена", title: "{narrator} · {n}" },
  });
  assert.equal(edit.to, "Реки (Елена)/01 — Павел.mp3");
  assert.equal(edit.changes.title, "Елена · 01");
  assert.equal(edit.changes.narrator, "Елена");
  assert.equal(edit.changes.composer, undefined);
  const [reverse] = audioPlan([s], {
    ...opts,
    parse: "{track} - {narrator} - {title}",
  });
  assert.equal(reverse.changes.narrator, "Анна Голосова");
  assert.equal(reverse.to, "Реки (Анна Голосова)/01 — Павел.mp3");
});
