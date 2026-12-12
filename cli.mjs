#!/usr/bin/env node
// LitRes Audiobook Downloader — консольный скрипт
// Node.js 20+ (нативный fetch), без зависимостей

import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  statSync,
  renameSync,
  unlinkSync,
  chmodSync,
} from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Writable, Transform, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import * as readline from "node:readline";

const __dirname = dirname(fileURLToPath(import.meta.url));
const LEGACY_CONFIG_PATH = join(__dirname, "config.json");
const CONFIG_ROOT =
  process.platform === "darwin"
    ? join(homedir(), "Library", "Application Support")
    : process.platform === "win32"
      ? process.env.APPDATA || join(homedir(), "AppData", "Roaming")
      : process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
const CUSTOM_CONFIG_PATH = process.env.DOWLIT_CONFIG;
const CONFIG_PATH =
  CUSTOM_CONFIG_PATH || join(CONFIG_ROOT, "dowlit", "config.json");
const API_BASE = "https://api.litres.ru/foundation/api";
const DOWNLOAD_BASE = "https://www.litres.ru/download_book";

// ====== CONFIG ======
function loadConfig(configPath = CONFIG_PATH, legacyPath = LEGACY_CONFIG_PATH) {
  if (existsSync(configPath)) {
    let value;
    try {
      value = JSON.parse(readFileSync(configPath, "utf8"));
    } catch {
      throw new Error(`Не удалось прочитать конфигурацию: ${configPath}`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("Некорректная конфигурация");
    return value;
  }
  // A fresh, explicitly named profile must never inherit another profile's SID.
  if (
    !CUSTOM_CONFIG_PATH &&
    configPath === CONFIG_PATH &&
    existsSync(legacyPath)
  ) {
    let legacy;
    try {
      legacy = JSON.parse(readFileSync(legacyPath, "utf8"));
    } catch {
      throw new Error("Старая конфигурация повреждена; проверьте config.json");
    }
    const migrated = {
      sid: typeof legacy.sid === "string" ? legacy.sid : "",
      downloadDir:
        typeof legacy.downloadDir === "string" ? legacy.downloadDir : ".",
    };
    saveConfig(migrated, configPath);
    console.error(
      `Конфигурация перенесена в ${configPath}. Старый config.json оставлен на месте: он содержит сессию, не добавляйте его в Git.`,
    );
    return migrated;
  }
  return {};
}

function writeJsonAtomic(path, value, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", {
      mode,
      flag: "wx",
    });
    renameSync(temporary, path);
    chmodSync(path, mode);
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function saveConfig(cfg, configPath = CONFIG_PATH) {
  writeJsonAtomic(configPath, cfg);
}

// Configuration is loaded only by main(); importing helpers never opens a session file.
const config = {};

// ====== TERMINAL HELPERS ======
const CLEAR_LINE = "\x1b[2K\r";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const UP = (n) => `\x1b[${n}A`;

function write(s) {
  process.stdout.write(s);
}
function log(s = "") {
  console.log(s);
}

// ====== API ======
function apiHeaders(sid) {
  return {
    Accept: "application/json",
    "Content-Type": "application/json",
    "Session-Id": sid || config.sid || "",
    "app-id": "115",
    "client-host": "www.litres.ru",
    "Ui-Language-Code": "ru",
    "ui-currency": "RUB",
  };
}

function dlHeaders() {
  return {
    "Session-Id": config.sid || "",
    Cookie: `SID=${config.sid || ""}`,
    "app-id": "115",
    "client-host": "www.litres.ru",
  };
}

const responseControllers = new WeakMap();

async function fetchWithTimeout(url, options = {}, timeout = 30_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    // API requests never forward the session/password to a redirect destination.
    const response = await fetch(url, {
      ...options,
      redirect: "error",
      signal: controller.signal,
    });
    responseControllers.set(response, controller);
    return response;
  } finally {
    clearTimeout(timer);
  }
}

