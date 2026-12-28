import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanFolders,
  isDisposableSidecar,
  planFolders,
  removeOrphanSidecar,
} from "../src/cleanup-folders.js";
import {
  MemoryDirectoryHandle,
  blankSidecar,
  read,
  seed,
} from "./helpers/memory-fs.mjs";

async function mkdir(root, path) {
  let dir = root;
  for (const part of path.split("/"))
    dir = await dir.getDirectoryHandle(part, { create: true });
  return dir;
}
const names = (plan) => plan.map((item) => item.path);

test("only vacated paths are planned, once, bottom up, without recursive deletion", async (t) => {
  const root = new MemoryDirectoryHandle();
  const author = await mkdir(root, "Author");
  const book = await mkdir(author, "Book");
  await mkdir(book, "mp3-zip");
  const other = await mkdir(root, "Unrelated");
  await seed(root, "._Author", blankSidecar());
  await seed(author, "._Book", blankSidecar());
  await seed(book, "._mp3-zip", blankSidecar());
  const removals = [];
  for (const dir of [root, author, book]) {
    const remove = dir.removeEntry.bind(dir);
    t.mock.method(dir, "removeEntry", async (name, options) => {
      removals.push([name, options?.recursive]);
      return remove(name, options);
    });
  }
  const source = "Author/Book/mp3-zip/chapters.zip";
  const files = [source, source, "Author/Book/book.json"];
  const plan = await planFolders(root, files);
  assert.deepEqual(names(plan), [
    "Author/Book/mp3-zip",
    "Author/Book",
    "Author",
  ]);
  assert.deepEqual(removals, []);
  assert.deepEqual(await cleanFolders(root, plan), { removed: 3, skipped: 0 });
  assert.deepEqual(removals, [
    ["mp3-zip", false],
    ["._mp3-zip", false],
    ["Book", false],
    ["._Book", false],
    ["Author", false],
    ["._Author", false],
  ]);
  assert.equal(await root.getDirectoryHandle("Unrelated"), other);
  assert.deepEqual(await planFolders(root, files), []);
  assert.deepEqual(await cleanFolders(root, plan), { removed: 0, skipped: 3 });
  assert.equal(removals.length, 6);
});

test("hidden data, partial downloads, unknown AppleDouble files and other folders prevent cleanup", async () => {
  const root = new MemoryDirectoryHandle();
  const paths = [];
  for (const name of [
    "book.json",
    ".DS_Store",
    "._track.mp3",
    "song.part",
    "file.crdownload",
    ".hidden",
    "keep.txt",
  ]) {
    const folder = "with-" + name;
    await seed(root, folder + "/" + name, "keep");
    paths.push(folder + "/old.mp3");
  }
  await mkdir(root, "Private/Empty");
  paths.push("Private/song.mp3");
  await mkdir(root, "Marked");
  await seed(root, "._Marked", "private data");
  paths.push("Marked/song.mp3");
  await mkdir(root, "Nested/Old");
  const sibling = await mkdir(root, "Nested/Personal");
  paths.push("Nested/Old/song.mp3");
  const plan = await planFolders(root, paths);
  assert.deepEqual(names(plan), ["Nested/Old"]);
  assert.deepEqual(await cleanFolders(root, plan), { removed: 1, skipped: 0 });
  assert.equal(
    await (
      await root.getDirectoryHandle("Nested")
    ).getDirectoryHandle("Personal"),
    sibling,
  );
  assert.equal(await read(root, "._Marked"), "private data");
});

test("a root file, internal folders and unsafe paths cannot nominate a directory", async () => {
  const root = new MemoryDirectoryHandle();
  for (const folder of [
    ".dowlit",
    ".dowlit-backups",
    ".dowlit-temp",
    ".other",
    "__MACOSX",
    "System Volume Information",
    "Empty",
  ])
    await mkdir(root, folder);
  const paths = [
    ".dowlit/catalog.json",
    ".dowlit-backups/book.mp3",
    ".dowlit-temp/write",
    ".other/old.mp3",
    "__MACOSX/old.mp3",
    "System Volume Information/old.mp3",
    "Empty/.hidden",
    "Empty/../bad",
    "Empty//bad",
    "/Empty/track",
    "Empty/.",
    "Empty",
    "book.json",
  ];
  assert.deepEqual(await planFolders(root, paths), []);
  assert.equal(root.children.size, 7);
});

test("new files, hidden children and even new blank companions invalidate the preview", async () => {
  const root = new MemoryDirectoryHandle();
  const folders = ["Book", "Finder", "Sidecar", "Child"];
  for (const folder of folders) await mkdir(root, folder);
  const plan = await planFolders(
    root,
    folders.map((f) => f + "/old.mp3"),
  );
  assert.equal(plan.length, folders.length);
  await seed(root, "Book/song.mp3", "real");
  await seed(root, "Finder/.DS_Store", "finder");
  await seed(root, "._Sidecar", blankSidecar());
  await mkdir(root, "Child/Personal");
  assert.deepEqual(await cleanFolders(root, plan), { removed: 0, skipped: 4 });
  assert.equal(await read(root, "Book/song.mp3"), "real");
  assert.equal(await read(root, "Finder/.DS_Store"), "finder");
  assert.equal(root.children.size, 5);
});

