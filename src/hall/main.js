import { bundledArt, attachArt } from "./jackets.js";
import { arrange, authorsOf, bookShelves, seriesOf, key } from "./arrange.js";
import { indexBooks, attachSearch } from "./search.js";
import { parseCatalog, preferredFormats } from "./catalog.js";
import { attachDeck } from "./phonograph.js";
import { createRoom } from "./room.js";
import {
  readRenderer,
  rendererField,
  watchRenderer,
} from "./render-settings.js";
import { library as demo, coverUrl, clearLocalCovers } from "./library.js";
import { themes } from "./craft.js";
import { createPlayer, scanFiles } from "./listen.js";
import { openReader } from "./read.js";
import { icon } from "../cabinet-icons.js";

const $ = (selector) => document.querySelector(selector);
const body = document.body,
  sheet = $("#sheet"),
  content = $("#content"),
  hint = $("#hint"),
  catalog = $("#catalog"),
  tools = $("#tools");
const icons = {
  Artwork:
    '<rect x="3" y="3" width="18" height="18" rx="2.5"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5.3-5.3a1.6 1.6 0 0 0-2.3 0L3.6 19.5"/>',
  Less: '<path d="M5 12h14"/>',
  Aim: '<path d="M9 4H4v5m11-5h5v5M4 15v5h5m6 0h5v-5"/><circle cx="12" cy="12" r="3.6"/>',
  Prev: '<path d="m15 5-7 7 7 7"/>',
  Next: '<path d="m9 5 7 7-7 7"/>',
  Back: '<path d="M3 5v6h6M3.5 10a9 9 0 1 1 1.65 8"/><text x="12.6" y="16.6">10</text>',
  Forward:
    '<path d="M21 5v6h-6m5.5-1a9 9 0 1 0-1.65 8"/><text x="11.4" y="16.6">10</text>',
  Sound: '<path d="M3 9v6h4l5 4V5L7 9zm13-.5c2 2 2 5 0 7m3-10c4 4 4 9 0 13"/>',
  Help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.6 2.6 0 1 1 4.4 2c-1.2.9-1.9 1.1-1.9 2.5M12 17v-.3"/>',
  Mute: '<path d="M3 9v6h4l5 4V5L7 9zm13 .5 5 5m-5 0 5-5"/>',
};
const glyph = (name) =>
  icons[name]
    ? '<svg class="lucide" viewBox="0 0 24 24" aria-hidden="true" stroke-linecap="round" stroke-linejoin="round" fill="none" stroke="currentColor">' +
      icons[name] +
      "</svg>"
    : icon(name);
const esc = (t) =>
  String(t ?? "").replace(
    /[&<>"']/g,
    (a) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        a
      ],
  );
const button = (action, name, title, html = "", cls = "") =>
  '<button type="button" data-act="' +
  action +
  '" class="' +
  cls +
  '" title="' +
  esc(title) +
  '" aria-label="' +
  esc(title) +
  '">' +
  glyph(name) +
  html +
  "</button>";
const action = (n, scope = document) =>
  scope.querySelector('[data-act="' + n + '"]');
const clock = (s) => {
  const t = Math.max(0, Math.floor(s || 0));
  return (
    (t >= 3600 ? Math.floor(t / 3600) + ":" : "") +
    [Math.floor(t / 60) % 60, t % 60]
      .map((n) => String(n).padStart(2, "0"))
      .join(":")
  );
};
const label = (el, text) => {
  el.title = text;
  el.setAttribute("aria-label", text);
};
const readPref = (k) => {
  try {
    return localStorage.getItem("dowlit.gallery.v1." + k);
  } catch {}
};
const remember = (k, v) => {
  try {
    const key = "dowlit.gallery.v1." + k;
    localStorage.setItem(key, v);
    window.dispatchEvent(
      new CustomEvent("dowlit-ui-change", { detail: { key } }),
    );
  } catch {}
};
const artData = document.getElementById("my-covers");
const pictures = bundledArt(artData?.textContent);
artData?.remove();
let illustrated = readPref("covers") !== "type";
const personalData = document.getElementById("my-catalog");
const personal = personalData ? parseCatalog(personalData.textContent) : null;
const shell =
  window !== parent && location.protocol === "chrome-extension:"
    ? parent.dowlitShell
    : null;
const embeddedHall = !!shell;
body.classList.toggle("embedded", embeddedHall);
let connected, connectionError;
if (location.protocol === "chrome-extension:" && location.hash === "#cabinet") {
  try {
    const { openCabinet } = await import("../hall-cabinet.js");
    const snapshot = shell?.hallSnapshot();
    connected = await openCabinet({
      // Clone the handle into the frame so File objects belong to this realm.
      snapshot: snapshot && {
        ...snapshot,
        root: structuredClone(snapshot.root),
      },
      onProgress: (done, total) => {
        $("#loading").textContent =
          "Открываем книги · " + done + " из " + total;
      },
    });
  } catch {
    connectionError =
      "Папка недоступна. Проверьте доступ в кабинете или откройте её через «Мои файлы». Сейчас показаны примеры.";
  }
}
if (shell && location.hash === "#cabinet" && !connected?.library) {
  shell.hallUnavailable(
    connectionError
      ? "Не удалось прочитать папку"
      : "В папке нет доступных книг",
  );
}
const library = { ...(connected?.library || personal || demo) };
let all = [...library.text, ...library.audio];
attachArt(all, pictures);
// A local image can be present but undecodable. Fall back in the search
// list and the detail card as well as on the 3D shelf.
document.addEventListener(
  "error",
  (event) => {
    const image = event.target;
    if (!(image instanceof HTMLImageElement) || !image.src.startsWith("blob:"))
      return;
    const book = all.find((b) => b.id === image.dataset.cover);
    if (book) image.src = coverUrl(book, true);
  },
  true,
);
let room,
  view = "audio",
  theme = Object.hasOwn(themes, readPref("theme"))
    ? readPref("theme")
    : "walnut",
  noticeTimer,
  folderName = connected?.name || (personal ? "Мой Литрес" : ""),
  fallback = false,
  importing = false;
let active = connected
    ? lastListened(library.audio)
    : personal
      ? null
      : demo.audio.find((b) => b.id === readPref("demo")) || demo.audio[0],
  selected,
  previousSearch = null;
let player;
let scope = personal ? "litres" : "demo",
  rules,
  plan,
  findBooks;
