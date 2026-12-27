import test from "node:test";
import assert from "node:assert/strict";
import { zipSync } from "../src/vendor/fflate.js";
import { pathIndex, samePath } from "../src/manifest-paths.js";
import {
  matchManifest,
  validateLocalCopy,
  verifyManifestMatches,
} from "../src/optimizer-links.js";
import { compareZip } from "../src/optimizer-zip.js";
import {
  MemoryDirectoryHandle,
  seed,
  paths,
  read,
} from "./helpers/memory-fs.mjs";
import { memoryDatabase } from "../src/db.js";
import { fingerprintFile } from "../src/file-identity.js";
import { scanDirectory, resolveFile } from "../src/local-files.js";
import { groupLibrary, openGroup, reviewBook } from "../src/optimizer.js";
import {
  applyOptimization,
  lastBatch,
  undoOptimization,
} from "../src/optimizer-write.js";

const base = "Автор/Мой рассвет".normalize("NFD");
const directory = base + "/mp3-128";
const first = directory + "/001.mp3";
const old = (directory + "/002.mp3").normalize();
const current = directory + "/002 — Пролог.mp3";
const zipPath = base + "/mp3-zip/Книга.mp3.zip";

function bytes(fill) {
  const data = new Uint8Array(384 * 8).fill(fill);
  for (let n = 0; n < 8; n++) data.set([255, 251, 0x94, 0], 384 * n);
  return data;
}
async function fixture() {
  const root = new MemoryDirectoryHandle("Книги");
  const zip = zipSync({ "01.mp3": bytes(1), "02.mp3": bytes(2) });
  const book = {
    id: "10",
    base,
    schemaVersion: 1,
    files: [
      {
        key: "1",
        format: "mp3-128",
        filename: "01.mp3",
        path: first.normalize(),
        size: bytes(1).length,
      },
      {
        key: "2",
        format: "mp3-128",
        filename: "02.mp3",
        path: old,
        size: bytes(2).length,
      },
      {
        key: "z",
        format: "mp3-zip",
        path: zipPath.normalize(),
        size: zip.length,
      },
      { key: "preview", fragment: true, filename: "02.mp3", format: "mp3-128" },
    ],
  };
  const files = [];
  for (const [path, data] of [
    [first, bytes(1)],
    [current, bytes(2)],
    [zipPath, zip],
  ]) {
    const handle = await seed(root, path, data);
    files.push({ path, file: await handle.getFile(), handle });
  }
  const exact = await compareZip(files[2].file, files.slice(0, 2));
  assert.equal(exact.exact, true, exact.reason);
  return {
    root,
    book,
    files,
    archives: [{ ...exact, directory, path: zipPath }],
  };
}

test("NFC is comparison-only and ambiguous names are never resolved", () => {
  const rows = [
    { path: first },
    { path: first.normalize() },
    { path: current },
  ];
  const index = pathIndex(rows);
  assert.equal(index.get(first), null);
  assert.equal(index.get(first.normalize()), null);
  assert.equal(index.get(current.normalize()), rows[2]);
  assert.equal(index.get(old), undefined);
  assert.equal(samePath(first, first.normalize()), true);
  assert.equal(samePath(first, first.toUpperCase()), false);
  assert.equal(samePath(null, null), false);
});

test("restore only missing manifest paths with a complete per-track ZIP proof", async () => {
  const { root, book, files, archives } = await fixture();
  const before = await paths(root);
  const original = structuredClone(book);
  const links = matchManifest(book, files, archives);
  assert.deepEqual(links, [{ key: "2", from: old, to: current }]);
  assert.deepEqual(
    await verifyManifestMatches(book, files, archives, links, { root }),
    links,
  );
  assert.deepEqual(await paths(root), before);
  assert.deepEqual(book, original);
  assert.equal(files[1].fileKey, undefined);
  book.files[1].path = current.normalize();
  assert.deepEqual(matchManifest(book, files, archives), []);
});

