import { prepareProfile, saveProfile } from "./portable-profile.js";
import { verifyRestoredDownload } from "./portable-downloads.js";
import { coverJobUrl } from "./cover-source.js";
import "./power-background.js";
import { updateManifestPaths, pathIndex } from "./manifest-paths.js";
import { releaseAudioChecks } from "./audio-delivery.js";
import { extractedKey } from "./zip-tracks.js";
import { db } from "./db.js";
import * as api from "./api.js";
import {
  normalizeBook,
  normalizeFiles,
  correctAudioFormats,
  buildFilePath,
  downloadSettings,
  optimizedArchive,
  audioPosition,
  fileChapter,
  bookFolder,
  isMp3,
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
  layout: "author-title",
  textFormats: ["all"],
  mp3Template: "",
  compareZip: true,
  autoOptimize: true,
  writeAudioTags: true,
  audioFormat: "best",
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
// A restored account is only for viewing the cached catalog and queue.
// No requests or transfers can start until the user confirms their identity.
let offlineAccount = null;
let profileTimer, firstChange;
function scheduleProfiles() {
  firstChange ||= Date.now();
  clearTimeout(profileTimer);
  profileTimer = setTimeout(
    async () => {
      firstChange = 0;
      for (const row of await db.prefix("meta", "profile:")) {
        try {
          await flushProfile(row.rootId);
        } catch {
          // Reported per library. An unavailable drive must not block another.
        }
      }
    },
    Math.max(0, Math.min(1100, firstChange + 15000 - Date.now())),
  );
}
async function flushProfile(rootId) {
  try {
    const saved = await saveProfile(
      rootId,
      settings,
      account || offlineAccount,
    );
    if (saved) reportProfile(rootId, "");
    return saved;
  } catch (error) {
    reportProfile(rootId, error.message);
    throw error;
  }
}
function reportProfile(rootId, error) {
  chrome.runtime
    .sendMessage({ event: "profileStatus", rootId, error })
    .catch(() => {});
}
async function applyProfile(restored, cached, rootId) {
  const main = await db.get("meta", "local-library-root");
  // The download dialog can pick the very first library before it becomes
  // the default. A later, secondary library must not reset the first one.
  if (main && main.rootId !== rootId) return;
  const first = !(await db.prefix("meta", "profile:")).some(
    (row) => row.rootId !== rootId,
  );
  if (!main && !first) return;
  const local = await chrome.storage.local.get(["settings", "offlineAccount"]);
  const patch = {};
  // Connecting the website also persists defaults on a fresh installation.
  const customized = Object.keys(DEFAULTS).some(
    (k) =>
      !["destination", "queuePaused"].includes(k) &&
      JSON.stringify(settings[k]) !== JSON.stringify(DEFAULTS[k]),
  );
  if (!local.settings || (first && !customized)) {
    if (
      restored.notifications &&
      !(await chrome.permissions.contains({ permissions: ["notifications"] }))
    )
      restored.notifications = false;
    patch.settings = {
      ...restored,
      destination: main ? "folder" : "downloads",
    };
  }
  if (!account && !local.offlineAccount && cached)
    patch.offlineAccount = { ...cached, rootId };
  if (Object.keys(patch).length) {
    await chrome.storage.local.set(patch);
    if (patch.settings) settings = patch.settings;
    if (patch.offlineAccount) offlineAccount = patch.offlineAccount;
    await schedule();
    changed();
  }
}
let connection = { status: "disconnected", error: null };
let authCache = null;
let sessionVersion = 0;
let enrichFlight = null;
let enrichOwner = null;
let backgroundError = null;
let broadcastTimer;
function changed() {
  scheduleProfiles();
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
      markQueuePaused();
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
async function notifyNew(current, ids, restored = 0) {
  if (account?.id !== current.id) return false;
  if (!settings.notifications) return false;
  const version = sessionVersion;
  try {
    if (
      !(await chrome.permissions.contains({ permissions: ["notifications"] }))
    )
      return false;
    if (
      !settings.notifications ||
      version !== sessionVersion ||
      account?.id !== current.id
    )
      return false;
    const summary = [];
    if (ids.length > restored)
      summary.push(`Новых книг — ${ids.length - restored}.`);
    if (restored) summary.push(`Снова доступны для скачивания — ${restored}.`);
    await chrome.notifications.create(`dowlit-new-${current.id}`, {
      type: "basic",
      iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: "Новое в библиотеке",
      message: summary.join(" ") + " Выберите форматы в Dowlit.",
      priority: 0,
    });
    return true;
  } catch {
    // Permission can be withdrawn between contains() and create(). Keep
    // the unread IDs for a later sync and continue reconciling the queue.
    return false;
  }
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
  finishBook: async (job) =>
    updateManifestPaths(
      job,
      await getLibraryDirectoryById(job.folderRootId),
      db,
    ),
  release: (jobs, options) =>
    releaseAudioChecks(
      jobs,
      async (archive, id) =>
        discardFolderDownload(archive, await getLibraryDirectoryById(id)),
      db,
      options,
    ),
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
  authorize: async (id, job) => {
    await authorize(id);
    if (job?.portableRetry) {
      if (account?.id !== job.accountId)
        throw new Error("Подтвердите вход в ЛитРес.");
      const [book] = await loadFormats([job.bookId], { transfer: true });
      verifyRestoredDownload(job, book);
    }
  },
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
  const local = await chrome.storage.local.get([
    "settings",
    "activeAccount",
    "offlineAccount",
  ]);
  settings = { ...DEFAULTS, ...local.settings };
  if (
    settings.destination === "folder" &&
    !(await db.get("meta", "local-library-root"))
  ) {
    settings.destination = "downloads";
    await chrome.storage.local.set({ settings });
  }
  account = local.activeAccount || null;
  offlineAccount = local.offlineAccount || null;
  connection = { status: account ? "connected" : "disconnected", error: null };
  if (account) {
    const saved = await db.get("meta", `sync:${account.id}`);
    if (saved) synchronizer.state.lastSuccess = saved.lastSuccess;
  }
  await clearSession();
  await schedule();
  await queue.reconcile();
  await updateBadge();
  if (account) {
    const owner = account;
    void authorize(owner.id)
      .then(() => reviewDeniedDownloads(owner))
      .catch(async (error) => {
        if (account?.id !== owner.id) return;
        if (error.name === "AbortError") return;
        backgroundError = error.message;
        if (error.code === "AUTH" || error.code === "AUTH_MISMATCH")
          await pauseAll().catch((pauseError) => {
            backgroundError = `${error.message} ${pauseError.message}`;
          });
        changed();
      });
  }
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
async function loadFormats(
  ids,
  { force = false, owner, signal, transfer = false } = {},
) {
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
    const cached = !force && book.formatsLoaded;
    if (cached && typeof book.downloadRestricted === "boolean")
      return correctAudioFormats(book);
    let rightsChanged = false;
    const flight = (async () => {
      // Check the edition before asking for file variants. Protected titles
      // can still list a full PDF/EPUB alongside the sample.
      const meta = await api.fetchBook(id, { signal });
      assertPlanOwner(owner);
      if (String(meta.id ?? meta.art_id) !== id)
        throw new Error("ЛитРес вернул данные другого издания.");
      const restricted =
        typeof meta.is_drm === "boolean"
          ? meta.is_drm
          : book.downloadRestricted;
      const raw =
        !restricted && !cached ? await api.fetchFiles(id, { signal }) : null;
      assertPlanOwner(owner);
      const latest = await db.get("books", key);
      assertPlanOwner(owner);
      if (!latest) return null;
      const normalized = normalizeBook(
        cached ? { id, is_drm: meta.is_drm } : meta,
        latest,
      );
      const files = normalized.downloadRestricted
        ? []
        : raw
          ? normalizeFiles(raw)
          : correctAudioFormats(latest).files || [];
      const result = {
        ...normalized,
        ...Object.fromEntries(
          [
            "id",
            "key",
            "accountId",
            "firstSeenAt",
            "lastSeenAt",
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
      // A forced preview can observe a rights change before the next sync.
      // Keep it eligible for confirmation until the user accepts the plan.
      if (latest.downloadRestricted && result.downloadRestricted === false)
        result.downloadRecheck = true;
      await db.put("books", result);
      assertPlanOwner(owner);
      rightsChanged =
        Boolean(latest.downloadRestricted) !==
        Boolean(result.downloadRestricted);
      return result;
    })();
    formatFlights.set(key, flight);
    try {
      const result = await flight;
      // Pause/cancel can be awaiting this transfer inside queue.serial.
      // The shared fetch must never wait on that same queue.
      if (rightsChanged) {
        const sync = queue.syncRestrictions(owner.id, [result]);
        if (transfer)
          void sync?.catch((error) => {
            backgroundError = error.message;
            changed();
          });
        else await sync;
      }
      return result;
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

// Older versions used one error string for expired sessions and denied files.
// Only probe affected editions. A failed lookup is never evidence of DRM.
async function reviewDeniedDownloads(owner, selected) {
  assertPlanOwner(owner);
  const jobs = await db.all("jobs", owner.id);
  const denied = new Set(
    jobs
      .filter(
        (job) =>
          job.status === "failed" &&
          !job.asset &&
          job.bookId &&
          (!selected || selected.has(job.id)),
      )
      .map((job) => String(job.bookId)),
  );
  if (!denied.size) return;
  const books = await db.all("books", owner.id);
  const candidates = books.filter((book) => denied.has(String(book.id)));
  await queue.syncRestrictions(
    owner.id,
    candidates.filter((b) => b.downloadRestricted),
  );
  for (const book of candidates) {
    if (
      typeof book.downloadRestricted === "boolean" ||
      account?.id !== owner.id
    )
      continue;
    try {
      await loadFormats([book.id], { owner });
    } catch (error) {
      if (
        error.name === "AbortError" ||
        ["AUTH", "AUTH_MISMATCH", "RATE_LIMIT", "NETWORK"].includes(error.code)
      )
        break;
    }
  }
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
    .then(async () => {
      if (version !== sessionVersion || account?.id !== owner.id) return;
      await queue.syncRestrictions(owner.id, await db.all("books", owner.id));
      await reviewDeniedDownloads(owner);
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
  const viewer = account || offlineAccount;
  const owner = viewer ? { ...viewer } : null;
  const [books, storedJobs, files] = owner
    ? await Promise.all([
        db.all("books", owner.id),
        db.all("jobs", owner.id),
        db.all("files", owner.id),
      ])
    : [[], [], []];
  if ((account || offlineAccount)?.id !== owner?.id) return getState();
  // An old download link is only a shortcut to the new format picker.
  // Once a real file is selected, keep the shortcut out of progress/history.
  const restorable = new Set(
    books
      .filter((b) => !b.downloadRestricted && b.available !== false)
      .map((b) => b.id),
  );
  for (const job of storedJobs) {
    if (!job.asset && job.status !== "restored") restorable.delete(job.bookId);
  }
  const fileMap = new Map(files.map((file) => [file.key, file]));
  const jobs = storedJobs.filter((job) => {
    if (job.status === "restored") return restorable.has(job.bookId);
    // The ZIP is no longer on disk. Keep the persisted job for undo,
    // but do not count it as saved or offer to reveal a nonexistent file.
    if (
      job.status !== "completed" ||
      job.format !== "mp3-zip" ||
      job.extractedCount
    )
      return true;
    const file = fileMap.get(job.id);
    return !(file?.presence === "missing" && file.optimizedTo?.length);
  });
  const targetFiles = files.filter((file) =>
    destination.type === "folder"
      ? file.localRootId === destination.rootId
      : !String(file.downloadId || "").startsWith("folder:"),
  );
  const targetMap = new Map(
    targetFiles.map((file) => [`${file.bookId}:${file.fileKey}`, file]),
  );
  // Progress updates can cover thousands of files. Index the destination
  // once instead of scanning all jobs and saved files again for every book.
  const jobsByBook = new Map(),
    formatsByBook = new Map();
  for (const job of jobs) {
    if (
      job.asset ||
      (job.folderRootId || "") !==
        (destination.type === "folder" ? destination.rootId : "")
    )
      continue;
    if (!jobsByBook.has(job.bookId)) jobsByBook.set(job.bookId, []);
    jobsByBook.get(job.bookId).push(job);
  }
  for (const file of targetFiles) {
    if (file.presence !== "present" || file.asset) continue;
    if (!formatsByBook.has(file.bookId))
      formatsByBook.set(file.bookId, new Set());
    formatsByBook.get(file.bookId).add(file.format);
  }
  const defaults = downloadSettings(settings, {}, destination.type);
  const view = books.map((record) => {
    const book = correctAudioFormats(record);
    const atTarget = (key) => targetMap.get(`${book.id}:${key}`);
    const requested = selectFiles(book, defaults);
    const selected = new Set(
      requested.flatMap((file) => {
        const parent = atTarget(file.key);
        return optimizedArchive(file, parent, atTarget)
          ? parent.optimizedTo
          : [file.key];
      }),
    );
    const records = Array.from(selected, atTarget).filter(Boolean);
    const saved = records.filter(
      (file) => file.state === "completed" && file.presence === "present",
    ).length;
    const missing = records.filter(
      (file) => file.presence === "missing",
    ).length;
    const unknown = records.filter(
      (file) => file.presence === "unknown",
    ).length;
    const bookJobs = jobsByBook.get(book.id) || [];
    let status = "pending";
    if (book.downloadRestricted) status = "restricted";
    else if (requested.length && saved === selected.size) status = "downloaded";
    else if (bookJobs.some((job) => job.status === "failed")) status = "failed";
    else if (missing) status = "missing";
    else if (saved) status = "partial";
    else if (unknown) status = "unknown";
    else if (book.isNew) status = "new";
    return {
      ...book,
      status,
      downloadedFiles: saved,
      totalFiles: selected.size,
      missingFiles: missing,
      downloadedFormats: [...(formatsByBook.get(book.id) || [])],
      active: bookJobs.some((job) =>
        ["queued", "starting", "downloading", "paused"].includes(job.status),
      ),
    };
  });
  return {
    account: owner,
    connection:
      !account && offlineAccount
        ? { status: "restored", error: null }
        : connection,
    books: view,
    jobs: jobs
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      // Keep download URLs (including entire encoded book.json files)
      // inside the worker. UI actions only need the persistent job ID.
      .map(({ url, audio, splitMp3, portableArchive, ...job }) => {
        const file = fileMap.get(job.id);
        if (job.extractedCount)
          return {
            ...job,
            format: job.outputFormat,
            localPath:
              fileMap.get(extractedKey(job, 1).key)?.localPath ||
              job.actualFilename,
          };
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
    version: chrome.runtime.getManifest?.().version || "1.11.3",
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
  let target = settings.destination;
  if (destinationRootId !== undefined) {
    if (typeof destinationRootId !== "string")
      throw new Error("Некорректная папка скачивания.");
    target = destinationRootId ? "folder" : "downloads";
  }
  const selectedSettings = downloadSettings(settings, overrides, target);
  const destination = await getDestination(selectedSettings, destinationRootId);
  const splitArchives =
    destination.type === "folder" &&
    !selectedSettings.allFormats &&
    !selectedSettings.restoreArchives &&
    (selectedSettings.bestAudio ||
      selectedSettings.economy ||
      (selectedSettings.audioFormats || [selectedSettings.audioFormat]).some(
        (mode) => ["best", "economy"].includes(mode),
      ));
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
  // Disambiguate editions even when different preview chunks contain just one book.
  const paths = new Map(),
    editions = new Map();
  const naming = { ...selectedSettings, destination: destination.type };
  const folded = (path) => path.normalize("NFC").toLowerCase();
  const checkedBooks = [...books.values()].sort((a, b) =>
    String(a.id).localeCompare(String(b.id), "en", { numeric: true }),
  );
  for (const item of checkedBooks) {
    const path = folded(bookFolder(item, naming));
    if (!paths.has(path)) paths.set(path, []);
    paths.get(path).push(item);
  }
  const taken = new Set(paths.keys());
  for (const variants of paths.values()) {
    if (variants.length < 2) continue;
    for (const item of variants.slice(1)) {
      const suffix =
        item.narrators?.join(", ") ||
        (item.kind === "audio" ? "Аудио" : "Текст");
      let editionSuffix = suffix;
      if (taken.has(folded(bookFolder({ ...item, editionSuffix }, naming))))
        editionSuffix = String(item.id);
      let n = 2;
      while (taken.has(folded(bookFolder({ ...item, editionSuffix }, naming))))
        editionSuffix = String(item.id) + "-" + n++;
      taken.add(folded(bookFolder({ ...item, editionSuffix }, naming)));
      editions.set(String(item.id), editionSuffix);
    }
  }
  const audioChecks = [];
  let candidates = 0;
  let excludedArchives = 0;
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
  // A later change of layout must not split an existing book. Use the
  // committed manifest in this folder, even when restoring a skipped ZIP.
  function pathFor(book, file) {
    const path = buildFilePath(book, file, naming);
    if (!destination.rootId) return path;
    const manifest = presentAtRoot.get(
      identityAtRoot(book.id, "metadata", destination.rootId),
    );
    if (!manifest?.localPath?.endsWith("/book.json")) return path;
    const suffix = path
      .split("/")
      .slice(file.format === "cover" || file.format === "metadata" ? -1 : -2);
    return [manifest.localPath.slice(0, -"/book.json".length), ...suffix].join(
      "/",
    );
  }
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
    if (
      rootId &&
      saved?.localRootId === rootId &&
      optimizedArchive(file, saved, (trackKey) =>
        presentAtRoot.get(identityAtRoot(book.id, trackKey, rootId)),
      )
    ) {
      if (splitArchives) {
        skipped++;
        return;
      }
      excludedArchives++;
      if (!selectedSettings.restoreArchives) return;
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
      path: pathFor(book, file),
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
      const { id, error } = result;
      let book = editions.has(String(id))
        ? { ...result.book, editionSuffix: editions.get(String(id)) }
        : result.book;
      if (error) {
        unavailable.push({
          id,
          title: book?.title || `Книга ${id}`,
          reason: error,
        });
        continue;
      }
      const selected = selectFiles(book, selectedSettings);
      if (!selected.length) {
        unavailable.push({
          id,
          title: book.title,
          reason: book.downloadRestricted
            ? "Только на ЛитРес. Издание доступно на сайте или в приложении без скачивания файла."
            : "Выбранного формата нет. Откройте книгу и выберите доступный формат.",
        });
        continue;
      }
      // Bitrate alternatives share the same M4A/M4B format. They are
      // different encodings of these chapters, not additional chapters.
      // Mark them before skipping saved parts so a retry keeps its numbers.
      if (!selectedSettings.allFormats) {
        const chosen = new Set(selected);
        const containers = new Set(
          selected
            .map((file) => file.format)
            .filter((format) => format === "m4a" || format === "m4b"),
        );
        if (containers.size)
          book = {
            ...book,
            files: book.files.map((file) =>
              !file.fragment && containers.has(file.format) && !chosen.has(file)
                ? { ...file, alternateEncoding: true }
                : file,
            ),
          };
      }
      const start = files.length;
      for (const file of selected) await addFile(book, file);
      const mode = selectedSettings.audioFormats || [
        selectedSettings.audioFormat ?? "best",
      ];
      const best =
        !selectedSettings.allFormats &&
        !selectedSettings.economy &&
        (selectedSettings.bestAudio || mode.includes("best"));
      const queued = files.slice(start);
      const mp3s = selected.filter((f) => isMp3(f.format));
      const remaining = queued.filter((j) => isMp3(j.format));
      const previouslySaved = mp3s
        .map((f) =>
          presentAtRoot.get(identityAtRoot(book.id, f.key, destination.rootId)),
        )
        .filter(Boolean);
      const requiredFormat = previouslySaved.find(
        (f) => f.audioSource === "zip" && !f.recovered,
      )?.outputFormat;
      const compare =
        best &&
        remaining.length &&
        (remaining.length === mp3s.length || requiredFormat);
      if (
        compare &&
        !requiredFormat &&
        book.files?.some((f) => f.format === "mp3-zip" && !f.fragment)
      )
        candidates++;
      if (destination.type === "folder" && queued.length) {
        const { title, authors, narrators, series, year } = book;
        const covers = selectedSettings.saveCover
          ? coverJobUrl(book.id, book.cover)
          : null;
        const original = new Map(selected.map((f) => [f.key, f]));
        for (const item of queued) {
          if (splitArchives && item.format === "mp3-zip" && !mp3s.length) {
            item.splitMp3 = {
              book: { title, authors, narrators, series, year },
              writeTags: selectedSettings.writeAudioTags !== false,
              coverUrl: covers,
            };
            item.extractArchives = false;
            item.postprocess = null;
            continue;
          }
          if (!isMp3(item.format) && !["m4a", "m4b"].includes(item.format))
            continue;
          const source = original.get(item.fileKey);
          item.audio = {
            book: { title, authors, narrators, series, year },
            ...audioPosition(book, source),
            chapter: fileChapter(book, source),
            writeTags:
              selectedSettings.writeAudioTags !== false &&
              !selectedSettings.allFormats,
            singleDisc: !!selectedSettings.optimizedNames,
            coverUrl: covers,
            template:
              selectedSettings.mp3Template ??
              selectedSettings.filenameTemplate ??
              "",
            filename: source.filename,
            id: source.id,
            bookId: book.id,
          };
        }
        const tracks = mp3s.sort(
          (a, b) => audioPosition(book, a).track - audioPosition(book, b).track,
        );
        const zip = book.files?.find(
          (f) => f.format === "mp3-zip" && !f.fragment,
        );
        const requests = remaining;
        if (
          compare &&
          (selectedSettings.compareZip !== false || requiredFormat) &&
          zip &&
          !selected.some((f) => f.format === "mp3-zip")
        ) {
          const key = "audio-check:" + crypto.randomUUID();
          const check = {
            key,
            requiredFormat,
            folderRootId: destination.rootId,
            accountId: owner.id,
            bookId: book.id,
            archive: {
              id: key,
              bookId: book.id,
              format: "mp3-zip",
              size: zip.size,
              path: pathFor(book, zip),
              url: downloadUrl(book.id, zip),
            },
            tracks: tracks.map(
              ({
                filename,
                format,
                bitrate,
                size,
                seconds,
                track,
                sampleRate,
                channels,
              }) => ({
                filename,
                format,
                bitrate,
                size,
                seconds,
                track,
                sampleRate,
                channels,
              }),
            ),
            pending: requests.map((j) => j.id),
          };
          const positions = new Map(tracks.map((f, i) => [f.key, i]));
          requests.forEach((item) => {
            item.audioCheck = key;
            item.archiveIndex = positions.get(item.fileKey);
          });
          audioChecks.push(check);
        }
      }
      // Assets are independent of content progress: a repeated backup repairs them too.
      if (selectedSettings.saveMetadata) {
        const data = JSON.stringify(
          {
            schemaVersion: 1,
            editionSuffix: book.editionSuffix,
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
            files: (book.files || []).map((file) => ({
              path: file.alternateEncoding ? undefined : pathFor(book, file),
              ...Object.fromEntries(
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
                  "seconds",
                  "bitrate",
                  "alternateEncoding",
                  "chapter",
                ]
                  .filter((key) => file[key] !== undefined)
                  .map((key) => [key, file[key]]),
              ),
            })),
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
      if (selectedSettings.saveCover) {
        const url = coverJobUrl(book.id, book.cover);
        if (url)
          await addFile(
            book,
            { key: "cover", filename: "cover.jpg", format: "cover" },
            { url, asset: true },
          );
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
    audioChecks,
    candidates,
    excludedArchives,
    checkBytes: audioChecks.reduce(
      (total, item) => total + (item.archive.size || 0),
      0,
    ),
    checkCount: audioChecks.length,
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
  for (const check of plan.audioChecks || []) {
    if (!(await db.get("meta", check.key))) await db.put("meta", check);
  }
  assertPlanOwner(owner);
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
  const requested = new Set(
    plan.files.filter((file) => !file.asset).map((file) => file.bookId),
  );
  for (const id of plan.bookIds) {
    const book = await db.get("books", `${owner.id}:${id}`);
    assertPlanOwner(owner);
    if ((book?.downloadRecheck || book?.downloadRestored) && !requested.has(id))
      continue;
    if (book)
      await db.put("books", {
        ...book,
        isNew: false,
        downloadRestored: false,
        downloadRecheck: false,
      });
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
  if (input.mp3Template !== undefined) {
    const template = String(input.mp3Template).trim();
    if (template)
      formatFilenameTemplate(
        { title: "Книга", authors: ["Автор"], files: [] },
        { filename: "001.mp3", format: "mp3-128", chapter: "Вступление" },
        template,
      );
    result.mp3Template = template;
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
    if (
      !["author-series", "author-title", "author-narrator", "flat"].includes(
        input.layout,
      )
    )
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
            "all",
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
    if (
      ![
        "best",
        "economy",
        "mp3-128",
        "mp3-64",
        "mp3-zip",
        "m4b",
        "m4a",
      ].includes(input.audioFormat)
    )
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
    "compareZip",
    "autoOptimize",
    "writeAudioTags",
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
  if (request.action === "attachProfile" || request.action === "saveProfile") {
    const id = request.rootId;
    if (typeof id !== "string" || !id || id.length > 128)
      throw new Error("Выберите папку.");
    if (request.action === "saveProfile") return flushProfile(id);
    return prepareProfile(id, { validate: cleanSettings, apply: applyProfile });
  }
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
          if (offlineAccount?.rootId === rootId) {
            offlineAccount = null;
            await chrome.storage.local.remove("offlineAccount");
          }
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
    offlineAccount = null;
    await chrome.storage.local.remove("offlineAccount");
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
    offlineAccount = null;
    await chrome.storage.local.remove("offlineAccount");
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
    const plan = await planDownload(request.bookIds || [], request.overrides, {
      refreshFormats: !!request.refreshFormats,
      destinationRootId: request.destinationRootId,
    });
    const { audioChecks, ...visible } = plan;
    return {
      ...visible,
      files: plan.files.map(({ url, audio, splitMp3, ...file }) =>
        splitMp3 ? { ...file, splitMp3: true } : file,
      ),
    };
  }
  if (action === "enqueue")
    return enqueue(
      request.bookIds || [],
      request.overrides,
      request.planId,
      request.makeDefault === true,
    );
  if (
    action === "retryFailed" ||
    action === "retryJob" ||
    (action === "controlJobs" &&
      request.command === "retry" &&
      Array.isArray(request.ids))
  ) {
    const owner = await requireAccount();
    await reviewDeniedDownloads(
      owner,
      action === "retryFailed"
        ? null
        : new Set(action === "retryJob" ? [request.id] : request.ids),
    );
    assertPlanOwner(owner);
  }
  if (["cancelJob", "retryJob", "pauseJob", "resumeJob"].includes(action)) {
    await queue.control(request.id, action.replace("Job", ""));
    return {};
  }
  if (action === "controlJobs") {
    const owner = await requireAccount();
    return queue.controlJobs(request.command, owner.id, request.ids);
  }
  if (action === "pauseAll") return pauseAll();
  if (action === "resumeAll") {
    const owner = await requireAccount();
    settings.queuePaused = false;
    await chrome.storage.local.set({ settings });
    await queue.controlAll("resume", owner.id);
    changed();
    return {};
  }
  if (action === "cancelAll" || action === "retryFailed") {
    const owner = await requireAccount();
    await queue.controlAll(
      action === "cancelAll" ? "cancel" : "retry",
      owner.id,
    );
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
      if (book)
        await db.put("books", {
          ...book,
          isNew: false,
          downloadRestored: false,
          downloadRecheck: false,
        });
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
      const track =
        job.extractedCount && (await db.get("files", extractedKey(job, 1).key));
      await chrome.tabs.create({
        url: chrome.runtime.getURL(
          `src/local.html?root=${encodeURIComponent(job.folderRootId)}&file=${encodeURIComponent(track?.localPath || job.actualFilename || job.path)}`,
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
      const destinations = pathIndex(request.renames, (pair) => pair.from);
      const changedFiles = (await db.all("files")).filter(
        (file) =>
          file.localRootId === root.rootId &&
          destinations.get(file.localPath)?.to,
      );
      if (changedFiles.length)
        await db.putMany(
          "files",
          changedFiles.map((file) => ({
            ...file,
            ...(file.localRootId &&
            String(file.downloadId).startsWith("folder:")
              ? {
                  path: destinations.get(file.localPath).to,
                  actualFilename: destinations.get(file.localPath).to,
                }
              : {}),
            localPath: destinations.get(file.localPath).to,
            presence: "present",
            presenceSource: "filesystem",
            checkedAt: new Date().toISOString(),
          })),
        );
      const changedJobs = [];
      for (const file of changedFiles) {
        const job = await db.get("jobs", file.key);
        if (job?.folderRootId !== root.rootId || job.status !== "completed")
          continue;
        const path = destinations.get(file.localPath).to;
        changedJobs.push({
          ...job,
          path,
          actualFilename: path,
          updatedAt: new Date().toISOString(),
        });
      }
      if (changedJobs.length) await db.putMany("jobs", changedJobs);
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
  const byPath = pathIndex(files);
  const byName = new Map();
  const signature = (bookId, name, size, format) =>
    JSON.stringify([bookId, name.normalize("NFC"), size, format]);
  for (const file of files) {
    if (!file.bookId || !file.name) continue;
    const parent = file.path.split("/").at(-2) || root.name;
    for (const format of new Set(["", parent?.toLowerCase() || ""])) {
      const key = signature(file.bookId, file.name, file.size, format);
      byName.set(key, byName.has(key) ? null : byPath.get(file.path));
    }
  }
  // An exact path owns its row. Defer weaker matches until all paths have
  // been checked, so neither scan order nor record order can pick a winner.
  const fallback = new Map();
  let matched = 0;
  async function link(saved, row) {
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
  }
  const rows = (await db.all("files")).filter(
    (saved) =>
      (!saved.localRootId || saved.localRootId === rootId) &&
      !(saved.extractedCount && saved.optimizedTo?.length),
  );
  const known = pathIndex(
    rows.filter(
      (row) =>
        row.presenceSource === "filesystem" && row.localRootId === rootId,
    ),
    (row) => row.localPath,
  );
  for (const saved of rows) {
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
    const expectedPaths = planned.length > 1 ? [planned.join("/")] : [];
    const rootPosition = planned.findLastIndex(
      (name) => name.normalize("NFC") === root?.name?.normalize("NFC"),
    );
    if (rootPosition >= 0 && rootPosition < planned.length - 1)
      expectedPaths.unshift(planned.slice(rootPosition + 1).join("/"));
    const knownPath =
      saved.presenceSource === "filesystem" &&
      saved.localRootId === root?.rootId &&
      !!root?.rootId;
    const size = saved.size || saved.expectedSize;
    const candidates = (knownPath ? [saved.localPath] : expectedPaths).map(
      (path) => byPath.get(path),
    );
    const row =
      candidates.includes(null) ||
      (knownPath && known.get(saved.localPath) === null)
        ? null
        : candidates.find((file) => file && (knownPath || file.size === size));
    if (row) {
      fallback.set(row, null);
      await link(saved, row);
    } else if (knownPath || row === null)
      await db.put("files", {
        ...saved,
        presence: row === null ? "unknown" : "missing",
        checkedAt: new Date().toISOString(),
      });
    else {
      // MP3 qualities and other variants can share both a name and a size.
      // Content lives in a per-format folder, sidecars live next to it.
      const format = saved.asset ? "" : saved.format?.toLowerCase() || "";
      const candidate = byName.get(
        signature(saved.bookId, originalName, size, format),
      );
      if (candidate)
        fallback.set(candidate, fallback.has(candidate) ? null : saved);
    }
  }
  for (const [row, saved] of fallback) if (saved) await link(saved, row);
  changed();
  return { matched, count: files.length };
}
function markQueuePaused() {
  settings.queuePaused = true;
  settings.queuePauseId = crypto.randomUUID();
}
async function pauseAll() {
  const owner = account;
  markQueuePaused();
  await chrome.storage.local.set({ settings });
  if (owner) await queue.controlAll("pause", owner.id);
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
  void ready.then(() => {
    if (account && id === `dowlit-new-${account.id}`)
      return openLibrary("#new");
  });
});