function regroup(reset = false, book) {
  if (reset) {
    scope = all[0]?.online
      ? "litres"
      : all[0]?.demo
        ? "demo"
        : "folder." + (library.rootId || folderName);
    let pref;
    try {
      pref = JSON.parse(readPref("rules." + scope));
    } catch {}
    rules = {
      threshold: [3, 4, 5, 6].includes(pref?.threshold) ? pref.threshold : 4,
      books: bookShelves(all, pref?.books),
      series: {
        ...(pref?.series ??
          (scope === "litres" && personal
            ? JSON.parse(personalData.textContent).shelves
            : {})),
      },
    };
  } else remember("rules." + scope, JSON.stringify(rules));
  const preferredAudio = scope === "litres" && personalData?.dataset.start;
  plan = arrange(library, { ...rules, preferredAudio });
  findBooks = indexBooks(all, plan.placements);
  finder.reset();
  navigatorCount = 0;
  if (!reset) {
    room?.reload(plan.placements.get(book)?.index);
    navigation(book?.kind || (library.audio.length ? "audio" : "text"), false);
  }
}
function notice(text) {
  const box = $("#toast");
  box.textContent = text;
  box.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => (box.hidden = true), 3000);
}
function showHint(d, e) {
  hint.hidden = true;
  if (
    !d ||
    sheet.open ||
    $(".finder.expanded") ||
    body.classList.contains("cinema")
  )
    return;
  if (d.deck) {
    hint.dataset.key = "deck";
    hint.textContent = active
      ? "Открыть проигрыватель"
      : library.rootId
        ? "Выбрать аудиокнигу"
        : "Проигрыватель · Демо";
    hint.hidden = false;
    hint.style.left = Math.min(innerWidth - 215, e.clientX + 14) + "px";
    hint.style.top = Math.min(innerHeight - 85, e.clientY + 16) + "px";
    return;
  }
  const b = d.book;
  if (!b) return;
  if (hint.dataset.key !== b.id) {
    hint.dataset.key = b.id;
    hint.innerHTML =
      "<b>" +
      esc(b.title) +
      "</b>" +
      (b.author || b.reader
        ? "<small>" +
          esc(
            [b.author, b.reader && "Читает " + b.reader]
              .filter(Boolean)
              .join(" · "),
          ) +
          "</small>"
        : "") +
      "<i>" +
      icon(b.kind === "audio" ? "Headphones" : "BookOpen") +
      (b.unknown
        ? "Тип не указан"
        : b.podcast
          ? "Подкаст"
          : b.kind === "audio"
            ? "Аудиокнига"
            : "Текст") +
      (b.online ? " · Литрес" : "") +
      "</i>";
  }
  hint.hidden = false;
  hint.style.left =
    Math.min(innerWidth - hint.offsetWidth - 10, e.clientX + 15) + "px";
  hint.style.top =
    (e.clientY + hint.offsetHeight + 28 > innerHeight
      ? e.clientY - hint.offsetHeight - 12
      : e.clientY + 18) + "px";
}
const logo =
  '<svg viewBox="0 0 40 36" aria-hidden="true" width="36" height="33"><g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M20 31C15 27 10 26 2 26V7l4 1m14 23c5-4 10-5 18-5V7l-4 1M20 31V10C16 5 11 3 7 3v19c5 1 9 3 13 9Zm0 0V10c4-5 9-7 13-7v19c-5 1-9 3-13 9Z"/><path d="M24 21V11l5-3v10l-2.5-1Z" fill="currentColor" stroke-width=".7"/></g></svg>';
$("#top").innerHTML =
  '<div class="left">' +
  button(
    "about",
    "",
    "О библиотеке и управлении",
    logo + "<span>Dowlit</span>",
    "brand",
  ) +
  "<i></i>" +
  button(
    "folder",
    "FolderOpen",
    "Открыть папку или файлы",
    '<span id="folder-name">Мои файлы</span>' + icon("ChevronDown"),
    "directory",
  ) +
  "</div>" +
  '<nav aria-label="Вид библиотеки">' +
  [
    ["home", "", "Весь зал"],
    ["text", "", "Книги"],
    ["audio", "", "Аудиокниги"],
  ]
    .map(([id, g, t]) => button("view:" + id, g, t, "<span>" + t + "</span>"))
    .join("") +
  button("shelves", "", "Именные полки", "<span>Полки</span>") +
  "</nav>" +
  '<div class="right">' +
  '<div class="finder" role="search"><div class="find">' +
  button("search", "Search", "Поиск по библиотеке · ⌘ K") +
  '<input type="search" role="combobox" aria-label="Поиск по библиотеке" placeholder="Поиск" autocomplete="off" spellcheck="false" aria-autocomplete="list" aria-expanded="false" aria-controls="results">' +
  '<kbd aria-hidden="true">⌘ K</kbd><button type="button" class="clear-query" hidden aria-label="Очистить поиск">' +
  icon("X") +
  "</button></div>" +
  '<div class="suggestions" hidden><div class="search-head"><span role="status"></span><span class="search-tip">↑ ↓ &nbsp; Выбрать &nbsp; ↵ &nbsp; <span id="hit-action"></span></span></div>' +
  '<div id="results" role="listbox" aria-label="Результаты поиска"></div>' +
  '<p class="no-matches">Попробуйте другое название, автора, чтеца или серию.</p></div></div>' +
  button(
    "themes",
    "Settings",
    "Настройки зала",
    "<span>Настройки</span>" + icon("ChevronDown"),
  ) +
  "<i></i>" +
  button("screen", "Maximize", "Во весь экран · F") +
  button("about", "Help", "Управление и подсказки", "", "question") +
  "</div>";
action("close").innerHTML = icon("X");
if (folderName) $("#folder-name").textContent = folderName;
if (shell) {
  const folder = action("folder");
  if (library.rootId) {
    folder.hidden = true;
    const count = document.createElement("span");
    count.className = "hall-count";
    count.textContent =
      "Книги · " +
      library.text.length +
      "   /   Аудио · " +
      library.audio.length;
    $(".left").append(count);
  } else {
    label(folder, "Выбрать папку библиотеки");
    $("#folder-name").textContent = "Выбрать папку";
    $(".left").insertAdjacentHTML(
      "afterbegin",
      '<span class="hall-count">Демо</span>',
    );
  }
}
function showTheme(next) {
  theme = next;
  remember("theme", next);
  body.dataset.theme = next;
  const t = themes[next],
    sw = action("themes");
  sw.title = "Настройки зала · " + t.name;
  sw.style.setProperty("--wood", t.wood);
  sw.style.setProperty("--clay", t.clay);
  room?.switchTheme(next);
}
showTheme(theme);

