import test from "node:test";
import assert from "node:assert/strict";
import { zipSync, Zip, ZipDeflate } from "../src/vendor/fflate.js";
import { listArchive, extractArchive } from "../src/archive.js";
import {
  MemoryDirectoryHandle,
  MemoryFileHandle,
  seed,
  read,
  paths,
} from "./helpers/memory-fs.mjs";
const encode = (text) => new TextEncoder().encode(text);
const archive = (entries, options = {}) =>
  new File(
    [
      zipSync(
        Object.fromEntries(
          Object.entries(entries).map(([name, value]) => [
            name,
            typeof value === "string" ? encode(value) : value,
          ]),
        ),
        options,
      ),
    ],
    "book.zip",
  );
const offsets = (bytes) => {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
    result = [];
  for (let i = 0; i + 46 <= bytes.length; i++)
    if (v.getUint32(i, true) === 0x02014b50) result.push(i);
  return result;
};
function mutate(bytes, fn) {
  const result = bytes.slice();
  fn(new DataView(result.buffer), offsets(result));
  return new File([result], "book.zip");
}

test("list reads ZIP directory without inflating contents and returns sizes", async () => {
  const zip = archive({
    "Автор/001.mp3": "audio payload",
    "Автор/book.fb2": "text",
    "empty/": new Uint8Array(),
  });
  const listed = await listArchive(zip);
  assert.equal(listed.length, 3);
  assert.deepEqual(
    listed.map((x) => x.name),
    ["Автор/001.mp3", "Автор/book.fb2", "empty"],
  );
  assert.equal(listed[0].size, 13);
  assert.equal(listed[2].directory, true);
});

test("stored and deflated archives stream to separate files while keeping the original", async () => {
  for (const level of [0, 6]) {
    const zip = archive(
        {
          "Author/001.mp3": "audio".repeat(1000),
          "book.fb2": "<FictionBook />",
        },
        { level },
      ),
      root = new MemoryDirectoryHandle();
    await seed(root, "source.zip", new Uint8Array(await zip.arrayBuffer()));
    const result = await extractArchive(zip, root, "Extracted", {
      keepArchive: false,
    });
    assert.equal(result.files.length, 2);
    assert.equal(
      await read(root, "Extracted/Author/001.mp3"),
      "audio".repeat(1000),
    );
    assert.equal(await read(root, "Extracted/book.fb2"), "<FictionBook />");
    assert.ok((await paths(root)).includes("source.zip"));
    assert.ok(!(await paths(root)).some((p) => p.startsWith(".dowlit-temp/")));
  }
});

test("streaming ZIP data descriptors are validated and extracted", async () => {
  const chunks = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    chunks.push(chunk);
  });
  const entry = new ZipDeflate("audio/001.mp3");
  zip.add(entry);
  entry.push(encode("first "), false);
  entry.push(encode("second"), true);
  zip.end();
  const file = new File(chunks, "stream.zip"),
    root = new MemoryDirectoryHandle();
  assert.equal((await listArchive(file)).length, 1);
  await extractArchive(file, root, "Extracted");
  assert.equal(await read(root, "Extracted/audio/001.mp3"), "first second");
});

test("ZIP paths reject traversal, absolute paths, Windows separators and case collisions", async () => {
  for (const name of [
    "../outside",
    "/outside",
    "C:/outside",
    "dir\\..\\outside",
    ".dowlit-backups/file",
    "CON.txt",
  ])
    await assert.rejects(listArchive(archive({ [name]: "x" })), /путь/);
  await assert.rejects(
    listArchive(archive({ "Book.mp3": "a", "book.mp3": "b" })),
    /повторяющиеся/,
  );
  await assert.rejects(
    listArchive(archive({ foo: "a", "foo/bar.mp3": "b" })),
    /конфликт/,
  );
});

test("encrypted, symlink and ZIP64 entries are explicitly rejected", async () => {
  const bytes = new Uint8Array(
    await archive({ "file.mp3": "audio" }, { level: 0 }).arrayBuffer(),
  );
  const encrypted = mutate(bytes, (v, central) => {
    v.setUint16(6, 1, true);
    v.setUint16(central[0] + 8, 1, true);
  });
  await assert.rejects(listArchive(encrypted), /Зашифрованные/);
  const symlink = mutate(bytes, (v, central) => {
    v.setUint16(central[0] + 4, 0x0314, true);
    v.setUint32(central[0] + 38, (0xa1ff * 65536) >>> 0, true);
  });
  await assert.rejects(listArchive(symlink), /символическую ссылку/);
  const zip64 = mutate(bytes, (v, central) =>
    v.setUint32(central[0] + 24, 0xffffffff, true),
  );
  await assert.rejects(listArchive(zip64), /ZIP64/);
});

