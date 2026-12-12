import "./power-background.js";
import { db } from "./db.js";
import * as api from "./api.js";
import {
  normalizeBook,
  normalizeFiles,
  buildFilePath,
  selectFiles,
  downloadUrl,
  safeSegment,
  formatFilenameTemplate,
} from "./core.js";
import { DownloadQueue } from "./queue.js";
import { LibrarySync } from "./sync.js";
import { DownloadRouter } from "./download-router.js";
import { getLibraryDirectoryById } from "./local-files.js";
import {
  startFolderDownload,
  inspectFolderDownload,
  discardFolderDownload,
} from "./folder-downloads.js";

const DEFAULTS = {
  folder: "LitRes",
  destination: "downloads",
  layout: "author-series",
  textFormats: ["epub"],
  audioFormat: "mp3-zip",
  concurrency: 3,
  monitoring: false,
  notifications: false,
  intervalHours: 6,
  saveMetadata: true,
  saveCover: true,
  queuePaused: false,
  filenameTemplate: "",
  extractArchives: false,
};
let settings = { ...DEFAULTS };
let account = null;
let connection = { status: "disconnected", error: null };
let authCache = null;
let sessionVersion = 0;
let enrichFlight = null;
let enrichOwner = null;
let backgroundError = null;
let broadcastTimer;
function changed() {
  clearTimeout(broadcastTimer);
  broadcastTimer = setTimeout(() => {
    chrome.runtime.sendMessage({ event: "stateChanged" }).catch(() => {});
    void updateBadge();
  }, 150);
}
async function updateBadge() {
  if (!account) {
    await chrome.action.setBadgeText({ text: "" });
    return;
  }
  const books = await db.all("books", account.id);
  const count = books.filter((b) => b.isNew).length;
  await chrome.action.setBadgeBackgroundColor({ color: "#c7ed87" });
  await chrome.action.setBadgeText({ text: count ? String(count) : "" });
}
const downloadCookie = () =>
  chrome.cookies.get({ url: "https://www.litres.ru", name: "SID" });
function assertCurrentSession(version) {
  if (version !== sessionVersion)
    throw new DOMException(
      "Сессия изменилась. Повторите попытку.",
      "AbortError",
    );
}
async function verifyIdentity() {
  const version = sessionVersion;
  const sid = (await downloadCookie())?.value;
  const identity = await api.getAccount();
  assertCurrentSession(version);
  return { version, identity, sid };
}
function clearSession() {
  sessionVersion++;
  authCache = null;
  return authRules();
}
// Only a cookie checked against the active account may be installed.
async function authRules(verified = null) {
  const version = verified?.version ?? sessionVersion;
  const legacy = await chrome.declarativeNetRequest.getDynamicRules();
  if (legacy.length)
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: legacy.map((rule) => rule.id),
    });
  const rules = await chrome.declarativeNetRequest.getSessionRules();
  if (verified) {
    const cookie = await downloadCookie();
    assertCurrentSession(version);
    if (verified.identity.id !== account?.id || verified.sid !== cookie?.value)
      throw Object.assign(
        new Error("Сессия изменилась. Подключите аккаунт заново."),
        {
          code: "AUTH",
        },
      );
  } else if (version !== sessionVersion) return;
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [...new Set([1001, ...rules.map((rule) => rule.id)])],
    addRules: verified?.sid
      ? [
          {
            id: 1001,
            priority: 1,
            action: {
              type: "modifyHeaders",
              requestHeaders: [
                { header: "Session-Id", operation: "set", value: verified.sid },
                { header: "app-id", operation: "set", value: "115" },
                {
                  header: "client-host",
                  operation: "set",
                  value: "www.litres.ru",
                },
              ],
            },
            condition: {
              urlFilter: "|https://www.litres.ru/download_book/",
              resourceTypes: ["other", "xmlhttprequest", "main_frame"],
            },
          },
        ]
      : [],
  });
  if (verified) {
    assertCurrentSession(version);
    authCache = { id: verified.identity.id, sid: verified.sid, at: Date.now() };
  }
}
async function authorize(expectedId) {
  if (authCache?.id === expectedId && Date.now() - authCache.at < 10000) return;
  const version = sessionVersion;
  try {
    const verified = await verifyIdentity();
    if (verified.identity.id !== expectedId)
      throw Object.assign(
        new Error("Аккаунт ЛитРес изменился. Подключите его заново."),
        { code: "AUTH_MISMATCH" },
      );
    await authRules(verified);
    connection = { status: "connected", error: null };
  } catch (error) {
    assertCurrentSession(version);
    if (error.code === "AUTH" || error.code === "AUTH_MISMATCH") {
      connection = {
        status: error.code === "AUTH" ? "expired" : "account-changed",
        error: error.message,
      };
      settings.queuePaused = true;
      await Promise.all([
        clearSession(),
        chrome.storage.local.set({ settings }),
      ]);
      backgroundError = error.message;
      changed();
    }
    throw error;
  }
}
async function notifyNew(current, ids) {
  if (account?.id !== current.id) return false;
  if (!settings.notifications) return false;
  if (!(await chrome.permissions.contains({ permissions: ["notifications"] })))
    return false;
  await chrome.notifications.create(`dowlit-new-${current.id}`, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/icon128.png"),
    title: "В библиотеке появились новые книги",
    message: `Найдено: ${ids.length}. Откройте dowlit, чтобы выбрать форматы и скачать.`,
    priority: 0,
  });
  return true;
}
const synchronizer = new LibrarySync({
  database: db,
  api,
  normalizeBook,
  changed,
  notify: notifyNew,
});
const downloads = new DownloadRouter({
  database: db,
  downloads: chrome.downloads,
  getRoot: getLibraryDirectoryById,
  start: startFolderDownload,
  inspect: inspectFolderDownload,
  discard: discardFolderDownload,
  getHeaders: async (job) => {
    if (job.asset) return {};
    const cookie = await downloadCookie();
    if (
      !cookie?.value ||
      cookie.value !== authCache?.sid ||
      job.accountId !== authCache.id
    )
      throw new Error("Войдите в ЛитРес, чтобы продолжить загрузку.");
    return {
      "Session-Id": cookie.value,
      "app-id": "115",
      "client-host": "www.litres.ru",
    };
  },
  onChanged: (delta) => {
    void queue.onChanged(delta).catch((error) => {
      backgroundError = error.message;
      changed();
    });
  },
});
const queue = new DownloadQueue({
  database: db,
  downloads,
  getAccount: () => account,
  getSettings: async () => settings,
  authorize,
  changed,
});

