import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { createApiClient } from "../src/api.js";

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers });
const client = (options) =>
  createApiClient({
    getSession: async () => "fixture-session",
    fallback: null,
    delay: async () => {},
    ...options,
  });

test("account identity uses immutable API id and does not return email, login or session", async () => {
  const api = client({
    fetchImpl: async () =>
      json({
        payload: {
          data: {
            id: 12345,
            login: "private@example.test",
            profile: { email: "private@example.test" },
          },
        },
      }),
  });
  assert.deepEqual(await api.getAccount(), {
    id: "12345",
    label: "Аккаунт ЛитРес · 2345",
  });
});

test("pagination follows real next_page path, deduplicates overlap and reports progress", async () => {
  const urls = [],
    progress = [];
  const api = client({
    fetchImpl: async (url, options) => {
      urls.push(url);
      assert.equal(options.headers["Session-Id"], "fixture-session");
      return json(
        urls.length === 1
          ? {
              payload: {
                data: [{ id: 1 }, { id: 2 }],
                pagination: {
                  next_page: "/api/users/me/arts?limit=50&after=cursor",
                },
              },
            }
          : {
              payload: {
                data: [{ id: 2 }, { id: 3 }],
                pagination: { next_page: null },
              },
            },
      );
    },
  });
  assert.deepEqual(
    (
      await api.fetchLibrary({ onProgress: (value) => progress.push(value) })
    ).map((book) => book.id),
    [1, 2, 3],
  );
  assert.equal(
    urls[1],
    "https://api.litres.ru/foundation/api/users/me/arts?limit=50&after=cursor",
  );
  assert.deepEqual(progress, [
    { count: 2, page: 1 },
    { count: 3, page: 2 },
  ]);
});

test("pagination refuses credential exfiltration to foreign origins", async () => {
  let calls = 0;
  const api = client({
    fetchImpl: async () => {
      calls++;
      return json({
        payload: {
          data: [{ id: 1 }],
          pagination: { next_page: "https://evil.test/api/users/me/arts" },
        },
      });
    },
  });
  await assert.rejects(api.fetchLibrary(), (error) => error.code === "API");
  assert.equal(calls, 1);
  await assert.rejects(
    api.apiRequest("https://api.litres.ru@evil.test/users/me"),
    (error) => error.code === "API",
  );
  assert.equal(calls, 1);
});

test("pagination fails closed on repeat, malformed or empty intermediate pages", async () => {
  for (const payload of [
    {
      data: [{ id: 1 }],
      pagination: { next_page: "/api/users/me/arts?limit=50" },
    },
    { data: {}, pagination: {} },
    { data: [], pagination: { next_page: "/api/users/me/arts?after=a" } },
  ]) {
    const api = client({ fetchImpl: async () => json({ payload }) });
    await assert.rejects(api.fetchLibrary(), (error) => error.code === "API");
  }
});

test("auth errors are actionable, do not repeat or expose raw server bodies", async () => {
  let calls = 0;
  const api = client({
    fetchImpl: async () => {
      calls++;
      return json(
        { error: { message: "fixture-session private@example.test" } },
        403,
      );
    },
  });
  await assert.rejects(
    api.getAccount(),
    (error) =>
      error.code === "AUTH" &&
      !/fixture-session|private@example/.test(error.message),
  );
  assert.equal(calls, 1);
});

test("429 honors a bounded Retry-After; 503 retries; long Retry-After returns a limit error", async () => {
  const delays = [];
  let calls = 0;
  const api = client({
    delay: async (ms) => delays.push(ms),
    fetchImpl: async () => {
      calls++;
      return calls === 1
        ? json({}, 429, { "Retry-After": "2" })
        : calls === 2
          ? json({}, 503)
          : json({ payload: { data: { id: 1 } } });
    },
  });
  await api.getAccount();
  assert.equal(calls, 3);
  assert.deepEqual(delays, [2000, 1000]);
  const limited = client({
    fetchImpl: async () => json({}, 429, { "Retry-After": "120" }),
  });
  await assert.rejects(
    limited.getAccount(),
    (error) => error.code === "RATE_LIMIT" && error.retryAfter === 120000,
  );
});

