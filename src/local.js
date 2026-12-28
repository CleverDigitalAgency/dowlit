import { watchProfiles } from "./portable-client.js";
import { openOriginals } from "./originals-ui.js";
import { openOptimizer } from "./optimizer-ui.js";
import { openCleanup } from "./cleanup-ui.js";
import { listImportedOriginals } from "./import-originals.js";
import { searchFilter, narratorCredit } from "./cabinet-shelves.js";
import { audioBatchEditor } from "./audio-batch-ui.js";
import { listening } from "./listening.js";
import { watchFolder } from "./folder-watch.js";
import {
  getCatalogOptions,
  getCatalogStatus,
  listEditions,
} from "./audio-catalog.js";
import { openGroups } from "./audio-groups.js";
import { infoForRows } from "./book-info.js";
import { openDeviceCopy } from "./local-device.js";
import { renderBookRows, visibleBooks } from "./local-book-rows.js";
import {
  groupLocalBooks,
  groupOriginals,
  scanFolder,
} from "./cabinet-catalog.js";
import {
  previewLibraryLayout,
  applyLibraryLayout,
} from "./library-migration.js";
import * as localFiles from "./local-files.js";
import { listArchive, extractArchive } from "./archive.js";
import {
  detectMetadataFormat,
  readMetadata,
  writeMetadata,
} from "./metadata.js";
import { formatBytes, safeSegment } from "./core.js";
import { startLocalProcessing } from "./postprocess.js";
import { db } from "./db.js";
import { createFolderAddress } from "./folder-address.js";

const shell = parent !== window ? parent.dowlitShell : null;
const $ = (id) => document.getElementById(id);
const paths = {
  send: "M21 3 3 10l7 3 3 8L21 3ZM10 13 21 3",
  heart:
    "M20.8 4.7a5.5 5.5 0 0 0-7.8 0l-1 1-1-1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.5a5.5 5.5 0 0 0 0-7.8Z",
  folder: "M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v10H3V6Z",
  library: "M4 4h5v16H4zM11 4h4v16h-4zM17 5l3-1 3 15-3 1z",
  book: "M4 3h14v18H6a3 3 0 0 1-3-3V5a2 2 0 0 1 1-2ZM3 17h15M7 7h7",
  sparkles: "m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3Z",
  download: "M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  settings: "M4 6h7m4 0h5M4 12h2m4 0h10M4 18h11m4 0h1M11 3v6M6 9v6m9 0v6",
  leaf: "M20 3C8 2 3 7 5 14c2 7 12 8 15-11ZM3 21 15 9",
  shield: "m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Zm-4 9 3 3 5-6",
  headphones: "M3 14v-3a9 9 0 0 1 18 0v3M3 13h4v8H3zM17 13h4v8h-4z",
  archive: "M3 3h18v5H3zM5 8v13h14V8M10 12h4M12 12v4",
  tag: "M3 3h8l11 11-8 8L3 11V3Zm4 4h.01",
  edit: "m16 3 5 5L9 20H4v-5L16 3Zm-3 3 5 5",
  refresh: "M20 7a9 9 0 0 0-15-2L2 8m0-6v6h6M4 17a9 9 0 0 0 15 2l3-3m0 6v-6h-6",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0Zm-1 6 5 5",
  list: "M9 5h12M9 12h12M9 19h12M3 5h1M3 12h1M3 19h1",
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  alert: "m12 3 10 18H2L12 3Zm0 6v5m0 3v.01",
  x: "m6 6 12 12M6 18 18 6",
  "arrow-right": "M4 12h16m-6-6 6 6-6 6",
  check: "m5 12 4 4L19 6",
  "check-circle": "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-13 0 3 3 5-6",
  image: "M3 3h18v18H3zM3 17l6-6 4 4 3-3 5 5M8 7h.01",
  file: "M14 2H5v20h14V7l-5-5Zm0 0v5h5M8 12h8M8 16h6",
};
function icon(name) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [k, v] of Object.entries({
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.6",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  }))
    s.setAttribute(k, v);
  const p = document.createElementNS(s.namespaceURI, "path");
  p.setAttribute("d", paths[name] || paths.file);
  s.append(p);
  return s;
}
function hydrate() {
  document.querySelectorAll("[data-icon]").forEach((e) => {
    if (!e.children.length) e.append(icon(e.dataset.icon));
  });
}
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = String(text);
  return e;
}
function btn(label, action, ico, cls = "button button-outline button-small") {
  const b = el("button", cls);
  b.type = "button";
  if (action) b.dataset.action = action;
  if (ico) b.append(icon(ico));
  if (label) b.append(document.createTextNode(label));
  return b;
}
function plural(n, a, b, c) {
  return `${n} ${n % 100 >= 11 && n % 100 <= 14 ? c : n % 10 === 1 ? a : n % 10 >= 2 && n % 10 <= 4 ? b : c}`;
}
function filesCount(n) {
  return plural(n, "файл", "файла", "файлов");
}
function displayError(error) {
  if (error?.name === "AbortError") return;
  const message = error?.message || String(error),
    dialog = document.querySelector("dialog[open]");
  if (dialog) {
    let notice = dialog.querySelector(".dialog-inline-error");
    if (!notice) {
      notice = el("div", "notice dialog-inline-error");
      notice.setAttribute("role", "alert");
      (dialog.querySelector("h2") || dialog.firstChild).after(notice);
    }
    notice.textContent = message;
    notice.scrollIntoView({ block: "nearest" });
  } else {
    $("local-error-text").textContent = message;
    $("local-error").hidden = false;
  }
}
let toastTimer;
function toast(text) {
  $("local-toast-text").textContent = text;
  $("local-toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $("local-toast").hidden = true;
  }, 4200);
}
let localRootId = null,
  savedDirectories = [],
  folderChanging = false;
let root = null,
  rows = [],
  visible = [],
  selected = new Set(),
  kind = "all",
  view = "books",
  activeBooks = null,
  syncBookSelection = null,
  copyingToDevice = false,
  operation = null,
  scanController = null,
  editor = null,
  renameRows = [],
  renamePlan = [],
  renameTemplate = "",
  archivePlans = [],
  coverUrl = null;
const expandedBooks = new Set();
const fields = {
  title: "Название",
  artist: "Автор / исполнитель",
  album: "Альбом",
  albumArtist: "Автор альбома",
  narrator: "Чтец",
  composer: "Композитор",
  genre: "Жанр",
  year: "Год",
  track: "Номер трека",
  disc: "Номер диска",
  comment: "Описание / комментарий",
  language: "Язык",
  series: "Серия",
  seriesIndex: "Номер в серии",
};
const ebookFields = [
  "title",
  "artist",
  "genre",
  "year",
  "comment",
  "language",
  "series",
  "seriesIndex",
];
async function background(action, payload = {}) {
  try {
    const r = await chrome.runtime.sendMessage({ action, ...payload });
    return r?.ok ? r.data : null;
  } catch {
    return null;
  }
}
function selectedRows() {
  return rows.filter((r) => selected.has(r.id));
}
function isZip(row) {
  return /\.zip$/i.test(row.name);
}
function editableFormat(row) {
  return detectMetadataFormat(row.name);
}
function setBusy(kind, title) {
  if (operation)
    throw new Error("Дождитесь завершения текущей операции или остановите её.");
  operation = { kind, controller: new AbortController(), title };
  document.body.classList.add("local-busy");
  // Disable file actions immediately, before the first asynchronous read.
  // Waiting for render() leaves a race during the portable profile scan.
  renderSelection();
  $("operation-panel").hidden = false;
  $("operation-title").textContent = title;
  $("operation-detail").textContent = "Подготовка…";
  $("operation-progress").style.width = "0%";
  return operation;
}
function updateProgress(detail, pct) {
  $("operation-detail").textContent = detail || "";
  if (Number.isFinite(pct))
    $("operation-progress").style.width = `${Math.max(0, Math.min(100, pct))}%`;
}
function endBusy(op) {
  if (operation !== op) return;
  operation = null;
  document.body.classList.remove("local-busy");
  $("operation-panel").hidden = true;
  renderSelection();
  renderDirectoryTabs();
}
function assertIdle() {
  if (operation || folderChanging || copyingToDevice)
    throw new Error(
      "Сейчас выполняется другая операция. Дождитесь её завершения.",
    );
}
function showDialog(id) {
  const d = $(id);
  d.querySelector(".dialog-inline-error")?.remove();
  if (!d.open) d.showModal();
}
function loading(text) {
  const d = el("div", "loading-placeholder");
  d.append(el("span", "spinner"), el("span", "", text));
  return d;
}
async function refreshDirectories() {
  savedDirectories = await localFiles.listLibraryDirectories();
  renderDirectoryTabs();
}
const audio = listening({ showError: displayError });
const playable = new Map();
function setPlayable(editions) {
  activeBooks = null;
  playable.clear();
  for (const edition of editions)
    for (const track of edition.tracks)
      playable.set(track.path, { edition, track });
}
const portableToggle = $("portable-enabled"),
  historyToggle = $("portable-history");
