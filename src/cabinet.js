import { watchProfiles, profileStatus } from "./portable-client.js";
import { catalogOptions } from "./audio-catalog.js";
import { watchFolder } from "./folder-watch.js";
import { captureDrop, openImport } from "./cabinet-import.js";
import { issuesFor } from "./book-info.js";
import { editInfo } from "./cabinet-info.js";
import { db } from "./db.js";
import {
  getLibraryDirectoryById,
  resolveFile,
  getLibraryRootId,
  listLibraryDirectories,
  chooseLibraryDirectory,
  selectLibraryDirectory,
} from "./local-files.js";
import { storedPath } from "./folder-address.js";
import { loadCabinet, coverFor } from "./cabinet-catalog.js";
import { groupShelfBooks, shelfFormat } from "./shelf-books.js";
import { copyBook } from "./cabinet-copy.js";
import { icon } from "./cabinet-icons.js";
import { coverArt, deckArt } from "./cabinet-art.js";
import { clock as fmt } from "./player-state.js";
import {
  artIndex,
  matchingBooks,
  shelvesFor,
  narratorCredit,
} from "./cabinet-shelves.js";
import { formatBytes } from "./core.js";
import { startLocalProcessing } from "./postprocess.js";
import { rendererField, watchRenderer } from "./hall/render-settings.js";

watchRenderer();
const $ = (s) => document.querySelector(s),
  $$ = (s) => [...document.querySelectorAll(s)];
const room = $(".dl-room"),
  dialog = $("dialog"),
  content = $(".content"),
  playerFrame = $("#player");
const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
const button = (action, glyph, title, cls = "", html = "") =>
  '<button type="button" data-do="' +
  esc(action) +
  '" class="' +
  cls +
  '" title="' +
  esc(title) +
  '" aria-label="' +
  esc(title) +
  '">' +
  icon(glyph) +
  html +
  "</button>";
const labeled = (action, glyph, title, cls = "alt") =>
  button(action, glyph, title, cls, esc(title));
const labels = [
  "#cc6e34",
  "#cf573a",
  "#dfa653",
  "#c46636",
  "#c79443",
  "#48a391",
  "#de5735",
  "#f1bf6f",
  "#e3b56c",
  "#c45634",
  "#a93e31",
  "#d7a86a",
];
const cloth = [
  "#8c3522",
  "#344e45",
  "#b27633",
  "#22535b",
  "#9e4e32",
  "#6a2925",
  "#cec0a0",
  "#354150",
  "#705036",
  "#335243",
  "#cf9e63",
  "#713833",
];
const modes = { study: "Кабинет", pair: "Два шкафа", music: "Фонотека" };
const viewKey = "dowlit-library-view";
const preferredView = () =>
  localStorage.getItem(viewKey) === "cabinet" ? "cabinet" : "hall";
const isShelf = () => section === "cabinet" || section === "hall";
const hallFrame = $("#hall");
let homeView = preferredView(),
  starting = true,
  hallSnapshot,
  hallRevision = 0,
  hallStamp = "",
  mountedStamp = "";
let layout = Object.hasOwn(modes, localStorage.getItem("cabinet-view"))
    ? localStorage.getItem("cabinet-view")
    : "study",
  zoom = "",
  section = homeView;
let roots = [],
  rootId = "",
  mainRoot = "",
  books = [],
  inventory = [],
  missing = [],
  importing = false,
  scanToken,
  copyToken,
  status = "Открываем библиотеку…",
  access = false,
  dirty = false,
  scannedAt = 0;
let selected = null,
  fileIndex = 0,
  activeDialog = "",
  noticeTimer,
  readyPlayer,
  engine,
  sound = {},
  lastArt = "",
  filterKind = "",
  readerKey = "";
const stacks = {},
  shelfOffsets = new Map();
const summary = (b) =>
  [
    b.author,
    narratorCredit(b.narrator),
    b.version,
    b.lastPlayed
      ? (b.approximate ? "≈ " : "") + Math.round(b.progress * 100) + "%"
      : "",
  ]
    .filter(Boolean)
    .join(" · ");
const keyOf = (b) => JSON.stringify([b.rootId, b.id]);
const coverNumber = (b) => artIndex(b.title + b.author);
const calls = async (action, data = {}) => {
  const r = await chrome.runtime.sendMessage({ action, ...data });
  if (!r?.ok)
    throw Object.assign(Error(r?.error || "Сервис расширения недоступен."), {
      code: r?.code,
    });
  return r.data;
};
function notice(message) {
  const n = $(".roomNote");
  clearTimeout(noticeTimer);
  n.hidden = false;
  n.textContent = message;
  noticeTimer = setTimeout(() => (n.hidden = true), 4700);
}
function failure(error) {
  if (error?.name === "AbortError") return;
  if (error?.code === "PLAYER_BUSY") engine?.focusOwner();
  if (section === "player" && error?.message && error.message === sound.error)
    return;
  const message = error?.message || String(error);
  if (!dialog.open) {
    notice(message);
    return;
  }
  let row = content.querySelector(".panel-error");
  if (!row) {
    row = document.createElement("p");
    row.className = "panel-error";
    row.role = "alert";
    content.prepend(row);
  }
  row.textContent = message;
  content.scrollTop = 0;
}
let previousSearch = null,
  searchLimit = 60;
function discardArt(container) {
  for (const el of container.querySelectorAll("[data-cover]"))
    artObserver.unobserve(el);
}
let cleanupPanel;
function clearPanel() {
  cleanupPanel?.();
  cleanupPanel = null;
}
function panel(id, title, markup) {
  discardArt(content);
  clearPanel();
  dialog.dataset.panel = id;
  $(".return-results").hidden = !(id === "details" && previousSearch);
  activeDialog = id;
  $(".shead h2").textContent = title;
  content.innerHTML = markup;
  content.scrollTop = 0;
  if (!dialog.open) dialog.showModal();
  if (id !== "find") $("#panel-title").focus({ preventScroll: true });
  bindArt(content);
}
function close() {
  if (copyToken) {
    copyToken.abort();
    return;
  }
  discardArt(content);
  clearPanel();
  dialog.close();
  previousSearch = null;
  activeDialog = "";
  content.replaceChildren();
  if (dirty) tryRefresh();
  watcher.wake();
}
dialog.addEventListener("cancel", (e) => {
  e.preventDefault();
  if (activeDialog === "edit-info") run("card");
  else if (activeDialog === "details" && previousSearch) search(previousSearch);
  else close();
});
dialog.addEventListener("click", (e) => {
  if (e.target === dialog) {
    const r = dialog.getBoundingClientRect();
    if (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    )
      close();
  }
});
for (const i of $$("[data-glyph]")) i.outerHTML = icon(i.dataset.glyph);

// Art is read only for visible books. Keep a bounded blob cache and discard stale requests.
let artEpoch = 0,
  artworkBusy = 0;
const artCache = new Map(),
  artQueue = [],
  artByNode = new WeakMap();