// A shelf is not a playback request. Resume only a recording actually heard.
function lastListened(books) {
  let current = null,
    latest = 0;
  for (const book of books) {
    for (const variant of book.variants || [book]) {
      if (isMP3(book) && !isMP3(variant)) continue;
      try {
        const item = JSON.parse(
          localStorage.getItem("dowlit.room3d.v1.audio." + variant.id),
        );
        const at = item?.history?.[0]?.at;
        if (at > latest && !item.complete) {
          latest = at;
          current = variant;
        }
      } catch {}
    }
  }
  return current;
}
function chooseAudio() {
  if (!library.audio.length) return chooseFolder();
  modal(
    "Выберите аудиокнигу",
    library.audio
      .map((book, i) =>
        row(
          "select:" + (library.text.length + i),
          "Headphones",
          book.title,
          book.author,
        ),
      )
      .join(""),
  );
}
function buildPlayer() {
  const panel = $("#console");
  if (!active && all[0]?.online) {
    panel.innerHTML =
      '<div class="empty online">' +
      button(
        "try-deck",
        "",
        "Посмотреть проигрыватель с демонстрационной записью",
        '<i class="vinyl"></i>',
      ) +
      "<span><b>Литрес · " +
      all.length +
      "</b>Только каталог</span>" +
      button(
        "try-track",
        "Play",
        "Включить демонстрационную запись",
        "<span>Демо плеера</span>",
      ) +
      button(
        "pick-root",
        "FolderOpen",
        "Подключить файлы к проигрывателю",
        "<span>Открыть папку</span>",
      ) +
      "</div>";
    return;
  }
  if (!active && library.audio.length) {
    panel.innerHTML =
      '<div class="empty">' +
      button(
        "choose-audio",
        "Headphones",
        "Выбрать аудиокнигу",
        "Выбрать аудиокнигу",
      ) +
      "</div>";
    return;
  }
  if (!active) {
    panel.innerHTML =
      '<div class="empty">' +
      icon("Disc3") +
      "<span>На полках только книги</span>" +
      button("folder", "FolderOpen", "Открыть аудиокнигу", "Добавить аудио") +
      "</div>";
    return;
  }
  panel.innerHTML =
    '<div class="player">' +
    button("deck", "", "Открыть проигрыватель", '<i class="vinyl"></i>') +
    '<div class="now">' +
    button("timer", "Timer", "Таймер сна") +
    '<button data-act="now" class="info"><b></b><span></span></button>' +
    button("mark", "Bookmark", "Добавить закладку · B") +
    "</div>" +
    '<div class="time"><time id="elapsed"></time><input aria-label="Позиция в главе" type="range" id="seek" min="0" max="10000" value="0"><time id="total"></time></div>' +
    '<div class="transport">' +
    button("chapters", "ListMusic", "Главы, закладки и история") +
    button("rate", "", "Скорость воспроизведения") +
    button("back", "Back", "Назад на 10 с · ←") +
    button("play", "Play", "Слушать · Пробел", "", "gold") +
    button("ahead", "Forward", "Вперёд на 10 с · →") +
    button("volume", "Sound", "Громкость") +
    button("more", "Ellipsis", "Дополнительные настройки") +
    "</div></div>";
  $("#seek").oninput = (e) =>
    player.seek((player.state().duration * Number(e.target.value)) / 10000);
}
function setIcon(el, g) {
  if (el.dataset.glyph !== g) {
    el.dataset.glyph = g;
    el.innerHTML = glyph(g);
  }
}
function update(st) {
  if (!active || !$("#seek")) return;
  room?.wake();
  const title = action("now");
  title.querySelector("b").textContent = active.title;
  title.querySelector("span").textContent = [
    active.author,
    active.demo
      ? "Демо"
      : active.tracks.length > 1
        ? "Глава " + (st.track + 1) + " из " + active.tracks.length
        : "Аудиокнига",
  ]
    .filter(Boolean)
    .join("  ·  ");
  title.title =
    active.title + " · " + (active.author || "Открыть проигрыватель");
  $("#console").classList.toggle("playing", st.playing);
  $("#elapsed").textContent = clock(st.time);
  $("#total").textContent = clock(st.duration);
  const seek = $("#seek");
  seek.value = st.progress * 10000;
  seek.style.setProperty("--pos", st.progress * 100 + "%");
  seek.setAttribute(
    "aria-valuetext",
    clock(st.time) + " из " + clock(st.duration),
  );
  seek.disabled = !st.duration;
  const play = action("play"),
    mark = action("mark"),
    timer = action("timer");
  setIcon(play, st.playing ? "Pause" : "Play");
  label(play, (st.playing ? "Пауза" : "Слушать") + " · Пробел");
  const marked = st.marks.some(
    (m) => m.track === st.track && Math.abs(m.time - st.time) < 2,
  );
  mark.setAttribute("aria-pressed", String(marked));
  label(mark, (marked ? "Удалить закладку" : "Добавить закладку") + " · B");
  timer.setAttribute("aria-pressed", String(!!st.timer));
  label(
    timer,
    st.timer === -1
      ? "До конца главы"
      : st.timer
        ? "Осталось " + clock(st.timer)
        : "Таймер сна",
  );
  action("rate").textContent = String(st.rate).replace(".", ",") + "×";
  setIcon(action("volume"), st.volume > 0 ? "Sound" : "Mute");
}
let navigatorCount = 0;
function placeHud(index, total, depth, kind, name, maxDepth, shelf) {
  if (fallback || !$("#aisle")) return;
  const meter = $("#aisle");
  const pad = (n) => String(n).padStart(2, "0");
  $("#place").textContent = shelf
    ? "Шкаф " + (index + 1) + " · Полка " + shelf
    : name || "Шкаф " + pad(index + 1) + " / " + pad(total);
  $("#place").title =
    (name ? name + " · " : "") + "Шкаф " + (index + 1) + " из " + total;
  const totalSteps = Math.min(17, total);
  if (navigatorCount !== total) {
    navigatorCount = total;
    meter.innerHTML = Array.from({ length: totalSteps }, (_, j) => {
      const i = Math.round((j * (total - 1)) / Math.max(1, totalSteps - 1));
      return button("case:" + i, "", "Шкаф " + (i + 1), "<i></i>");
    }).join("");
  }
  const column = Math.round(
    (index * (totalSteps - 1)) / Math.max(1, total - 1),
  );
  [...meter.children].forEach((b, j) =>
    b.setAttribute("aria-current", String(column === j)),
  );
  action("prev").disabled = index === 0;
  action("next").disabled = index >= total - 1;
  action("closer").disabled = depth < 0.7;
  action("farther").disabled = depth >= maxDepth - 0.01;
  body.classList.toggle("closeup", depth < 1.88);
}
function coverControl() {
  const btn = action("covers");
  if (!btn) return;
  btn.hidden = !all.some((b) => b.cover);
  btn.setAttribute("aria-pressed", String(illustrated));
  btn.title =
    (illustrated ? "Показать крупные названия" : "Показать обложки") + " · C";
}
function changeCovers() {
  if (fallback || !room || !all.some((b) => b.cover)) return;
  illustrated = !illustrated;
  remember("covers", illustrated ? "art" : "type");
  coverControl();
  room.changeCovers();
}
function buildTools() {
  navigatorCount = 0;
  tools.innerHTML =
    '<div class="wayfinder">' +
    button("prev", "Prev", "Предыдущий шкаф") +
    '<div><button id="place" data-act="cases">Шкафы</button><div id="aisle"></div></div>' +
    button("next", "Next", "Следующий шкаф") +
    '</div><div class="zoom">' +
    button(
      "covers",
      "Artwork",
      "Обложки на полках · C",
      "<span>Обложки</span>",
    ) +
    button("farther", "Less", "Отойти · −") +
    button("reset", "Aim", "Вернуться к общему виду · 0") +
    button("closer", "Plus", "Приблизиться · +") +
    "</div>";
}
function navigation(next, move = true) {
  view = next;
  body.dataset.view = view;
  for (const k of ["home", "text", "audio"]) {
    const control = action("view:" + k);
    control.setAttribute("aria-pressed", String(k === next));
    control.disabled = k !== "home" && !library[k].length;
  }
  if (fallback) {
    showCatalog();
    return;
  }
  if (!$("#aisle")) buildTools();
  coverControl();
  if (move) room?.changeView(next);
}
function cabinetList() {
  modal(
    "Все шкафы",
    room
      .sections()
      .map(({ kind, count, name }, i) =>
        row(
          "case:" + i,
          kind === "audio" ? "Disc3" : "LibraryBig",
          name || "Шкаф " + (i + 1),
          (kind === "audio" ? "Аудиокниги" : "Книги") + " · " + count,
        ),
      )
      .join(""),
  );
}
let destroyDeck;
function undock() {
  if (destroyDeck) {
    destroyDeck();
    destroyDeck = null;
  }
  if (sheet.contains($("#console"))) $("#room").append($("#console"));
}
sheet.addEventListener("close", () => {
  if (!sheet.open) {
    undock();
    room?.wake();
  }
});
async function phonograph() {
  if (!active) return;
  modal(
    "Проигрыватель",
    '<canvas id="turntable" aria-label="Игла перематывает, ручка меняет громкость, диск запускает и останавливает запись"></canvas>',
    "player",
  );
  content.append($("#console"));
  const c = $("#turntable");
  if (fallback) {
    c.hidden = true;
    return;
  }
  const clean = await attachDeck(c, player, active);
  if (!sheet.open || c !== $("#turntable")) clean?.();
  else destroyDeck = clean;
}
function switchBook(book, play = true) {
  const same = active?.id === book.id;
  active = book;
  if (book.demo) remember("demo", book.id);
  if (!same) {
    if (!$("#seek")) buildPlayer();
    player.load(book, play);
  } else if (play) player.play();
  sheet.close();
  room?.wake();
}
function modal(title, html, type = "") {
  finder.close();
  undock();
  hint.hidden = true;
  $("#toast").hidden = true;
  $("#sheet-title").textContent = title;
  sheet.classList.remove("enlarged");
  sheet.dataset.type = type;
  content.innerHTML = html;
  content.scrollTop = 0;
  if (!sheet.open) sheet.showModal();
  if (sheet.dataset.type !== "player") room?.wake();
}
function isMP3(book) {
  return book.kind === "audio" && /^MP3\b/i.test(book.format);
}
function preferredVariant(book) {
  if (!book.variants?.length) return book;
  if (isMP3(book)) return book.variants[0];
  const id = readPref("variant." + book.id);
  return book.variants.find((v) => v.id === id) || book.variants[0];
}
function variantLabel(book) {
  const count = book.tracks?.length || 0;
  const bytes =
    book.file?.size ||
    book.tracks?.reduce((sum, track) => sum + (track.src?.size || 0), 0);
  const parts = [book.format];
  if (count > 1) parts.push("дорожек " + count);
  if (bytes) {
    const unit = bytes >= 1024 ** 2 ? 2 : bytes >= 1024 ? 1 : 0;
    parts.push(
      (bytes / 1024 ** unit).toLocaleString("ru", {
        maximumFractionDigits: 1,
      }) +
        " " +
        ["Б", "КБ", "МБ"][unit],
    );
  }
  return parts.join(" · ");
}
function listenLabel(book) {
  return book.id === active?.id && player.state().playing
    ? "К прослушиванию"
    : "Слушать";
}
function card(book, fromSearch = false) {
  selected = book;
  if (!fromSearch) previousSearch = null;
  const music = book.kind === "audio";
  const catalogAudio = book.online && music;
  const picked = preferredVariant(book);
  const multiple = !book.online && book.variants?.length > 1;
  const placement = plan.placements.get(book);
  const detail = book.online
    ? (book.unknown
        ? "Тип не указан"
        : book.podcast
          ? "Подкаст"
          : music
            ? "Аудиокнига"
            : "Текст") + " · Только каталог Литрес"
    : book.format
      ? variantLabel(book)
      : music
        ? book.demo
          ? "Демо · музыкальная миниатюра"
          : book.tracks.length > 1
            ? "Глав в книге · " + book.tracks.length
            : "Аудиокнига"
        : book.demo
          ? "Короткий рассказ"
          : book.file.name.split(".").at(-1).toUpperCase();
  const image =
    '<img class="' +
    (music ? "lp" : "paper") +
    '" src="' +
    esc(coverUrl(book)) +
    '" data-cover="' +
    esc(book.id) +
    '" alt="">';
  const art = book.cover
    ? button("enlarge", "", "Увеличить обложку", image, "cover-preview")
    : image;
  const actionLabel = book.online
    ? book.path
      ? "На Литрес"
      : "Найти на Литрес"
    : music
      ? listenLabel(picked)
      : "Читать";
  const openButton = book.exportOnly
    ? ""
    : button(
        "open",
        book.online ? "ArrowUpRight" : music ? "Play" : "BookOpen",
        actionLabel,
        actionLabel,
        catalogAudio ? "litres-link" : "primary",
      );
  const locateButtons =
    (!fallback ? button("find-on-wall", "Aim", "Показать на полке") : "") +
    (fromSearch ? button("search-back", "ArrowLeft", "Назад к поиску") : "");
  const sendButton =
    library.rootId && embeddedHall && parent.dowlitShell?.sendHallBook
      ? button("send-book", "Send", "На устройство", "На устройство")
      : "";
  const assignButton = button(
    "assign",
    "LibraryBig",
    "Выбрать полку",
    esc(placement?.name || placement?.rowLabel?.name || "На полку…"),
    "choose-shelf",
  );
  const actions = catalogAudio
    ? '<div class="audio-source">' +
      glyph("Headphones") +
      "Аудиофайлы не подключены</div>" +
      '<div class="actions audio-actions">' +
      button(
        "pick-root",
        "FolderOpen",
        "Открыть папку с аудиокнигами",
        "Открыть папку",
        "primary",
      ) +
      openButton +
      '</div><div class="actions book-tools">' +
      locateButtons +
      assignButton +
      "</div>"
    : sendButton
      ? '<div class="actions book-open">' +
        openButton +
        sendButton +
        (shell.hasSupplement(book.id)
          ? button(
              "supplement",
              "BookOpen",
              "Открыть приложение к книге",
              "Приложение",
            )
          : "") +
        '</div><div class="actions book-tools">' +
        locateButtons +
        assignButton +
        "</div>"
      : '<div class="actions">' +
        openButton +
        locateButtons +
        "</div>" +
        assignButton;
  modal(
    music ? "Аудиокнига" : "Книга",
    '<div class="book">' +
      art +
      "<div><h3>" +
      esc(book.title) +
      "</h3><p>" +
      esc(book.author || "") +
      (book.reader ? "<br>Читает " + esc(book.reader) : "") +
      "</p>" +
      (multiple ? "" : "<small>" + esc(detail) + "</small>") +
      metadataPanel(book, picked) +
      (book.adapted
        ? '<p class="note">Короткая история по мотивам произведения.</p>'
        : "") +
      actions +
      "</div></div>",
    "card",
  );
  if (multiple && music) {
    const select = $("#variant");
    select.onchange = () => {
      const variant = book.variants[Number(select.value)];
      const open = action("open", sheet);
      const title = listenLabel(variant);
      label(open, title);
      open.lastChild.textContent = title;
      $(".recording summary").textContent = "Запись · " + variant.format;
    };
  }
}
function chooseFolder() {
  if (shell) {
    if (sheet.open) sheet.close();
    return shell.hallAction(library.rootId ? "roots" : "pick");
  }
  modal(
    "Мои файлы",
    "<p>Выберите папку на компьютере или перетащите файлы на полки.</p>" +
      row(
        "pick-root",
        "FolderOpen",
        "Открыть папку",
        "Аудиофайлы одной папки станут главами книги",
      ) +
      row(
        "pick-files",
        "FileText",
        "Выбрать файлы",
        "MP3, M4A, M4B, FLAC, EPUB, FB2, PDF, TXT и другие. Несколько аудиофайлов откроются как одна книга.",
      ) +
      row(
        "pick-catalog",
        "LibraryBig",
        "Каталог Литрес",
        "Открыть список книг из файла JSON без загрузки книг",
      ) +
      (personal && scope !== "litres"
        ? row(
            "personal",
            "LibraryBig",
            "Вернуть мой Литрес",
            "Мой личный каталог",
          )
        : "") +
      (folderName
        ? row(
            "demo",
            "LibraryBig",
            "Вернуть демобиблиотеку",
            "Книги и пластинки из примера",
          )
        : "") +
      '<p class="note">Вкладка читает файлы локально и не меняет их. При следующем открытии выберите папку снова.</p>',
    "folder",
  );
}
function row(act, g, title, sub = "", on = false) {
  return (
    '<button class="row" data-act="' +
    act +
    '">' +
    icon(g) +
    "<span><b>" +
    esc(title) +
    "</b>" +
    (sub ? "<small>" + esc(sub) + "</small>" : "") +
    "</span>" +
    icon(on ? "Check" : "ChevronRight") +
    "</button>"
  );
}
function interiors() {
  modal(
    "Настройки зала",
    rendererField() +
      '<div class="lighting-title">Освещение</div>' +
      Object.entries(themes)
        .map(
          ([id, t]) =>
            '<button class="row finish" data-act="theme:' +
            id +
            '" aria-pressed="' +
            (id === theme) +
            '" style="--wood:' +
            t.wood +
            ";--clay:" +
            t.clay +
            '"><i class="swatch"></i><span><b>' +
            t.name +
            "</b><small>" +
            t.sub +
            "</small></span>" +
            icon(theme === id ? "Check" : "ChevronRight") +
            "</button>",
        )
        .join(""),
    "themes",
  );
  showGraphicsStatus();
}
function resultMarkup(b) {
  const type = b.unknown
    ? "Литрес"
    : b.podcast
      ? "Подкаст"
      : b.kind === "audio"
        ? "Аудио"
        : "Текст";
  const byline = [b.author, b.reader && "Читает " + b.reader]
    .filter(Boolean)
    .join(" · ");
  return (
    '<img loading="lazy" class="' +
    b.kind +
    '" src="' +
    esc(coverUrl(b)) +
    '" data-cover="' +
    esc(b.id) +
    '" alt=""><span><b>' +
    esc(b.title) +
    "</b><small>" +
    esc(byline) +
    "</small></span><em>" +
    icon(b.kind === "audio" ? "Headphones" : "BookOpen") +
    type +
    "</em>"
  );
}