test("CRC mismatch rolls back staged data and never leaves a partial final file", async () => {
  const bytes = new Uint8Array(
    await archive(
      { "one.mp3": "original data", "two.mp3": "second" },
      { level: 0 },
    ).arrayBuffer(),
  );
  const corrupt = mutate(bytes, (v) => {
    const start = 30 + v.getUint16(26, true) + v.getUint16(28, true);
    v.setUint8(start, v.getUint8(start) ^ 0xff);
  });
  const root = new MemoryDirectoryHandle();
  await seed(root, "untouched.txt", "original");
  await assert.rejects(extractArchive(corrupt, root, "Extracted"), /CRC/);
  assert.deepEqual(
    (await paths(root)).filter((path) => !path.startsWith(".dowlit-backups/")),
    ["untouched.txt"],
  );
});

test("existing output preflight prevents overwrite and any partial extraction", async () => {
  const root = new MemoryDirectoryHandle();
  await seed(root, "Extracted/two.mp3", "existing");
  await assert.rejects(
    extractArchive(
      archive({ "one.mp3": "new", "two.mp3": "new" }),
      root,
      "Extracted",
    ),
    /не перезаписывает/,
  );
  assert.deepEqual(await paths(root), ["Extracted/two.mp3"]);
  assert.equal(await read(root, "Extracted/two.mp3"), "existing");
});

test("cancellation cleans temporary files and preserves unrelated content", async () => {
  const root = new MemoryDirectoryHandle(),
    controller = new AbortController();
  await seed(root, "keep.txt", "keep");
  const zip = archive({ "a.mp3": "audio".repeat(20000), "b.mp3": "second" });
  await assert.rejects(
    extractArchive(zip, root, "Extracted", {
      signal: controller.signal,
      onProgress: () => controller.abort(),
    }),
    { name: "AbortError" },
  );
  assert.deepEqual(
    (await paths(root)).filter((path) => !path.startsWith(".dowlit-backups/")),
    ["keep.txt"],
  );
});

test("failure during final commit rolls back files already created by this extraction", async () => {
  const root = new MemoryDirectoryHandle(),
    get = root.getDirectoryHandle.bind(root);
  root.getDirectoryHandle = async (name, options) => {
    const dir = await get(name, options);
    if (name === "Extracted" && !dir.injected) {
      dir.injected = true;
      const original = dir.getFileHandle.bind(dir);
      dir.getFileHandle = async (name, opts) => {
        const h = await original(name, opts);
        if (name === "b.mp3") h.failWrite = true;
        return h;
      };
    }
    return dir;
  };
  await assert.rejects(
    extractArchive(
      archive({ "a.mp3": "first", "b.mp3": "second" }),
      root,
      "Extracted",
    ),
    /failure/,
  );
  assert.deepEqual(
    (await paths(root)).filter((path) => !path.startsWith(".dowlit-backups/")),
    [],
  );
});

test("EPUB is never automatically unpacked and decompression limits are checked early", async () => {
  const zip = archive({ "book.opf": "metadata" }),
    epub = new File([zip], "book.epub");
  await assert.rejects(
    extractArchive(epub, new MemoryDirectoryHandle(), "Extracted"),
    /EPUB/,
  );
  const bytes = new Uint8Array(
    await archive({ "x.mp3": "abc" }, { level: 6 }).arrayBuffer(),
  );
  const bomb = mutate(bytes, (v, central) =>
    v.setUint32(central[0] + 24, 100 * 1024 * 1024, true),
  );
  await assert.rejects(listArchive(bomb), /коэффициент/);
});

test("large file extraction reads bounded compressed slices and honors write backpressure", async () => {
  const input = new Uint8Array(512 * 1024);
  let state = 123456789;
  for (let i = 0; i < input.length; i++) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    input[i] = state >>> 24;
  }
  const zip = archive({ "large.mp3": input }, { level: 6 }),
    reads = [];
  const source = {
    name: "large.zip",
    size: zip.size,
    slice(start, end) {
      reads.push(end - start);
      return zip.slice(start, end);
    },
    arrayBuffer() {
      throw new Error("Do not buffer entire archive");
    },
  };
  const root = new MemoryDirectoryHandle(),
    result = await extractArchive(source, root, "Extracted");
  assert.equal(result.totalBytes, input.length);
  assert.ok(Math.max(...reads) <= 65557);
  assert.ok(reads.filter((size) => size === 16384).length > 10);
  const data = await (
    await (
      await root.getDirectoryHandle("Extracted")
    ).getFileHandle("large.mp3")
  ).getFile();
  assert.deepEqual(new Uint8Array(await data.arrayBuffer()), input);
});

test("archive transaction shares the file-operation lock with metadata writes", async () => {
  const { writeFileSafely } = await import("../src/local-files.js");
  const root = new MemoryDirectoryHandle();
  let pending,
    finished = false;
  await extractArchive(
    archive({ "a.mp3": "first", "b.mp3": "second" }),
    root,
    "Extracted",
    {
      onProgress: () => {
        if (!pending)
          pending = writeFileSafely(
            root,
            "edited.mp3",
            new Blob(["tags"]),
          ).then(() => {
            finished = true;
          });
        assert.equal(
          finished,
          false,
          "metadata write must wait for the complete archive transaction",
        );
      },
    },
  );
  await pending;
  assert.equal(finished, true);
  assert.equal(await read(root, "edited.mp3"), "tags");
});

