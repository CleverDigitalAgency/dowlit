import { watchProfiles } from "./portable-client.js";
import { db } from "./db.js";
import { getLibraryDirectoryById, resolveFile } from "./local-files.js";
import { readBook } from "./reader-text.js";
import { loadReading, saveReading } from "./reader-store.js";
let directory,
  pending = Promise.resolve();

const query = new URLSearchParams(location.search);
const rootId = query.get("root"),
  path = query.get("file");
const key = "reading:" + rootId + ":" + path;
const $ = (id) => document.getElementById(id);
const viewport = $("viewport"),
  pages = $("pages");
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
let book,
  activeChapter = 0,
  record,
  anchor,
  saveTimer,
  noticeTimer,
  frame;
let preferences = { key: "reader-style", size: 21, night: false, sans: false };
function notice(text) {
  clearTimeout(noticeTimer);
  $("toast").textContent = text;
  $("toast").hidden = false;
  noticeTimer = setTimeout(() => ($("toast").hidden = true), 3000);
}
function settings(update = {}) {
  Object.assign(preferences, update);
  const style = document.documentElement;
  preferences.size = clamp(Number(preferences.size) || 21, 15, 36);
  style.style.setProperty("--body-size", preferences.size + "px");
  style.classList.toggle("night", preferences.night);
  style.classList.toggle("sans", preferences.sans);
  $("size").textContent = preferences.size;
  $("dec").disabled = preferences.size <= 15;
  $("inc").disabled = preferences.size >= 36;
  $("night").setAttribute("aria-pressed", preferences.night);
  $("sans").setAttribute("aria-pressed", preferences.sans);
  $("serif").setAttribute("aria-pressed", !preferences.sans);
  if (anchor) jump(anchor);
  if (Object.keys(update).length)
    db.put("meta", preferences)
      .then(() => window.dispatchEvent(new Event("dowlit-ui-change")))
      .catch(() => notice("Не удалось сохранить вид страницы."));
}
function nearest(length, at, target) {
  let lo = 0,
    hi = length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (at(mid) <= target) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}
function hasLayout() {
  const frame = window.frameElement;
  return (
    viewport.clientHeight > 0 &&
    viewport.clientWidth > 0 &&
    (!frame || (frame.clientHeight > 0 && frame.clientWidth > 0))
  );
}
let layoutWidth = 0,
  layoutHeight = 0;
