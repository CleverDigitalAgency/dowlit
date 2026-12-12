import assert from "node:assert/strict";
import test from "node:test";
import { validateFolderAddress } from "../src/folder-address.js";

test("accepts absolute Finder, Explorer, Linux and UNC paths and preserves their spelling", () => {
  for (const [input, expected] of [
    ["/Volumes/My SSD/Книги/", "/Volumes/My SSD/Книги"],
    ['"D:\\My Books\\Книги"', "D:\\My Books\\Книги"],
    ["C:/Archive/КНИГИ/", "C:/Archive/КНИГИ"],
    ["\\\\nas\\Книги", "\\\\nas\\Книги"],
  ])
    assert.equal(validateFolderAddress(input, "Книги"), expected);
  assert.equal(
    validateFolderAddress("/mnt/Cafe\u0301", "Café"),
    "/mnt/Cafe\u0301",
  );
});

test("rejects relative, ambiguous and mismatched addresses", () => {
  for (const input of [
    "Books",
    "D:Books",
    "~\\Books",
    "/books",
    "file:///Books",
    "/tmp/../Books",
    "/other",
    "/a\u202eb/Books",
    "\\\\Books",
    "\\\\?\\D:\\Books",
    "\\\\.\\Books",
  ])
    assert.throws(() => validateFolderAddress(input, "Books"));
});
