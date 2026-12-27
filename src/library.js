import { watchProfiles } from "./portable-client.js";
import {
  groupDownloads,
  matchesJob,
  summarizeJobs,
} from "./download-groups.js";
import { createDownloadCards } from "./download-cards.js";
import { listening } from "./listening.js";
import {
  litresBookUrl,
  publicCoverUrl,
  buildFilePath,
  downloadSettings,
  filterBooks,
  selectFiles,
  formatBytes,
  formatDuration,
} from "./core.js";
import { startLocalProcessing } from "./postprocess.js";
import { rendererField, watchRenderer } from "./hall/render-settings.js";
import { createFolderAddress, storedPath } from "./folder-address.js";
import {
  chooseLibraryDirectory,
  getLibraryDirectoryById,
  getLibraryRootId,
  selectLibraryDirectory,
} from "./local-files.js";

const $ = (id) => document.getElementById(id);
const DEMO = new URLSearchParams(location.search).get("demo") === "1";
const pageVersion = $("app-version").textContent.trim();
const reloadNotice =
  "Chrome ещё использует прежнюю версию Dowlit. Откройте chrome://extensions, нажмите ↻ на карточке Dowlit и заново откройте кабинет.";
const needsReload = () =>
  !DEMO &&
  location.protocol === "chrome-extension:" &&
  hasLoadedState &&
  pageVersion !== state.version;
const icons = {
  chevron: '<path d="m9 5 7 7-7 7"/>',
  library:
    '<path d="M4 4h4v16H4zM10 4h4v16h-4zM16 5l4-1 4 15-4 1z" transform="translate(-2 0)"/>',
  book: '<path d="M4 3h13a2 2 0 0 1 2 2v16H6a3 3 0 0 1-3-3V5a2 2 0 0 1 1-2Z"/><path d="M3 17a3 3 0 0 1 3-2h13M7 7h8"/>',
  sparkles:
    '<path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3ZM20 2v4M18 4h4"/>',
  heart:
    '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/>',
  upload: '<path d="M12 16V4m-5 5 5-5 5 5M4 17v4h16v-4"/>',
  settings:
    '<path d="m9 3-.6 2.3-2 .9L4 5.5 2 9l1.8 1.6v2.8L2 15l2 3.5 2.4-.7 2 .9L9 21h4l.6-2.3 2-.9 2.4.7 2-3.5-1.8-1.6v-2.8L20 9l-2-3.5-2.4.7-2-.9L13 3Z" transform="translate(1 0)"/><circle cx="12" cy="12" r="3"/>',
  leaf: '<path d="M20 3C8 2 3 7 5 14c2 7 12 8 15-11Z"/><path d="M3 21 15 9"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M5 21v-2a7 7 0 0 1 14 0v2"/>',
  refresh:
    '<path d="M20 7a9 9 0 0 0-15-2L2 8m0-6v6h6M4 17a9 9 0 0 0 15 2l3-3m0 6v-6h-6"/>',
  "check-circle": '<circle cx="12" cy="12" r="9"/><path d="m8 12 3 3 5-6"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  "arrow-right": '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  headphones:
    '<path d="M3 14v-3a9 9 0 0 1 18 0v3M3 13h4v8H5a2 2 0 0 1-2-2v-6Zm18 0h-4v8h2a2 2 0 0 0 2-2v-6Z"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
  sliders:
    '<path d="M4 6h7m4 0h5M4 12h2m4 0h10M4 18h11m4 0h1M11 3v6M6 9v6m9 0v6"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  list: '<path d="M9 5h12M9 12h12M9 19h12M3 5h1M3 12h1M3 19h1"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v.01"/>',
  shield:
    '<path d="m12 3 8 3v6c0 5-8 9-8 9s-8-4-8-9V6l8-3Z"/><path d="m8 12 3 3 5-6"/>',
  folder: '<path d="M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v10H3V6Z"/>',
  pause: '<path d="M8 5v14M16 5v14" stroke-width="3"/>',
  play: '<path d="m7 4 14 8-14 8V4Z"/>',
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
  database:
    '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v7c0 4 16 4 16 0V5M4 12v7c0 4 16 4 16 0v-7"/>',
  alert: '<path d="m12 3 10 18H2L12 3Z"/><path d="M12 9v5m0 3v.01"/>',
  x: '<path d="m6 6 12 12M6 18 18 6"/>',
  star: '<path d="m12 2 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1 3-6Z"/>',
  external: '<path d="M14 3h7v7M10 14 21 3M10 3H3v18h18v-7"/>',
  link: '<path d="m10 13 4-4m-6 7-2 2a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0m2 1 2-2a4 4 0 0 1 6 6l-5 5a4 4 0 0 1-6 0" transform="translate(1 0)"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  file: '<path d="M14 2H5v20h14V7l-5-5Z"/><path d="M14 2v5h5M8 12h8M8 16h6"/>',
};
function icon(name) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("fill", "none");
  s.setAttribute("stroke", "currentColor");
  s.setAttribute("stroke-width", "1.6");
  s.setAttribute("stroke-linecap", "round");
  s.setAttribute("stroke-linejoin", "round");
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = icons[name] || icons.book;
  return s;
}
function hydrateIcons(root = document) {
  root.querySelectorAll("[data-icon]").forEach((n) => {
    if (!n.children.length) n.append(icon(n.dataset.icon));
  });
}
function node(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = String(text);
  return n;
}
function button(text, action, iconName, className = "button button-outline") {
  const n = node("button", className);
  n.type = "button";
  if (action) n.dataset.action = action;
  if (iconName) n.append(icon(iconName));
  if (text) n.append(document.createTextNode(text));
  return n;
}
function bookLink(book, className) {
  if (DEMO || !book) return null;
  const url = litresBookUrl(book);
  if (!url) return null;
  const link = node("a", "litres-link " + className);
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.title =
    "Открыть " +
    (book.title ? "«" + book.title + "»" : "книгу") +
    " на ЛитРес в новой вкладке";
  link.setAttribute("aria-label", link.title);
  return link;
}
const formatLabels = {
  epub: "EPUB",
  "fb2.zip": "FB2 · ZIP",
  txt: "TXT",
  "txt.zip": "TXT · ZIP",
  "a6.pdf": "PDF · A6",
  "a4.pdf": "PDF · A4",
  "mobi.prc": "MOBI",
  "rtf.zip": "RTF · ZIP",
  fb3: "FB3",
  "ios.epub": "EPUB · iOS",
  "mp3-zip": "ZIP с MP3 от ЛитРес",
  "mp3-vbr": "MP3 · переменный битрейт",
  "mp3-128": "MP3 · 128 кбит/с",
  "mp3-64": "MP3 · 64 кбит/с",
  m4b: "M4B",
  m4a: "M4A",
};
const statusLabels = {
  new: "Новое",
  pending: "Не скачано",
  partial: "Частично скачано",
  downloaded: "Скачано",
  failed: "Есть ошибка",
  restricted: "Только на ЛитРес",
  missing: "Файл отсутствует",
  unknown: "Наличие не подтверждено",
};
const jobLabels = {
  restored: "Снова доступно",
  queued: "В очереди",
  starting: "Подготовка",
  downloading: "Скачивается",
  paused: "На паузе",
  completed: "Готово",
  failed: "Ошибка",
  restricted: "Только на ЛитРес",
  cancelled: "Отменено",
};
let state = {
  account: null,
  books: [],
  jobs: [],
  settings: {},
  sync: {},
  stats: {},
  version: "1.0.0",
};
let demoModule = null,
  route = "library",
  selected = new Set(),
  visibleBooks = [],
  view = "grid",
  jobFilter = "all",
  jobPage = 0,
  requestInFlight = false,
  catalogSignature = "",
  jobsSignature = "",
  initializedSettings = false;
let previewIds = [],
  previewOverrides = null,
  previewCustom = null,
  previewBase = {},
  previewMode = "preferred",
  previewFiles = [],
  previewPlans = [],
  previewRefreshIds = new Set(),
  previewSubmitting = false,
  previewQueued = 0,
  previewSkipped = 0,
  previewRendered = 0,
  previewExtract = false,
  previewToken = 0,
  currentDetail = null,
  toastTimer,
  hasLoadedState = false,
  destinationSignature = "",
  destinationChanging = false;