test("ambiguous paths, editions, numbers, sizes or archive entries reject the entire proposal", async () => {
  const { book, files, archives } = await fixture();
  const cases = [
    (b) => b.files[1].size++,
    (b) => (b.files[1].path = directory + "/003.mp3"),
    (b) => (b.files[1].filename = "01.mp3"),
    (b) => (b.files[0].key = "2"),
    (b) => (b.files[2].fragment = true),
    (b) => (b.base = "Другой автор/Книга"),
    (_, f) => f.push({ ...f[0], path: old }),
    (_, f) => f.push({ ...f[1], path: current.normalize() }),
    (_, f) => (f[1].fileKey = "other"),
    (_, f) => (f[1].file = new Blob([])),
    (_, f, a) => a.push(a[0]),
    (_, f, a) => (a[0].exact = false),
    (_, f, a) => (a[0].pairs[0].path = current),
    (_, f, a) => (a[0].pairs[0].entry = "02.mp3"),
    (_, f, a) => a[0].pairs.pop(),
  ];
  for (const mutate of cases) {
    const b = structuredClone(book),
      f = files.map((row) => ({ ...row })),
      a = structuredClone(archives);
    mutate(b, f, a);
    assert.deepEqual(matchManifest(b, f, a), [], mutate.toString());
  }
});

test("commit rechecks hashes, the proposed targets and old names on disk", async () => {
  const { root, book, files, archives } = await fixture();
  const links = matchManifest(book, files, archives);
  const copy = files.slice();
  copy[1] = { ...files[1], file: new Blob([bytes(9)]) };
  await assert.rejects(
    verifyManifestMatches(book, copy, archives, links, { root }),
    /изменились/,
  );
  await assert.rejects(
    verifyManifestMatches(
      book,
      files,
      archives,
      [{ ...links[0], to: "other" }],
      { root },
    ),
    /изменились/,
  );
  await seed(root, directory + "/002.MP3", "foreign");
  await assert.rejects(
    verifyManifestMatches(book, files, archives, links, { root }),
    /занят/,
  );
  const signal = AbortSignal.abort();
  await assert.rejects(
    verifyManifestMatches(book, files, archives, links, { signal }),
    { name: "AbortError" },
  );
});

const asBook = (format) => ({
  id: "15",
  schemaVersion: 1,
  base,
  files: [
    {
      key: "k",
      format,
      kind: "text",
      size: 20,
      path: (base + "/" + format + "/Книга." + format).normalize(),
    },
    { key: "preview", format, fragment: true, path: "fragment" },
  ],
});
const pdf = new File(
  [
    "%PDF-1.4\nxref\n0 1\n0000000000 65535 f\ntrailer\n<</Size 1>>\nstartxref\n9\n%%EOF\n",
  ],
  "Оригинал.PDF",
);

