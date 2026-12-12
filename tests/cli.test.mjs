import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  statSync,
  mkdirSync,
  rmSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  downloadFile,
  downloadWithRetry,
  parallelPool,
  isFileComplete,
  buildBookPath,
  buildDownloadFilename,
  buildLocalFilename,
  downloadBook,
  safeName,
  saveConfig,
  loadConfig,
  retryAfterMs,
} from "../cli.mjs";

const cliPath = fileURLToPath(new URL("../cli.mjs", import.meta.url));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "dowlit-cli-test-"));
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
const response = (body = "abcdefghij", status = 200, headers = {}) =>
  new Response(body, {
    status,
    headers: { "content-length": String(Buffer.byteLength(body)), ...headers },
  });

test("complete downloads are atomic and unknown sizes require a completion receipt", async (t) => {
  const dir = fixture(t),
    dest = join(dir, "file.bin");
  globalThis.fetch = async () => response();
  assert.equal(
    await downloadFile("https://test.invalid/file", dest, "test", {}, 10),
    10,
  );
  assert.equal(readFileSync(dest, "utf8"), "abcdefghij");
  assert.equal(existsSync(dest + ".part"), false);
  assert.equal(isFileComplete(dest, 10), true);
  assert.equal(isFileComplete(dest, 9), false);
  assert.equal(isFileComplete(dest, 0), true);
  const legacy = join(dir, "legacy.bin");
  writeFileSync(legacy, "incomplete");
  assert.equal(isFileComplete(legacy, 0), false);
});

test("206 resume verifies Range and appends exactly the missing bytes", async (t) => {
  const dest = join(fixture(t), "file.bin");
  writeFileSync(dest + ".part", "abcd");
  globalThis.fetch = async (_url, options) => {
    assert.equal(options.headers.Range, "bytes=4-");
    return response("efghij", 206, { "content-range": "bytes 4-9/10" });
  };
  assert.equal(
    await downloadFile("https://test.invalid/file", dest, "test", {}, 10),
    10,
  );
  assert.equal(readFileSync(dest, "utf8"), "abcdefghij");
});

test("200 response to Range starts again without appending", async (t) => {
  const dest = join(fixture(t), "file.bin");
  writeFileSync(dest + ".part", "abcd");
  globalThis.fetch = async () => response();
  await downloadFile("https://test.invalid/file", dest, "test", {}, 10);
  assert.equal(readFileSync(dest, "utf8"), "abcdefghij");
});

test("invalid Content-Range cannot corrupt existing partial bytes", async (t) => {
  const dest = join(fixture(t), "file.bin");
  writeFileSync(dest + ".part", "abcd");
  globalThis.fetch = async () =>
    response("efghij", 206, { "content-range": "bytes 2-7/10" });
  await assert.rejects(
    downloadFile("https://test.invalid/file", dest, "test", {}, 10),
    /Content-Range/,
  );
  assert.equal(readFileSync(dest + ".part", "utf8"), "abcd");
  assert.equal(existsSync(dest), false);
});

test("416 with an incomplete local file is not success", async (t) => {
  const dest = join(fixture(t), "file.bin");
  writeFileSync(dest + ".part", "abcd");
  globalThis.fetch = async () =>
    response("", 416, { "content-range": "bytes */10" });
  await assert.rejects(
    downloadFile("https://test.invalid/file", dest, "test", {}, 10),
    /диапазон/,
  );
  assert.equal(existsSync(dest), false);
});

test("short, oversized, empty, and HTML responses are not published as completed files", async (t) => {
  const dir = fixture(t);
  for (const [name, reply, expected] of [
    ["short", () => new Response("abc"), 10],
    ["oversized", () => response("abcdefghijk"), 10],
    ["empty", () => response(""), 0],
    [
      "html",
      () =>
        response("<html>login</html>", 200, { "content-type": "text/html" }),
      0,
    ],
  ]) {
    const dest = join(dir, name);
    globalThis.fetch = async () => reply();
    await assert.rejects(
      downloadFile("https://test.invalid/file", dest, name, {}, expected),
    );
    assert.equal(existsSync(dest), false, name);
  }
});

test("stream errors keep partial bytes and never publish a final file", async (t) => {
  const dest = join(fixture(t), "file.bin");
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("abc"));
          setTimeout(() => controller.error(new Error("connection lost")), 20);
        },
      }),
    );
  await assert.rejects(
    downloadFile("https://test.invalid/file", dest, "test", {}, 10),
    /connection lost/,
  );
  assert.equal(existsSync(dest), false);
  assert.equal(readFileSync(dest + ".part", "utf8"), "abc");
});

test("file stream errors are caught rather than emitted as uncaught errors", async (t) => {
  const dest = join(fixture(t), "file.bin");
  mkdirSync(dest + ".part");
  globalThis.fetch = async () => response();
  await assert.rejects(
    downloadFile("https://test.invalid/file", dest, "test", {}, 10),
    /EISDIR/,
  );
});

