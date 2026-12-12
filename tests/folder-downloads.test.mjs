import test from "node:test";
import assert from "node:assert/strict";
import {
  startFolderDownload,
  inspectFolderDownload,
  discardFolderDownload,
} from "../src/folder-downloads.js";
import {
  MemoryDirectoryHandle,
  MemoryFileHandle,
  seed,
  read,
  paths,
} from "./helpers/memory-fs.mjs";

// Model native FileSystemWritableFileStream transactions, including seek and
// keepExistingData. Bytes become visible only on close; abort discards changes.
MemoryFileHandle.prototype.createWritable = async function ({
  keepExistingData = false,
} = {}) {
  const handle = this;
  let bytes = keepExistingData
      ? new Uint8Array(await handle.data.arrayBuffer())
      : new Uint8Array(),
    position = 0,
    aborted = false;
  return {
    async seek(offset) {
      position = offset;
    },
    async write(chunk) {
      if (aborted || handle.failWrite)
        throw new Error("Synthetic write failure");
      const data =
        chunk instanceof Blob
          ? new Uint8Array(await chunk.arrayBuffer())
          : new Uint8Array(chunk);
      if (position + data.length > bytes.length) {
        const expanded = new Uint8Array(position + data.length);
        expanded.set(bytes);
        bytes = expanded;
      }
      bytes.set(data, position);
      position += data.length;
    },
    async close() {
      if (aborted || handle.failClose)
        throw new Error("Synthetic close failure");
      handle.data = new Blob([bytes]);
      handle.modified++;
    },
    async abort() {
      aborted = true;
    },
  };
};
const encoder = new TextEncoder();
const job = (overrides = {}) => ({
  id: "job-1",
  url: "https://www.litres.ru/download_book/123/456/book.txt",
  path: "Author/Book/book.txt",
  size: 10,
  ...overrides,
});
const response = (data = "0123456789", { status = 200, headers = {} } = {}) =>
  new Response(data, {
    status,
    headers: {
      "content-type": "application/octet-stream",
      "content-length": String(encoder.encode(data).length),
      etag: '"version-1"',
      ...headers,
    },
  });
const root = () => new MemoryDirectoryHandle("Download test");
async function interrupted(target, currentJob = job(), bytes = 4) {
  const abort = new AbortController();
  await assert.rejects(
    startFolderDownload(currentJob, target, {
      fetchImpl: async () => response(),
      checkpointBytes: bytes,
      signal: abort.signal,
      onProgress: (p) => {
        if (p.bytesCommitted >= bytes) abort.abort();
      },
    }),
    { name: "AbortError" },
  );
}
function temp(target) {
  return [
    ...target.children
      .get(".dowlit-temp")
      .children.get("downloads")
      .children.values(),
  ][0];
}
async function stored(target) {
  return JSON.parse(
    await (await temp(target).getFileHandle("receipt.json")).data.text(),
  );
}

test("direct download streams, validates size, commits and is idempotent", async () => {
  const target = root(),
    progress = [];
  const result = await startFolderDownload(job(), target, {
    fetchImpl: async (_url, options) => {
      assert.equal(options.credentials, "include");
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      assert.equal(options.headers.get("Session-Id"), "synthetic");
      assert.equal(options.headers.get("Cookie"), null);
      return response();
    },
    headers: { "Session-Id": "synthetic", Cookie: "secret" },
    checkpointBytes: 4,
    onProgress: (p) => progress.push(p),
  });
  assert.equal(result.path, job().path);
  assert.equal(result.size, 10);
  assert.equal(await read(target, result.path), "0123456789");
  assert.ok(progress.some((p) => p.bytesCommitted === 4));
  assert.ok(progress.some((p) => p.bytesCommitted === 8));
  assert.equal(progress.at(-1).state, "complete");
  assert.equal((await inspectFolderDownload(job(), target)).complete, true);
  assert.equal(
    (
      await startFolderDownload(job(), target, {
        fetchImpl: () => {
          throw new Error("Network not expected");
        },
      })
    ).path,
    result.path,
  );
  assert.equal(
    (await paths(target)).some((p) => p.endsWith("part.bin")),
    false,
  );
  assert.equal(
    JSON.stringify(await stored(target)).includes("synthetic"),
    false,
  );
});

test("pause retains only closed checkpoint and resumes with validated Range and If-Range", async () => {
  const target = root();
  await interrupted(target);
  assert.equal((await inspectFolderDownload(job(), target)).bytesCommitted, 4);
  const result = await startFolderDownload(job(), target, {
    checkpointBytes: 4,
    fetchImpl: async (_url, options) => {
      assert.equal(options.headers.get("range"), "bytes=4-");
      assert.equal(options.headers.get("if-range"), '"version-1"');
      return response("456789", {
        status: 206,
        headers: { "content-range": "bytes 4-9/10" },
      });
    },
  });
  assert.equal(result.resumedBytes, 4);
  assert.equal(await read(target, result.path), "0123456789");
});

