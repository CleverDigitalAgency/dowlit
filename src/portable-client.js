import { db } from "./db.js";
import { catalogOptions } from "./audio-catalog.js";
import { captureUI, restoreUI, watchUI } from "./portable-ui.js";
import {
  readSnapshot,
  storeSnapshot,
  withSnapshot,
} from "./portable-snapshot.js";

const name = "interface.json";
const enabled = () =>
  !!globalThis.chrome?.runtime?.id && typeof window !== "undefined";
const reports = new Map();
const pending = new Map();
const verified = new Set();
const key = (id) => "interface:" + id;

function report(rootId, type, error) {
  const status = reports.get(rootId) || {};
  status[type] = error;
  reports.set(rootId, status);
  window.dispatchEvent(
    new CustomEvent("dowlit-profile-status", { detail: rootId }),
  );
}
export function profileWarning(rootId) {
  const errors = Object.values(reports.get(rootId) || {}).filter(Boolean);
  return [...new Set(errors)].join(" ");
}
export function profileStatus(rootId) {
  const warning = profileWarning(rootId);
  if (warning) return warning;
  return verified.has(rootId) ? "Настройки и очередь сохранены в .dowlit" : "";
}
async function call(action, rootId) {
  const reply = await chrome.runtime.sendMessage({ action, rootId });
  if (reply?.error === "Неизвестная команда")
    throw new Error(
      "В Chrome ещё работает старая версия Dowlit. Нажмите ↻ на карточке расширения в chrome://extensions и откройте кабинет заново.",
    );
  if (!reply?.ok)
    throw new Error(reply?.error || "Не удалось связаться с Dowlit.");
  return reply.data;
}

async function attach(rootId) {
  const profile = await call("attachProfile", rootId);
  if (!profile) return;
  const changed = await withSnapshot(rootId, async (root, config, binding) => {
    if (
      !binding ||
      binding.restorePending ||
      !catalogOptions(config).portable ||
      (await db.get("meta", key(rootId)))
    )
      return;
    const disk = await readSnapshot(root, name);
    if (
      disk &&
      (disk.libraryId !== binding.libraryId || disk.value.version !== 1)
    )
      throw new Error("Проверьте библиотеку и файл .dowlit/interface.json.");
    const updated =
      disk &&
      (await restoreUI(rootId, disk.value, { root, history: profile.history }));
    await db.put("meta", {
      key: key(rootId),
      rootId,
      libraryId: binding.libraryId,
      revision: disk?.revision,
      checksum: disk?.checksum,
    });
    return updated;
  });
  if (changed || profile.restored) {
    window.dispatchEvent(
      new CustomEvent("dowlit-restored", { detail: rootId }),
    );
    chrome.runtime
      .sendMessage({ event: "profileRestored", rootId })
      .catch(() => {});
  }
}

// Prepare before indexing so file identities and queue keys are already bound.
// A broken profile never prevents reading the books themselves.
export async function attachProfile(rootId) {
  if (!enabled() || !rootId) return;
  try {
    await attach(rootId);
    report(rootId, "attach", "");
  } catch (error) {
    report(rootId, "attach", error.message);
  }
}

async function storeUI(rootId) {
  return withSnapshot(rootId, async (root, config, profile) => {
    const options = catalogOptions(config, profile);
    if (!profile || profile.restorePending || !options.portable) return;
    const current = await db.get("meta", key(rootId));
    if (!current || current.libraryId !== profile.libraryId) return;
    const data = await captureUI(rootId, { root, history: options.history });
    const next = await storeSnapshot(root, name, current, data);
    if (next !== current) await db.put("meta", next);
    return true;
  });
}

export async function savePortable(rootId, { uiOnly = false } = {}) {
  if (!enabled() || !rootId) return;
  const perform = async (type, save) => {
    try {
      const result = await save();
      report(rootId, type, "");
      return result;
    } catch (error) {
      report(rootId, type, error.message);
    }
  };
  const queue =
    !uiOnly && (await perform("queue", () => call("saveProfile", rootId)));
  const ui = await perform("ui", () => storeUI(rootId));
  if (!uiOnly) {
    if (queue && ui) verified.add(rootId);
    else verified.delete(rootId);
    window.dispatchEvent(
      new CustomEvent("dowlit-profile-status", { detail: rootId }),
    );
  }
  return profileWarning(rootId);
}
async function flush(id) {
  clearTimeout(pending.get(id));
  pending.delete(id);
  const folders = id ? [{ rootId: id }] : await db.prefix("meta", "interface:");
  for (const folder of folders)
    await savePortable(folder.rootId, { uiOnly: true });
}

export function watchProfiles() {
  if (!enabled()) return;
  watchUI(
    (id) => {
      if (!pending.has(id))
        pending.set(
          id,
          setTimeout(() => flush(id), 400),
        );
    },
    { crossTab: false },
  );
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) for (const id of [...pending.keys()]) void flush(id);
  });
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.event === "profileStatus")
      report(message.rootId, "queue", message.error);
    if (message?.event === "profileRestored")
      window.dispatchEvent(
        new CustomEvent("dowlit-restored", { detail: message.rootId }),
      );
  });
}