function fillResults(element, term, kind = "home") {
  let count = 0,
    page = 0;
  const matches = findBooks(term, kind);
  element.innerHTML = "";
  element.scrollTop = 0;
  function append() {
    const group = matches.slice(page * 60, ++page * 60);
    for (const { b, i } of group) {
      element.insertAdjacentHTML(
        "beforeend",
        '<button data-act="select:' +
          i +
          '" class="result">' +
          resultMarkup(b) +
          "</button>",
      );
      count++;
    }
    if (!count)
      element.innerHTML = '<p class="note">Здесь пока нет подходящих книг.</p>';
    if (count < matches.length) {
      const more = document.createElement("button");
      more.className = "primary";
      more.textContent = "Показать ещё";
      more.onclick = () => {
        more.remove();
        append();
      };
      element.append(more);
    }
  }
  append();
}
const finder = attachSearch($(".finder"), {
  matches: (term) => findBooks(term),
  render: resultMarkup,
  onOpen() {
    body.classList.remove("cinema");
    hint.hidden = true;
    $("#toast").hidden = true;
    $("#hit-action").textContent = fallback ? "Открыть" : "К полке";
  },
  choose(book, term) {
    if (!room || fallback) {
      previousSearch = term;
      card(book, true);
      return;
    }
    navigation(book.kind, false);
    room.pin(book);
  },
});
function search(term) {
  if (sheet.open) sheet.close();
  finder.open(term);
}
function showCatalog() {
  catalog.hidden = false;
  fillResults(catalog, "", view);
}
function about() {
  modal(
    "Библиотечный зал",
    "<p>Проведите двумя пальцами по трекпаду или прокрутите колесо, чтобы идти вдоль стены. Разведите пальцы над книгой, чтобы приблизиться. Вблизи полок можно двигаться и вверх-вниз.</p>" +
      "<p>Начните вводить название, автора, чтеца или серию в поле поиска. Выберите результат мышью или стрелками и клавишей Enter. В зале книга будет отмечена на полке. Нажмите на неё или ещё раз Enter, чтобы открыть карточку.</p>" +
      "<p>В разделе «Полки» можно выбрать порог для авторов и собрать несколько серий вместе. Чтобы переместить одну книгу, откройте её карточку и нажмите на название полки.</p>" +
      "<p>Нажмите и потяните, чтобы осмотреться. Щелчок по книге открывает её карточку, по дереву — приближает шкаф. Нажмите на пластинку внизу, чтобы открыть плеер.</p>" +
      '<div class="keys">' +
      [
        ["Идти вперёд, вбок и назад", "W A S D"],
        ["Повернуться", "Q / E"],
        ["Ближе и дальше", "＋ / −"],
        ["Скрыть панели", "H"],
        ["Пуск и пауза", "Пробел"],
        ["Назад и вперёд на 10 секунд", "←  →"],
        ["Закладка", "B"],
        ["Найти книгу", "⌘ K / Ctrl K"],
        ["Во весь экран", "F"],
        ["Общий вид", "Esc"],
      ]
        .map(([n, k]) => "<div>" + n + "<kbd>" + k + "</kbd></div>")
        .join("") +
      "</div>" +
      '<p class="note">' +
      (fallback
        ? "Включён список книг. Для 3D-зала нужен WebGPU или WebGL 2. "
        : "") +
      (scope === "litres"
        ? "Каталог Литрес содержит описания книг. Для чтения и прослушивания откройте свою папку с файлами. "
        : "") +
      (library.rootId
        ? "Если есть MP3, плеер выбирает его первым. Остальные форматы доступны при отправке на устройство. "
        : "В демобиблиотеке собраны короткие рассказы и музыкальные миниатюры. ") +
      "Позиции и закладки зала хранятся отдельно от основного кабинета.</p>",
  );
}

