const API_ORIGIN = "https://api.litres.ru";
const API_BASE = `${API_ORIGIN}/foundation/api`;

export class ApiError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = options.status || 0;
    this.retryAfter = options.retryAfter || 0;
  }
}

function abortError() {
  return new DOMException("Операция отменена", "AbortError");
}

function apiUrl(path) {
  let url;
  try {
    const value = String(path);
    if (/^https?:\/\//i.test(value)) url = new URL(value);
    else if (value.startsWith("/foundation/api/"))
      url = new URL(value, API_ORIGIN);
    else if (value.startsWith("/api/"))
      url = new URL(`/foundation${value}`, API_ORIGIN);
    else url = new URL(`${API_BASE}/${value.replace(/^\//, "")}`);
  } catch {
    throw new ApiError("API", "API вернул некорректный адрес страницы");
  }
  if (
    url.origin !== API_ORIGIN ||
    url.username ||
    url.password ||
    url.hash ||
    !/^\/foundation\/api\/(users\/me(?:\/arts)?|arts\/\d+(?:\/files\/grouped)?)$/.test(
      url.pathname,
    )
  ) {
    throw new ApiError("API", "API вернул неподдерживаемый адрес страницы");
  }
  return url.href;
}

async function browserSession() {
  if (!globalThis.chrome?.cookies?.get)
    throw new ApiError(
      "AUTH",
      "Откройте ЛитРес в Chrome и войдите в свой аккаунт",
    );
  for (const url of ["https://www.litres.ru/", "https://litres.ru/"]) {
    const cookie = await chrome.cookies.get({ url, name: "SID" });
    if (cookie?.value) return cookie.value;
  }
  throw new ApiError(
    "AUTH",
    "Войдите на litres.ru в этом профиле Chrome, затем нажмите «Подключить»",
  );
}

// Used only after a network failure; never inserts scripts into unrelated tabs.
async function mainWorldRequest(url, timeoutMs) {
  if (!globalThis.chrome?.tabs?.query || !chrome.scripting?.executeScript)
    throw new ApiError("NETWORK", "Не удалось подключиться к ЛитРес");
  const tabs = await chrome.tabs.query({
    url: ["https://www.litres.ru/*", "https://litres.ru/*"],
  });
  const tab = tabs.find((item) => Number.isInteger(item.id));
  if (!tab)
    throw new ApiError(
      "NETWORK",
      "Не удалось подключиться к ЛитРес. Откройте litres.ru и повторите попытку",
    );
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    args: [url, timeoutMs],
    func: async (requestUrl, limit) => {
      // The tab can navigate between tabs.query and executeScript.
      if (
        location.origin !== "https://www.litres.ru" &&
        location.origin !== "https://litres.ru"
      )
        return { networkError: true };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), limit);
      try {
        const headers = {
          Accept: "application/json",
          "app-id": "115",
          "client-host": "www.litres.ru",
          "Ui-Language-Code": "ru",
        };
        const sid = document.cookie
          .split(";")
          .map((value) => value.trim())
          .find((value) => value.startsWith("SID="))
          ?.slice(4);
        if (sid) headers["Session-Id"] = sid;
        const response = await fetch(requestUrl, {
          headers,
          cache: "no-store",
          credentials: "include",
          redirect: "error",
          signal: controller.signal,
        });
        return {
          status: response.status,
          retryAfter: response.headers.get("retry-after"),
          data: await response.json(),
        };
      } catch {
        return { networkError: true };
      } finally {
        clearTimeout(timer);
      }
    },
  });
  const result = results?.[0]?.result;
  if (!result || result.networkError)
    throw new ApiError(
      "NETWORK",
      "Не удалось подключиться к ЛитРес. Проверьте соединение и повторите попытку",
    );
  return result;
}

function wait(milliseconds, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const done = () => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    };
    const timer = setTimeout(done, milliseconds);
    const cancel = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      reject(abortError());
    };
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

function retryDelay(value) {
  if (!value) return 0;
  const seconds = Number(value);
  return Number.isFinite(seconds)
    ? Math.max(0, seconds * 1000)
    : Math.max(0, (Date.parse(value) || 0) - Date.now());
}

