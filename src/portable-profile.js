// Worker-side backup of non-secret state. Never import cookies, browser
// download IDs, permissions, active sessions, file handles or executable plans.
import { db } from "./db.js";
import { catalogOptions } from "./audio-catalog.js";
import { readCatalog } from "./portable-store.js";
import {
  readSnapshot,
  storeSnapshot,
  withSnapshot,
} from "./portable-snapshot.js";
import { decodeDownloads, encodeDownloads } from "./portable-downloads.js";
import { decodeJournals, encodeJournals } from "./portable-journal.js";

const filename = "profile.json";
const invalid = () =>
  new Error("Некорректный профиль .dowlit. Его содержимое не изменено.");
const keys = [
  "folder",
  "layout",
  "textFormats",
  "mp3Template",
  "compareZip",
  "autoOptimize",
  "writeAudioTags",
  "audioFormat",
  "concurrency",
  "monitoring",
  "notifications",
  "intervalHours",
  "saveMetadata",
  "saveCover",
  "queuePaused",
  "filenameTemplate",
  "extractArchives",
  "destination",
];

export function portableSettings(settings) {
  if (!settings || typeof settings !== "object" || Array.isArray(settings))
    throw invalid();
  const result = {};
  for (const name of keys) {
    const value = settings[name];
    if (value === undefined) continue;
    if (name === "textFormats") {
      if (
        !Array.isArray(value) ||
        value.length > 32 ||
        value.some((s) => typeof s !== "string" || s.length > 32)
      )
        throw invalid();
    } else if (
      [
        "folder",
        "mp3Template",
        "filenameTemplate",
        "layout",
        "audioFormat",
        "destination",
      ].includes(name)
    ) {
      if (
        typeof value !== "string" ||
        value.length > 4096 ||
        /[\x00-\x1f]/.test(value) ||
        /^(?:[a-z]:[\\/]|[\\/])|:\/\//i.test(value)
      )
        throw invalid();
    } else if (["intervalHours", "concurrency"].includes(name)) {
      if (!Number.isFinite(value)) throw invalid();
    } else if (typeof value !== "boolean") throw invalid();
    result[name] = value;
  }
  return result;
}

export async function prepareProfile(rootId, { validate, apply }) {
  return withSnapshot(rootId, async (root, config, bound) => {
    if (!catalogOptions(config).portable) return null;
    if (bound && !bound.restorePending)
      return { history: catalogOptions(config, bound).history };
    const disk = await readSnapshot(root, filename);
    if (
      bound &&
      (!disk ||
        disk.libraryId !== bound.libraryId ||
        disk.revision !== bound.revision ||
        disk.checksum !== bound.checksum)
    )
      throw invalid();
    const catalog = config?.revision ? config : await readCatalog(root);
    if (disk && catalog && disk.libraryId !== catalog.libraryId)
      throw invalid();
    const value = disk?.value;
    const history = value?.history ?? catalogOptions(config).history;
    const primary = await db.get("meta", "local-library-root");
    const profile = {
      key: "profile:" + rootId,
      rootId,
      history,
      fallback:
        bound?.fallback ??
        (!primary && !(await db.prefix("meta", "profile:")).length),
      libraryId:
        catalog?.libraryId ||
        disk?.libraryId ||
        config?.libraryId ||
        crypto.randomUUID(),
      revision: disk?.revision,
      checksum: disk?.checksum,
    };
    if (!disk) {
      await db.put("meta", profile);
      return { history };
    }
    if (
      typeof history !== "boolean" ||
      !Array.isArray(value.downloads) ||
      value.downloads.length > 100
    )
      throw invalid();
    const settings = validate(portableSettings(value.settings));
    const downloads = value.downloads.map((row) =>
      decodeDownloads(row, rootId, root.name),
    );
    if (new Set(downloads.map((d) => d.account.id)).size !== downloads.length)
      throw invalid();
    const selected =
      downloads.find((d) => d.account.id === value.accountId) || downloads[0];
    // Activate only a cached, offline view when there's no connected account.
    // Existing downloads, even those in another folder, always take precedence.
    profile.accounts = downloads.map((d) => d.account.id);
    profile.chromeIds = downloads.flatMap((d) =>
      d.jobs.filter((j) => !j.folderRootId).map((j) => j.id),
    );
    profile.full = selected?.account.id || null;
    if (
      !Array.isArray(value.catalogAccounts) ||
      value.catalogAccounts.some((id) => !profile.accounts.includes(id))
    )
      throw invalid();
    profile.catalogAccounts = value.catalogAccounts;
    profile.settings = portableSettings(value.settings);
    // A worker can stop between IndexedDB and chrome.storage. The pending
    // transaction is durable, and no saver may replace the source until the
    // settings and offline account have been installed as well.
    if (!bound)
      await db.importProfile(
        { ...profile, restorePending: true },
        downloads,
        decodeJournals(value.optimizer, rootId, profile.libraryId, downloads),
      );
    await apply(settings, selected?.account, rootId);
    await db.put("meta", profile);
    return {
      restored: true,
      history,
      count: downloads.reduce((n, d) => n + d.jobs.length, 0),
    };
  });
}