function clearArt() {
  artEpoch++;
  artQueue.length = 0;
  artObserver.disconnect();
  for (const url of artCache.values()) if (url) URL.revokeObjectURL(url);
  artCache.clear();
  lastArt = "";
}
function drawCover(node, b) {
  node.innerHTML = coverArt(
    coverNumber(b),
    b.title.length > 34 ? b.title.slice(0, 32) + "…" : b.title,
    b.author.slice(0, 38),
    node.classList.contains("square"),
  );
}
function drawImage(node, url) {
  if (!url || !node.isConnected) return;
  const img = new Image();
  img.alt = "";
  img.decoding = "async";
  img.onload = () => {
    if (node.isConnected) node.replaceChildren(img);
  };
  img.src = url;
}
async function artWork() {
  if (artworkBusy >= 3) return;
  while (artQueue.length) {
    const { node, b, epoch } = artQueue.shift();
    if (!node.isConnected || epoch !== artEpoch) continue;
    const id = keyOf(b);
    if (artCache.has(id)) {
      drawImage(node, artCache.get(id));
      continue;
    }
    artworkBusy++;
    try {
      const blob = await coverFor(b);
      if (epoch !== artEpoch) continue;
      if (!artCache.has(id)) {
        if (artCache.size >= 64) {
          const key = artCache.keys().next().value;
          const url = artCache.get(key);
          if (url) URL.revokeObjectURL(url);
          artCache.delete(key);
        }
        artCache.set(id, blob ? URL.createObjectURL(blob) : null);
      }
      drawImage(node, artCache.get(id));
    } catch {
      /* Fallback typography is always available offline. */
    } finally {
      artworkBusy--;
    }
  }
}
const artObserver = new IntersectionObserver(
  (entries) => {
    for (const { target: node, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      artObserver.unobserve(node);
      const b = artByNode.get(node);
      if (!b || !node.isConnected) continue;
      drawCover(node, b);
      artQueue.push({ node, b, epoch: artEpoch });
      void artWork();
    }
  },
  { rootMargin: "120px" },
);
function bindArt(container) {
  for (const n of container.querySelectorAll("[data-cover]")) {
    const b =
      n.dataset.cover === "now" ? featured() : books[Number(n.dataset.cover)];
    if (!b) continue;
    artByNode.set(n, b);
    artObserver.observe(n);
  }
}
function jacket(b, square = false, index = b.index) {
  return (
    '<span aria-hidden="true" data-cover="' +
    index +
    '" class="jacket ' +
    (square ? "square" : "") +
    '"></span>'
  );
}
function record(b, index) {
  return '<i class="disc"></i>' + jacket(b, true, index);
}
function spine(b, i) {
  const col = (i * 5 + 2) % 12,
    h = 79 + ((i * 15 + 6) % 21),
    w = 12 + ((i * 7) % 9);
  const title = b.title.length > 22 ? b.title.slice(0, 20) + "…" : b.title;
  const style =
    "--cloth:" +
    cloth[col] +
    ";--foil:" +
    ([6, 10].includes(col) ? "#372410" : "#ffdf9d") +
    ";--h:" +
    h +
    "%;--w:" +
    w +
    "cqh;--font:" +
    Math.min(w * 0.54, 8.3, (h * 0.69) / (title.length * 0.55)) +
    "cqh";
  return button(
    "item:" + b.index,
    "",
    b.title + " · " + summary(b),
    "spine",
    "<span>" + esc(title) + "</span><i>✦</i>",
  ).replace('class="spine"', 'class="spine" style="' + style + '"');
}
function initCase(kind, title) {
  const box = $("[data-kind=" + kind + "]");
  box.innerHTML =
    button(
      "zoom:" + kind,
      "",
      "Приблизить шкаф · " + title,
      "crest",
      "<b></b>" + title + "<b></b>" + icon("Expand"),
    ) +
    '<div class="stack" aria-label="' +
    title +
    '"></div><div class="shelf-nav">' +
    button("up:" + kind, "ChevronUp", "На полку выше") +
    button("down:" + kind, "ChevronDown", "На полку ниже") +
    "</div>";
  stacks[kind] = box.querySelector(".stack");
}
initCase("text", "Книги");
initCase("audio", "Аудиокниги");
const walls =
  '<i class="wall"></i><i class="wall left"></i><i class="wall right"></i><i class="wall floor"></i><i class="light"></i>';
function emptyArt(audio) {
  const action = access ? "grant" : !roots.length ? "pick" : "import";
  const explanation = access
    ? "Разрешить доступ"
    : !roots.length
      ? "Выбрать папку"
      : "Добавить книги";
  return (
    '<div class="bare">' +
    icon(audio ? "Headphones" : "BookOpen") +
    "<h3>" +
    esc(status || (audio ? "Пока нет аудиокниг" : "Пока нет книг")) +
    "</h3>" +
    (scanToken
      ? ""
      : audio
        ? labeled("library", "CloudDownload", "Открыть ЛитРес")
        : labeled(action, "FolderOpen", explanation)) +
    "</div>"
  );
}
function fillCase(kind) {
  const stack = stacks[kind],
    box = stack.parentNode,
    w = stack.clientWidth,
    h = stack.clientHeight;
  if (!w || !h) return;
  const audio = kind === "audio",
    detailed = !!zoom;
  const all = books.filter((b) => b.kind === kind);
  const rows = detailed
    ? 2
    : h < 445
      ? 2
      : Math.min(4, Math.max(2, Math.round(h / Math.min(w * 0.59, 300))));
  const height = h / rows,
    artH = Math.max(40, height * 0.885 - Math.min(34, Math.max(23, h * 0.038))),
    ratio = (0.92 * w) / artH;
  const pages = shelvesFor(all, { audio, detailed, ratio, rows });
  const place = JSON.stringify([rootId, layout, zoom, kind]);
  stack.style.setProperty("--rows", rows);
  const crest = box.querySelector(".crest");
  const noun = audio ? "Аудиокниги" : "Книги";
  crest.title =
    (detailed ? "Вернуться к обзору" : "Приблизить шкаф") +
    " · " +
    noun +
    " · " +
    all.length;
  crest.setAttribute("aria-label", crest.title);
  crest.setAttribute("aria-expanded", String(detailed));
  box.querySelector(".shelf-nav").hidden = pages.length <= rows;
  discardArt(stack);
  const focused = stack.contains(document.activeElement)
    ? document.activeElement.dataset.do
    : null;
  const dom = [];
  for (let j = 0; j < Math.max(rows, pages.length); j++) {
    const page = pages[j];
    let line = "",
      name = "";
    if (page) {
      const { items, spines } = page;
      name = page.label;
      if (audio) {
        const wide = detailed || layout !== "study";
        const each = Math.min(
          99,
          (ratio * 100) / (items.length * (wide ? 1.24 : 1.34)),
        );
        line = items
          .map((b) =>
            button(
              "item:" + b.index,
              "",
              b.title + " · " + summary(b),
              "case",
              record(b, b.index),
            ).replace(
              'class="case"',
              'class="case" style="--label:' +
                labels[coverNumber(b)] +
                ";height:" +
                each +
                'cqh"',
            ),
          )
          .join("");
      } else {
        const covers = items
          .slice(0, items.length - spines)
          .map((b) =>
            button(
              "item:" + b.index,
              "",
              b.title + " · " + summary(b),
              "volume",
              jacket(b),
            ),
          )
          .join("");
        const backs = spines
          ? items.slice(-spines).map((b, k) => spine(b, k + j * 4 + 2))
          : [];
        const split = [0, Math.ceil(spines / 2), spines][j % 3];
        line =
          backs.slice(0, split).join("") + covers + backs.slice(split).join("");
      }
    }
    const shelf = page
      ? button(
          "shelf:" + kind + ":" + j,
          "",
          "Содержимое полки · " + name,
          "plank",
          "<span>" + esc(name) + (j ? " · " + (j + 1) : "") + "</span>",
        )
      : '<div class="plank"></div>';
    const inside = line
      ? '<div class="display">' + line + "</div>"
      : !pages.length && j === Math.floor((rows - 1) / 2)
        ? emptyArt(audio)
        : "";
    dom.push('<div class="tier">' + walls + inside + shelf + "</div>");
  }
  stack.innerHTML = dom.join("");
  if (focused)
    stack
      .querySelector('[data-do="' + CSS.escape(focused) + '"]')
      ?.focus({ preventScroll: true });
  stack.scrollTop = (shelfOffsets.get(place) || 0) * height;
  let frame;
  function shifted() {
    const top = stack.scrollTop;
    shelfOffsets.set(place, Math.round(top / height));
    for (
      let j = Math.max(0, Math.floor(top / height) - 1);
      j < Math.min(stack.children.length, Math.ceil((top + h) / height) + 1);
      j++
    ) {
      const f = (top + h / 2 - (j + 0.5) * height) / h;
      stack.children[j].style.setProperty(
        "--vp",
        Math.round(
          Math.min(1, Math.max(-1, f * 2)) * Math.min(13, height * 0.06),
        ) + "px",
      );
    }
    box.querySelector("[data-do^=up]").disabled = top < 2;
    box.querySelector("[data-do^=down]").disabled =
      top + h >= stack.scrollHeight - 2;
  }
  stack.onscroll = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(shifted);
  };
  shifted();
  bindArt(stack);
}
function folderName(folder) {
  const same = roots.filter((entry) => entry.name === folder.name);
  return same.length > 1
    ? folder.name + " · " + (same.indexOf(folder) + 1)
    : folder.name;
}
function hallMessage(title, actions = "") {
  hallFrame.hidden = true;
  const msg = $("#hall-message");
  msg.innerHTML =
    "<h2>" +
    esc(title) +
    "</h2>" +
    (actions ? '<div class="actionRow">' + actions + "</div>" : "");
  msg.hidden = section !== "hall";
}
function resetHall() {
  hallFrame.contentWindow.dowlitHall?.pause();
  hallFrame.removeAttribute("src");
  hallSnapshot = null;
  hallStamp = mountedStamp = "";
}
function renderHall() {
  const msg = $("#hall-message");
  if (scanToken || starting) {
    if (!mountedStamp) hallMessage(status || "Открываем библиотеку…");
    return;
  }
  if (rootId && !books.length) {
    if (mountedStamp) resetHall();
    const action = access
      ? labeled("grant", "FolderOpen", "Разрешить доступ", "mainact")
      : status
        ? labeled("refresh", "RefreshCw", "Попробовать снова", "mainact")
        : labeled("import", "Plus", "Добавить книги", "mainact") +
          labeled("library", "CloudDownload", "Открыть ЛитРес");
    hallMessage(
      status || "В этой папке пока нет книг",
      action + labeled("roots", "Folder", "Сменить папку"),
    );
    return;
  }
  const stamp = rootId ? hallStamp : "demo";
  if (stamp !== mountedStamp) {
    hallFrame.contentWindow.dowlitHall?.pause();
    mountedStamp = stamp;
    msg.hidden = true;
    hallFrame.src =
      "hall/index.html?embedded=" + ++hallRevision + (rootId ? "#cabinet" : "");
  }
  hallFrame.hidden = !msg.hidden;
}
function hallBook(id) {
  const [folder, key] = JSON.parse(id);
  if (!rootId || folder !== rootId || !key) return;
  return books.find((b) =>
    b.editions.some((e) => e.id === key || e.localIds.includes(key)),
  );
}
function render() {
  room.dataset.layout = zoom ? "zoom" : layout;
  room.dataset.view = zoom;
  $(".back").hidden = !zoom || section !== "cabinet";
  const folder = roots.find((r) => r.rootId === rootId);
  $(".folder span").textContent = folder ? folderName(folder) : "Папки";
  $(".folder").title = folder
    ? "На полках · " + (storedPath(folder) || folderName(folder))
    : "Папки на компьютере";
  $(".tools [data-do=refresh]").disabled = !!scanToken;
  $(".tools [data-do=import]").disabled = !!scanToken || importing;
  if (section === "hall") renderHall();
  if (section === "cabinet") {
    fillCase("text");
    fillCase("audio");
  }
  paintPlayer();
}
function switchLayout(mode, which = "") {
  const chosen = which || zoom,
    node = chosen ? stacks[chosen].parentNode : null;
  const from = node?.getBoundingClientRect();
  layout = mode;
  localStorage.setItem("cabinet-view", mode);
  window.dispatchEvent(new Event("dowlit-ui-change"));
  zoom = which;
  render();
  if (
    node &&
    from.width &&
    !matchMedia("(prefers-reduced-motion:reduce)").matches
  ) {
    const to = node.getBoundingClientRect();
    if (to.width && to.width !== from.width)
      node.animate(
        [
          {
            clipPath:
              "inset(0 " +
              (100 - Math.min(100, (from.width / to.width) * 100)) +
              "% 0 0)",
            transform: "translateX(" + (from.x - to.x) + "px)",
          },
          { clipPath: "inset(0)", transform: "translateX(0)" },
        ],
        { duration: 320, easing: "ease-out" },
      );
  }
}