test("tab fallback rejects navigation away from LitRes and never follows redirects", async (t) => {
  const original = globalThis.chrome;
  t.after(() => {
    if (original === undefined) delete globalThis.chrome;
    else globalThis.chrome = original;
  });
  const location = { origin: "https://www.litres.ru" };
  let requests = 0,
    cookieReads = 0;
  const context = {
    location,
    document: {
      get cookie() {
        cookieReads++;
        return "SID=fixture-session";
      },
    },
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async (url, options) => {
      requests++;
      assert.equal(new URL(url).origin, "https://api.litres.ru");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers["Session-Id"], "fixture-session");
      return json({ payload: { data: { id: 1 } } });
    },
  };
  globalThis.chrome = {
    tabs: { query: async () => [{ id: 10 }] },
    scripting: {
      executeScript: async ({ func, args }) => [
        { result: await runInNewContext(`(${func})`, context)(...args) },
      ],
    },
  };
  const api = client({
    retries: 0,
    fallback: undefined,
    fetchImpl: async () => {
      throw new Error("synthetic network failure");
    },
  });
  assert.equal((await api.getAccount()).id, "1");
  location.origin = "https://example.test";
  await assert.rejects(api.getAccount(), { code: "NETWORK" });
  assert.equal(cookieReads, 1);
  assert.equal(requests, 1);
});

test("network fallback is attempted at most once and only after direct network failure", async () => {
  let fallbackCalls = 0;
  const api = client({
    fetchImpl: async () => {
      throw new TypeError("network");
    },
    fallback: async () => {
      fallbackCalls++;
      return { status: 200, data: { payload: { data: { id: 8 } } } };
    },
  });
  assert.equal((await api.getAccount()).id, "8");
  assert.equal(fallbackCalls, 1);
  const denied = client({
    fetchImpl: async () => json({}, 403),
    fallback: async () => {
      fallbackCalls++;
    },
  });
  await assert.rejects(denied.getAccount(), (error) => error.code === "AUTH");
  await assert.rejects(denied.fetchBook(12), {
    code: "FORBIDDEN",
    status: 403,
  });
  await assert.rejects(denied.fetchFiles(12), {
    code: "FORBIDDEN",
    status: 403,
  });
  assert.equal(fallbackCalls, 1);
});

test("timeouts abort requests; caller cancellation is not retried", async () => {
  let calls = 0;
  const fetchImpl = (_url, { signal }) =>
    new Promise((_resolve, reject) => {
      calls++;
      signal.addEventListener(
        "abort",
        () => reject(new DOMException("aborted", "AbortError")),
        { once: true },
      );
    });
  const api = client({ timeoutMs: 5, retries: 1, fetchImpl });
  await assert.rejects(api.getAccount(), (error) => error.code === "NETWORK");
  assert.equal(calls, 2);
  const controller = new AbortController();
  const pending = client({ timeoutMs: 100, fetchImpl }).getAccount({
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 1);
  await assert.rejects(pending, (error) => error.name === "AbortError");
  assert.equal(calls, 3);
});

test("book and file endpoints validate IDs and expected response shapes", async () => {
  let calls = 0;
  const api = client({
    fetchImpl: async (url, options) => {
      assert.equal(options.cache, "no-store");
      calls++;
      return json({
        payload: {
          data: url.endsWith("/grouped") ? [] : { id: 17, title: "Book" },
        },
      });
    },
  });
  assert.equal((await api.fetchBook(17)).id, 17);
  assert.deepEqual((await api.fetchFiles(17)).payload.data, []);
  await assert.rejects(
    api.fetchBook("../users/me"),
    (error) => error.code === "API",
  );
  assert.equal(calls, 2);
});
