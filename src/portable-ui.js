// Only user-facing preferences and records that belong to this library.
// This is a data format, never a dump of localStorage or IndexedDB.
import { db } from "./db.js";
import { infoFields, infoForRows } from "./book-info.js";
import { validateRelativePath } from "./local-files.js";
import { MAX_COVER, FIELDS } from "./metadata-common.js";
import { writeManagedFile } from "./portable-store.js";

const gallery = "dowlit.gallery.v1.";
const shelves = gallery + "rules.folder.";
const variant = gallery + "variant.";
const audio = "dowlit.room3d.v1.audio.";
const text = "dowlit.3d.read.";
const filing = "dowlit-import:";
const record = (v) => v && typeof v === "object" && !Array.isArray(v);
const between = (v, min, max) => Number.isFinite(v) && v >= min && v <= max;
const integer = (v, max, min = 0) =>
  Number.isInteger(v) && between(v, min, max);
const stamp = (v) => integer(v, Date.now() + 86400000);
const hash = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const uuid = (v) =>
  typeof v === "string" &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const short = (v, max = 512) =>
  typeof v === "string" &&
  v.length <= max &&
  !/^(?:[/\\]|[a-z]:[/\\]|[a-z]+:\/\/)|[\x00-\x08\x0b\x0c\x0e-\x1f]/i.test(v);
const choice =
  (...values) =>
  (v) =>
    values.includes(v) ? v : undefined;
const mask = (value) =>
  short(value, 1024) &&
  !value.includes("\\") &&
  !value.split("/").some((segment) => segment === "." || segment === "..");