test("Range ignored with 200 restarts instead of appending old bytes", async () => {
  const target = root();
  await interrupted(target);
  const result = await startFolderDownload(job(), target, {
    fetchImpl: async () =>
      response("abcdefghij", { headers: { etag: '"new"' } }),
  });
  assert.equal(await read(target, result.path), "abcdefghij");
  assert.equal(result.resumedBytes, 0);
});

test("mismatched range, total, and entity cannot corrupt the saved prefix", async () => {
  for (const headers of [
    { "content-range": "bytes 3-8/10" },
    { "content-range": "bytes 4-9/11" },
    { "content-range": "bytes 4-9/10", etag: '"different"' },
  ]) {
    const target = root();
    await interrupted(target);
    await assert.rejects(
      startFolderDownload(job(), target, {
        fetchImpl: async () => response("456789", { status: 206, headers }),
      }),
      { code: "RANGE" },
    );
    assert.equal(
      (await inspectFolderDownload(job(), target)).bytesCommitted,
      4,
    );
    assert.equal(
      await temp(target).children.get("part.bin").data.text(),
      "0123",
    );
  }
});

test("oversized, short, HTML and JSON errors never become finished books", async () => {
  const cases = [
    [response("01234567890"), "SIZE"],
    [response("01234", { headers: { "content-length": "10" } }), "SIZE"],
    [
      response("0123456789", { headers: { "content-type": "text/html" } }),
      "AUTH",
    ],
    [
      response("0123456789", {
        headers: { "content-type": "application/json" },
      }),
      "AUTH",
    ],
    [
      response("<html>bad!", {
        headers: { "content-type": "application/octet-stream" },
      }),
      "AUTH",
    ],
  ];
  for (const [body, code] of cases) {
    const target = root();
    await assert.rejects(
      startFolderDownload(job(), target, { fetchImpl: async () => body }),
      { code },
    );
    assert.equal(target.children.has("Author"), false);
  }
});

test("404, auth and 429 preserve actionable status and never retry automatically", async () => {
  for (const [status, code] of [
    [404, "HTTP"],
    [500, "HTTP"],
    [401, "AUTH"],
    [403, "AUTH"],
    [429, "RATE_LIMIT"],
  ]) {
    let calls = 0;
    await assert.rejects(
      startFolderDownload(job(), root(), {
        fetchImpl: async () => {
          calls++;
          return response("", { status, headers: { "retry-after": "60" } });
        },
      }),
      { code, status },
    );
    assert.equal(calls, 1);
  }
});

test("credentials-bearing redirects are prohibited and public assets receive no secrets", async () => {
  await assert.rejects(
    startFolderDownload(job(), root(), {
      headers: { "Session-Id": "secret" },
      fetchImpl: async (_url, options) => {
        assert.equal(options.redirect, "error");
        return response("", {
          status: 302,
          headers: { location: "https://evil.example/file" },
        });
      },
    }),
    { code: "REDIRECT" },
  );
  for (const url of [
    "http://www.litres.ru/a",
    "https://evil.example/a",
    "https://www.litres.ru.evil.example/a",
  ])
    await assert.rejects(startFolderDownload(job({ url }), root()), {
      code: "URL",
    });
  const target = root();
  const result = await startFolderDownload(
    job({
      id: "cover",
      asset: true,
      url: "https://www.litres.ru/cover.jpg",
      path: "cover.jpg",
      size: 3,
    }),
    target,
    {
      headers: { Authorization: "secret", "Session-Id": "secret" },
      fetchImpl: async (_url, options) => {
        assert.deepEqual([...options.headers], []);
        assert.equal(options.credentials, "omit");
        return response("img", { headers: { "content-type": "image/jpeg" } });
      },
    },
  );
  assert.equal(await read(target, result.path), "img");
});

test("metadata data URL is saved in selected root without using credentials", async () => {
  const content = JSON.stringify({ id: 123, title: "Book" }),
    target = root();
  const result = await startFolderDownload(
    job({
      id: "metadata",
      asset: true,
      url: `data:application/json;charset=utf-8,${encodeURIComponent(content)}`,
      path: "book.json",
      size: 0,
    }),
    target,
  );
  assert.equal(await read(target, result.path), content);
});

test("existing unrelated outputs remain intact and receive a unique numbered copy", async () => {
  const target = root();
  await seed(target, job().path, "older book");
  await seed(target, "Author/Book/book (1).txt", "another");
  const result = await startFolderDownload(job(), target, {
    fetchImpl: async () => response(),
  });
  assert.equal(result.path, "Author/Book/book (2).txt");
  assert.equal(await read(target, job().path), "older book");
  assert.equal((await inspectFolderDownload(job(), target)).path, result.path);
});