// Keep the original player alive while switching between stacks, cloud and reader.
function featured() {
  if (sound.id) {
    const match = books.find(
      (b) =>
        b.kind === "audio" &&
        b.editions.some((e) => e.id === sound.id) &&
        b.rootId === sound.rootId,
    );
    if (match) return currentEdition(match);
    if (sound.playing || sound.rootId === rootId)
      return {
        title: sound.title,
        author: sound.author,
        id: sound.id,
        kind: "audio",
        rootId: sound.rootId,
        files: [],
        paths: [],
        external: true,
      };
  }
  return books.find((b) => b.kind === "audio" && b.lastPlayed);
}
function currentEdition(b) {
  if (
    !b ||
    b.kind !== "audio" ||
    sound.rootId !== b.rootId ||
    !sound.loaded ||
    b.id === sound.id
  )
    return b;
  const current = b.editions?.find((e) => e.id === sound.id);
  return current ? { ...b, ...current, index: b.index } : b;
}
function selectedAudio(b) {
  return (
    b?.kind === "audio" &&
    sound.loaded &&
    b.rootId === sound.rootId &&
    sound.id === b.id
  );
}
function paintPlayer() {
  const b = featured(),
    available = !b && !access && books.some((item) => item.kind === "audio"),
    loaded = selectedAudio(b),
    playing = loaded && sound.playing;
  const displayKey = JSON.stringify([
    available,
    b && keyOf(b),
    b?.title,
    b?.external,
    layout,
    zoom,
    !!roots.length,
    access,
    sound.back,
    sound.forward,
  ]);
  if (displayKey !== lastArt) {
    lastArt = displayKey;
    discardArt($(".art"));
    discardArt($(".mini"));
    const accent = labels[b ? coverNumber(b) : 0];
    const art = b
      ? button(
          "now",
          "",
          "Об аудиокниге",
          "hero",
          '<span class="case" style="--label:' +
            accent +
            '">' +
            record(b, "now") +
            "</span>",
        )
      : '<div class="motto"><span>Домашняя</span>библиотека</div>';
    $(".art").innerHTML =
      art +
      button(
        b
          ? "play"
          : available
            ? "player"
            : access
              ? "grant"
              : !roots.length
                ? "pick"
                : "library",
        "",
        b
          ? "Слушать или приостановить"
          : available
            ? "Выбрать аудиокнигу"
            : "Добавить книги",
        "deck",
        deckArt(accent, b?.title?.[0] || "Д"),
      );
    const title = button(
      b ? "now" : "roots",
      "",
      b ? b.title : "Текущая книга",
      "legend",
      "<strong>" +
        esc(b?.title || "Ваши книги здесь") +
        "</strong><small></small>",
    );
    const seek =
      '<div class="track"><input type="range" min="0" max="1" step=".1" value="0" aria-label="Позиция в дорожке"><time>00:00</time><time>00:00</time></div>';
    const transport =
      button(
        "minus",
        "RotateCcw",
        "Назад на " + (sound.back || 15) + " с",
        "skip",
        "<span>" + (sound.back || 15) + "</span>",
      ) +
      button("play", "Play", "Воспроизвести", "play") +
      button(
        "plus",
        "RotateCw",
        "Вперёд на " + (sound.forward || 30) + " с",
        "skip",
        "<span>" + (sound.forward || 30) + "</span>",
      );
    const speed = button("speed", "", "Скорость", "rate", "1×"),
      mark = button("mark", "Bookmark", "Добавить закладку (B)", "mark");
    const options =
      button("chapters", "ListMusic", "Главы", "chapters", "Главы") +
      button(
        "timer",
        "Moon",
        "Таймер воспроизведения",
        "timer",
        "<span>Таймер</span>",
      ) +
      button(
        "power",
        "Power",
        "Не давать компьютеру засыпать во время воспроизведения",
        "power",
        "Без сна",
      ) +
      button("more", "Ellipsis", "Закладки, история и отправка", "more");
    const choose = labeled(
      "player",
      "Headphones",
      "Выбрать аудиокнигу",
      "mainact",
    );
    const empty = available
      ? '<div class="welcome"><h3>Что послушаем?</h3><p>Нажмите на пластинку или выберите книгу из списка.</p><div>' +
        choose +
        "</div></div>"
      : '<div class="welcome"><h3>' +
        esc(
          access
            ? "Папка ждёт разрешения"
            : !roots.length
              ? "Начните с папки"
              : "Добавьте аудиокниги",
        ) +
        "</h3><p>" +
        esc(
          access
            ? "Подтвердите доступ к сохранённой библиотеке."
            : !roots.length
              ? "Подключите книги с компьютера или скачайте покупки из ЛитРес."
              : "Откройте папку с аудиофайлами или скачайте их из ЛитРес.",
        ) +
        "</p><div>" +
        labeled(
          access ? "grant" : !roots.length ? "pick" : "roots",
          "FolderOpen",
          access
            ? "Разрешить доступ"
            : !roots.length
              ? "Выбрать папку"
              : "Ваши папки",
          "mainact",
        ) +
        "</div></div>";
    $(".hifi").innerHTML =
      '<div class="console">' +
      (b
        ? title +
          seek +
          '<div class="controls">' +
          speed +
          transport +
          mark +
          '</div><div class="options">' +
          options +
          "</div>"
        : empty) +
      "</div>";
    $(".mini").innerHTML = b
      ? jacket(b, true, "now") +
        title +
        '<div class="transport">' +
        transport +
        "</div>" +
        seek +
        speed +
        mark +
        button("more", "Ellipsis", "Таймер, закладки и история", "icon")
      : available
        ? choose
        : labeled(
            access ? "grant" : !roots.length ? "pick" : "roots",
            "FolderOpen",
            access ? "Разрешить доступ" : "Выбрать папку",
          ) + labeled("library", "CloudDownload", "ЛитРес");
    for (const n of [$(".art"), $(".mini")]) bindArt(n);
    $$(".track input").forEach((input) => {
      input.oninput = () => {
        input.dataset.seek = "true";
        input.style.setProperty("--pos", (input.value / input.max) * 100 + "%");
        input.nextElementSibling.textContent = fmt(+input.value);
      };
      input.onchange = () => {
        delete input.dataset.seek;
        engine.seek(+input.value).catch(failure);
      };
    });
  }
  room.classList.toggle("playing", !!playing);
  if (!b) return;
  for (const n of $$(".legend small")) {
    const elsewhere =
      b.external &&
      b.rootId !== rootId &&
      roots.find((r) => r.rootId === b.rootId);
    n.textContent =
      [
        loaded && sound.replay ? "Повтор отрывка" : "",
        elsewhere ? folderName(elsewhere) : "",
        b.author,
        loaded ? sound.chapter || sound.trackTitle : b.version,
      ]
        .filter(Boolean)
        .join(" · ") || "Аудиокнига";
    n.title = n.textContent;
    n.parentElement.setAttribute("aria-label", b.title + " · " + n.textContent);
  }
  for (const n of $$(".play")) {
    const title = playing ? "Пауза" : "Воспроизвести";
    if (n.title !== title) {
      n.title = title;
      n.setAttribute("aria-label", title);
      n.innerHTML = icon(playing ? "Pause" : "Play");
    }
  }
  for (const n of $$(".rate")) n.textContent = (loaded ? sound.speed : 1) + "×";
  for (const n of $$(".power")) {
    n.setAttribute("aria-pressed", String(!!sound.power));
    n.disabled = !!sound.powerPending;
    n.title = sound.power
      ? "Разрешить компьютеру засыпать"
      : "Не давать компьютеру засыпать во время воспроизведения. Экран может погаснуть.";
  }
  for (const n of $$(".timer")) {
    n.setAttribute("aria-pressed", String(!!sound.sleep));
    n.querySelector("span").textContent =
      sound.sleep === "chapter"
        ? "До конца"
        : sound.sleepAt
          ? fmt(Math.ceil((sound.sleepAt - Date.now()) / 1000))
          : "Таймер";
  }
  const len = loaded && Number.isFinite(sound.duration) ? sound.duration : 0,
    pos = loaded ? sound.position : 0;
  for (const n of $$(".track input")) {
    if (n.dataset.seek) continue;
    n.max = len || 1;
    n.value = pos;
    n.setAttribute(
      "aria-valuetext",
      len ? fmt(pos) + " из " + fmt(len) : "Длительность неизвестна",
    );
    n.disabled = !len;
    n.style.setProperty("--pos", (pos / (len || 1)) * 100 + "%");
    n.nextElementSibling.textContent = fmt(pos);
    n.parentElement.lastChild.textContent = len ? fmt(len) : "—:—";
  }
}
function acceptStatus(next) {
  const previous = sound;
  sound = next;
  if (sound.playing && !previous.playing)
    hallFrame.contentWindow.dowlitHall?.pause();
  if (sound.loaded && sound.rootId === rootId && !sound.replay && sound.place) {
    const item = books.find((b) => selectedAudio(currentEdition(b)));
    if (item) {
      const edition = item.editions.find((e) => e.id === sound.id);
      if (edition) Object.assign(edition, sound.place);
      if (item.id === sound.id) Object.assign(item, sound.place);
    }
  }
  if (previous.playing && !sound.playing && previous.rootId) {
    queueSnapshot(previous.rootId, 800);
  }
  if (sound.playing && (!previous.playing || previous.id !== sound.id)) {
    const b = books.find((b) => selectedAudio(currentEdition(b)));
    if (b) {
      b.lastPlayed = Date.now();
      if (section === "cabinet") fillCase("audio");
    }
  }
  paintPlayer();
}
function initPlayer() {
  readyPlayer = new Promise((resolve, reject) => {
    playerFrame.addEventListener(
      "load",
      async () => {
        try {
          const w = playerFrame.contentWindow;
          engine = w.dowlitPlayer;
          if (!engine)
            throw Error("Не удалось открыть плеер. Перезагрузите страницу.");
          w.addEventListener("dowlitshow", () => show("player"));
          w.addEventListener("dowlitstatus", (e) => acceptStatus(e.detail));
          await engine.ready;
          acceptStatus(engine.snapshot());
          resolve(engine);
        } catch (e) {
          reject(e);
        }
      },
      { once: true },
    );
  });
  playerFrame.src = "player.html";
  readyPlayer.catch(failure);
}
async function usePlayer(b = featured(), play = false, trackId) {
  await readyPlayer;
  if (!b) throw Error("Сначала выберите аудиокнигу.");
  if (selectedAudio(b) && !trackId) {
    if (play) acceptStatus(await engine.toggle());
  } else {
    try {
      acceptStatus(
        await engine.load(b.id, { rootId: b.rootId, play, trackId }),
      );
    } catch (error) {
      // Media failures leave the player on the chooser with a retry button.
      if (engine.snapshot().error) show("player");
      throw error;
    }
  }
}
async function pane(name, options) {
  show("player");
  await readyPlayer;
  const paneName = !sound.loaded && name === "chapters" ? "books" : name;
  acceptStatus(await engine.showPane(paneName, options));
}
let pendingAudioBatch;
window.dowlitShell = Object.freeze({
  hallSnapshot: () => hallSnapshot,
  hallPlaying() {
    if (section !== "hall") return hallFrame.contentWindow.dowlitHall?.pause();
    if (engine) engine.pausePlayback().catch(failure);
  },
  hallAction(action) {
    if (["roots", "pick", "fullscreen"].includes(action)) run(action);
  },
  hallDrop(data) {
    addBooks(captureDrop(data)).catch(failure);
  },
  hallUnavailable(message) {
    hallMessage(
      message,
      labeled("refresh", "RefreshCw", "Обновить полки", "mainact") +
        labeled("files", "Folder", "Открыть файлы"),
    );
    mountedStamp = "";
  },
  hasSupplement: (id) => !!hallBook(id)?.supplement,
  showSupplement(id) {
    const book = hallBook(id);
    if (book?.supplement) details({ ...book.supplement, index: book.index });
  },
  sendHallBook(id) {
    const book = hallBook(id);
    if (!book) return notice("Обновите полки и выберите книгу снова.");
    selected = book;
    const [, key] = JSON.parse(id);
    fileIndex =
      book.kind === "audio" ? 0 : Math.max(0, book.localIds.indexOf(key));
    copyPanel(key);
  },
  takeAudioBatch(nonce, folder) {
    if (
      !pendingAudioBatch ||
      pendingAudioBatch.nonce !== nonce ||
      pendingAudioBatch.rootId !== folder
    )
      return;
    const data = pendingAudioBatch;
    pendingAudioBatch = null;
    return data;
  },
  async pauseForEdit(folder, paths) {
    await readyPlayer;
    await engine.pauseForEdit(folder, paths);
  },
  async openFolder(id) {
    scanToken?.abort();
    await syncRoots(id);
    if (rootId !== id) throw Error("Не удалось подключить выбранную папку.");
    access = false;
    render();
  },
  async openPlayer({ action, editionId, rootId, trackId }) {
    try {
      if (action === "showHistory")
        return await pane("history", { id: editionId, rootId });
      if (action === "play" && editionId) {
        show("player");
        await readyPlayer;
        acceptStatus(
          await engine.load(editionId, { rootId, trackId, play: true }),
        );
        return;
      }
      return await pane("chapters");
    } catch (e) {
      failure(e);
    }
  },
});
function showTimer() {
  const choices = [0, 5, 10, 15, 30, 45, 60, 90, "chapter"];
  panel(
    "timer",
    "Таймер воспроизведения",
    '<div class="actionRow">' +
      choices
        .map((m) =>
          labeled(
            "sleep:" + m,
            "",
            m === "chapter" ? "До конца главы" : m ? m + " мин" : "Выключен",
            m === (sound.sleep || 0) ? "mainact" : "alt",
          ),
        )
        .join("") +
      '</div><p class="desc">Плеер остановится и снимет запрет сна. Компьютер сможет заснуть по своим системным настройкам.</p>',
  );
}
function showMore() {
  const b = featured();
  panel(
    "more",
    "Проигрыватель",
    '<div class="actionRow">' +
      labeled("chapters", "ListMusic", "Главы") +
      labeled("marks", "Bookmark", "Закладки") +
      labeled("history", "History", "История") +
      labeled("timer", "Moon", "Таймер") +
      labeled("power", "Power", "Без сна", "alt power") +
      (b && !b.external ? labeled("send", "Send", "На устройство") : "") +
      '</div><p class="desc">Пробел — воспроизведение или пауза. Стрелки ← и → — перемотка. B — закладка. Режим «Без сна» действует только во время воспроизведения.</p>',
  );
  selected = b;
  fileIndex = 0;
  paintPlayer();
}