async function schedule() {
  const libraryAlarm = await chrome.alarms.get("dowlit-library");
  if (!settings.monitoring && libraryAlarm)
    await chrome.alarms.clear("dowlit-library");
  if (
    settings.monitoring &&
    (!libraryAlarm ||
      libraryAlarm.periodInMinutes !== settings.intervalHours * 60)
  )
    await chrome.alarms.create("dowlit-library", {
      delayInMinutes: 1,
      periodInMinutes: settings.intervalHours * 60,
    });
  if (!(await chrome.alarms.get("dowlit-reconcile")))
    await chrome.alarms.create("dowlit-reconcile", { periodInMinutes: 1 });
}
const ready = (async () => {
  const local = await chrome.storage.local.get(["settings", "activeAccount"]);
  settings = { ...DEFAULTS, ...local.settings };
  if (
    settings.destination === "folder" &&
    !(await db.get("meta", "local-library-root"))
  ) {
    settings.destination = "downloads";
    await chrome.storage.local.set({ settings });
  }
  account = local.activeAccount || null;
  connection = { status: account ? "connected" : "disconnected", error: null };
  if (account) {
    const saved = await db.get("meta", `sync:${account.id}`);
    if (saved) synchronizer.state.lastSuccess = saved.lastSuccess;
  }
  await clearSession();
  await schedule();
  await queue.reconcile();
  await updateBadge();
  if (account)
    void authorize(account.id).catch(async (error) => {
      if (error.name === "AbortError") return;
      backgroundError = error.message;
      if (error.code === "AUTH" || error.code === "AUTH_MISMATCH")
        await pauseAll().catch((pauseError) => {
          backgroundError = `${error.message} ${pauseError.message}`;
        });
      changed();
    });
})().catch((error) => {
  backgroundError = error.message;
});

async function requireAccount() {
  if (!account) throw new Error("Сначала подключите аккаунт ЛитРес");
  return { ...account };
}
async function getDestination(currentSettings = settings, rootId) {
  if (rootId) {
    const handle = await getLibraryDirectoryById(rootId);
    if (!handle)
      throw new Error("Папка отключена. Выберите её на компьютере заново.");
    return { type: "folder", rootId, name: handle.name };
  }
  if (currentSettings.destination !== "folder")
    return {
      type: "downloads",
      name: `Папка загрузок Chrome / ${currentSettings.folder || "LitRes"}`,
    };
  const saved = await db.get("meta", "local-library-root");
  if (!saved?.rootId || !saved.handle)
    throw new Error("Выберите папку библиотеки в шапке перед скачиванием.");
  return {
    type: "folder",
    rootId: saved.rootId,
    name: saved.name || saved.handle.name,
  };
}
const formatFlights = new Map();
function assertPlanOwner(owner) {
  if (account?.id !== owner.id)
    throw Object.assign(new Error("Аккаунт изменился. Повторите выбор книг."), {
      code: "AUTH_MISMATCH",
    });
}
async function loadFormats(ids, { force = false, owner, signal } = {}) {
  owner ||= await requireAccount();
  assertPlanOwner(owner);
  const unique = [...new Set(ids.map(String))];
  const results = [];
  async function loadOne(id) {
    assertPlanOwner(owner);
    const key = `${owner.id}:${id}`;
    const book = await db.get("books", key);
    assertPlanOwner(owner);
    if (!book) return null;
    if (formatFlights.has(key)) return formatFlights.get(key);
    if (!force && book.formatsLoaded) return book;
    const flight = (async () => {
      const [raw, meta] = await Promise.all([
        api.fetchFiles(id, { signal }),
        api.fetchBook(id, { signal }),
      ]);
      assertPlanOwner(owner);
      const latest = await db.get("books", key);
      assertPlanOwner(owner);
      if (!latest) return null;
      const files = normalizeFiles(raw);
      const normalized = normalizeBook(meta, latest);
      const result = {
        ...normalized,
        ...Object.fromEntries(
          [
            "id",
            "key",
            "accountId",
            "firstSeenAt",
            "lastSeenAt",
            "isNew",
            "favorite",
            "available",
          ].map((field) => [field, latest[field]]),
        ),
        files,
        formats: [
          ...new Set(
            files.filter((file) => !file.fragment).map((file) => file.format),
          ),
        ],
        formatsLoaded: true,
        formatsError: null,
        formatsUpdatedAt: Date.now(),
      };
      await db.put("books", result);
      assertPlanOwner(owner);
      return result;
    })();
    formatFlights.set(key, flight);
    try {
      return await flight;
    } finally {
      if (formatFlights.get(key) === flight) formatFlights.delete(key);
    }
  }
  for (let offset = 0; offset < unique.length; offset += 3) {
    assertPlanOwner(owner);
    results.push(
      ...(await Promise.all(unique.slice(offset, offset + 3).map(loadOne))),
    );
    changed();
  }
  return results;
}