let filters = { search: "", kind: "all", sort: "title" };
try {
  const saved = JSON.parse(localStorage.getItem("dowlit-ui") || "{}");
  view = saved.view === "list" ? "list" : "grid";
  if (saved.sort) filters.sort = saved.sort;
} catch {}
function saveUi() {
  try {
    localStorage.setItem(
      "dowlit-ui",
      JSON.stringify({ view, sort: filters.sort }),
    );
    window.dispatchEvent(new Event("dowlit-ui-change"));
  } catch {}
}
async function api(action, params = {}) {
  if (DEMO) {
    if (action === "getState") return state;
    if (action === "loadFormats") return state;
    if (action === "previewDownload")
      return demoModule.createDemoPreview(
        state,
        params.bookIds,
        params.overrides,
      );
    throw new Error(
      "Это демонстрация. Подключите свою библиотеку в установленном расширении, чтобы выполнить действие.",
    );
  }
  if (!globalThis.chrome?.runtime?.sendMessage)
    throw new Error(
      "Эта страница работает внутри расширения Chrome. Установите dowlit и откройте библиотеку через его значок.",
    );
  const r = await chrome.runtime.sendMessage({ action, ...params });
  if (!r?.ok) {
    const e = new Error(
      r?.error ||
        "Расширение не ответило. Попробуйте открыть страницу ещё раз.",
    );
    e.code = r?.code;
    throw e;
  }
  return r.data;
}
function showError(e) {
  $("global-error-text").textContent = e?.message || String(e);
  $("global-error").hidden = false;
}
function toast(message) {
  $("toast-text").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    $("toast").hidden = true;
  }, 4200);
}
async function withBusy(target, fn) {
  const wasDisabled = target?.disabled;
  if (target) target.disabled = true;
  try {
    return await fn();
  } catch (e) {
    showError(e);
  } finally {
    if (target?.isConnected) target.disabled = wasDisabled || false;
  }
}
function showModal(dialog) {
  if (!dialog.open) dialog.showModal();
}
function confirmAction(title, message, action, label = "Продолжить") {
  const d = $("confirm-dialog");
  $("confirm-title").textContent = title;
  $("confirm-message").textContent = message;
  $("confirm-action").textContent = label;
  $("confirm-action").onclick = () => {
    d.close();
    action();
  };
  showModal(d);
}
function formatDate(value) {
  if (!value) return "ещё не проверяли";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "ещё не проверяли";
  return new Intl.DateTimeFormat("ru", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}
function countLabel(count, one, few, many) {
  const n = Math.abs(Number(count) || 0),
    a = n % 10,
    b = n % 100;
  return `${n} ${b >= 11 && b <= 14 ? many : a === 1 ? one : a >= 2 && a <= 4 ? few : many}`;
}
function bookCount(n) {
  return countLabel(n, "книга", "книги", "книг");
}
function fileCount(n) {
  return countLabel(n, "файл", "файла", "файлов");
}
function setRoute(next) {
  route = ["library", "new", "favorites", "downloads", "settings"].includes(
    next,
  )
    ? next
    : "library";
  location.hash = route;
  document.querySelectorAll("[data-route]").forEach((b) => {
    if (b.classList.contains("nav-item")) {
      b.setAttribute(
        "aria-label",
        {
          library: "Моя библиотека",
          new: "Новое",
          favorites: "Избранное",
          downloads: "Загрузки",
          settings: "Настройки",
        }[b.dataset.route] || b.dataset.route,
      );
      b.classList.toggle("active", b.dataset.route === route);
      b.setAttribute(
        "aria-current",
        b.dataset.route === route ? "page" : "false",
      );
    }
  });
  $("breadcrumb").textContent = {
    library: "Моя библиотека",
    new: "Новое",
    favorites: "Избранное",
    downloads: "Загрузки",
    settings: "Настройки",
  }[route];
  catalogSignature = "";
  jobsSignature = "";
  if (route === "settings") initializedSettings = false;
  render();
}
async function refresh(force = false) {
  if (requestInFlight) {
    if (!force) return requestInFlight;
    await requestInFlight;
  }
  const pending = (async () => {
    try {
      const next = await api("getState");
      if (next) {
        const priorAccount = state.account?.id;
        const firstState = !hasLoadedState;
        hasLoadedState = true;
        if (firstState) initializedSettings = false;
        state = {
          ...state,
          ...next,
          books: next.books || [],
          jobs: next.jobs || [],
          settings: next.settings || {},
          sync: next.sync || {},
          stats: next.stats || {},
        };
        if (priorAccount && priorAccount !== state.account?.id) {
          selected.clear();
          catalogSignature = "";
          jobsSignature = "";
          jobFilter = "all";
          jobPage = 0;
          cards.reset();
          initializedSettings = false;
          document.querySelectorAll("dialog[open]").forEach((d) => d.close());
        }
        const ids = new Set(state.books.map((b) => String(b.id)));
        selected = new Set([...selected].filter((id) => ids.has(id)));
        render();
      }
    } catch (e) {
      showError(e);
    }
  })();
  requestInFlight = pending;
  try {
    await pending;
  } finally {
    if (requestInFlight === pending) requestInFlight = null;
  }
}
function authStatus() {
  return (
    state.connection?.status || (state.account ? "connected" : "disconnected")
  );
}
function authorized() {
  return authStatus() === "connected";
}
function renderAuth() {
  const status = authStatus(),
    needsAuth =
      !!state.account &&
      ["expired", "account-changed", "restored"].includes(status);
  $("auth-banner").hidden = !needsAuth;
  if (needsAuth) {
    $("auth-banner-title").textContent =
      status === "account-changed"
        ? "В браузере открыт другой аккаунт"
        : "Войдите снова, чтобы продолжить";
    $("auth-banner-description").textContent =
      status === "account-changed"
        ? "Библиотека прежнего аккаунта сохранена, его загрузки приостановлены. Войдите в нужный аккаунт на ЛитРес или подтвердите подключение нового."
        : status === "restored"
          ? "Каталог и очередь восстановлены из папки. Подтвердите вход в тот же аккаунт и нажмите «Продолжить все» в загрузках."
          : "Время входа на ЛитРес истекло. Ваш каталог и история на месте, новые загрузки приостановлены. Войдите на сайте и вернитесь сюда.";
  }
  if (!needsAuth) $("auth-banner-feedback").hidden = true;
  if (!authorized() && $("preview-dialog").open) {
    $("enqueue-btn").disabled = true;
    $("enqueue-btn").lastChild.textContent = "Сначала подтвердите вход";
  }
}
function destinationName() {
  return state.destination?.type === "folder"
    ? state.destination.name || "Выбранная папка"
    : `Папка загрузок Chrome / ${state.settings.folder || "LitRes"}`;
}
const audio = listening({ showError, demo: DEMO });
const folderAddress = createFolderAddress({
  demo: DEMO,
  toast,
  refresh: () => refresh(true),
  showError,
});
function renderDestination() {
  if ($("preview-dialog").open && !previewSubmitting) renderDefaultFolder();
  const folder = state.destination?.type === "folder";
  folderAddress.render(folder ? state.destination : null);
  $("destination-name").textContent = destinationName();
  $("destination-description").classList.toggle(
    "needs-grant",
    folder && ["denied", "prompt"].includes(state.destination.permission),
  );
  $("destination-description").textContent = folder
    ? state.destination.permission === "denied" ||
      state.destination.permission === "prompt"
      ? "Подтвердите доступ при скачивании или нажмите вкладку папки"
      : "Выбранная папка · для новых загрузок"
    : "Место сохранения новых книг";
  $("choose-destination").lastElementChild.textContent = (
    state.destinations || []
  ).length
    ? "+ Папка"
    : "Выбрать папку";
  $("choose-destination").disabled = DEMO || destinationChanging;
  const signature = JSON.stringify([
    state.destination,
    state.destinations,
    destinationChanging,
  ]);
  if (signature !== destinationSignature) {
    destinationSignature = signature;
    const entries = [
      { rootId: "", name: "Загрузки Chrome" },
      ...(state.destinations || []),
    ];
    $("destination-tabs").replaceChildren(
      ...entries.map((entry, index) => {
        const active = entry.rootId
          ? folder && state.destination.rootId === entry.rootId
          : !folder;
        const sameName = entries.filter((x) => x.name === entry.name);
        const label =
          sameName.length > 1
            ? `${entry.name} · ${sameName.findIndex((x) => x.rootId === entry.rootId) + 1}`
            : entry.name;
        const tab = button(
          label,
          "select-destination",
          "folder",
          `destination-tab${active ? " active" : ""}`,
        );
        tab.dataset.destinationId = entry.rootId;
        tab.setAttribute("aria-pressed", String(active));
        tab.title = entry.rootId
          ? `Новые загрузки в папку «${entry.name}»`
          : "Новые загрузки в папку Chrome";
        tab.disabled = DEMO || destinationChanging;
        return folderAddress.tab(tab, entry, active);
      }),
    );
  }
  if (DEMO)
    $("choose-destination").title =
      "В демонстрации выбор реальной папки отключён";
}
function render() {
  audio.visible(route === "library");
  audio.downloads?.(state.jobs || []);
  renderDestination();
  const connected = !!state.account;
  renderAuth();
  $("connection-view").hidden = connected || route === "settings";
  $("catalog-view").hidden =
    !connected || !["library", "new", "favorites"].includes(route);
  $("downloads-view").hidden = !connected || route !== "downloads";
  $("settings-view").hidden = route !== "settings";
  $("account-label").textContent =
    state.account?.label || "ЛитРес не подключён";
  $("account-status").textContent = connected
    ? authorized()
      ? "Библиотека подключена"
      : "Нужно подтвердить вход"
    : "Начните с подключения";
  $("account-dot").classList.toggle("connected", connected && authorized());
  $("app-version").textContent = state.version || "1.0";
  const total = state.stats.total ?? state.books.length,
    fresh = state.stats.new ?? state.books.filter((b) => b.isNew).length,
    active = new Set(
      state.jobs
        .filter((j) => matchesJob(j, "active") || j.status === "paused")
        .map((j) => String(j.bookId || j.id)),
    ).size;
  $("nav-total").textContent = total;
  $("nav-new").textContent = fresh;
  $("nav-new").hidden = !fresh;
  $("nav-active").textContent = active;
  $("nav-active").title = "В очереди и на паузе · " + bookCount(active);
  $("nav-active").hidden = !active;
  $("sync-btn").disabled =
    !authorized() || !!state.sync.running || !!state.sync.enriching;
  $("sync-btn").classList.toggle("is-busy", !!state.sync.running);
  $("sync-status").classList.toggle("error", !!state.sync.error);
  $("sync-status").textContent =
    state.sync.running || state.sync.enriching
      ? `${state.sync.enriching || state.sync.phase === "formats" ? "Уточняем форматы" : "Обновляем библиотеку"}${state.sync.count ? ` · ${state.sync.count}` : ""}`
      : state.sync.error
        ? String(state.sync.error)
        : connected
          ? `Обновлено ${formatDate(state.sync.lastSuccess)}`
          : "";
  if (connected && ["library", "new", "favorites"].includes(route))
    renderCatalog();
  if (connected && route === "downloads") renderJobs();
  if (route === "settings" && !initializedSettings) renderSettings();
  updateSelection();
}
function listValues(key) {
  return [
    ...new Set(
      state.books.flatMap((b) => {
        if (key === "year") return b.year ? [String(b.year)] : [];
        if (key === "series")
          return (b.series || [])
            .map((s) => (typeof s === "string" ? s : s.name))
            .filter(Boolean);
        if (key === "formats")
          return (b.formats || [])
            .map((x) => (typeof x === "string" ? x : x.format || x.label))
            .filter(Boolean);
        return b[key] || [];
      }),
    ),
  ].sort((a, b) => String(a).localeCompare(String(b), "ru"));
}
function fillOptions(id, values, first, labelFn = (v) => v) {
  const sel = $(id),
    old = sel.value;
  sel.replaceChildren();
  const initial = node("option", "", first);
  initial.value = "";
  sel.append(initial);
  for (const value of values) {
    const opt = node("option", "", labelFn(value));
    opt.value = value;
    sel.append(opt);
  }
  sel.value = values.includes(old) ? old : "";
}
function renderCatalog() {
  for (const book of state.books)
    if (book.downloadRestricted) selected.delete(String(book.id));
  const titles = {
    library: [
      "КНИГИ, КОТОРЫЕ ВЫ ВЫБРАЛИ",
      "Моя библиотека",
      "Соберите всё любимое в одном месте. И сохраните себе.",
    ],
    new: [
      "ПОСЛЕ ОБНОВЛЕНИЯ БИБЛИОТЕКИ",
      "Новое",
      "Здесь собраны новые книги и те, которые снова можно скачать. Выберите, что сохранить.",
    ],
    favorites: [
      "К НИМ ХОЧЕТСЯ ВОЗВРАЩАТЬСЯ",
      "Избранное",
      "Любимые книги всегда под рукой.",
    ],
  };
  const t = titles[route];
  $("catalog-eyebrow").textContent = t[0];
  $("catalog-description").textContent = t[2];
  $("catalog-title").firstChild.textContent = `${t[1]} `;
  const scoped = state.books.filter((b) =>
    route === "new" ? b.isNew : route === "favorites" ? b.favorite : true,
  );
  const narrators = listValues("narrators").filter(
    (name) => typeof name === "string" && name.trim(),
  );
  $("narrator-filter").hidden = !narrators.length;
  if (filters.narrator && !narrators.includes(filters.narrator))
    delete filters.narrator;
  const normalizedFilters = {
    ...filters,
    sort: filters.sort === "newest" ? "added" : filters.sort,
  };
  visibleBooks = filterBooks(
    scoped.filter((b) =>
      filters.minDuration || filters.maxDuration ? b.kind === "audio" : true,
    ),
    normalizedFilters,
  );
  $("heading-count").textContent = scoped.length;
  $("stat-total").textContent = state.stats.total ?? state.books.length;
  $("stat-downloaded").textContent =
    state.stats.downloaded ??
    state.books.filter((b) => b.status === "downloaded").length;
  $("stat-new").textContent =
    state.stats.new ?? state.books.filter((b) => b.isNew).length;
  $("visible-count").textContent = bookCount(visibleBooks.length);
  $("footer-count").textContent =
    `Показано ${visibleBooks.length} из ${scoped.length}`;
  const activeFilters =
    Object.entries(filters).filter(
      ([k, v]) =>
        !["sort", "kind"].includes(k) &&
        v !== "" &&
        v !== undefined &&
        v !== null,
    ).length + (filters.kind !== "all" ? 1 : 0);
  $("filter-count").hidden = !activeFilters;
  $("filter-count").textContent = activeFilters;
  $("clear-filters").hidden = !activeFilters;
  $("mark-seen").hidden = route !== "new" || !scoped.length;
  const key = JSON.stringify([
    view,
    route,
    normalizedFilters,
    state.books.map((b) => [
      b.id,
      b.title,
      b.authors,
      b.narrators,
      b.cover,
      b.url,
      b.kind,
      b.demoColor,
      b.status,
      b.favorite,
      b.isNew,
      b.downloadRestored,
      b.rating,
      b.duration,
      b.pages,
      b.formats,
      b.files?.length,
    ]),
  ]);
  if (key !== catalogSignature) {
    catalogSignature = key;
    const container = $("books");
    container.className = `books-grid${view === "list" ? " list" : ""}`;
    container.replaceChildren(...visibleBooks.map(renderBookCard));
    $("empty-catalog").hidden = visibleBooks.length > 0;
    if (!scoped.length) {
      $("empty-title").textContent =
        route === "favorites"
          ? "Любимые книги будут здесь"
          : route === "new"
            ? "Вы всё просмотрели"
            : "Библиотека пока пуста";
      $("empty-description").textContent =
        route === "favorites"
          ? "Нажмите на сердечко у книги, чтобы добавить её в избранное."
          : route === "new"
            ? "Обновите библиотеку, чтобы проверить, появились ли новые книги или доступные файлы."
            : state.sync.running
              ? "Загружаем вашу библиотеку…"
              : "Обновите библиотеку или проверьте аккаунт на ЛитРес.";
    } else {
      $("empty-title").textContent = "Ничего не нашлось";
      $("empty-description").textContent =
        "Попробуйте другое название или уберите часть фильтров.";
    }
  }
  if (document.activeElement?.tagName !== "SELECT") {
    fillOptions("filter-author", listValues("authors"), "Все авторы");
    fillOptions("filter-narrator", narrators, "Все чтецы");
    fillOptions("filter-series", listValues("series"), "Все серии");
    fillOptions("filter-genre", listValues("genres"), "Все жанры");
    fillOptions(
      "filter-format",
      listValues("formats"),
      "Все форматы",
      (v) => formatLabels[v] || v,
    );
    fillOptions("filter-year", listValues("year").reverse(), "Любой год");
    for (const [id, key] of [
      ["filter-author", "author"],
      ["filter-narrator", "narrator"],
      ["filter-series", "series"],
      ["filter-genre", "genre"],
      ["filter-format", "format"],
      ["filter-year", "year"],
    ])
      $(id).value = filters[key] || "";
  }
  document.querySelectorAll("[data-kind]").forEach((b) => {
    b.classList.toggle("active", b.dataset.kind === filters.kind);
    b.setAttribute("aria-pressed", String(b.dataset.kind === filters.kind));
  });
  document.querySelectorAll("[data-view]").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === view);
    b.setAttribute("aria-pressed", String(b.dataset.view === view));
  });
  $("sort").value = filters.sort;
}
function cover(book) {
  const src = publicCoverUrl(book.cover);
  if (src) {
    const img = node("img", "book-cover");
    img.alt = `Обложка: ${book.title}`;
    img.loading = "lazy";
    img.referrerPolicy = "no-referrer";
    img.src = src;
    img.addEventListener(
      "error",
      () => img.replaceWith(cover({ ...book, cover: "" })),
      { once: true },
    );
    return img;
  }
  const palettes = [
    "sage",
    "ink",
    "clay",
    "cream",
    "coral",
    "blue",
    "olive",
    "gold",
  ];
  const hash = [...String(book.id)].reduce((a, c) => a + c.charCodeAt(0), 0);
  const color = palettes.includes(book.demoColor)
    ? book.demoColor
    : palettes[hash % palettes.length];
  const art = node("div", `book-art cover-${color}`);
  art.setAttribute("aria-label", `Книга: ${book.title}`);
  art.append(
    node("small", "", DEMO ? "КОЛЛЕКЦИЯ DOWLIT" : "ЛИЧНАЯ БИБЛИОТЕКА"),
    node("strong", "", book.title),
    node("span", "", (book.authors || []).join(", ") || "КНИГА"),
  );
  return art;
}
function renderBookCard(book) {
  const card = node("article", "book-card");
  card.dataset.bookId = book.id;
  const cb = node("input", "book-select");
  cb.type = "checkbox";
  cb.checked = selected.has(String(book.id));
  cb.disabled = !!book.downloadRestricted;
  if (cb.disabled) cb.title = "ЛитРес не разрешает скачать это издание файлом";
  cb.dataset.selectId = book.id;
  cb.setAttribute("aria-label", `Выбрать книгу «${book.title}»`);
  card.append(cb);
  const fav = button(
    "",
    null,
    "heart",
    "icon-button book-favorite" + (book.favorite ? " is-favorite" : ""),
  );
  fav.dataset.favoriteId = book.id;
  fav.setAttribute(
    "aria-label",
    book.favorite
      ? `Убрать «${book.title}» из избранного`
      : `Добавить «${book.title}» в избранное`,
  );
  fav.setAttribute("aria-pressed", String(!!book.favorite));
  card.append(fav);
  const frame = node("div", "cover-frame");
  const coverBtn = button("", null, null, "cover-button");
  coverBtn.dataset.detailId = book.id;
  coverBtn.setAttribute("aria-label", `Открыть книгу «${book.title}»`);
  coverBtn.append(cover(book));
  const badges = node("div", "cover-badges");
  if (book.downloadRestricted)
    badges.append(node("span", "cover-tag", "Только на ЛитРес"));
  else if (book.isNew)
    badges.append(
      node(
        "span",
        "cover-tag new",
        book.downloadRestored ? "Снова доступно" : "НОВОЕ",
      ),
    );
  else if (book.status === "downloaded") {
    const badge = node("span", "cover-tag");
    badge.append(icon("check"), "Скачано");
    badges.append(badge);
  } else if (book.status === "failed")
    badges.append(node("span", "cover-tag", "Ошибка"));
  const kindBadge =
    bookLink(book, "cover-tag kind") || node("span", "cover-tag kind");
  kindBadge.append(icon(book.kind === "audio" ? "headphones" : "book"));
  kindBadge.append(node("span", "", book.kind === "audio" ? "Аудио" : "Книга"));
  if (kindBadge.href) kindBadge.append(icon("external"));
  badges.append(kindBadge);
  frame.append(coverBtn, badges);
  card.append(frame);
  const info = node("div", "book-info"),
    h = node("h3"),
    title = button(book.title, null, null, "book-title-button");
  title.dataset.detailId = book.id;
  h.append(title);
  info.append(
    h,
    node(
      "div",
      "book-author",
      (book.authors || []).join(", ") || "Автор не указан",
    ),
  );
  if (book.narrators?.length) {
    const names = book.narrators.join(", ");
    const line = node(
      "div",
      "book-narrator",
      (book.narrators.length === 1 ? "Читает " : "Читают ") + names,
    );
    line.title = names;
    info.append(line);
  }
  const meta = node("div", "book-meta-line");
  if (book.rating) {
    const rating = node("span", "book-rating");
    rating.append(icon("star"), Number(book.rating).toFixed(1));
    meta.append(rating);
  }
  const facts =
    book.kind === "audio"
      ? formatDuration(book.duration)
      : book.pages
        ? `${book.pages} стр.`
        : book.year
          ? String(book.year)
          : "";
  if (facts) {
    if (meta.children.length) meta.append(node("span", "book-meta-dot"));
    meta.append(node("span", "", facts));
  }
  const formats = (book.formats || [])
    .map((f) => (typeof f === "string" ? f : f.format))
    .filter(Boolean);
  if (formats.length) {
    if (meta.children.length) meta.append(node("span", "book-meta-dot"));
    meta.append(
      node(
        "span",
        "",
        (formatLabels[formats[0]] || formats[0]).replace(" · ZIP", ""),
      ),
    );
  }
  info.append(meta);
  card.append(info);
  const side = node("div", "book-list-side");
  side.append(
    node(
      "span",
      "book-state",
      book.downloadRestored
        ? "Снова доступно"
        : statusLabels[book.status] || "Не скачано",
    ),
  );
  if (book.downloadRestricted) {
    const open = bookLink(book, "button button-outline button-small");
    if (open) {
      open.append("Открыть", icon("external"));
      side.append(open);
    }
  } else {
    const dl = button(
      "Скачать",
      null,
      "download",
      "button button-outline button-small",
    );
    dl.dataset.previewId = book.id;
    side.append(dl);
  }
  card.append(side);
  return card;
}
function updateSelection() {
  const selectable = visibleBooks.filter((b) => !b.downloadRestricted);
  const count = selected.size,
    shown = selectable.filter((b) => selected.has(String(b.id))).length;
  $("select-all").disabled = !selectable.length;
  $("selection-label").textContent = count ? `Выбрано: ${count}` : "";
  $("select-all").checked =
    selectable.length > 0 && shown === selectable.length;
  $("select-all").indeterminate = shown > 0 && shown < selectable.length;
  $("save-selected-top").disabled = !count;
  const backup = $("backup-library");
  backup.disabled =
    !state.books.length || (!!state.sync.running && !state.sync.lastSuccess);
  backup.dataset.action = authorized() ? "preview-library" : "reconnect-prompt";
  backup.title =
    backup.disabled && state.sync.running
      ? "Дождитесь первой загрузки библиотеки"
      : "Все книги текущего каталога, независимо от фильтров и выделения";
  $("save-selected-top").lastChild.textContent = authorized()
    ? "Скачать выбранные"
    : "Войти для скачивания";
  $("save-selected-top").dataset.action = authorized()
    ? "preview-selection"
    : "reconnect-prompt";
  $("selection-bar").hidden =
    !count ||
    !["library", "new", "favorites"].includes(route) ||
    !state.account;
  $("selection-bar-count").textContent = `Выбрано: ${bookCount(count)}`;
  const selectionButton = $("selection-bar").querySelector(".button");
  selectionButton.firstChild.textContent = authorized()
    ? "Выбрать форматы и скачать"
    : "Войти для скачивания";
  selectionButton.dataset.action = authorized()
    ? "preview-selection"
    : "reconnect-prompt";
}
function clearFilters() {
  filters = { search: "", kind: "all", sort: filters.sort };
  $("search").value = "";
  [
    "filter-author",
    "filter-narrator",
    "filter-series",
    "filter-genre",
    "filter-format",
    "filter-rating",
    "filter-year",
    "filter-duration",
    "filter-status",
  ].forEach((id) => ($(id).value = ""));
  catalogSignature = "";
  renderCatalog();
  updateSelection();
}
const JOBS_PER_PAGE = 50;
function renderJobPages(total, pages) {
  for (const bar of document.querySelectorAll(".job-pages")) {
    bar.hidden = pages <= 1;
    if (bar.hidden) continue;
    if (!bar.childElementCount) {
      const css = "button button-small button-outline";
      const prev = button("Назад", "", null, css);
      const next = button("Далее", "", null, css);
      const select = node("select");
      const range = node("span");
      if (bar === document.querySelector(".job-pages"))
        range.setAttribute("role", "status");
      select.setAttribute("aria-label", "Страница загрузок");
      const changePage = (index) => {
        jobPage = index;
        renderJobs();
        const top = document.querySelector(".job-pages");
        if (bar !== top) top.scrollIntoView({ block: "center" });
        if (bar !== top || prev.disabled || next.disabled)
          top.querySelector("select").focus({ preventScroll: true });
      };
      prev.onclick = () => changePage(jobPage - 1);
      next.onclick = () => changePage(jobPage + 1);
      select.onchange = () => changePage(select.selectedIndex);
      bar.append(range, prev, select, next);
    }
    const [range, prev, select, next] = bar.children;
    const start = jobPage * JOBS_PER_PAGE;
    range.textContent = `${start + 1}–${Math.min(start + JOBS_PER_PAGE, total)} из ${total}`;
    prev.disabled = jobPage === 0;
    next.disabled = jobPage === pages - 1;
    if (select.length !== pages)
      select.replaceChildren(
        ...Array.from(
          { length: pages },
          (_, i) => new Option(`Стр. ${i + 1} из ${pages}`),
        ),
      );
    select.selectedIndex = jobPage;
  }
}
// Only the page has the user gesture needed to renew a directory grant.
// A retry always targets the original folder, even if the active tab changed.
async function checkRetryFolders(ids) {
  if (DEMO) return;
  if (needsReload()) throw new Error(reloadNotice);
  const selected = ids && new Set(ids);
  const folders = new Map();
  for (const job of state.jobs) {
    if (
      !job.folderRootId ||
      !(selected ? selected.has(job.id) : job.status === "failed")
    )
      continue;
    folders.set(job.folderRootId, job.folderRootName);
  }
  for (const [id, name] of folders) {
    try {
      const handle = await getLibraryDirectoryById(id, {
        requestPermission: true,
      });
      if (handle) continue;
    } catch (error) {
      if (
        error.code !== "FOLDER_PERMISSION" &&
        !(error instanceof DOMException)
      )
        throw error;
    }
    throw new Error(
      "Нет доступа к папке «" +
        (name || "Библиотека") +
        "». Подключите диск и разрешите запись в эту папку. Затем повторите загрузку.",
    );
  }
}
const cards = createDownloadCards({
  node,
  icon,
  bookLink,
  button,
  fileCount,
  labels: jobLabels,
  formatLabels,
  control(target, command, ids, title) {
    const run = () =>
      withBusy(target, async () => {
        if (command === "retry") await checkRetryFolders(ids);
        await api("controlJobs", { ids, command });
        await refresh(true);
      });
    if (command === "cancel")
      confirmAction(
        "Отменить загрузку?",
        title +
          " · " +
          fileCount(ids.length) +
          ". Уже сохранённые файлы останутся на компьютере.",
        run,
        "Отменить загрузку",
      );
    else void run();
  },
});
function renderJobs() {
  const paused = state.settings?.queuePaused;
  const pauseId = state.settings.queuePauseId || "legacy";
  // Jobs added during a global pause wait for explicit permission to start.
  const jobs = paused
    ? state.jobs.map((job) =>
        job.status === "queued" && job.runDuringPause !== pauseId
          ? { ...job, status: "paused" }
          : job,
      )
    : state.jobs;
  $("queue-paused").hidden = !paused;
  const visible = groupDownloads(jobs, state.books, jobFilter);
  const pages = Math.ceil(visible.length / JOBS_PER_PAGE);
  jobPage = Math.max(0, Math.min(jobPage, pages - 1));
  const start = jobPage * JOBS_PER_PAGE;
  const page = visible.slice(start, start + JOBS_PER_PAGE);
  const stats = summarizeJobs(jobs);
  const restricted = stats.restricted
    ? new Set(
        jobs
          .filter((j) => j.status === "restricted")
          .map((j) => j.bookId ?? j.id),
      ).size
    : 0;
  const restrictedTab = document.querySelector(
    '[data-job-filter="restricted"]',
  );
  restrictedTab.hidden = !restricted && jobFilter !== "restricted";
  restrictedTab.textContent =
    "Только на ЛитРес" + (restricted ? " · " + restricted : "");
  const reviewTab = document.querySelector('[data-job-filter="review"]');
  reviewTab.hidden = !stats.review && jobFilter !== "review";
  reviewTab.textContent =
    "Проверить аудио" + (stats.review ? " · " + stats.review : "");
  document.querySelector('[data-action="retry-failed"]').hidden =
    !stats.failed || jobFilter === "restricted";
  document.querySelector("#downloads-view .queue-actions").hidden =
    jobFilter === "restricted" || jobFilter === "review";
  const retryHint = $("queue-retry-hint");
  retryHint.hidden =
    !needsReload() && (!stats.failed || !["failed", "all"].includes(jobFilter));
  if (!retryHint.hidden)
    retryHint.textContent = needsReload()
      ? reloadNotice
      : "«Повторить ошибки» вернёт в очередь только файлы с ошибками (" +
        stats.failed +
        "). Уже сохранённые файлы останутся на месте.";
  const hasCancelled = stats.cancelled > 0;
  const counts = [
    [
      "В процессе",
      stats.active,
      stats.transferring.length +
        " в работе · " +
        (stats.active - stats.transferring.length) +
        " в очереди",
    ],
    ["Сохранено", stats.completed],
    ["На паузе", stats.paused],
    ["Нужна помощь", stats.failed],
  ];
  // A progress tick only needs to touch the changed rows on the current page.
  cards.render(page, jobs, jobFilter);
  const key = JSON.stringify([
    jobs.length,
    counts,
    stats.review,
    restricted,
    hasCancelled,
    jobFilter,
    visible.length,
    jobPage,
  ]);
  if (key === jobsSignature) return;
  $("jobs-count").textContent = visible.length;
  $("jobs-caption").textContent =
    jobFilter === "review"
      ? "Оригиналы сохранены. Проверьте отмеченные дорожки и архивы в разделе «Файлы»."
      : jobFilter === "restricted"
        ? "Эти издания можно открыть на сайте или в приложении ЛитРес. Они не требуют повторной загрузки."
        : bookCount(visible.length) +
          (jobFilter === "all" ? "" : " по фильтру") +
          " · " +
          fileCount(stats.total) +
          " всего";
  $("queue-summary").replaceChildren(
    ...counts.map(([label, count, detail]) => {
      const el = node("div", "queue-stat");
      el.append(node("span", "", label), node("strong", "", count));
      if (detail && stats.active) el.append(node("small", "", detail));
      return el;
    }),
  );
  renderJobPages(visible.length, pages);
  const empty = $("empty-jobs");
  empty.hidden = visible.length > 0;
  if (!empty.hidden) {
    empty.querySelector("h2").textContent =
      jobs.length && jobFilter === "failed"
        ? stats.active
          ? "Ошибок нет. Загрузки продолжаются."
          : "Загрузок с ошибками нет"
        : jobs.length
          ? "Нет загрузок с таким статусом"
          : "Здесь появятся ваши загрузки";
    empty.querySelector("p").hidden = jobs.length > 0;
    empty.querySelector("button").hidden = jobs.length > 0;
  }
  document.querySelectorAll("[data-job-filter]").forEach((b) => {
    const active = b.dataset.jobFilter === jobFilter;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
    if (b.dataset.jobFilter === "cancelled")
      b.hidden = !active && !hasCancelled;
  });
  jobsSignature = key;
}
function renderSettings() {
  initializedSettings = true;
  const form = $("settings-form"),
    s = state.settings || {};
  for (const name of [
    "folder",
    "destination",
    "layout",
    "audioFormat",
    "concurrency",
    "intervalHours",
    "filenameTemplate",
    "mp3Template",
  ])
    if (form.elements[name])
      form.elements[name].value =
        s[name] ??
        {
          folder: "LitRes",
          destination: state.destination?.type || "downloads",
          layout: "author-title",
          audioFormat: "best",
          concurrency: 3,
          intervalHours: 6,
          filenameTemplate: "",
          mp3Template: "",
        }[name];
  for (const name of [
    "monitoring",
    "notifications",
    "saveMetadata",
    "saveCover",
    "extractArchives",
    "autoOptimize",
  ])
    form.elements[name].checked = !!s[name];
  const mp3 = form.elements.mp3Template.value;
  form.elements.mp3Preset.value = [...form.elements.mp3Preset.options].some(
    (o) => o.value === mp3,
  )
    ? mp3
    : "manual";
  for (const name of ["compareZip", "writeAudioTags"])
    form.elements[name].checked = s[name] !== false;
  form.elements.allTexts.checked = !!s.textFormats?.includes("all");
  $("settings-text-formats").hidden = form.elements.allTexts.checked;
  $("settings-text-formats").replaceChildren(
    ...Object.entries(formatLabels)
      .filter(([f]) => !isKnownAudioFormat(f))
      .map(([value, label]) => {
        const el = node("label");
        const cb = node("input");
        cb.type = "checkbox";
        cb.name = "textFormats";
        cb.value = value;
        cb.checked =
          (s.textFormats || ["epub"]).includes(value) ||
          (form.elements.allTexts.checked && value === "epub");
        el.append(cb, document.createTextNode(label));
        return el;
      }),
  );
  $("settings-account-label").textContent =
    state.account?.label || "Библиотека не подключена";
  $("disconnect-btn").disabled = !state.account;
  updateFolderExample();
}
function updateFolderExample() {
  const form = $("settings-form"),
    folder = form.elements.folder.value.trim() || "LitRes",
    layout = form.elements.layout.value;
  const manual = form.elements.mp3Preset.value === "manual";
  $("mp3-manual").hidden = !manual;
  $("settings-text-formats").hidden = form.elements.allTexts.checked;
  const destination = form.elements.destination.value;
  const file = {
    filename: "00.mp3",
    key: "a",
    chapter: "Пролог",
    format: "mp3-128",
    id: "1",
  };
  const book = {
    id: "1",
    authors: ["Автор"],
    narrators: ["Чтец"],
    title: "Название",
    series: [{ name: "Серия", order: 1 }],
    files: [file],
  };
  const mp3Template = manual
    ? form.elements.mp3Template.value.trim()
    : form.elements.mp3Preset.value;
  try {
    const path = buildFilePath(
      book,
      file,
      downloadSettings({
        autoOptimize: form.elements.autoOptimize.checked,
        folder,
        layout,
        mp3Template,
        destination,
      }),
    );
    $("folder-example").textContent =
      (destination === "folder"
        ? state.destination?.name || "Выбранная папка"
        : "Загрузки Chrome") +
      " / " +
      path.split("/").join(" / ");
  } catch (error) {
    $("folder-example").textContent = error.message;
  }
}
async function saveSettings(event) {
  event.preventDefault();
  const form = event.currentTarget,
    submit = form.querySelector("[type=submit]");
  await withBusy(submit, async () => {
    if (DEMO) throw new Error("Настройки в демо не сохраняются.");
    const textFormats = form.elements.allTexts.checked
      ? ["all"]
      : [...form.querySelectorAll("[name=textFormats]:checked")].map(
          (x) => x.value,
        );
    if (!textFormats.length)
      throw new Error("Выберите хотя бы один формат электронной книги.");
    let notifications = form.elements.notifications.checked;
    if (notifications && globalThis.chrome?.permissions) {
      const granted = await chrome.permissions.request({
        permissions: ["notifications"],
      });
      if (!granted) {
        notifications = false;
        form.elements.notifications.checked = false;
        toast(
          "Системные уведомления не разрешены. Обновления появятся в разделе «Новое».",
        );
      }
    }
    const settings = {
      folder: form.elements.folder.value.trim(),
      destination: form.elements.destination.value,
      layout: form.elements.layout.value,
      audioFormat: form.elements.audioFormat.value,
      textFormats,
      concurrency: Number(form.elements.concurrency.value),
      intervalHours: Number(form.elements.intervalHours.value),
      monitoring: form.elements.monitoring.checked,
      notifications,
      saveMetadata: form.elements.saveMetadata.checked,
      saveCover: form.elements.saveCover.checked,
      autoOptimize: form.elements.autoOptimize.checked,
      filenameTemplate: form.elements.filenameTemplate.value.trim(),
      mp3Template:
        form.elements.mp3Preset.value === "manual"
          ? form.elements.mp3Template.value.trim()
          : form.elements.mp3Preset.value,
      writeAudioTags: form.elements.writeAudioTags.checked,
      compareZip: form.elements.compareZip.checked,
      extractArchives: form.elements.extractArchives.checked,
    };
    if (
      !settings.folder ||
      /[\\/]/.test(settings.folder) ||
      [".", ".."].includes(settings.folder)
    )
      throw new Error(
        "Укажите одно название подпапки без слешей, например LitRes.",
      );
    const result = await api("updateSettings", { settings });
    state.settings = result?.settings || result || settings;
    $("settings-save-status").textContent = "Настройки сохранены";
    toast("Настройки сохранены");
    await refresh(true);
  });
}
async function openDetail(id) {
  currentDetail = String(id);
  const dialog = $("detail-dialog");
  $("detail-content").replaceChildren(loading("Загружаем сведения о книге…"));
  showModal(dialog);
  try {
    const book = state.books.find((b) => String(b.id) === currentDetail);
    if (!book) throw new Error("Книга не найдена в текущей библиотеке.");
    if (
      (!book.formatsLoaded || typeof book.downloadRestricted !== "boolean") &&
      authorized()
    ) {
      await api("loadFormats", { bookIds: [currentDetail] });
      await refresh(true);
    }
    if (!dialog.open || currentDetail !== String(id)) return;
    renderDetail(
      state.books.find((b) => String(b.id) === currentDetail) || book,
    );
  } catch (e) {
    $("detail-content").replaceChildren(
      node("h2", "", "Не удалось открыть книгу"),
      node("p", "dialog-description", e.message),
    );
  }
}
function loading(text) {
  const wrap = node("div", "loading-placeholder");
  wrap.append(node("span", "spinner"), node("span", "", text));
  return wrap;
}
function renderDetail(book) {
  const root = $("detail-content");
  root.replaceChildren();
  const header = node("div", "detail-header"),
    art = bookLink(book, "detail-cover") || node("div", "detail-cover");
  art.append(cover(book));
  header.append(art);
  const meta = node("div", "detail-meta");
  meta.append(
    node(
      "div",
      "eyebrow",
      book.kind === "audio" ? "АУДИОКНИГА" : "ЭЛЕКТРОННАЯ КНИГА",
    ),
  );
  const title = node("h2", "", book.title);
  title.id = "detail-title";
  meta.append(
    title,
    node("div", "book-author", (book.authors || []).join(", ")),
  );
  const facts = node("dl", "detail-facts");
  const entries = [
    ["Рейтинг", book.rating ? `${Number(book.rating).toFixed(1)} / 5` : null],
    ["Год", book.year || null],
    [
      "Длительность",
      book.kind === "audio" ? formatDuration(book.duration) : null,
    ],
    ["Объём", book.pages ? `${book.pages} стр.` : null],
    [
      book.narrators?.length > 1 ? "Читают" : "Читает",
      (book.narrators || []).join(", ") || null,
    ],
    ["Состояние", statusLabels[book.status] || "Не скачано"],
  ];
  for (const [label, value] of entries) {
    if (!value) continue;
    const el = node("div");
    el.append(node("dt", "", label), node("dd", "", value));
    facts.append(el);
  }
  meta.append(facts);
  const tags = node("div", "detail-tags");
  if (book.downloadRestored)
    tags.append(node("span", "detail-tag", "Снова можно скачать"));
  for (const genre of (book.genres || []).slice(0, 4))
    tags.append(node("span", "detail-tag", genre));
  for (const series of (book.series || []).slice(0, 1))
    tags.append(
      node(
        "span",
        "detail-tag",
        typeof series === "string" ? series : series.name,
      ),
    );
  meta.append(tags);
  header.append(meta);
  root.append(header);
  audio.detail(root, book);
  if (book.annotation)
    root.append(node("p", "detail-annotation", book.annotation));
  if (book.downloadRestricted) {
    const actions = node("div", "detail-actions");
    const link = bookLink(book, "button button-primary");
    if (link) {
      link.append("Открыть на ЛитРес", icon("external"));
      actions.append(link);
    }
    root.append(
      node(
        "p",
        "no-files-message",
        "ЛитРес разрешает открыть это издание только на сайте или в приложении. Сохранить отдельный файл нельзя.",
      ),
      actions,
    );
    return;
  }
  const formats = node("section", "detail-formats");
  const formatHeading = node("div", "detail-format-heading");
  formatHeading.append(node("h3", "", "Что сохранить"));
  const backup = button(
    "Полный бэкап книги",
    authorized() ? "detail-backup" : "reconnect-prompt",
    "database",
    "button button-small button-outline",
  );
  backup.id = "detail-backup";
  formatHeading.append(backup);
  formats.append(
    formatHeading,
    node(
      "p",
      "format-selection-help",
      "Отметьте нужные форматы или сохраните все доступные, вместе с обложкой и сведениями о книге. Фрагменты не скачиваются.",
    ),
  );
  const byFormat = new Map();
  for (const f of book.files || []) {
    if (f.fragment) continue;
    if (!byFormat.has(f.format)) byFormat.set(f.format, []);
    byFormat.get(f.format).push(f);
  }
  if (!byFormat.size)
    formats.append(
      node(
        "p",
        "no-files-message",
        authorized()
          ? "Файлы для скачивания недоступны. Проверьте доступ к полной книге на ЛитРес."
          : "Подтвердите вход, чтобы увидеть доступные форматы и скачать книгу.",
      ),
    );
  const selectedFormats = new Set(
    selectFiles(book, downloadSettings(state.settings)).map((f) => f.format),
  );
  if (byFormat.has("mp3-zip")) {
    const hasTracks = [...byFormat.keys()].some(isMp3Track);
    formats.append(
      node(
        "p",
        "format-selection-help",
        hasTracks
          ? "ЛитРес предлагает отдельные MP3 и ZIP. Для одного комплекта дорожек выберите «Моя библиотека» при сохранении. Отмечайте ZIP вручную, только если нужен и сам архив."
          : "ЛитРес предлагает MP3 в ZIP. В режиме «Моя библиотека» в подключённой папке сохраним отдельные дорожки.",
      ),
    );
  }
  for (const [format, files] of byFormat) {
    const label = node("label", "format-option"),
      cb = node("input");
    const audio = files[0].kind === "audio" || isKnownAudioFormat(format);
    cb.type = "checkbox";
    cb.name = audio ? "detailAudio" : "detailText";
    cb.value = format;
    cb.defaultChecked = selectedFormats.has(format);
    if (cb.checked) label.classList.add("selected");
    const info = node("span");
    info.append(
      node("strong", "", formatLabels[format] || files[0].label || format),
      node(
        "small",
        "",
        `${fileCount(files.length)} · ${formatBytes(files.reduce((n, f) => n + (Number(f.size) || 0), 0))}`,
      ),
    );
    label.append(cb, info);
    formats.append(label);
  }
  root.append(formats);
  const actions = node("div", "detail-actions");
  const link = bookLink(book, "button button-outline");
  if (link) {
    link.append("На ЛитРес", icon("external"));
    actions.append(link);
  } else actions.append(node("span"));
  const save = button(
    authorized() ? "Дальше: проверить файлы" : "Войти для скачивания",
    authorized() ? "detail-preview" : "reconnect-prompt",
    "arrow-right",
    "button button-primary",
  );
  save.disabled = authorized() && !formats.querySelector("input:checked");
  actions.append(save);
  root.append(actions);
}
function isMp3Track(format) {
  return /^mp3(?:-\d+)?$/.test(format);
}
function customFormatSelection(overrides = null) {
  const source = overrides || downloadSettings(state.settings);
  const audio = Array.isArray(source.audioFormats)
    ? source.audioFormats
    : [source.audioFormat || ""];
  const text = source.textFormats || [];
  const known = [
    ...new Set([
      ...Object.keys(formatLabels),
      ...previewIds.flatMap((id) =>
        (state.books.find((b) => String(b.id) === id)?.files || [])
          .filter((f) => !f.fragment)
          .map((f) => f.format),
      ),
    ]),
  ];
  return {
    audioFormats: audio.includes("all")
      ? known.filter(isAudioFormat)
      : [...audio].filter(Boolean),
    textFormats: text.includes("all")
      ? known.filter((f) => !isAudioFormat(f))
      : [...text],
  };
}
function isKnownAudioFormat(format) {
  return format.startsWith("mp3") || format === "m4b" || format === "m4a";
}
function isAudioFormat(format) {
  return (
    isKnownAudioFormat(format) ||
    previewIds.some((id) =>
      state.books
        .find((b) => String(b.id) === id)
        ?.files?.some((f) => f.format === format && f.kind === "audio"),
    )
  );
}
function applyPreviewMode() {
  const overrides = {
    all: { allFormats: true },
    best: { bestAudio: true },
    economy: { economy: true },
    custom: previewCustom,
    preferred: {},
  };
  previewOverrides = { ...previewBase, ...overrides[previewMode] };
  const optimized = !!previewRootId && state.settings.autoOptimize;
  const preferred = $("preview-format-options").querySelector(
    '[value="preferred"] + span small',
  );
  if (preferred)
    preferred.textContent = optimized
      ? "Все тексты и лучшее аудио"
      : state.settings.audioFormat === "best"
        ? "Тексты по выбору и лучшее аудио"
        : formatLabels[state.settings.audioFormat] || "Ваш обычный набор";
  $("preview-custom-formats").hidden = previewMode !== "custom";
  $("preview-mode-help").textContent = {
    all: "Оригиналы во всех доступных форматах, включая разные варианты качества и ZIP. Не меняем теги. Фрагменты исключены.",
    economy:
      "Все тексты и один аудиоформат на книгу. Сначала M4B, при его отсутствии MP3, затем M4A или ZIP.",
    best: "Все полные текстовые форматы и лучшие доступные MP3, M4B и M4A. В подключённой папке проверим аудио и сохраним MP3 отдельными файлами.",
    custom:
      "Можно выбрать несколько текстовых и аудиоформатов. Если у книги их нет, она появится в списке недоступных.",
    preferred: optimized
      ? "Сохраним все тексты, M4B, M4A и один проверенный комплект отдельных MP3."
      : "Используем ваши форматы из настроек. Если выбранного формата нет, покажем это перед загрузкой.",
  }[previewMode];
  if (optimized && previewMode !== "all")
    $("preview-mode-help").textContent +=
      " Автооптимизация добавит серию, номера глав, теги, обложку и book.json.";
  $("preview-format-options")
    .querySelectorAll(".preview-mode")
    .forEach((label) =>
      label.classList.toggle("selected", label.querySelector("input").checked),
    );
}
function renderCustomFormats() {
  const root = $("preview-custom-formats");
  root.replaceChildren();
  const known = [
    ...new Set([
      ...Object.keys(formatLabels),
      ...previewIds.flatMap((id) =>
        (state.books.find((b) => String(b.id) === id)?.files || [])
          .filter((f) => !f.fragment)
          .map((f) => f.format),
      ),
    ]),
  ];
  for (const [audio, title] of [
    [false, "Электронные книги"],
    [true, "Аудиокниги"],
  ]) {
    const group = node("fieldset", "preview-format-group");
    group.append(node("legend", "", title));
    const options = known.filter((f) => isAudioFormat(f) === audio);
    if (audio) options.unshift("best");
    for (const format of options) {
      const label = node("label"),
        check = node("input");
      check.type = "checkbox";
      check.name = audio ? "previewAudioFormats" : "previewTextFormats";
      check.value = format;
      check.checked =
        previewCustom[audio ? "audioFormats" : "textFormats"].includes(format);
      label.append(
        check,
        document.createTextNode(
          format === "best"
            ? "Лучшее аудио для каждой книги"
            : formatLabels[format] || format,
        ),
      );
      group.append(label);
    }
    root.append(group);
  }
}
let defaultChoice = null,
  previewRootId = "",
  previewChanging = false,
  previewSession = 0;
