import test from "node:test";
import assert from "node:assert/strict";
import { coverSources, bestCover } from "../src/cover-source.js";

const high = "https://cdn.litres.ru/pub/c/cover/42.jpg";
const card = "https://cdn.litres.ru/pub/c/cover_415/42";
const api = "https://www.litres.ru/cover.jpg";
const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9);
const webp = new TextEncoder().encode("RIFFxxxxWEBP");
const image = (bytes = jpeg, type = "image/jpeg") =>
  new Response(bytes, {
    headers: { "content-type": type },
  });

function replace(t, key, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  globalThis[key] = value;
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original);
    else delete globalThis[key];
  });
}

function browser(t, dimensions, replies = []) {
  const requests = [],
    decoded = [],
    closed = [];
  replace(t, "createImageBitmap", async (blob) => {
    decoded.push(blob.type);
    const dims = dimensions.shift();
    if (!dims) throw new Error("Decoder rejected input");
    const [width, height] = dims;
    return {
      width,
      height,
      close() {
        closed.push(dims);
      },
    };
  });
  return {
    requests,
    decoded,
    closed,
    fetchImpl: async (url, options) => {
      requests.push([url, options]);
      const entry = replies.shift() ?? image();
      if (entry instanceof Error) throw entry;
      return entry;
    },
  };
}