let points = [];
function bookList(tab = "chapters") {
  const st = player.state();
  const tabs = [
    ["chapters", "Главы"],
    ["marks", "Закладки"],
    ["history", "История"],
  ];
  points =
    tab === "chapters"
      ? active.tracks.map((_, track) => ({ track, time: 0 }))
      : st[tab];
  const html = points
    .map(({ track, time, at }, i) => {
      const num = String(track + 1).padStart(2, "0");
      const entry =
        tab === "chapters"
          ? num + " · " + active.tracks[track].title
          : clock(time) + "  ·  " + active.tracks[track].title;
      return (
        '<div class="point">' +
        row(
          "point:" + i,
          tab === "chapters"
            ? "Music2"
            : tab === "history"
              ? "History"
              : "Bookmark",
          entry,
          at
            ? new Date(at).toLocaleString("ru-RU", {
                dateStyle: "short",
                timeStyle: "short",
              })
            : "",
          track === st.track && tab === "chapters",
        ) +
        (tab === "marks"
          ? button("remove:" + i, "X", "Удалить закладку")
          : "") +
        "</div>"
      );
    })
    .join("");
  modal(
    active.title,
    '<div class="tabs">' +
      tabs
        .map(
          ([k, l]) =>
            '<button aria-pressed="' +
            (k === tab) +
            '" data-act="' +
            k +
            '">' +
            l +
            "</button>",
        )
        .join("") +
      "</div>" +
      (html ||
        '<p class="note">' +
          (tab === "marks"
            ? "Нажмите B во время прослушивания, чтобы запомнить место."
            : "Здесь появятся ваши сеансы прослушивания.") +
          "</p>"),
    "tracks",
  );
}
function volume() {
  const percent = Math.round(player.state().volume * 100);
  modal(
    "Громкость",
    '<div class="range">' +
      glyph("Sound") +
      '<input type="range" min="0" max="100" value="' +
      percent +
      '" aria-label="Громкость"><output>' +
      percent +
      "%</output></div>",
  );
  $(".range input").oninput = (e) => {
    const n = e.target.value;
    player.setVolume(n / 100);
    $(".range output").textContent = n + "%";
  };
}
function timer() {
  const t = player.state().timer;
  modal(
    "Таймер сна",
    "<p>" +
      (t > 0
        ? "До паузы " + clock(t)
        : "Когда приостановить воспроизведение?") +
      "</p>" +
      [15, 30, 45, 60, -1, 0]
        .map((n) =>
          row(
            "minutes:" + n,
            n ? "Moon" : "Power",
            n === -1 ? "В конце главы" : n ? n + " мин" : "Выключить таймер",
            "",
            t === n,
          ),
        )
        .join(""),
  );
}
function rate() {
  modal(
    "Скорость воспроизведения",
    '<div class="rates">' +
      [0.5, 0.75, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3]
        .map(
          (n) =>
            '<button aria-pressed="' +
            (player.state().rate === n) +
            '" data-act="speed:' +
            n +
            '">' +
            String(n).replace(".", ",") +
            "×</button>",
        )
        .join("") +
      "</div>",
  );
}
function more() {
  const st = player.state();
  modal(
    "Проигрыватель",
    row(
      "chapters",
      "ListMusic",
      "Главы",
      "Текущая глава " + (st.track + 1) + " из " + active.tracks.length,
    ) +
      row("marks", "Bookmark", "Закладки", String(st.marks.length)) +
      row("history", "History", "История прослушивания") +
      row(
        "timer",
        "Timer",
        "Таймер сна",
        st.timer === -1
          ? "До конца главы"
          : st.timer
            ? clock(st.timer)
            : "Выключен",
      ) +
      row("volume", "Music2", "Громкость", Math.round(st.volume * 100) + "%") +
      row("rate", "Settings", "Скорость", st.rate + "×"),
  );
}
function toggleMark() {
  const before = player.state().marks.length;
  player.toggleMark();
  const after = player.state();
  if (after.marks.length !== before)
    notice(
      after.marks.length > before
        ? "Закладка добавлена · " + clock(after.time)
        : "Закладка удалена",
    );
}
function tryPlayer(play) {
  if (!active && library.rootId) return chooseAudio();
  if (!active) {
    active = demo.audio[0];
    buildPlayer();
    player.load(active, play);
    update(player.state());
  }
  if (!play) phonograph();
}
function togglePlay() {
  if (active) player.toggle();
  else if (library.rootId) chooseAudio();
  else if (scope === "litres") tryPlayer(false);
  else chooseFolder();
}
async function screen() {
  if (shell) return shell.hallAction("fullscreen");
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    notice("Откройте полноэкранный режим в меню браузера");
  }
}
document.addEventListener("fullscreenchange", () => {
  const el = action("screen");
  setIcon(el, document.fullscreenElement ? "Minimize" : "Maximize");
  label(
    el,
    document.fullscreenElement
      ? "Выйти из полноэкранного режима"
      : "Во весь экран · F",
  );
});
function replaceLibrary(data, name) {
  undock();
  player.destroy();
  clearLocalCovers();
  selected = null;
  points = [];
  content.replaceChildren();
  delete library.rootId;
  Object.assign(library, data);
  all = [...library.text, ...library.audio];
  attachArt(all, pictures);
  folderName = name;
  $("#folder-name").textContent = folderName || "Мои файлы";
  regroup(true);
  active = library.audio[0]?.online
    ? null
    : library.audio.find((b) => b.id === readPref("demo")) ||
      library.audio[0] ||
      null;
  initAudio();
  room?.reload();
  navigation(library.audio.length ? "audio" : "text", false);
  notice(
    "Книги · " +
      library.text.length +
      "     Аудиокниги · " +
      library.audio.length,
  );
}
async function importFiles(fileList) {
  const files = Array.from(fileList || []);
  if (importing) return;
  if (!files.length) {
    notice("В папке нет доступных файлов");
    return;
  }
  importing = true;
  if (sheet.open) sheet.close();
  notice("Расставляем книги…");
  try {
    if (files.length === 1 && /\.json$/i.test(files[0].name)) {
      try {
        if (files[0].size > 25 * 1024 * 1024)
          return notice("Каталог больше 25 МБ");
        const data = parseCatalog(await files[0].text());
        if (!data.audio.length && !data.text.length)
          return notice("Каталог пуст");
        replaceLibrary(data, "Мой Литрес");
      } catch (error) {
        notice(error.message);
      }
      return;
    }
    const data = await scanFiles(files);
    if (!data.audio.length && !data.text.length) {
      notice("В подборке нет поддерживаемых файлов");
      return;
    }
    replaceLibrary(
      data,
      (files[0].webkitRelativePath || files[0].relativePath)?.split("/")[0] ||
        "Мои файлы",
    );
  } catch (err) {
    console.warn("Не удалось прочитать файлы", err.name);
    notice("Не удалось открыть подборку. Проверьте доступ к файлам.");
  } finally {
    importing = false;
  }
}
for (const el of [$("#root-input"), $("#audio-input"), $("#catalog-input")])
  el.onchange = () => {
    importFiles(el.files);
    el.value = "";
  };
