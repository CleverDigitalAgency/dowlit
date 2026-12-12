import test from "node:test";
import assert from "node:assert/strict";
import {
  MemoryDirectoryHandle,
  seed,
  read,
  paths,
} from "./helpers/memory-fs.mjs";
import {
  inspectSources,
  planImport,
  copyImports,
  planFiling,
} from "../src/import-files.js";
import {
  loadAutoRule,
  loadImportRule,
  captureDrop,
} from "../src/cabinet-import.js";
import { fingerprintFile } from "../src/file-identity.js";
import { scanDirectory, applyRenames } from "../src/local-files.js";
import { writeMetadata } from "../src/metadata.js";

test("captureDrop requests each handle during the drop event, falling back to File", async () => {
  const dir = new MemoryDirectoryHandle(),
    file = new File(["text"], "text.txt");
  const calls = [];
  const items = [
    {
      kind: "file",
      getAsFileSystemHandle() {
        calls.push("dir");
        return Promise.resolve(dir);
      },
    },
    {
      kind: "file",
      getAsFileSystemHandle() {
        calls.push("file");
        return Promise.reject(Error());
      },
      getAsFile: () => file,
    },
    { kind: "string" },
  ];
  const pending = captureDrop({ items });
  assert.deepEqual(calls, ["dir", "file"]);
  items.length = 0;
  assert.deepEqual(await pending, [dir, file]);
  assert.deepEqual(await captureDrop({ files: [file] }), [file]);
});

test("folder import keeps the tree, skips hidden data, non-books and the library itself", async () => {
  const root = new MemoryDirectoryHandle(),
    dir = new MemoryDirectoryHandle("Подборка");
  await seed(dir, "Роман/1.mp3", "audio");
  await seed(dir, "Роман/02.mp3", "audio2");
  await seed(dir, ".dowlit-backups/secret.mp3", "hidden");
  await seed(dir, "Роман/документ.xls", "unsupported");
  dir.children.set(root.name, root);
  const book = new File(["text"], "text.txt");
  Object.defineProperty(book, "webkitRelativePath", {
    value: "Книги/text.txt",
  });
  const { files, skipped } = await inspectSources(root, [dir, book]);
  assert.equal(skipped, 3);
  const plan = await planImport(root, [], files);
  const expected = [
    "Книги/text.txt",
    "Подборка/Роман/02.mp3",
    "Подборка/Роман/1.mp3",
  ];
  assert.deepEqual(plan.map((item) => item.to).sort(), expected);
  assert.deepEqual(await paths(root), []);
  const result = await copyImports(root, plan);
  assert.deepEqual(result.copied.sort(), expected);
  assert.deepEqual(await paths(root), expected);
  assert.equal(await read(dir, "Роман/1.mp3"), "audio");
  assert.equal(await read(root, "Подборка/Роман/1.mp3"), "audio");
});

test("import deduplicates content and reserves unique compound extensions for all contenders", async () => {
  const root = new MemoryDirectoryHandle();
  const existing = await seed(root, "Роман.fb2.zip", "before");
  const fingerprint = await fingerprintFile(await existing.getFile());
  const { files } = await inspectSources(root, [
    new File(["after"], "роман.fb2.zip"),
    new File(["more"], "роман.fb2.zip"),
    new File(["after"], "я-копия.fb2.zip"),
    new File(["before"], "newname.fb2.zip"),
  ]);
  const plan = await planImport(
    root,
    [{ path: existing.name, fingerprint }],
    files,
  );
  assert.deepEqual(plan.map((entry) => entry.to).filter(Boolean), [
    "роман (2).fb2.zip",
    "роман (3).fb2.zip",
  ]);
  assert.equal(plan.filter((entry) => entry.duplicate).length, 2);
  assert.equal(plan.filter((entry) => entry.renamed).length, 2);
  plan.find((item) => item.to === "роман (2).fb2.zip").skip = true;
  const { copied } = await copyImports(root, plan);
  assert.deepEqual(copied, ["роман (3).fb2.zip"]);
  assert.equal(await read(root, existing.name), "before");
});

test("masks use book tags, author and padded track, preserving the original file", async () => {
  const root = new MemoryDirectoryHandle();
  const mp3 = await writeMetadata(
    Uint8Array.of(255, 251, 144, 68, 1, 2, 3, 4, 5),
    { artist: "Автор", album: "Книга", title: "Пролог", track: "2/15" },
    { filename: "track.mp3" },
  );
  const { files } = await inspectSources(root, [new File([mp3], "track.mp3")]);
  const [entry] = await planImport(
    root,
    [],
    files,
    "{author}/{album}/{track:02} — {title}",
  );
  assert.equal(entry.to, "Автор/Книга/02 — Пролог.mp3");
  for (const mask of ["/outside", "../{title}", "{oops}", ".dowlit/{filename}"])
    await assert.rejects(planImport(root, [], files, mask));
  assert.deepEqual(await paths(root), []);
});