function needsReflow() {
  return (
    layoutWidth !== viewport.clientWidth ||
    layoutHeight !== viewport.clientHeight
  );
}
function measure() {
  // Input and a pending save may run after layout changes but before the
  // ResizeObserver callback. Old pixels no longer refer to the same paragraph.
  if (anchor && needsReflow()) place(anchor);
  const top = viewport.scrollTop,
    max = viewport.scrollHeight - viewport.clientHeight;
  const index = nearest(
    pages.children.length,
    (i) => pages.children[i].offsetTop,
    top + 1,
  );
  const paragraph = pages.children[index];
  return {
    index,
    offset:
      top <= 1
        ? 0
        : (top - paragraph.offsetTop) / Math.max(1, paragraph.offsetHeight),
    progress: max <= 1 || top >= max - 1 ? 1 : clamp(top / max, 0, 1),
  };
}
function jump({ index = 0, offset = 0, progress = 0 }) {
  if (!book) return;
  if (!hasLayout()) {
    anchor = { index, offset, progress };
    return;
  }
  place({ index, offset, progress });
  update();
}
function place({ index, offset, progress }) {
  layoutWidth = viewport.clientWidth;
  layoutHeight = viewport.clientHeight;
  const target = pages.children[index];
  if (progress === 1) viewport.scrollTop = viewport.scrollHeight;
  else if (!target)
    viewport.scrollTop =
      progress * (viewport.scrollHeight - viewport.clientHeight);
  else
    viewport.scrollTop =
      index === 0 && offset === 0
        ? 0
        : target.offsetTop + offset * target.offsetHeight;
}
function markIndex() {
  return record.bookmarks.findIndex(
    (item) =>
      (item.progress === 1 && anchor.progress === 1) ||
      (item.index === anchor.index &&
        Math.abs(item.offset - anchor.offset) *
          pages.children[anchor.index].offsetHeight <
          8),
  );
}
function update() {
  if (!book || !hasLayout()) return;
  anchor = measure();
  activeChapter = nearest(
    book.toc.length,
    (i) => book.toc[i].index,
    anchor.index,
  );
  const name = book.toc[activeChapter].title;
  $("chapter").textContent = name;
  $("chapter").title = name + " · Оглавление (T)";
  $("bar").value = anchor.progress;
  $("percent").textContent = Math.floor(anchor.progress * 100) + " %";
  $("previous").disabled = viewport.scrollTop <= 1;
  $("next").disabled = anchor.progress >= 1;
  const marked = markIndex() !== -1;
  $("bookmark").setAttribute("aria-pressed", marked);
  const label = marked ? "Убрать закладку" : "Добавить закладку";
  $("bookmark").setAttribute("aria-label", label);
  $("bookmark").title = label + " (B)";
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 240);
}
function save() {
  if (!book) return pending;
  // A hidden iframe reports a zero-height layout. Keep the last visible
  // paragraph while switching views, including a pending debounced scroll.
  if (hasLayout()) anchor = measure();
  else if (!anchor || !saveTimer) return pending;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  Object.assign(record, anchor, { updatedAt: Date.now() });
  pending = saveReading(rootId, directory, path, record)
    .then(({ warning }) => {
      if (warning) notice(warning);
    })
    .catch(() => notice("Не удалось сохранить место чтения."));
  return pending;
}
window.dowlitReader = Object.freeze({ flush: save });
function flip(direction) {
  if (!book) return;
  if (anchor && hasLayout() && needsReflow()) place(anchor);
  const height = parseFloat(getComputedStyle(pages).lineHeight);
  viewport.scrollBy(
    0,
    direction *
      Math.max(
        height,
        // Retain a full line at each page boundary, including large print.
        (Math.floor(viewport.clientHeight / height) - 1) * height,
      ),
  );
}
function toggleMark() {
  if (!book) return;
  update();
  const i = markIndex();
  if (i >= 0) record.bookmarks.splice(i, 1);
  else if (record.bookmarks.length >= 4096)
    return notice("Сначала уберите одну из старых закладок.");
  else record.bookmarks.push({ ...anchor, createdAt: Date.now() });
  notice(i >= 0 ? "Закладка снята" : "Закладка добавлена");
  update();
  save();
}
function entry(label, target, caption) {
  const row = document.createElement("div"),
    button = document.createElement("button");
  row.className = "entry";
  button.textContent = label;
  button.onclick = () => {
    $("drawer").close();
    jump(target);
    viewport.focus({ preventScroll: true });
  };
  if (caption) {
    const small = document.createElement("small");
    small.textContent = caption;
    button.prepend(small);
  }
  row.append(button);
  $("links").append(row);
  return row;
}
function drawer(marks = false) {
  if (!book) return;
  $("marksTab").setAttribute("aria-pressed", marks);
  $("chaptersTab").setAttribute("aria-pressed", !marks);
  const links = $("links");
  links.replaceChildren();
  if (!marks) {
    book.toc.forEach((section, i) => {
      const row = entry(section.title, section);
      if (i === activeChapter)
        row.firstChild.setAttribute("aria-current", "true");
    });
  } else {
    const sorted = record.bookmarks
      .slice()
      .sort((a, b) => a.index - b.index || a.offset - b.offset);
    if (!sorted.length) {
      const empty = document.createElement("p");
      empty.textContent =
        "Нажмите на значок закладки или клавишу B, чтобы запомнить место.";
      links.append(empty);
    }
    for (const m of sorted) {
      const text = book.blocks[m.index]?.text || "Сохранённое место";
      const row = entry(
        text.length > 108 ? text.slice(0, 108) + "…" : text,
        m,
        Math.floor(m.progress * 100) + " %",
      );
      const remove = document.createElement("button");
      remove.textContent = "×";
      remove.title = "Убрать закладку";
      remove.setAttribute("aria-label", "Убрать закладку");
      remove.onclick = () => {
        record.bookmarks = record.bookmarks.filter((mark) => mark !== m);
        update();
        save();
        drawer(true);
      };
      row.append(remove);
    }
  }
  if (!$("drawer").open) $("drawer").showModal();
  links.scrollTop = 0;
  links
    .querySelector("[aria-current=true]")
    ?.scrollIntoView({ block: "nearest" });
}
async function closeReader() {
  await save();
  if (window.parent !== window)
    window.parent.postMessage({ type: "dowlit-close-reader" }, location.origin);
  else location.href = "cabinet.html";
}
async function open(requestPermission = false) {
  $("grant").hidden = true;
  $("message").textContent = "Открываем книгу…";
  try {
    if (!rootId || !path) throw new Error("Выберите книгу в кабинете.");
    const root = await getLibraryDirectoryById(rootId, { requestPermission });
    if (!root) throw new Error("Подключите папку с книгой в кабинете.");
    const file = await (await resolveFile(root, path)).getFile();
    directory = root;
    const [loaded, { record: previous, warning, localId }] = await Promise.all([
      readBook(file),
      loadReading(rootId, root, path, { snapshot: file }),
    ]);
    const text = document.createDocumentFragment();
    for (const { heading, text: value } of loaded.blocks) {
      const node = document.createElement(heading ? "h2" : "p");
      node.textContent = value;
      text.append(node);
    }
    pages.replaceChildren(text);
    $("state").hidden = true;
    pages.hidden = false;
    const card =
      localId && (await db.get("meta", "book-info:" + rootId + ":" + localId));
    const title = card?.fields?.title || loaded.title;
    $("title").textContent = $("title").title = title;
    document.title = title + " · Dowlit";
    book = loaded;
    record = {
      key,
      localId,
      readingId: previous?.readingId,
      title: loaded.title,
      bookmarks: previous?.bookmarks || [],
      history: [Date.now(), ...(previous?.history || [])].slice(0, 100),
    };
    if (warning) notice(warning);
    for (const id of ["contents", "chapter", "bookmark"])
      $(id).disabled = false;
    jump(previous || {});
    viewport.focus({ preventScroll: true });
    const observer = new ResizeObserver(() => {
      if (anchor && hasLayout() && needsReflow()) jump(anchor);
    });
    observer.observe(viewport);
    if (window.frameElement) observer.observe(window.frameElement);
    window.addEventListener("pagehide", () => observer.disconnect(), {
      once: true,
    });
  } catch (error) {
    $("message").textContent =
      error.name === "NotFoundError"
        ? "Книга перемещена или удалена. Обновите папку в кабинете."
        : error.message;
    $("grant").hidden =
      error.code !== "FOLDER_PERMISSION" && error.name !== "NotAllowedError";
  }
}
$("back").onclick = closeReader;
$("grant").onclick = () => open(true);
$("previous").onclick = () => flip(-1);
$("next").onclick = () => flip(1);
$("contents").onclick =
  $("chapter").onclick =
  $("chaptersTab").onclick =
    () => drawer();