document.addEventListener("dragover", (e) => {
  if (e.dataTransfer.types.includes("Files")) e.preventDefault();
});
// Folder drags must drain every batch from the directory reader.
async function collect(files, entry, prefix = "") {
  const name = prefix + entry.name;
  if (entry.isFile) {
    const file = await new Promise((done, fail) => entry.file(done, fail));
    Object.defineProperty(file, "relativePath", { value: name });
    files.push(file);
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    for (;;) {
      const children = await new Promise((done, fail) =>
        reader.readEntries(done, fail),
      );
      if (!children.length) break;
      for (const child of children)
        if (!child.name.startsWith("."))
          await collect(files, child, name + "/");
    }
  }
}
document.addEventListener("drop", async (e) => {
  if (!e.dataTransfer.types.includes("Files")) return;
  e.preventDefault();
  if ($("#dl3-reader[open]")) return;
  if (shell) return shell.hallDrop(e.dataTransfer);
  const entries = [...e.dataTransfer.items]
    .map((i) => i.webkitGetAsEntry?.())
    .filter(Boolean);
  if (!entries.some((i) => i.isDirectory))
    return importFiles(e.dataTransfer.files);
  const files = [];
  try {
    notice("Читаем папку…");
    for (const entry of entries) await collect(files, entry);
    await importFiles(files);
  } catch {
    chooseFolder();
  }
});
const commands = {
  folder: chooseFolder,
  "try-deck": () => tryPlayer(false),
  "try-track": () => tryPlayer(true),
  "pick-catalog": () => $("#catalog-input").click(),
  personal() {
    sheet.close();
    replaceLibrary(personal, "Мой Литрес");
  },
  shelves: showShelves,
  assign: () => editShelf(selected),
  edits: () => editShelf(),
  cancelEdit: () =>
    selected && sheet.dataset.type === "assign"
      ? card(selected)
      : showShelves(),
  threshold(n) {
    rules.threshold = +n;
    regroup();
    showShelves();
  },
  browse(i) {
    const book = all[i];
    const { index, name, rowLabel } = plan.placements.get(book);
    if (fallback) return search(rowLabel?.name || name);
    sheet.close();
    navigation(book.kind, false);
    if (rowLabel || plan.units[index].parts) room.pin(book);
    else room.go(index);
  },
  "pick-root": () => (shell ? chooseFolder() : $("#root-input").click()),
  "choose-audio": chooseAudio,
  "pick-files": () => $("#audio-input").click(),
  demo() {
    sheet.close();
    replaceLibrary(demo, "");
  },
  themes: interiors,
  covers: changeCovers,
  theme(n) {
    sheet.close();
    showTheme(n);
  },
  view: (n) => navigation(n),
  about,
  screen,
  search: () => search(),
  "search-back": () => search(previousSearch),
  select(n) {
    card(all[n]);
  },
  supplement() {
    sheet.close();
    shell.showSupplement(selected.id);
  },
  "send-book"() {
    const picked =
      selected.variants?.[Number($("#variant")?.value || 0)] || selected;
    sheet.close();
    shell.sendHallBook(picked.id);
  },
  open() {
    if (selected.online) {
      window.open(
        new URL(
          selected.path || "/search/?q=" + encodeURIComponent(selected.title),
          "https://www.litres.ru/",
        ).href,
        "_blank",
        "noopener,noreferrer",
      );
      return;
    }
    const picked =
      selected.variants?.[Number($("#variant")?.value || 0)] || selected;
    if (selected.variants?.length > 1 && !isMP3(selected))
      remember("variant." + selected.id, picked.id);
    if (picked.kind === "audio") switchBook(picked);
    else {
      sheet.close();
      openReader(picked);
    }
  },
  close: () => sheet.close(),
  now: () =>
    sheet.dataset.type === "player" && sheet.open
      ? scope === "litres"
        ? more()
        : card(
            all.find((b) => b.variants?.some((v) => v.id === active.id)) ||
              active,
          )
      : phonograph(),
  deck: phonograph,
  enlarge() {
    const panel = content.querySelector(".cover-preview");
    const open = sheet.classList.toggle("enlarged");
    panel.setAttribute("aria-expanded", String(open));
    label(panel, open ? "Вернуться к карточке" : "Увеличить обложку");
  },
  "find-on-wall": () => {
    sheet.close();
    navigation(selected.kind, false);
    room?.pin(selected);
  },
  prev: () => room?.step(-1),
  next: () => room?.step(1),
  closer: () => room?.zoom(0.74),
  farther: () => room?.zoom(1 / 0.74),
  reset: () => navigation("home"),
  cases: cabinetList,
  case: (i) => {
    if (sheet.open) sheet.close();
    room?.go(Number(i));
  },
  more,
  chapters: () => bookList(),
  marks: () => bookList("marks"),
  history: () => bookList("history"),
  point(n) {
    const p = points[n];
    sheet.close();
    player.go(p.track, p.time);
    player.play();
  },
  remove(n) {
    player.removeMark(points[n].id);
    bookList("marks");
  },
  play: togglePlay,
  back: () => player.jump(-10),
  ahead: () => player.jump(10),
  mark: toggleMark,
  rate,
  volume,
  timer,
  minutes(n) {
    player.setTimer(+n);
    sheet.close();
    notice(
      +n === -1
        ? "Пауза в конце главы"
        : +n
          ? "Пауза через " + n + " мин"
          : "Таймер выключен",
    );
  },
  speed(n) {
    player.setRate(+n);
    sheet.close();
  },
};
document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-act]");
  if (!el || el.closest("#dl3-reader")) return;
  const [cmd, arg] = el.dataset.act.split(":");
  commands[cmd]?.(arg);
});
sheet.addEventListener("click", (e) => {
  if (e.target !== sheet) return;
  const r = sheet.getBoundingClientRect();
  if (
    e.clientX < r.left ||
    e.clientX > r.right ||
    e.clientY < r.top ||
    e.clientY > r.bottom
  )
    sheet.close();
});
document.addEventListener("keydown", (e) => {
  if (
    e.code === "Escape" &&
    sheet.open &&
    sheet.classList.contains("enlarged")
  ) {
    e.preventDefault();
    commands.enlarge();
    return;
  }
  if (
    sheet.open &&
    sheet.dataset.type === "player" &&
    !e.target.matches("input")
  ) {
    const command = {
      Space: togglePlay,
      ArrowLeft: commands.back,
      ArrowRight: commands.ahead,
      KeyB: toggleMark,
    }[e.code];
    if (command) {
      e.preventDefault();
      command();
    }
    return;
  }
  if (e.defaultPrevented || e.isComposing || e.altKey || $("dialog[open]"))
    return;
  if (e.metaKey || e.ctrlKey) {
    if (e.code === "KeyK") {
      e.preventDefault();
      search();
    }
    return;
  }
  if (e.target.closest(".finder")) {
    if (e.key === "Escape") finder.close();
    return;
  }
  if (e.target.matches("input") && e.code.startsWith("Arrow")) return;
  if (
    e.code === "Space" &&
    e.target.closest("button") &&
    e.target.matches(":focus-visible") &&
    e.target !== action("play") &&
    e.target !== $("#found-book")
  )
    return;
  const fn = {
    Space: togglePlay,
    KeyF: screen,
    KeyC: changeCovers,
    Slash: search,
    Escape: () => {
      body.classList.remove("cinema");
      navigation("home");
    },
    ...(active
      ? {
          KeyB: toggleMark,
          ArrowLeft: commands.back,
          ArrowRight: commands.ahead,
        }
      : {}),
    KeyH: () => body.classList.toggle("cinema"),
  }[e.code];
  if (fn) {
    e.preventDefault();
    if (!e.repeat || e.code.startsWith("Arrow")) fn();
  }
});