async function readResponseJson(response, timeout = 30_000) {
  let timer;
  try {
    return await Promise.race([
      response.json(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => {
          responseControllers.get(response)?.abort();
          reject(new Error("Таймаут чтения ответа API"));
        }, timeout);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchDownloadResponse(url, headers, signal) {
  let current = new URL(url);
  const outgoing = { ...headers };
  for (let redirects = 0; redirects <= 8; redirects++) {
    const response = await fetch(current.href, {
      headers: { ...outgoing },
      redirect: "manual",
      signal,
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location || redirects === 8)
      throw new Error("Некорректная цепочка перенаправлений загрузки");
    const next = new URL(location, current);
    if (next.protocol !== "https:" || next.username || next.password)
      throw new Error("Небезопасный адрес перенаправления");
    if (next.origin !== current.origin) {
      for (const key of Object.keys(outgoing)) {
        if (
          ["cookie", "session-id", "authorization"].includes(key.toLowerCase())
        )
          delete outgoing[key];
      }
    }
    current = next;
  }
}

function retryAfterMs(value) {
  if (!value) return 0;
  const seconds = Number(value);
  const duration = Number.isFinite(seconds)
    ? seconds * 1000
    : Date.parse(value) - Date.now();
  return Number.isFinite(duration)
    ? Math.max(0, Math.min(duration, 60_000))
    : 0;
}

async function apiFetch(path) {
  const url = new URL(path.startsWith("http") ? path : `${API_BASE}${path}`);
  if (
    url.origin !== "https://api.litres.ru" ||
    !url.pathname.startsWith("/foundation/api/")
  )
    throw new Error("API вернул недопустимый адрес");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const resp = await fetchWithTimeout(url.href, { headers: apiHeaders() });
      if (!resp.ok) {
        const retryAfter = retryAfterMs(resp.headers.get("retry-after"));
        await resp.body?.cancel();
        if (resp.status === 401 || resp.status === 403)
          throw Object.assign(
            new Error("Необходимо войти в аккаунт: node cli.mjs login"),
            { permanent: true },
          );
        if ((resp.status === 429 || resp.status >= 500) && attempt < 2) {
          await sleep(Math.max(retryAfter, 1000 * 2 ** attempt));
          continue;
        }
        throw Object.assign(
          new Error(`API ${resp.status}: ${resp.statusText}`),
          { permanent: true },
        );
      }
      return await readResponseJson(resp);
    } catch (error) {
      if (error.permanent || attempt === 2) throw error;
      await sleep(1000 * 2 ** attempt);
    }
  }
}

// ====== AUTH ======
async function apiLogin(login, password) {
  // Шаг 1: login-available — получаем SID из заголовка ответа
  log(`${DIM}Проверка аккаунта...${RESET}`);
  const step1 = await fetchWithTimeout(`${API_BASE}/auth/login-available`, {
    method: "POST",
    headers: apiHeaders(),
    body: JSON.stringify({ login }),
  });

  if (!step1.ok) throw new Error(`Проверка аккаунта: HTTP ${step1.status}`);
  const sid = step1.headers.get("request-session-id");
  if (!sid) {
    const body = await readResponseJson(step1).catch(() => ({}));
    throw new Error(
      body?.error?.message ||
        "Не удалось получить Session-Id (проверьте логин)",
    );
  }

  // Шаг 2: login — авторизация с паролем
  log(`${DIM}Авторизация...${RESET}`);
  const step2 = await fetchWithTimeout(`${API_BASE}/auth/login`, {
    method: "POST",
    headers: apiHeaders(sid),
    body: JSON.stringify({ login, password }),
  });

  if (!step2.ok) {
    const body = await readResponseJson(step2).catch(() => ({}));
    const msg =
      body?.error?.message ||
      body?.payload?.error?.message ||
      `HTTP ${step2.status}`;
    throw new Error(`Ошибка авторизации: ${msg}`);
  }

  return step2.headers.get("request-session-id") || sid;
}

// ====== PARSERS ======
function parseBookMeta(raw, bookId) {
  const p = raw.payload?.data || raw;
  const persons = p.persons || [];
  let cover = p.cover_url || "";
  if (cover && !cover.startsWith("http"))
    cover = `https://www.litres.ru${cover}`;
  return {
    id: String(bookId),
    title: p.title || "Unknown",
    authors: persons
      .filter((x) => x.role === "author")
      .map((x) => x.full_name)
      .filter(Boolean),
    narrators: persons
      .filter((x) => x.role === "reader")
      .map((x) => x.full_name)
      .filter(Boolean),
    cover,
    duration: p.additional_info?.current_pages_or_seconds || 0,
    series: (p.series || []).map((s) => ({ name: s.name, order: s.art_order })),
    annotation: (p.html_annotation || p.annotation || "")
      .replace(/<[^>]+>/g, "")
      .slice(0, 200),
  };
}

function parseBookFiles(raw) {
  const groups = raw.payload?.data || [];
  const result = {};
  for (const g of groups) {
    result[g.file_type] = g.files.map((f) => ({
      id: f.id,
      filename: f.filename,
      extension: f.extension || null,
      size: f.size,
      duration: f.duration || f.seconds || null,
    }));
  }
  return result;
}

// ====== UTILS ======
function safeName(str, maxLen = 120) {
  let value = String(str ?? "")
    .normalize("NFC")
    .replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "_")
    .replace(/\s+/g, "_")
    .replace(/^[. ]+|[. ]+$/g, "");
  let result = "";
  for (const char of value) {
    if (Buffer.byteLength(result + char, "utf8") > maxLen) break;
    result += char;
  }
  result = result.replace(/[. ]+$/g, "") || "_";
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(result))
    result = "_" + result;
  return result;
}

function buildBookPath(meta) {
  // Если авторов много — берём первых двух + "и др."
  let authorStr;
  if (meta.authors.length > 2) {
    authorStr = meta.authors.slice(0, 2).join(", ") + " и др.";
  } else {
    authorStr = meta.authors.join(", ") || "Unknown";
  }
  const author = safeName(authorStr, 80);
  const title = `${safeName(meta.title, 100)} [${safeName(meta.id, 32)}]`;
  const series = meta.series?.[0];
  if (series?.name) return join(author, safeName(series.name, 80), title);
  return join(author, title);
}

function formatSize(b) {
  if (!b) return "";
  if (b > 1e9) return (b / 1e9).toFixed(1) + " ГБ";
  if (b > 1e6) return (b / 1e6).toFixed(1) + " МБ";
  return (b / 1e3).toFixed(0) + " КБ";
}

function formatDuration(s) {
  if (!s) return "";
  const h = Math.floor(s / 3600),
    m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}ч ${m}м` : `${m}м`;
}

const FILE_TYPE_LABELS = {
  standard_quality_mp3: "MP3 128",
  standard_quality_mp3_64kbps: "MP3 64",
  zip_with_mp3: "ZIP (MP3)",
  mobile_version_mp4: "M4B",
};

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ====== PROGRESS BAR ======
function progressBar(current, total, width = 30) {
  const pct = total > 0 ? Math.max(0, Math.min(1, current / total)) : 0;
  const filled = Math.round(pct * width);
  const bar = "█".repeat(filled) + "░".repeat(width - filled);
  return `${bar} ${(pct * 100).toFixed(0)}%`;
}

// ====== DOWNLOAD ======
const DL_TIMEOUT = 60_000; // 60 сек на подключение
const DL_STALL_TIMEOUT = 30_000; // 30 сек без данных — считаем зависшим
const MAX_RETRIES = 5; // до 5 попыток (с экспоненциальным backoff)
const PARALLEL_DL = 4; // параллельных загрузок файлов

// Only atomically completed files count as complete when their server size is unknown.
function isFileComplete(savePath, expectedSize) {
  try {
    const stat = statSync(savePath);
    if (!stat.isFile() || stat.size === 0) return false;
    if (expectedSize > 0) return stat.size === Number(expectedSize);
    const receipt = JSON.parse(readFileSync(savePath + ".dowlit.json", "utf8"));
    return receipt.complete === true && receipt.size === stat.size;
  } catch {
    return false;
  }
}

function getPartialSize(savePath) {
  try {
    const stat = statSync(savePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

function finishDownload(partPath, savePath, bytes) {
  if (bytes <= 0) throw new Error("Получен пустой файл");
  renameSync(partPath, savePath);
  writeJsonAtomic(savePath + ".dowlit.json", {
    complete: true,
    size: bytes,
    completedAt: new Date().toISOString(),
  });
  if (existsSync(partPath + ".json")) unlinkSync(partPath + ".json");
  return bytes;
}

async function downloadFile(
  url,
  savePath,
  label,
  headers = {},
  expectedSize = 0,
  options = {},
) {
  const dir = dirname(savePath);
  mkdirSync(dir, { recursive: true });
  const partPath = savePath + ".part";
  const sourceHash = createHash("sha256").update(url).digest("hex");
  // Older versions wrote partial bytes directly to the final file.
  if (
    !existsSync(partPath) &&
    expectedSize > 0 &&
    getPartialSize(savePath) > 0 &&
    getPartialSize(savePath) < expectedSize
  )
    renameSync(savePath, partPath);
  let previous = {};
  try {
    previous = JSON.parse(readFileSync(partPath + ".json", "utf8"));
  } catch {}
  if (previous.sourceHash && previous.sourceHash !== sourceHash) {
    if (existsSync(partPath)) unlinkSync(partPath);
    previous = {};
  }
  const existingSize = getPartialSize(partPath);
  const reqHeaders = { "Accept-Encoding": "identity", ...headers };
  if (existingSize > 0) {
    reqHeaders.Range = `bytes=${existingSize}-`;
    if (previous.etag && !previous.etag.startsWith("W/"))
      reqHeaders["If-Range"] = previous.etag;
    else if (previous.lastModified)
      reqHeaders["If-Range"] = previous.lastModified;
  }
  const controller = new AbortController();
  const connTimer = setTimeout(
    () => controller.abort(),
    options.connectTimeout ?? DL_TIMEOUT,
  );
  let resp;
  try {
    resp = await fetchDownloadResponse(url, reqHeaders, controller.signal);
  } finally {
    clearTimeout(connTimer);
  }

  if (resp.status === 416) {
    const total = Number(
      /^bytes \*\/(\d+)$/.exec(resp.headers.get("content-range") || "")?.[1],
    );
    await resp.body?.cancel();
    if (
      previous.sourceHash === sourceHash &&
      total > 0 &&
      total === existingSize &&
      (!expectedSize || total === expectedSize)
    )
      return finishDownload(partPath, savePath, total);
    if (existsSync(partPath)) unlinkSync(partPath);
    if (existsSync(partPath + ".json")) unlinkSync(partPath + ".json");
    throw Object.assign(
      new Error("Сервер отклонил диапазон; требуется повторная загрузка"),
      { httpStatus: 416, retryable: true },
    );
  }
  if (!resp.ok) {
    const delay = retryAfterMs(resp.headers.get("retry-after"));
    await resp.body?.cancel();
    throw Object.assign(new Error(`HTTP ${resp.status}`), {
      httpStatus: resp.status,
      retryAfter: delay,
    });
  }
  if (
    /^(text\/html|application\/json)(?:;|$)/i.test(
      resp.headers.get("content-type") || "",
    )
  ) {
    await resp.body?.cancel();
    throw Object.assign(
      new Error("Вместо файла сервер вернул страницу или JSON"),
      { permanent: true },
    );
  }
  const partial = resp.status === 206;
  const contentLength = Number(resp.headers.get("content-length")) || 0;
  let totalBytes = contentLength;
  if (partial) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
      resp.headers.get("content-range") || "",
    );
    if (
      !match ||
      Number(match[1]) !== existingSize ||
      Number(match[2]) < existingSize ||
      Number(match[3]) <= Number(match[2]) ||
      (contentLength && contentLength !== Number(match[2]) - existingSize + 1)
    ) {
      await resp.body?.cancel();
      throw new Error("Некорректный Content-Range: файл не изменён");
    }
    totalBytes = Number(match[3]);
  }
  if (
    expectedSize > 0 &&
    totalBytes > 0 &&
    totalBytes !== Number(expectedSize)
  ) {
    await resp.body?.cancel();
    throw Object.assign(
      new Error(
        `Размер сервера ${totalBytes} не совпадает с ожидаемым ${expectedSize}`,
      ),
      { permanent: true },
    );
  }
  writeJsonAtomic(partPath + ".json", {
    sourceHash,
    expectedSize,
    totalSize: totalBytes,
    etag: resp.headers.get("etag"),
    lastModified: resp.headers.get("last-modified"),
  });
  let downloaded = partial ? existingSize : 0;
  let stallTimer;
  const resetStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(
      () => controller.abort(),
      options.stallTimeout ?? DL_STALL_TIMEOUT,
    );
  };
  const monitor = new Transform({
    transform(chunk, _encoding, callback) {
      resetStall();
      downloaded += chunk.length;
      write(
        `${CLEAR_LINE}  ${CYAN}↓${RESET} ${label} ${DIM}${formatSize(downloaded)}${totalBytes ? ` / ${formatSize(totalBytes)}` : ""} ${progressBar(downloaded, totalBytes)}${partial ? " (resume)" : ""}${RESET}`,
      );
      callback(null, chunk);
    },
  });
  resetStall();
  try {
    await pipeline(
      Readable.fromWeb(resp.body, { signal: controller.signal }),
      monitor,
      createWriteStream(partPath, { flags: partial ? "a" : "w" }),
      { signal: controller.signal },
    );
  } finally {
    clearTimeout(stallTimer);
  }
  const requiredSize = Number(expectedSize) || totalBytes;
  if (requiredSize > 0 && downloaded !== requiredSize)
    throw new Error(`Файл неполный: ${downloaded} из ${requiredSize} байт`);
  return finishDownload(partPath, savePath, downloaded);
}

async function downloadWithRetry(
  url,
  savePath,
  label,
  headers,
  expectedSize,
  options = {},
) {
  const wait = options.sleep || sleep;
  let nextDelay = 0;
  for (
    let attempt = 0;
    attempt < (options.maxRetries ?? MAX_RETRIES);
    attempt++
  ) {
    try {
      if (attempt > 0) {
        const delay = Math.max(
          nextDelay,
          Math.min(2000 * 2 ** (attempt - 1), 30_000),
        );
        log(
          `  ${YELLOW}↻${RESET} Retry ${attempt}: ${label} ${DIM}(${(delay / 1000).toFixed(0)}с)${RESET}`,
        );
        await wait(delay);
      }
      const bytes = await downloadFile(
        url,
        savePath,
        label,
        headers,
        expectedSize,
        options,
      );
      write(
        `${CLEAR_LINE}  ${GREEN}✓${RESET} ${label} ${DIM}${formatSize(bytes)}${RESET}\n`,
      );
      return true;
    } catch (error) {
      const permanentHttp =
        error.httpStatus >= 400 &&
        error.httpStatus < 500 &&
        ![408, 429].includes(error.httpStatus) &&
        !error.retryable;
      nextDelay = error.retryAfter || 0;
      if (
        error.permanent ||
        permanentHttp ||
        attempt === (options.maxRetries ?? MAX_RETRIES) - 1
      ) {
        log(`\n  ${RED}✗${RESET} ${label}: ${error.message}`);
        return false;
      }
    }
  }
  return false;
}

async function parallelPool(tasks, concurrency) {
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error("Количество потоков должно быть положительным целым");
  let ok = 0,
    fail = 0,
    index = 0;
  async function worker() {
    while (index < tasks.length) {
      const task = tasks[index++];
      try {
        (await task()) ? ok++ : fail++;
      } catch (error) {
        fail++;
        log(`${RED}✗${RESET} ${error.message}`);
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, worker),
  );
  return { ok, fail };
}

// Построить имя файла: заменяем "zip" в filename на extension
// API: filename="book.zip", extension="fb2.zip" → "book.fb2.zip"
// API: filename="book.zip", extension="epub"    → "book.epub"
// Аудио: extension=null, filename="001.mp3"     → "001.mp3"
function buildDownloadFilename(f) {
  if (
    !f.extension ||
    f.filename.toLowerCase().endsWith(`.${f.extension.toLowerCase()}`)
  )
    return f.filename;
  return /\.zip$/i.test(f.filename)
    ? f.filename.replace(/\.zip$/i, `.${f.extension}`)
    : `${f.filename}.${f.extension}`;
}

function buildLocalFilename(file) {
  const filename = buildDownloadFilename(file);
  const extension =
    file.extension || /\.([a-z0-9]{1,10})$/i.exec(filename)?.[1] || "";
  const stem =
    extension && filename.toLowerCase().endsWith(`.${extension.toLowerCase()}`)
      ? filename.slice(0, -extension.length - 1)
      : filename;
  const hash = createHash("sha256")
    .update(JSON.stringify([String(file.id), file.extension || "", filename]))
    .digest("hex")
    .slice(0, 12);
  return `${safeName(file.id, 32)}_${safeName(stem, 140)}_${hash}${extension ? `.${safeName(extension, 32)}` : ""}`;
}

async function downloadBook(meta, files, baseDir, fileType) {
  const bookFolder = join(baseDir, buildBookPath(meta));

  // Собираем ВСЕ файлы для скачивания
  const allTasks = [];
  const plannedPaths = new Map();

  const formats = fileType ? { [fileType]: files[fileType] || [] } : files;

  for (const [type, fileList] of Object.entries(formats)) {
    if (type === "introductory_fragment_mp3") continue;
    if (!fileList || fileList.length === 0) continue;

    // Дедупликация: если в группе все файлы с одинаковым filename,
    // скачиваем только те, у которых есть extension (реальные форматы)
    const uniqueNames = new Set(fileList.map((f) => f.filename));
    const isDuplicatedGroup =
      uniqueNames.size === 1 &&
      fileList.length > 1 &&
      fileList.some((f) => f.extension);

    for (const f of fileList) {
      // Пропускаем файлы без extension в группе с дубликатами имён
      if (isDuplicatedGroup && !f.extension) continue;

      const dlFilename = buildDownloadFilename(f);
      const savePath = join(
        bookFolder,
        safeName(type, 80),
        buildLocalFilename(f),
      );
      const url = `${DOWNLOAD_BASE}/${meta.id}/${f.id}/${encodeURIComponent(dlFilename)}`;

      if (plannedPaths.has(savePath)) {
        if (plannedPaths.get(savePath) !== url)
          throw new Error(`Коллизия пути файла: ${dlFilename}`);
        continue;
      }
      plannedPaths.set(savePath, url);
      allTasks.push({ url, savePath, size: f.size, displayName: dlFilename });
    }
  }

  if (allTasks.length === 0) {
    log(`  ${RED}✗${RESET} Нет файлов для скачивания`);
    return { ok: 0, fail: 1, skipped: 0 };
  }

  log(`\n${BOLD}${meta.title}${RESET}`);
  log(`${DIM}${meta.authors.join(", ")} → ${bookFolder}${RESET}`);

  // book.json + обложка
  if (!existsSync(bookFolder)) mkdirSync(bookFolder, { recursive: true });
  writeFileSync(
    join(bookFolder, "book.json"),
    JSON.stringify(
      { ...meta, files, savedAt: new Date().toISOString() },
      null,
      2,
    ),
  );

  if (meta.cover) {
    try {
      const ext =
        /\.(png|jpe?g|webp)(?:\?|$)/i.exec(meta.cover)?.[1]?.toLowerCase() ||
        "jpg";
      const coverPath = join(bookFolder, `cover.${ext}`);
      if (!isFileComplete(coverPath, 0)) {
        await downloadFile(meta.cover, coverPath, "cover", {}, 0);
        write(`${CLEAR_LINE}  ${GREEN}✓${RESET} cover\n`);
      }
    } catch {}
  }

  // Фильтруем уже скачанные
  const toDownload = [];
  let skipped = 0;
  for (const t of allTasks) {
    if (isFileComplete(t.savePath, t.size)) {
      skipped++;
    } else {
      toDownload.push(t);
    }
  }

  if (skipped > 0)
    log(`  ${GREEN}✓${RESET} ${skipped}/${allTasks.length} уже скачаны`);
  if (toDownload.length === 0) {
    log(`  ${GREEN}✓${RESET} Все файлы уже на диске`);
    return { ok: 0, fail: 0, skipped };
  }

  log(
    `${DIM}  ${toDownload.length} файлов к скачиванию (${PARALLEL_DL} потоков)${RESET}\n`,
  );

  const tasks = toDownload.map((t, qi) => () => {
    const label = `[${qi + 1}/${toDownload.length}] ${t.displayName}`;
    return downloadWithRetry(t.url, t.savePath, label, dlHeaders(), t.size);
  });

  const { ok, fail } = await parallelPool(tasks, PARALLEL_DL);

  log(
    `\n  Итого: ${GREEN}${ok} скачано${RESET}${skipped ? `, ${DIM}${skipped} пропущено${RESET}` : ""}${fail ? `, ${RED}${fail} ошибок${RESET}` : ""}`,
  );
  return { ok, fail, skipped };
}

// ====== INTERACTIVE UI ======

function askLine(prompt) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function askSecret(prompt) {
  write(prompt);
  const silent = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const rl = readline.createInterface({
    input: process.stdin,
    output: silent,
    terminal: Boolean(process.stdin.isTTY),
  });
  return new Promise((resolve) => {
    rl.question("", (answer) => {
      resolve(answer);
      rl.close();
      write("\n");
    });
    rl.on("SIGINT", () => {
      rl.close();
      write("\n");
      resolve("");
    });
    rl.on("close", () => resolve(""));
  });
}

// Интерактивный выбор с чекбоксами
async function checkboxSelect(items) {
  // items: [{ label, sublabel?, checked }]
  if (items.length === 0) return [];

  const pageSize = Math.max(
    1,
    Math.min(items.length, (process.stdout.rows || 24) - 6),
  );
  let cursor = 0;
  let offset = 0;

  function render() {
    const lines = [];
    const checked = items.filter((x) => x.checked).length;
    lines.push(
      `${BOLD}Пробел${RESET} — выбрать, ${BOLD}a${RESET} — все/ничего, ${BOLD}Enter${RESET} — скачать (${GREEN}${checked}${RESET}/${items.length})`,
    );
    lines.push("");

    for (let i = offset; i < Math.min(offset + pageSize, items.length); i++) {
      const item = items[i];
      const isCursor = i === cursor;
      const check = item.checked ? `${GREEN}[✓]${RESET}` : `${DIM}[ ]${RESET}`;
      const arrow = isCursor ? `${CYAN}▸${RESET} ` : "  ";
      const label = isCursor ? `${BOLD}${item.label}${RESET}` : item.label;
      const sub = item.sublabel ? ` ${DIM}${item.sublabel}${RESET}` : "";
      lines.push(`${arrow}${check} ${label}${sub}`);
    }

    if (items.length > pageSize) {
      lines.push(
        `${DIM}... ${items.length - pageSize} ещё (↑↓ листать)${RESET}`,
      );
    }
    return lines;
  }

  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (!stdin.isTTY)
      throw new Error(
        "Интерактивный режим требует терминал. Используйте list или dl <ID>.",
      );
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let rendered = 0;

    function draw() {
      // Стираем предыдущий рендер
      if (rendered > 0) {
        write(UP(rendered) + "\x1b[J");
      }
      const lines = render();
      rendered = lines.length;
      log(lines.join("\n"));
    }

    draw();

    function onKey(key) {
      if (key === "\x03") {
        // Ctrl+C
        stdin.setRawMode(false);
        stdin.removeListener("data", onKey);
        process.exit(0);
      }
      if (key === "\r" || key === "\n") {
        // Enter
        stdin.setRawMode(false);
        stdin.removeListener("data", onKey);
        stdin.pause();
        resolve(items.filter((x) => x.checked));
        return;
      }
      if (key === " ") {
        // Toggle
        items[cursor].checked = !items[cursor].checked;
        draw();
        return;
      }
      if (key === "a") {
        // Toggle all
        const allChecked = items.every((x) => x.checked);
        for (const item of items) item.checked = !allChecked;
        draw();
        return;
      }
      // Arrow keys: \x1b[A = up, \x1b[B = down
      if (key === "\x1b[A" || key === "k") {
        if (cursor > 0) {
          cursor--;
          if (cursor < offset) offset = cursor;
          draw();
        }
        return;
      }
      if (key === "\x1b[B" || key === "j") {
        if (cursor < items.length - 1) {
          cursor++;
          if (cursor >= offset + pageSize) offset = cursor - pageSize + 1;
          draw();
        }
        return;
      }
    }

    stdin.on("data", onKey);
  });
}

// Выбор одного пункта
async function menuSelect(items) {
  // items: [{ label, value }]
  let cursor = 0;

  return new Promise((resolve) => {
    const stdin = process.stdin;
    if (!stdin.isTTY)
      throw new Error(
        "Интерактивный режим требует терминал. Используйте list или dl <ID>.",
      );
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    let rendered = 0;

    function draw() {
      if (rendered > 0) write(UP(rendered) + "\x1b[J");
      const lines = [];
      for (let i = 0; i < items.length; i++) {
        const arrow = i === cursor ? `${CYAN}▸${RESET} ` : "  ";
        const label =
          i === cursor ? `${BOLD}${items[i].label}${RESET}` : items[i].label;
        lines.push(`${arrow}${label}`);
      }
      rendered = lines.length;
      log(lines.join("\n"));
    }

    draw();

    function onKey(key) {
      if (key === "\x03") {
        stdin.setRawMode(false);
        process.exit(0);
      }
      if (key === "\r" || key === "\n") {
        stdin.setRawMode(false);
        stdin.removeListener("data", onKey);
        stdin.pause();
        resolve(items[cursor].value);
        return;
      }
      if ((key === "\x1b[A" || key === "k") && cursor > 0) {
        cursor--;
        draw();
      }
      if ((key === "\x1b[B" || key === "j") && cursor < items.length - 1) {
        cursor++;
        draw();
      }
    }

    stdin.on("data", onKey);
  });
}

// ====== MAIN FLOWS ======

async function setupConfig() {
  log(`\n${BOLD}Вход в аккаунт ЛитРес${RESET}\n`);

  const login = await askLine(`${CYAN}Email или телефон:${RESET} `);
  if (!login) {
    log(`${RED}Логин обязателен${RESET}`);
    return false;
  }

  const password = await askSecret(`${CYAN}Пароль:${RESET} `);
  if (!password) {
    log(`${RED}Пароль обязателен${RESET}`);
    return false;
  }

  try {
    const sid = await apiLogin(login, password);
    config.sid = sid;
    log(`${GREEN}✓${RESET} Авторизация успешна`);
  } catch (e) {
    log(`${RED}✗${RESET} ${e.message}`);
    return false;
  }

  const downloadDir = await askLine(
    `${CYAN}Папка загрузки${RESET} [${config.downloadDir || "."}]: `,
  );
  config.downloadDir = downloadDir || config.downloadDir || ".";
  saveConfig(config);
  log(`${GREEN}✓${RESET} Конфиг сохранён: ${CONFIG_PATH}`);

  // Проверяем доступ к библиотеке
  try {
    const resp = await apiFetch("/users/me/arts?limit=1");
    const count = resp.payload?.pagination?.total_count || "?";
    log(`${GREEN}✓${RESET} ${count} книг в библиотеке\n`);
    return true;
  } catch (e) {
    log(`${RED}✗${RESET} Ошибка доступа к библиотеке: ${e.message}\n`);
    return false;
  }
}

async function loadLibrary() {
  log(`\n${DIM}Загрузка библиотеки...${RESET}`);
  const books = [];
  const seen = new Set();
  let nextPath = "/users/me/arts?limit=50";
  let pageCount = 0;

  while (nextPath) {
    if (++pageCount > 10000)
      throw new Error("Превышено ограничение страниц библиотеки");
    const raw = await apiFetch(nextPath);
    const batch = raw.payload?.data || [];
    if (batch.length === 0) {
      if (raw.payload?.pagination?.next_page)
        throw new Error("API вернул пустую страницу с продолжением");
      break;
    }

    let newCount = 0;
    for (const b of batch) {
      const id = String(b.id);
      if (seen.has(id)) continue;
      seen.add(id);
      newCount++;
      const persons = b.persons || [];
      const author = persons.find((p) => p.role === "author")?.full_name || "";
      books.push({
        id,
        title: b.title || `#${id}`,
        author,
        series: (b.series || []).map((s) => s.name).filter(Boolean),
      });
    }
    write(`${CLEAR_LINE}${DIM}Загружено ${books.length} книг...${RESET}`);

    if (newCount === 0)
      throw new Error(
        "API повторяет страницу библиотеки; каталог может быть неполным",
      );

    // API возвращает next_page как "/api/users/me/arts?limit=50&offset=0&after=..."
    const nextPage = raw.payload?.pagination?.next_page || null;
    if (!nextPage) break;
    // Убираем prefix "/api" — наш API_BASE уже содержит путь
    nextPath = nextPage.replace(/^\/api/, "");
    await sleep(200);
  }

  write(`${CLEAR_LINE}`);
  log(`${GREEN}✓${RESET} ${books.length} книг загружено\n`);
  return books;
}

