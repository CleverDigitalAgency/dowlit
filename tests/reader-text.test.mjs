import test from "node:test";
import assert from "node:assert/strict";
import { chapterPath, readBook, decodeText } from "../src/reader-text.js";
import { zipSync } from "../src/vendor/fflate.js";
import { readBookZip } from "../src/metadata-zip.js";

const zip = (entries) => new File([zipSync(entries)], "роман.txt.zip");
const txt = new TextEncoder();

test("reader resolves EPUB content relative to package and rejects external references", () => {
  assert.equal(
    chapterPath("OPS/meta/book.opf", "../text/one%20chapter.xhtml#paragraph"),
    "OPS/text/one chapter.xhtml",
  );
  for (const ref of [
    "../x",
    "%2e%2e/x",
    "/abs",
    "javascript:void(0)",
    "https://example.org/x",
    "\\x",
    "x%00",
    "//example.org",
    null,
  ])
    assert.throws(() => chapterPath("book.opf", ref));
});
test("TXT accepts Cyrillic Windows-1251, UTF-16 and UTF-8", () => {
  assert.equal(
    decodeText(Uint8Array.of(207, 240, 232, 226, 229, 242)),
    "Привет",
  );
  assert.equal(decodeText(Uint8Array.of(255, 254, 16, 4)), "А");
  assert.equal(decodeText(txt.encode("ёж")), "ёж");
});
test("reader preserves plain text as data and derives TXT chapter locations", async () => {
  const b = await readBook(
    new File(
      ["Вступление\r\nГлава 1\nТекст\n\nГлава 2\n<script>строка</script>"],
      "Лес.txt",
    ),
  );
  assert.equal(b.title, "Лес");
  assert.deepEqual(
    b.toc.map((c) => c.index),
    [0, 1, 3],
  );
  assert.equal(b.blocks.at(-1).text, "<script>строка</script>");
});
test("TXT ZIP unpacks in memory while metadata still requires an EPUB", async () => {
  const file = zip({
    "sub/file.txt": txt.encode("Сказка"),
    "readme.md": txt.encode("нет"),
  });
  assert.equal((await readBook(file)).blocks[0].text, "Сказка");
  await assert.rejects(readBookZip(file), /не является EPUB/);
  await assert.rejects(
    readBook(zip({ "x.txt": txt.encode("1"), "y.txt": txt.encode("2") })),
    /Распакуйте/,
  );
});
test("reader rejects empty, unsupported and oversized inputs before reading", async () => {
  await assert.rejects(
    readBook(new File([" "], "empty.txt")),
    /Не найден текст/,
  );
  await assert.rejects(readBook(new File(["x"], "x.pdf")), /Поддерживаются/);
  await assert.rejects(
    readBook({ name: "size.fb2", size: 33 * 1024 * 1024 }),
    /слишком велика/,
  );
});
