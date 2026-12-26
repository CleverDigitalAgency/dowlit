import { searchFilter, narratorCredit } from "./cabinet-shelves.js";
import { formatBytes } from "./core.js";
import {
  deleteImportedOriginal,
  forgetImportedOriginal,
  validateImportedOriginal,
} from "./import-originals.js";

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function reason(error) {
  if (error.name === "NotAllowedError" || error.name === "SecurityError")
    return "Нет доступа. Укажите папку с исходником и повторите проверку.";
  if (error.name === "NotFoundError") return "Исходник или копия не найдены.";
  return error.message || "Не удалось проверить файлы.";
}

// The selection and permission grants live only in this dialog. A fresh
// verification is required after changing either the selection or the folder.
export function openOriginals({
  rootId,
  root,
  groups,
  selectedKey,
  icon,
  filesCount,
  onChange,
}) {
  const dialog = element("dialog");
  dialog.id = "originals-dialog";
  dialog.setAttribute("aria-labelledby", "originals-title");
  dialog.innerHTML = `
    <div class="originals-head">
      <h2 id="originals-title">Исходники</h2>
      <button id="originals-close" class="icon-button" aria-label="Закрыть" autofocus>×</button>
    </div>
    <div class="originals-body">
      <p id="originals-info"></p>
      <div class="originals-tools" id="originals-tools">
        <input type="search" id="originals-search" placeholder="Книга, автор, чтец или файл" aria-label="Поиск по книге, автору, чтецу или файлу">
        <label><input type="checkbox" id="originals-all">Выбрать показанные</label>
        <button class="button button-small button-outline" id="originals-folder">Указать исходную папку</button>
      </div>
      <div id="originals-list"></div>
    </div>
      <label id="originals-agree" hidden><input type="checkbox" id="originals-accept">Понимаю, что выбранные исходники будут удалены с компьютера без возможности отмены в Dowlit.</label>
    <div class="originals-footer">
      <div id="originals-status" role="status" aria-live="polite"></div>
      <div class="originals-buttons">
        <button id="originals-back" class="button button-outline" hidden>Назад</button>
        <button id="originals-stop" class="button button-outline" hidden>Остановить</button>
        <button id="originals-check" class="button button-primary">Проверить копии</button>
        <button id="originals-review" class="button button-outline danger" hidden>Перейти к удалению</button>
        <button id="originals-delete" class="button danger" hidden disabled>Удалить исходники</button>
        <button id="originals-done" class="button button-primary" hidden>Готово</button>
      </div>
    </div>`;
  const get = (id) => dialog.querySelector("#originals-" + id);
  const list = get("list"),
    status = get("status"),
    all = get("all");
  const books = groups.map((book, index) => ({
    ...book,
    index,
    expanded: new Set(),
    entries: book.records.map((record) => ({
      visible: true,
      record,
      selected: record.matched && record.key === selectedKey,
      verified: false,
      error: "",
      removed: false,
      parent: null,
    })),
  }));
  if (selectedKey) {
    const target = books.find((b) => b.entries.some((e) => e.selected));
    if (target) {
      target.expanded.add("list");
      books.unshift(...books.splice(books.indexOf(target), 1));
    }
  }
  const entries = books.flatMap((b) => b.entries);
  let controller,
    phase = "list";
  const search = get("search");
  const shown = (e) => !e.removed && e.visible;
  const visible = () => entries.filter(shown);
  const selected = () => entries.filter((e) => !e.removed && e.selected);
  const size = (items) =>
    formatBytes(items.reduce((sum, e) => sum + e.record.size, 0));
  const total = (items) => filesCount(items.length) + " · " + size(items);
  function select(entry, value) {
    entry.selected = value && entry.record.matched;
    if (!entry.selected) entry.verified = false;
  }
  function sourcePath({ parent, record }) {
    return parent
      ? parent.name + "/" + record.originalPath.split("/").at(-1)
      : record.originalPath;
  }

  function controls() {
    const busy = Boolean(controller),
      choosing = phase === "list",
      reviewing = phase === "review";
    const items = selected();
    const available = visible().filter((e) => e.record.matched);
    const checked = items.length > 0 && items.every((e) => e.verified);
    all.checked = available.length > 0 && items.length === available.length;
    all.indeterminate = items.length > 0 && items.length < available.length;
    all.disabled = !available.length || busy;
    search.disabled = busy;
    get("close").disabled = busy;
    get("tools").hidden = !choosing;
    get("folder").hidden = !window.showDirectoryPicker;
    get("folder").disabled = busy || !items.length;
    get("stop").hidden = !busy;
    get("back").hidden = busy || choosing;
    get("done").hidden = phase !== "done";
    get("check").hidden = busy || !choosing || checked;
    get("check").disabled = !items.length;
    get("review").hidden = busy || !choosing || !checked;
    get("review").disabled = !checked;
    get("agree").hidden = !reviewing;
    get("accept").disabled = busy;
    get("delete").hidden = !reviewing;
    get("delete").disabled = busy || !get("accept").checked || !checked;
    if (choosing && !busy)
      status.textContent = items.length
        ? (checked ? "Проверено · " : "Выбрано · ") + total(items)
        : available.length
          ? "Отметьте книги или отдельные файлы"
          : "Нет доступных исходников";
  }

  function render() {
    const choosing = phase === "list",
      reviewing = phase === "review";
    const items = choosing ? visible() : entries.filter((e) => e.selected);
    get("title").textContent = choosing
      ? "Исходники"
      : reviewing
        ? "Удалить исходные файлы?"
        : "Результат";
    get("info").textContent = choosing
      ? "Копии хранятся в «" +
        root.name +
        "». Раскройте книгу для выбора отдельных файлов. Проверка ничего не удаляет."
      : reviewing
        ? "Удалим только перечисленные исходники. Копии в «" +
          root.name +
          "» останутся. " +
          (items.some((e) => e.record.retagged)
            ? "В некоторых копиях изменены теги. "
            : "") +
          "Перед удалением повторим проверку. Если файл изменился, пропустим его."
        : "Библиотечные копии сохранены. Папки и остальные файлы остались на месте.";
    list.replaceChildren();
    if (!items.length)
      list.append(
        element(
          "p",
          search.value
            ? "По этому запросу ничего не найдено."
            : "Сохранённых ссылок на исходники нет.",
        ),
      );
    const fragment = document.createDocumentFragment();
    for (const book of books) {
      const members = book.entries.filter(choosing ? shown : (e) => e.selected);
      if (!members.length) continue;
      fragment.append(
        book.entries.length > 1
          ? renderGroup(book, members)
          : renderFile(members[0], null, book),
      );
    }
    list.append(fragment);
    controls();
  }

  function renderFile(entry, onSelect, book) {
    const choosing = phase === "list";
    const { record, parent } = entry;
    const row = element("div", "", "original-item");
    const label = element(choosing ? "label" : "div", "", "original-main");
    if (choosing) {
      const input = element("input");
      input.type = "checkbox";
      input.checked = entry.selected;
      input.disabled = !record.matched || !!controller;
      input.onchange = () => {
        select(entry, input.checked);
        names.lastElementChild.textContent = noteText();
        onSelect?.();
        controls();
      };
      label.append(input);
    }
    const names = element("span", "", "original-names");
    const from = sourcePath(entry);
    if (book?.kind === "audio" && book.title)
      names.append(
        element(
          "strong",
          [book.title, book.author].filter(Boolean).join(" · "),
        ),
      );
    names.append(
      element("strong", from),
      element(
        "small",
        (record.matched ? "Копия · " : "Ожидалась копия · ") +
          root.name +
          "/" +
          record.path,
      ),
    );
    const noteText = () => {
      const note = entry.removed
        ? entry.error || "Исходник удалён"
        : entry.error ||
          (!record.matched
            ? "Копия изменилась или не найдена"
            : entry.verified
              ? "Проверено"
              : !record.handle && !parent
                ? "Укажите папку с исходником"
                : "Не проверено");
      return [
        formatBytes(record.size),
        record.retagged && "Теги копии обновлены",
        note,
      ]
        .filter(Boolean)
        .join(" · ");
    };
    names.append(
      element(
        "small",
        noteText(),
        entry.error || !record.matched ? "danger" : "",
      ),
    );
    label.append(names);
    row.append(label);
    if (choosing) {
      const forget = element("button", "Забыть", "original-link");
      forget.title = "Убрать связь с исходником, сохранив оба файла";
      forget.disabled = !!controller;
      forget.onclick = async () => {
        if (
          !window.confirm(
            "Забыть связь с «" +
              record.originalPath +
              "»? Оба файла останутся на месте.",
          )
        )
          return;
        try {
          await forgetImportedOriginal(record);
          entry.removed = true;
          entry.selected = false;
          render();
          await onChange();
        } catch (error) {
          status.textContent = reason(error);
        }
      };
      row.append(forget);
    }
    return row;
  }

  function renderGroup(book, members) {
    const choosing = phase === "list";
    const group = element("section", "", "original-book");
    const head = element("div", "", "original-book-head");
    const toggle = element("button", "", "original-book-toggle");
    const body = element("div", "", "original-book-files");
    body.id = "original-files-" + book.index;
    toggle.setAttribute("aria-controls", body.id);
    const checkbox = element("input", "", "original-book-select");
    checkbox.type = "checkbox";
    const count = book.entries.filter(
      (e) => !e.removed || (!choosing && e.selected),
    ).length;
    const partial = members.length < count;
    const scope = partial ? members.length + " из " + count : filesCount(count);
    const label = [
      book.title,
      book.author,
      narratorCredit(book.narrator),
      book.version,
    ]
      .filter(Boolean)
      .join(" · ");
    checkbox.setAttribute("aria-label", "Выбрать " + scope + " · " + label);
    checkbox.disabled = !!controller;
    if (choosing) head.append(checkbox);
    const art = element("span", "", "original-book-icon");
    art.append(icon(book.kind === "audio" ? "headphones" : "book"));
    const names = element("span", "", "original-names");
    names.append(element("strong", book.title));
    const credits = [book.author, narratorCredit(book.narrator), book.version]
      .filter(Boolean)
      .join(" · ");
    if (credits) names.append(element("small", credits));
    const folders = new Set(
      members.map((e) => {
        const path = sourcePath(e);
        return path.slice(0, Math.max(0, path.lastIndexOf("/")));
      }),
    );
    const location = folders.size === 1 ? [...folders][0] : "";
    if (location || !choosing)
      names.append(
        element(
          "small",
          location
            ? "Исходники · " + location
            : "Раскройте список для просмотра путей",
          "original-folder",
        ),
      );
    const summary = element("span", "", "original-book-summary");
    const feedback = element("small");
    summary.append(
      element("strong", scope),
      element("small", size(members)),
      feedback,
    );
    const arrow = element("span", "", "original-book-arrow");
    toggle.append(art, names, summary, arrow);
    head.append(toggle);
    group.append(head, body);

    function updateSummary() {
      const picked = members.filter((e) => e.selected);
      const errors = (choosing ? picked : members).filter(
        (e) => e.error,
      ).length;
      const checked = picked.filter((e) => e.verified).length;
      const deleted = members.filter((e) => e.removed).length;
      checkbox.checked = picked.length === members.length;
      checkbox.indeterminate = picked.length > 0 && !checkbox.checked;
      feedback.className = errors ? "danger" : "original-book-state";
      feedback.textContent =
        phase === "done"
          ? "Удалено " + deleted + " из " + members.length
          : errors
            ? "Ошибки · " + errors
            : checked
              ? "Проверено " + checked + " из " + members.length
              : picked.length
                ? "Выбрано " + picked.length + " из " + members.length
                : "";
      feedback.hidden = !feedback.textContent;
    }
    function showFiles() {
      const open = book.expanded.has(phase);
      toggle.setAttribute("aria-expanded", String(open));
      body.hidden = !open;
      // Large books don't create hundreds of DOM rows until requested.
      body.replaceChildren(
        ...(open ? members.map((e) => renderFile(e, updateSummary)) : []),
      );
    }
    toggle.onclick = () => {
      if (book.expanded.has(phase)) book.expanded.delete(phase);
      else book.expanded.add(phase);
      showFiles();
    };
    checkbox.onchange = () => {
      for (const e of members) select(e, checkbox.checked);
      updateSummary();
      showFiles();
      controls();
    };
    updateSummary();
    showFiles();
    return group;
  }

  async function process(remove) {
    const items = selected();
    if (
      controller ||
      !items.length ||
      (remove
        ? phase !== "review" ||
          !get("accept").checked ||
          items.some((e) => !e.verified)
        : phase !== "list")
    )
      return;
    controller = new AbortController();
    const { signal } = controller;
    const mode = remove ? "readwrite" : "read";
    let count = 0;
    try {
      // Request access directly from the user gesture before reading any files.
      const grants = new Map();
      for (const [index, entry] of items.entries()) {
        if (signal.aborted) break;
        const { record, parent } = entry;
        const target = parent || record.parent || record.handle;
        entry.verified = false;
        entry.error = "";
        status.textContent =
          (remove ? "Повторная проверка и удаление · " : "Проверяем · ") +
          (index + 1) +
          " из " +
          items.length;
        try {
          if (!grants.has(target)) {
            const request = target?.requestPermission?.({ mode });
            if (!index) render();
            grants.set(target, await request);
          }
          if (grants.get(target) === "denied")
            throw new DOMException("", "NotAllowedError");
          const options = { rootId, root, record, parent, signal };
          if (remove) {
            await deleteImportedOriginal({ ...options, confirmed: true });
            entry.removed = true;
          } else {
            await validateImportedOriginal(options);
            entry.verified = true;
          }
          count++;
        } catch (error) {
          if (remove && error.sourceRemoved) {
            entry.removed = true;
            count++;
          }
          entry.error = signal.aborted ? "Остановлено" : reason(error);
        }
      }
    } finally {
      controller = null;
      if (remove) {
        phase = "done";
        get("accept").checked = false;
        for (const item of items)
          if (!item.removed && !item.error) item.error = "Пропущено";
      }
      for (const book of books) {
        if (book.entries.some((e) => e.selected && e.error))
          book.expanded.add(phase);
      }
      render();
      status.textContent =
        (remove ? "Удалено " : "Проверено ") +
        count +
        " из " +
        items.length +
        (signal.aborted
          ? " · Остановлено"
          : count < items.length
            ? " · Проверьте отмеченные файлы"
            : "");
      if (remove) {
        get("done").focus();
        await onChange();
      } else if (count === items.length) get("review").focus();
    }
  }
  search.oninput = () => {
    // No hidden selection can reach the confirmation screen.
    const matches = searchFilter(search.value);
    for (const book of books) {
      for (const e of book.entries) {
        e.visible = matches(
          book.title,
          book.author,
          book.narrator,
          book.version,
          e.record.path,
          e.record.originalPath,
        );
        if (!e.visible) select(e, false);
      }
      const hits = book.entries.filter(shown).length;
      if (
        hits &&
        hits <= 3 &&
        hits < book.entries.length &&
        search.value.trim()
      )
        book.expanded.add("list");
    }
    render();
  };
  all.onchange = () => {
    for (const e of visible()) select(e, all.checked);
    render();
  };
  get("folder").onclick = async () => {
    const items = selected();
    if (!items.length || controller) return;
    const names = items.map(({ record }) =>
      record.originalPath.split("/").at(-1).normalize("NFC").toLowerCase(),
    );
    if (new Set(names).size !== items.length) {
      status.textContent = "Совпадают имена. Выберите файлы из одной папки.";
      return;
    }
    try {
      const parent = await window.showDirectoryPicker({
        id: "dowlit-originals",
        mode: "readwrite",
      });
      for (const e of items) {
        e.parent = parent;
        e.verified = false;
        e.error = "";
      }
      render();
    } catch (error) {
      if (error.name !== "AbortError") status.textContent = reason(error);
    }
  };
  get("check").onclick = () => process(false);
  get("review").onclick = () => {
    if (controller || get("review").disabled) return;
    phase = "review";
    for (const book of books) {
      const chosen = book.entries.filter((e) => e.selected);
      if (
        chosen.length &&
        (chosen.length < book.entries.length || chosen.length <= 3)
      )
        book.expanded.add("review");
      else book.expanded.delete("review");
    }
    get("accept").checked = false;
    render();
    status.textContent = "К удалению · " + total(selected());
    get("back").focus();
    dialog.querySelector(".originals-body").scrollTop = 0;
  };
  get("accept").onchange = controls;
  get("delete").onclick = () => process(true);
  get("back").onclick = () => {
    if (phase === "done")
      for (const e of entries) e.selected = e.verified = false;
    phase = "list";
    get("accept").checked = false;
    render();
  };
  get("stop").onclick = () => controller?.abort();
  get("done").onclick = get("close").onclick = () => dialog.close();
  dialog.oncancel = (event) => {
    if (controller) event.preventDefault();
  };
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  render();
  dialog.showModal();
  if (selectedKey) {
    const current = list.querySelector(".original-item input:checked");
    current?.focus({ preventScroll: true });
    current?.closest(".original-item").scrollIntoView({ block: "nearest" });
  }
}
