import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeBook,
  litresBookUrl,
  normalizeFiles,
  safeSegment,
  buildFilePath,
  selectFiles,
  downloadUrl,
  filterBooks,
  formatBytes,
  formatDuration,
} from "../src/core.js";

test("book pages target the matching edition and never forward private URLs", () => {
  const site = "https://www.litres.ru";
  const fallback = site + "/pages/biblio_book/?art=42";
  for (const path of [
    "/book/author/title-42/",
    "/audiobook/title-42/",
    "/podcast/author/title-42/",
  ]) {
    assert.equal(
      litresBookUrl({ id: "42", url: path + "?src=test#intro" }),
      site + path,
    );
    assert.equal(
      normalizeBook({ id: 42, url: "https://litres.ru" + path }).url,
      site + path,
    );
  }
  for (const url of [
    undefined,
    "/art/42/",
    "/book/story-142/",
    "/download_book/42/3/file.epub",
    "https://litres.ru.example.com/book/wrong-42/",
    "https://cdn.litres.ru/book/title-42/",
    "https://name@litres.ru/book/title-42/",
    "javascript:alert(1)",
    "/pages/biblio_book/?art=84",
  ])
    assert.equal(litresBookUrl({ id: 42, url }), fallback);
  for (const id of [
    null,
    undefined,
    "",
    0,
    -1,
    "demo-2",
    "1?url=2",
    "9007199254740992",
  ])
    assert.equal(litresBookUrl({ id }), "");
  const byArt = normalizeBook({ art_id: 42 });
  assert.equal(byArt.id, "42");
  assert.equal(byArt.url, fallback);
});
test("обложка не переносит параметры ссылки и чужие домены в каталог", () => {
  const cover = (url) => normalizeBook({ id: 123, cover_url: url }).cover;
  assert.equal(
    cover("/images/cover.jpg?key=sample#fragment"),
    "https://www.litres.ru/images/cover.jpg",
  );
  assert.equal(cover("https://litres.ru.example.org/image.jpg"), "");
  assert.equal(cover("https://user@example.litres.ru/cover.jpg"), "");
});

const grouped = {
  payload: {
    data: [
      {
        file_type: "unknown",
        files: [
          { id: 11, filename: "zip_story.zip", extension: null, size: 200 },
          { id: 12, filename: "zip_story.zip", extension: null, size: 210 },
          ...[
            "fb2.zip",
            "txt",
            "txt.zip",
            "rtf.zip",
            "a6.pdf",
            "mobi.prc",
            "epub",
            "ios.epub",
            "fb3",
          ].map((extension) => ({
            id: 13,
            filename: "zip_story.zip",
            extension,
            size: 300,
          })),
        ],
      },
    ],
  },
};

test("real API shape: art_type 0 is text, 1 is audio; local state survives metadata refresh", () => {
  const raw = {
    payload: {
      data: {
        id: 42,
        title: "Книга",
        art_type: 0,
        persons: [{ role: "author", full_name: "Автор" }],
        rating: { rated_avg: 4.75 },
        additional_info: { current_pages_or_seconds: 190 },
        genres: [{ name: "Наука" }],
        publication_date: "2025-01-01",
        purchased_at: "2026-02-01",
        cover_url: "/cover.jpg",
      },
    },
  };
  const book = normalizeBook(raw, {
    favorite: true,
    formatsLoaded: true,
    files: [{ key: "f" }],
    sid: "must-not-survive",
  });
  assert.equal(book.kind, "text");
  assert.equal(book.pages, 190);
  assert.equal(book.duration, 0);
  assert.equal(book.rating, 4.75);
  assert.equal(book.year, 2025);
  assert.deepEqual(book.genres, ["Наука"]);
  assert.equal(book.favorite, true);
  assert.equal(book.formatsLoaded, true);
  assert.equal(book.files.length, 1);
  assert.ok(!("sid" in book));
  assert.equal(
    normalizeBook({
      id: 3,
      art_type: 1,
      additional_info: { current_pages_or_seconds: 1955 },
    }).duration,
    1955,
  );
});

test("text variants with one file ID remain distinct and null ZIP placeholders disappear", () => {
  const files = normalizeFiles(grouped);
  assert.equal(files.length, 9);
  assert.equal(new Set(files.map((file) => file.key)).size, 9);
  assert.ok(files.every((file) => file.id === "13" && file.kind === "text"));
  assert.equal(
    files.find((file) => file.format === "epub").filename,
    "zip_story.epub",
  );
  assert.equal(
    files.find((file) => file.format === "ios.epub").filename,
    "zip_story.ios.epub",
  );
});