test("a modified completed output is preserved and a new copy is downloaded", async () => {
  const target = root();
  await startFolderDownload(job(), target, {
    fetchImpl: async () => response(),
  });
  await seed(target, job().path, "different!");
  const result = await startFolderDownload(job(), target, {
    fetchImpl: async () => response(),
  });
  assert.equal(result.path, "Author/Book/book (1).txt");
  assert.equal(await read(target, job().path), "different!");
});

test("worker death after part close but before receipt update resumes durable bytes", async () => {
  const target = root();
  let injected = false;
  await assert.rejects(
    startFolderDownload(job(), target, {
      checkpointBytes: 4,
      fetchImpl: async () => {
        const dir = temp(target),
          originalGet = dir.getFileHandle.bind(dir);
        dir.getFileHandle = async (name, options) => {
          const handle = await originalGet(name, options);
          if (name === "receipt.json" && !injected) {
            const originalWritable = handle.createWritable.bind(handle);
            handle.createWritable = async (options) => {
              const writer = await originalWritable(options),
                write = writer.write.bind(writer);
              writer.write = async (chunk) => {
                const record = JSON.parse(await chunk.text());
                if (record.bytesCommitted === 4 && !injected) {
                  injected = true;
                  handle.createWritable = originalWritable;
                  throw new Error("Worker killed between transactions");
                }
                await write(chunk);
              };
              return writer;
            };
          }
          return handle;
        };
        return response();
      },
    }),
    /Worker killed/,
  );
  assert.equal((await stored(target)).bytesCommitted, 0);
  assert.equal((await inspectFolderDownload(job(), target)).bytesCommitted, 4);
  const result = await startFolderDownload(job(), target, {
    fetchImpl: async (_url, options) => {
      assert.equal(options.headers.get("range"), "bytes=4-");
      return response("456789", {
        status: 206,
        headers: { "content-range": "bytes 4-9/10" },
      });
    },
  });
  assert.equal(await read(target, result.path), "0123456789");
});

test("completed final copy is recovered after receipt update fails, with CRC verification", async () => {
  const target = root();
  let injected = false;
  await assert.rejects(
    startFolderDownload(job(), target, {
      fetchImpl: async () => {
        const handle = await temp(target).getFileHandle("receipt.json"),
          original = handle.createWritable.bind(handle);
        handle.createWritable = async (options) => {
          const writer = await original(options),
            write = writer.write.bind(writer);
          writer.write = async (chunk) => {
            if (
              JSON.parse(await chunk.text()).state === "complete" &&
              !injected
            ) {
              injected = true;
              throw new Error("Worker killed after final copy");
            }
            await write(chunk);
          };
          return writer;
        };
        return response();
      },
    }),
    /Worker killed/,
  );
  assert.equal((await stored(target)).state, "committing");
  assert.equal(await read(target, job().path), "0123456789");
  const result = await startFolderDownload(job(), target, {
    fetchImpl: () => {
      throw new Error("Network forbidden");
    },
  });
  assert.equal(result.path, job().path);
  assert.equal((await stored(target)).state, "complete");
  assert.equal(
    (await paths(target)).filter((p) => p.endsWith(".txt")).length,
    1,
  );
});

test("416 only finishes a fully durable prefix with matching entity and total", async () => {
  const target = root();
  await interrupted(target, job(), 10);
  const result = await startFolderDownload(job(), target, {
    fetchImpl: async () =>
      response("", {
        status: 416,
        headers: { "content-range": "bytes */10", etag: '"version-1"' },
      }),
  });
  assert.equal(await read(target, result.path), "0123456789");
  const wrong = root();
  await interrupted(wrong);
  await assert.rejects(
    startFolderDownload(job(), wrong, {
      fetchImpl: async () =>
        response("", {
          status: 416,
          headers: { "content-range": "bytes */10", etag: '"version-1"' },
        }),
    }),
    { code: "RANGE" },
  );
});

test("without an entity validator an interrupted file is safely restarted", async () => {
  const target = root(),
    abort = new AbortController();
  await assert.rejects(
    startFolderDownload(job(), target, {
      checkpointBytes: 4,
      signal: abort.signal,
      fetchImpl: async () => response("0123456789", { headers: { etag: "" } }),
      onProgress: (p) => {
        if (p.bytesCommitted === 4) abort.abort();
      },
    }),
    { name: "AbortError" },
  );
  const result = await startFolderDownload(job(), target, {
    fetchImpl: async (_url, options) => {
      assert.equal(options.headers.has("range"), false);
      return response("abcdefghij");
    },
  });
  assert.equal(await read(target, result.path), "abcdefghij");
});