test("canonical image, public catalogue URL, then listing, with deduplication", () => {
  assert.deepEqual(coverSources(42), [high, card]);
  assert.deepEqual(coverSources("42", card + "?sid=discard#private"), [
    high,
    card,
  ]);
  assert.deepEqual(coverSources(42, high), [high, card]);
  assert.deepEqual(coverSources("42", "/cover.jpg?token=omit&x=2#frag"), [
    high,
    api,
    card,
  ]);
  const larger = "https://cdn.litres.ru/pub/c/cover_600/42.webp";
  assert.deepEqual(coverSources(42, larger), [high, larger, card]);
  for (const id of [
    "",
    0,
    -1,
    "../42",
    null,
    NaN,
    {},
    ["42"],
    1.2,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    assert.deepEqual(coverSources(id, api), []);
});

test("foreign authorities, protected paths and another edition never enter candidates", () => {
  for (const u of [
    "https://other.invalid/cover.jpg",
    "https://litres.ru.example/cover.jpg",
    "https://www.litres.ru:8443/cover.jpg",
    "https://www.litres.ru/download_book/1/2/cover.jpg",
    "https://www.litres.ru/download_book/1/2/a.m4b",
    "https://cdn.litres.ru/pub/c/cover/43.jpg",
    "https://www.litres.ru/foundation/api/cover.jpg",
    "//user:pw@cdn.litres.ru/cover.jpg",
    "http://www.litres.ru/cover.jpg",
    "data:text/plain,cover.jpg",
    "//other.invalid/cover.jpg",
  ])
    assert.deepEqual(coverSources("42", u), [high, card]);
});

test("original JPEG survives byte-for-byte, preview is skipped, request is anonymous", async (t) => {
  const b = browser(
    t,
    [[1500, 1900]],
    [image(jpeg, "application/octet-stream")],
  );
  const value = await bestCover(42, card, b);
  assert.equal(value.url, high);
  assert.equal(value.width, 1500);
  assert.equal(value.height, 1900);
  assert.deepEqual(new Uint8Array(await value.blob.arrayBuffer()), jpeg);
  assert.equal(value.blob.type, "image/jpeg");
  assert.deepEqual(b.closed, [[1500, 1900]]);
  assert.equal(b.requests.length, 1);
  const [url, options] = b.requests[0];
  assert.equal(url, high);
  assert.equal(options.credentials, "omit");
  assert.equal(options.referrerPolicy, "no-referrer");
  assert.equal(options.redirect, "error");
  assert.deepEqual([...new Headers(options.headers)], []);
});

test("compare decoded area even for a nominally larger API variant", async (t) => {
  const bigger = "https://cdn.litres.ru/pub/c/cover_900/42";
  const b = browser(t, [
    [550, 860],
    [650, 630],
  ]);
  assert.equal((await bestCover(42, bigger, b)).url, high);
  assert.deepEqual(
    b.requests.map(([url]) => url),
    [high, bigger],
  );
  assert.equal(b.closed.length, 2);
});

test("a 200px original does not outrank a 415px preview", async (t) => {
  const b = browser(t, [
    [200, 178],
    [415, 369],
  ]);
  const value = await bestCover("42", null, b);
  assert.equal(value.url, card);
  assert.equal(value.width, 415);
  assert.equal(b.closed.length, 2);
});

test("404 and corrupt fallback are recoverable, WebP becomes opaque high-quality JPEG", async (t) => {
  const b = browser(
    t,
    [null, [415, 415]],
    [new Response(null, { status: 404 }), image(), image(webp, "image/webp")],
  );
  const calls = [];
  replace(
    t,
    "OffscreenCanvas",
    class {
      constructor(w, h) {
        calls.push([w, h]);
      }
      getContext(type, options) {
        calls.push([type, options.alpha]);
        return {
          fillRect(...args) {
            calls.push([this.fillStyle, ...args]);
          },
          drawImage(_bitmap, x, y) {
            calls.push([x, y]);
          },
        };
      }
      async convertToBlob(options) {
        calls.push(options);
        return new Blob([jpeg], { type: "image/jpeg" });
      }
    },
  );
  const output = await bestCover(42, api, b);
  assert.equal(output.url, card);
  assert.equal(output.blob.type, "image/jpeg");
  assert.deepEqual(b.decoded, ["image/jpeg", "image/webp"]);
  assert.deepEqual(calls, [
    [415, 415],
    ["2d", false],
    ["#fff", 0, 0, 415, 415],
    [0, 0],
    { type: "image/jpeg", quality: 0.98 },
  ]);
  assert.deepEqual(b.closed, [[415, 415]]);
});

test("malformed, redirected, oversized and non-raster responses cannot become cover.jpg", async (t) => {
  const redirected = image();
  Object.defineProperty(redirected, "redirected", { value: true });
  const huge = image();
  huge.headers.set("content-length", "20000000");
  const b = browser(
    t,
    [],
    [
      image("not an image"),
      image(jpeg, "text/html"),
      image(jpeg, "image/svg+xml"),
      huge,
      redirected,
      image(new Uint8Array(12 * 1024 * 1024 + 1)),
    ],
  );
  for (let n = 0; n < 3; n++)
    await assert.rejects(bestCover(42, null, b), /обложку/);
  assert.equal(b.requests.length, 6);
  assert.deepEqual(b.decoded, []);
});

test("oversized decoded dimensions are rejected, all bitmaps closed", async (t) => {
  const b = browser(t, [
    [9096, 200],
    [5600, 5600],
  ]);
  await assert.rejects(bestCover(42, null, b), /обложку/);
  assert.equal(b.closed.length, 2);
});

test("do not retry on rate limit or lose an already verified candidate", async (t) => {
  const b = browser(
    t,
    [[200, 200]],
    [
      new Response(null, { status: 429 }),
      image(),
      new Response(null, { status: 429 }),
    ],
  );
  await assert.rejects(bestCover(42, api, b), {
    code: "RATE_LIMIT",
    status: 429,
  });
  assert.equal(b.requests.length, 1);
  assert.equal((await bestCover(42, api, b)).url, high);
  assert.equal(b.requests.length, 3);
});

test("external abort stops a stalled read without trying other candidates", async (t) => {
  const pending = new Response(new ReadableStream({ start() {} }));
  const b = browser(t, [], [pending]);
  const controller = new AbortController();
  b.signal = controller.signal;
  const result = bestCover(42, api, b);
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
  await assert.rejects(bestCover(42, api, b), { name: "AbortError" });
  assert.equal(b.requests.length, 1);
  assert.equal(b.requests[0][1].signal.aborted, true);
});

test("timeout moves on even if the transport never settles", async (t) => {
  t.mock.method(AbortSignal, "timeout", () => {
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), 10);
    t.after(() => clearTimeout(id));
    return controller.signal;
  });
  const b = browser(t, [[415, 321]], [new Promise(() => {}), image()]);
  assert.equal((await bestCover(42, null, b)).url, card);
  assert.equal(b.requests.length, 2);
});

test("a taller catalogue image wins over a small original", async (t) => {
  const tall = "https://cdn.litres.ru/pub/c/cover_h1500/42.jpg";
  const b = browser(t, [
    [600, 900],
    [960, 1500],
  ]);
  const result = await bestCover(42, tall + "?sid=hidden", b);
  assert.equal(result.url, tall);
  assert.deepEqual(
    b.requests.map(([url]) => url),
    [high, tall],
  );
});