export async function saveProfile(rootId, settings, owner) {
  return withSnapshot(rootId, async (root, config, binding) => {
    if (!binding || binding.restorePending || !catalogOptions(config).portable)
      return null;
    const history = catalogOptions(config, binding).history;
    const primary = await db.get("meta", "local-library-root");
    const isMain = primary ? primary.rootId === rootId : binding.fallback;
    const { jobs, files, books, checks, journals, pendingBatch } =
      await db.downloadSnapshot(rootId);
    const localJobs = jobs.filter((row) => row.folderRootId === rootId);
    const localFiles = files.filter((row) => row.localRootId === rootId);
    // A Chrome destination has no folder handle. Keep its logical queue in
    // the primary library, without bringing in jobs from other directories.
    const previousChrome = new Set(binding.chromeIds);
    const chromeJobs = jobs.filter(
      (row) => !row.folderRootId && (isMain || previousChrome.has(row.id)),
    );
    // An extra device folder must not collect unrelated account histories.
    const ids = new Set(
      [...localJobs, ...localFiles, ...chromeJobs].map((row) => row.accountId),
    );
    const catalogAccounts = new Set(binding.catalogAccounts || []);
    if (isMain) {
      // A disconnected installation can still have a cached catalogue.
      if (!owner && !ids.size && !binding.accounts?.length) {
        const cached = new Set(books.map((b) => b.accountId).filter(Boolean));
        if (cached.size === 1) ids.add([...cached][0]);
      }
      for (const id of [...ids, owner?.id].filter(Boolean)) {
        ids.add(id);
        catalogAccounts.add(id);
      }
    }
    for (const id of binding.accounts || []) ids.add(id);
    const downloads = [];
    for (const id of [...ids].sort()) {
      const account = { id };
      const scoped = new Set(
        [...localJobs, ...localFiles]
          .filter((r) => r.accountId === id)
          .map((r) => r.bookId),
      );
      const all = catalogAccounts.has(id);
      const data = encodeDownloads({
        rootId,
        account,
        books: books.filter(
          (b) => b.accountId === id && (all || scoped.has(b.id)),
        ),
        jobs: localJobs.filter((j) => j.accountId === id),
        chromeJobs: chromeJobs.filter((j) => j.accountId === id),
        files: localFiles.filter((f) => f.accountId === id),
        audioChecks: checks,
      });
      if (data) downloads.push(data);
    }
    const accountId =
      isMain && owner
        ? owner.id
        : binding.full || downloads[0]?.account.id || null;
    const prefs = portableSettings(
      isMain || !binding.settings ? settings : binding.settings,
    );
    let invalidJournal = false;
    const optimizer = encodeJournals(journals, localFiles, pendingBatch, () => {
      invalidJournal = true;
    });
    const updated = await storeSnapshot(root, filename, binding, {
      settings: prefs,
      downloads,
      accountId,
      history,
      catalogAccounts: [...catalogAccounts].sort(),
      optimizer,
    });
    if (updated !== binding)
      await db.put("meta", {
        ...updated,
        history,
        accounts: downloads.map((d) => d.account.id),
        full: accountId,
        settings: prefs,
        catalogAccounts: [...catalogAccounts],
        chromeIds: chromeJobs.map((j) => j.id),
      });
    const omitted = downloads.reduce((n, d) => n + (d.omitted || 0), 0);
    if (invalidJournal)
      throw new Error(
        "Часть журнала оптимизации осталась только в Chrome. Сохраните этот профиль для отмены.",
      );
    if (omitted)
      throw new Error(
        "Часть записей ЛитРес осталась только в Chrome (" + omitted + ").",
      );
    return updated.savedAt || Date.now();
  });
}
