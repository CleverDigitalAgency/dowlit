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
  LIBRARY_MASK,
  planImport,
  copyImports,
  planFiling,
} from "../src/import-files.js";
import {
  loadAutoRule,
  loadImportRule,
  captureDrop,
} from "../src/cabinet-import.js";
import { fingerprintFile, reconcileFiles } from "../src/file-identity.js";
import {
  scanDirectory,
  applyRenames,
  resolveFile,
} from "../src/local-files.js";
import { readMetadata, writeMetadata } from "../src/metadata.js";
import { db, memoryDatabase } from "../src/db.js";

async function recording(name, fields, rates = [128, 128, 128]) {
  const parts = rates.map((rate, i) => {
    const data = new Uint8Array(Math.floor((144000 * rate) / 44100));
    data.set([255, 251, rate === 128 ? 144 : 112, 68, i]);
    return data;
  });
  const tagged = await writeMetadata(
    new Blob(parts),
    { artist: "В. Соловьёв", album: "Ботаника", ...fields },
    { filename: name },
  );
  return new File([tagged], name);
}

test("library preset orders discs and zero-based tracks by tags, preserving the same sources and destinations for automatic filing", async () => {
  const root = new MemoryDirectoryHandle(),
    folder = new MemoryDirectoryHandle("Входящие");
  const tracks = [
    ["CD2/1.mp3", { disc: "2/2", track: "1/1", title: "Эпилог" }],
    ["CD1/1.mp3", { disc: "1/2", track: "1/2", title: "Глава 1 — Цветы" }],
    ["CD1/0.mp3", { disc: "1/2", track: "0/2", title: "Track 00" }],
  ];
  for (const [path, tags] of tracks)
    await seed(folder, path, await recording(path.split("/").at(-1), tags));
  const { files } = await inspectSources(root, [folder]);
  assert.equal(files[0].audioQuality.bitrate, 128);
  const plan = await planImport(root, [], files);
  const expected = ["001.mp3", "002 — Цветы.mp3", "003 — Эпилог.mp3"].map(
    (name) => "В. Соловьёв/Ботаника/mp3-128/" + name,
  );
  assert.deepEqual(
    plan.map((item) => item.to),
    expected,
  );
  assert.ok(plan.every((item) => !item.tags));
  const automatic = await planFiling(
    folder,
    await scanDirectory(folder),
    LIBRARY_MASK,
  );
  assert.deepEqual(automatic.map((item) => item.to).sort(), expected);
  assert.deepEqual((await copyImports(root, plan)).copied, expected);
  for (const item of plan) {
    const saved = await (await resolveFile(root, item.to)).getFile();
    assert.equal(await fingerprintFile(saved), item.source.fingerprint);
    assert.equal(
      await fingerprintFile(await item.source.handle.getFile()),
      item.source.fingerprint,
    );
  }
});

test("library preset uses constant-width names for 1000 tracks even after a partial selection", async () => {
  const root = new MemoryDirectoryHandle();
  const files = Array.from({ length: 1000 }, (_, i) => ({
    name: i + ".mp3",
    path: i + ".mp3",
    extension: "mp3",
    kind: "audio",
    fingerprint: String(i),
    tags: { fields: { artist: "Автор", album: "Книга", track: String(i) } },
  }));
  const plan = await planImport(root, [], files);
  assert.equal(plan[0].to, "Автор/Книга/mp3/0001.mp3");
  assert.equal(plan[999].to, "Автор/Книга/mp3/1000.mp3");
  assert.deepEqual(
    plan.map((item) => item.to),
    plan.map((item) => item.to).sort(),
  );
  const partial = await planImport(
    root,
    [],
    [
      {
        ...files[0],
        tags: { fields: { artist: "Автор", album: "Книга", track: "2/1080" } },
      },
    ],
  );
  assert.equal(partial[0].to, "Автор/Книга/mp3/0002.mp3");
});

test("library preset keeps unknown files, separate editions and VBR tracks together in their own directories", async () => {
  const root = new MemoryDirectoryHandle();
  const one = new MemoryDirectoryHandle("Первая запись"),
    two = new MemoryDirectoryHandle("Вторая запись");
  await seed(
    one,
    "1.mp3",
    await recording("1.mp3", { title: "Первый вариант" }),
  );
  await seed(
    two,
    "1.mp3",
    await recording("1.mp3", { title: "Другой вариант" }),
  );
  const { files } = await inspectSources(root, [
    one,
    two,
    await recording("00.mp3", { album: "Сказка" }, [128, 96, 128]),
    await recording("01.mp3", { album: "Сказка", title: "Волшебник" }),
    await recording("02.mp3", { album: "", artist: "Unknown artist" }),
    new File(["hello"], "Текст.txt"),
  ]);
  const plan = await planImport(root, [], files);
  for (const item of plan) {
    if (item.from === "00.mp3")
      assert.equal(item.to, "В. Соловьёв/Сказка/mp3/001.mp3");
    else if (item.from === "01.mp3")
      assert.equal(item.to, "В. Соловьёв/Сказка/mp3/002 — Волшебник.mp3");
    else assert.equal(item.from, item.to);
  }
  const asIs = await planImport(root, [], files, "", { normalizeTags: true });
  assert.ok(asIs.every((item) => item.to === item.from && !item.tags));
});

