import { readBook } from "../reader-text.js";

const paths = {
  back: "M20 12H4m7-7-7 7 7 7",
  menu: "M8 6h13M8 12h13M8 18h13M3 6h.1M3 12h.1M3 18h.1",
  mark: "M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4Z",
  moon: "M20 14.2A8.8 8.8 0 0 1 9.8 4 8.9 8.9 0 1 0 20 14.2Z",
  sun: "M7 12a5 5 0 1 1 10 0 5 5 0 1 1-10 0M12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.5 1.5m13 13L20 20M20 4l-1.5 1.5m-13 13L4 20",
  prev: "m15 5-7 7 7 7",
  next: "m9 5 7 7-7 7",
  close: "m6 6 12 12M18 6 6 18",
};
function icon(key) {
  return (
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' +
    paths[key] +
    '"/></svg>'
  );
}
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const prefKey = "dowlit.3d.reader.style";
const pct = (v) => Math.round(v * 100) + "%";

function stored(key) {
  try {
    return JSON.parse(localStorage.getItem(key)) || {};
  } catch {
    return {};
  }
}

function closest(length, at, point) {
  let lo = 0,
    hi = length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (at(mid) <= point) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function sample(book) {
  const text =
    book.story ||
    "Книгу оставили у окна, заложив страницу старым билетом. На обороте кто-то карандашом нарисовал крошечный дом с двумя трубами.\n\nПоезд тронулся. Через минуту за стеклом показался тот самый дом.";
  return {
    title: book.title,
    blocks: text
      .trim()
      .split(/\n\s*\n/)
      .map((text) => ({ text })),
    toc: [{ index: 0, title: book.title }],
  };
}

export function openReader(book) {
  const existing = document.getElementById("dl3-reader");
  if (existing) return existing;
  const dialog = document.createElement("dialog");
  dialog.id = "dl3-reader";
  dialog.lang = "ru";
  dialog.setAttribute("aria-labelledby", "dl3-title");
  dialog.innerHTML = `
    <header class="rd-head">
      <button type="button" class="rd-back" aria-label="Вернуться в кабинет" title="В кабинет · Esc">${icon("back")}<span>В кабинет</span></button>
      <i></i>
      <button type="button" class="rd-menu" title="Оглавление и закладки · T" aria-label="Оглавление и закладки" aria-controls="dl3-nav" aria-expanded="false">${icon("menu")}</button>
      <span class="rd-name" id="dl3-title"></span>
      <button type="button" class="rd-dec" title="Уменьшить шрифт" aria-label="Уменьшить шрифт">А−</button>
      <button type="button" class="rd-inc" title="Увеличить шрифт" aria-label="Увеличить шрифт">А+</button>
      <i></i>
      <button type="button" class="rd-mode"></button>
      <button type="button" class="rd-mark" aria-label="Поставить закладку" aria-pressed="false">${icon("mark")}</button>
    </header>
    <div class="rd-screen" tabindex="0" aria-label="Текст книги">
      <article>
        <div class="rd-title">
          <small></small>
          <h1></h1>
          <div class="rd-author"></div>
          <div class="rd-ornament" aria-hidden="true"><i></i></div>
        </div>
        <div class="rd-pages"><p role="status">Открываем книгу…</p></div>
      </article>
    </div>
    <div class="rd-shade" hidden></div>
    <div id="dl3-nav" aria-label="Навигация по книге" hidden>
      <div class="rd-tabs">
        <button type="button" class="rd-toc">Оглавление</button>
        <button type="button" class="rd-marks">Закладки</button>
        <button type="button" class="rd-hide" aria-label="Закрыть оглавление и закладки">${icon("close")}</button>
      </div>
      <div class="rd-links"></div>
    </div>
    <div class="rd-toast" role="status" hidden></div>
    <footer>
      <button type="button" class="rd-prev" aria-label="Предыдущий экран" title="Назад · ←">${icon("prev")}</button>
      <input aria-label="Позиция в книге" type="range" step="1" min="0" max="1000" value="0">
      <span class="rd-percent"></span>
      <button type="button" class="rd-next" aria-label="Следующий экран" title="Вперёд · →">${icon("next")}</button>
    </footer>`;
  const $ = (selector) => dialog.querySelector(selector);
  const screen = $(".rd-screen"),
    pages = $(".rd-pages"),
    nav = $("#dl3-nav");
  const mark = $(".rd-mark"),
    slider = $("input"),
    name = $(".rd-name");
  const storeKey = "dowlit.3d.read." + book.id;
  const saved = stored(storeKey),
    style = stored(prefKey);
  let size = clamp(Number(style.size) || 21, 15, 34),
    night = !!style.night;
  let marks = Array.isArray(saved.marks) ? saved.marks : [];
  let data = null,
    anchor = null,
    frame,
    saveTimer,
    toastTimer,
    objectURL,
    openedPDF = false;
  let currentTab = "toc";
  const resize = new ResizeObserver(() => {
    if (anchor) jump(anchor);
  });

  function notice(text) {
    const node = $(".rd-toast");
    node.textContent = text;
    node.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (node.hidden = true), 2500);
  }
  function store(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      window.dispatchEvent(
        new CustomEvent("dowlit-ui-change", { detail: { key } }),
      );
    } catch {
      notice("Браузер не разрешил сохранить изменения.");
    }
  }
  function save() {
    clearTimeout(saveTimer);
    if (anchor) store(storeKey, { anchor, marks });
  }
  function label(btn, text, key) {
    btn.setAttribute("aria-label", text);
    btn.title = text + (key ? " · " + key : "");
  }
  function restyle(changed = false) {
    dialog.dataset.paper = night ? "night" : "day";
    dialog.style.setProperty("--rd-size", size + "px");
    $(".rd-inc").disabled = size === 34;
    $(".rd-dec").disabled = size === 15;
    $(".rd-mode").innerHTML = icon(night ? "sun" : "moon");
    label(
      $(".rd-mode"),
      night ? "Включить светлую тему" : "Включить тёмную тему",
    );
    if (anchor) jump(anchor);
    if (changed) store(prefKey, { size, night });
  }
  function getAnchor() {
    const top = screen.scrollTop;
    const rows = pages.children;
    const index = closest(rows.length, (i) => rows[i].offsetTop, top + 1);
    const row = rows[index],
      max = screen.scrollHeight - screen.clientHeight;
    return {
      index,
      offset: (top - row.offsetTop) / Math.max(1, row.offsetHeight),
      progress: top <= 1 ? 0 : top >= max - 1 ? 1 : top / max,
    };
  }
  function currentMark() {
    return marks.findIndex(
      (m) =>
        (m.progress === 1 && anchor.progress === 1) ||
        (m.progress === 0 && anchor.progress === 0) ||
        (m.index === anchor.index &&
          Math.abs(m.offset - anchor.offset) *
            pages.children[anchor.index].offsetHeight <
            12),
    );
  }
  function measure() {
    if (!data || !screen.clientHeight) return;
    anchor = getAnchor();
    const marked = currentMark() !== -1;
    mark.setAttribute("aria-pressed", String(marked));
    label(mark, marked ? "Убрать закладку" : "Поставить закладку", "B");
    const noScroll = screen.scrollHeight <= screen.clientHeight + 1;
    $(".rd-percent").textContent = noScroll ? "100%" : pct(anchor.progress);
    $(".rd-prev").disabled = anchor.progress === 0;
    $(".rd-next").disabled = noScroll || anchor.progress === 1;
    slider.disabled = noScroll;
    slider.value = noScroll ? 1000 : Math.round(anchor.progress * 1000);
    slider.style.setProperty("--read-through", pct(slider.value / 1000));
    slider.setAttribute("aria-valuetext", $(".rd-percent").textContent);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 450);
  }
  function jump(position) {
    if (!data) return;
    const row = pages.children[position.index];
    if (position.progress === 0) screen.scrollTop = 0;
    else if (position.progress === 1) screen.scrollTop = screen.scrollHeight;
    else if (row)
      screen.scrollTop =
        row.offsetTop + (position.offset || 0) * row.offsetHeight;
    else
      screen.scrollTop =
        (position.progress || 0) * (screen.scrollHeight - screen.clientHeight);
    measure();
  }
  function setMark() {
    if (!data) return;
    measure();
    const index = currentMark();
    if (index !== -1) {
      marks.splice(index, 1);
      notice("Закладка удалена");
    } else {
      marks.push({ ...anchor });
      marks.sort((a, b) => a.index - b.index || a.offset - b.offset);
      notice("Закладка добавлена");
    }
    measure();
    save();
    if (!nav.hidden) showNav("marks");
  }
  function hideNav() {
    nav.hidden = $(".rd-shade").hidden = true;
    $(".rd-menu").setAttribute("aria-expanded", "false");
    screen.inert = false;
    screen.focus({ preventScroll: true });
  }
  function showNav(tab = "toc") {
    if (!data) return;
    currentTab = tab;
    nav.hidden = $(".rd-shade").hidden = false;
    $(".rd-menu").setAttribute("aria-expanded", "true");
    $(".rd-toc").setAttribute("aria-pressed", String(tab === "toc"));
    $(".rd-marks").setAttribute("aria-pressed", String(tab === "marks"));
    screen.inert = true;
    const links = $(".rd-links");
    links.replaceChildren();
    const toc = tab === "toc";
    const active = toc
      ? closest(data.toc.length, (i) => data.toc[i].index, anchor.index)
      : currentMark();
    const values = toc ? data.toc : marks;
    if (!values.length) {
      const msg = document.createElement("p");
      msg.textContent =
        "Нажмите значок закладки или клавишу B, чтобы отметить место в книге.";
      links.append(msg);
    }
    for (const [i, record] of values.entries()) {
      const row = document.createElement("div");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = toc
        ? record.title
        : pct(record.progress) +
          " · " +
          (data.blocks[record.index]?.text.slice(0, 76) || data.title);
      btn.onclick = () => {
        hideNav();
        jump(toc && record.index === 0 ? { progress: 0 } : record);
      };
      if (i === active) btn.setAttribute("aria-current", "true");
      row.append(btn);
      if (!toc) {
        const del = document.createElement("button");
        del.type = "button";
        del.innerHTML = icon("close");
        label(del, "Удалить закладку " + pct(record.progress));
        del.onclick = () => {
          marks.splice(i, 1);
          measure();
          save();
          showNav("marks");
        };
        row.append(del);
      }
      links.append(row);
    }
    $(".rd-" + tab).focus({ preventScroll: true });
    links.querySelector("[aria-current]")?.scrollIntoView({ block: "nearest" });
  }

  function turn(direction) {
    screen.scrollBy({
      top: direction * Math.max(40, screen.clientHeight - size * 2),
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "instant"
        : "smooth",
    });
  }
  screen.onscroll = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(measure);
  };
  slider.oninput = () => {
    screen.scrollTop =
      ((screen.scrollHeight - screen.clientHeight) * slider.value) / 1000;
    measure();
  };
  $(".rd-back").onclick = () => dialog.close();
  $(".rd-dec").onclick = () => {
    size = Math.max(size - 2, 15);
    restyle(true);
  };
  $(".rd-inc").onclick = () => {
    size = Math.min(size + 2, 34);
    restyle(true);
  };
  $(".rd-mode").onclick = () => {
    night = !night;
    restyle(true);
  };
  mark.onclick = setMark;
  $(".rd-menu").onclick = () => (nav.hidden ? showNav(currentTab) : hideNav());
  $(".rd-shade").onclick = $(".rd-hide").onclick = hideNav;
  $(".rd-toc").onclick = () => showNav("toc");
  $(".rd-marks").onclick = () => showNav("marks");
  $(".rd-prev").onclick = () => turn(-1);
  $(".rd-next").onclick = () => turn(1);
  dialog.oncancel = (e) => {
    if (!nav.hidden) {
      e.preventDefault();
      hideNav();
    }
  };
  dialog.onkeydown = (e) => {
    e.stopPropagation();
    if (!data || e.ctrlKey || e.metaKey || e.altKey) return;
    const code = e.code;
    if (code === "KeyB" && !e.repeat) {
      e.preventDefault();
      setMark();
    }
    if (code === "KeyT" && !e.repeat) {
      e.preventDefault();
      $(".rd-menu").click();
    }
    if (!nav.hidden || e.target === slider) return;
    if (
      code === "ArrowLeft" ||
      code === "PageUp" ||
      code === "ArrowRight" ||
      code === "PageDown" ||
      (code === "Space" && e.target === screen)
    ) {
      e.preventDefault();
      turn(
        code === "PageUp" ||
          code === "ArrowLeft" ||
          (code === "Space" && e.shiftKey)
          ? -1
          : 1,
      );
    }
  };
  dialog.onclick = (e) => {
    if (e.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    )
      dialog.close();
  };
  function flush() {
    measure();
    save();
  }
  dialog.addEventListener("dowlit-pause", flush);
  dialog.onclose = () => {
    cancelAnimationFrame(frame);
    clearTimeout(toastTimer);
    resize.disconnect();
    window.removeEventListener("pagehide", flush);
    save();
    if (objectURL) {
      const url = objectURL;
      if (openedPDF) setTimeout(() => URL.revokeObjectURL(url), 60_000);
      else URL.revokeObjectURL(url);
    }
    dialog.remove();
  };

  function displayTitle(title) {
    name.textContent = name.title = $("h1").textContent = title;
    $(".rd-author").textContent = book.author || "";
  }

  async function start() {
    if (/\.pdf$/i.test(book.file?.name)) {
      const signature = await book.file.slice(0, 1024).text();
      if (!signature.includes("%PDF-"))
        throw Error("Не удалось распознать PDF.");
      if (!dialog.open) return;
      objectURL = URL.createObjectURL(
        book.file.slice(0, book.file.size, "application/pdf"),
      );
      const link = document.createElement("a");
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.href = objectURL;
      link.textContent = "Открыть PDF в новой вкладке";
      link.onclick = () => {
        openedPDF = true;
      };
      pages.replaceChildren(link);
      return;
    }
    const loaded = book.file ? await readBook(book.file) : sample(book);
    if (!dialog.open) return;
    if (loaded.title) displayTitle(loaded.title);
    const fragment = document.createDocumentFragment();
    for (const block of loaded.blocks) {
      const node = document.createElement(block.heading ? "h2" : "p");
      node.textContent = block.text;
      fragment.append(node);
    }
    pages.replaceChildren(fragment);
    data = loaded;
    $("footer").hidden = false;
    mark.disabled = $(".rd-menu").disabled = false;
    jump(saved.anchor || { progress: 0 });
    resize.observe(screen);
  }

  displayTitle(book.title);
  $(".rd-title small").textContent = book.file
    ? book.format || book.file.name.split(".").pop().toUpperCase()
    : book.adapted
      ? "Демо по мотивам книги"
      : "Демо-фрагмент";
  dialog.classList.toggle("rd-demo", !book.file);
  $("footer").hidden = true;
  mark.disabled = $(".rd-menu").disabled = true;
  restyle();
  document.body.append(dialog);
  dialog.showModal();
  screen.focus({ preventScroll: true });
  window.addEventListener("pagehide", flush);
  start().catch((error) => {
    if (!dialog.open) return;
    const message = document.createElement("p");
    message.setAttribute("role", "alert");
    message.textContent = error.message || "Не удалось открыть книгу.";
    pages.replaceChildren(message);
  });
  return dialog;
}