function snapshot(root) {
  const copy = new MemoryDirectoryHandle(root.name);
  for (const [name, handle] of root.children) {
    if (handle.kind === "directory") copy.children.set(name, snapshot(handle));
    else {
      const file = new MemoryFileHandle(name, handle.data);
      file.modified = handle.modified;
      copy.children.set(name, file);
    }
  }
  return copy;
}

test("completed extraction receipt makes replay idempotent with CRC verification", async () => {
  const root = new MemoryDirectoryHandle(),
    zip = archive({ "a.mp3": "first", "b.mp3": "second" });
  const first = await extractArchive(zip, root, "Extracted");
  const folder = await root.getDirectoryHandle("Extracted"),
    a = await folder.getFileHandle("a.mp3"),
    before = a.modified;
  const second = await extractArchive(zip, root, "Extracted");
  assert.deepEqual(second, first);
  assert.equal(
    a.modified,
    before,
    "already completed output must not be rewritten",
  );
  const receipts = (await paths(root)).filter((path) =>
    path.startsWith(".dowlit-backups/extractions/"),
  );
  assert.equal(receipts.length, 3);
  assert.equal(
    JSON.parse(
      await read(
        root,
        receipts.find((path) => path.endsWith("/manifest.json")),
      ),
    ).state,
    "completed",
  );
  a.data = new Blob(["other"]);
  a.modified++;
  await assert.rejects(extractArchive(zip, root, "Extracted"), /изменился/);
  assert.equal(await read(root, "Extracted/a.mp3"), "other");
});

test("renderer interruption after first commit resumes remaining entries without overwriting verified output", async () => {
  const root = new MemoryDirectoryHandle(),
    zip = archive({ "a.mp3": "first", "b.mp3": "second" });
  let crashed;
  await assert.rejects(
    extractArchive(zip, root, "Extracted", {
      onProgress: (progress) => {
        if (progress.completed === 1) {
          crashed = snapshot(root);
          throw new Error("simulate renderer destruction");
        }
      },
    }),
    /renderer destruction/,
  );
  assert.ok(crashed);
  const first = await (
      await crashed.getDirectoryHandle("Extracted")
    ).getFileHandle("a.mp3"),
    before = first.modified;
  const result = await extractArchive(zip, crashed, "Extracted");
  assert.equal(result.files.length, 2);
  assert.equal(result.totalBytes, 11);
  assert.equal(first.modified, before);
  assert.equal(await read(crashed, "Extracted/b.mp3"), "second");
  assert.ok(
    !(await paths(crashed)).some((path) => path.startsWith(".dowlit-temp/")),
  );
});

test("owned zero-byte reservation left before atomic close can resume safely", async () => {
  const root = new MemoryDirectoryHandle(),
    zip = archive({ "a.mp3": "first", "b.mp3": "second" });
  let crashed;
  await assert.rejects(
    extractArchive(zip, root, "Extracted", {
      onProgress: (progress) => {
        if (progress.completed === 1) {
          crashed = snapshot(root);
          throw new Error("simulate renderer destruction");
        }
      },
    }),
  );
  const all = await paths(crashed),
    manifestPath = all.find((path) => path.endsWith("/manifest.json"));
  const manifest = JSON.parse(await read(crashed, manifestPath)),
    entry = manifest.files.find((file) => file.path === "Extracted/b.mp3");
  await seed(crashed, "Extracted/b.mp3", "");
  await seed(
    crashed,
    manifestPath.replace("manifest.json", "1.json"),
    JSON.stringify({ ...entry, state: "writing" }),
  );
  const result = await extractArchive(zip, crashed, "Extracted");
  assert.equal(result.files.length, 2);
  assert.equal(await read(crashed, "Extracted/b.mp3"), "second");
});

test("all files committed before lost completion acknowledgment are recognized after restart", async () => {
  const root = new MemoryDirectoryHandle(),
    zip = archive({ "a.mp3": "first", "b.mp3": "second" });
  let crashed;
  await extractArchive(zip, root, "Extracted", {
    onProgress: (progress) => {
      if (progress.completed === 2 && !crashed) crashed = snapshot(root);
    },
  });
  const before = await paths(crashed),
    manifestPath = before.find((path) => path.endsWith("/manifest.json"));
  assert.equal(
    JSON.parse(await read(crashed, manifestPath)).state,
    "committing",
  );
  const folder = await crashed.getDirectoryHandle("Extracted"),
    a = await folder.getFileHandle("a.mp3"),
    b = await folder.getFileHandle("b.mp3"),
    modified = [a.modified, b.modified];
  const result = await extractArchive(zip, crashed, "Extracted");
  assert.equal(result.files.length, 2);
  assert.deepEqual([a.modified, b.modified], modified);
  assert.equal(
    JSON.parse(await read(crashed, manifestPath)).state,
    "completed",
  );
});

test("receipt identity never grants ownership to another archive with the same filename", async () => {
  const root = new MemoryDirectoryHandle();
  await extractArchive(archive({ "a.mp3": "first" }), root, "Extracted");
  await assert.rejects(
    extractArchive(archive({ "a.mp3": "other" }), root, "Extracted"),
    /не перезаписывает/,
  );
  assert.equal(await read(root, "Extracted/a.mp3"), "first");
});