if (embeddedHall) {
  window.dowlitHall = {
    get playing() {
      return !!player?.state().playing;
    },
    pause() {
      player?.pause();
      $("#dl3-reader[open]")?.dispatchEvent(new Event("dowlit-pause"));
    },
  };
}
function initAudio() {
  let playing = false;
  player = createPlayer({
    onChange(state) {
      const started = state.playing && !playing;
      playing = state.playing;
      update(state);
      if (started && embeddedHall) parent.dowlitShell?.hallPlaying?.();
    },
    onError(message, failed) {
      const book =
        failed &&
        library.audio.find((b) => b.variants?.some((v) => v.id === failed.id));
      if (!book || book.variants.length < 2 || sheet.open || $("dialog[open]"))
        return notice(message);
      // Keep playback stopped. Chapter maps differ between encodings.
      card(book);
      const select = $("#variant");
      $(".recording").open = true;
      const replacement = book.variants.findIndex(
        (v) => v.id !== failed.id && v.tracks.length > 1,
      );
      select.selectedIndex =
        replacement >= 0
          ? replacement
          : book.variants.findIndex((v) => v.id !== failed.id);
      select.dispatchEvent(new Event("change"));
      const note = document.createElement("p");
      note.className = "note";
      note.setAttribute("role", "alert");
      note.textContent =
        "Не удалось открыть " +
        failed.format +
        ". Выберите другую запись или повторите попытку.";
      $(".recording").before(note);
    },
  });
  if (active?.variants) active = preferredVariant(active);
  buildPlayer();
  if (active) {
    player.load(active);
    update(player.state());
  }
}
let graphics = { pending: true };
function showGraphicsStatus() {
  const status = $("#hall-graphics");
  if (!status) return;
  const { active, reason, pending } = graphics;
  const current = {
    webgpu: "Сейчас используется WebGPU + Ultra Text.",
    webgl: "Сейчас используется WebGL.",
    list: "Открыт список книг.",
  };
  status.textContent = pending
    ? "Подготавливаем графику…"
    : [current[active], reason].filter(Boolean).join(" ");
}
function updateGraphics(state) {
  graphics = state;
  showGraphicsStatus();
  if (state.pending) return;
  body.dataset.renderer = state.active;
  const list = state.active === "list";
  if (fallback === list) return;
  fallback = list;
  finder.close();
  body.classList.toggle("fallback", list);
  if (body.dataset.ready) body.dataset.ready = list ? "list" : "yes";
  if (list) {
    body.classList.remove("cinema");
    tools.innerHTML = "";
    hint.hidden = true;
    showCatalog();
    notice("3D-зал недоступен. Открыт список книг.");
  } else {
    catalog.hidden = true;
    navigation(view, false);
    room?.wake();
  }
}
watchRenderer((mode) => room?.setRenderer(mode));
async function start() {
  if (folderName) $("#folder-name").textContent = folderName;
  regroup(true);
  initAudio();
  navigation(library.audio.length ? "audio" : "text");
  try {
    const canvas = $("#stage");
    const renderer = readRenderer();
    room = await createRoom(canvas, {
      renderer,
      graphics: updateGraphics,
      units: () => plan.units,
      illustrated: () => illustrated,
      marker: $("#found-book"),
      theme,
      state: () => player.state(),
      hint: showHint,
      position: placeHud,
      phono: () => (active ? phonograph() : tryPlayer(false)),
      select: (b) => card(b),
      play: togglePlay,
      seek: (r) => player.seek(player.state().duration * r),
      volume: (n) => player.setVolume(n),
      volumePanel: volume,
      folder: chooseFolder,
    });
    if (renderer !== readRenderer()) room.setRenderer(readRenderer());
    if (location.hash === "#qa") window.testRoom = room;
    if (view === "home") room.changeView(view);
    room.switchTheme(theme);
  } catch (e) {
    console.warn("Режим списка", e.name);
    updateGraphics({
      active: "list",
      reason: "Не удалось запустить 3D-зал. Попробуйте перезагрузить страницу.",
    });
  }
  $("#loading").hidden = true;
  body.dataset.ready = fallback ? "list" : "yes";
  if (connectionError || connected?.notice)
    notice(connectionError || connected.notice);
  connected = null;
}
if (!shell || location.hash !== "#cabinet" || connected?.library) start();