function showOptions(options, warning = "") {
  portableToggle.checked = !!options.portable;
  historyToggle.checked = options.portable && options.history;
  historyToggle.disabled = !options.portable;
  $("portable-mode").textContent = warning
    ? "Нужно проверить"
    : options.portable
      ? "В папке и в Chrome"
      : "Только в Chrome";
  $("portable-error").hidden = !warning;
  $("portable-error").textContent = warning;
  if (warning) $("portable").open = true;
}
async function updateIndex(result) {
  const controls = [portableToggle, historyToggle];
  controls.forEach((n) => (n.disabled = true));
  try {
    // Embedded Files uses the cabinet's snapshot scheduler.
    if (result.options.portable && window === parent) {
      try {
        const { writeSnapshot } = await import("./cabinet-sqlite.js");
        await writeSnapshot(localRootId);
      } catch (error) {
        result.warning = [
          result.warning,
          "Не удалось обновить library.sqlite. " + error.message,
        ]
          .filter(Boolean)
          .join(" ");
      }
    } else if (result.options.portable) {
      // catalogChanged precedes reader sync. A large import may still have
      // been running when the cabinet's first snapshot timer fired.
      chrome.runtime
        .sendMessage({ event: "readingChanged", rootId: localRootId })
        .catch(() => {});
    }
    showOptions(result.options, result.warning);
    renderFiles();
    await audio.refresh();
  } catch (error) {
    showOptions(await getCatalogOptions(localRootId), error.message);
    if (error.name === "AbortError") throw error;
  } finally {
    portableToggle.disabled = false;
  }
}
// Another view can finish changing portability after Files is already visible.
const catalogEvents = new BroadcastChannel("dowlit-player");
catalogEvents.onmessage = async ({ data }) => {
  if (
    data?.event !== "catalogChanged" ||
    !localRootId ||
    data.rootId !== localRootId ||
    operation ||
    folderChanging
  )
    return;
  try {
    const status = await getCatalogStatus(data.rootId);
    if (data.rootId === localRootId && !operation && !folderChanging)
      showOptions(status.options, status.warning);
  } catch (error) {
    displayError(error);
  }
};
async function changePortable() {
  if (operation || folderChanging) {
    showOptions(await getCatalogOptions(localRootId));
    throw new Error("Дождитесь завершения работы с папкой.");
  }
  const options = {
    portable: portableToggle.checked,
    history: portableToggle.checked && historyToggle.checked,
  };
  await scan({ options });
}
for (const toggle of [portableToggle, historyToggle])
  toggle.onchange = () => changePortable().catch(displayError);
const folderAddress = createFolderAddress({
  toast,
  refresh: refreshDirectories,
  showError: displayError,
});
function renderDirectoryTabs() {
  const activeId = root ? localFiles.getLibraryRootId(root) : null;
  $("folder-indicator").textContent = root?.name || "Папка не выбрана";
  folderAddress.render(activeId ? { rootId: activeId, name: root.name } : null);
  $("destination-tabs").replaceChildren(
    ...savedDirectories.map((entry) => {
      const active = entry.rootId === activeId;
      const sameName = savedDirectories.filter((x) => x.name === entry.name);
      const label =
        sameName.length > 1
          ? `${entry.name} · ${sameName.findIndex((x) => x.rootId === entry.rootId) + 1}`
          : entry.name;
      const button = btn(
        label,
        "select-folder",
        "folder",
        `destination-tab${active ? " active" : ""}`,
      );
      button.dataset.rootId = entry.rootId;
      button.setAttribute("aria-pressed", String(active));
      button.title = `Открыть коллекцию «${entry.name}»`;
      button.disabled = folderChanging || !!operation;
      return folderAddress.tab(button, entry, active);
    }),
  );
  $("folder-button-label").textContent = savedDirectories.length
    ? "+ Папка"
    : "Выбрать папку";
}
async function activateFolder(handle) {
  if (!handle)
    throw new Error(
      "Доступ к папке не разрешён. Выберите её вкладку и разрешите доступ.",
    );
  root = handle;
  // Identical filenames from different roots must never reuse each other's tags.
  rows = [];
  activeBooks = null;
  expandedBooks.clear();
  importedSources = [];
  sourceByPath.clear();
  $("import-originals").hidden = true;
  playable.clear();
  selected.clear();
  localRootId = localFiles.getLibraryRootId(root);
  kind = "all";
  $("local-search").value = "";
  $("local-format").value = "";
  if (shell) await shell.openFolder(localRootId);
  if (!shell || !savedDirectories.length) {
    const result = await chrome.runtime.sendMessage({
      action: "updateSettings",
      settings: { destination: "folder" },
    });
    if (!result?.ok)
      displayError(
        new Error(
          result?.error ||
            "Папка открыта, но место новых загрузок не обновилось.",
        ),
      );
  }
  $("permission-message").hidden = true;
  await refreshDirectories();
  await scan();
}
async function chooseFolder() {
  assertIdle();
  folderChanging = true;
  const selection = localFiles.chooseLibraryDirectory({
    activate: !shell || !savedDirectories.length,
  });
  try {
    renderDirectoryTabs();
    await activateFolder(await selection);
  } catch (e) {
    if (e?.name !== "AbortError") {
      $("permission-message").textContent = e.message;
      $("permission-message").hidden = false;
      displayError(e);
    }
  } finally {
    folderChanging = false;
    renderDirectoryTabs();
    renderSelection();
  }
}
async function selectFolder(target) {
  assertIdle();
  folderChanging = true;
  const selection = (
    shell
      ? localFiles.getLibraryDirectoryById
      : localFiles.selectLibraryDirectory
  )(target.dataset.rootId, {
    requestPermission: true,
  });
  try {
    renderDirectoryTabs();
    await activateFolder(await selection);
  } finally {
    folderChanging = false;
    renderDirectoryTabs();
    renderSelection();
  }
}
const watcher = watchFolder({
  enabled: () =>
    !!root &&
    !operation &&
    !folderChanging &&
    (!shell || !window.frameElement.hidden) &&
    !document.querySelector("dialog[open]"),
  onChange: () => scan().catch(displayError),
  onDenied: () => {
    $("permission-message").hidden = false;
  },
});
async function scan({ renames, options, completed } = {}) {
  if (!root) throw new Error("Сначала выберите папку с книгами.");
  const op = setBusy("scan", "Читаем вашу папку");
  scanController = op.controller;
  portableToggle.disabled = historyToggle.disabled = true;
  try {
    const old = new Map(rows.map((r) => [r.path, r]));
    const result =
      completed ||
      (await scanFolder(localFiles.getLibraryRootId(root), root, {
        renames,
        options,
        signal: op.controller.signal,
        onProgress: (p) =>
          updateProgress(`${p.count || 0} файлов · ${p.path || ""}`),
      }));
    const info = await infoForRows(localFiles.getLibraryRootId(root));
    rows = result.rows.map((r) => {
      r.bookFields = info.get(r.localId)?.fields;
      const prior = old.get(r.path);
      return prior?.tags &&
        prior.lastModified === r.lastModified &&
        prior.size === r.size
        ? { ...r, tags: prior.tags }
        : r;
    });
    localRootId = localFiles.getLibraryRootId(root) || null;
    setPlayable(result.editions);
    await refreshOriginals();
    if (localRootId) {
      for (let offset = 0; offset < rows.length; offset += 75) {
        if (op.controller.signal.aborted)
          throw new DOMException("Сканирование остановлено", "AbortError");
        await Promise.all(
          rows.slice(offset, offset + 75).map(async (row) => {
            const cache = await db.get("meta", cacheKey(row.path));
            if (
              cache &&
              cache.size === row.size &&
              cache.lastModified === row.lastModified
            )
              row.cachedFields = cache.fields;
          }),
        );
      }
    }
    render();
    await updateIndex(result);
    watcher.start(root, rows);
    updateProgress(`${filesCount(rows.length)} в каталоге`, 100);
  } finally {
    if (portableToggle.disabled) {
      portableToggle.disabled = false;
      showOptions(await getCatalogOptions(localFiles.getLibraryRootId(root)));
    }
    endBusy(op);
    scanController = null;
  }
}
function render() {
  const ready = !!root;
  $("local-welcome").hidden = ready;
  $("local-content").hidden = !ready;
  renderDirectoryTabs();
  if (!ready) return;
  $("local-count").textContent = rows.length;
  $("local-subtitle").textContent =
    `${root.name} · Ваша папка, ваши файлы. Можно навести порядок.`;
  $("stat-files").textContent = rows.length;
  $("stat-size").textContent = formatBytes(
    rows.reduce((n, r) => n + (Number(r.size) || 0), 0),
  );
  $("stat-audio").textContent = rows.filter((r) => r.kind === "audio").length;
  $("stat-text").textContent = rows.filter((r) => r.kind === "text").length;
  $("stat-archives").textContent = rows.filter(isZip).length;
  const format = $("local-format"),
    old = format.value,
    values = [
      ...new Set(
        rows.map((r) =>
          (r.extension || r.name.split(".").pop() || "").toLowerCase(),
        ),
      ),
    ].sort();
  format.replaceChildren();
  const all = el("option", "", "Все");
  all.value = "";
  format.append(all);
  for (const value of values) {
    const o = el("option", "", value.toUpperCase());
    o.value = value;
    format.append(o);
  }
  format.value = values.includes(old) ? old : "";
  renderFiles();
}
function fileMatches(row, matches) {
  const info = playable.get(row.path);
  const tags = row.tags?.fields || row.cachedFields || {};
  return matches(
    ...Object.values(row.bookFields || {}),
    row.name,
    row.path,
    row.title,
    row.author,
    row.series,
    row.seriesIndex,
    tags.narrator || info?.track.narrator || row.narrator,
    info?.track.title,
    info?.track.searchTags,
    info?.edition.title,
    info?.edition.author,
    info?.edition.narrator,
    info?.edition.version,
    ...Object.values(tags),
  );
}
let importedSources = [];
const sourceByPath = new Map();
async function refreshOriginals() {
  const id = localRootId;
  const records = await listImportedOriginals(id, rows).catch(() => {
    toast("Не удалось прочитать список исходников. Обновите файлы.");
    return [];
  });
  if (id !== localRootId) return;
  importedSources = records;
  sourceByPath.clear();
  for (const record of records)
    if (record.matched) sourceByPath.set(record.path, record);
  const button = $("import-originals");
  button.hidden = !records.length;
  button.textContent =
    "Исходники · " + groupOriginals(records, rows, playable).length;
  button.title = "Проверить исходники · " + filesCount(records.length);
}
function showOriginals(selectedPath) {
  try {
    assertIdle();
    if (!localRootId || localFiles.getLibraryRootId(root) !== localRootId)
      return;
    openOriginals({
      rootId: localRootId,
      root,
      groups: groupOriginals(importedSources, rows, playable),
      selectedKey: sourceByPath.get(selectedPath)?.key,
      icon,
      filesCount,
      async onChange() {
        await refreshOriginals();
        renderFiles();
      },
    });
  } catch (error) {
    displayError(error);
  }
}
$("import-originals").onclick = () => showOriginals();