function enrichLibrary() {
  if (!account) return Promise.resolve();
  const owner = account?.id;
  if (enrichFlight && enrichOwner === owner) return enrichFlight;
  enrichOwner = owner;
  const flight = (async () => {
    const books = (await db.all("books", owner)).filter(
      (b) => !b.formatsLoaded && b.available !== false,
    );
    for (const book of books) {
      if (account?.id !== owner) break;
      try {
        await loadFormats([book.id]);
      } catch (error) {
        if (error.code === "AUTH" || account?.id !== owner) break;
        const current = await db.get("books", book.key);
        if (current)
          await db.put("books", { ...current, formatsError: error.message });
      }
    }
  })().finally(() => {
    if (enrichFlight === flight) {
      enrichFlight = null;
      enrichOwner = null;
    }
    changed();
  });
  enrichFlight = flight;
  return flight;
}
function startSync() {
  const owner = account;
  const version = sessionVersion;
  if (!owner) throw new Error("Сначала подключите аккаунт ЛитРес");
  void synchronizer
    .run(owner)
    .then(() => {
      if (account?.id === owner.id) void enrichLibrary();
    })
    .catch((error) => {
      if (version !== sessionVersion || account?.id !== owner.id) return;
      backgroundError = error.message;
      if (error.code === "AUTH" || error.code === "AUTH_MISMATCH") {
        connection = {
          status:
            error.code === "AUTH_MISMATCH" ? "account-changed" : "expired",
          error: error.message,
        };
        void clearSession();
        void pauseAll();
      }
      changed();
    });
  return { started: true };
}
async function getState() {
  await queue.progress();
  let destination;
  try {
    destination = await getDestination();
  } catch (error) {
    destination = {
      type: settings.destination,
      name: "Папка не выбрана",
      error: error.message,
    };
  }
  const destinations = (
    await (db.prefix ? db.prefix("meta", "library-root:") : db.all("meta"))
  )
    .filter((row) => row.key.startsWith("library-root:") && row.rootId)
    .map((row) => ({ rootId: row.rootId, name: row.name }));
  const owner = account ? { ...account } : null;
  const [books, jobs, files] = owner
    ? await Promise.all([
        db.all("books", owner.id),
        db.all("jobs", owner.id),
        db.all("files", owner.id),
      ])
    : [[], [], []];
  if (account?.id !== owner?.id) return getState();
  const fileMap = new Map(files.map((file) => [file.key, file]));
  const targetFiles = files.filter((file) =>
    destination.type === "folder"
      ? file.localRootId === destination.rootId
      : !String(file.downloadId || "").startsWith("folder:"),
  );
  const targetMap = new Map(
    targetFiles.map((file) => [`${file.bookId}:${file.fileKey}`, file]),
  );
  const view = books.map((book) => {
    const selected = selectFiles(book, settings);
    const records = selected
      .map((file) => targetMap.get(`${book.id}:${file.key}`))
      .filter(Boolean);
    const saved = records.filter(
      (file) => file.state === "completed" && file.presence === "present",
    ).length;
    const missing = records.filter(
      (file) => file.presence === "missing",
    ).length;
    const unknown = records.filter(
      (file) => file.presence === "unknown",
    ).length;
    const bookJobs = jobs.filter(
      (job) =>
        job.bookId === book.id &&
        !job.asset &&
        (destination.type === "folder"
          ? job.folderRootId === destination.rootId
          : !job.folderRootId),
    );
    let status = "pending";
    if (selected.length && saved === selected.length) status = "downloaded";
    else if (bookJobs.some((job) => job.status === "failed")) status = "failed";
    else if (missing) status = "missing";
    else if (saved) status = "partial";
    else if (unknown) status = "unknown";
    else if (book.isNew) status = "new";
    return {
      ...book,
      status,
      downloadedFiles: saved,
      totalFiles: selected.length,
      missingFiles: missing,
      downloadedFormats: [
        ...new Set(
          targetFiles
            .filter(
              (file) =>
                file.bookId === book.id &&
                file.presence === "present" &&
                !file.asset,
            )
            .map((file) => file.format),
        ),
      ],
      active: bookJobs.some((job) =>
        ["queued", "starting", "downloading", "paused"].includes(job.status),
      ),
    };
  });
  return {
    account: owner,
    connection,
    books: view,
    jobs: jobs
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((job) => {
        const file = fileMap.get(job.id);
        return file?.localPath
          ? { ...job, localPath: file.localPath, localRootId: file.localRootId }
          : job;
      }),
    settings,
    destination,
    destinations,
    sync: {
      ...synchronizer.state,
      enriching: !!enrichFlight,
      error: synchronizer.state.error || backgroundError,
    },
    stats: {
      total: view.filter((b) => b.available !== false).length,
      downloaded: view.filter((b) => b.status === "downloaded").length,
      new: view.filter((b) => b.isNew).length,
      active: jobs.filter((j) =>
        ["queued", "starting", "downloading"].includes(j.status),
      ).length,
      failed: jobs.filter((j) => j.status === "failed").length,
    },
    version: "1.6.0",
  };
}
let nextPlanCleanupAt = 0;
const PLAN_TTL = 30 * 60 * 1000;
async function planDownload(
  bookIds,
  overrides = {},
  { refreshFormats = false, destinationRootId } = {},
) {
  const owner = await requireAccount();
  if (!Array.isArray(bookIds)) throw new Error("Выберите книги для скачивания");
  const ids = [...new Set(bookIds.map(String))];
  if (!ids.length || ids.length > 10000)
    throw new Error("Выберите книги для скачивания");
  const selectedSettings = { ...settings, ...overrides };
  if (destinationRootId !== undefined) {
    if (typeof destinationRootId !== "string")
      throw new Error("Некорректная папка скачивания.");
    selectedSettings.destination = destinationRootId ? "folder" : "downloads";
  }
  const destination = await getDestination(selectedSettings, destinationRootId);
  assertPlanOwner(owner);
  await queue.checkFiles({
    bookIds: ids,
    rootId: destination.type === "folder" ? destination.rootId : undefined,
  });
  assertPlanOwner(owner);
  const [bookRows, savedRows, jobRows] = await Promise.all([
    db.all("books", owner.id),
    db.all("files", owner.id),
    db.all("jobs", owner.id),
  ]);
  assertPlanOwner(owner);
  const books = new Map(bookRows.map((book) => [String(book.id), book]));
  const savedFiles = new Map(savedRows.map((file) => [file.key, file]));
  const localIndex = destination.rootId
    ? await db.get("meta", "audio-index:" + destination.rootId)
    : null;
  const imported = new Map();
  for (const row of localIndex?.files || []) {
    if (!row.fileKey || !ids.includes(String(row.bookId))) continue;
    const key = JSON.stringify([String(row.bookId), row.fileKey]);
    // An ambiguous match must not suppress a backup.
    imported.set(key, imported.has(key) ? null : row);
  }
  const jobs = new Map(jobRows.map((job) => [job.id, job]));
  const files = [],
    unavailable = [];
  let skipped = 0;
  const pendingStatuses = new Set([
    "queued",
    "starting",
    "downloading",
    "paused",
  ]);
  const identityAtRoot = (bookId, fileKey, rootId = "") =>
    JSON.stringify([String(bookId), fileKey, rootId]);
  const presentAtRoot = new Map(
    savedRows
      .filter(
        (file) =>
          file.state === "completed" &&
          file.presence === "present" &&
          file.localRootId,
      )
      .map((file) => [
        identityAtRoot(file.bookId, file.fileKey, file.localRootId),
        file,
      ]),
  );
  const activeAtRoot = new Map(
    jobRows
      .filter((job) => pendingStatuses.has(job.status))
      .map((job) => [
        identityAtRoot(job.bookId, job.fileKey, job.folderRootId),
        job,
      ]),
  );
  async function addFile(
    book,
    file,
    { url, asset = false, size = file.size || 0 } = {},
  ) {
    const baseKey = `${owner.id}:${book.id}:${file.key}`;
    const rootId = destination.type === "folder" ? destination.rootId : "";
    const key = rootId ? `${baseKey}:folder:${rootId}` : baseKey;
    const saved = savedFiles.get(key);
    const active = jobs.get(key);
    const present =
      (saved?.state === "completed" &&
        saved.presence === "present" &&
        (!rootId || saved.localRootId === rootId)) ||
      (rootId && presentAtRoot.has(identityAtRoot(book.id, file.key, rootId)));
    const pending =
      (pendingStatuses.has(active?.status) &&
        (active.folderRootId || "") === rootId) ||
      activeAtRoot.has(identityAtRoot(book.id, file.key, rootId));
    if (present || pending) {
      skipped++;
      return;
    }
    const candidate = imported.get(JSON.stringify([String(book.id), file.key]));
    if (
      !saved &&
      candidate &&
      candidate.size > 0 &&
      (asset || !size || candidate.size === size) &&
      candidate.format === file.format
    ) {
      const record = {
        key,
        accountId: owner.id,
        bookId: book.id,
        fileKey: file.key,
        filename: file.filename,
        format: file.format,
        asset,
        size: candidate.size,
        expectedSize: size,
        path: candidate.path,
        state: "completed",
        presence: "present",
        presenceSource: "filesystem",
        localRootId: rootId,
        localPath: candidate.path,
        localRoot: destination.name,
        localSize: candidate.size,
        downloadId: "folder:imported",
        checkedAt: new Date().toISOString(),
      };
      if ((await downloads.checkFilePresence(record)) === "present") {
        assertPlanOwner(owner);
        await db.put("files", record);
        skipped++;
        return;
      }
    }
    const extract =
      !asset &&
      !!selectedSettings.extractArchives &&
      /\.zip$/i.test(file.filename);
    files.push({
      id: key,
      accountId: owner.id,
      bookId: book.id,
      bookTitle: book.title,
      fileKey: file.key,
      filename: file.filename,
      format: file.format,
      size:
        Number.isFinite(Number(size)) && Number(size) > 0 ? Number(size) : 0,
      path: buildFilePath(book, file, {
        ...selectedSettings,
        destination: destination.type,
      }),
      url: url || downloadUrl(book.id, file),
      ...(asset ? { asset: true } : {}),
      ...(destination.type === "folder"
        ? { folderRootId: destination.rootId, folderRootName: destination.name }
        : {}),
      extractArchives: extract,
      postprocess: extract ? { status: "pending" } : null,
    });
  }
  for (let offset = 0; offset < ids.length; offset += 3) {
    assertPlanOwner(owner);
    const resolved = await Promise.all(
      ids.slice(offset, offset + 3).map(async (id) => {
        const book = books.get(id);
        if (!book || book.available === false)
          return {
            id,
            book,
            error: book
              ? "Книга больше не доступна в библиотеке ЛитРес"
              : "Книга отсутствует в библиотеке",
          };
        try {
          const [updated] = await loadFormats([id], {
            force: refreshFormats,
            owner,
          });
          assertPlanOwner(owner);
          return { id, book: updated || book };
        } catch (error) {
          assertPlanOwner(owner);
          if (
            ["AUTH", "AUTH_MISMATCH"].includes(error.code) ||
            error.name === "AbortError"
          )
            throw error;
          return { id, book, error: error.message };
        }
      }),
    );
    assertPlanOwner(owner);
    for (const result of resolved) {
      const { id, book, error } = result;
      if (error) {
        unavailable.push({
          id,
          title: book?.title || `Книга ${id}`,
          reason: error,
        });
        continue;
      }
      const selected = selectFiles(book, selectedSettings);
      if (!selected.length)
        unavailable.push({
          id,
          title: book.title,
          reason:
            "Выбранного формата нет. Откройте книгу и выберите доступный формат.",
        });
      for (const file of selected) await addFile(book, file);
      // Assets are independent of content progress: a repeated backup repairs them too.
      if (selectedSettings.saveMetadata) {
        const data = JSON.stringify(
          {
            schemaVersion: 1,
            id: book.id,
            title: book.title,
            authors: book.authors,
            narrators: book.narrators,
            series: book.series,
            genres: book.genres,
            annotation: book.annotation,
            year: book.year,
            duration: book.duration,
            language: book.language,
            files: (book.files || []).map((file) =>
              Object.fromEntries(
                [
                  "key",
                  "id",
                  "fileType",
                  "extension",
                  "filename",
                  "format",
                  "label",
                  "kind",
                  "size",
                  "fragment",
                  "track",
                ]
                  .filter((key) => file[key] !== undefined)
                  .map((key) => [key, file[key]]),
              ),
            ),
            savedAt: new Date().toISOString(),
          },
          null,
          2,
        );
        const bytes = new TextEncoder().encode(data);
        const url = `data:application/json;base64,${btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))}`;
        await addFile(
          book,
          { key: "metadata", filename: "book.json", format: "metadata" },
          { url, asset: true, size: bytes.length },
        );
      }
      if (selectedSettings.saveCover && book.cover) {
        let cover;
        try {
          cover = new URL(book.cover);
        } catch {
          /* A malformed optional cover must not block book files. */
        }
        if (
          cover?.protocol === "https:" &&
          !cover.username &&
          !cover.password &&
          (cover.hostname === "litres.ru" ||
            cover.hostname.endsWith(".litres.ru"))
        ) {
          // Cover image paths need no account or session query parameters.
          for (const key of [...cover.searchParams.keys()])
            if (
              /^(sid|session[-_]?id|access[-_]?token|token|authorization)$/i.test(
                key,
              )
            )
              cover.searchParams.delete(key);
          await addFile(
            book,
            { key: "cover", filename: "cover.jpg", format: "cover" },
            { url: cover.href, asset: true },
          );
        }
      }
    }
  }
  assertPlanOwner(owner);
  if (
    new Set(files.map((file) => file.path.toLocaleLowerCase("en"))).size !==
    files.length
  )
    throw new Error(
      "Маска создаёт одинаковые имена файлов. Добавьте {track:03}, {filename} или {fileId}.",
    );
  const timestamp = Date.now();
  if (timestamp >= nextPlanCleanupAt) {
    nextPlanCleanupAt = timestamp + 10 * 60 * 1000;
    for (const record of await db.all("meta"))
      if (record.key.startsWith("plan:") && record.expiresAt <= timestamp)
        await db.delete("meta", record.key);
  }
  assertPlanOwner(owner);
  const planId = crypto.randomUUID();
  const plan = {
    planId,
    accountId: owner.id,
    bookIds: ids,
    files,
    skipped,
    unavailable,
    totalBytes: files.reduce((sum, file) => sum + file.size, 0),
    unknownSizeCount: files.filter((file) => !file.size).length,
    destination,
    createdAt: timestamp,
    expiresAt: timestamp + PLAN_TTL,
  };
  await db.put("meta", { key: `plan:${planId}`, ...plan });
  assertPlanOwner(owner);
  return plan;
}
async function rememberDestination(destination) {
  const key = "local-library-root";
  const { rootId, type } = destination;
  const previous = rootId && (await db.get("meta", key));
  if (rootId) {
    const folder = await db.get("meta", "library-root:" + rootId);
    if (!folder?.handle) throw new Error("Папка больше не подключена.");
    await db.put("meta", { ...folder, key });
  }
  try {
    await chrome.storage.local.set({
      settings: { ...settings, destination: type },
    });
    settings.destination = type;
  } catch (error) {
    if (rootId && (await db.get("meta", key))?.rootId === rootId) {
      if (previous) await db.put("meta", previous);
      else await db.delete("meta", key);
    }
    throw error;
  }
}
async function enqueue(bookIds, overrides, planId, makeDefault = false) {
  const owner = await requireAccount();
  let plan;
  if (planId) {
    if (typeof planId !== "string" || planId.length > 100)
      throw new Error("Некорректный план скачивания");
    plan = await db.get("meta", `plan:${planId}`);
    assertPlanOwner(owner);
    if (!plan || plan.accountId !== owner.id)
      throw new Error(
        "План скачивания не найден для текущего аккаунта. Проверьте файлы заново.",
      );
    if (plan.expiresAt <= Date.now())
      throw new Error("План скачивания устарел. Проверьте файлы заново.");
  } else {
    plan = await planDownload(bookIds, overrides);
    assertPlanOwner(owner);
  }
  // A reviewed snapshot is immutable: no metadata requests or new file selection here.
  if (plan.destination?.rootId) {
    await getDestination(settings, plan.destination.rootId);
    assertPlanOwner(owner);
  }
  const result = await queue.enqueue(plan.files);
  assertPlanOwner(owner);
  // Apply only the destination in the accepted plan, never a later UI selection.
  if (planId && makeDefault) {
    try {
      await rememberDestination(plan.destination);
    } catch (error) {
      result.defaultError =
        "Очередь принята, но папку по умолчанию сохранить не удалось. " +
        error.message;
    }
  }
  for (const id of plan.bookIds) {
    const book = await db.get("books", `${owner.id}:${id}`);
    assertPlanOwner(owner);
    if (book) await db.put("books", { ...book, isNew: false });
  }
  changed();
  return {
    ...result,
    skipped: result.skipped + plan.skipped,
    unavailable: plan.unavailable,
  };
}