async function loadBookFormats(bookId) {
  const raw = await apiFetch(`/arts/${bookId}/files/grouped`);
  return parseBookFiles(raw);
}

async function selectAndDownload() {
  const books = await loadLibrary();
  if (books.length === 0) {
    log("Библиотека пуста");
    return;
  }

  // Подгружаем форматы батчами
  log(`${DIM}Загрузка форматов...${RESET}`);
  const formatsMap = new Map();
  for (let i = 0; i < books.length; i += 5) {
    const batch = books.slice(i, i + 5);
    await Promise.all(
      batch.map(async (b) => {
        try {
          const files = await loadBookFormats(b.id);
          formatsMap.set(b.id, files);
        } catch {}
      }),
    );
    write(
      `${CLEAR_LINE}${DIM}Форматы: ${Math.min(i + 5, books.length)}/${books.length}${RESET}`,
    );
    if (i + 5 < books.length) await sleep(200);
  }
  write(`${CLEAR_LINE}`);
  log("");

  // Чекбоксы
  const items = books.map((b) => {
    const files = formatsMap.get(b.id) || {};
    const types = Object.keys(files)
      .filter((t) => t !== "introductory_fragment_mp3")
      .map((t) => FILE_TYPE_LABELS[t] || t);
    const totalSize = Object.values(files)
      .flat()
      .reduce((s, f) => s + (f.size || 0), 0);
    const totalFiles = Object.entries(files)
      .filter(([t]) => t !== "introductory_fragment_mp3")
      .reduce((s, [, list]) => s + list.length, 0);

    return {
      label: `${b.title} ${DIM}— ${b.author}${RESET}`,
      sublabel: types.length
        ? `${types.join(", ")} · ${formatSize(totalSize)} · ${totalFiles} файл.`
        : "",
      checked: true,
      bookId: b.id,
      meta: b,
      files,
    };
  });

  log(`${BOLD}Выберите книги для скачивания:${RESET}\n`);
  const selected = await checkboxSelect(items);

  if (selected.length === 0) {
    log("\nНичего не выбрано");
    return;
  }

  // Выбор формата
  log(`\n${BOLD}Формат скачивания:${RESET}\n`);
  const formatChoice = await menuSelect([
    { label: "Все форматы", value: null },
    { label: "ZIP (MP3)", value: "zip_with_mp3" },
    { label: "MP3 128", value: "standard_quality_mp3" },
    { label: "MP3 64", value: "standard_quality_mp3_64kbps" },
    { label: "M4B", value: "mobile_version_mp4" },
  ]);

  // Скачивание
  const baseDir = config.downloadDir || ".";
  log(`\n${"═".repeat(50)}`);
  log(`${BOLD}Скачивание ${selected.length} книг → ${baseDir}/...${RESET}`);
  log(`${"═".repeat(50)}`);

  let totalOk = 0,
    totalFail = 0;
  for (let i = 0; i < selected.length; i++) {
    const item = selected[i];
    log(`\n${DIM}[${i + 1}/${selected.length}]${RESET}`);

    // Загружаем полные метаданные
    let meta;
    try {
      const raw = await apiFetch(`/arts/${item.bookId}`);
      meta = parseBookMeta(raw, item.bookId);
    } catch (e) {
      log(`${RED}✗${RESET} Ошибка метаданных: ${e.message}`);
      totalFail++;
      continue;
    }

    const files = item.files;
    const { ok, fail } = await downloadBook(meta, files, baseDir, formatChoice);
    totalOk += ok;
    totalFail += fail;

    if (i < selected.length - 1) await sleep(300);
  }

  log(`\n${"═".repeat(50)}`);
  log(
    `${BOLD}Готово!${RESET} ${GREEN}${totalOk} файлов скачано${RESET}${totalFail ? `, ${RED}${totalFail} ошибок${RESET}` : ""}`,
  );
  log(`${"═".repeat(50)}\n`);
}