export function createApiClient({
  fetchImpl = (...args) => fetch(...args),
  getSession = browserSession,
  fallback = mainWorldRequest,
  delay = wait,
  timeoutMs = 15_000,
  retries = 2,
} = {}) {
  async function apiRequest(path, { signal } = {}) {
    const url = apiUrl(path);
    if (signal?.aborted) throw abortError();
    const sid = await getSession();
    if (!sid)
      throw new ApiError("AUTH", "Войдите на litres.ru и повторите попытку");
    let fallbackUsed = false;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (signal?.aborted) throw abortError();
      const controller = new AbortController();
      const cancel = () => controller.abort();
      signal?.addEventListener("abort", cancel, { once: true });
      const timer = setTimeout(cancel, timeoutMs);
      try {
        let result;
        try {
          const response = await fetchImpl(url, {
            method: "GET",
            cache: "no-store",
            credentials: "include",
            redirect: "error",
            signal: controller.signal,
            headers: {
              Accept: "application/json",
              "Session-Id": sid,
              "app-id": "115",
              "client-host": "www.litres.ru",
              "Ui-Language-Code": "ru",
              "ui-currency": "RUB",
            },
          });
          let data = null;
          try {
            data = await response.json();
          } catch (error) {
            if (controller.signal.aborted) throw error;
            if (response.ok)
              throw new ApiError(
                "API",
                "ЛитРес вернул ответ в неизвестном формате",
              );
          }
          result = {
            status: response.status,
            retryAfter: response.headers.get("retry-after"),
            data,
          };
        } catch (error) {
          if (signal?.aborted) throw abortError();
          if (error instanceof ApiError) throw error;
          if (fallback && !fallbackUsed) {
            fallbackUsed = true;
            result = await fallback(url, timeoutMs);
            if (signal?.aborted) throw abortError();
          } else
            throw new ApiError(
              "NETWORK",
              "Не удалось подключиться к ЛитРес. Проверьте соединение и повторите попытку",
            );
        }
        if (
          result.status === 403 &&
          new URL(url).pathname.includes("/api/arts/")
        )
          throw new ApiError(
            "FORBIDDEN",
            "ЛитРес ограничил доступ к данным этой книги (HTTP 403). Проверьте её страницу.",
            { status: 403 },
          );
        if (result.status === 401 || result.status === 403)
          throw new ApiError(
            "AUTH",
            "Сессия ЛитРес истекла или доступ запрещён. Войдите на litres.ru и подключите аккаунт снова",
            { status: result.status },
          );
        if (result.status === 429)
          throw new ApiError(
            "RATE_LIMIT",
            "ЛитРес временно ограничил запросы. Повторите попытку позже",
            { status: 429, retryAfter: retryDelay(result.retryAfter) },
          );
        if (result.status < 200 || result.status >= 300)
          throw new ApiError(
            "API",
            `ЛитРес вернул ошибку HTTP ${result.status}`,
            { status: result.status },
          );
        if (
          !result.data ||
          typeof result.data !== "object" ||
          result.data.error
        )
          throw new ApiError(
            "API",
            "ЛитРес вернул ответ в неизвестном формате",
          );
        return result.data;
      } catch (error) {
        if (signal?.aborted || error?.name === "AbortError") throw abortError();
        const retryable =
          error.code === "NETWORK" ||
          error.code === "RATE_LIMIT" ||
          error.status >= 500;
        if (!retryable || attempt === retries || error.retryAfter > 10_000)
          throw error;
        // Clear attempt resources before waiting or beginning another request.
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        await delay(error.retryAfter || 500 * 2 ** attempt, signal);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      }
    }
    throw new ApiError("NETWORK", "Не удалось подключиться к ЛитРес");
  }

  async function getAccount(options) {
    const raw = await apiRequest("/users/me", options);
    const data = raw.payload?.data;
    if (
      !data ||
      !/^\d+$/.test(String(data.id)) ||
      Number(data.id) <= 0 ||
      data.is_anonymous ||
      data.is_guest
    )
      throw new ApiError(
        "AUTH",
        "Не удалось определить аккаунт. Войдите на litres.ru и повторите попытку",
      );
    return {
      id: String(data.id),
      label: `Аккаунт ЛитРес · ${String(data.id).slice(-4)}`,
    };
  }

  async function fetchLibrary({ signal, onProgress } = {}) {
    const books = [],
      seenBooks = new Set(),
      seenPages = new Set();
    let path = "/users/me/arts?limit=50";
    for (let page = 1; path && page <= 1000; page++) {
      const canonical = apiUrl(path);
      if (seenPages.has(canonical))
        throw new ApiError(
          "API",
          "ЛитРес повторяет страницу библиотеки. Синхронизация остановлена без замены каталога",
        );
      seenPages.add(canonical);
      const raw = await apiRequest(path, { signal });
      const batch = raw.payload?.data;
      if (!Array.isArray(batch))
        throw new ApiError(
          "API",
          "ЛитРес вернул неизвестный формат библиотеки",
        );
      let added = 0;
      for (const book of batch) {
        if (book?.id == null || !/^\d+$/.test(String(book.id)))
          throw new ApiError("API", "В библиотеке получена запись без ID");
        const id = String(book.id);
        if (!seenBooks.has(id)) {
          seenBooks.add(id);
          books.push(book);
          added++;
        }
      }
      onProgress?.({ count: books.length, page });
      path = raw.payload?.pagination?.next_page || null;
      if (path && !added)
        throw new ApiError(
          "API",
          "ЛитРес вернул повторяющуюся или пустую страницу библиотеки",
        );
      if (path) {
        const next = new URL(apiUrl(path));
        if (next.pathname !== "/foundation/api/users/me/arts")
          throw new ApiError(
            "API",
            "API вернул неверную следующую страницу библиотеки",
          );
      }
    }
    if (path)
      throw new ApiError(
        "API",
        "Библиотека превысила безопасный лимит страниц. Каталог не заменён",
      );
    return books;
  }

  function checkedId(id) {
    if (!/^\d+$/.test(String(id)))
      throw new ApiError("API", "Некорректный ID книги");
    return String(id);
  }
  async function fetchBook(id, options) {
    const raw = await apiRequest(`/arts/${checkedId(id)}`, options);
    if (
      !raw.payload?.data ||
      typeof raw.payload.data !== "object" ||
      Array.isArray(raw.payload.data)
    )
      throw new ApiError("API", "API вернул неизвестный формат книги");
    return raw.payload.data;
  }
  async function fetchFiles(id, options) {
    const raw = await apiRequest(
      `/arts/${checkedId(id)}/files/grouped`,
      options,
    );
    if (!Array.isArray(raw.payload?.data))
      throw new ApiError("API", "API вернул неизвестный формат списка файлов");
    return raw;
  }
  return { apiRequest, getAccount, fetchLibrary, fetchBook, fetchFiles };
}

export const { apiRequest, getAccount, fetchLibrary, fetchBook, fetchFiles } =
  createApiClient();