const list = (v, max) => (Array.isArray(v) && v.length <= max ? v : []);
function parse(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function readerStyle(v) {
  if (integer(v?.size, 36, 15))
    return { size: v.size, night: v.night === true, sans: v.sans === true };
}

function presets(value) {
  if (!Array.isArray(value)) return;
  const result = [];
  for (const item of list(value, 500)) {
    const r = item?.rules;
    if (!item?.name || !short(item.name) || !record(r)) continue;
    const rules = { values: {}, padId3: true };
    for (const key of ["rename", "reset", "empty"])
      if (typeof r[key] === "boolean") rules[key] = r[key];
    if (mask(r.mask)) rules.mask = r.mask;
    for (const key of ["find", "replace", "parse"])
      if (short(r[key], 1024)) rules[key] = r[key];
    for (const key of ["start", "step", "digits"])
      if (typeof r[key] === "string" && /^\d{1,5}$/.test(r[key]))
        rules[key] = r[key];
    rules.track = choice("keep", "number", "total", "clear")(r.track);
    rules["chapter-from"] = choice("auto", "filename")(r["chapter-from"]);
    for (const name of FIELDS) {
      const v = r.values?.[name];
      if (v === null || short(v, 4096)) rules.values[name] = v;
    }
    result.push({ name: item.name, rules });
  }
  return result;
}

const preferences = {
  "dowlit-library-view": choice("hall", "cabinet"),
  "cabinet-view": choice("study", "pair", "music"),
  "dowlit-theme": choice("system", "light", "dark"),
  [gallery + "theme"]: choice("walnut", "jazz", "nordic"),
  [gallery + "covers"]: choice("type", "art"),
  [gallery + "renderer"]: choice("auto", "webgl"),
  "dowlit-audio-templates-v1": presets,
  "dowlit-ui": (v) => {
    const view = choice("grid", "list")(v?.view);
    const sort = choice(
      "title",
      "newest",
      "author",
      "rating",
      "duration",
    )(v?.sort);
    if (view || sort) return { view, sort };
  },
  "player-settings": (v) => {
    if (integer(v?.back, 300, 1) && integer(v.forward, 300, 1))
      return { back: v.back, forward: v.forward, rewind: v.rewind === true };
  },
  "dowlit.room3d.v1.settings": (v) => {
    if (between(v?.rate, 0.5, 3) && between(v.volume, 0, 1))
      return { rate: v.rate, volume: v.volume };
  },
  "dowlit.3d.reader.style": (v) => {
    if (integer(v?.size, 34, 15))
      return { size: v.size, night: v.night === true };
  },
};

// The hall prefixes its keys with a profile-specific root ID. Carry only
// stable edition/file IDs, excluding demos and other open libraries.
function scoped(raw, rootId) {
  const pair = parse(raw);
  if (Array.isArray(pair) && pair.length === 2 && pair[0] === rootId)
    return pair[1];
}
function validVariant(id, selected) {
  return (uuid(id) && uuid(selected)) || (hash(id) && hash(selected));
}
function hallRules(v, oldRoot, newRoot) {
  if (!integer(v?.threshold, 6, 3)) return;
  const books = {},
    series = {};
  for (const [key, value] of Object.entries(record(v.books) ? v.books : {})) {
    const id = oldRoot ? scoped(key, oldRoot) : key;
    if ((uuid(id) || hash(id)) && short(value))
      books[newRoot ? JSON.stringify([newRoot, id]) : id] = value;
  }
  for (const [key, value] of Object.entries(record(v.series) ? v.series : {})) {
    if (short(key) && !Object.hasOwn(Object.prototype, key) && short(value))
      series[key] = value;
  }
  return { threshold: v.threshold, books, series };
}
function point(v) {
  if (integer(v?.track, 1e6) && between(v.time, 0, 1e8))
    return { track: v.track, time: v.time };
}
function event(v) {
  if (point(v) && stamp(v.at)) return { ...point(v), at: v.at };
}
function anchor(v) {
  if (
    integer(v?.index, 1e6) &&
    between(v.offset, -1000, 1000) &&
    between(v.progress, 0, 1)
  )
    return { index: v.index, offset: v.offset, progress: v.progress };
}
function hallPosition(id, v, history) {
  const marks = list(v?.marks, 10000);
  if (uuid(id) && anchor(v?.anchor))
    return {
      anchor: anchor(v.anchor),
      marks: marks.map(anchor).filter(Boolean),
    };
  if (hash(id) && point(v))
    return {
      ...point(v),
      rate: between(v.rate, 0.5, 3) ? v.rate : 1,
      complete: v.complete === true,
      marks: marks
        .filter((m) => event(m) && short(m.id, 100))
        .map((m) => ({ ...event(m), id: m.id })),
      history: history ? list(v.history, 80).map(event).filter(Boolean) : [],
    };
}

function info(row) {
  if (!uuid(row?.localId) || !record(row.fields) || !stamp(row.updatedAt))
    return;
  const fields = {};
  for (const name of infoFields)
    if (short(row.fields[name])) fields[name] = row.fields[name];
  return {
    localId: row.localId,
    fields,
    groupTitle: short(row.groupTitle) ? row.groupTitle : "",
    updatedAt: row.updatedAt,
  };
}
function identity(row) {
  if (
    !uuid(row?.localId) ||
    !short(row.path, 3000) ||
    !stamp(row.addedAt) ||
    typeof row.fingerprint !== "string" ||
    !/^d1:\d{1,16}:[a-f0-9]{64}$/.test(row.fingerprint)
  )
    return;
  try {
    validateRelativePath(row.path);
  } catch {
    return;
  }
  return {
    localId: row.localId,
    path: row.path,
    fingerprint: row.fingerprint,
    addedAt: row.addedAt,
  };
}

// Keep custom artwork out of the frequently rewritten settings file. No
// user-supplied path is ever opened; only content-addressed raster images.
const types = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
async function imageName(blob) {
  if (!(blob instanceof Blob) || !blob.size || blob.size > MAX_COVER) return;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  const ext = head.startsWith("\xff\xd8\xff")
    ? "jpeg"
    : head.startsWith("\x89PNG\r\n\x1a\n")
      ? "png"
      : head.startsWith("RIFF") && head.slice(8) === "WEBP"
        ? "webp"
        : "";
  if (!ext) return;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return (
    Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("") +
    "." +
    ext
  );
}
async function artwork(root, create) {
  const dir = await root.getDirectoryHandle(".dowlit", { create });
  return dir.getDirectoryHandle("art", { create });
}
// Art IDs are immutable. Re-use a verified file on frequent player updates
// without reading and hashing every custom cover every few seconds.
const savedArt = new Map();
async function saveArt(root, rootId, art) {
  const key = rootId + ":" + art;
  const previous = savedArt.get(key);
  if (previous) {
    try {
      const dir = await artwork(root, false);
      const file = await (await dir.getFileHandle(previous.name)).getFile();
      if (
        file.size === previous.size &&
        file.lastModified === previous.modified
      )
        return previous.name;
    } catch (error) {
      if (error.name !== "NotFoundError") throw error;
    }
  }
  const row = await db.get("meta", "book-art:" + rootId + ":" + art);
  const name = await imageName(row?.blob);
  if (!name) return;
  const dir = await artwork(root, true);
  const conflict = () => {
    throw Error("Проверьте обложку в .dowlit/art.");
  };
  try {
    const existing = await (await dir.getFileHandle(name)).getFile();
    if (existing.size !== row.blob.size || (await imageName(existing)) !== name)
      conflict();
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
    await writeManagedFile(dir, name, row.blob, conflict);
  }
  const file = await (await dir.getFileHandle(name)).getFile();
  if (savedArt.size >= 512) savedArt.delete(savedArt.keys().next().value);
  savedArt.set(key, { name, size: file.size, modified: file.lastModified });
  return name;
}
async function readArt(root, name) {
  if (
    !root ||
    typeof name !== "string" ||
    !/^[a-f0-9]{64}\.(jpeg|png|webp)$/.test(name)
  )
    return;
  try {
    const dir = await artwork(root, false);
    const file = await (await dir.getFileHandle(name)).getFile();
    if ((await imageName(file)) === name)
      return new Blob([await file.arrayBuffer()], {
        type: types[name.split(".")[1]],
      });
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
}

export async function captureUI(rootId, { root, history = true } = {}) {
  const prefs = {},
    hall = {},
    variants = {},
    details = [],
    art = new Map();
  for (const [key, clean] of Object.entries(preferences)) {
    const raw = localStorage.getItem(key);
    if (raw === null) continue;
    const value = clean(
      raw.startsWith("{") || raw.startsWith("[") ? parse(raw) : raw,
    );
    if (value !== undefined) prefs[key] = value;
  }
  const rule = parse(localStorage.getItem(filing + rootId));
  const rules = hallRules(
    parse(localStorage.getItem(shelves + rootId)),
    rootId,
  );
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(variant)) {
      const id = scoped(key.slice(variant.length), rootId);
      const selected = scoped(localStorage.getItem(key), rootId);
      if (validVariant(id, selected)) variants[id] = selected;
      continue;
    }
    const prefix = key?.startsWith(audio)
      ? audio
      : key?.startsWith(text)
        ? text
        : null;
    if (!prefix) continue;
    const id = scoped(key.slice(prefix.length), rootId);
    if (prefix === audio ? !hash(id) : !uuid(id)) continue;
    const value = hallPosition(id, parse(localStorage.getItem(key)), history);
    if (value) hall[id] = value;
  }
  const links = new Set([
    ...Object.keys(hall),
    ...Object.keys(variants),
    ...Object.values(variants),
    ...Object.keys(rules?.books || {}),
  ]);
  for (const row of (await infoForRows(rootId)).values()) {
    const item = info(row);
    if (!item) continue;
    if (root && uuid(row.cover)) {
      if (!art.has(row.cover))
        art.set(row.cover, await saveArt(root, rootId, row.cover));
      item.image = art.get(row.cover);
    }
    links.add(item.localId);
    details.push(item);
  }
  const inventory =
    [...links].some(uuid) && (await db.get("meta", "file-identity:" + rootId));
  const rows = inventory
    ? [...inventory.files, ...inventory.missing, ...(inventory.hints || [])]
    : [];
  // Keep all names of identical copies. If the customized one is missing
  // after reinstall the other copy must not inherit its notes or cover.
  const referenced = new Set(
    rows.filter((row) => links.has(row.localId)).map((row) => row.fingerprint),
  );
  const identities = rows
    .filter((row) => referenced.has(row.fingerprint))
    .map(identity)
    .filter(Boolean);
  return {
    version: 1,
    prefs,
    rules,
    hall,
    variants,
    details,
    identities,
    reader: readerStyle(await db.get("meta", "reader-style")),
    mask: mask(rule?.mask) ? rule.mask : undefined,
  };
}