test("live PDF, EPUB and alternate audio art types classify without dropping them from filters", () => {
  const books = [4, 24, 23].map((art_type) =>
    normalizeBook({
      id: art_type,
      art_type,
      additional_info: { current_pages_or_seconds: 120 },
    }),
  );
  assert.deepEqual(
    books.map((book) => book.kind),
    ["text", "text", "audio"],
  );
  assert.deepEqual(
    books.map((book) => book.pages),
    [120, 120, 0],
  );
  assert.deepEqual(
    books.map((book) => book.duration),
    [0, 0, 120],
  );
  assert.deepEqual(
    filterBooks(books, { kind: "text" })
      .map((book) => book.id)
      .sort(),
    ["24", "4"],
  );
  assert.equal(normalizeBook({ id: 99, art_type: null }).kind, "unknown");
  for (const extension of ["pdf", "epub"]) {
    const files = normalizeFiles([
      {
        file_type: `${extension}_book`,
        files: [{ id: 1, filename: `book.${extension}`, extension: null }],
      },
      {
        file_type: `introductory_fragment_${extension}`,
        files: [{ id: 2, filename: `fragment.${extension}`, extension: null }],
      },
    ]);
    assert.equal(files.length, 2);
    assert.deepEqual(
      selectFiles({ files }, { textFormats: [extension] }).map(
        (file) => file.id,
      ),
      ["1"],
    );
  }
});

test("MP3 quality variants have distinct identities; fragment is explicitly marked", () => {
  const files = normalizeFiles({
    payload: {
      data: [
        "standard_quality_mp3",
        "standard_quality_mp3_64kbps",
        "introductory_fragment_mp3",
      ].map((file_type) => ({
        file_type,
        files: [{ id: 1, filename: "001.mp3", size: 20 }],
      })),
    },
  });
  assert.deepEqual(
    files.map((file) => file.format),
    ["mp3-128", "mp3-64", "mp3-128"],
  );
  assert.equal(new Set(files.map((file) => file.key)).size, 3);
  assert.equal(files[2].fragment, true);
});

test("MP3 quality constraints use valid MPEG rates in Hz and one or two channels only", () => {
  const [bad, explicit, fallback, inherited, text] = normalizeFiles([
    {
      file_type: "standard_quality_mp3",
      files: [
        { id: 1, filename: "01.mp3", channels: true, sample_rate: "96000" },
      ],
    },
    {
      file_type: "standard_quality_mp3",
      sampleRate: 44100,
      channels: "2",
      files: [
        { id: 2, filename: "02.mp3", channels: 1, sampleRate: "48000" },
        { id: 3, filename: "03.mp3", channels: 3, sample_rate: [8000] },
        { id: 4, filename: "04.mp3" },
      ],
    },
    {
      file_type: "unknown",
      sample_rate: 48000,
      channels: 2,
      files: [{ id: 5, filename: "book.epub" }],
    },
  ]);
  for (const file of [bad, text]) {
    assert.ok(!("sampleRate" in file));
    assert.ok(!("channels" in file));
  }
  assert.equal(explicit.sampleRate, 48000);
  assert.equal(explicit.channels, 1);
  for (const file of [fallback, inherited]) {
    assert.equal(file.sampleRate, 44100);
    assert.equal(file.channels, 2);
  }
});

test("normalization rejects malformed groups, deduplicates real repeated file identities", () => {
  assert.throws(
    () => normalizeFiles({ payload: { data: {} } }),
    /неизвестный формат/,
  );
  const file = { id: 4, filename: "book.epub" };
  assert.equal(
    normalizeFiles([{ file_type: "unknown", files: [file, file, { id: 5 }] }])
      .length,
    1,
  );
});

test("download URL replaces only terminal ZIP and does not apply extension twice", () => {
  const file = normalizeFiles(grouped).find((file) => file.format === "epub");
  assert.equal(
    downloadUrl("42", file),
    "https://www.litres.ru/download_book/42/13/zip_story.epub",
  );
  assert.throws(() => downloadUrl("../42", file), /ID/);
  assert.throws(
    () => downloadUrl("42", { ...file, filename: "../book.epub" }),
    /имя/,
  );
  assert.throws(
    () => downloadUrl("42", { format: "cover", url: "https://evil.test/x" }),
    /адрес/,
  );
});