const folderSelect = $("preview-folder"),
  defaultFolder = $("preview-default"),
  newFolder = $("preview-new-folder"),
  permissionButton = $("preview-permission");
function renderDefaultFolder() {
  const current =
    previewRootId ===
    (state.destination?.type === "folder" ? state.destination.rootId : "");
  defaultFolder.checked = current || defaultChoice === previewRootId;
  defaultFolder.disabled =
    current || DEMO || previewChanging || previewSubmitting;
  defaultFolder.parentElement.title = current
    ? "Эта папка уже используется по умолчанию"
    : "Применить при нажатии «Скачать»";
}
defaultFolder.onchange = () => {
  if (defaultFolder.checked) defaultChoice = previewRootId;
  else defaultChoice = null;
};
function previewFolders() {
  if (defaultChoice !== previewRootId) defaultChoice = null;
  renderDefaultFolder();
  const folders = state.destinations || [];
  folderSelect.replaceChildren(
    new Option("Загрузки Chrome / " + (state.settings.folder || "LitRes"), ""),
  );
  for (const folder of folders) {
    const same = folders.filter((f) => f.name === folder.name);
    const label =
      folder.name + (same.length > 1 ? " · " + (same.indexOf(folder) + 1) : "");
    const path = storedPath(folder);
    const option = new Option(
      label + (path ? " — " + path : ""),
      folder.rootId,
    );
    option.title = option.text;
    folderSelect.append(option);
  }
  if (previewRootId && !folders.some((f) => f.rootId === previewRootId))
    folderSelect.append(new Option("Папка недоступна", previewRootId));
  folderSelect.value = previewRootId;
  folderSelect.title = folderSelect.selectedOptions[0].text;
  folderSelect.disabled = newFolder.disabled = DEMO || previewChanging;
  permissionButton.disabled = previewChanging;
}
function setPreviewPermissionRequired(required) {
  permissionButton.hidden = !required;
  $("enqueue-btn").hidden = required;
  if (required) {
    previewPlans = [];
    $("enqueue-btn").disabled = true;
    $("preview-description").textContent =
      "Для постоянного доступа выберите «Разрешать при каждом посещении», если Chrome предложит.";
    return;
  }
  const current = state.destinations?.find((f) => f.rootId === previewRootId);
  const path = current && storedPath(current);
  $("preview-description").textContent = !previewRootId
    ? "Чтобы не подтверждать каждый файл в Chrome, выберите папку на компьютере."
    : path
      ? "Путь указан вручную · " + path
      : "Прямая запись без запроса для каждого файла.";
}
async function changePreviewFolder(action) {
  if (DEMO || previewSubmitting || previewChanging) return;
  const session = previewSession;
  previewChanging = true;
  defaultFolder.disabled = true;
  const error = $("preview-folder-error");
  error.hidden = true;
  const selectedId = folderSelect.value;
  folderSelect.disabled = newFolder.disabled = permissionButton.disabled = true;
  $("enqueue-btn").disabled = true;
  try {
    // Invoke the picker directly in the click handler to preserve user activation.
    if (action !== "select") {
      const handle =
        action === "pick"
          ? await chooseLibraryDirectory({ activate: false })
          : await getLibraryDirectoryById(selectedId, {
              requestPermission: true,
            });
      if (session !== previewSession || !$("preview-dialog").open) return;
      if (!handle)
        throw new Error("Папка недоступна. Выберите её на компьютере заново.");
      previewRootId = getLibraryRootId(handle);
      if (!state.destinations?.some((f) => f.rootId === previewRootId)) {
        state.destinations = [
          ...(state.destinations || []),
          { rootId: previewRootId, name: handle.name },
        ];
        renderDestination();
      }
    } else previewRootId = selectedId;
  } catch (e) {
    if (session !== previewSession || !$("preview-dialog").open) return;
    if (action === "grant") {
      error.textContent =
        "Нет доступа на запись. Повторите запрос или выберите папку на компьютере.";
      error.hidden = false;
    } else if (e.name !== "AbortError") {
      error.textContent = "Папка не изменена. " + e.message;
      error.hidden = false;
    }
    $("enqueue-btn").disabled =
      !previewPlans.length || !previewFiles.length || !authorized();
    return;
  } finally {
    if (session === previewSession) {
      previewChanging = false;
      previewFolders();
    }
  }
  $("preview-restore-archives").checked = false;
  applyPreviewMode();
  await updatePreview();
}
folderSelect.onchange = () => changePreviewFolder("select");
newFolder.onclick = () => changePreviewFolder("pick");
permissionButton.onclick = () => changePreviewFolder("grant");