function editLocalBook(book) {
  assertIdle();
  if (book.kind === "audio")
    return editAudio(book.files, { title: book.title, book: true });
  return openRename(book.files);
}

function sendLocalBook(book) {
  assertIdle();
  if (!localRootId || localFiles.getLibraryRootId(root) !== localRootId)
    throw Error("Обновите список файлов и выберите книгу заново.");
  openDeviceCopy({
    book: { ...book, rootId: localRootId },
    root,
    filesCount,
    icon,
    onBusy(value) {
      copyingToDevice = value;
    },
  });
}

function renderFiles() {
  const q = $("local-search").value.trim(),
    matches = searchFilter(q),
    format = $("local-format").value,
    sort = $("local-sort").value;
  visible = rows.filter(
    (r) =>
      (kind === "all" || (kind === "archive" ? isZip(r) : r.kind === kind)) &&
      (!format ||
        (r.extension || r.name.split(".").pop() || "").toLowerCase() ===
          format) &&
      (!q || fileMatches(r, matches)),
  );
  // Hidden matches must not leak into a bulk rename or tag edit.
  if (selected.size) {
    const shown = new Set(visible.map((row) => row.id));
    for (const id of selected) if (!shown.has(id)) selected.delete(id);
  }
  const list = $("local-files");
  list.className = "local-files " + view;
  syncBookSelection = null;
  let summary = filesCount(visible.length);
  if (view === "books") {
    activeBooks ??= groupLocalBooks(rows, playable);
    const groups = visibleBooks(activeBooks, visible, sort);
    const count = groups.filter(({ book }) => book.kind !== "file").length;
    if (count)
      summary = plural(count, "книга", "книги", "книг") + " · " + summary;
    syncBookSelection = renderBookRows({
      list,
      groups,
      selected,
      expanded: expandedBooks,
      icon,
      filesCount,
      renderRow,
      renderSelection,
      edit: editLocalBook,
      optimize: (book) => optimize(book.paths),
      send: sendLocalBook,
      displayError,
      revealMatches: !!q || !!format,
    });
  } else {
    const compare = new Intl.Collator("ru", { numeric: true }).compare;
    visible.sort((a, b) =>
      sort === "size"
        ? b.size - a.size
        : sort === "modified"
          ? b.lastModified - a.lastModified
          : sort === "name"
            ? compare(a.name, b.name)
            : compare(a.path, b.path),
    );
    list.replaceChildren(...visible.map(renderRow));
  }
  $("local-empty").hidden = !!visible.length;
  $("local-files").hidden = !visible.length;
  $("local-visible-count").textContent = summary;
  $("local-footer-count").textContent =
    `Показано ${visible.length} из ${rows.length}`;
  document.querySelectorAll("[data-kind]").forEach((b) => {
    b.classList.toggle("active", b.dataset.kind === kind);
    b.setAttribute("aria-pressed", String(b.dataset.kind === kind));
  });
  document.querySelectorAll("[data-view]").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === view);
    b.setAttribute("aria-pressed", String(b.dataset.view === view));
  });
  renderSelection();
}
function renderRow(row) {
  const article = el("article", "local-file-row");
  article.dataset.fileId = row.id;
  const checkbox = el("input");
  checkbox.type = "checkbox";
  checkbox.checked = selected.has(row.id);
  checkbox.dataset.selectId = row.id;
  checkbox.setAttribute("aria-label", `Выбрать ${row.name}`);
  const entry = playable.get(row.path);
  const graphic = el(entry ? "button" : "div", `local-file-icon ${row.kind}`);
  graphic.append(
    icon(
      isZip(row)
        ? "archive"
        : row.kind === "audio"
          ? "headphones"
          : row.kind === "text"
            ? "book"
            : "file",
    ),
    el(
      "small",
      "",
      (row.extension || row.name.split(".").pop() || "").slice(0, 8),
    ),
  );
  if (entry) {
    graphic.classList.add("listen-file");
    graphic.replaceChildren(document.createTextNode("▶"));
    graphic.title = "Слушать " + row.name;
    graphic.setAttribute("aria-label", graphic.title);
    graphic.onclick = () =>
      audio.open(entry.edition, "play", entry.track.id).catch(displayError);
  }
  const main = el("div", "local-file-main"),
    name = btn(row.name, "open-file", null, "local-file-name");
  name.dataset.rowId = row.id;
  name.title = row.name;
  main.append(name);
  const title = row.tags?.fields?.title || row.cachedFields?.title || row.title,
    author = row.tags?.fields?.artist || row.cachedFields?.artist || row.author;
  const narrator =
    row.tags?.fields?.narrator ||
    row.cachedFields?.narrator ||
    entry?.track.narrator ||
    row.narrator;
  if (title || author || narrator)
    main.append(
      el(
        "div",
        "local-file-author",
        [author, title, narratorCredit(narrator)].filter(Boolean).join(" · "),
      ),
    );
  const path = el(
    "div",
    "local-file-path",
    row.relativeDirectory || "Корневая папка",
  );
  path.title = row.path;
  main.append(path);
  const original = sourceByPath.get(row.path);
  if (original) {
    const link = btn("Исходник", null, null, "original-link");
    link.title = "Проверить исходный файл — " + original.originalPath;
    link.onclick = (event) => {
      event.stopPropagation();
      showOriginals(row.path);
    };
    main.append(link);
  }
  const format = el(
    "div",
    "local-file-format",
    (row.extension || "").toUpperCase(),
  );
  format.append(
    el(
      "span",
      "",
      editableFormat(row)
        ? "Теги доступны"
        : isZip(row)
          ? "Можно распаковать"
          : "Только чтение",
    ),
  );
  const actions = el("div", "local-file-actions");
  const open = btn(
    "",
    isZip(row) ? "open-archive" : "open-file",
    isZip(row) ? "archive" : editableFormat(row) ? "tag" : "file",
    "icon-button",
  );
  open.dataset.rowId = row.id;
  open.title = isZip(row)
    ? "Посмотреть и распаковать"
    : editableFormat(row)
      ? "Редактировать сведения"
      : "Сведения о файле";
  open.setAttribute("aria-label", `${open.title}: ${row.name}`);
  const rename = btn("", "rename-file", "edit", "icon-button");
  rename.dataset.rowId = row.id;
  rename.title = "Переименовать";
  rename.setAttribute("aria-label", `Переименовать ${row.name}`);
  actions.append(open, rename);
  article.append(
    checkbox,
    graphic,
    main,
    format,
    el("div", "local-file-size", formatBytes(row.size)),
    actions,
  );
  return article;
}
function renderSelection() {
  syncBookSelection?.(!!operation || folderChanging);
  $("organize-library").disabled = !!operation || !rows.length;
  $("optimize-library").disabled = !!operation || !root;
  $("cleanup-library").disabled = !!operation || !root;
  $("optimize-label").textContent = selected.size
    ? "Оптимизировать выбранные"
    : "Оптимизировать";
  const chosen = selectedRows(),
    n = chosen.length,
    shown = visible.filter((r) => selected.has(r.id)).length;
  const audioCount = (n ? chosen : visible).filter(
    (r) => r.kind === "audio",
  ).length;
  const batch = $("audio-batch");
  $("local-batch-label").textContent =
    view === "books" && !n
      ? "Имена и теги · " + filesCount(audioCount)
      : "Имена и теги";
  batch.hidden = view === "books" && !audioCount;
  $("audio-groups").hidden = view === "books" && !audioCount;
  batch.disabled = !!operation || !audioCount;
  $("audio-groups").disabled = !!operation || !audioCount;
  batch.title = audioCount
    ? (n ? "Выбранные аудиофайлы" : "Все показанные аудиофайлы") +
      " · " +
      audioCount
    : "Выберите аудиофайлы для обработки";
  $("local-selected-count").textContent = n ? `Выбрано: ${n}` : "";
  $("select-all-local").checked = !!visible.length && shown === visible.length;
  $("select-all-local").indeterminate = shown > 0 && shown < visible.length;
  for (const action of [
    "edit-selected",
    "rename-selected",
    "extract-selected",
  ]) {
    const b = document.querySelector(`[data-action="${action}"]`);
    b.hidden =
      view === "books" &&
      (!n || (action === "extract-selected" && !chosen.some(isZip)));
    b.disabled =
      !!operation ||
      !n ||
      (action === "extract-selected" && !chosen.some(isZip));
  }
}
function resetFilters() {
  kind = "all";
  $("local-search").value = "";
  $("local-format").value = "";
  renderFiles();
}
function cacheKey(path) {
  return `local-tags:${localRootId}:${encodeURIComponent(path)}`;
}
async function cacheTags(row, file, tags) {
  if (!localRootId || !tags.supported) return;
  const fields = Object.fromEntries(
    Object.entries(tags.fields || {})
      .filter(([, v]) => typeof v === "string")
      .map(([k, v]) => [k, v.slice(0, 10000)]),
  );
  await db.put("meta", {
    key: cacheKey(row.path),
    size: file.size,
    lastModified: file.lastModified,
    hasCover: !!tags.cover?.data?.length,
    fields,
    format: tags.format,
  });
  row.cachedFields = fields;
  activeBooks = null;
}
function supports(tags) {
  return (
    tags.editableFields ||
    tags.supportedFields ||
    (tags.format === "epub" || tags.format === "fb2"
      ? ebookFields
      : Object.keys(fields))
  );
}
async function readRow(row) {
  const file = await row.handle.getFile(),
    tags = await readMetadata(file, { filename: row.name });
  row.tags = { ...tags, cover: undefined };
  await cacheTags(row, file, tags);
  return {
    row,
    file,
    tags,
    snapshot: { size: file.size, lastModified: file.lastModified },
  };
}
function renderReadonly(row, tags) {
  $("metadata-loading").replaceChildren();
  const note = el(
    "div",
    "readonly-note",
    tags?.supported && !tags.editable
      ? "Структура этого файла доступна только для чтения. Изменять теги в нём небезопасно."
      : `Для ${row.extension?.toUpperCase() || "этого формата"} редактирование внутренних метаданных пока не поддерживается. Файл можно переименовать или переместить по шаблону; содержимое останется неизменным.`,
  );
  const dl = el("dl", "readonly-facts");
  for (const [label, value] of [
    ["Имя", row.name],
    ["Путь", row.path],
    ["Размер", formatBytes(row.size)],
    ["Изменён", new Date(row.lastModified).toLocaleString("ru")],
    ...Object.entries(tags?.fields || {})
      .filter(([, v]) => v)
      .map(([k, v]) => [fields[k] || k, v]),
  ])
    dl.append(el("dt", "", label), el("dd", "", value));
  $("metadata-loading").append(note, dl);
  for (const warning of tags?.warnings || [])
    $("metadata-loading").append(el("p", "notice", warning));
  const foot = el("div", "dialog-footer"),
    rename = btn(
      "Переименовать файл",
      "rename-from-readonly",
      "edit",
      "button button-primary",
    );
  rename.dataset.rowId = row.id;
  foot.append(rename);
  $("metadata-loading").append(foot);
}
async function openMetadata(items) {
  assertIdle();
  if (!items.length) return;
  editor = null;
  clearCover();
  $("metadata-edit").hidden = true;
  $("metadata-preview").hidden = true;
  $("metadata-loading").replaceChildren(loading("Читаем метаданные…"));
  $("metadata-title").textContent =
    items.length === 1 ? "Сведения о книге" : "Изменить несколько файлов";
  $("metadata-description").textContent =
    items.length === 1
      ? items[0].path
      : `${filesCount(items.length)} · Изменятся только поля, которые вы включите.`;
  showDialog("metadata-dialog");
  const source = [],
    issues = [];
  for (const row of items) {
    if (!editableFormat(row)) {
      issues.push(`${row.name}: формат доступен только для чтения`);
      continue;
    }
    try {
      const item = await readRow(row);
      source.push(item);
      for (const warning of item.tags.warnings || [])
        issues.push(`${row.name}: ${warning}`);
    } catch (e) {
      issues.push(`${row.name}: ${e.message}`);
    }
  }
  if (!$("metadata-dialog").open) return;
  if (items.length === 1 && (!source.length || !source[0].tags.editable)) {
    renderReadonly(items[0], source[0]?.tags);
    if (issues.length)
      $("metadata-loading").prepend(el("p", "notice", issues.join("\n")));
    return;
  }
  const editable = source.filter((s) => s.tags.supported && s.tags.editable);
  for (const sourceItem of source.filter((s) => !s.tags.editable))
    issues.push(`${sourceItem.row.name}: редактирование недоступно`);
  if (!editable.length) {
    $("metadata-loading").replaceChildren(
      el(
        "p",
        "readonly-note",
        "В выборе нет файлов, метаданные которых можно безопасно изменить.",
      ),
      el("p", "notice", issues.join("\n")),
    );
    return;
  }
  const common = Object.keys(fields).filter((key) =>
    editable.every((s) => supports(s.tags).includes(key)),
  );
  editor = {
    sources: editable,
    fields: common,
    batch: items.length > 1,
    coverChange: undefined,
    changes: null,
    issues,
  };
  $("metadata-loading").replaceChildren();
  $("metadata-edit").hidden = false;
  $("metadata-warnings").hidden = !issues.length;
  $("metadata-warnings").textContent = issues.join("\n");
  renderMetadataFields();
  showCover(editable[0].tags.cover);
  $("cover-description").textContent = editor.batch
    ? "Обложка первого выбранного файла"
    : "Текущая обложка";
  $("reset-cover").hidden = true;
}
function renderMetadataFields() {
  const container = $("metadata-fields");
  container.replaceChildren();
  for (const key of editor.fields) {
    const values = editor.sources.map((s) =>
        String(s.tags.fields?.[key] || ""),
      ),
      same = values.every((v) => v === values[0]);
    const label = el(
        "label",
        `metadata-field${key === "comment" ? " wide" : ""}`,
      ),
      heading = el("span", "metadata-field-title");
    if (editor.batch) {
      const check = el("input");
      check.type = "checkbox";
      check.dataset.enableField = key;
      check.setAttribute(
        "aria-label",
        `Изменить поле «${fields[key]}» во всех выбранных файлах`,
      );
      heading.append(check);
    }
    heading.append(document.createTextNode(fields[key]));
    const input = el(key === "comment" ? "textarea" : "input");
    if (input.tagName === "INPUT") input.type = "text";
    input.dataset.metadataField = key;
    input.value = same ? values[0] : "";
    input.disabled = editor.batch;
    input.placeholder = editor.batch && !same ? "Разные значения" : "";
    if (
      key === "narrator" &&
      !editor.batch &&
      !input.value &&
      editor.sources[0].row.narrator
    ) {
      input.placeholder = "В карточке · " + editor.sources[0].row.narrator;
    }
    input.maxLength = key === "comment" ? 10000 : 1000;
    label.append(heading, input);
    if (editor.batch)
      label.append(
        el(
          "small",
          "metadata-field-note",
          same
            ? "Одинаковое значение во всех файлах"
            : "Сейчас значения отличаются",
        ),
      );
    container.append(label);
  }
}
function clearCover() {
  if (coverUrl) {
    URL.revokeObjectURL(coverUrl);
    coverUrl = null;
  }
}
function showCover(cover) {
  clearCover();
  const box = $("metadata-cover");
  box.replaceChildren();
  if (cover?.data?.length) {
    coverUrl = URL.createObjectURL(
      new Blob([cover.data], { type: cover.mime || "image/jpeg" }),
    );
    const img = el("img");
    img.src = coverUrl;
    img.alt = "Обложка книги";
    box.append(img);
  } else box.append(icon("book"), el("span", "", "Без обложки"));
}
async function chooseCoverFile(file) {
  if (!file || !editor) return;
  if (!["image/jpeg", "image/png"].includes(file.type))
    throw new Error("Для обложки выберите изображение JPEG или PNG.");
  if (file.size > 15 * 1024 * 1024)
    throw new Error("Обложка слишком большая. Выберите изображение до 15 МБ.");
  const data = new Uint8Array(await file.arrayBuffer());
  editor.coverChange = { data, mime: file.type };
  showCover(editor.coverChange);
  $("cover-description").textContent =
    `Новая обложка · ${formatBytes(file.size)}`;
  $("reset-cover").hidden = false;
}
function collectMetadataChanges() {
  if (!editor) throw new Error("Сначала прочитайте метаданные файлов.");
  const common = {};
  for (const key of editor.fields) {
    const input = document.querySelector(`[data-metadata-field="${key}"]`),
      enabled =
        !editor.batch ||
        document.querySelector(`[data-enable-field="${key}"]`).checked;
    if (enabled) common[key] = input.value;
  }
  return editor.sources
    .map((source) => {
      const changes = {};
      for (const [key, value] of Object.entries(common))
        if (String(source.tags.fields?.[key] || "") !== value)
          changes[key] = value;
      if (editor.coverChange !== undefined) changes.cover = editor.coverChange;
      return { ...source, changes };
    })
    .filter((item) => Object.keys(item.changes).length);
}
function previewMetadata() {
  const plan = collectMetadataChanges();
  if (!plan.length) {
    toast(
      "Пока нет изменений. Измените значение или выберите поля для пакетного редактирования.",
    );
    return;
  }
  editor.changes = plan;
  $("metadata-edit").hidden = true;
  $("metadata-preview").hidden = false;
  const container = $("metadata-preview-list");
  container.replaceChildren(
    ...plan.map((item) => {
      const row = el("div", "change-row");
      row.append(el("div", "change-file-name", item.row.path));
      for (const [key, value] of Object.entries(item.changes)) {
        const change = el("div", "field-change"),
          cover = key === "cover";
        change.append(
          el("span", "", cover ? "Обложка" : fields[key] || key),
          el(
            "span",
            "before",
            cover
              ? item.tags.cover
                ? "Есть обложка"
                : "Без обложки"
              : String(item.tags.fields?.[key] || "Не задано"),
          ),
          icon("arrow-right"),
          el(
            "span",
            "after",
            cover
              ? value
                ? "Новое изображение"
                : "Удалить обложку"
              : value || "Очистить поле",
          ),
        );
        row.append(change);
      }
      return row;
    }),
  );
  $("apply-metadata").textContent =
    `Сохранить ${filesCount(plan.length)} с резервной копией`;
}
async function writableRoot() {
  const confirmed = await localFiles.getLibraryDirectoryById(localRootId, {
    requestPermission: true,
  });
  if (!confirmed)
    throw new Error("Разрешите доступ к папке, выбрав её повторно.");
  if (
    root &&
    !(typeof root.isSameEntry === "function"
      ? await root.isSameEntry(confirmed)
      : confirmed.name === root.name)
  )
    throw new Error(
      "Папка изменилась. Обновите список файлов и повторите действие.",
    );
  root = confirmed;
  return root;
}
async function applyMetadata() {
  if (!editor?.changes?.length) return;
  assertIdle();
  const permission = writableRoot();
  await permission;
  const plan = editor.changes.slice();
  $("metadata-dialog").close();
  const op = setBusy("metadata", "Сохраняем метаданные"),
    successes = [],
    errors = [];
  try {
    for (let i = 0; i < plan.length; i++) {
      if (op.controller.signal.aborted) break;
      const item = plan[i];
      updateProgress(
        `${i + 1} из ${plan.length} · ${item.row.name}`,
        (i / plan.length) * 100,
      );
      try {
        const current = await item.row.handle.getFile();
        if (
          current.size !== item.snapshot.size ||
          current.lastModified !== item.snapshot.lastModified
        )
          throw new Error(
            "Файл изменился после предпросмотра. Прочитайте его заново.",
          );
        const blob = await writeMetadata(current, item.changes, {
          filename: item.row.name,
        });
        const latest = await item.row.handle.getFile();
        if (
          latest.size !== item.snapshot.size ||
          latest.lastModified !== item.snapshot.lastModified
        )
          throw new Error(
            "Файл изменился во время подготовки. Обновите предпросмотр.",
          );
        const saved = await localFiles.writeFileSafely(
          root,
          item.row.path,
          blob,
          { backup: true },
        );
        const written = await (
          await localFiles.resolveFile(root, item.row.path)
        ).getFile();
        const verified = await readMetadata(written, {
          filename: item.row.name,
        });
        await cacheTags(item.row, written, verified);
        delete item.row.tags;
        successes.push({
          path: item.row.path,
          detail: saved.backupPath
            ? `Резервная копия: ${saved.backupPath}`
            : "Метаданные сохранены",
        });
      } catch (e) {
        errors.push({ path: item.row.path, message: e.message });
      }
    }
  } finally {
    endBusy(op);
  }
  const stopped = op.controller.signal.aborted;
  await scanAfterWrite(successes.map(({ path }) => ({ from: path, to: path })));
  showResult(
    stopped ? "Операция остановлена" : "Метаданные обработаны",
    `Сохранено: ${successes.length}. Ошибок: ${errors.length}.${stopped ? " Оставшиеся файлы не изменялись." : ""}`,
    successes,
    errors,
  );
}
async function loadRenameMetadata(items) {
  let read = 0;
  for (const row of items) {
    if (row.tags || !editableFormat(row)) continue;
    try {
      await readRow(row);
      read++;
    } catch {}
  }
  return read;
}
async function openRename(items) {
  assertIdle();
  if (!items.length) return;
  renameRows = items;
  renamePlan = [];
  renameTemplate = "";
  $("apply-renames").disabled = true;
  $("rename-description").textContent =
    `${filesCount(items.length)} · Сначала увидите точные старые и новые пути.`;
  $("rename-plan").replaceChildren(loading("Читаем поля для имён…"));
  $("rename-summary").textContent = "";
  showDialog("rename-dialog");
  await loadRenameMetadata(items);
  if ($("rename-dialog").open) await previewRename();
}
async function previewRename() {
  if (!renameRows.length) return;
  const template = $("rename-template").value.trim();
  $("apply-renames").disabled = true;
  renamePlan = [];
  try {
    const plan = await localFiles.previewRenames(renameRows, template);
    const occupied = new Set(
      rows.map((r) => r.path.normalize("NFC").toLocaleLowerCase("en")),
    );
    for (const item of plan) {
      if (
        item.changed &&
        !item.conflict &&
        occupied.has(item.to.normalize("NFC").toLocaleLowerCase("en")) &&
        item.from !== item.to
      )
        item.conflict = "По этому пути уже есть файл. Выберите другое имя.";
    }
    renamePlan = plan;
    renameTemplate = template;
    $("rename-plan").replaceChildren(
      ...plan.map((item) => {
        const row = el("div", `change-row${item.conflict ? " conflict" : ""}`);
        const before = el("div", "rename-path old", item.from),
          after = el("div", "rename-path");
        after.append(icon("arrow-right"), document.createTextNode(item.to));
        row.append(before, after);
        if (item.conflict)
          row.append(el("p", "rename-conflict", item.conflict));
        else if (!item.changed)
          row.append(el("span", "muted", "Без изменений"));
        return row;
      }),
    );
    const changes = plan.filter((p) => p.changed).length,
      conflicts = plan.filter((p) => p.conflict).length;
    $("rename-summary").textContent =
      `Изменений: ${changes}${conflicts ? ` · конфликтов: ${conflicts}` : ""}`;
    $("apply-renames").disabled = !changes || !!conflicts;
  } catch (e) {
    $("rename-plan").replaceChildren(el("p", "notice", e.message));
    $("rename-summary").textContent = "Проверьте шаблон";
  }
}
async function applyRename() {
  assertIdle();
  if (
    !renamePlan.length ||
    renameTemplate !== $("rename-template").value.trim()
  )
    throw new Error("Шаблон изменился. Сначала постройте новый предпросмотр.");
  if (renamePlan.some((p) => p.conflict))
    throw new Error("Сначала исправьте конфликты имён.");
  const permission = writableRoot();
  await permission;
  const plan = renamePlan.slice();
  $("rename-dialog").close();
  const op = setBusy("rename", "Переименовываем файлы");
  let result;
  try {
    result = await localFiles.applyRenames(root, plan, {
      signal: op.controller.signal,
      onProgress: (p) =>
        updateProgress(
          `${p.completed || 0} из ${p.total || plan.length} · ${p.path || ""}`,
          p.total ? (p.completed / p.total) * 100 : 0,
        ),
    });
    for (const renamed of result.renamed || []) {
      const original = rows.find((r) => r.path === renamed.from),
        fields = original?.tags?.fields || original?.cachedFields;
      if (fields) {
        const moved = await (
          await localFiles.resolveFile(root, renamed.to)
        ).getFile();
        await cacheTags({ path: renamed.to }, moved, {
          supported: true,
          fields,
          format: detectMetadataFormat(moved.name),
        });
      }
    }
    await background("localFilesChanged", {
      rootId: localFiles.getLibraryRootId(root),
      renames: result.renamed,
    });
  } finally {
    endBusy(op);
  }
  await scanAfterWrite(result.renamed);
  showResult(
    op.controller.signal.aborted
      ? "Переименование остановлено"
      : "Переименование завершено",
    `Переименовано: ${result.renamed?.length || 0}. Ошибок: ${result.errors?.length || 0}.`,
    (result.renamed || []).map((r) => ({
      path: r.to,
      detail: `Раньше: ${r.from}`,
    })),
    [
      ...(result.errors || []).map((e) => ({
        path: e.from || e.to,
        message: e.message || String(e),
      })),
    ],
  );
}
const layoutDialog = $("layout-dialog");
let layoutReview, layoutController;
const excludedBooks = new Set();
function invalidateLayout() {
  layoutController?.abort();
  layoutReview = null;
  $("layout-apply").disabled = true;
  $("layout-all-label").hidden = true;
  $("layout-list").replaceChildren();
  $("layout-summary").textContent = "";
  $("layout-overview").textContent = "Обновите план после изменения маски.";
}
function layoutSummary() {
  const available = layoutReview.entries.filter(
    (entry) => !entry.checkbox.disabled,
  );
  const chosen = available.filter((entry) => entry.checkbox.checked);
  const items = chosen.flatMap((entry) => entry.group.items);
  const size = items.reduce((total, item) => total + item.sourceSize, 0);
  $("layout-all-label").hidden = available.length < 2;
  $("layout-all").checked =
    !!available.length && chosen.length === available.length;
  $("layout-all").indeterminate =
    !!chosen.length && chosen.length < available.length;
  $("layout-apply").disabled = !chosen.length;
  $("layout-summary").textContent = chosen.length
    ? filesCount(items.length) +
      " · Оригиналы в .dowlit-backups займут " +
      formatBytes(size) +
      "."
    : available.length
      ? "Выберите книги для переноса."
      : "Файлы останутся на месте.";
}
function layoutEntry(group) {
  const holder = el("div", "layout-entry");
  const checkbox = el("input");
  checkbox.type = "checkbox";
  checkbox.disabled = !!group.conflict;
  checkbox.checked = !checkbox.disabled && !excludedBooks.has(group.id);
  checkbox.setAttribute("aria-label", "Перенести «" + group.title + "»");
  checkbox.onchange = () => {
    if (checkbox.checked) excludedBooks.delete(group.id);
    else excludedBooks.add(group.id);
    layoutSummary();
  };
  const details = el("details"),
    summary = el("summary");
  summary.append(el("strong", "", group.title));
  if (group.conflict)
    summary.append(
      el("small", "layout-issue", "Пропустим · " + group.conflict),
    );
  else
    summary.append(
      el("small", "", filesCount(group.items.length) + " → " + group.folder),
    );
  details.append(summary);
  details.ontoggle = () => {
    if (!details.open || details.childElementCount > 1) return;
    for (const item of group.items) {
      if (item.from === item.to)
        details.append(
          el("div", "rename-path old", "Обновим пути в " + item.to),
        );
      else
        details.append(
          el("div", "rename-path old", item.from),
          el("div", "rename-path", "→ " + item.to),
        );
    }
  };
  holder.append(checkbox, details);
  return { group, holder, checkbox, details };
}
async function previewLayout() {
  invalidateLayout();
  const controller = (layoutController = new AbortController());
  const id = localRootId;
  $("layout-overview").textContent = "Проверяем книги…";
  layoutDialog.querySelector(".dialog-inline-error")?.remove();
  const groups = await previewLibraryLayout(
    id,
    root,
    rows,
    {
      layout: $("layout-style").value,
      mp3Template: $("layout-mp3").value.trim(),
      filenameTemplate: $("layout-other").value.trim(),
    },
    {
      signal: controller.signal,
      onProgress: ({ completed, total }) => {
        if (!controller.signal.aborted)
          $("layout-overview").textContent =
            "Проверяем книги · " + completed + " из " + total;
      },
    },
  );
  if (controller.signal.aborted || !layoutDialog.open || id !== localRootId)
    return;
  const entries = groups
    .filter((g) => g.conflict || g.items.length)
    .map(layoutEntry);
  layoutReview = { id, entries };
  $("layout-list").replaceChildren(...entries.map((e) => e.holder));
  if (entries.length === 1) entries[0].details.open = true;
  $("layout-overview").textContent = !groups.length
    ? "В этой папке пока нет загрузок ЛитРес."
    : !entries.length
      ? "Все книги уже разложены по этим правилам."
      : "План переноса · " + plural(entries.length, "книга", "книги", "книг");
  layoutSummary();
}
async function openLayout() {
  assertIdle();
  invalidateLayout();
  excludedBooks.clear();
  const id = localRootId;
  const settings = (await background("getState"))?.settings;
  assertIdle();
  if (!settings || id !== localRootId)
    throw Error("Не удалось получить настройки для выбранной папки.");
  $("layout-folder").textContent =
    "Папка «" +
    root.name +
    "». Перенесём выбранные книги вместе с обложками, сохраним закладки и историю. Настройки будущих загрузок останутся прежними.";
  $("layout-mp3").value = settings.mp3Template || "";
  $("layout-other").value = settings.filenameTemplate || "";
  $("layout-style").value = settings.layout || "author-title";
  if (!$("layout-style").value) $("layout-style").value = "title";
  $("layout-masks").open = false;
  showDialog("layout-dialog");
  await previewLayout();
}
layoutDialog.addEventListener("close", invalidateLayout);
$("layout-style").onchange = () => previewLayout().catch(displayError);
for (const id of ["layout-mp3", "layout-other"])
  $(id).oninput = invalidateLayout;