test("safe path segments resist traversal, reserved Windows names, controls and UTF-8 overflow", () => {
  for (const name of [
    "..",
    ".",
    "/",
    "\\",
    "\u0000",
    "CON",
    "aux.txt",
    "LPT1",
    " тест. ",
  ]) {
    const segment = safeSegment(name);
    assert.ok(segment && segment !== ".." && segment !== ".");
    assert.ok(!/[<>:"/\\|?*\u0000-\u001f]/.test(segment));
    assert.ok(!/[. ]$/.test(segment));
  }
  assert.equal(safeSegment("CON"), "_CON");
  assert.ok(
    new TextEncoder().encode(safeSegment("📚".repeat(120))).length <= 100,
  );
});

test("paths separate disambiguated books, tracks and formats with metadata beside them", () => {
  const book = {
    id: "1",
    title: "Название",
    authors: ["Автор"],
    series: [{ name: "Серия" }],
  };
  const a = { id: "7", key: "7:a:mp3", filename: "001.mp3", format: "mp3-128" };
  const second = { ...a, id: "8", key: "8:a:mp3" };
  book.files = [a, second];
  const paths = [
    buildFilePath(book, a),
    buildFilePath({ ...book, id: "2", editionSuffix: "Другая озвучка" }, a),
    buildFilePath(book, { ...a, format: "mp3-64" }),
    buildFilePath(book, { ...a, id: "8", key: "8:a:mp3" }),
  ];
  assert.equal(new Set(paths).size, 4);
  assert.ok(
    buildFilePath(book, a, { layout: "author-title" }).includes(
      "/Автор/Название/",
    ),
  );
  assert.ok(
    buildFilePath(book, { format: "metadata", filename: "book.json" }).endsWith(
      "/Название/book.json",
    ),
  );
  assert.ok(
    buildFilePath(book, a, { folder: "../../CON", layout: "flat" })
      .split("/")
      .every((segment) => segment !== ".."),
  );
});

test("long names keep format identity and requested nested folder", () => {
  const book = { id: "1", title: "x".repeat(300), authors: [] };
  const files = normalizeFiles([
    {
      file_type: "unknown",
      files: ["epub", "fb2.zip"].map((extension) => ({
        id: 7,
        filename: `${"a".repeat(300)}.zip`,
        extension,
      })),
    },
  ]);
  const paths = files.map((file) =>
    buildFilePath(book, file, { folder: "a/b/c/d/e", layout: "flat" }),
  );
  assert.notEqual(paths[0], paths[1]);
  assert.ok(paths.every((path) => path.startsWith("a/b/c/d/e/")));
  assert.ok(paths[0].endsWith(".epub"));
  assert.ok(paths[1].endsWith(".fb2.zip"));
});

test("selection never silently changes formats and always excludes fragments", () => {
  const files = normalizeFiles(grouped);
  files.push({ id: "2", format: "mp3-128", kind: "audio", fragment: false });
  files.push({ id: "3", format: "mp3-zip", kind: "audio", fragment: true });
  assert.deepEqual(
    selectFiles({ files }).map((file) => file.format),
    ["epub", "mp3-128"],
  );
  assert.equal(
    selectFiles({ files }, { textFormats: ["pdf"], audioFormat: "m4b" }).length,
    0,
  );
  assert.equal(selectFiles({ files }, { allFormats: true }).length, 10);
});

test("audio preferences keep text filters, explicit ZIP, and archive-only books independent", () => {
  const files = normalizeFiles([
    {
      file_type: "standard_quality_mp3",
      files: [{ id: 1, filename: "01.mp3" }],
    },
    {
      file_type: "standard_quality_mp3_64kbps",
      files: [{ id: 2, filename: "01.mp3" }],
    },
    { file_type: "zip_with_mp3", files: [{ id: 3, filename: "all.zip" }] },
    {
      file_type: "mobile_version_mp4",
      files: [{ id: 4, filename: "edition.m4b" }],
    },
    {
      file_type: "text",
      files: [
        { id: 5, filename: "book.epub" },
        { id: 6, filename: "book.pdf", extension: "pdf" },
      ],
    },
  ]);
  const formats = (options, list = files) =>
    selectFiles({ files: list }, options).map((f) => f.format);
  assert.deepEqual(formats({}), ["mp3-128", "m4b", "epub"]);
  assert.deepEqual(formats({ audioFormats: ["best"], textFormats: ["pdf"] }), [
    "mp3-128",
    "m4b",
    "pdf",
  ]);
  assert.deepEqual(formats({ audioFormat: "mp3-zip" }), ["mp3-zip", "epub"]);
  assert.deepEqual(
    formats({ audioFormat: "best", audioFormats: ["mp3-64", "mp3-zip"] }),
    ["mp3-64", "mp3-zip", "epub"],
  );
  assert.deepEqual(
    formats({ audioFormat: "best", textFormats: [] }, files.slice(2)),
    ["mp3-zip", "m4b"],
  );
  assert.deepEqual(formats({ audioFormat: "best", audioFormats: [] }), [
    "epub",
  ]);
});

test("filters compose without mutating catalog and sort numeric metadata predictably", () => {
  const books = [
    {
      id: "2",
      title: "Бета",
      authors: ["Автор"],
      genres: ["Наука"],
      series: [{ name: "Серия" }],
      kind: "audio",
      status: "new",
      rating: 4.8,
      year: 2025,
      duration: 4000,
      formats: ["mp3-zip"],
      favorite: true,
    },
    {
      id: "1",
      title: "Альфа",
      authors: ["Другой"],
      kind: "text",
      status: "downloaded",
      rating: 3.1,
      year: 2024,
      duration: 0,
      formats: ["epub"],
    },
  ];
  assert.deepEqual(
    filterBooks(books, {
      search: "АВТОР бета",
      kind: "audio",
      status: "new",
      author: "Автор",
      series: "Серия",
      genre: "Наука",
      minRating: 4,
      year: 2025,
      minDuration: 3600,
      maxDuration: 5000,
      format: "mp3-zip",
      favorite: true,
    }).map((book) => book.id),
    ["2"],
  );
  assert.deepEqual(
    filterBooks(books, { sort: "title" }).map((book) => book.id),
    ["1", "2"],
  );
  assert.deepEqual(
    filterBooks(books, { sort: "rating" }).map((book) => book.id),
    ["2", "1"],
  );
  assert.deepEqual(
    books.map((book) => book.id),
    ["2", "1"],
  );
});

test("detail narrators survive a partial library refresh and explicit updates replace them", () => {
  const details = normalizeBook({
    id: 42,
    art_type: 23,
    persons: [
      { role: "author", full_name: "Михаил Речной" },
      { role: "reader", full_name: " Артём Рассказов " },
      { role: "reader", full_name: "Артём Рассказов" },
      { role: "reader", full_name: "" },
      { role: "narrator", name: "Мария Голосова" },
    ],
  });
  assert.deepEqual(details.narrators, ["Артём Рассказов", "Мария Голосова"]);
  const partial = normalizeBook(
    { id: 42, persons: [{ role: "author", full_name: "Михаил Речной" }] },
    details,
  );
  assert.deepEqual(partial.narrators, details.narrators);
  const next = normalizeBook(
    { id: 42, persons: [], narrators: [{ full_name: "Ольга Снежная" }] },
    partial,
  );
  assert.deepEqual(next.narrators, ["Ольга Снежная"]);
  assert.deepEqual(
    normalizeBook({ id: 42, narrators: [] }, next).narrators,
    [],
  );
});

test("search finds any narrator across ё/е and combines words with titles and author names", () => {
  const books = [
    {
      id: "1",
      title: "За пределами карты",
      authors: ["Павел Дальний"],
      narrators: ["Артём Рассказов", "Мария Голосова"],
    },
    {
      id: "2",
      title: "Зимняя сказка",
      authors: ["Ирина Метель"],
      narrators: ["Артем Рассказов"],
    },
    { id: "3", title: "Тишина" },
  ];
  const search = (value) =>
    filterBooks(books, { search: value, sort: "title" }).map((b) => b.id);
  assert.deepEqual(search("АРТЕМ рассказов"), ["1", "2"]);
  assert.deepEqual(search("артём"), ["1", "2"]);
  assert.deepEqual(search("голосова   карты дальний"), ["1"]);
  assert.deepEqual(search("Голосова зима"), []);
});

test("exact narrator filters distinguish author credits and intersect other constraints", () => {
  const books = [
    {
      id: "1",
      title: "Путешествие",
      kind: "audio",
      authors: ["Павел Дальний"],
      narrators: ["Иван Тихий", "Мария Голосова"],
      formats: ["m4b"],
      status: "new",
      favorite: true,
    },
    {
      id: "2",
      title: "Сказки",
      kind: "audio",
      authors: ["Иван Тихий"],
      narrators: ["Мария Голосова"],
      formats: ["mp3-128"],
      status: "downloaded",
    },
    {
      id: "3",
      title: "Путешествие",
      kind: "text",
      authors: ["Мария Голосова"],
    },
  ];
  const ids = (options) =>
    filterBooks(books, { sort: "title", ...options }).map((b) => b.id);
  const narrator = "Мария Голосова";
  assert.deepEqual(ids({ narrator }), ["1", "2"]);
  assert.deepEqual(ids({ narrator: "Голосова" }), []);
  assert.deepEqual(ids({ narrator: "Иван Тихий" }), ["1"]);
  assert.deepEqual(
    ids({
      narrator,
      search: "тихий",
      kind: "audio",
      author: "Павел Дальний",
      format: "m4b",
      status: "new",
      favorite: true,
    }),
    ["1"],
  );
  assert.deepEqual(ids({ narrator, format: "mp3-128" }), ["2"]);
  assert.deepEqual(ids({ narrator, kind: "text" }), []);
  assert.equal(ids({ narrator: "" }).length, 3);
});

test("display helpers handle missing and zero metadata", () => {
  assert.equal(formatBytes(0), "0 Б");
  assert.equal(formatBytes(1024), "1 КБ");
  assert.equal(formatDuration(3661), "1 ч 1 мин");
  assert.equal(formatDuration(null), "0 мин");
});

test("download name masks preserve extensions and support numbered audio tracks", async () => {
  const { formatFilenameTemplate } = await import("../src/core.js");
  const book = { id: "77", title: "Книга", authors: ["Автор"], files: [] };
  const file = { id: "12", key: "12", filename: "007.mp3", format: "mp3-128" };
  assert.equal(
    formatFilenameTemplate(book, file, "{author} — {title} — {track:03}"),
    "Автор — Книга — 007.mp3",
  );
  assert.equal(
    formatFilenameTemplate(
      book,
      { ...file, filename: "book.fb2.zip", extension: "fb2.zip" },
      "{title}.{ext}",
    ),
    "Книга.fb2.zip",
  );
  assert.throws(
    () => formatFilenameTemplate(book, file, "../{title}"),
    /разделителей/,
  );
  assert.throws(
    () => formatFilenameTemplate(book, file, "{unknown}"),
    /Неизвестное/,
  );
  assert.throws(
    () => formatFilenameTemplate(book, file, "{constructor}"),
    /Неизвестное/,
  );
  assert.throws(
    () => formatFilenameTemplate(book, file, "{author:03}"),
    /Неизвестное/,
  );
  assert.equal(
    formatFilenameTemplate(
      book,
      { ...file, filename: "BOOK.EPUB", extension: "epub" },
      "{filename}",
    ),
    "BOOK.epub",
  );
  assert.equal(
    formatFilenameTemplate(book, { ...file, filename: "README" }, "{filename}"),
    "README",
  );
  assert.equal(
    formatFilenameTemplate(
      { ...book, title: "JavaScript {} и []" },
      file,
      "{title}",
    ),
    "JavaScript {} и [].mp3",
  );
});

test("multiple audio formats and full backups include every full file without fragments", () => {
  const files = [
    { key: "chapter1", format: "mp3-128", kind: "audio" },
    { key: "chapter2", format: "mp3-128", kind: "audio" },
    { key: "quality64", format: "mp3-64", kind: "audio" },
    { key: "archive", format: "mp3-zip", kind: "audio" },
    { key: "m4b", format: "m4b", kind: "audio" },
    { key: "epub", format: "epub", kind: "text" },
    { key: "fb2", format: "fb2.zip", kind: "text" },
    { key: "fragment", format: "mp3-128", kind: "audio", fragment: true },
  ];
  assert.deepEqual(
    selectFiles(
      { files },
      { audioFormats: ["mp3-128", "m4b"], textFormats: ["epub", "fb2.zip"] },
    ).map((f) => f.key),
    ["chapter1", "chapter2", "m4b", "epub", "fb2"],
  );
  assert.equal(
    selectFiles(
      { files },
      { allFormats: true, audioFormats: [], textFormats: [] },
    ).length,
    7,
  );
  assert.deepEqual(
    selectFiles({ files }, { audioFormats: [], textFormats: [] }),
    [],
  );
  const path = buildFilePath(
    { id: "10", title: "Book", authors: ["Author"] },
    files[0],
    { destination: "folder", folder: "LitRes" },
  );
  assert.ok(path.startsWith("Author/Book/"));
  assert.ok(!path.startsWith("LitRes/"));
});

test("best audio keeps every full text and each container at its best complete bitrate", () => {
  let id = 0;
  const pair = (file_type, extension, bitrate) => ({
    file_type,
    bitrate,
    files: ["01", "02"].map((part) => ({
      id: ++id,
      filename: part + "." + extension,
      size: id * 10,
    })),
  });
  const files = normalizeFiles([
    ...grouped.payload.data,
    pair("standard_quality_mp3_64kbps", "mp3"),
    pair("standard_quality_mp3", "mp3"),
    pair("zip_with_mp3", "zip"),
    pair("mobile_version_mp4", "M4A", 192000),
    pair("mobile_version_mp4", "M4A", 64000),
    pair("mobile_version_mp4", "m4b", 80),
    pair("mobile_version_mp4", "m4b", 256),
    pair("introductory_fragment_mp3", "mp3", 320),
    pair("preview_epub", "epub"),
    { ...pair("external", "epub"), is_fragment: true },
    {
      file_type: "external",
      files: [{ id: ++id, filename: "rare.zip", extension: "azw3" }],
    },
  ]);
  const before = structuredClone(files);
  const selected = selectFiles(
    { files },
    { bestAudio: true, textFormats: [], audioFormats: [] },
  );
  assert.equal(selected.filter((f) => f.kind === "text").length, 10);
  assert.deepEqual(
    selected
      .filter((f) => f.kind === "audio")
      .map((f) => [f.format, f.bitrate]),
    [
      ["mp3-128", undefined],
      ["mp3-128", undefined],
      ["m4a", 192],
      ["m4a", 192],
      ["m4b", 256],
      ["m4b", 256],
    ],
  );
  assert.equal(selected.at(-1).format, "azw3");
  assert.equal(selectFiles({ files }, { allFormats: true }).length, 24);
  assert.deepEqual(files, before);
});

test("M4A and M4B stay independently selectable under the same mobile file type and id", () => {
  const files = normalizeFiles([
    {
      file_type: "mobile_version_mp4",
      files: [
        { id: 1, filename: "whole.M4A" },
        { id: 1, filename: "whole.m4b" },
        { id: 2, filename: "second.zip", extension: ".M4A" },
      ],
    },
  ]);
  assert.equal(new Set(files.map((f) => f.key)).size, 3);
  assert.deepEqual(
    files.map((f) => f.format),
    ["m4a", "m4b", "m4a"],
  );
  assert.deepEqual(
    selectFiles({ files }, { audioFormat: "m4a" }).map((f) => f.filename),
    ["whole.M4A", "second.m4a"],
  );
  assert.deepEqual(
    selectFiles({ files }, { audioFormat: "m4b" }).map((f) => f.filename),
    ["whole.m4b"],
  );
});

test("best audio compares complete sets, preserves unique chapters and falls back to MP3 ZIP only as needed", () => {
  const zip = { kind: "audio", format: "mp3-zip", filename: "a.zip" };
  const track = (n, rate) => ({
    kind: "audio",
    format: "mp3-" + rate,
    filename: n + ".mp3",
  });
  const best = (...files) => selectFiles({ files }, { bestAudio: true });
  const low = [track(1, 64), track(2, 64), track(3, 64)];
  const high = [track(1, 128), track(2, 128)];
  assert.deepEqual(best(zip, ...high, ...low), low);
  assert.deepEqual(best(zip, ...high, low[1], low[2]), [...high, low[2]]);
  const prologue = track("Пролог", 128),
    epilogue = track("Эпилог", 64);
  assert.deepEqual(best(prologue, high[0], low[0], epilogue), [
    prologue,
    high[0],
    epilogue,
  ]);
  assert.deepEqual(best(zip, ...high, track(1, 320), track(2, 320)), [
    track(1, 320),
    track(2, 320),
  ]);
  assert.deepEqual(best(zip, ...low), low);
  assert.deepEqual(best(zip, { ...high[0], fragment: true }), [zip]);
  assert.deepEqual(best(zip, { ...zip, filename: "b.zip" }), [
    zip,
    { ...zip, filename: "b.zip" },
  ]);
  assert.deepEqual(best(...high.map((f) => ({ ...f, fragment: true }))), []);
});