test("416 safely finishes an unknown-length response committed just before worker death", async () => {
  const target = root(),
    currentJob = job({ size: 0 }),
    abort = new AbortController();
  await assert.rejects(
    startFolderDownload(currentJob, target, {
      checkpointBytes: 10,
      signal: abort.signal,
      fetchImpl: async () =>
        new Response("0123456789", {
          headers: { etag: '"v1"', "content-type": "application/octet-stream" },
        }),
      onProgress: (p) => {
        if (p.bytesCommitted === 10) abort.abort();
      },
    }),
    { name: "AbortError" },
  );
  assert.equal((await stored(target)).totalBytes, 0);
  const result = await startFolderDownload(currentJob, target, {
    fetchImpl: async () =>
      response("", {
        status: 416,
        headers: { "content-range": "bytes */10", etag: '"v1"' },
      }),
  });
  assert.equal(result.size, 10);
  assert.equal(await read(target, result.path), "0123456789");
});

test("stall timeout rejects without committing an incomplete file", async () => {
  const target = root();
  await assert.rejects(
    startFolderDownload(job(), target, {
      stallTimeoutMs: 15,
      fetchImpl: async () =>
        new Response(new ReadableStream({}), {
          headers: { "content-length": "10", etag: '"v1"' },
        }),
    }),
    { code: "TIMEOUT" },
  );
  assert.equal((await inspectFolderDownload(job(), target)).complete, false);
});

test("discard removes only job temporary data, never completed or unrelated files", async () => {
  const target = root();
  await startFolderDownload(job(), target, {
    fetchImpl: async () => response(),
  });
  await seed(target, "keep.txt", "keep");
  await discardFolderDownload(job(), target);
  assert.equal(await read(target, job().path), "0123456789");
  assert.equal(await read(target, "keep.txt"), "keep");
  assert.equal((await inspectFolderDownload(job(), target)).state, "pending");
});

test("parallel jobs transfer simultaneously but commit conflict names safely", async () => {
  const target = root();
  let pending = 0,
    peak = 0;
  const fetchImpl = async () => {
    peak = Math.max(peak, ++pending);
    await new Promise((r) => setTimeout(r, 10));
    pending--;
    return response();
  };
  const results = await Promise.all([
    startFolderDownload(job({ id: "a" }), target, { fetchImpl }),
    startFolderDownload(job({ id: "b" }), target, { fetchImpl }),
  ]);
  assert.equal(peak, 2);
  assert.equal(new Set(results.map((r) => r.path)).size, 2);
});

test("permissions and path traversal fail before network or disk changes", async () => {
  const target = root();
  target.permission = "prompt";
  await assert.rejects(startFolderDownload(job(), target), {
    code: "PERMISSION",
  });
  await assert.rejects(
    startFolderDownload(job({ path: "../outside.txt" }), root()),
    /Недопустимое/,
  );
  await assert.rejects(
    startFolderDownload(job(), root(), { checkpointBytes: 9 * 1024 * 1024 }),
    { code: "CONFIG" },
  );
});

test("folder cover keeps the original JPEG, omits account headers and does not fetch again after commit", async (t) => {
  const previous = Object.getOwnPropertyDescriptor(
    globalThis,
    "createImageBitmap",
  );
  globalThis.createImageBitmap = async () => ({
    width: 1500,
    height: 1940,
    close() {},
  });
  t.after(() => {
    if (previous)
      Object.defineProperty(globalThis, "createImageBitmap", previous);
    else delete globalThis.createImageBitmap;
  });
  const bytes = Uint8Array.of(255, 216, 255, 224, 1, 2, 3, 255, 217);
  const target = root(),
    requests = [];
  const entry = job({
    id: "cover",
    bookId: "123",
    asset: true,
    fileKey: "cover",
    format: "cover",
    url: "https://cdn.litres.ru/pub/c/cover_415/123",
    path: "Author/Book/cover.jpg",
    size: 0,
  });
  const options = {
    headers: { "Session-Id": "secret" },
    fetchImpl: async (url, opts) => {
      requests.push({
        url,
        headers: opts.headers,
        credentials: opts.credentials,
      });
      return new Response(bytes, { headers: { "Content-Type": "image/jpeg" } });
    },
  };
  for (let i = 0; i < 2; i++) {
    const saved = await startFolderDownload(entry, target, options);
    assert.equal(saved.path, entry.path);
    assert.equal(saved.size, bytes.length);
  }
  const dir = await (
    await target.getDirectoryHandle("Author")
  ).getDirectoryHandle("Book");
  const file = await (await dir.getFileHandle("cover.jpg")).getFile();
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
  assert.deepEqual(requests, [
    {
      url: "https://cdn.litres.ru/pub/c/cover/123.jpg",
      headers: undefined,
      credentials: "omit",
    },
  ]);
});
