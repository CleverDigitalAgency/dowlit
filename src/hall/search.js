import { key, seriesOf } from "./arrange.js";

// Index once per arrangement, including the shelf label. A long book may
// have hundreds of tracks, so don't rebuild that string on each keystroke.
export function indexBooks(all, placements) {
  const rows = all.map((b, i) => ({
    b,
    i,
    title: key(b.title),
    terms: key(
      [
        b.title,
        b.author,
        ...(b.authors || []),
        b.reader,
        ...seriesOf(b),
        placements.get(b)?.name,
        ...(b.formats || []),
        ...(b.variants || []).map((v) => v.format),
        ...(b.tracks || []).map((t) => t.title),
      ].join(" "),
    ),
  }));
  return (term, kind = "home") => {
    const query = key(term);
    const words = query.split(" ");
    const matches = rows.filter(
      ({ b, terms }) =>
        (kind === "home" || kind === b.kind) &&
        words.every((word) => terms.includes(word)),
    );
    if (query) {
      const rank = ({ title }) =>
        title === query
          ? 0
          : title.startsWith(query)
            ? 1
            : title.includes(query)
              ? 2
              : 3;
      matches.sort((a, b) => rank(a) - rank(b));
    }
    return matches;
  };
}

export function attachSearch(root, { matches, render, choose, onOpen }) {
  const input = root.querySelector("input");
  const panel = root.querySelector(".suggestions");
  const count = panel.querySelector("[role=status]");
  const results = panel.querySelector("#results");
  const clear = root.querySelector(".clear-query");
  const shortcut = root.querySelector("kbd");
  if (!/Mac|iPhone|iPad/.test(navigator.platform)) {
    shortcut.textContent = "Ctrl K";
    const trigger = root.querySelector('[data-act="search"]');
    trigger.title = "Поиск по библиотеке · Ctrl K";
    trigger.setAttribute("aria-label", trigger.title);
  }
  let rows = [],
    cursor = -1;

  function extend() {
    const start = results.childElementCount;
    const html = rows
      .slice(start, start + 36)
      .map(
        ({ b }, i) =>
          '<div class="result" role="option" id="hit-' +
          (i + start) +
          '" aria-posinset="' +
          (i + start + 1) +
          '" aria-setsize="' +
          rows.length +
          '" aria-selected="false">' +
          render(b) +
          "</div>",
      )
      .join("");
    results.insertAdjacentHTML("beforeend", html);
  }
  function mark(i) {
    results.children[cursor]?.setAttribute("aria-selected", "false");
    cursor = i;
    const item = results.children[i];
    if (item) {
      item.setAttribute("aria-selected", "true");
      input.setAttribute("aria-activedescendant", item.id);
    } else input.removeAttribute("aria-activedescendant");
  }
  function close() {
    if (panel.hidden) return;
    mark(-1);
    panel.hidden = true;
    input.setAttribute("aria-expanded", "false");
    root.classList.remove("expanded");
    if (root.contains(document.activeElement)) document.activeElement.blur();
    rows = [];
    results.replaceChildren();
  }
  function renderMatches() {
    clear.hidden = !input.value;
    shortcut.hidden = !!input.value;
    rows = matches(input.value);
    count.textContent = rows.length
      ? (input.value.trim() ? "Найдено · " : "Вся библиотека · ") + rows.length
      : "Ничего не найдено";
    results.replaceChildren();
    results.scrollTop = 0;
    panel.classList.toggle("empty", !rows.length);
    extend();
    mark(-1);
  }
  function reveal() {
    if (!panel.hidden) return;
    onOpen();
    panel.hidden = false;
    input.setAttribute("aria-expanded", "true");
    root.classList.add("expanded");
    renderMatches();
  }
  function open(term) {
    if (typeof term === "string") input.value = term;
    if (!panel.hidden && typeof term === "string") renderMatches();
    reveal();
    input.focus({ preventScroll: true });
    input.select();
  }
  function pick(i) {
    const hit = rows[i];
    if (!hit) return;
    close();
    choose(hit.b, input.value);
  }
  input.addEventListener("focus", reveal);
  input.addEventListener("input", renderMatches);
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "Enter") {
      e.preventDefault();
      pick(Math.max(cursor, 0));
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!rows.length) return;
      const next =
        e.key === "ArrowDown"
          ? Math.min(cursor + 1, rows.length - 1)
          : cursor < 0
            ? rows.length - 1
            : Math.max(cursor - 1, 0);
      while (next >= results.childElementCount) extend();
      mark(next);
      results.children[next].scrollIntoView({ block: "nearest" });
    }
  });
  results.addEventListener("scroll", () => {
    if (
      results.childElementCount < rows.length &&
      results.scrollTop + results.clientHeight + 80 >= results.scrollHeight
    )
      extend();
  });
  // Keep keyboard focus on the combobox, including during a scrollbar drag.
  root.addEventListener("mousedown", (e) => {
    if (e.target !== input) e.preventDefault();
  });
  results.addEventListener("click", (e) => {
    const row = e.target.closest("[role=option]");
    if (row) pick(Number(row.getAttribute("aria-posinset")) - 1);
  });
  clear.addEventListener("click", () => open(""));
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!root.contains(e.target)) close();
    },
    true,
  );
  root.addEventListener("focusout", (e) => {
    if (!root.contains(e.relatedTarget)) close();
  });
  window.addEventListener("blur", close);
  return {
    open,
    close,
    reset() {
      close();
      input.value = "";
      clear.hidden = true;
      shortcut.hidden = false;
    },
  };
}