$("marksTab").onclick = () => drawer(true);
$("bookmark").onclick = toggleMark;
$("type").onclick = () => $("appearance").showModal();
$("dec").onclick = () => settings({ size: preferences.size - 1 });
$("inc").onclick = () => settings({ size: preferences.size + 1 });
$("night").onclick = () => settings({ night: !preferences.night });
$("serif").onclick = () => settings({ sans: false });
$("sans").onclick = () => settings({ sans: true });
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.querySelector(".dismiss").onclick = () => dialog.close();
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (
      event.clientX < box.left ||
      event.clientX > box.right ||
      event.clientY < box.top ||
      event.clientY > box.bottom
    )
      dialog.close();
  });
}
viewport.addEventListener(
  "scroll",
  () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(update);
  },
  { passive: true },
);
document.addEventListener("keydown", (e) => {
  if (
    e.altKey ||
    e.metaKey ||
    e.ctrlKey ||
    e.isComposing ||
    document.querySelector("dialog[open]")
  )
    return;
  if (e.key === "Escape" && !e.repeat) closeReader();
  else if (e.code === "KeyB" && !e.repeat) toggleMark();
  else if (e.code === "KeyT" && !e.repeat) drawer();
  else if (["ArrowLeft", "PageUp"].includes(e.key)) flip(-1);
  else if (["ArrowRight", "PageDown"].includes(e.key)) flip(1);
  else if (e.code === "Space" && e.target === viewport)
    flip(e.shiftKey ? -1 : 1);
  else return;
  e.preventDefault();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) save();
});
window.addEventListener("pagehide", save);
Object.assign(
  preferences,
  await db.get("meta", "reader-style").catch(() => null),
);
settings();
open();

watchProfiles();