function cleanSettings(input) {
  const result = { ...settings };
  if (input.destination !== undefined) {
    if (!["folder", "downloads"].includes(input.destination))
      throw new Error("Неизвестное место сохранения.");
    result.destination = input.destination;
  }
  if (input.filenameTemplate !== undefined) {
    const template = String(input.filenameTemplate).trim();
    if (template)
      formatFilenameTemplate(
        { id: "123", title: "Название", authors: ["Автор"], files: [] },
        { id: "456", filename: "001.epub", extension: "epub", format: "epub" },
        template,
      );
    result.filenameTemplate = template;
  }
  if (input.folder !== undefined) {
    const parts = String(input.folder)
      .split(/[\\/]+/)
      .filter(Boolean);
    if (
      !parts.length ||
      parts.some((p) => p === "." || p === "..") ||
      parts.length > 5
    )
      throw new Error("Укажите подпапку внутри «Загрузок», например LitRes");
    result.folder = parts.map((p) => safeSegment(p, 60)).join("/");
  }
  if (input.layout !== undefined) {
    if (!["author-series", "author-title", "flat"].includes(input.layout))
      throw new Error("Неизвестная структура папок");
    result.layout = input.layout;
  }
  if (input.textFormats !== undefined) {
    if (
      !Array.isArray(input.textFormats) ||
      !input.textFormats.length ||
      input.textFormats.some(
        (f) =>
          ![
            "epub",
            "fb2.zip",
            "txt",
            "txt.zip",
            "rtf.zip",
            "a6.pdf",
            "a4.pdf",
            "pdf",
            "mobi.prc",
            "fb3",
            "ios.epub",
          ].includes(f),
      )
    )
      throw new Error("Выберите поддерживаемый текстовый формат");
    result.textFormats = [...new Set(input.textFormats)];
  }
  if (input.audioFormat !== undefined) {
    if (!["mp3-128", "mp3-64", "mp3-zip", "m4b"].includes(input.audioFormat))
      throw new Error("Выберите аудиоформат");
    result.audioFormat = input.audioFormat;
  }
  if (input.concurrency !== undefined)
    result.concurrency = Math.max(
      1,
      Math.min(6, Math.floor(Number(input.concurrency) || 3)),
    );
  if (input.intervalHours !== undefined)
    result.intervalHours = Math.max(
      1,
      Math.min(168, Number(input.intervalHours) || 6),
    );
  for (const key of [
    "monitoring",
    "notifications",
    "saveMetadata",
    "saveCover",
    "queuePaused",
    "extractArchives",
  ])
    if (input[key] !== undefined) result[key] = !!input[key];
  return result;
}
async function exportCatalog() {
  const accounts = await db.all("accounts");
  const books = await db.all("books");
  const files = await db.all("files");
  // These objects may predate the current schema. Never spread entire rows
  // into a portable export (URLs, host paths and session data stay private).
  const project = (row, names) =>
    Object.fromEntries(
      names
        .filter((name) => Object.hasOwn(row, name))
        .map((name) => [name, row[name]]),
    );
  const projectFile = (row, fields) => {
    const item = project(row, fields);
    if (typeof item.filename === "string")
      item.filename = item.filename.split(/[?#]/, 1)[0].split(/[\\/]/).at(-1);
    else delete item.filename;
    return item;
  };
  const bookFields = [
    "key",
    "accountId",
    "id",
    "title",
    "authors",
    "narrators",
    "genres",
    "kind",
    "duration",
    "pages",
    "rating",
    "year",
    "addedAt",
    "favorite",
    "isNew",
    "available",
    "formats",
    "formatsLoaded",
    "imported",
  ];
  const formatFields = [
    "id",
    "key",
    "fileType",
    "format",
    "label",
    "filename",
    "size",
    "kind",
    "fragment",
    "extension",
  ];
  const fileFields = [
    "key",
    "accountId",
    "bookId",
    "fileKey",
    "format",
    "filename",
    "size",
    "expectedSize",
    "state",
    "presence",
    "presenceSource",
    "checkedAt",
    "completedAt",
    "asset",
    "imported",
  ];
  const relative = (path) =>
    typeof path === "string" &&
    path &&
    !/^(?:[a-z][\w+.-]*:|[/\\])/i.test(path) &&
    !path.split(/[\\/]/).includes("..");
  return {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    accounts: accounts.map((row) =>
      project(row, ["id", "label", "lastConnectedAt"]),
    ),
    books: books.map((book) => ({
      ...project(book, bookFields),
      series: (book.series || []).map((item) =>
        project(item, ["name", "order"]),
      ),
      files: (book.files || []).map((file) => projectFile(file, formatFields)),
    })),
    files: files.map((file) => {
      const item = projectFile(file, fileFields);
      for (const field of ["path", "localPath"])
        if (relative(file[field])) item[field] = file[field];
      return item;
    }),
  };
}
async function importCatalog(catalog) {
  if (
    !catalog ||
    catalog.schemaVersion !== 1 ||
    !Array.isArray(catalog.books) ||
    !Array.isArray(catalog.files) ||
    catalog.books.length > 20000 ||
    catalog.files.length > 200000
  )
    throw new Error("Это не поддерживаемый экспорт каталога dowlit");
  const importedBooks = [];
  const importedFiles = [];
  for (const entry of catalog.books) {
    if (
      !/^\d+$/.test(String(entry.id)) ||
      !/^\d+$/.test(String(entry.accountId))
    )
      throw new Error("Некорректные идентификаторы в каталоге");
    const key = `${entry.accountId}:${entry.id}`;
    if (await db.get("books", key)) continue;
    const safe = normalizeBook({
      id: String(entry.id),
      title: String(entry.title || "Книга"),
      persons: (entry.authors || []).map((full_name) => ({
        role: "author",
        full_name,
      })),
    });
    importedBooks.push({
      ...safe,
      key,
      accountId: String(entry.accountId),
      favorite: !!entry.favorite,
      isNew: false,
      formatsLoaded: false,
      imported: true,
      available: false,
    });
  }
  for (const entry of catalog.files) {
    if (
      !/^\d+$/.test(String(entry.bookId)) ||
      !/^\d+$/.test(String(entry.accountId)) ||
      typeof entry.fileKey !== "string" ||
      entry.fileKey.length > 300
    )
      throw new Error("Некорректная запись файла");
    const key = `${entry.accountId}:${entry.bookId}:${entry.fileKey}`;
    if (await db.get("files", key)) continue;
    importedFiles.push({
      key,
      accountId: String(entry.accountId),
      bookId: String(entry.bookId),
      fileKey: entry.fileKey,
      format: String(entry.format || ""),
      filename: String(entry.filename || ""),
      size: Number(entry.size) || 0,
      state: "completed",
      presence: "unknown",
      completedAt: entry.completedAt || null,
      imported: true,
      asset: !!entry.asset,
    });
  }
  await db.putMany("books", importedBooks);
  await db.putMany("files", importedFiles);
  changed();
  return { books: importedBooks.length, files: importedFiles.length };
}
async function openLibrary(hash = "") {
  const url = chrome.runtime.getURL("src/cabinet.html");
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find((tab) => tab.url?.startsWith(url));
  if (existing) {
    const target = url + hash;
    await chrome.tabs.update(existing.id, {
      active: true,
      ...(hash && existing.url !== target ? { url: target } : {}),
    });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else await chrome.tabs.create({ url: url + hash });
}
async function dispatch(request) {
  await ready;
  if (request.action === "unlinkFolder") {
    const { rootId } = request;
    if (typeof rootId !== "string" || !rootId)
      throw new Error("Выберите папку для отключения.");
    const exclusive = (name, fn) =>
      navigator.locks.request(name, { ifAvailable: true }, (lock) => {
        if (!lock)
          throw new Error(
            "Сейчас Dowlit работает с файлами. Повторите отключение после завершения операции.",
          );
        return fn();
      });
    return exclusive("dowlit-registry", () =>
      exclusive("dowlit-files:" + rootId, () =>
        queue.serial(async () => {
          const { active } = await db.unlinkFolder(rootId);
          if (active && settings.destination === "folder") {
            settings.destination = "downloads";
            await chrome.storage.local.set({ settings });
          }
          chrome.runtime
            .sendMessage({ event: "folderUnlinked", rootId })
            .catch(() => {});
          changed();
          return { active };
        }),
      ),
    );
  }
  if (
    globalThis.navigator?.locks &&
    [
      "previewDownload",
      "enqueue",
      "recordLocalScan",
      "localFilesChanged",
      "checkFiles",
      "updateSettings",
      "importCatalog",
    ].includes(request.action)
  )
    return navigator.locks.request("dowlit-registry", { mode: "shared" }, () =>
      handleRequest(request),
    );
  return handleRequest(request);
}
async function handleRequest(request) {
  const action = request.action;
  if (action === "getState") return getState();
  if (action === "openLibrary") return openLibrary(request.hash || "");
  if (action === "connect") {
    await clearSession();
    let verified;
    try {
      verified = await verifyIdentity();
    } catch (error) {
      connection = {
        status: account ? "expired" : "disconnected",
        error: error.message,
      };
      changed();
      throw error;
    }
    const { identity } = verified;
    if (account?.id !== identity.id) {
      synchronizer.cancel();
      if (account) await pauseAll();
      settings.queuePaused = false;
      await chrome.storage.local.set({ settings });
    }
    assertCurrentSession(verified.version);
    account = identity;
    backgroundError = null;
    connection = { status: "connected", error: null };
    await db.put("accounts", {
      ...identity,
      lastConnectedAt: new Date().toISOString(),
    });
    await chrome.storage.local.set({ activeAccount: account });
    await authRules(verified);
    startSync();
    changed();
    return { account };
  }
  if (action === "disconnect") {
    synchronizer.cancel();
    await pauseAll();
    account = null;
    connection = { status: "disconnected", error: null };
    backgroundError = null;
    await chrome.storage.local.remove("activeAccount");
    await clearSession();
    changed();
    return {};
  }
  if (action === "syncLibrary") {
    backgroundError = null;
    return startSync();
  }
  if (action === "enrichLibrary") {
    void enrichLibrary();
    return { started: true };
  }
  if (action === "loadFormats") {
    await loadFormats(request.bookIds || [], {
      force: !!request.refreshFormats,
    });
    return getState();
  }
  if (action === "previewDownload") {
    if (!Array.isArray(request.bookIds) || request.bookIds.length > 3)
      throw new Error("Подготавливайте бэкап пакетами не более трёх книг.");
    return planDownload(request.bookIds || [], request.overrides, {
      refreshFormats: !!request.refreshFormats,
      destinationRootId: request.destinationRootId,
    });
  }
  if (action === "enqueue")
    return enqueue(
      request.bookIds || [],
      request.overrides,
      request.planId,
      request.makeDefault === true,
    );
  if (["cancelJob", "retryJob", "pauseJob", "resumeJob"].includes(action)) {
    await queue.control(request.id, action.replace("Job", ""));
    return {};
  }
  if (action === "pauseAll") return pauseAll();
  if (action === "resumeAll") {
    settings.queuePaused = false;
    await chrome.storage.local.set({ settings });
    for (const job of await db.all("jobs", (await requireAccount()).id))
      if (job.status === "paused") await queue.control(job.id, "resume");
    void queue.pump();
    return {};
  }
  if (action === "cancelAll" || action === "retryFailed") {
    for (const job of await db.all("jobs", (await requireAccount()).id)) {
      if (
        action === "cancelAll" &&
        ["queued", "starting", "downloading", "paused"].includes(job.status)
      )
        await queue.control(job.id, "cancel");
      if (action === "retryFailed" && job.status === "failed")
        await queue.control(job.id, "retry");
    }
    return {};
  }
  if (action === "updateSettings") {
    const next = cleanSettings(request.settings || {});
    if (next.destination === "folder") await getDestination(next);
    if (
      next.notifications &&
      !(await chrome.permissions.contains({ permissions: ["notifications"] }))
    )
      throw new Error("Разрешите уведомления в Chrome");
    settings = next;
    await chrome.storage.local.set({ settings });
    await schedule();
    changed();
    return settings;
  }
  if (action === "markSeen") {
    const current = await requireAccount();
    const ids = new Set((request.bookIds || []).map(String));
    for (const id of ids) {
      const book = await db.get("books", `${current.id}:${id}`);
      if (book) await db.put("books", { ...book, isNew: false });
    }
    const scan = await db.get("meta", `sync:${current.id}`);
    if (scan)
      await db.put("meta", {
        ...scan,
        pendingNotificationIds: (scan.pendingNotificationIds || []).filter(
          (id) => !ids.has(id),
        ),
      });
    changed();
    return {};
  }
  if (action === "toggleFavorite") {
    const book = await db.get(
      "books",
      `${(await requireAccount()).id}:${request.bookId}`,
    );
    if (book) await db.put("books", { ...book, favorite: !book.favorite });
    changed();
    return {};
  }
  if (action === "checkFiles") {
    await queue.checkFiles();
    return getState();
  }
  if (action === "showFile") {
    const job = await queue.ensureOwned(request.jobId);
    if (job.folderRootId) {
      await chrome.tabs.create({
        url: chrome.runtime.getURL(
          `src/local.html?root=${encodeURIComponent(job.folderRootId)}&file=${encodeURIComponent(job.actualFilename || job.path)}`,
        ),
      });
      return {};
    }
    if (job.downloadId == null)
      throw new Error("Chrome не сохранил ссылку на этот файл");
    await chrome.downloads.show(job.downloadId);
    return {};
  }
  if (action === "openDownloads") {
    await chrome.downloads.showDefaultFolder();
    return {};
  }
  if (action === "exportCatalog") return exportCatalog();
  if (action === "importCatalog") return importCatalog(request.catalog);
  if (action === "getLocalCatalog") {
    const root = await db.get("meta", "local-library-root");
    return (
      (await db.get("meta", `local-index:${root?.rootId}`)) || { files: [] }
    );
  }
  if (action === "recordLocalScan")
    return recordLocalScan(request.files || [], request.rootId);
  if (action === "localFilesChanged") {
    const activeRoot = await db.get("meta", "local-library-root");
    const root =
      request.rootId === activeRoot?.rootId
        ? activeRoot
        : await db.get("meta", `library-root:${request.rootId}`);
    if (!request.rootId || request.rootId !== root?.rootId)
      throw new Error(
        "Подключённая папка изменилась. Обновите локальную библиотеку.",
      );
    if (request.renames?.length) {
      const destinations = new Map(
        request.renames.map((pair) => [pair.from, pair.to]),
      );
      const changedFiles = (await db.all("files")).filter(
        (file) =>
          file.localRootId === root.rootId && destinations.has(file.localPath),
      );
      if (changedFiles.length)
        await db.putMany(
          "files",
          changedFiles.map((file) => ({
            ...file,
            localPath: destinations.get(file.localPath),
            presence: "present",
            presenceSource: "filesystem",
            checkedAt: new Date().toISOString(),
          })),
        );
    }
    if (request.files) return recordLocalScan(request.files, request.rootId);
    changed();
    return {};
  }
  if (action === "claimProcessing")
    return queue.serial(async () => {
      const job = await queue.ensureOwned(request.id);
      if (
        job.status !== "completed" ||
        !job.extractArchives ||
        job.postprocess?.status === "completed" ||
        job.postprocess?.status === "failed"
      )
        return { claimed: false };
      if (
        job.postprocess?.status === "processing" &&
        job.postprocess.leaseUntil > Date.now() &&
        !request.reclaimAbandoned
      )
        return { claimed: false };
      const token = crypto.randomUUID();
      await queue.write({
        ...job,
        postprocess: {
          status: "processing",
          leaseUntil: Date.now() + 600000,
          token,
        },
      });
      const file = await db.get("files", job.id);
      return {
        claimed: true,
        job: file?.localPath
          ? { ...job, localPath: file.localPath, localRootId: file.localRootId }
          : job,
        token,
      };
    });
  if (action === "finishProcessing")
    return queue.serial(async () => {
      // A local operation already authorized by its lease may finish after logout.
      const job = await db.get("jobs", request.id);
      if (!request.token || job?.postprocess?.token !== request.token)
        return { ignored: true };
      await queue.write({
        ...job,
        postprocess: {
          status: request.cancelled
            ? "pending"
            : request.error
              ? "failed"
              : "completed",
          error: request.cancelled ? null : request.error || null,
          files: request.files || [],
          finishedAt: new Date().toISOString(),
        },
      });
      return {};
    });
  if (action === "retryProcessing") {
    await queue.serial(async () => {
      const job = await queue.ensureOwned(request.id);
      if (job.status !== "completed" || !job.extractArchives)
        throw new Error("Сначала дождитесь загрузки архива");
      if (
        job.postprocess?.status === "processing" &&
        job.postprocess.leaseUntil > Date.now()
      )
        throw new Error("Архив уже распаковывается");
      await queue.write({ ...job, postprocess: { status: "pending" } });
    });
    return {};
  }
  throw new Error("Неизвестная команда");
}
async function recordLocalScan(input, rootId) {
  if (!Array.isArray(input) || input.length > 50000)
    throw new Error("Слишком много файлов для одного каталога");
  const files = input.map((row) => ({
    localId: String(row.localId || ""),
    addedAt: Number(row.addedAt) || 0,
    fingerprint: String(row.fingerprint || ""),
    duplicateOf: row.duplicateOf ? String(row.duplicateOf) : null,
    path: String(row.path || ""),
    name: String(row.name || ""),
    size: Math.max(0, Number(row.size) || 0),
    lastModified: Number(row.lastModified) || 0,
    bookId: /^\d+$/.test(String(row.bookId)) ? String(row.bookId) : null,
    title: String(row.title || ""),
    author: String(row.author || ""),
    narrator: String(row.narrator || ""),
    series: String(row.series || ""),
    seriesIndex: String(row.seriesIndex || ""),
    kind: String(row.kind || "other"),
    extension: String(row.extension || ""),
  }));
  if (
    files.some(
      (file) =>
        !file.path ||
        file.path.startsWith("/") ||
        file.path.split(/[\\/]/).some((p) => p === ".." || p === ".") ||
        file.path.includes("\0"),
    )
  )
    throw new Error("Некорректный относительный путь в каталоге");
  const activeRoot = await db.get("meta", "local-library-root");
  const root =
    rootId === activeRoot?.rootId
      ? activeRoot
      : await db.get("meta", `library-root:${rootId}`);
  if (!rootId || rootId !== root?.rootId)
    throw new Error(
      "Подключённая папка изменилась. Обновите локальную библиотеку.",
    );
  await db.put("meta", {
    key: `local-index:${rootId}`,
    files,
    rootName: root?.name || "",
    rootId: root?.rootId || "",
    scannedAt: new Date().toISOString(),
  });
  let matched = 0;
  for (const saved of await db.all("files")) {
    if (saved.localRootId && saved.localRootId !== rootId) continue;
    const originalName = String(
      saved.actualFilename || saved.path || saved.filename || "",
    )
      .replaceAll("\\", "/")
      .split("/")
      .pop();
    const planned = String(saved.path || "")
      .replaceAll("\\", "/")
      .split("/");
    if (originalName) planned[planned.length - 1] = originalName;
    const expectedPaths = new Set(
      [saved.path, planned.join("/")].filter((path) => path?.includes("/")),
    );
    const rootPosition = planned.lastIndexOf(root?.name);
    if (rootPosition >= 0 && rootPosition < planned.length - 1)
      expectedPaths.add(planned.slice(rootPosition + 1).join("/"));
    const knownPath =
      saved.presenceSource === "filesystem" &&
      saved.localRootId === root?.rootId &&
      !!root?.rootId;
    const row = files.find((file) =>
      knownPath
        ? file.path === saved.localPath
        : (expectedPaths.has(file.path) ||
            (file.bookId &&
              file.bookId === saved.bookId &&
              file.name === originalName)) &&
          file.size === (saved.size || saved.expectedSize),
    );
    if (row) {
      await db.put("files", {
        ...saved,
        localPath: row.path,
        localRoot: root?.name || "",
        localRootId: root?.rootId || "",
        localSize: row.size,
        localModifiedAt: row.lastModified,
        locallyModified:
          saved.locallyModified ||
          row.size !== (saved.size || saved.expectedSize),
        presence: "present",
        presenceSource: "filesystem",
        checkedAt: new Date().toISOString(),
      });
      matched++;
    } else if (knownPath)
      await db.put("files", {
        ...saved,
        presence: "missing",
        checkedAt: new Date().toISOString(),
      });
  }
  changed();
  return { matched, count: files.length };
}
async function pauseAll() {
  settings.queuePaused = true;
  await chrome.storage.local.set({ settings });
  if (account)
    for (const job of await db.all("jobs", account.id))
      if (["queued", "starting", "downloading"].includes(job.status))
        await queue.control(job.id, "pause");
  changed();
  return {};
}
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.event || sender.id !== chrome.runtime.id) return false;
  dispatch(request)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) =>
      sendResponse({
        ok: false,
        error: error.message,
        code: error.code || "ERROR",
      }),
    );
  return true;
});
chrome.downloads.onChanged.addListener((delta) => {
  void ready
    .then(() => queue.onChanged(delta))
    .catch((error) => {
      backgroundError = error.message;
      changed();
    });
});
chrome.downloads.onErased.addListener((id) => {
  void ready.then(() => queue.onErased(id));
});
chrome.alarms.onAlarm.addListener((alarm) => {
  void ready
    .then(async () => {
      if (alarm.name === "dowlit-reconcile") await queue.reconcile();
      if (alarm.name === "dowlit-library" && settings.monitoring && account)
        startSync();
    })
    .catch((error) => {
      backgroundError = error.message;
      changed();
    });
});
chrome.runtime.onStartup.addListener(() => {
  void ready.then(async () => {
    await schedule();
    if (account && settings.monitoring) {
      const state = await db.get("meta", `sync:${account.id}`);
      if (
        Date.now() - Date.parse(state?.lastSuccess || 0) >
        settings.intervalHours * 3600000
      )
        startSync();
    }
  });
});
chrome.cookies.onChanged.addListener((info) => {
  if (
    info.cookie.name !== "SID" ||
    !/(^|\.)litres\.ru$/.test(info.cookie.domain.replace(/^\./, ""))
  )
    return;
  const cleared = clearSession();
  const version = sessionVersion;
  void Promise.all([ready, cleared])
    .then(async () => {
      if (!account || version !== sessionVersion) return;
      try {
        const verified = await verifyIdentity();
        if (verified.identity.id !== account.id)
          throw new Error(
            "В ЛитРес выбран другой аккаунт. Подключите его заново.",
          );
        await authRules(verified);
        connection = { status: "connected", error: null };
        changed();
      } catch (error) {
        if (version !== sessionVersion) return;
        synchronizer.cancel();
        await pauseAll();
        connection = {
          status: error.code === "AUTH" ? "expired" : "account-changed",
          error: error.message,
        };
        backgroundError = error.message;
        changed();
      }
    })
    .catch((error) => {
      backgroundError = error.message;
      changed();
    });
});
chrome.notifications?.onClicked.addListener((id) => {
  if (id.startsWith("dowlit-new-")) void openLibrary("#new");
});