// Reconnecting a folder never replaces newer local preferences or progress.
// Neither power permissions nor automatic file moves can be enabled by a file.
export async function restoreUI(rootId, data, { root, history = true } = {}) {
  if (!rootId || data?.version !== 1) return false;
  const pending = [],
    stored = new Map();
  function add(key, value) {
    if (value !== undefined && localStorage.getItem(key) === null)
      stored.set(
        key,
        typeof value === "string" ? value : JSON.stringify(value),
      );
  }
  for (const [key, clean] of Object.entries(preferences))
    add(key, clean(data.prefs?.[key]));
  const reader = readerStyle(data.reader);
  if (reader && !(await db.get("meta", "reader-style")))
    pending.push({ key: "reader-style", ...reader });
  if (mask(data.mask)) add(filing + rootId, { mask: data.mask, auto: false });
  add(shelves + rootId, hallRules(data.rules, null, rootId));
  if (record(data.variants))
    for (const [id, selected] of Object.entries(data.variants))
      if (validVariant(id, selected))
        add(variant + JSON.stringify([rootId, id]), [rootId, selected]);
  if (record(data.hall))
    for (const [id, v] of Object.entries(data.hall))
      add(
        (hash(id) ? audio : text) + JSON.stringify([rootId, id]),
        hallPosition(id, v, history),
      );

  const key = "file-identity:" + rootId;
  const inventory = await db.get("meta", key);
  if (!inventory) {
    const hints = list(data.identities, 100000).map(identity).filter(Boolean);
    if (hints.length) pending.push({ key, files: [], missing: [], hints });
  }
  const exists = await infoForRows(rootId),
    art = new Map();
  for (const row of list(data.details, 100000)) {
    const item = info(row);
    if (!item || exists.has(item.localId)) continue;
    if (row.image && !art.has(row.image)) {
      const blob = await readArt(root, row.image);
      const id = blob ? crypto.randomUUID() : "";
      if (blob) pending.push({ key: "book-art:" + rootId + ":" + id, blob });
      art.set(row.image, id);
    }
    exists.set(item.localId, item);
    pending.push({
      ...item,
      key: "book-info:" + rootId + ":" + item.localId,
      cover: art.get(row.image) || "",
    });
  }
  if (pending.length) await db.putMany("meta", pending);
  for (const [key, value] of stored) {
    if (localStorage.getItem(key) !== null) continue;
    localStorage.setItem(key, value);
  }
  if (stored.size)
    window.dispatchEvent(new Event("dowlit-preferences-restored"));
  return Boolean(stored.size || pending.length);
}

export function watchUI(callback, { crossTab = true } = {}) {
  function changed(event) {
    if (typeof event.detail === "string") return callback(event.detail);
    const key = event.detail?.key || event.key;
    if (!key || Object.hasOwn(preferences, key)) return callback();
    for (const prefix of [filing, shelves])
      if (key.startsWith(prefix)) {
        const rootId = key.slice(prefix.length);
        if (prefix !== shelves || uuid(rootId)) callback(rootId);
        return;
      }
    for (const prefix of [audio, text, variant])
      if (key.startsWith(prefix)) {
        const pair = parse(key.slice(prefix.length));
        if (Array.isArray(pair) && typeof pair[0] === "string")
          callback(pair[0]);
      }
  }
  if (crossTab) window.addEventListener("storage", changed);
  window.addEventListener("dowlit-ui-change", changed);
  return () => {
    window.removeEventListener("storage", changed);
    window.removeEventListener("dowlit-ui-change", changed);
  };
}
