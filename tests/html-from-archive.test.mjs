import test from "node:test";
import assert from "node:assert/strict";
import { htmlFromArchive } from "../src/html-from-archive.js";
import {
  inspectFolderDownload,
  startFolderDownload,
} from "../src/folder-downloads.js";
import { memoryDatabase } from "../src/db.js";
import { zipSync } from "../src/vendor/fflate.js";
import {
  MemoryDirectoryHandle,
  seed,
  paths,
  read,
} from "./helpers/memory-fs.mjs";

const body = new TextEncoder().encode("<html><body>Текст</body></html>");
const job = {
  id: "owner:123:456:unknown:html:folder:root",
  path: "Author/Book/Book.html",
  url: "https://www.litres.ru/download_book/123/456/Original.html",
  accountId: "owner",
  bookId: "123",
  folderRootId: "root",
  fileKey: "456:unknown:html",
  filename: "Original.html",
  format: "html",
  size: body.length,
};
const path = "Author/Book/Book.html.zip";
const entries = { "Original.html": body, "cover.jpg": new Uint8Array([1, 2]) };

async function fixture(zip = zipSync(entries)) {
  const root = new MemoryDirectoryHandle();
  await seed(root, path, zip);
  const database = memoryDatabase();
  const row = {
    key: "owner:123:456:unknown:html.zip:folder:root",
    accountId: "owner",
    bookId: "123",
    fileKey: "456:unknown:html.zip",
    format: "html.zip",
    localRootId: "root",
    localPath: path,
    localSize: zip.length,
    size: zip.length,
    expectedSize: zip.length + 1,
    downloadId: "folder:download",
    presenceSource: "filesystem",
    presence: "present",
    state: "completed",
  };
  await database.put("files", row);
  return { root, database, row };
}

test("HTML from a completed sibling ZIP is a byte-exact attachment with no filesystem changes", async () => {
  const { root, database } = await fixture();
  const result = await htmlFromArchive(job, root, { database });
  assert.equal(result.headers.get("content-type"), "text/html");
  assert.equal(result.headers.get("content-disposition"), "attachment");
  assert.equal(result.headers.get("content-length"), String(body.length));
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), body);
  assert.deepEqual(await paths(root), [path]);
});

test("rejects unrelated or untrusted records and unknown or excessive HTML sizes", async () => {
  const { root, database, row } = await fixture();
  for (const patch of [
    { fileKey: "457:unknown:html" },
    { filename: "Other.html" },
    { format: "pdf" },
    { asset: true },
    { fragment: true },
    { size: 0 },
    { size: body.length + 1 },
    { size: 33 * 1024 * 1024 },
  ])
    assert.equal(
      await htmlFromArchive({ ...job, ...patch }, root, { database }),
      null,
    );
  for (const patch of [
    { accountId: "other" },
    { bookId: "124" },
    { localRootId: "other" },
    { fileKey: "456:fragment:html.zip" },
    { format: "txt.zip" },
    { state: "failed" },
    { presence: "missing" },
    { localSize: 0 },
    { locallyModified: true },
    { downloadId: "folder:imported" },
    { localPath: "../Other.zip" },
  ]) {
    await database.put("files", { ...row, ...patch });
    assert.equal(await htmlFromArchive(job, root, { database }), null);
  }
});

test("corruption, removal and ambiguous HTML entries fall back, cancellation propagates", async () => {
  const damaged = zipSync(entries, { level: 0 });
  damaged[30 + job.filename.length] ^= 1;
  for (const zip of [damaged, zipSync({ ...entries, "Other.html": body })]) {
    const { root, database } = await fixture(zip);
    assert.equal(await htmlFromArchive(job, root, { database }), null);
  }
  const { database, root } = await fixture();
  await assert.rejects(
    htmlFromArchive(job, root, { database, signal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
  assert.equal(
    await htmlFromArchive(job, new MemoryDirectoryHandle(), { database }),
    null,
  );
});

test("retry uses a newly completed ZIP, validates HTML and commits once without another request", async () => {
  const { database, root, row } = await fixture();
  await database.delete("files", row.key);
  let requests = 0;
  const options = {
    database,
    fetchImpl: async () => {
      requests++;
      return new Response("<html><form>Login</form></html>", {
        headers: { "content-type": "text/html" },
      });
    },
  };
  await assert.rejects(startFolderDownload(job, root, options));
  assert.equal((await inspectFolderDownload(job, root)).complete, false);
  await database.put("files", row);
  const result = await startFolderDownload(job, root, options);
  assert.equal(result.verifiedSize, body.length);
  assert.equal(await read(root, job.path), new TextDecoder().decode(body));
  assert.equal((await inspectFolderDownload(job, root)).complete, true);
  assert.equal((await startFolderDownload(job, root, options)).path, job.path);
  assert.equal(requests, 1);
  assert.deepEqual(
    (await paths(root)).filter((p) => p.startsWith("Author/")),
    [job.path, path],
  );
});

test("a ZIP with a valid CRC cannot bypass the static HTML check", async () => {
  const form = new TextEncoder().encode(
    "<html><form></form></html>".padEnd(body.length),
  );
  const { database, root } = await fixture(zipSync({ [job.filename]: form }));
  let requests = 0;
  await assert.rejects(
    startFolderDownload(job, root, {
      database,
      fetchImpl: async () => {
        requests++;
        return new Response(body);
      },
    }),
  );
  assert.equal(requests, 0);
  assert.equal((await paths(root)).includes(job.path), false);
});