function metadataPanel(book, picked) {
  const series = seriesOf(book);
  let info = series.length
    ? "<small>Серия · " + esc(series.join(" / ")) + "</small>"
    : "";
  if (book.online) {
    const formats = preferredFormats(book);
    info +=
      '<div class="formats">' +
      (formats.length
        ? formats.map((f) => "<span>" + esc(f) + "</span>").join("")
        : "<small>Форматы не проверены</small>") +
      "</div>";
    return info;
  }
  if (book.exportOnly)
    return (
      info +
      '<p class="note">Встроенная читалка не поддерживает этот формат. Книгу можно отправить на устройство.</p>'
    );
  if (book.variants?.length > 1) {
    const audio = book.kind === "audio";
    if (audio)
      info +=
        '<details class="recording"><summary>Запись · ' +
        esc(picked.format) +
        "</summary>";
    info +=
      '<label class="select-book">' +
      (audio ? "Формат записи" : "Формат для чтения") +
      '<select id="variant">' +
      book.variants
        .map(
          (b, i) =>
            '<option value="' +
            i +
            '"' +
            (picked.id === b.id ? " selected" : "") +
            ">" +
            esc(variantLabel(b)) +
            "</option>",
        )
        .join("") +
      "</select></label>" +
      (audio ? "</details>" : "");
  }
  return info;
}

function showShelves() {
  const groups = new Map();
  plan.units.forEach(({ items, kind }, i) => {
    // Keep separate links for two rows of the same author in one cabinet.
    const sections = new Map();
    for (const book of items) {
      const { name, rowLabel } = plan.placements.get(book);
      const id = rowLabel || name;
      if (!sections.has(id)) {
        const title = rowLabel?.name || name;
        const section = { kind, i, items: [] };
        sections.set(id, section);
        if (!groups.has(title)) groups.set(title, []);
        groups.get(title).push(section);
      }
      sections.get(id).items.push(book);
    }
  });
  const named = [...groups.keys()].filter(Boolean);
  const sorted = [...groups].sort(([a], [b]) =>
    a && b ? a.localeCompare(b, "ru") : a ? -1 : 1,
  );
  modal(
    "Именные полки",
    '<div class="threshold"><label>Книг для отдельной полки</label><div class="tabs">' +
      [3, 4, 5, 6]
        .map(
          (n) =>
            '<button aria-label="Порог ' +
            n +
            '" aria-pressed="' +
            (rules.threshold === n) +
            '" data-act="threshold:' +
            n +
            '">' +
            n +
            "</button>",
        )
        .join("") +
      "</div></div>" +
      '<p class="note">Текст и аудио одной книги считаем один раз. Ряд из нескольких книг одного автора подписываем при любом пороге.</p>' +
      button(
        "edits",
        "LibraryBig",
        "Объединить серии",
        "Объединить серии",
        "outline",
      ) +
      (named.length
        ? ""
        : '<p class="note">Пока нет авторов с таким числом книг. Выберите «На полку…» в карточке любой книги.</p>') +
      '<div class="shelves">' +
      sorted
        .map(([name, units]) => {
          const titles = units.flatMap((u) => u.items);
          return (
            '<div><div class="shelf-line"><b>' +
            esc(name || "Общие полки") +
            "</b><small>" +
            titles.length +
            '</small></div><div class="shelf-links">' +
            units
              .map(({ kind, i, items }) => {
                const start = plan.placements.get(items[0]).shelf;
                const end = plan.placements.get(items.at(-1)).shelf;
                const range =
                  !name || start == null
                    ? ""
                    : start === end
                      ? " · полка " + (start + 1)
                      : " · полки " + (start + 1) + "–" + (end + 1);
                const link =
                  (kind === "audio" ? "Аудио" : "Текст") +
                  " · шкаф " +
                  (i + 1) +
                  range;
                return button(
                  "browse:" + all.indexOf(items[0]),
                  kind === "audio" ? "Headphones" : "BookOpen",
                  link + " · " + items.map((b) => b.title).join(" · "),
                  link,
                );
              })
              .join("") +
            "</div></div>"
          );
        })
        .join("") +
      "</div>",
    "shelves",
  );
}
function editShelf(book) {
  const series = new Map();
  const names = new Set();
  for (const b of all) {
    for (const name of seriesOf(b)) series.set(key(name), name);
    for (const n of authorsOf(b)) names.add(n);
    const group = plan.placements.get(b)?.name;
    if (group) names.add(group);
  }
  const own = book ? seriesOf(book).map(key) : [];
  const list = [...series].sort(
    ([a], [b]) =>
      Number(own.includes(b)) - Number(own.includes(a)) ||
      a.localeCompare(b, "ru"),
  );
  const place = plan.placements.get(book);
  const selectedSeries =
    place?.via === "series" ? own.find((k) => rules.series[k]) : null;
  if (!list.length && !book) {
    modal(
      "Объединить серии",
      "<p>В этой подборке нет книг с указанной серией. Откройте карточку книги и выберите «На полку…», чтобы задать общее имя вручную.</p>" +
        button("shelves", "ArrowLeft", "Назад", "Назад"),
    );
    return;
  }
  modal(
    book ? "Выбрать полку" : "Объединить серии",
    (book
      ? '<div class="current-choice"><b>' +
        esc(book.title) +
        "</b><small>" +
        esc(book.author) +
        "</small></div>"
      : "") +
      '<form id="arrange"><label>Автор или название полки<input maxlength="110" placeholder="Выберите автора или введите имя" list="author-list" id="target" required autocomplete="off" value="' +
      esc(place?.name || "") +
      '"></label>' +
      '<datalist id="author-list">' +
      [...names]
        .sort((a, b) => a.localeCompare(b, "ru"))
        .map((n) => '<option value="' + esc(n) + '"></option>')
        .join("") +
      "</datalist>" +
      (list.length
        ? '<fieldset><legend>Какие серии поставить на эту полку</legend><div class="series">' +
          list
            .map(
              ([k, v], i) =>
                '<label><input type="checkbox" name="cycle" value="' +
                i +
                '" ' +
                (k === selectedSeries ? "checked" : "") +
                "><span>" +
                esc(v) +
                (rules.series[k]
                  ? "<small> → " + esc(rules.series[k]) + "</small>"
                  : "") +
                "</span></label>",
            )
            .join("") +
          "</div></fieldset>"
        : "") +
      '<p class="note" id="scope"></p><div class="actions"><button class="primary" type="submit">Сохранить</button><button type="button" id="auto">Автоматически</button>' +
      button("cancelEdit", "ArrowLeft", "Назад") +
      "</div></form>",
    book ? "assign" : "cycles",
  );
  const form = $("#arrange"),
    target = $("#target");
  const cycles = () =>
    [...form.querySelectorAll("input:checked")].map(
      (box) => list[+box.value][0],
    );
  function preview() {
    const picked = cycles();
    const n = all.filter(
      (b) => b === book || seriesOf(b).some((s) => picked.includes(key(s))),
    ).length;
    $("#scope").textContent = picked.length
      ? "Книг в выборе · " + n + ". Личные назначения других книг сохранятся."
      : book
        ? "Только эта книга. Автор и файлы сохранятся."
        : "Отметьте одну или несколько серий. Исходные авторы сохранятся.";
    form.querySelector(".primary").disabled = !book && !picked.length;
    $("#auto").disabled = !(
      picked.some((k) => Object.hasOwn(rules.series, k)) ||
      (book && Object.hasOwn(rules.books, book.id))
    );
  }
  function commit(name) {
    const picked = cycles();
    for (const k of picked) {
      if (name) rules.series[k] = name;
      else delete rules.series[k];
    }
    if (book) {
      if (name && !own.some((k) => picked.includes(k)))
        rules.books[book.id] = name;
      else delete rules.books[book.id];
    }
    const focus =
      book || all.find((b) => seriesOf(b).some((s) => picked.includes(key(s))));
    regroup(false, focus);
    sheet.close();
    notice(
      name
        ? "Полка «" + name + "»"
        : "Восстановлена автоматическая расстановка",
    );
  }
  form.onchange = preview;
  target.oninput = () => target.setCustomValidity("");
  form.onsubmit = (e) => {
    e.preventDefault();
    const name = target.value.trim();
    if (!name) {
      target.setCustomValidity("Введите название полки");
      target.reportValidity();
      return;
    }
    commit(name);
  };
  $("#auto").onclick = () => commit("");
  preview();
  target.focus();
  target.select();
}
