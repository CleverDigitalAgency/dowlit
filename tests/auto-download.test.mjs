import assert from "node:assert/strict";
import test from "node:test";
import {
  bookFolder,
  buildFilePath,
  downloadSettings,
  optimizedArchive,
  optimizedBookFolder,
  selectFiles,
} from "../src/core.js";

const defaults = Object.freeze({
  destination: "folder",
  layout: "flat",
  textFormats: ["epub"],
  audioFormat: "m4b",
  compareZip: false,
  writeAudioTags: false,
  saveCover: false,
  saveMetadata: false,
  mp3Template: "{track:03}",
  autoOptimize: true,
});
const book = {
  title: "Серия. Город",
  authors: ["Автор"],
  series: [{ name: "Серия", order: 2 }],
  files: ["mp3-64", "mp3-128", "mp3-zip", "m4b", "m4a", "epub", "pdf"].map(
    (format) => ({
      key: format,
      filename: format.startsWith("mp3-") ? "01.mp3" : "book." + format,
      chapter: "Начало",
      format,
      kind: ["epub", "pdf"].includes(format) ? "text" : "audio",
    }),
  ),
};
const formats = (settings) => selectFiles(book, settings).map((f) => f.format);

test("local auto-optimization can be switched off and the plan retains all text and best audio without changing defaults", () => {
  const normal = { ...defaults, autoOptimize: false };
  assert.deepEqual(downloadSettings(normal), normal);
  const optimized = downloadSettings(defaults);
  assert.deepEqual(formats(optimized), [
    "mp3-128",
    "m4b",
    "m4a",
    "epub",
    "pdf",
  ]);
  for (const flag of [
    "compareZip",
    "writeAudioTags",
    "saveCover",
    "saveMetadata",
  ])
    assert.equal(optimized[flag], true);
  assert.equal(
    buildFilePath(book, book.files[1], optimized),
    "Автор/Серия/02 — Город/mp3-128/001 — Начало.mp3",
  );
  assert.equal(
    buildFilePath(book, book.files[3], optimized),
    "Автор/Серия/02 — Город/m4b/Город.m4b",
  );
  const chrome = downloadSettings(defaults, {}, "downloads");
  assert.equal(chrome.layout, "flat");
  assert.equal(chrome.writeAudioTags, false);
  assert.deepEqual(formats(chrome), ["m4b", "epub"]);
  assert.equal(defaults.layout, "flat");
});

test("explicit archive, manual formats, economy and the temporary ZIP switch win over the auto profile", () => {
  const archive = downloadSettings(defaults, { allFormats: true });
  assert.equal(archive.optimizedNames, undefined);
  assert.equal(archive.writeAudioTags, false);
  assert.equal(formats(archive).length, book.files.length);
  const manual = downloadSettings(defaults, {
    textFormats: [],
    audioFormats: ["mp3-64", "mp3-zip"],
  });
  assert.deepEqual(formats(manual), ["mp3-64", "mp3-zip"]);
  assert.equal(manual.writeAudioTags, true);
  assert.equal(
    downloadSettings(defaults, { compareZip: false }).compareZip,
    false,
  );
  assert.deepEqual(formats(downloadSettings(defaults, { economy: true })), [
    "m4b",
    "epub",
    "pdf",
  ]);
});

test("optimized folder names keep the distinct subtitle and keep any conflicting chapter number", () => {
  const edition = {
    authors: ["Автор"],
    title: "Название очень длинной серии. Коллапс",
    series: [{ name: "Название очень длинной серии", order: 4 }],
    editionSuffix: "1234567",
  };
  assert.equal(
    optimizedBookFolder(edition),
    "Автор/Название очень длинной серии/04 — Коллапс",
  );
  assert.match(bookFolder(edition), /1234567/);
  edition.title = "Курс. Ступень III: Задание";
  edition.series = [{ name: "Курс: ступени I-V", order: 3 }];
  assert.equal(
    optimizedBookFolder(edition),
    "Автор/Курс_ ступени I-V/03 — Задание",
  );
  edition.series[0].order = 5;
  assert.match(optimizedBookFolder(edition), /05 — Ступень III_ Задание/);
  edition.editionSuffix = "Чтец";
  assert.match(optimizedBookFolder(edition), /\(Чтец\)$/);
});

test("an optimized ZIP depends on all replacement tracks, a matching source version and the exact account, book and folder", () => {
  const origin = { bookId: "1", accountId: "17", localRootId: "disk" };
  const file = { format: "mp3-zip", key: "archive", size: 123 };
  const removed = {
    ...origin,
    format: file.format,
    fileKey: file.key,
    expectedSize: file.size,
    presence: "missing",
    optimizedTo: ["a", "b"],
  };
  const present = (fileKey) => ({
    ...origin,
    fileKey,
    format: "mp3-128",
    state: "completed",
    presence: "present",
  });
  assert.equal(optimizedArchive(file, removed, present), true);
  assert.equal(
    optimizedArchive({ ...file, size: 124 }, removed, present),
    false,
  );
  assert.equal(
    optimizedArchive(file, { ...removed, optimizedTo: [] }, present),
    false,
  );
  assert.equal(
    optimizedArchive(file, removed, (key) =>
      key === "a" ? present(key) : null,
    ),
    false,
  );
  for (const mismatch of [
    { localRootId: "other" },
    { accountId: "20" },
    { bookId: "2" },
    { presence: "missing" },
    { presence: "unknown" },
    { format: "m4b" },
  ]) {
    assert.equal(
      optimizedArchive(file, removed, (key) => ({
        ...present(key),
        ...mismatch,
      })),
      false,
    );
  }
});
