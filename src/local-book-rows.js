import { formatBytes } from "./core.js";
import { narratorCredit } from "./cabinet-shelves.js";

// Sorting and filtering affect the visible rows, never the playlist used by
// the book actions. A checkbox only selects files shown by the current filter.
export function visibleBooks(books, visible, sort) {
  const shown = new Set(visible.map((row) => row.id));
  const groups = [];
  for (const book of books) {
    const members = book.files.filter((row) => shown.has(row.id));
    if (members.length) groups.push({ book, members });
  }
  const compare = new Intl.Collator("ru", {
    numeric: true,
    sensitivity: "base",
  }).compare;
  return groups.sort(({ book: a }, { book: b }) => {
    const diff =
      sort === "size"
        ? b.size - a.size
        : sort === "modified"
          ? b.updatedAt - a.updatedAt
          : sort === "name"
            ? compare(a.title, b.title)
            : compare(a.paths[0], b.paths[0]);
    return diff || compare(a.title, b.title) || compare(a.paths[0], b.paths[0]);
  });
}

function element(tag, cls, text) {
  const node = document.createElement(tag);
  node.className = cls;
  if (text) node.textContent = text;
  return node;
}

export function renderBookRows({
  list,
  groups,
  selected,
  expanded,
  icon,
  filesCount,
  renderRow,
  renderSelection,
  edit,
  optimize,
  send,
  displayError,
  revealMatches,
}) {
  const controls = [];
  const fragment = document.createDocumentFragment();
  for (const [index, { book, members }] of groups.entries()) {
    if (book.kind === "file") {
      fragment.append(renderRow(members[0]));
      continue;
    }
    const audio = book.kind === "audio";
    const section = element("section", "local-book");
    const head = element("div", "local-book-head");
    const selection = element("input", "local-book-select");
    const toggle = element("button", "local-book-toggle");
    const body = element("div", "local-book-files");
    const partial = members.length !== book.files.length;
    const count = filesCount(book.files.length);
    const label = [
      book.title,
      book.author,
      narratorCredit(book.narrator),
      book.version,
    ]
      .filter(Boolean)
      .join(" · ");
    const scope = partial
      ? "Показано " + members.length + " из " + book.files.length
      : count;
    selection.type = "checkbox";
    selection.setAttribute("aria-label", "Выбрать · " + label + " · " + scope);
    selection.title = partial
      ? "Выбрать показанные файлы этой книги"
      : "Выбрать книгу целиком";
    toggle.type = "button";
    body.id = "book-files-" + index;
    toggle.setAttribute("aria-controls", body.id);
    toggle.setAttribute("aria-label", "Файлы книги · " + label + " · " + scope);
    const symbol = element("span", "local-book-symbol");
    symbol.append(icon(audio ? "headphones" : "book"));
    const names = element("span", "local-book-names");
    const credits = [book.author, narratorCredit(book.narrator), book.version]
      .filter(Boolean)
      .join(" · ");
    names.append(
      element("strong", "", book.title),
      element("small", "", credits),
    );
    toggle.title = label;
    const stats = element("span", "local-book-stats");
    const caption = element("small", "", formatBytes(book.size));
    const caret = element("span", "local-book-caret");
    stats.append(element("strong", "", scope), caption);
    toggle.append(caret, symbol, names, stats);

    const actions = element("div", "local-book-actions");
    function action(cls, text, glyph, handler) {
      const b = element("button", "button button-small button-outline " + cls);
      b.type = "button";
      b.title = text + " · " + book.title + " · " + count;
      b.setAttribute("aria-label", b.title);
      b.append(icon(glyph), document.createTextNode(text));
      b.onclick = async () => {
        try {
          await handler(book);
        } catch (error) {
          displayError(error);
        }
      };
      return b;
    }
    const editor = action(
      "local-book-edit",
      audio ? "Имена и теги" : "Переименовать",
      audio ? "tag" : "edit",
      edit,
    );
    const device = action("local-book-send", "На устройство", "send", send);
    const full = element("span", "local-book-scope", "Вся книга");
    const check = action(
      "local-book-optimize",
      "Оптимизировать",
      "sparkles",
      optimize,
    );
    actions.append(full, check, editor, device);
    head.append(selection, toggle, actions);
    section.append(head, body);
    fragment.append(section);

    let open =
      expanded.has(book.key) ||
      (revealMatches && partial && members.length <= 3);
    function disclosure() {
      toggle.setAttribute("aria-expanded", String(open));
      body.hidden = !open;
      body.replaceChildren(...(open ? members.map(renderRow) : []));
    }
    toggle.onclick = () => {
      open = !open;
      if (open) expanded.add(book.key);
      else expanded.delete(book.key);
      disclosure();
    };
    selection.onchange = () => {
      for (const row of members) {
        if (selection.checked) selected.add(row.id);
        else selected.delete(row.id);
      }
      if (open)
        for (const box of body.querySelectorAll("[data-select-id]"))
          box.checked = selection.checked;
      renderSelection();
    };
    controls.push((busy) => {
      const n = members.reduce(
        (sum, row) => sum + Number(selected.has(row.id)),
        0,
      );
      selection.checked = n === members.length;
      selection.indeterminate = n > 0 && !selection.checked;
      full.hidden = !partial && !selection.indeterminate;
      section.classList.toggle("has-selection", n > 0);
      caption.textContent = n
        ? "Выбрано " + n + " из " + members.length
        : formatBytes(book.size);
      check.disabled =
        editor.disabled =
        device.disabled =
        selection.disabled =
          busy;
    });
    disclosure();
  }
  list.replaceChildren(fragment);
  return (busy) => {
    for (const update of controls) update(busy);
  };
}