async function openPreview(ids, overrides = null, scope = "selection") {
  previewSession++;
  defaultChoice = null;
  previewChanging = false;
  previewIds = [...new Set(ids.map(String))];
  if (!previewIds.length) return;
  previewBase = {};
  previewRefreshIds = new Set(
    ["library", "book-backup"].includes(scope) ? previewIds : [],
  );
  for (const key of ["saveMetadata", "saveCover"])
    if (overrides?.[key] !== undefined) previewBase[key] = overrides[key];
  previewCustom = customFormatSelection(
    overrides?.allFormats ? null : overrides,
  );
  previewMode = overrides?.allFormats
    ? "all"
    : overrides
      ? "custom"
      : "preferred";
  previewExtract = !!state.settings.extractArchives;
  $("preview-compare-zip").checked =
    state.settings.autoOptimize || state.settings.compareZip !== false;
  $("preview-restore-archives").checked = false;
  $("detail-dialog").close();
  const dialog = $("preview-dialog");
  $("preview-title").textContent =
    scope === "library"
      ? "Бэкап всей библиотеки"
      : scope === "book-backup"
        ? "Бэкап книги"
        : "Скачивание книг";
  previewRootId =
    state.destination?.type === "folder" ? state.destination.rootId : "";
  previewFolders();
  $("preview-folder-error").hidden = true;
  const singleBook =
    scope !== "library" && previewIds.length === 1
      ? state.books.find((b) => String(b.id) === previewIds[0])
      : null;
  const scopeIcon = icon(
    scope === "library"
      ? "library"
      : singleBook?.kind === "audio"
        ? "headphones"
        : "book",
  );
  const scopeLink = bookLink(singleBook, "preview-link");
  scopeLink?.append(scopeIcon);
  $("preview-scope").replaceChildren(
    scopeLink || scopeIcon,
    node(
      "span",
      "",
      scope === "library"
        ? `Вся библиотека: ${bookCount(previewIds.length)} из текущего каталога. Фильтры и выделение не влияют на бэкап.`
        : previewIds.length === 1
          ? singleBook?.title || "Одна книга"
          : `Выбрано: ${bookCount(previewIds.length)}.`,
    ),
  );
  if (previewBase.saveCover && previewBase.saveMetadata)
    $("preview-scope").append(
      node(
        "small",
        "",
        "Также сохраним доступную обложку и сведения о каждой книге. Уже сохранённые файлы пропустим.",
      ),
    );
  const opts = $("preview-format-options");
  opts.replaceChildren();
  for (const [value, label, help] of [
    ["preferred", "Из настроек", ""],
    [
      "custom",
      overrides && !overrides.allFormats
        ? "Выбрано в карточке"
        : "Выбрать форматы",
      "Один или несколько",
    ],
    ["best", "Моя библиотека", "Все тексты + лучшее аудио"],
    ["economy", "Экономный", "Одна версия аудио"],
    ["all", "Полный архив", "Все доступные форматы и качества"],
  ]) {
    const wrap = node("label", "preview-mode"),
      input = node("input"),
      text = node("span");
    input.type = "radio";
    input.name = "previewMode";
    input.value = value;
    input.checked = value === previewMode;
    text.append(node("strong", "", label), node("small", "", help));
    wrap.append(input, text);
    opts.append(wrap);
  }
  renderCustomFormats();
  const extractLabel = node("label", "preview-extract-option"),
    extractCheck = node("input");
  extractCheck.type = "checkbox";
  extractCheck.name = "previewExtractArchives";
  extractCheck.checked = previewExtract;
  extractLabel.append(
    extractCheck,
    document.createTextNode("Распаковать ZIP после загрузки, сохранив архив"),
  );
  opts.append(
    extractLabel,
    node(
      "span",
      "preview-extract-help",
      "Нужна подключённая локальная папка и открытая страница dowlit. Закрыли страницу — обработка продолжится при следующем открытии.",
    ),
  );
  applyPreviewMode();
  showModal(dialog);
  $("preview-body").scrollTop = 0;
  await updatePreview();
}
function appendPreviewFiles() {
  const batch = previewFiles.slice(previewRendered, previewRendered + 200);
  const books = new Map(state.books.map((book) => [String(book.id), book]));
  $("preview-files").append(
    ...batch.map((f) => {
      const book = books.get(String(f.bookId)) || {
        id: f.bookId,
        title: f.bookTitle,
      };
      const row = node("div", "preview-file"),
        i = bookLink(book, "preview-link") || node("span"),
        desc = node("div");
      i.append(
        icon(f.asset ? "info" : book.kind === "audio" ? "headphones" : "book"),
      );
      const label =
        (f.splitMp3 && "Отдельные MP3 из ZIP") ||
        formatLabels[f.format] ||
        { metadata: "Сведения о книге · JSON", cover: "Обложка" }[f.format] ||
        f.label ||
        f.format ||
        f.filename;
      desc.append(
        node("strong", "", `${f.bookTitle} · ${label}`),
        node(
          "code",
          "",
          f.splitMp3
            ? f.path.split("/").slice(0, -2).join("/") + "/MP3 · по главам"
            : f.path,
        ),
      );
      row.append(
        i,
        desc,
        node(
          "span",
          "",
          Number(f.size) > 0 ? formatBytes(f.size) : "Размер уточняется",
        ),
      );
      return row;
    }),
  );
  previewRendered += batch.length;
  $("preview-more").hidden = previewRendered >= previewFiles.length;
  $("preview-more").textContent =
    `Показать ещё ${Math.min(200, previewFiles.length - previewRendered)} · показано ${previewRendered} из ${previewFiles.length}`;
}
async function updatePreview() {
  const token = ++previewToken;
  setPreviewPermissionRequired(false);
  $("preview-folder-error").hidden = true;
  previewPlans = [];
  previewQueued = 0;
  previewSkipped = 0;
  $("preview-queue-feedback").hidden = true;
  $("enqueue-btn").disabled = true;
  $("enqueue-btn").lastChild.textContent = "Проверяем файлы…";
  $("preview-files").replaceChildren(
    loading("Проверяем доступные форматы и файлы…"),
  );
  $("preview-summary").replaceChildren();
  $("preview-unavailable").hidden = true;
  $("preview-more").hidden = true;
  $("preview-size-note").hidden = true;
  $("preview-audio-note").hidden = true;
  $("preview-zip-switch").hidden = true;
  $("preview-restore-switch").hidden = true;
  try {
    const ids = [...previewIds],
      refreshIds = previewRefreshIds,
      accountId = String(state.account?.id || "");
    if (previewRootId && !DEMO) {
      // Check silently. Only the explicit footer action may prompt in Chrome.
      const handle = await getLibraryDirectoryById(previewRootId);
      if (token !== previewToken || !$("preview-dialog").open) return;
      if (!handle)
        throw new Error("Папка отключена. Выберите её на компьютере заново.");
    }
    let planDestination = null;
    const overrides = {
      ...(previewOverrides || {}),
      extractArchives: previewExtract,
      compareZip: $("preview-compare-zip").checked,
      restoreArchives: $("preview-restore-archives").checked,
    };
    const plan = {
      files: [],
      totalBytes: 0,
      unknownSizeCount: 0,
      checkCount: 0,
      checkBytes: 0,
      candidates: 0,
      excludedArchives: 0,
      skipped: 0,
      unavailable: [],
    };
    const plans = [];
    for (let offset = 0; offset < ids.length; offset += 3) {
      if (token !== previewToken || !$("preview-dialog").open) return;
      const bookIds = ids.slice(offset, offset + 3);
      $("preview-files").replaceChildren(
        loading(
          `Проверяем книги: ${offset + 1}–${Math.min(offset + 3, ids.length)} из ${ids.length}…`,
        ),
      );
      const part = await api("previewDownload", {
        bookIds,
        destinationRootId: previewRootId,
        overrides,
        ...(bookIds.some((id) => refreshIds.has(id))
          ? { refreshFormats: true }
          : {}),
      });
      for (const id of bookIds) refreshIds.delete(id);
      if (token !== previewToken || !$("preview-dialog").open) return;
      if (!DEMO && !part.planId)
        throw new Error(
          "Не удалось сохранить план загрузки. Обновите расширение и проверьте файлы снова.",
        );
      if (
        !DEMO &&
        (String(part.accountId) !== accountId ||
          String(state.account?.id || "") !== accountId)
      )
        throw new Error(
          "Аккаунт изменился во время проверки. Проверьте файлы заново для текущей библиотеки.",
        );
      if (
        !DEMO &&
        (!part.destination ||
          (part.destination.rootId || "") !== previewRootId ||
          part.destination.type !== (previewRootId ? "folder" : "downloads"))
      )
        throw new Error(
          "Папка не совпадает с выбранной. Проверьте файлы заново.",
        );
      if (part.destination) {
        if (
          planDestination &&
          (planDestination.type !== part.destination.type ||
            planDestination.name !== part.destination.name ||
            planDestination.rootId !== part.destination.rootId)
        )
          throw new Error(
            "Папка сохранения изменилась во время проверки. Проверьте план заново.",
          );
        planDestination = part.destination;
      }
      if (part.planId) plans.push(part.planId);
      plan.files.push(...(part.files || []));
      plan.checkCount += part.checkCount || 0;
      plan.checkBytes += part.checkBytes || 0;
      plan.candidates += part.candidates || 0;
      plan.excludedArchives += part.excludedArchives || 0;
      plan.totalBytes += Number(part.totalBytes) || 0;
      plan.unknownSizeCount += Number(part.unknownSizeCount) || 0;
      plan.skipped += Number(part.skipped) || 0;
      plan.unavailable.push(...(part.unavailable || []));
    }
    previewPlans = plans;
    if (plan.excludedArchives) {
      $("preview-restore-label").textContent =
        `Снова скачать архивы MP3, исключённые при оптимизации (${plan.excludedArchives}). Отдельные дорожки уже в папке.`;
      $("preview-restore-switch").hidden = false;
    }
    const files = plan.files || [];
    const tracks = new Set(
      files.filter((f) => isMp3Track(f.format)).map((f) => f.bookId),
    );
    const overlap = new Set(
      files
        .filter((f) => f.format === "mp3-zip" && tracks.has(f.bookId))
        .map((f) => f.bookId),
    );
    if (overlap.size) {
      const note = $("preview-audio-note");
      note.textContent = `В плане есть и отдельные MP3, и архивы с MP3 от ЛитРес (${bookCount(overlap.size)}). Запись может занять место дважды. В режиме «Моя библиотека» сохраняем один комплект MP3.`;
      note.hidden = false;
    }
    if (!overlap.size && (plan.candidates || plan.checkCount)) {
      const note = $("preview-audio-note");
      const local = !!previewRootId;
      $("preview-zip-switch").hidden = !local || !plan.candidates;
      note.textContent = !local
        ? "Чтобы сравнить MP3 с ZIP и добавить теги, выберите локальную папку. Через загрузки Chrome сохранятся отдельные дорожки."
        : plan.checkCount
          ? "Сначала временно загрузим ZIP (" +
            bookCount(plan.checkCount) +
            (plan.checkBytes ? " · " + formatBytes(plan.checkBytes) : "") +
            "). Если битрейт выше и все части на месте, возьмём их из архива. Иначе скачаем отдельные MP3. Временный архив удалим."
          : "Сохраним отдельные дорожки без проверки ZIP.";
      note.hidden = false;
    }
    if (files.some((f) => f.splitMp3)) {
      const note = $("preview-audio-note");
      note.textContent =
        (note.hidden ? "" : note.textContent + " ") +
        "Если доступны только MP3 в ZIP, извлечём проверенные дорожки. При ошибке или наличии других файлов сохраним исходный архив.";
      note.hidden = false;
    }
    $("preview-summary").replaceChildren();
    for (const [value, label] of [
      [fileCount(files.length), "Будет скачано"],
      [
        `${plan.unknownSizeCount ? "от " : ""}${formatBytes(plan.totalBytes || 0)}`,
        plan.checkCount ? "Оценка без временного ZIP" : "Общий размер",
      ],
      [String(plan.skipped || 0), "Уже сохранено или в очереди"],
    ]) {
      const item = node("div");
      item.append(node("strong", "", value), node("small", "", label));
      $("preview-summary").append(item);
    }
    previewFiles = files;
    previewRendered = 0;
    $("preview-files").replaceChildren();
    appendPreviewFiles();
    if (plan.unknownSizeCount) {
      $("preview-size-note").textContent =
        `В общий размер не включены файлы с неизвестным объёмом (${plan.unknownSizeCount}).`;
      $("preview-size-note").hidden = false;
    }
    if (!files.length)
      $("preview-files").append(
        node("p", "loading-placeholder", "Новых файлов для скачивания нет."),
      );
    const unavailable = plan.unavailable || [];
    if (unavailable.length) {
      const notice = $("preview-unavailable");
      const books = new Map(state.books.map((b) => [String(b.id), b]));
      notice.textContent = `${bookCount(unavailable.length)} без доступных файлов. Они не попадут в очередь.\n`;
      for (const item of unavailable) {
        const book = books.get(String(item.id)) || item;
        const title = bookLink(book, "unavailable-book") || node("span");
        title.textContent = item.title || book.title || "Книга " + item.id;
        notice.append(
          "\n",
          title,
          " · " + (item.reason || "выбранный формат недоступен"),
        );
      }
      notice.hidden = false;
    }
    $("enqueue-btn").disabled =
      previewChanging || !files.length || !authorized();
    $("enqueue-btn").lastChild.textContent = DEMO
      ? "Демонстрация — загрузка отключена"
      : `Скачать ${fileCount(files.length)}`;
    if (DEMO) $("enqueue-btn").disabled = true;
    else if (!authorized())
      $("enqueue-btn").lastChild.textContent = "Сначала подтвердите вход";
  } catch (e) {
    if (token !== previewToken || !$("preview-dialog").open) return;
    $("enqueue-btn").lastChild.textContent = "Скачать";
    if (e.code === "FOLDER_PERMISSION") {
      setPreviewPermissionRequired(true);
      $("preview-files").replaceChildren(
        node(
          "p",
          "loading-placeholder",
          "После подтверждения доступа проверим, какие файлы уже сохранены.",
        ),
      );
      return;
    }
    $("preview-folder-error").textContent = e.message;
    $("preview-folder-error").hidden = false;
    $("preview-files").replaceChildren(
      node("p", "loading-placeholder", e.message),
    );
    $("preview-files").append(
      button(
        "Проверить файлы снова",
        "preview-retry",
        "refresh",
        "button button-small button-outline",
      ),
    );
  }
}
async function enqueue(target) {
  if (!authorized()) {
    promptReconnect();
    return;
  }
  if (previewChanging || previewSubmitting || !previewPlans.length || DEMO)
    return;
  let makeDefault = defaultFolder.checked && !defaultFolder.disabled;
  previewSubmitting = true;
  const controls = [
    ...$("preview-dialog").querySelectorAll("input,button,select"),
  ].map((element) => [element, element.disabled]);
  controls.forEach(([element]) => {
    element.disabled = true;
  });
  $("preview-queue-feedback").hidden = true;
  const total = previewPlans.length;
  let done = 0;
  try {
    while (previewPlans.length) {
      target.lastChild.textContent = `Добавляем в очередь: ${done + 1} из ${total}…`;
      const result = await api("enqueue", {
        planId: previewPlans[0],
        ...(makeDefault ? { makeDefault: true } : {}),
      });
      if (makeDefault) {
        makeDefault = false;
        initializedSettings = false;
        defaultChoice = null;
        if (result.defaultError) showError(new Error(result.defaultError));
      }
      previewPlans.shift();
      previewQueued += Number(result?.queued) || 0;
      previewSkipped += Number(result?.skipped) || 0;
      done++;
    }
    $("preview-dialog").close();
    selected.clear();
    await refresh(true);
    setRoute("downloads");
    toast(
      `Добавлено в очередь: ${fileCount(previewQueued)}${previewSkipped ? `. Пропущено: ${previewSkipped}` : ""}`,
    );
  } catch (error) {
    if (error.code === "FOLDER_PERMISSION") setPreviewPermissionRequired(true);
    const feedback = $("preview-queue-feedback");
    feedback.replaceChildren(
      node(
        "p",
        "",
        `${previewQueued ? `Уже добавлено в очередь: ${fileCount(previewQueued)}. ` : ""}${error.message} Остальные задачи не добавлены.`,
      ),
      button(
        "Проверить план заново",
        "preview-retry",
        "refresh",
        "button button-small button-outline",
      ),
    );
    feedback.hidden = false;
    feedback.scrollIntoView({ block: "nearest" });
    target.lastChild.textContent = "Повторить оставшиеся задачи";
  } finally {
    previewSubmitting = false;
    controls.forEach(([element, disabled]) => {
      element.disabled = disabled;
    });
    renderDefaultFolder();
    target.disabled = !previewPlans.length || !authorized();
  }
}
async function exportCatalog() {
  const catalog = await api("exportCatalog"),
    blob = new Blob([JSON.stringify(catalog, null, 2)], {
      type: "application/json",
    }),
    url = URL.createObjectURL(blob),
    a = node("a");
  a.href = url;
  a.download = `dowlit-catalog-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast("Экспорт каталога подготовлен");
}
async function importCatalog(file) {
  if (!file) return;
  if (file.size > 25 * 1024 * 1024)
    throw new Error("Файл каталога слишком большой. Допустимо до 25 МБ.");
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw new Error(
      "Не удалось прочитать JSON. Выберите файл экспорта dowlit.",
    );
  }
  if (data.schemaVersion !== 1)
    throw new Error(
      "Версия каталога не поддерживается. Нужен экспорт dowlit версии 1.",
    );
  confirmAction(
    "Импортировать каталог?",
    "Записи из файла будут добавлены в локальный каталог. Это не подтверждает наличие файлов на данном компьютере. Аккаунт и действующие загрузки не переключаются.",
    () =>
      withBusy(null, async () => {
        await api("importCatalog", { catalog: data });
        await refresh(true);
        toast("Каталог импортирован. Наличие файлов требует проверки.");
      }),
    "Импортировать",
  );
}
function promptReconnect() {
  document.querySelectorAll("dialog[open]").forEach((d) => d.close());
  const target = state.account ? $("auth-banner") : $("connection-view");
  target.scrollIntoView({ behavior: "smooth", block: "start" });
  (state.account ? $("reauth-btn") : $("welcome-connect")).focus();
}
async function connectAccount(target) {
  if (DEMO) {
    showError(new Error("Подключение недоступно в демонстрации."));
    return;
  }
  const inline = state.account
    ? $("auth-banner-feedback")
    : $("welcome-auth-message");
  inline.hidden = false;
  inline.classList.remove("auth-error");
  inline.textContent = "Проверяем вход в ЛитРес…";
  const buttons = [...document.querySelectorAll(".connect-button")];
  buttons.forEach((b) => (b.disabled = true));
  try {
    await api("connect");
    await refresh(true);
    inline.hidden = true;
    $("global-error").hidden = true;
    toast("Вход подтверждён. Обновляем вашу библиотеку.");
  } catch (e) {
    await refresh(true);
    const message =
      e.code === "AUTH"
        ? "Пока не удалось подтвердить вход. Откройте ЛитРес, войдите в аккаунт в этом браузере, затем вернитесь и повторите проверку."
        : e.message || "Не удалось проверить вход. Попробуйте ещё раз.";
    inline.hidden = false;
    inline.classList.add("auth-error");
    inline.textContent = message;
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}
const actionMap = {
  connect: connectAccount,
  "reconnect-prompt": promptReconnect,
  sync: async (t) =>
    withBusy(t, async () => {
      await api("syncLibrary");
      await refresh(true);
    }),
  enrich: async (t) =>
    withBusy(t, async () => {
      await api("enrichLibrary");
      await refresh(true);
      toast("Обновление сведений о форматах запущено");
    }),
  "toggle-filters": () => {
    const hidden = !$("filters-panel").hidden;
    $("filters-panel").hidden = hidden;
    $("filters-toggle").setAttribute("aria-expanded", String(!hidden));
  },
  "clear-filters": clearFilters,
  "clear-selection": () => {
    selected.clear();
    catalogSignature = "";
    renderCatalog();
    updateSelection();
  },
  "preview-selection": () => openPreview([...selected]),
  "choose-destination": async () => {
    if (DEMO || destinationChanging) return;
    destinationChanging = true;
    try {
      // The picker must run directly within the user's click, before any RPC.
      const choice = chooseLibraryDirectory();
      renderDestination();
      const handle = await choice;
      if (!handle) return;
      await api("updateSettings", { settings: { destination: "folder" } });
      initializedSettings = false;
      await refresh(true);
      toast(`Новые книги будут сохраняться в «${handle.name}»`);
    } catch (error) {
      if (error.name !== "AbortError") throw error;
    } finally {
      destinationChanging = false;
      renderDestination();
    }
  },
  "select-destination": async (target) => {
    if (DEMO || destinationChanging) return;
    destinationChanging = true;
    try {
      const rootId = target.dataset.destinationId;
      if (rootId) {
        const choice = selectLibraryDirectory(rootId, {
          requestPermission: true,
        });
        renderDestination();
        const handle = await choice;
        if (!handle)
          throw new Error(
            "Разрешите доступ к этой папке, чтобы сохранять в неё книги.",
          );
      } else renderDestination();
      await api("updateSettings", {
        settings: { destination: rootId ? "folder" : "downloads" },
      });
      initializedSettings = false;
      await refresh(true);
      toast(`Для новых загрузок: ${destinationName()}`);
    } finally {
      destinationChanging = false;
      renderDestination();
    }
  },
  "preview-library": () =>
    openPreview(
      state.books.map((b) => String(b.id)),
      { allFormats: true, saveMetadata: true, saveCover: true },
      "library",
    ),
  "detail-backup": () =>
    openPreview(
      [currentDetail],
      { allFormats: true, saveMetadata: true, saveCover: true },
      "book-backup",
    ),
  "preview-more": appendPreviewFiles,
  "preview-retry": updatePreview,
  "detail-preview": () => {
    const textFormats = [
      ...$("detail-content").querySelectorAll("[name=detailText]:checked"),
    ].map((n) => n.value);
    const audioFormats = [
      ...$("detail-content").querySelectorAll("[name=detailAudio]:checked"),
    ].map((n) => n.value);
    if (!textFormats.length && !audioFormats.length) return;
    // Preserve quality selection when the user accepted the automatic choice.
    // A single M4A/M4B checkbox can represent multiple bitrates.
    const audioOptions = [
      ...$("detail-content").querySelectorAll("[name=detailAudio]"),
    ];
    if (
      downloadSettings(state.settings).audioFormat === "best" &&
      audioFormats.length &&
      audioOptions.every((option) => option.checked === option.defaultChecked)
    )
      return openPreview(
        [currentDetail],
        { textFormats, audioFormats: ["best"] },
        "book",
      );
    return openPreview([currentDetail], { textFormats, audioFormats }, "book");
  },
  enqueue,
  "mark-seen": async (t) =>
    withBusy(t, async () => {
      const ids = (
        selected.size
          ? state.books.filter((b) => selected.has(String(b.id)))
          : visibleBooks
      )
        .filter((b) => b.isNew)
        .map((b) => String(b.id));
      if (!ids.length) return;
      await api("markSeen", { bookIds: ids });
      await refresh(true);
    }),
  "open-downloads": () => api("openDownloads"),
  "check-files": async (t) =>
    withBusy(t, async () => {
      await api("checkFiles");
      await refresh(true);
      toast("Проверка наличия файлов запущена");
    }),
  export: async (t) => withBusy(t, exportCatalog),
  import: () => {
    if (DEMO) {
      showError(new Error("Импорт недоступен в демонстрации."));
      return;
    }
    $("import-file").click();
  },
  disconnect: () =>
    confirmAction(
      "Отключить библиотеку?",
      "Новые задания будут приостановлены. Локальная история останется в этом браузере. Вход на сайте ЛитРес сохранится.",
      () =>
        withBusy(null, async () => {
          await api("disconnect");
          selected.clear();
          await refresh(true);
          setRoute("library");
        }),
      "Отключить",
    ),
  "dismiss-error": () => {
    $("global-error").hidden = true;
  },
  "cancel-all": () =>
    confirmAction(
      "Отменить все загрузки?",
      "Будут отменены все незавершённые загрузки, включая задания на паузе и других страницах. Сохранённые файлы останутся на компьютере.",
      () =>
        withBusy(null, async () => {
          await api("cancelAll");
          await refresh(true);
        }),
      "Отменить загрузки",
    ),
};
for (const [action, rpc] of Object.entries({
  "pause-job": "pauseJob",
  "resume-job": "resumeJob",
  "cancel-job": "cancelJob",
  "retry-job": "retryJob",
  "show-file": "showFile",
  "retry-processing": "retryProcessing",
  "pause-all": "pauseAll",
  "resume-all": "resumeAll",
  "retry-failed": "retryFailed",
}))
  actionMap[action] = async (t) =>
    withBusy(t, async () => {
      if (rpc === "retryFailed" || rpc === "retryJob")
        await checkRetryFolders(t.dataset.jobId ? [t.dataset.jobId] : null);
      await api(
        rpc,
        t.dataset.jobId
          ? {
              ...(rpc === "showFile"
                ? { jobId: t.dataset.jobId }
                : { id: t.dataset.jobId }),
            }
          : {},
      );
      await refresh(true);
    });
document.addEventListener("click", async (event) => {
  const target = event.target.closest("button,a");
  if (!target) return;
  try {
    if (target.dataset.close) {
      $(target.dataset.close).close();
      if (target.dataset.close === "preview-dialog") previewToken++;
      return;
    }
    if (target.dataset.route) {
      setRoute(target.dataset.route);
      return;
    }
    if (target.dataset.kind) {
      filters.kind = target.dataset.kind;
      catalogSignature = "";
      renderCatalog();
      updateSelection();
      return;
    }
    if (target.dataset.view) {
      view = target.dataset.view;
      saveUi();
      catalogSignature = "";
      renderCatalog();
      return;
    }
    if (target.dataset.jobFilter) {
      jobFilter = target.dataset.jobFilter;
      jobPage = 0;
      renderJobs();
      return;
    }
    if (target.dataset.detailId) {
      await openDetail(target.dataset.detailId);
      return;
    }
    if (target.dataset.previewId) {
      await openPreview([target.dataset.previewId], null, "book");
      return;
    }
    if (target.dataset.favoriteId) {
      await withBusy(target, async () => {
        const favoriteId = target.dataset.favoriteId;
        await api("toggleFavorite", { bookId: favoriteId });
        await refresh(true);
        document
          .querySelector(`[data-favorite-id="${CSS.escape(favoriteId)}"]`)
          ?.focus();
      });
      return;
    }
    if (target.dataset.action && actionMap[target.dataset.action])
      await actionMap[target.dataset.action](target);
  } catch (e) {
    showError(e);
  }
});
document.addEventListener("change", (event) => {
  const target = event.target;
  if (target.dataset.selectId) {
    target.checked
      ? selected.add(target.dataset.selectId)
      : selected.delete(target.dataset.selectId);
    updateSelection();
    return;
  }
  if (["previewCompareZip", "previewRestoreArchives"].includes(target.name))
    updatePreview();
  if (target.name === "previewExtractArchives") {
    previewExtract = target.checked;
    updatePreview();
  }
  if (target.name === "previewMode") {
    $("preview-restore-archives").checked = false;
    previewMode = target.value;
    applyPreviewMode();
    updatePreview();
  }
  if (["previewAudioFormats", "previewTextFormats"].includes(target.name)) {
    $("preview-restore-archives").checked = false;
    if (target.name === "previewAudioFormats" && target.checked) {
      for (const option of $("preview-custom-formats").querySelectorAll(
        "[name=previewAudioFormats]",
      ))
        if (
          option !== target &&
          (target.value === "best" || option.value === "best")
        )
          option.checked = false;
    }
    previewCustom = {
      audioFormats: [
        ...$("preview-custom-formats").querySelectorAll(
          "[name=previewAudioFormats]:checked",
        ),
      ].map((n) => n.value),
      textFormats: [
        ...$("preview-custom-formats").querySelectorAll(
          "[name=previewTextFormats]:checked",
        ),
      ].map((n) => n.value),
    };
    applyPreviewMode();
    updatePreview();
  }
  if (["detailAudio", "detailText"].includes(target.name)) {
    const save = $("detail-content").querySelector(
      "[data-action=detail-preview]",
    );
    if (save)
      save.disabled = !$("detail-content").querySelector(
        ".format-option input:checked",
      );
    $("detail-content")
      .querySelectorAll(".format-option")
      .forEach((n) =>
        n.classList.toggle("selected", !!n.querySelector("input:checked")),
      );
  }
});
$("select-all").addEventListener("change", (event) => {
  for (const b of visibleBooks)
    event.target.checked && !b.downloadRestricted
      ? selected.add(String(b.id))
      : selected.delete(String(b.id));
  catalogSignature = "";
  renderCatalog();
  updateSelection();
});
$("search").addEventListener("input", (event) => {
  filters.search = event.target.value;
  catalogSignature = "";
  renderCatalog();
  updateSelection();
});
$("sort").addEventListener("change", (event) => {
  filters.sort = event.target.value;
  saveUi();
  catalogSignature = "";
  renderCatalog();
});
for (const [id, key] of [
  ["filter-author", "author"],
  ["filter-narrator", "narrator"],
  ["filter-series", "series"],
  ["filter-genre", "genre"],
  ["filter-format", "format"],
  ["filter-rating", "minRating"],
  ["filter-year", "year"],
  ["filter-status", "status"],
])
  $(id).addEventListener("change", (event) => {
    filters[key] = event.target.value;
    catalogSignature = "";
    renderCatalog();
    updateSelection();
  });
$("filter-duration").addEventListener("change", (event) => {
  const [min, max] = (event.target.value || "").split(":");
  filters.minDuration = min ? Number(min) : undefined;
  filters.maxDuration = max && Number(max) > 0 ? Number(max) : undefined;
  catalogSignature = "";
  renderCatalog();
  updateSelection();
});
if (DEMO) $("hall-settings").hidden = true;
else {
  $("hall-fields").innerHTML = rendererField();
  watchRenderer();
}
$("settings-form").addEventListener("submit", saveSettings);
$("settings-form").addEventListener("input", (event) => {
  if (
    [
      "folder",
      "layout",
      "destination",
      "mp3Preset",
      "mp3Template",
      "allTexts",
      "autoOptimize",
    ].includes(event.target.name)
  )
    updateFolderExample();
  $("settings-save-status").textContent = "";
});
$("import-file").addEventListener("change", (event) => {
  withBusy(null, () => importCatalog(event.target.files[0]));
  event.target.value = "";
});
document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (!["library", "new", "favorites"].includes(route)) setRoute("library");
    $("search").focus();
  }
});
window.addEventListener("hashchange", () => {
  const next = location.hash.slice(1);
  if (next !== route) setRoute(next);
});
for (const dialog of document.querySelectorAll("dialog"))
  dialog.addEventListener("click", (event) => {
    if (
      event.target !== dialog ||
      (dialog.id === "preview-dialog" && previewSubmitting)
    )
      return;
    const r = dialog.getBoundingClientRect();
    if (
      event.clientX < r.left ||
      event.clientX > r.right ||
      event.clientY < r.top ||
      event.clientY > r.bottom
    )
      dialog.close();
  });
$("preview-dialog").addEventListener("cancel", (event) => {
  if (previewSubmitting) event.preventDefault();
});
$("preview-dialog").addEventListener("close", () => {
  previewToken++;
});
async function init() {
  hydrateIcons();
  if (DEMO) {
    demoModule = await import("./demo.js");
    state = demoModule.createDemoState();
    $("demo-banner").hidden = false;
    document.body.classList.add("demo-mode");
  }
  setRoute(location.hash.slice(1) || "library");
  await refresh(true);
  if (!DEMO) {
    window.addEventListener("dowlit-restored", () => {
      try {
        const saved = JSON.parse(localStorage.getItem("dowlit-ui") || "{}");
        view = saved.view === "list" ? "list" : "grid";
        if (saved.sort) filters.sort = saved.sort;
      } catch {}
      initializedSettings = false;
      refresh(true);
    });
    if (window === parent || !parent.dowlitShell) startLocalProcessing();
    setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, 2000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") refresh();
    });
    globalThis.chrome?.runtime?.onMessage?.addListener((message) => {
      if (message?.event === "stateChanged") refresh();
    });
  }
}
init().catch(showError);

watchProfiles();