test("copy rechecks source bytes and destination occupancy immediately before writing", async () => {
  const root = new MemoryDirectoryHandle(),
    dir = new MemoryDirectoryHandle("Dir");
  const source = await seed(dir, "a.txt", "aaa");
  await seed(dir, "b.txt", "bbb");
  const { files } = await inspectSources(root, [dir]);
  const plan = await planImport(root, [], files);
  source.data = new Blob(["xxx"]); // same mtime and size
  await seed(root, "Dir/b.txt", "user");
  const { errors, copied } = await copyImports(root, plan);
  assert.equal(errors.length, 2);
  assert.match(errors[0].message, /изменилось/);
  assert.deepEqual(copied, []);
  assert.deepEqual(await paths(root), ["Dir/b.txt"]);
  assert.equal(await read(root, "Dir/b.txt"), "user");
});

test("aborting an import keeps completed files and suppresses later writes", async () => {
  const root = new MemoryDirectoryHandle(),
    task = new AbortController();
  const { files } = await inspectSources(root, [
    new File(["one"], "1.txt"),
    new File(["two"], "2.txt"),
  ]);
  const plan = await planImport(root, [], files);
  const result = await copyImports(root, plan, {
    signal: task.signal,
    onProgress({ completed }) {
      if (completed === 1) task.abort();
    },
  });
  assert.deepEqual(result, { copied: ["1.txt"], errors: [], cancelled: true });
  assert.deepEqual(await paths(root), ["1.txt"]);
  await assert.rejects(
    inspectSources(root, [files[0].file], { signal: task.signal }),
    { name: "AbortError" },
  );
});

test("external filing returns a standard rename plan only for caller-selected new books", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(root, "Некниги/image.png", "png");
  await seed(root, "Старые/роман.txt", "old");
  await seed(root, "Входящие/a.txt", "a");
  await seed(root, "Входящие/b.txt", "b");
  await seed(root, "Входящие/c.txt", "c");
  await seed(root, "txt/b.txt", "already there");
  const rows = (await scanDirectory(root)).filter(
    (row) => !row.path.startsWith("Старые/") && !row.path.startsWith("txt/"),
  );
  for (const row of rows)
    row.fingerprint = await fingerprintFile(await row.handle.getFile());
  rows.find((row) => row.name === "c.txt").handle.data = new Blob(["changed"]);
  assert.deepEqual(await planFiling(root, rows, ""), []);
  const plan = await planFiling(root, rows, "{ext}/{filename}");
  assert.equal(plan.length, 3);
  assert.match(
    plan.find((item) => item.from.endsWith("b.txt")).conflict,
    /занят/,
  );
  assert.match(
    plan.find((item) => item.from.endsWith("c.txt")).conflict,
    /изменился/,
  );
  const result = await applyRenames(
    root,
    plan.filter((item) => item.changed && !item.conflict),
  );
  assert.deepEqual(result.errors, []);
  assert.equal(await read(root, "txt/a.txt"), "a");
  assert.equal(await read(root, "txt/b.txt"), "already there");
  assert.equal(await read(root, "Входящие/b.txt"), "b");
  assert.equal(await read(root, "Старые/роман.txt"), "old");
});

test("automatic moves require explicit per-library consent and a safe, nonempty mask", (t) => {
  const preferences = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: (key) => preferences.get(key) },
    configurable: true,
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  assert.equal(loadAutoRule("one"), "");
  const key = "dowlit-import:one";
  const mask = "{ext}/{filename}";
  preferences.set(key, JSON.stringify({ mask }));
  assert.equal(loadImportRule("one"), mask);
  assert.equal(loadAutoRule("one"), "");
  preferences.set(key, JSON.stringify({ mask, auto: true }));
  assert.equal(loadAutoRule("one"), mask);
  assert.equal(loadAutoRule("two"), "");
  for (const data of [
    "not JSON",
    JSON.stringify({ mask: "../{filename}", auto: true }),
    JSON.stringify({ mask, auto: "false" }),
  ]) {
    preferences.set(key, data);
    assert.equal(loadAutoRule("one"), "");
  }
});

test("identical tracks can be kept explicitly, and a deleted original cannot suppress import", async () => {
  const root = new MemoryDirectoryHandle();
  const saved = await seed(root, "Роман/1.mp3", "intro");
  const original = await saved.getFile();
  const rows = [
    {
      path: "Роман/1.mp3",
      size: original.size,
      lastModified: original.lastModified,
      fingerprint: await fingerprintFile(original),
    },
  ];
  const { files } = await inspectSources(root, [new File(["intro"], "2.mp3")]);
  const defaults = await planImport(root, rows, files);
  assert.equal(defaults[0].duplicate, "Роман/1.mp3");
  assert.deepEqual((await copyImports(root, defaults)).copied, []);
  await (await root.getDirectoryHandle("Роман")).removeEntry("1.mp3");
  const fresh = await planImport(root, rows, files);
  assert.equal(fresh[0].to, "2.mp3");
  await seed(root, "Роман/1.mp3", "intro");
  const inclusive = await planImport(root, rows, files, "", {
    includeDuplicates: true,
  });
  assert.equal(inclusive[0].sameAs, "Роман/1.mp3");
  assert.deepEqual((await copyImports(root, inclusive)).copied, ["2.mp3"]);
  assert.equal(await read(root, "Роман/1.mp3"), "intro");
});