// The download destination and the folder being browsed are independent.
let portable = catalogOptions(),
  prefsRoot = "",
  rootsRevision = 0;
async function syncRoots(prefer) {
  const revision = ++rootsRevision;
  const available = await listLibraryDirectories();
  const main = await db.get("meta", "local-library-root");
  const prefs = await chrome.storage.local.get("settings");
  if (revision !== rootsRevision) return;
  roots = available;
  const previousDefault = mainRoot;
  mainRoot = prefs.settings?.destination === "folder" ? main?.rootId : "";
  const followDefault =
    mainRoot &&
    mainRoot !== previousDefault &&
    rootId &&
    rootId === previousDefault;
  const prior =
    prefer ||
    (followDefault ? mainRoot : rootId) ||
    localStorage.getItem("cabinet-root");
  const id =
    roots.find((r) => r.rootId === prior)?.rootId ||
    main?.rootId ||
    roots[0]?.rootId ||
    "";
  if (id !== rootId) {
    watcher.stop();
    resetHall();
    inventory = [];
    missing = [];
    rootId = id;
    scannedAt = 0;
    books = [];
    portable = catalogOptions();
    clearArt();
    shelfOffsets.clear();
    if (id) localStorage.setItem("cabinet-root", id);
    else localStorage.removeItem("cabinet-root");
  }
  return id;
}
const watcher = watchFolder({
  enabled: () =>
    isShelf() &&
    !busyHall() &&
    !scanToken &&
    !importing &&
    !access &&
    (!document.querySelector("dialog[open]") || activeDialog === "find") &&
    !$("#files").contentWindow.dowlitFiles?.writing(),
  onChange: async () => {
    const prior = new Set(inventory.map((r) => r.localId));
    const success = await refresh({ rescan: true });
    const added = books.filter((b) =>
      b.localIds.some((id) => !prior.has(id)),
    ).length;
    if (success && added) notice("Новые книги на полках · " + added);
  },
  onDenied: () => refresh().catch(failure),
});
async function refresh({
  rescan = false,
  prefer,
  options,
  organize = true,
} = {}) {
  scanToken?.abort();
  const token = (scanToken = new AbortController());
  $(".tools [data-do=refresh]").disabled = true;
  try {
    const resolved = await syncRoots(prefer);
    if (token.signal.aborted || resolved === undefined) return;
    if (options && (!prefer || prefer !== rootId))
      throw Error("Папка изменилась. Выберите её заново.");
    access = false;
    dirty = false;
    status = rootId ? "Обновляем полки…" : "";
    render();
    if (!rootId) return;
    const result = await loadCabinet(rootId, {
      rescan,
      organize,
      options,
      signal: token.signal,
      onProgress: ({ count, total, phase }) => {
        if (token.signal.aborted || !count) return;
        status =
          phase === "fingerprint"
            ? "Проверяем книги · " + count + " из " + total
            : "Найдено файлов — " + count;
        for (const n of $$(".bare h3")) n.textContent = status;
        if (section === "hall" && !mountedStamp && $("#hall-message h2"))
          $("#hall-message h2").textContent = status;
      },
    });
    if (token.signal.aborted || result.rootId !== rootId) return;
    inventory = result.files;
    missing = result.missing;
    watcher.start(result.root, inventory);
    hallSnapshot = result;
    hallStamp = JSON.stringify([
      rootId,
      inventory.map((r) => [r.path, r.size, r.lastModified]),
      result.books
        .map((b) => [
          b.id,
          b.bookId,
          b.title,
          b.author,
          b.series,
          b.narrator,
          b.coverPath,
          b.version,
          b.paths,
        ])
        .sort(([a], [b]) => a.localeCompare(b)),
    ]);
    books = groupShelfBooks(result.books);
    books.forEach((b, i) => (b.index = i));
    if (activeDialog === "find") {
      const list = $(".hits"),
        offset = list.scrollTop;
      refreshVoices($("#shelf-narrator").value);
      results(searchLimit);
      list.scrollTop = offset;
    }
    scannedAt = result.scannedAt || Date.now();
    portable = result.options || portable;
    status = "";
    clearArt();
    if (result.warning) notice(result.warning);
    if (!portable.portable) sqlStatus.delete(rootId);
    if (result.blocked)
      sqlStatus.set(
        rootId,
        result.warning || "Запись приостановлена. Обновите полки.",
      );
    else if (portable.portable) queueSnapshot(rootId, 600);
    if (
      (section === "player" || engine?.snapshot().loaded) &&
      engine &&
      (rescan || options)
    )
      engine.refresh().catch(failure);
    return !result.warning;
  } catch (e) {
    if (token.signal.aborted) return;
    access = e.code === "FOLDER_PERMISSION";
    if (access || !rootId) {
      watcher.stop();
      resetHall();
      inventory = [];
      missing = [];
      books = [];
      clearArt();
    }
    status = access ? "Нужен доступ к папке" : "Не удалось обновить полки";
    if (!access) failure(e);
  } finally {
    if (scanToken === token) {
      scanToken = null;
      render();
      if (activeDialog === "scanning") folders();
    }
  }
}
async function chooseFolder() {
  const first = !roots.length;
  const handle = await chooseLibraryDirectory({ activate: first });
  const id = getLibraryRootId(handle);
  close();
  if (first)
    await calls("updateSettings", { settings: { destination: "folder" } });
  if ((await refresh({ prefer: id, rescan: true })) && portable.portable)
    notice("Библиотека подключена. Данные сохраняются в .dowlit");
}
async function addBooks(drop) {
  if (importing || scanToken) {
    notice("Дождитесь обновления полок.");
    return;
  }
  importing = true;
  try {
    if (!rootId) await chooseFolder();
    if (!rootId) return;
    const id = rootId;
    const root = await getLibraryDirectoryById(id, { requestPermission: true });
    if (!root || id !== rootId)
      throw Error("Сначала подключите папку для книг.");
    if (access) await refresh({ rescan: true });
    if (dialog.open) close();
    await openImport({
      rootId: id,
      root,
      rows: inventory,
      drop,
      onDone: async () => {
        if (rootId === id) await refresh({ rescan: true, organize: false });
      },
    });
  } finally {
    importing = false;
    $(".tools [data-do=import]").disabled = !!scanToken;
    watcher.wake();
  }
}
const dropZone = $(".drop-books");
function fileDrag(e) {
  return (
    isShelf() &&
    !document.querySelector("dialog[open]") &&
    [...e.dataTransfer.types].includes("Files")
  );
}
window.addEventListener("dragover", (e) => {
  if (!fileDrag(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
  dropZone.hidden = false;
  dropZone.querySelector("span").textContent =
    roots.find((r) => r.rootId === rootId)?.name ||
    "Выберите папку для хранения книг";
});
window.addEventListener("dragleave", (e) => {
  if (!e.relatedTarget) dropZone.hidden = true;
});
window.addEventListener("drop", (e) => {
  dropZone.hidden = true;
  if (!fileDrag(e)) return;
  e.preventDefault();
  addBooks(captureDrop(e.dataTransfer)).catch(failure);
});
function editCard(b) {
  const previous = previousSearch;
  cleanupPanel = editInfo(b, {
    panel,
    esc,
    labeled,
    done: async () => {
      await refresh();
      const changed = books.find((book) =>
        book.localIds.some((id) => b.localIds.includes(id)),
      );
      if (!changed) {
        close();
        return;
      }
      details(changed);
      previousSearch = previous;
      $(".return-results").hidden = !previous;
      engine?.refresh().catch(failure);
    },
  });
}
function folders() {
  prefsRoot = rootId;
  const current = roots.find((r) => r.rootId === rootId);
  const list = roots
    .map((r, i) =>
      button(
        "root:" + i,
        "Folder",
        folderName(r),
        "option",
        "<span><strong>" +
          esc(folderName(r)) +
          "</strong><small>" +
          esc(
            [
              storedPath(r),
              r.rootId === mainRoot ? "Основная для загрузок" : "",
              r.rootId === rootId ? "На полках" : "",
            ]
              .filter(Boolean)
              .join(" · ") || "Открыть на полках",
          ) +
          "</small></span>" +
          (r.rootId === rootId ? icon("Check") : ""),
      ),
    )
    .join("");
  panel(
    "folders",
    "Папки библиотеки",
    '<div class="actionRow">' +
      labeled("pick", "FolderPlus", "Добавить папку", "mainact") +
      labeled("files", "Settings", "Управление") +
      '</div><p class="desc">' +
      (current
        ? "Выбранная папка определяет содержимое шкафов."
        : "Первая папка станет основной для новых загрузок из ЛитРес.") +
      "</p>" +
      list +
      (current
        ? '<div class="prefs"><h3>' +
          esc(current.name) +
          "</h3>" +
          (access
            ? labeled("grant", "FolderOpen", "Разрешить доступ", "mainact")
            : '<label><input type="checkbox" id="portable" ' +
              (portable.portable ? "checked" : "") +
              '>Хранить каталог, настройки, загрузки и закладки в папке</label><label><input type="checkbox" id="history" ' +
              (portable.history ? "checked" : "") +
              '>Сохранять и историю чтения и прослушивания</label><p class="soft">После переустановки выберите эту папку. Настройки, позиции и очередь загрузок восстановятся из .dowlit. Данные видны всем, у кого есть доступ к папке. При отключении прежние записи останутся.</p><div class="profile-status" role="status"></div><div class="sql" role="status"></div><div class="actionRow">' +
              labeled("savePrefs", "Check", "Применить", "mainact") +
              (rootId !== mainRoot
                ? labeled("default", "Download", "Скачивать сюда")
                : "") +
              "</div>") +
          "</div>"
        : ""),
  );
  if ($("#portable")) {
    paintProfile();
    if (portable.portable)
      $(".prefs .sql").textContent =
        sqlStatus.get(rootId) || "База обновляется автоматически";
    const sync = () => {
      $("#history").disabled = !$("#portable").checked;
      if ($("#history").disabled) $("#history").checked = false;
    };
    $("#portable").onchange = sync;
    sync();
  }
}
let collection = "";
function listBooks(items, diagnose = false) {
  return items
    .map((b) =>
      button(
        "item:" + b.index,
        "",
        b.title,
        "option",
        jacket(b, b.kind === "audio") +
          "<span><strong>" +
          esc(b.title) +
          "</strong><small>" +
          esc(
            diagnose ? issuesFor(b).join(" · ") + " · " + b.path : summary(b),
          ) +
          "</small></span>" +
          icon(b.kind === "audio" ? "Headphones" : "BookOpen"),
      ),
    )
    .join("");
}
function narratorNames(book) {
  return (book.narrator || "")
    .split(/[,;]/)
    .map((x) => x.trim())
    .filter(Boolean);
}
function refreshVoices(voice) {
  const voices = $("#shelf-narrator");
  voices.replaceChildren(new Option("Все чтецы", ""));
  const names = [...new Set(books.flatMap(narratorNames))].sort((a, b) =>
    a.localeCompare(b, "ru"),
  );
  for (const name of names) voices.add(new Option(name, name));
  if (names.includes(voice)) voices.value = voice;
  voices.onchange = () => results();
}
function search(saved) {
  previousSearch = null;
  filterKind = saved?.kind || "";
  collection = saved?.collection || "";
  panel(
    "find",
    "Поиск по полкам",
    '<label class="q">' +
      icon("Search") +
      '<input aria-label="Название, автор, чтец, тег или файл" placeholder="Название, автор, чтец, тег или файл" type="search"></label><div class="collections">' +
      labeled("collection:recent", "History", "Недавно добавленные", "kind") +
      labeled(
        "collection:issues",
        "",
        "Требуют внимания · " +
          (missing.length + books.filter((b) => issuesFor(b).length).length),
        "kind",
      ) +
      '</div><div class="switches">' +
      ["Все", "Книги", "Аудиокниги"]
        .map((t, i) => labeled("filter:" + i, "", t, "kind"))
        .join("") +
      '<select id="shelf-narrator" aria-label="Чтец" hidden><option value="">Все чтецы</option></select><output role="status"></output></div><div class="hits" aria-label="Результаты поиска"></div>',
  );
  refreshVoices(saved?.narrator);
  const input = $(".q input");
  input.value = saved?.value || "";
  input.oninput = () => results();
  input.onkeydown = (e) => {
    if (e.isComposing) return;
    const first = $(".hits .option");
    if (first && (e.key === "Enter" || e.key === "ArrowDown")) {
      e.preventDefault();
      if (e.key === "Enter") first.click();
      else first.focus();
    }
  };
  results(saved?.limit);
  if (saved) {
    const list = $(".hits");
    list.scrollTop = saved.offset;
    const item = list.querySelector('[data-do="item:' + saved.index + '"]');
    (item || input).focus({ preventScroll: true });
  } else input.focus();
}
function results(limit = 60) {
  const voices = $("#shelf-narrator");
  voices.hidden = filterKind === "text" || voices.options.length === 1;
  const narrator = voices.hidden ? "" : voices.value;
  voices.title = narrator || "Все чтецы";
  const items = matchingBooks(books, $(".q input").value, filterKind).filter(
    (book) => !narrator || narratorNames(book).includes(narrator),
  );
  $$(".collections button").forEach((b) =>
    b.setAttribute(
      "aria-pressed",
      String(b.dataset.do === "collection:" + collection),
    ),
  );
  const diagnose = collection === "issues";
  $(".collections [data-do='collection:issues']").textContent =
    "Требуют внимания · " +
    (missing.length + books.filter((b) => issuesFor(b).length).length);
  if (collection === "recent")
    items.sort((a, b) => b.addedAt - a.addedAt || b.updatedAt - a.updatedAt);
  const absent =
    diagnose && !narrator
      ? missing.filter(
          (f) =>
            (!filterKind ||
              (f.kind === "audio" ? "audio" : "text") === filterKind) &&
            f.path
              .toLowerCase()
              .includes($(".q input").value.toLowerCase().trim()),
        )
      : [];
  const filtered = diagnose ? items.filter((b) => issuesFor(b).length) : items;
  const total = filtered.length + absent.length;
  $$(".switches button").forEach((b, i) =>
    b.setAttribute(
      "aria-pressed",
      String(["", "text", "audio"][i] === filterKind),
    ),
  );
  const list = $(".hits"),
    oldCount = list.querySelectorAll(".option").length;
  $(".switches output").textContent = "Найдено · " + total;
  discardArt(list);
  searchLimit = limit;
  if (limit === 60) list.scrollTop = 0;
  list.innerHTML = total
    ? (absent.length
        ? '<p class="soft missing-note">Файлы не найдены. Верните их в эту папку библиотеки, чтобы восстановить связь.</p>' +
          absent
            .slice(0, limit)
            .map((f) => '<div class="missing-path">' + esc(f.path) + "</div>")
            .join("")
        : "") +
      listBooks(
        filtered.slice(0, Math.max(0, limit - absent.length)),
        diagnose,
      ) +
      (total > limit ? labeled("next:" + (limit + 60), "", "Показать ещё") : "")
    : '<p class="soft search-empty">Совпадений нет. Проверьте название, тип книги или выбранную папку.</p>';
  bindArt(list);
  if (limit > 60 && !previousSearch && oldCount)
    list.querySelectorAll(".option")[oldCount]?.focus();
}
function details(b) {
  if (!b) return;
  b = currentEdition(b);
  if (b.external) {
    void pane("chapters").catch(failure);
    return;
  }
  previousSearch =
    activeDialog === "find"
      ? {
          value: $(".q input").value,
          kind: filterKind,
          collection,
          narrator: $("#shelf-narrator").value,
          limit: searchLimit,
          offset: $(".hits").scrollTop,
          index: b.index,
        }
      : null;
  selected = b;
  fileIndex = 0;
  const audio = b.kind === "audio",
    playing = selectedAudio(b) && sound.playing;
  const files =
    audio && b.editions.length > 1
      ? '<details class="audio-format"><summary>Запись · ' +
        esc(b.version) +
        '</summary><label class="pick-format">Формат записи<select>' +
        b.editions
          .map(
            (e, i) =>
              '<option value="' +
              i +
              '"' +
              (e.id === b.id ? " selected" : "") +
              ">" +
              esc((e.version || shelfFormat(e)) + " · " + formatBytes(e.size)) +
              "</option>",
          )
          .join("") +
        "</select></label></details>"
      : !audio && b.files.length > 1
        ? '<label class="pick-format">Формат<select>' +
          b.files
            .map(
              (f, i) =>
                '<option value="' +
                i +
                '">' +
                esc(shelfFormat(f) + " · " + formatBytes(f.size)) +
                "</option>",
            )
            .join("") +
          "</select></label>"
        : "";
  panel(
    "details",
    audio ? "Аудиокнига" : "Книга",
    '<div class="pair">' +
      jacket(b, audio) +
      "<div><h3>" +
      esc(b.title) +
      '</h3><p class="soft">' +
      esc(b.author) +
      (b.narrator
        ? '</p><p class="soft">' + esc(narratorCredit(b.narrator))
        : "") +
      '</p><p class="desc">' +
      esc(
        [
          [b.series, b.seriesIndex].filter(Boolean).join(" "),
          b.genre,
          b.version,
          b.lastPlayed
            ? (b.approximate ? "≈ " : "") + Math.round(b.progress * 100) + "%"
            : "",
          audio ? "Дорожек · " + b.paths.length : "",
          formatBytes(b.size),
        ]
          .filter(Boolean)
          .join(" · "),
      ) +
      "</p>" +
      (b.lastPlayed
        ? '<div class="progress-line" aria-hidden="true"><span style="width:' +
          Math.round(b.progress * 100) +
          '%"></span></div>'
        : "") +
      "</div></div>" +
      files +
      '<button data-do="manage" class="path-action" title="Показать в разделе «Файлы»">' +
      icon("Folder") +
      '<span class="soft bookpath"></span></button>' +
      b.duplicates
        .map(
          (d) =>
            '<p class="duplicate-info">Совпадает с файлом «' +
            esc(d.original) +
            "»</p>",
        )
        .join("") +
      '<div class="actionRow">' +
      (audio
        ? labeled(
            "start",
            playing ? "Pause" : "Play",
            playing ? "Пауза" : b.lastPlayed ? "Продолжить" : "Слушать",
            "mainact",
          )
        : labeled("read", "BookOpen", "Читать", "mainact")) +
      (b.supplement ? labeled("supplement", "BookOpen", "Приложение") : "") +
      labeled("send", "Send", "На устройство") +
      labeled("info", "Settings", "Сведения") +
      (audio
        ? labeled("audioBatch", "ListMusic", "Имена и теги")
        : labeled("rename", "FolderOpen", "Переименовать")) +
      "</div>",
  );
  const update = () => {
    const f = selected.files[fileIndex];
    $(".bookpath").textContent = f.path;
    if (!audio) {
      const btn = $("[data-do=read]");
      const pdf = /(?:^|\.)pdf$/i.test(f.extension);
      btn.hidden = !f.readable && !pdf;
      $(".bookpath").className =
        "soft bookpath" +
        (f.readable || pdf
          ? ""
          : f.extension === "zip"
            ? " archive"
            : " unsupported");
      if (pdf) {
        btn.lastChild.textContent = "Открыть PDF";
        btn.setAttribute("aria-label", "Открыть PDF");
        btn.title = "Открыть PDF в новой вкладке";
      } else if (b.lastPlayed && fileIndex === 0) {
        btn.lastChild.textContent = "Продолжить";
        btn.setAttribute("aria-label", "Продолжить чтение");
        btn.title = "Продолжить чтение";
      } else {
        btn.lastChild.textContent = "Читать";
        btn.setAttribute("aria-label", "Читать");
        btn.title = "Читать";
      }
    }
  };
  if ($(".pick-format select"))
    $(".pick-format select").onchange = (e) => {
      if (audio) {
        const edition = b.editions[+e.target.value];
        selected = { ...b, ...edition };
        $(".audio-format summary").textContent = "Запись · " + edition.version;
        const btn = $(".actionRow [data-do=start]");
        const playing =
          sound.loaded &&
          sound.id === edition.id &&
          sound.rootId === b.rootId &&
          sound.playing;
        const text = playing
          ? "Пауза"
          : edition.lastPlayed
            ? "Продолжить"
            : "Слушать";
        btn.innerHTML = icon(playing ? "Pause" : "Play") + text;
        btn.title = text;
        btn.setAttribute("aria-label", text);
        $(".pair .desc").textContent = [
          selected.series,
          selected.genre,
          selected.version,
          "Дорожек · " + selected.paths.length,
          formatBytes(selected.size),
        ]
          .filter(Boolean)
          .join(" · ");
        const bar = $(".pair .progress-line");
        if (bar) {
          bar.hidden = !edition.lastPlayed;
          bar.firstElementChild.style.width =
            Math.round(edition.progress * 100) + "%";
        }
      } else fileIndex = Number(e.target.value);
      update();
    };
  update();
}
function copyOptions(book) {
  const documents = book.kind === "audio" ? book.supplement : book;
  const options =
    book.kind === "audio"
      ? book.editions.map((e) => ({
          book: e,
          paths: e.paths,
          label: (e.version || shelfFormat(e)) + " · " + formatBytes(e.size),
        }))
      : [];
  for (const f of documents?.files || [])
    options.push({
      book: documents,
      paths: [f.path],
      label: shelfFormat(f) + " · " + formatBytes(f.size),
    });
  return options;
}
let transfer;
function copyPanel(preferredId) {
  const b = selected;
  if (!b || b.external) return;
  const choices = copyOptions(b);
  const initial =
    b.kind === "audio"
      ? Math.max(
          0,
          choices.findIndex((c) => c.book.id === (preferredId || b.id)),
        )
      : fileIndex;
  panel(
    "copy",
    "Копия на устройство",
    "<h3>" +
      esc(b.title) +
      "</h3>" +
      (choices.length > 1
        ? '<label class="pick-format">Формат<select id="copy-format">' +
          choices
            .map(
              (c, i) =>
                '<option value="' +
                i +
                '"' +
                (i === initial ? " selected" : "") +
                ">" +
                esc(c.label) +
                "</option>",
            )
            .join("") +
          "</select></label>"
        : "") +
      '<p class="desc" id="copy-count"></p><p class="desc">Выберите папку подключённого диска или ридера. Файлы с совпадающими именами останутся на месте, новые получат номер.</p>' +
      labeled("copy", "FolderOpen", "Выбрать папку на устройстве", "mainact"),
  );
  function select(index) {
    transfer = choices[index];
    $("#copy-count").textContent =
      "Файлов для копирования — " +
      transfer.paths.length +
      " · " +
      transfer.label;
  }
  select(initial);
  if ($("#copy-format"))
    $("#copy-format").onchange = (e) => select(+e.target.value);
}
async function copy() {
  const { book: b, paths } = transfer;
  const dir = await showDirectoryPicker({
    id: "dowlit-device",
    mode: "readwrite",
  });
  const root = await getLibraryDirectoryById(b.rootId);
  if (!root) throw Error("Откройте папку библиотеки заново.");
  if (await root.isSameEntry(dir))
    throw Error("Выберите другую папку для копии.");
  const token = (copyToken = new AbortController());
  let done = 0;
  panel(
    "copying",
    "Копирование",
    '<p class="desc"></p>' + labeled("close", "X", "Остановить"),
  );
  try {
    await copyBook(
      b,
      paths,
      root,
      dir,
      (n, total) => {
        done = n;
        $(".content .desc").textContent = dir.name + " · " + n + " из " + total;
      },
      token.signal,
    );
    notice("Готово · скопировано файлов — " + done);
  } catch (e) {
    notice(
      "Скопировано файлов — " +
        done +
        ". " +
        (token.signal.aborted ? "Копирование остановлено." : e.message),
    );
  } finally {
    copyToken = null;
    close();
  }
}

const snapshotTimers = new Map(),
  sqlStatus = new Map();
function queueSnapshot(id, delay = 8000) {
  if (!id || (snapshotTimers.has(id) && delay > 1000)) return;
  clearTimeout(snapshotTimers.get(id));
  snapshotTimers.set(
    id,
    setTimeout(async () => {
      snapshotTimers.delete(id);
      try {
        if (!(await db.get("meta", "audio-config:" + id))?.options.portable)
          return;
        const { writeSnapshot } = await import("./cabinet-sqlite.js");
        const result = await writeSnapshot(id);
        if (result.written) {
          const time = new Date().toLocaleTimeString("ru-RU", {
            hour: "2-digit",
            minute: "2-digit",
          });
          sqlStatus.set(id, "База library.sqlite обновлена в " + time);
          if (
            id === prefsRoot &&
            activeDialog === "folders" &&
            $(".prefs .sql")
          )
            $(".prefs .sql").textContent = sqlStatus.get(id);
        }
      } catch (e) {
        const message = "Не удалось обновить library.sqlite. " + e.message;
        sqlStatus.set(id, message);
        if (id === prefsRoot && activeDialog === "folders" && $(".prefs .sql"))
          $(".prefs .sql").textContent = message;
        else notice(message);
      }
    }, delay),
  );
}
const cloudRoutes = ["library", "new", "favorites", "downloads", "settings"];
const routeFor = (s) => (cloudRoutes.includes(s) ? "cloud" : s);
function show(
  page,
  { file = "", folder = rootId, remember = true, batch } = {},
) {
  if (copyToken) return;
  if (dialog.open) close();
  const target = routeFor(page);
  if (
    !["cloud", "files", "reader", "player", "cabinet", "hall"].includes(target)
  )
    return;
  const before = section;
  if (before === "hall" && target !== "hall")
    hallFrame.contentWindow.dowlitHall?.pause();
  if (target === "hall" || target === "cabinet") homeView = target;
  if (target !== "hall") $("#hall-message").hidden = true;
  if (before !== target) $(".roomNote").hidden = true;
  if (before === "reader" && target !== "reader") {
    const reader = $("#reader"),
      current = reader.contentWindow.dowlitReader;
    readerKey = "";
    Promise.resolve(current?.flush())
      .catch(failure)
      .finally(() => {
        if (!readerKey && reader.contentWindow.dowlitReader === current)
          reader.removeAttribute("src");
      });
  }
  section = target;
  room.dataset.section = target;
  for (const frame of $$(".page")) frame.hidden = target !== frame.id;
  for (const b of $$(".sources button"))
    b.setAttribute("aria-pressed", String(routeFor(b.dataset.do) === target));
  for (const b of $$(".tools [data-do]"))
    b.hidden =
      target !== "cabinet" &&
      b.dataset.do !== "fullscreen" &&
      !(target === "hall" && ["import", "refresh"].includes(b.dataset.do));
  $(".back").hidden = target !== "cabinet" || !zoom;
  if (target === "cloud") {
    const cloud = $("#cloud");
    if (!cloud.hasAttribute("src")) cloud.src = "library.html#" + page;
    else if (cloud.contentWindow.location.hash !== "#" + page)
      cloud.contentWindow.location.hash = page;
  }
  if (target === "files") {
    const frame = $("#files"),
      editor = frame.contentWindow.dowlitFiles;
    const url = "local.html?" + new URLSearchParams({ root: folder, file });
    if (editor?.busy()) {
      if (editor.root() !== folder || file || batch)
        notice("Дождитесь завершения текущей операции с файлами.");
    } else if (batch && editor && editor.root() === folder) {
      editor
        .resume()
        .then(() => editor.editBook(batch))
        .catch(failure);
    } else if (
      batch ||
      !editor ||
      editor.root() !== folder ||
      file ||
      new URL(frame.src).searchParams.get("file")
    ) {
      if (batch) {
        const nonce = crypto.randomUUID();
        pendingAudioBatch = {
          nonce,
          rootId: folder,
          paths: batch.paths,
          title: batch.title,
          mode: batch.mode,
        };
        frame.src = url + "&batch=" + nonce;
      } else frame.src = url;
    } else editor.resume().catch(failure);
  }
  if (target === "reader" && file) {
    readerKey = "reader.html?" + new URLSearchParams({ root: folder, file });
    $("#reader").src = readerKey;
  }
  if (isShelf()) {
    render();
    if (
      !starting &&
      before !== target &&
      !scanToken &&
      (dirty || !["cabinet", "hall"].includes(before))
    )
      refresh({ rescan: dirty }).catch(failure);
  }
  if (before !== target) {
    if (target === "hall" && !hallFrame.hidden) hallFrame.contentWindow.focus();
    if (target === "player" || target === "reader")
      $("#" + target).contentWindow.focus();
    else if (target === "cabinet" && before === "reader")
      $(".sources [data-do=cabinet]").focus({ preventScroll: true });
  }
  if (remember && location.hash !== "#" + page)
    history.replaceState(null, "", "#" + page);
}
function route() {
  const dest = location.hash.slice(1);
  if (dest === "player") pane("chapters").catch(failure);
  else if (dest === "reader" && readerKey) show("reader");
  else if ([...cloudRoutes, "files", "cabinet", "hall"].includes(dest))
    show(dest);
  else show(preferredView(), { remember: false });
}
for (const frame of $$(".page")) {
  frame.addEventListener("load", () => {
    const child = frame.contentWindow,
      doc = frame.contentDocument;
    if (!doc || child.location.origin !== location.origin) return;
    doc.addEventListener("click", (e) => {
      const a = e.target.closest("a[href]");
      if (!a || e.metaKey || e.ctrlKey || e.defaultPrevented) return;
      const link = new URL(a.href);
      if (link.origin !== location.origin) return;
      const file = link.pathname.split("/").pop();
      if (file === "cabinet.html") {
        e.preventDefault();
        show(homeView);
      }
      if (file === "library.html" && frame.id !== "cloud") {
        e.preventDefault();
        show(link.hash.slice(1) || "library");
      }
      if (file === "local.html") {
        e.preventDefault();
        if (frame.id !== "files")
          show("files", {
            folder: link.searchParams.get("root") || rootId,
            file: link.searchParams.get("file") || "",
          });
      }
    });
    if (frame.id === "cloud")
      child.addEventListener("hashchange", () => {
        const hash = child.location.hash;
        if (section === "cloud" && cloudRoutes.includes(hash.slice(1)))
          history.replaceState(null, "", hash);
      });
  });
}
window.addEventListener("message", (e) => {
  if (
    e.origin === location.origin &&
    e.source === $("#reader").contentWindow &&
    e.data?.type === "dowlit-close-reader"
  )
    show(homeView);
});
window.addEventListener("hashchange", route);
async function handle(action) {
  const [act, arg, extra] = action.split(":");
  switch (act) {
    case "close":
      close();
      break;
    case "files":
    case "library":
      show(act);
      break;
    case "home":
      show(homeView);
      break;
    case "hall":
    case "cabinet":
      localStorage.setItem(viewKey, act);
      window.dispatchEvent(new Event("dowlit-ui-change"));
      show(act);
      break;
    case "import":
      await addBooks();
      break;
    case "roots":
      await syncFolderDialog();
      break;
    case "root": {
      const id = roots[+arg]?.rootId;
      if (!id) return;
      close();
      show(homeView);
      await refresh({ prefer: id, rescan: true });
      break;
    }
    case "pick":
      await chooseFolder();
      show(homeView);
      break;
    case "grant": {
      const handle = await getLibraryDirectoryById(rootId, {
        requestPermission: true,
      });
      if (!handle) throw Error("Папка недоступна. Выберите её заново.");
      close();
      await refresh({ rescan: true });
      show(homeView);
      break;
    }
    case "default": {
      if (!(await selectLibraryDirectory(rootId, { requestPermission: true })))
        throw Error("Папка недоступна.");
      await calls("updateSettings", { settings: { destination: "folder" } });
      mainRoot = rootId;
      close();
      notice("Новые книги будут сохраняться в эту папку");
      break;
    }
    case "savePrefs": {
      if (!prefsRoot || prefsRoot !== rootId)
        throw Error("Папка изменилась. Выберите её заново.");
      const options = {
        portable: $("#portable").checked,
        history: $("#history").checked && $("#portable").checked,
      };
      close();
      if (await refresh({ rescan: true, options, prefer: prefsRoot }))
        notice(
          options.portable
            ? "Данные будут сохраняться в .dowlit"
            : "Новые данные сохраняются только в этом профиле Chrome",
        );
      break;
    }
    case "view":
      panel(
        "view",
        "Вид библиотеки",
        Object.entries(modes)
          .map(([mode, label], i) =>
            button(
              "layout:" + mode,
              ["Armchair", "LibraryBig", "Disc3"][i],
              label,
              "option",
              "<span><strong>" +
                label +
                "</strong><small>" +
                [
                  "Книги и пластинки рядом с проигрывателем",
                  "Две широкие секции и компактный плеер",
                  "Больше места для аудиокниг",
                ][i] +
                "</small></span>" +
                (mode === layout ? icon("Check") : ""),
            ),
          )
          .join("") + rendererField(),
      );
      break;
    case "layout":
      close();
      switchLayout(arg);
      break;
    case "fullscreen":
      if (document.fullscreenElement) await document.exitFullscreen();
      else await room.requestFullscreen();
      break;
    case "zoom":
      switchLayout(layout, zoom ? "" : arg);
      break;
    case "back":
      switchLayout(layout);
      break;
    case "up":
    case "down": {
      const stack = stacks[arg];
      stack.scrollBy({
        top: stack.children[0].offsetHeight * (act === "up" ? -1 : 1),
        behavior: matchMedia("(prefers-reduced-motion:reduce)").matches
          ? "instant"
          : "smooth",
      });
      break;
    }
    case "shelf": {
      const shelf = stacks[arg].children[+extra];
      const items = [...shelf.querySelectorAll(".display button")].map(
        (b) => books[+b.dataset.do.split(":")[1]],
      );
      panel(
        "shelf",
        shelf.querySelector(".plank").textContent,
        listBooks(items),
      );
      break;
    }
    case "refresh":
      if (rootId) {
        if (await refresh({ rescan: true }))
          notice("Полки обновлены · " + books.length);
      } else folders();
      break;
    case "results":
      search(previousSearch);
      break;
    case "search":
      search();
      break;
    case "next":
      results(+arg);
      break;
    case "collection":
      collection = collection === arg ? "" : arg;
      results();
      break;
    case "filter":
      filterKind = ["", "text", "audio"][+arg];
      results();
      break;
    case "item":
      details(books[+arg]);
      break;
    case "now":
      details(featured());
      break;
    case "supplement":
      details({ ...selected.supplement, index: selected.index });
      break;
    case "read": {
      const doc = selected.files[fileIndex];
      if (/(?:^|\.)pdf$/i.test(doc.extension)) {
        const root = await getLibraryDirectoryById(selected.rootId, {
          requestPermission: true,
        });
        const file = await (await resolveFile(root, doc.path)).getFile();
        if (!(await file.slice(0, 1024).text()).includes("%PDF-"))
          throw Error("Не удалось распознать PDF.");
        const url = URL.createObjectURL(
          file.slice(0, file.size, "application/pdf"),
        );
        try {
          await chrome.tabs.create({ url });
        } finally {
          setTimeout(() => URL.revokeObjectURL(url), 60_000);
        }
        break;
      }
      show("reader", {
        file: selected.files[fileIndex].path,
        folder: selected.rootId,
      });
      break;
    }
    case "info":
      editCard(selected);
      break;
    case "card": {
      const previous = previousSearch;
      details(selected);
      previousSearch = previous;
      $(".return-results").hidden = !previous;
      break;
    }
    case "rename":
      show("files", {
        folder: selected.rootId,
        batch: {
          title: selected.title,
          paths: [selected.files[fileIndex].path],
          mode: "rename",
        },
      });
      break;
    case "audioBatch":
      show("files", { folder: selected.rootId, batch: selected });
      break;
    case "manage":
      show("files", {
        file: selected.files[fileIndex].path,
        folder: selected.rootId,
      });
      break;
    case "send":
      copyPanel();
      break;
    case "copy":
      await copy();
      break;
    case "start":
      close();
      await usePlayer(selected, true);
      break;
    case "play":
      if (!featured()) return pane("books");
      await usePlayer(featured(), true);
      break;
    case "plus":
    case "minus":
      if (!featured()) return;
      await usePlayer();
      acceptStatus(
        await engine.skip(act === "plus" ? sound.forward : -sound.back),
      );
      break;
    case "mark":
      if (!featured()) return pane("books");
      await usePlayer();
      acceptStatus(await engine.bookmark());
      notice("Закладка добавлена · " + fmt(sound.position));
      queueSnapshot(sound.rootId, 400);
      break;
    case "speed": {
      await usePlayer();
      const values = [1, 1.25, 1.5, 1.75, 2, 0.75];
      acceptStatus(
        await engine.speed(
          values[(values.indexOf(sound.speed) + 1) % values.length],
        ),
      );
      break;
    }
    case "more":
      showMore();
      break;
    case "player":
    case "chapters":
    case "history":
    case "marks":
      if (dialog.open) close();
      await pane(act === "player" ? "chapters" : act);
      break;
    case "timer":
      showTimer();
      break;
    case "sleep":
      await usePlayer();
      acceptStatus(
        await engine.setSleep(arg === "chapter" ? arg : Number(arg)),
      );
      close();
      notice(
        arg === "0"
          ? "Таймер выключен"
          : arg === "chapter"
            ? "Остановка в конце главы"
            : "Остановка через " + arg + " мин",
      );
      break;
    case "power": {
      if (!engine) throw Error("Плеер ещё загружается.");
      acceptStatus(await engine.togglePower());
      if (dialog.open) close();
      notice(
        sound.power
          ? "Компьютер не уснёт во время воспроизведения"
          : "Используются системные настройки сна",
      );
      break;
    }
  }
}
async function syncFolderDialog() {
  if (scanToken) {
    panel(
      "scanning",
      "Обновляем полки",
      '<p class="desc">Дождитесь окончания сканирования или выберите другую папку.</p>' +
        roots
          .filter((r) => r.rootId !== rootId)
          .map((r) =>
            labeled(
              "root:" + roots.indexOf(r),
              "Folder",
              folderName(r),
              "option",
            ),
          )
          .join("") +
        labeled("pick", "FolderPlus", "Добавить папку", "mainact"),
    );
    return;
  }
  const previous = rootId;
  await syncRoots();
  if (previous !== rootId) await refresh();
  if (rootId)
    portable = catalogOptions(await db.get("meta", "audio-config:" + rootId));
  folders();
}
function run(action) {
  handle(action).catch(failure);
}
room.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-do]");
  if (b && !b.disabled) run(b.dataset.do);
  else if (e.target.closest(".tier"))
    run("zoom:" + e.target.closest(".cabinet").dataset.kind);
});
document.addEventListener("keydown", (e) => {
  if (
    section !== "cabinet" ||
    !!document.querySelector("dialog[open]") ||
    e.target.matches("input,textarea,select")
  )
    return;
  if ((e.ctrlKey || e.metaKey) && e.code === "KeyK") {
    e.preventDefault();
    search();
    return;
  }
  if (
    e.ctrlKey ||
    e.metaKey ||
    e.altKey ||
    (e.code === "Space" && e.target.matches("button:focus-visible"))
  )
    return;
  const key = {
    ArrowLeft: "minus",
    ArrowRight: "plus",
    Space: "play",
    KeyB: "mark",
    Escape: "back",
  }[e.code];
  if (key) {
    e.preventDefault();
    run(key);
  }
});
document.addEventListener("fullscreenchange", () => {
  const control = $("[data-do=fullscreen]");
  control.title = document.fullscreenElement
    ? "Выйти из полноэкранного режима"
    : "Полный экран";
  control.setAttribute("aria-label", control.title);
  control.innerHTML = icon(
    document.fullscreenElement ? "Minimize" : "Maximize",
  );
});
window.addEventListener("beforeunload", (e) => {
  if (copyToken) {
    e.preventDefault();
    e.returnValue = "";
  }
});
let monitorTimer, refreshTimer;
async function updateCloud() {
  const state = await calls("getState"),
    count = $(".counter");
  count.textContent = state.stats?.total || "";
  count.hidden = !state.stats?.total;
  $(".sources [data-do=library]").title = state.account
    ? "ЛитРес · " +
      (state.stats?.total || 0) +
      " · новых " +
      (state.stats?.new || 0)
    : "Подключить покупки ЛитРес";
  $(".sources [data-do=library]").classList.toggle(
    "has-new",
    !!state.stats?.new,
  );
  const here = state.jobs.filter((j) => j.folderRootId === rootId);
  if (
    !scanToken &&
    rootId &&
    !access &&
    scannedAt &&
    here.some(
      (j) => j.status === "completed" && Date.parse(j.updatedAt) > scannedAt,
    ) &&
    !here.some(
      (j) =>
        ["starting", "downloading", "queued"].includes(j.status) ||
        j.postprocess?.status === "processing",
    )
  ) {
    dirty = true;
    tryRefresh();
  }
}
function busyHall() {
  return (
    section === "hall" &&
    (hallFrame.contentWindow.dowlitHall?.playing ||
      hallFrame.contentDocument?.querySelector("dialog[open]"))
  );
}
function tryRefresh() {
  clearTimeout(refreshTimer);
  if (isShelf() && !scanToken)
    refreshTimer = setTimeout(() => {
      if (!dialog.open && !importing && !scanToken && isShelf() && !busyHall())
        refresh({ rescan: dirty }).catch(failure);
    }, 500);
}
chrome.runtime.onMessage.addListener((m) => {
  if (!m) return;
  if (m.event === "readingChanged") {
    queueSnapshot(m.rootId, 1200);
    if (m.rootId === rootId) tryRefresh();
  }
  if (m.event === "folderUnlinked") {
    localStorage.removeItem("dowlit-import:" + m.rootId);
    clearTimeout(snapshotTimers.get(m.rootId));
    snapshotTimers.delete(m.rootId);
    sqlStatus.delete(m.rootId);
    if (m.rootId === rootId) {
      if (dialog.open) close();
      refresh().catch(failure);
    } else if (activeDialog === "folders") syncFolderDialog().catch(failure);
    return;
  }
  if (m.event === "stateChanged") {
    clearTimeout(monitorTimer);
    monitorTimer = setTimeout(() => updateCloud().catch(failure), 800);
  }
});
const channel = new BroadcastChannel("dowlit-player");
channel.onmessage = ({ data }) => {
  if (data.event === "progressChanged") queueSnapshot(data.rootId);
  if (data.event === "catalogChanged") {
    queueSnapshot(data.rootId, 900);
    if (data.rootId === rootId && !scanToken) tryRefresh();
  }
};
let resizeFrame;
new ResizeObserver(() => {
  clearTimeout(resizeFrame);
  if (section === "cabinet") resizeFrame = setTimeout(render, 80);
}).observe($(".stage"));
function paintProfile() {
  const node = $(".prefs .profile-status");
  if (node)
    node.textContent = portable.portable ? profileStatus(prefsRoot) : "";
}
window.addEventListener("dowlit-profile-status", paintProfile);
window.addEventListener("dowlit-restored", () => {
  const saved = localStorage.getItem("cabinet-view");
  if (Object.hasOwn(modes, saved)) layout = saved;
  if (localStorage.getItem(viewKey)) {
    homeView = preferredView();
    if (isShelf() && section !== homeView) show(homeView);
  }
  render();
  updateCloud().catch(failure);
});
initPlayer();
startLocalProcessing();
route();
starting = false;
refresh({ rescan: true }).catch(failure);
updateCloud().catch(failure);

watchProfiles();