$("layout-all").onchange = (event) => {
  for (const { checkbox, group } of layoutReview.entries) {
    if (checkbox.disabled) continue;
    checkbox.checked = event.target.checked;
    if (checkbox.checked) excludedBooks.delete(group.id);
    else excludedBooks.add(group.id);
  }
  layoutSummary();
};
async function applyLayout() {
  assertIdle();
  const review = layoutReview;
  if (!review || review.id !== localRootId) return;
  const groups = review.entries
    .filter(({ checkbox }) => checkbox.checked && !checkbox.disabled)
    .map(({ group }) => group);
  if (!groups.length) return;
  const directory = await writableRoot();
  await shell?.pauseForEdit(
    review.id,
    groups.flatMap((g) => g.items.map((i) => i.from)),
  );
  assertIdle();
  if (
    review !== layoutReview ||
    review.id !== localRootId ||
    directory !== root ||
    !layoutDialog.open ||
    review.entries.some(
      ({ checkbox, group }) => checkbox.checked !== groups.includes(group),
    )
  )
    return;
  const op = setBusy("layout", "Проверяем исходные файлы");
  layoutDialog.close();
  const progress = ({ completed, total, path }) =>
    updateProgress(
      completed + " из " + total + " · " + path,
      (100 * completed) / total,
    );
  let result;
  try {
    result = await applyLibraryLayout(review.id, directory, groups, {
      signal: op.controller.signal,
      onCheck: progress,
      onProgress: (p) => {
        $("operation-title").textContent = "Переносим книги";
        progress(p);
      },
      onScan: (p) => {
        $("operation-title").textContent = "Сохраняем связи и историю";
        updateProgress(p.path);
      },
    });
  } finally {
    endBusy(op);
  }
  if (result.scan) {
    selected.clear();
    await scan({ completed: result.scan });
  }
  showResult(
    op.controller.signal.aborted
      ? "Перенос остановлен"
      : result.errors.length
        ? "Проверьте результат"
        : "Книги разложены",
    "Перемещено " +
      filesCount(result.renamed.length) +
      (result.operationId
        ? ". Оригиналы в .dowlit-backups/" + result.operationId + "/originals."
        : "."),
    result.renamed.map(({ from, to }) => ({
      path: to,
      detail: "Раньше · " + from,
    })),
    result.errors,
  );
}
async function openArchive(items) {
  assertIdle();
  const archives = items.filter(isZip);
  if (!archives.length)
    throw new Error("Выберите один или несколько файлов с расширением .zip.");
  archivePlans = [];
  $("archive-description").textContent =
    `${filesCount(archives.length)} · Каждому архиву — отдельная папка внутри ${root.name}.`;
  $("apply-extract").disabled = true;
  $("archive-plan").replaceChildren(loading("Проверяем содержимое архивов…"));
  showDialog("archive-dialog");
  for (const row of archives) {
    try {
      const file = await row.handle.getFile(),
        entries = await listArchive(file);
      const destination = [
        row.relativeDirectory,
        safeSegment(row.name.replace(/\.zip$/i, ""), 100),
      ]
        .filter(Boolean)
        .join("/");
      archivePlans.push({
        row,
        file,
        entries,
        destination,
        snapshot: { size: file.size, lastModified: file.lastModified },
        error: null,
      });
    } catch (e) {
      archivePlans.push({
        row,
        entries: [],
        destination: "",
        error: e.message,
      });
    }
  }
  if ($("archive-dialog").open) renderArchivePlan();
}
function archiveConflicts(plan) {
  if (plan.error) return plan.error;
  if (!plan.destination.trim()) return "Укажите папку для распаковки.";
  try {
    if (typeof localFiles.validateRelativePath === "function")
      localFiles.validateRelativePath(plan.destination);
  } catch (e) {
    return e.message;
  }
  const existing = new Set(
      rows.map((r) => r.path.normalize("NFC").toLocaleLowerCase("en")),
    ),
    files = plan.entries.filter((e) => !e.directory),
    collision = files.find((e) =>
      existing.has(
        `${plan.destination.replace(/\/$/, "")}/${e.name}`
          .normalize("NFC")
          .toLocaleLowerCase("en"),
      ),
    );
  return collision
    ? `Уже существует: ${collision.name}. Выберите другую папку, чтобы сохранить оба файла.`
    : null;
}
function renderArchivePlan() {
  const container = $("archive-plan");
  container.replaceChildren(
    ...archivePlans.map((plan, index) => {
      const card = el("div", "archive-card"),
        head = el("div", "archive-card-header"),
        ico = el("span");
      ico.append(icon("archive"));
      const info = el("div");
      info.append(
        el("strong", "", plan.row.name),
        el(
          "small",
          "",
          plan.error
            ? "Архив недоступен"
            : `${filesCount(plan.entries.filter((e) => !e.directory).length)} · ${formatBytes(plan.entries.reduce((n, e) => n + e.size, 0))} после распаковки`,
        ),
      );
      head.append(ico, info);
      card.append(head);
      if (plan.error) {
        card.append(el("p", "rename-conflict", plan.error));
        return card;
      }
      const dest = el(
          "label",
          "archive-destination",
          "Папка назначения внутри выбранной библиотеки",
        ),
        input = el("input");
      input.type = "text";
      input.value = plan.destination;
      input.dataset.archiveDestination = index;
      input.spellcheck = false;
      dest.append(input);
      card.append(dest);
      const warning = el("p", "rename-conflict", archiveConflicts(plan) || "");
      warning.dataset.archiveConflict = index;
      warning.hidden = !warning.textContent;
      card.append(warning);
      const details = el("details", "archive-entries"),
        summary = el(
          "summary",
          "",
          `Посмотреть содержимое · ${plan.entries.length}`,
        ),
        entries = el("div", "archive-entry-list");
      for (const entry of plan.entries.slice(0, 500)) {
        const row = el("div", "archive-entry");
        row.append(
          el("span", "", entry.name + (entry.directory ? " /" : "")),
          el("span", "", entry.directory ? "Папка" : formatBytes(entry.size)),
        );
        entries.append(row);
      }
      if (plan.entries.length > 500)
        entries.append(
          el(
            "p",
            "muted",
            `Показаны первые 500 записей из ${plan.entries.length}. Будут распакованы все допустимые файлы.`,
          ),
        );
      details.append(summary, entries);
      card.append(details);
      return card;
    }),
  );
  validateArchivePlan();
}
function validateArchivePlan() {
  let valid = 0;
  for (let i = 0; i < archivePlans.length; i++) {
    const plan = archivePlans[i],
      conflict = archiveConflicts(plan),
      warning = document.querySelector(`[data-archive-conflict="${i}"]`);
    if (warning) {
      warning.textContent = conflict || "";
      warning.hidden = !conflict;
    }
    if (!conflict) valid++;
  }
  const duplicateTargets = archivePlans
    .filter((p) => !p.error)
    .map((p) => p.destination.trim().normalize("NFC").toLocaleLowerCase("en"));
  const hasDuplicate =
    new Set(duplicateTargets).size !== duplicateTargets.length;
  $("apply-extract").disabled =
    !valid ||
    hasDuplicate ||
    archivePlans.some((p) => !p.error && archiveConflicts(p));
  $("apply-extract").textContent = hasDuplicate
    ? "Выберите разные папки назначения"
    : `Распаковать ${plural(valid, "архив", "архива", "архивов")}`;
}
async function applyExtract() {
  assertIdle();
  const plans = archivePlans.filter((p) => !p.error);
  if (!plans.length || plans.some(archiveConflicts))
    throw new Error("Исправьте папки назначения перед распаковкой.");
  const permission = writableRoot();
  await permission;
  $("archive-dialog").close();
  const op = setBusy("archive", "Распаковываем архивы"),
    successes = [],
    errors = [];
  try {
    for (let i = 0; i < plans.length; i++) {
      if (op.controller.signal.aborted) break;
      const plan = plans[i];
      try {
        const current = await plan.row.handle.getFile();
        if (
          current.size !== plan.snapshot.size ||
          current.lastModified !== plan.snapshot.lastModified
        )
          throw new Error(
            "Архив изменился после предпросмотра. Откройте его заново.",
          );
        updateProgress(
          `${i + 1} из ${plans.length} · ${plan.row.name}`,
          (i / plans.length) * 100,
        );
        const result = await extractArchive(current, root, plan.destination, {
          signal: op.controller.signal,
          keepArchive: true,
          onProgress: (p) =>
            updateProgress(
              `${plan.row.name} · ${p.path || ""} · ${formatBytes(p.bytes || 0)}`,
              ((i +
                (p.totalBytes
                  ? p.bytes / p.totalBytes
                  : p.total
                    ? p.completed / p.total
                    : 0)) /
                plans.length) *
                100,
            ),
        });
        successes.push({
          path: plan.destination,
          detail: `${filesCount(result.files.length)} · ${formatBytes(result.totalBytes)}. Исходный ZIP сохранён.`,
        });
      } catch (e) {
        errors.push({
          path: plan.row.path,
          message:
            e.name === "AbortError"
              ? "Распаковка остановлена. Незавершённые выходные файлы убраны."
              : e.message,
        });
        if (op.controller.signal.aborted) break;
      }
    }
  } finally {
    endBusy(op);
  }
  await scanAfterWrite();
  showResult(
    op.controller.signal.aborted
      ? "Распаковка остановлена"
      : "Архивы обработаны",
    `Распаковано архивов: ${successes.length}. Ошибок: ${errors.length}. Исходные ZIP сохранены.`,
    successes,
    errors,
  );
}
async function indexTags() {
  assertIdle();
  const targets = (selected.size ? selectedRows() : rows).filter(
    editableFormat,
  );
  if (!targets.length) {
    toast("В выборе нет MP3, M4B, EPUB или FB2.");
    return;
  }
  const op = setBusy("index", "Читаем метаданные для каталога"),
    successes = [],
    errors = [];
  try {
    for (let i = 0; i < targets.length; i++) {
      if (op.controller.signal.aborted) break;
      const row = targets[i];
      updateProgress(
        `${i + 1} из ${targets.length} · ${row.name}`,
        (i / targets.length) * 100,
      );
      try {
        const item = await readRow(row);
        if (!item.tags.supported) throw new Error("Формат не поддерживается");
        if (!item.tags.editable && item.tags.warnings?.length)
          throw new Error(item.tags.warnings.join("; "));
        successes.push({
          path: row.path,
          detail: "Автор, название и другие текстовые поля добавлены в поиск",
        });
      } catch (e) {
        errors.push({ path: row.path, message: e.message });
      }
    }
  } finally {
    endBusy(op);
  }
  renderFiles();
  showResult(
    op.controller.signal.aborted
      ? "Чтение остановлено"
      : "Каталог стал подробнее",
    `Прочитано: ${successes.length}. Ошибок: ${errors.length}. Поля сохраняются локально; содержимое файлов не изменялось.`,
    successes,
    errors,
  );
}
async function scanAfterWrite(renames) {
  selected.clear();
  try {
    const ids = new Map(rows.map((row) => [row.path, row.localId]));
    await scan({
      renames: renames?.map((move) => ({
        ...move,
        localId: ids.get(move.from),
      })),
    });
    await background("localFilesChanged", {
      rootId: localFiles.getLibraryRootId(root),
    });
  } catch (e) {
    displayError(e);
  }
}
function showResult(title, description, successes, errors) {
  $("result-title").textContent = title;
  $("result-description").textContent = description;
  const items = [
    ...successes.map((s) => ({ ...s, error: false })),
    ...errors.map((e) => ({ ...e, error: true })),
  ];
  $("result-list").replaceChildren(
    ...items.map((item) => {
      const row = el("div", `result-item${item.error ? " error" : ""}`),
        body = el("div");
      row.append(icon(item.error ? "alert" : "check-circle"));
      body.append(
        el("strong", "", item.path || "Файл"),
        el("small", "", item.error ? item.message : item.detail || "Готово"),
      );
      row.append(body);
      return row;
    }),
  );
  showDialog("result-dialog");
}
const openBatch = audioBatchEditor({ filesCount, apply: applyBatch });
async function editAudio(items, info = {}) {
  assertIdle();
  const audioRows = items
    .filter((r) => r.kind === "audio")
    .map((row) => {
      const info = playable.get(row.path);
      return {
        ...row,
        narrator:
          row.bookFields?.narrator || row.narrator || info?.track.narrator,
        title: row.bookFields?.title || row.title || info?.edition.title,
        author: row.bookFields?.author || row.author || info?.edition.author,
      };
    });
  return openBatch(audioRows, rows, localRootId, root.name, {
    ...info,
    skipped: items.length - audioRows.length,
  });
}
async function editBook({ paths, title, mode }) {
  const byPath = new Map(rows.map((r) => [r.path, r]));
  const items = paths.map((path) => byPath.get(path));
  if (mode === "rename" && items.every(Boolean)) return openRename(items);
  if (items.some((r) => r?.kind !== "audio"))
    throw Error(
      "Часть дорожек не найдена. Обновите полки и откройте книгу снова.",
    );
  await editAudio(items, { title, book: true });
}
async function applyBatch(plan, id, closeEditor) {
  assertIdle();
  if (id !== localRootId)
    throw Error("Папка изменилась. Откройте редактор заново.");
  const directory = await writableRoot();
  assertIdle();
  if (id !== localRootId || directory !== root)
    throw Error("Подключена другая папка.");
  const active = plan.filter((item) => item.changed);
  if (!active.length || plan.some((item) => item.conflict))
    throw Error("Проверьте изменения и конфликты.");
  await shell?.pauseForEdit(
    id,
    active.map((i) => i.from),
  );
  const op = setBusy("audio", "Проверяем исходные файлы");
  closeEditor();
  const signal = op.controller.signal;
  let result;
  const moves = [];
  const progress = ({ completed, total, path }) =>
    updateProgress(
      completed + " из " + total + " · " + path,
      (100 * completed) / Math.max(1, total),
    );
  try {
    result = await localFiles.applyAudioBatch(directory, active, {
      signal,
      onCheck: progress,
      onProgress: (p) => {
        $("operation-title").textContent = "Сохраняем файлы и теги";
        progress(p);
      },
    });
    const success = new Set(result.successes.map((r) => r.path));
    const old = new Map(rows.map((row) => [row.path, row]));
    $("operation-title").textContent = "Обновляем библиотеку";
    for (const item of active) {
      if (!success.has(item.to)) continue;
      const { from, to } = item;
      moves.push({ from, to });
      const prior = old.get(from);
      if (prior) delete prior.tags;
      try {
        if (from !== to) await db.delete("meta", cacheKey(from));
        if (!detectMetadataFormat(to)) continue;
        const file = await (
          await localFiles.resolveFile(directory, to)
        ).getFile();
        await cacheTags({ path: to }, file, await readMetadata(file));
      } catch (e) {
        result.errors.push({
          path: to,
          message: "Не удалось обновить теги в каталоге. " + e.message,
        });
      }
    }
    if (result.renamed.length) {
      const response = await background("localFilesChanged", {
        rootId: id,
        renames: result.renamed,
      });
      if (!response)
        result.errors.push({
          path: root.name,
          message: "Не удалось обновить пути загрузок.",
        });
    }
  } catch (e) {
    displayError(e);
  } finally {
    endBusy(op);
  }
  if (moves.length) await scanAfterWrite(moves);
  if (!result) return;
  const stopped = signal.aborted;
  showResult(
    stopped
      ? "Обработка остановлена"
      : result.errors.length
        ? "Проверьте результат"
        : "Имена и теги сохранены",
    "Изменено " +
      moves.length +
      " из " +
      active.length +
      ". " +
      (result.operationId
        ? "Оригиналы в .dowlit-backups/" + result.operationId + "/originals"
        : "") +
      (stopped ? " Оставшиеся дорожки не изменялись." : ""),
    result.successes,
    result.errors,
  );
}
async function optimize(paths) {
  assertIdle();
  if (!root) throw Error("Сначала выберите библиотеку.");
  const scope = paths || selectedRows().map((r) => r.path);
  await openOptimizer({
    root,
    rootId: localRootId,
    rows,
    books: groupLocalBooks(rows, playable),
    selection: scope.length ? new Set(scope) : null,
    writableRoot,
    after: async (completed) => {
      selected.clear();
      await scan({ completed });
    },
  });
}
const actions = {
  optimize: () => optimize(),
  cleanup: () => {
    assertIdle();
    if (!root) throw Error("Сначала выберите библиотеку.");
    const id = localRootId;
    return openCleanup({
      root,
      rootId: id,
      async write(apply) {
        assertIdle();
        if (id !== localRootId)
          throw Error("Библиотека изменилась. Откройте очистку заново.");
        const op = setBusy("cleanup", "Убираем остатки");
        try {
          return await apply(await writableRoot(), op.controller.signal);
        } finally {
          endBusy(op);
        }
      },
    });
  },
  "audio-batch": () => {
    const items = selected.size ? selectedRows() : visible;
    if (
      view === "books" &&
      items.length &&
      items.every((r) => r.kind === "audio")
    ) {
      const picked = new Set(items.map((r) => r.id));
      // A subset of one edition should open in the same order as its chapters.
      const book = activeBooks?.find((b) => b.files.includes(items[0]));
      if (book) {
        const tracks = book.files.filter((row) => picked.has(row.id));
        if (tracks.length === picked.size)
          return editAudio(tracks, {
            title:
              tracks.length === book.files.length
                ? book.title
                : book.title + " · выбранные главы",
            book: true,
          });
      }
    }
    return editAudio(items, {
      title: selected.size
        ? "Выбранные аудиофайлы"
        : "Все показанные аудиофайлы",
    });
  },
  "choose-folder": chooseFolder,
  "select-folder": selectFolder,
  scan,
  "read-tags": indexTags,
  "clear-filters": resetFilters,
  "dismiss-error": () => {
    $("local-error").hidden = true;
  },
  "audio-groups": async () =>
    openGroups({
      pauseForEdit: shell?.pauseForEdit,
      rootId: localRootId,
      root,
      rows,
      editions: await listEditions({ rootId: localRootId }),
      selectedPaths: selectedRows()
        .filter((r) => r.kind === "audio")
        .map((r) => r.path),
      onDone: async () => {
        selected.clear();
        await scan();
      },
    }),
  "edit-selected": () => openMetadata(selectedRows()),
  "rename-selected": () => openRename(selectedRows()),
  "extract-selected": () => openArchive(selectedRows()),
  "open-file": (b) =>
    openMetadata([rows.find((r) => r.id === b.dataset.rowId)].filter(Boolean)),
  "open-archive": (b) =>
    openArchive([rows.find((r) => r.id === b.dataset.rowId)].filter(Boolean)),
  "rename-file": (b) =>
    openRename([rows.find((r) => r.id === b.dataset.rowId)].filter(Boolean)),
  "rename-from-readonly": (b) => {
    $("metadata-dialog").close();
    return openRename(
      [rows.find((r) => r.id === b.dataset.rowId)].filter(Boolean),
    );
  },
  "choose-cover": () => {
    $("cover-file").click();
  },
  "remove-cover": () => {
    if (!editor) return;
    editor.coverChange = null;
    showCover(null);
    $("cover-description").textContent = "Обложка будет удалена";
    $("reset-cover").hidden = false;
  },
  "reset-cover": () => {
    if (!editor) return;
    editor.coverChange = undefined;
    showCover(editor.sources[0].tags.cover);
    $("cover-description").textContent = editor.batch
      ? "Обложка первого выбранного файла"
      : "Текущая обложка";
    $("reset-cover").hidden = true;
  },
  "preview-metadata": previewMetadata,
  "back-metadata": () => {
    $("metadata-preview").hidden = true;
    $("metadata-edit").hidden = false;
  },
  "apply-metadata": applyMetadata,
  "preview-renames": previewRename,
  "organize-library": openLayout,
  "layout-preview": previewLayout,
  "layout-apply": applyLayout,
  "apply-renames": applyRename,
  "apply-extract": applyExtract,
  "stop-operation": () => {
    if (!operation) return;
    operation.controller.abort();
    $("operation-title").textContent = "Останавливаем…";
    $("operation-detail").textContent =
      operation.kind === "metadata"
        ? "Текущий файл будет сохранён безопасно; следующие не изменяются."
        : "Завершаем текущий шаг и сохраняем результат.";
  },
};
document.addEventListener("click", (event) => {
  const target = event.target.closest("button");
  if (!target) return;
  if (target.dataset.close) {
    $(target.dataset.close).close();
    return;
  }
  if (target.dataset.kind) {
    kind = target.dataset.kind;
    renderFiles();
    return;
  }
  if (target.dataset.view) {
    view = target.dataset.view;
    renderFiles();
    return;
  }
  if (target.dataset.template) {
    $("rename-template").value = target.dataset.template;
    $("apply-renames").disabled = true;
    return;
  }
  const action = actions[target.dataset.action];
  if (action) {
    try {
      Promise.resolve(action(target)).catch(displayError);
    } catch (e) {
      displayError(e);
    }
  }
});
document.addEventListener("change", (event) => {
  const t = event.target;
  if (t.dataset.selectId) {
    t.checked
      ? selected.add(t.dataset.selectId)
      : selected.delete(t.dataset.selectId);
    renderSelection();
  }
  if (t.dataset.enableField) {
    const input = document.querySelector(
      `[data-metadata-field="${t.dataset.enableField}"]`,
    );
    input.disabled = !t.checked;
    if (t.checked) input.focus();
  }
});
$("select-all-local").addEventListener("change", (event) => {
  for (const row of visible)
    event.target.checked ? selected.add(row.id) : selected.delete(row.id);
  renderFiles();
});
for (const id of ["local-search", "local-format", "local-sort"])
  $(id).addEventListener(
    id === "local-search" ? "input" : "change",
    renderFiles,
  );