test("retagging is opt-in on copies and remembers originals through a rename and tag change", async (t) => {
  const root = new MemoryDirectoryHandle(),
    source = new MemoryDirectoryHandle("Источник");
  const store = memoryDatabase();
  for (const method of ["get", "put", "delete", "putMany"])
    t.mock.method(db, method, store[method].bind(store));
  await store.put("meta", {
    key: "library-root:offline",
    rootId: "offline",
    handle: { name: "Полки" },
  });
  const fileA = await recording("a.mp3", {
    disc: "1/2",
    track: "1/1",
    title: "Первая",
  });
  const fileB = await recording("b.mp3", {
    disc: "2/2",
    track: "1/1",
    title: "Вторая",
  });
  await seed(source, "a.mp3", fileA);
  await seed(source, "b.mp3", fileB);
  const { files } = await inspectSources(root, [source]);
  const plan = await planImport(root, [], files, LIBRARY_MASK, {
    normalizeTags: true,
  });
  assert.equal(plan[1].tags.track, 2);
  assert.equal(plan[1].tags.total, 2);
  const { copied, errors } = await copyImports(root, plan, {
    rootId: "offline",
  });
  assert.deepEqual(errors, []);
  assert.equal(copied.length, 2);
  const copy = await (await resolveFile(root, copied[1])).getFile();
  const tagged = await readMetadata(copy, { filename: "x.mp3" });
  assert.equal(tagged.fields.disc, "1/1");
  assert.equal(tagged.fields.track, "002/2");
  assert.equal(tagged.fields.album, "Ботаника");
  assert.equal(
    await fingerprintFile(await files[1].handle.getFile()),
    files[1].fingerprint,
  );
  const rows = await scanDirectory(root);
  await reconcileFiles("offline", root, rows);
  const originals = await planImport(root, rows, files);
  assert.ok(originals.every((item) => item.duplicate));
  const renamed = "Совсем новое имя.mp3";
  await seed(
    root,
    renamed,
    await writeMetadata(copy, { title: "Другое название" }),
  );
  const parts = copied[1].split("/"),
    leaf = parts.pop();
  let dir = root;
  for (const part of parts) dir = await dir.getDirectoryHandle(part);
  await dir.removeEntry(leaf);
  const after = await scanDirectory(root);
  await reconcileFiles("offline", root, after, {
    renames: [{ from: copied[1], to: renamed }],
  });
  const repeated = await planImport(root, after, files);
  assert.equal(repeated[1].duplicate, renamed);
  await root.removeEntry(renamed);
  const fresh = await planImport(root, after, files);
  assert.equal(fresh[1].to, copied[1]);
});

test("a metadata error after a tagged file import still returns the copy and detects retries", async (t) => {
  const root = new MemoryDirectoryHandle();
  const file = await recording("a.mp3", { track: "2/15", title: "Пролог" });
  const { files } = await inspectSources(root, [file]);
  const plan = await planImport(root, [], files, LIBRARY_MASK, {
    normalizeTags: true,
  });
  t.mock.method(db, "get", async () => null);
  t.mock.method(db, "put", async (_, row) => {
    if (row.key === "import-originals:offline")
      throw new DOMException("quota", "QuotaExceededError");
  });
  const { copied, errors, warnings, retagged } = await copyImports(root, plan, {
    rootId: "offline",
  });
  assert.deepEqual(errors, []);
  assert.deepEqual(copied, [plan[0].to]);
  assert.deepEqual(await paths(root), copied);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /Копии сохранены.*quota/);
  const row = retagged.get(copied[0]);
  const copy = await (await resolveFile(root, copied[0])).getFile();
  assert.equal(row.fingerprint, await fingerprintFile(copy));
  assert.equal(row.originalFingerprint, await fingerprintFile(file));
  assert.notEqual(row.fingerprint, row.originalFingerprint);
  const [retry] = await planImport(root, [row], files);
  assert.equal(retry.duplicate, copied[0]);
  assert.equal(retry.to, undefined);
});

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
  assert.equal(loadImportRule("one"), LIBRARY_MASK);
  const key = "dowlit-import:one";
  preferences.set(key, JSON.stringify({ mask: "", auto: true }));
  assert.equal(loadImportRule("one"), "");
  assert.equal(loadAutoRule("one"), "");
  preferences.set(key, JSON.stringify({ mask: LIBRARY_MASK, auto: true }));
  assert.equal(loadAutoRule("one"), LIBRARY_MASK);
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