test("associate the user's PDF with a unique card without copying, replacing or modifying anything", async () => {
  const root = new MemoryDirectoryHandle("Книги");
  const book = asBook("pdf");
  const original = structuredClone(book);
  await seed(root, base + "/cover.jpg", "cover");
  const before = await paths(root);
  assert.deepEqual(await validateLocalCopy(book, pdf, { root }), {
    key: "k",
    to: base + "/pdf/Книга.pdf",
    format: "pdf",
  });
  assert.deepEqual(await paths(root), before);
  assert.deepEqual(book, original);
  await seed(root, base + "/pdf/Книга.pdf", "another");
  await assert.rejects(validateLocalCopy(book, pdf, { root }), /занят/);
  await assert.rejects(
    validateLocalCopy(book, pdf, { signal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
});

test("reject paths outside the selected edition, ambiguity, previews and malformed PDFs", async () => {
  for (const path of [
    "../Файл.pdf",
    "Книга/pdf/Книга.pdf",
    base + "/pdf/../Книга.pdf",
    base + "/pdf/x/a.pdf",
    base + "/pdf/a.epub",
  ]) {
    const book = asBook("pdf");
    book.files[0].path = path;
    await assert.rejects(validateLocalCopy(book, pdf), /однозначного/);
  }
  const b = asBook("pdf");
  b.files.push({ ...b.files[0], key: "second" });
  await assert.rejects(validateLocalCopy(b, pdf), /однозначного/);
  b.files.splice(0, 1);
  b.files.at(-1).fragment = true;
  await assert.rejects(validateLocalCopy(b, pdf), /однозначного/);
  for (const data of [
    "<html>",
    "%PDF-1.7\ntruncated",
    "%PDF-1.7\n%%EOF\n",
    "%PDF-1.7\nstartxref\n250\n%%EOF",
  ]) {
    await assert.rejects(
      validateLocalCopy(asBook("pdf"), new File([data], "copy.pdf")),
      /повреждён/,
    );
  }
});

test("a preview may share the path of the full edition, but never its key", async () => {
  const book = asBook("pdf");
  const [full, preview] = book.files;
  preview.path = full.path;
  book.files.reverse();
  assert.equal((await validateLocalCopy(book, pdf)).key, full.key);
  preview.key = full.key;
  await assert.rejects(validateLocalCopy(book, pdf), /однозначного/);
});

const epubEntries = {
  mimetype: "application/epub+zip",
  "META-INF/container.xml":
    '<container><rootfiles><rootfile full-path="bk/book.opf"/></rootfiles></container>',
  "bk/book.opf":
    '<package><metadata/><manifest><item id="x" href="c.xhtml"/></manifest><spine><itemref idref="x"/></spine></package>',
  "bk/c.xhtml": "<html><body>Content</body></html>",
};
function epubZip(data = epubEntries) {
  return zipSync(
    Object.fromEntries(
      Object.entries(data).map(([k, v]) => [k, new TextEncoder().encode(v)]),
    ),
    { level: 0 },
  );
}
test("EPUB requires its container, package document, content and valid CRCs", async () => {
  const validate = (zip) =>
    validateLocalCopy(asBook("epub"), new File([zip], "Копия.epub"));
  assert.deepEqual(await validate(epubZip()), {
    key: "k",
    to: base + "/epub/Книга.epub",
    format: "epub",
  });
  for (const key of Object.keys(epubEntries))
    await assert.rejects(validate(epubZip({ ...epubEntries, [key]: "" })));
  const zip = epubZip();
  zip[Buffer.from(zip).indexOf("Content")] ^= 1;
  await assert.rejects(validate(zip), /CRC/);
});

const side = base + "/book.json";
const visible = async (root) =>
  (await paths(root)).filter((p) => !p.startsWith(".dowlit-"));
const fileAt = async (root, p) => (await resolveFile(root, p)).getFile();
async function session(root, book, links = []) {
  const rootId = "test";
  const store = memoryDatabase();
  store.prefix = async (name, prefix) =>
    (await store.all(name)).filter((r) => r.key.startsWith(prefix));
  const original = JSON.stringify({
    ...book,
    base: undefined,
    title: "Мой рассвет",
    authors: ["Автор"],
  });
  await seed(root, side, original);
  const before = await visible(root);
  const groups = groupLibrary(await scanDirectory(root));
  assert.equal(groups.length, 1);
  const review = await reviewBook(groups[0], await openGroup(root, groups[0]), {
    restricted: new Set([book.id]),
    links,
  });
  const opts = { store, refresh: async () => {} };
  return {
    book,
    root,
    review,
    store,
    original,
    apply: (options, copySource) =>
      applyOptimization(root, rootId, [review], groups, options, {
        ...opts,
        copySource,
      }),
    undo: async () => {
      const journal = await lastBatch(rootId, store);
      const result = await undoOptimization(root, rootId, journal.batch, opts);
      assert.deepEqual(result.errors, []);
      assert.equal(result.completed, 1);
      assert.deepEqual(await visible(root), before);
      assert.equal(await read(root, side), original);
      assert.equal(await lastBatch(rootId, store), undefined);
    },
  };
}

test("scan, apply and undo a path repair as a single manifest edit preserving all MP3, ZIP and original bytes", async () => {
  const { book, root, files } = await fixture();
  const s = await session(root, book);
  const media = await Promise.all(files.map((r) => fingerprintFile(r.file)));
  assert.equal(s.review.blocked, false);
  assert.deepEqual(s.review.matches, [{ key: "2", from: old, to: current }]);
  assert.equal(await read(root, side), s.original);
  const changed = await s.apply({
    relink: true,
  });
  assert.deepEqual(changed.errors, []);
  assert.equal(changed.completed, 1);
  const after = JSON.parse(await read(root, side));
  assert.equal(after.files[1].path, current);
  assert.equal(after.files[1].localSize, bytes(2).length);
  assert.equal(after.files[0].path, first.normalize());
  assert.deepEqual(
    (await lastBatch("test", s.store)).books[0].steps.map((step) => step.from),
    [side],
  );
  assert.deepEqual(
    await Promise.all(
      files.map(async (r) => fingerprintFile(await fileAt(root, r.path))),
    ),
    media,
  );
  await s.undo();
});

test("confirmed path repair, tag changes and ZIP backup share one reversible operation", async () => {
  const { book, root } = await fixture();
  const s = await session(root, book);
  assert.equal(s.review.autoRelink, true);
  const result = await s.apply({
    relink: true,
    zip: true,
    names: true,
    tags: true,
    compact: true,
  });
  assert.deepEqual(result.errors, []);
  const journal = await lastBatch("test", s.store);
  assert.ok(journal.books[0].steps.some((x) => x.snapshotPath));
  assert.ok(
    journal.books[0].steps.some((x) => x.from.endsWith(".zip") && !x.to),
  );
  const after = JSON.parse(await read(root, side));
  for (const f of after.files.filter((f) => f.path?.endsWith(".mp3")))
    assert.equal((await fileAt(root, f.path)).size, f.localSize);
  await s.undo();
});
async function copySession(format, source) {
  const root = new MemoryDirectoryHandle("Книги");
  await seed(root, base + "/cover.jpg", "cover");
  const s = await session(root, asBook(format));
  assert.equal(s.review.cardOnly, true);
  assert.equal(s.review.restricted, true);
  assert.deepEqual(s.review.copyFormats, [format]);
  const assignment = await validateLocalCopy(s.book, source, { root });
  s.review.localCopy = {
    ...assignment,
    size: source.size,
    hash: await fingerprintFile(source),
  };
  return s;
}

for (const [format, source] of [
  ["pdf", pdf],
  ["epub", new File([epubZip()], "Моя книга.epub")],
]) {
  test(
    "apply and undo a local " +
      format +
      " copy without altering the original or creating a download",
    async () => {
      const hash = await fingerprintFile(source);
      const s = await copySession(format, source);
      const { root, review, store } = s;
      const result = await s.apply({ copy: true }, source);
      assert.deepEqual(result.errors, []);
      assert.equal(result.completed, 1);
      const { to } = review.localCopy;
      const copy = await fileAt(root, to);
      assert.equal(await fingerprintFile(copy), hash);
      const meta = JSON.parse(await read(root, side));
      assert.equal(meta.files[0].source, "local");
      assert.equal(meta.files[0].path, to);
      assert.equal(meta.files[0].localSize, source.size);
      assert.equal(meta.files[1].fragment, true);
      assert.deepEqual(await store.all("files"), []);
      assert.deepEqual(await store.all("jobs"), []);
      await s.undo();
      assert.equal(await fingerprintFile(source), hash);
    },
  );
}

test("a changed PDF after preview aborts before publishing a copy or backing up the manifest", async () => {
  const s = await copySession("pdf", pdf);
  const changed = new File(
    [(await pdf.text()).replace("1.4", "1.5")],
    pdf.name,
  );
  const before = await paths(s.root);
  const result = await s.apply({ copy: true }, changed);
  assert.equal(result.completed, 0);
  assert.equal(result.errors.length, 1);
  assert.deepEqual(await paths(s.root), before);
  assert.equal(await read(s.root, side), s.original);
});

test("manual copy isn't offered when a previously downloaded format is missing", async () => {
  const root = new MemoryDirectoryHandle("Книги");
  await seed(root, base + "/cover.jpg", "cover");
  const book = asBook("pdf");
  const { review } = await session(root, book, [
    {
      bookId: book.id,
      format: "pdf",
      presence: "missing",
      localPath: book.files[0].path,
    },
  ]);
  assert.deepEqual(review.copyFormats, []);
});