$("rename-template").addEventListener("input", () => {
  $("apply-renames").disabled = true;
  $("rename-summary").textContent = "Шаблон изменился — обновите предпросмотр";
});
$("archive-plan").addEventListener("input", (event) => {
  const index = event.target.dataset.archiveDestination;
  if (index === undefined) return;
  archivePlans[Number(index)].destination = event.target.value;
  validateArchivePlan();
});
$("cover-file").addEventListener("change", (event) => {
  chooseCoverFile(event.target.files?.[0]).catch(displayError);
  event.target.value = "";
});
document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    $("local-search").focus();
  }
});
for (const dialog of document.querySelectorAll("dialog")) {
  if (
    ["audio-batch-dialog", "optimizer-dialog", "cleanup-dialog"].includes(
      dialog.id,
    )
  )
    continue;
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (
      event.clientX < r.left ||
      event.clientX > r.right ||
      event.clientY < r.top ||
      event.clientY > r.bottom
    )
      dialog.close();
  });
  if (dialog.id === "metadata-dialog")
    dialog.addEventListener("close", clearCover);
  if (dialog.id === "result-dialog")
    dialog.addEventListener("close", () => {
      $("main").focus({ preventScroll: true });
    });
}
window.addEventListener("beforeunload", (event) => {
  if (copyingToDevice || (operation && operation.kind !== "scan")) {
    event.preventDefault();
    event.returnValue = "";
  }
});
async function init() {
  hydrate();
  if (!shell) startLocalProcessing();
  if (!("showDirectoryPicker" in window)) {
    $("permission-message").textContent =
      "Для выбора и изменения папок нужен Chrome или другой браузер с File System Access API. Откройте локальную библиотеку в Chrome.";
    $("permission-message").hidden = false;
    document
      .querySelectorAll('[data-action="choose-folder"]')
      .forEach((b) => (b.disabled = true));
    return;
  }
  try {
    await refreshDirectories();
    const query = new URLSearchParams(location.search),
      requestedRoot = query.get("root");
    root = requestedRoot
      ? await (
          window === parent
            ? localFiles.selectLibraryDirectory
            : localFiles.getLibraryDirectoryById
        )(requestedRoot, {
          requestPermission: false,
        })
      : await localFiles.getLibraryDirectory();
    if (root) {
      await scan();
      if (query.has("batch")) {
        const request = shell?.takeAudioBatch(query.get("batch"), localRootId);
        history.replaceState(
          null,
          "",
          "local.html?" + new URLSearchParams({ root: localRootId }),
        );
        if (request) await editBook(request).catch(displayError);
      } else if (query.get("file")) {
        const wanted = query.get("file");
        $("local-search").value = wanted.split("/").at(-1);
        const book = activeBooks?.find((b) => b.paths.includes(wanted));
        if (book) expandedBooks.add(book.key);
        renderFiles();
      }
    } else if (requestedRoot) {
      $("permission-message").textContent =
        "Чтобы открыть скачанный файл, выберите вкладку его папки и разрешите доступ.";
      $("permission-message").hidden = false;
    }
  } catch (e) {
    $("permission-message").textContent =
      `Доступ к сохранённой папке не подтверждён. Выберите её снова, чтобы продолжить. ${e.message || ""}`;
    $("permission-message").hidden = false;
    root = null;
  }
  render();
}
if (shell)
  window.dowlitFiles = Object.freeze({
    writing: () => !!operation || folderChanging || copyingToDevice,
    busy: () =>
      !!operation || folderChanging || !!document.querySelector("dialog[open]"),
    editBook,
    root: () => localRootId,
    async resume() {
      watcher.wake();
      await refreshDirectories();
      const id = localRootId;
      if (!id || operation || folderChanging) return;
      const [status, index, info, editions] = await Promise.all([
        getCatalogStatus(id),
        db.get("meta", "local-index:" + id),
        infoForRows(id),
        listEditions({ rootId: id }),
      ]);
      if (id !== localRootId || operation || folderChanging) return;
      showOptions(status.options, status.warning);
      if (!index?.files || document.querySelector("dialog[open]")) return;
      // The cabinet can rescan this same folder while the editor is hidden.
      const byPath = new Map(rows.map((row) => [row.path, row]));
      const visibleFiles = index.files.filter(
        (file) => !/(^|\/)book\.json$/i.test(file.path),
      );
      if (
        byPath.size !== visibleFiles.length ||
        visibleFiles.some((file) => {
          const row = byPath.get(file.path);
          return (
            !row ||
            row.size !== file.size ||
            row.lastModified !== file.lastModified
          );
        })
      )
        return scan();
      // Card edits and custom playback order may change without a file write.
      for (const row of rows) row.bookFields = info.get(row.localId)?.fields;
      setPlayable(editions);
      renderFiles();
      await refreshOriginals();
    },
  });
init().catch(displayError);

watchProfiles();