async function downloadSingleBook() {
  const bookId = await askLine(`${CYAN}ID книги:${RESET} `);
  if (!bookId) return;

  log(`${DIM}Загрузка...${RESET}`);
  const [metaRaw, filesRaw] = await Promise.all([
    apiFetch(`/arts/${bookId}`),
    apiFetch(`/arts/${bookId}/files/grouped`),
  ]);

  const meta = parseBookMeta(metaRaw, bookId);
  const files = parseBookFiles(filesRaw);

  log(`\n${BOLD}${meta.title}${RESET}`);
  log(`${meta.authors.join(", ")}`);
  if (meta.duration) log(`${DIM}${formatDuration(meta.duration)}${RESET}`);
  if (meta.annotation) log(`${DIM}${meta.annotation}${RESET}`);
  log("");

  // Показать форматы
  const availableFormats = [];
  for (const [type, list] of Object.entries(files)) {
    if (type === "introductory_fragment_mp3") continue;
    const ts = list.reduce((s, f) => s + (f.size || 0), 0);
    log(
      `  ${FILE_TYPE_LABELS[type] || type}: ${list.length} файлов, ${formatSize(ts)}`,
    );
    availableFormats.push({
      label: `${FILE_TYPE_LABELS[type] || type} — ${list.length} файлов, ${formatSize(ts)}`,
      value: type,
    });
  }

  if (availableFormats.length === 0) {
    log(`${RED}Нет файлов${RESET}`);
    return;
  }

  log(`\n${BOLD}Формат:${RESET}\n`);
  availableFormats.unshift({ label: "Все форматы", value: null });
  const choice = await menuSelect(availableFormats);

  const baseDir = config.downloadDir || ".";
  await downloadBook(meta, files, baseDir, choice);
}