test("connection timeout rejects and does not leave long timers alive", async (t) => {
  const dest = join(fixture(t), "file.bin");
  globalThis.fetch = async (_url, { signal }) =>
    new Promise((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(new Error("aborted")), {
        once: true,
      }),
    );
  await assert.rejects(
    downloadFile("https://test.invalid/file", dest, "test", {}, 10, {
      connectTimeout: 15,
    }),
    /aborted/,
  );
});

test(
  "stalled streams are aborted within the configured timeout",
  { timeout: 1000 },
  async (t) => {
    const dest = join(fixture(t), "file.bin");
    globalThis.fetch = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("abc"));
          },
        }),
      );
    await assert.rejects(
      downloadFile("https://test.invalid/file", dest, "test", {}, 10, {
        stallTimeout: 20,
      }),
      /abort/i,
    );
    assert.equal(existsSync(dest), false);
  },
);

test("404 is final; 500 and 429 retry with bounded Retry-After", async (t) => {
  const dir = fixture(t);
  for (const status of [404, 500, 429]) {
    let requests = 0;
    const delays = [];
    globalThis.fetch = async () =>
      ++requests === 1
        ? response("error", status, { "retry-after": "4" })
        : response();
    const ok = await downloadWithRetry(
      "https://test.invalid/file",
      join(dir, String(status)),
      "test",
      {},
      10,
      { sleep: async (delay) => delays.push(delay) },
    );
    assert.equal(ok, status !== 404);
    assert.equal(requests, status === 404 ? 1 : 2);
    if (status === 429) assert.equal(delays[0], 4000);
  }
  assert.equal(retryAfterMs("999999"), 60000);
});

test("worker pool respects its limit and counts rejected tasks", async () => {
  let active = 0,
    peak = 0;
  const tasks = Array.from({ length: 40 }, (_, i) => async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((resolve) => setTimeout(resolve, 2 + (i % 3)));
    active--;
    if (i === 7) throw new Error("synthetic failure");
    return i !== 13;
  });
  const result = await parallelPool(tasks, 4);
  assert.ok(peak <= 4);
  assert.deepEqual(result, { ok: 38, fail: 2 });
});

test("paths distinguish book IDs and formats and reject traversal segments", async (t) => {
  const dir = fixture(t);
  const a = { id: "1", title: "Same title", authors: ["A"], series: [] };
  assert.notEqual(buildBookPath(a), buildBookPath({ ...a, id: "2" }));
  assert.ok(
    !buildBookPath({ ...a, title: "..", authors: [".."] })
      .split("/")
      .includes(".."),
  );
  assert.ok(Buffer.byteLength(safeName("😀".repeat(100), 100)) <= 100);
  assert.equal(safeName("CON"), "_CON");
  assert.equal(
    buildDownloadFilename({ filename: "zipper.zip", extension: "epub" }),
    "zipper.epub",
  );
  assert.equal(
    buildDownloadFilename({ filename: "book.epub", extension: "epub" }),
    "book.epub",
  );
  globalThis.fetch = async (url) =>
    response(url.includes("/12/") ? "1234567890" : "abcdefghij");
  const files = {
    standard_quality_mp3: [{ id: "11", filename: "001.mp3", size: 10 }],
    standard_quality_mp3_64kbps: [{ id: "12", filename: "001.mp3", size: 10 }],
  };
  assert.deepEqual(await downloadBook(a, files, dir), {
    ok: 2,
    fail: 0,
    skipped: 0,
  });
  assert.equal(
    readFileSync(
      join(
        dir,
        buildBookPath(a),
        "standard_quality_mp3",
        buildLocalFilename(files.standard_quality_mp3[0]),
      ),
      "utf8",
    ),
    "abcdefghij",
  );
  assert.equal(
    readFileSync(
      join(
        dir,
        buildBookPath(a),
        "standard_quality_mp3_64kbps",
        buildLocalFilename(files.standard_quality_mp3_64kbps[0]),
      ),
      "utf8",
    ),
    "1234567890",
  );
});

test("missing requested formats count as a failure", async (t) => {
  const dir = fixture(t);
  const result = await downloadBook(
    { id: "1", title: "Test", authors: [], series: [] },
    {},
    dir,
  );
  assert.equal(result.fail, 1);
});