test("a directory or companion swapped at the same path does not inherit consent", async () => {
  const root = new MemoryDirectoryHandle();
  for (const folder of ["Book", "Companion", "Modified"])
    await mkdir(root, folder);
  await seed(root, "._Companion", blankSidecar());
  const modified = await seed(root, "._Modified", blankSidecar());
  const plan = await planFolders(root, ["Book/a", "Companion/b", "Modified/c"]);
  assert.equal(plan.length, 3);
  await root.removeEntry("Book");
  const replacement = await mkdir(root, "Book");
  const companion = await seed(root, "._Companion", blankSidecar());
  const changed = blankSidecar();
  changed[50] = 1; // FinderInfo
  modified.data = new Blob([changed]);
  assert.deepEqual(await cleanFolders(root, plan), { removed: 0, skipped: 3 });
  assert.equal(await root.getDirectoryHandle("Book"), replacement);
  assert.equal(await root.getFileHandle("._Companion"), companion);
  assert.equal(await root.getFileHandle("._Modified"), modified);
});

test("a child arriving between final enumeration and removal survives the OS guard", async (t) => {
  const root = new MemoryDirectoryHandle();
  await mkdir(root, "Book");
  await seed(root, "._Book", blankSidecar());
  const plan = await planFolders(root, ["Book/song.mp3"]);
  const remove = root.removeEntry.bind(root);
  const calls = [];
  t.mock.method(root, "removeEntry", async (name, options) => {
    calls.push([name, options?.recursive]);
    await seed(root, "Book/just-arrived.mp3", "new");
    return remove(name, options);
  });
  assert.deepEqual(await cleanFolders(root, plan), { removed: 0, skipped: 1 });
  assert.deepEqual(calls, [["Book", false]]);
  assert.equal(await read(root, "Book/just-arrived.mp3"), "new");
  assert.ok(root.children.has("._Book"));
});

test("Unicode spelling follows one physical directory, never two equally named directories", async () => {
  const root = new MemoryDirectoryHandle();
  const name = "Мой дом",
    other = name.normalize("NFD");
  await mkdir(root, other);
  const files = [name + "/01.mp3"];
  assert.deepEqual(names(await planFolders(root, files)), [other]);
  await mkdir(root, name);
  assert.deepEqual(await planFolders(root, [...files, other + "/02.mp3"]), []);
  assert.equal(root.children.size, 2);
});

test("abort stops both preview and execution and a new preview can finish the job", async (t) => {
  const root = new MemoryDirectoryHandle();
  await mkdir(root, "A");
  await mkdir(root, "B");
  const files = ["A/a", "B/b"];
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(planFolders(root, files, { signal: abort.signal }), {
    name: "AbortError",
  });
  const plan = await planFolders(root, files);
  assert.deepEqual(await cleanFolders(root, plan, { signal: abort.signal }), {
    removed: 0,
    skipped: 0,
  });
  const controller = new AbortController();
  const remove = root.removeEntry.bind(root);
  t.mock.method(root, "removeEntry", async (...args) => {
    await remove(...args);
    controller.abort();
  });
  assert.deepEqual(
    await cleanFolders(root, plan, { signal: controller.signal }),
    { removed: 1, skipped: 0 },
  );
  const remaining = await planFolders(root, files);
  assert.deepEqual(names(remaining), ["B"]);
  assert.deepEqual(await cleanFolders(root, remaining), {
    removed: 1,
    skipped: 0,
  });
  assert.equal(root.children.size, 0);
});

test("only the recognised blank AppleDouble layout qualifies, never resource data, tags or arbitrary 4 KiB files", async () => {
  const root = new MemoryDirectoryHandle();
  assert.equal(
    await isDisposableSidecar(await seed(root, "._valid", blankSidecar())),
    true,
  );
  assert.equal(
    await isDisposableSidecar(await seed(root, "normal", blankSidecar())),
    false,
  );
  assert.equal(
    await isDisposableSidecar(
      await seed(root, "._random", new Uint8Array(4096)),
    ),
    false,
  );
  for (const offset of [0, 50, 96, 119, 140, 195, 1024, 3818, 3890, 4095]) {
    const bytes = blankSidecar();
    bytes[offset] ^= 0xff;
    assert.equal(
      await isDisposableSidecar(await seed(root, "._changed", bytes)),
      false,
      "offset " + offset,
    );
  }
});

test("orphan cleanup requires the original companion and no replacement file or folder", async () => {
  const root = new MemoryDirectoryHandle();
  const handle = await seed(root, "._song.mp3", blankSidecar());
  const remove = () => removeOrphanSidecar(root, "song.mp3", handle);
  await seed(root, "song.mp3", "audio");
  assert.equal(await remove(), false);
  assert.equal(await read(root, "song.mp3"), "audio");
  await root.removeEntry("song.mp3");
  await mkdir(root, "song.mp3");
  assert.equal(await remove(), false);
  await root.removeEntry("song.mp3");
  const replacement = await seed(root, "._song.mp3", blankSidecar());
  assert.equal(await remove(), false);
  assert.equal(await root.getFileHandle("._song.mp3"), replacement);
  assert.equal(await removeOrphanSidecar(root, "song.mp3", replacement), true);
  assert.equal(await removeOrphanSidecar(root, "song.mp3", replacement), false);
});