// ====== CLI ARGS ======
function printUsage() {
  log(`${BOLD}Использование:${RESET}`);
  log(`  node cli.mjs                  — интерактивный режим`);
  log(`  node cli.mjs login            — войти в аккаунт`);
  log(`  node cli.mjs list             — показать библиотеку`);
  log(`  node cli.mjs dl <ID> [ID...]  — скачать книги по ID`);
  log(`  node cli.mjs dl all           — скачать всю библиотеку`);
  log(`  node cli.mjs info <ID>        — показать данные форматов`);
  log("");
}

async function ensureAuth() {
  if (!config.sid) {
    log(`${YELLOW}Необходимо войти в аккаунт${RESET}\n`);
    const ok = await setupConfig();
    if (!ok) process.exit(1);
  }
}

async function cmdList() {
  await ensureAuth();
  const books = await loadLibrary();
  if (books.length === 0) {
    log("Библиотека пуста");
    return;
  }
  for (const b of books) {
    log(`  ${DIM}${b.id}${RESET}  ${b.title} ${DIM}— ${b.author}${RESET}`);
  }
  log(`\n${books.length} книг. Скачать: ${CYAN}node cli.mjs dl <ID>${RESET}`);
}

async function cmdDownload(ids) {
  await ensureAuth();
  const baseDir = config.downloadDir || ".";

  // "dl all" — вся библиотека
  let bookIds = ids;
  if (ids.length === 1 && ids[0] === "all") {
    const books = await loadLibrary();
    bookIds = books.map((b) => b.id);
  }

  log(`\n${"═".repeat(50)}`);
  log(`${BOLD}Скачивание ${bookIds.length} книг → ${baseDir}/${RESET}`);
  log(`${"═".repeat(50)}`);

  let totalOk = 0,
    totalFail = 0;
  for (let i = 0; i < bookIds.length; i++) {
    const bookId = bookIds[i];
    log(`\n${DIM}[${i + 1}/${bookIds.length}]${RESET}`);

    let meta, files;
    try {
      const [metaRaw, filesRaw] = await Promise.all([
        apiFetch(`/arts/${bookId}`),
        apiFetch(`/arts/${bookId}/files/grouped`),
      ]);
      meta = parseBookMeta(metaRaw, bookId);
      files = parseBookFiles(filesRaw);
    } catch (e) {
      log(`${RED}✗${RESET} Книга ${bookId}: ${e.message}`);
      totalFail++;
      continue;
    }

    let result;
    try {
      result = await downloadBook(meta, files, baseDir, null);
    } catch (error) {
      log(`${RED}✗${RESET} ${error.message}`);
      totalFail++;
      continue;
    }
    const { ok, fail } = result;
    totalOk += ok;
    totalFail += fail;
    if (i < bookIds.length - 1) await sleep(300);
  }

  log(`\n${"═".repeat(50)}`);
  log(
    `${BOLD}Готово!${RESET} ${GREEN}${totalOk} файлов скачано${RESET}${totalFail ? `, ${RED}${totalFail} ошибок${RESET}` : ""}`,
  );
  log(`${"═".repeat(50)}\n`);
  return { ok: totalOk, fail: totalFail };
}