test("configuration saves outside source with owner-only mode and detects malformed JSON", (t) => {
  const dir = fixture(t),
    path = join(dir, "settings", "config.json");
  saveConfig({ sid: "synthetic", downloadDir: dir }, path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(loadConfig(path).sid, "synthetic");
  writeFileSync(path, "{bad");
  assert.throws(() => loadConfig(path), /прочитать/);
});

test("an explicitly selected empty CLI profile never inherits the legacy session", (t) => {
  const dir = fixture(t);
  const legacy = join(dir, "legacy.json");
  const custom = join(dir, "separate.json");
  saveConfig({ sid: "synthetic" }, legacy);
  const child = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `import { loadConfig } from "./cli.mjs";
       if (Object.keys(loadConfig(undefined, process.argv[1])).length) process.exitCode = 1;`,
      legacy,
    ],
    {
      cwd: dirname(cliPath),
      env: { ...process.env, DOWLIT_CONFIG: custom },
      encoding: "utf8",
    },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(existsSync(custom), false);
  assert.equal(loadConfig(legacy).sid, "synthetic");
});

test("CLI returns nonzero on API authorization and file download failure", (t) => {
  const dir = fixture(t),
    configPath = join(dir, "config.json");
  saveConfig(
    { sid: "synthetic", downloadDir: join(dir, "downloads") },
    configPath,
  );
  const mockPath = join(dir, "mock.mjs");
  writeFileSync(
    mockPath,
    `globalThis.fetch = async url => {
    if (process.env.DOWLIT_TEST_SCENARIO === 'auth') return new Response('{}', {status: 401});
    if (String(url).includes('/files/grouped')) return Response.json({payload:{data:[{file_type:'text',files:[{id:2,filename:'test.zip',extension:'epub',size:10}]}]}});
    if (String(url).includes('/arts/')) return Response.json({payload:{data:{title:'Test',persons:[],series:[]}}});
    return new Response('missing', {status:404});
  };`,
  );
  for (const scenario of ["auth", "download"]) {
    const child = spawnSync(
      process.execPath,
      ["--import", mockPath, cliPath, "dl", "123"],
      {
        env: {
          ...process.env,
          DOWLIT_CONFIG: configPath,
          DOWLIT_TEST_SCENARIO: scenario,
        },
        encoding: "utf8",
        timeout: 5000,
      },
    );
    assert.equal(child.status, 1, child.stdout + child.stderr);
    assert.ok(!child.stdout.includes("synthetic"));
  }
  const missing = spawnSync(process.execPath, [cliPath, "dl"], {
    env: { ...process.env, DOWLIT_CONFIG: configPath },
    encoding: "utf8",
  });
  assert.equal(missing.status, 2);
});

test("download redirects never forward session credentials to another origin", async (t) => {
  const dest = join(fixture(t), "file.bin");
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    calls++;
    assert.equal(options.redirect, "manual");
    if (calls === 1) {
      assert.equal(options.headers["Session-Id"], "synthetic");
      return new Response("", {
        status: 302,
        headers: { location: "https://cdn.example.test/file" },
      });
    }
    assert.equal(options.headers["Session-Id"], undefined);
    assert.equal(options.headers.Cookie, undefined);
    return response();
  };
  await downloadFile(
    "https://test.invalid/file",
    dest,
    "test",
    { "Session-Id": "synthetic", Cookie: "SID=synthetic" },
    10,
  );
  assert.equal(calls, 2);
});

test("API JSON body timeout is bounded even after response headers arrived", async () => {
  const { readResponseJson } = await import("../cli.mjs");
  await assert.rejects(
    readResponseJson({ json: () => new Promise(() => {}) }, 15),
    /Таймаут/,
  );
});

test("duplicate API entries never create simultaneous writes to the same path", async (t) => {
  const dir = fixture(t);
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return response();
  };
  const file = { id: "11", filename: "001.mp3", size: 10 };
  const result = await downloadBook(
    { id: "1", title: "Test", authors: [], series: [] },
    { standard_quality_mp3: [file, { ...file }] },
    dir,
  );
  assert.equal(requests, 1);
  assert.deepEqual(result, { ok: 1, fail: 0, skipped: 0 });
});

test("long shared filenames preserve extensions and cannot collide across text formats", async (t) => {
  const dir = fixture(t),
    filename = "книга".repeat(100) + ".zip";
  const files = [
    { id: "12", filename, extension: "epub", size: 10 },
    { id: "12", filename, extension: "fb2.zip", size: 10 },
  ];
  const names = files.map(buildLocalFilename);
  assert.notEqual(names[0], names[1]);
  assert.ok(names[0].endsWith(".epub"));
  assert.ok(names[1].endsWith(".fb2.zip"));
  assert.ok(names.every((name) => Buffer.byteLength(name) <= 255));
  globalThis.fetch = async (url) =>
    response(url.endsWith(".epub") ? "abcdefghij" : "1234567890");
  const book = { id: "1", title: "Long names", authors: [], series: [] };
  const result = await downloadBook(book, { text: files }, dir);
  assert.equal(result.ok, 2);
  assert.equal(
    readFileSync(join(dir, buildBookPath(book), "text", names[0]), "utf8"),
    "abcdefghij",
  );
  assert.equal(
    readFileSync(join(dir, buildBookPath(book), "text", names[1]), "utf8"),
    "1234567890",
  );
});