// ====== MAIN MENU ======
async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  log(`\n${BOLD}${CYAN}LitRes Audiobook Downloader${RESET}\n`);

  if (cmd === "help" || cmd === "-h" || cmd === "--help") {
    printUsage();
    return;
  }
  Object.assign(config, loadConfig());

  // CLI-режим
  if (cmd === "login") {
    if (!(await setupConfig())) process.exitCode = 1;
    return;
  }
  if (cmd === "list") {
    await cmdList();
    return;
  }
  if (cmd === "info") {
    await ensureAuth();
    const bookId = args[1];
    if (!bookId) {
      log(`${RED}Укажи ID: node cli.mjs info <ID>${RESET}`);
      process.exitCode = 2;
      return;
    }
    const raw = await apiFetch(`/arts/${bookId}/files/grouped`);
    log(JSON.stringify(raw, null, 2));
    return;
  }
  if (cmd === "dl" || cmd === "download") {
    const ids = args.slice(1);
    if (ids.length === 0) {
      log(`${RED}Укажи ID книг: node cli.mjs dl <ID> [ID...]${RESET}`);
      process.exitCode = 2;
      return;
    }
    if ((await cmdDownload(ids)).fail > 0) process.exitCode = 1;
    return;
  }
  if (cmd === "help" || cmd === "-h" || cmd === "--help") {
    printUsage();
    return;
  }

  if (cmd) {
    printUsage();
    process.exitCode = 2;
    return;
  }

  // Интерактивный режим
  if (!config.sid) {
    log(`${YELLOW}Конфиг не настроен${RESET}`);
    const ok = await setupConfig();
    if (!ok) return;
  } else {
    log(`${DIM}Сессия настроена${RESET}`);
    log(`${DIM}Папка: ${config.downloadDir || "."}${RESET}\n`);
  }

  while (true) {
    log(`${BOLD}Действие:${RESET}\n`);
    const action = await menuSelect([
      { label: "Скачать из библиотеки (выбор книг)", value: "library" },
      { label: "Скачать одну книгу по ID", value: "single" },
      { label: "Войти в другой аккаунт / сменить папку", value: "config" },
      { label: "Выход", value: "exit" },
    ]);

    try {
      if (action === "library") await selectAndDownload();
      else if (action === "single") await downloadSingleBook();
      else if (action === "config") await setupConfig();
      else if (action === "exit") break;
    } catch (e) {
      log(`\n${RED}Ошибка: ${e.message}${RESET}\n`);
    }
  }
}

export {
  downloadFile,
  downloadWithRetry,
  parallelPool,
  isFileComplete,
  buildBookPath,
  buildDownloadFilename,
  buildLocalFilename,
  downloadBook,
  safeName,
  loadConfig,
  saveConfig,
  apiFetch,
  retryAfterMs,
  readResponseJson,
};

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(`Ошибка: ${error.message}`);
    process.exitCode = 1;
  });
}
