import { icon } from "./cabinet-icons.js";
import { formatBytes } from "./core.js";
import {
  copyImports,
  inspectSources,
  LIBRARY_MASK,
  planImport,
  validateFilingMask,
} from "./import-files.js";

const preferenceKey = (rootId) => "dowlit-import:" + rootId;
function preference(rootId) {
  try {
    const saved = JSON.parse(localStorage.getItem(preferenceKey(rootId)));
    if (typeof saved?.mask === "string" && rootId) {
      validateFilingMask(saved.mask);
      return {
        mask: saved.mask,
        auto: saved.auto === true && Boolean(saved.mask),
      };
    }
  } catch {}
  return { mask: LIBRARY_MASK, auto: false };
}
export const loadImportRule = (rootId) => preference(rootId).mask;
export function loadAutoRule(rootId) {
  const saved = preference(rootId);
  return saved.auto === true ? saved.mask : "";
}

// Chrome only grants access to drop items within the synchronous event. Get
// all handles now, even when choosing a destination will involve another UI.
export function captureDrop(dataTransfer) {
  const items = Array.from(dataTransfer.items || []).filter(
    (item) => item.kind === "file",
  );
  if (!items.length) return Array.from(dataTransfer.files || []);
  return Promise.all(
    items.map((item) => {
      const fallback = item.getAsFile?.();
      try {
        return Promise.resolve(item.getAsFileSystemHandle?.()).then(
          (handle) => handle || fallback,
          () => fallback,
        );
      } catch {
        return fallback;
      }
    }),
  ).then((files) => files.filter(Boolean));
}

const presets = [
  ["Как в библиотеке", LIBRARY_MASK],
  ["Как есть", ""],
  ["По автору", "{author}/{filename}"],
  ["По альбому", "{author}/{album}/{filename}"],
  ["По формату", "{ext}/{filename}"],
];

function importDialog() {
  const dialog = document.createElement("dialog");
  dialog.className = "sheet";
  dialog.id = "import-dialog";
  dialog.setAttribute("aria-labelledby", "import-title");
  dialog.innerHTML = `
    <div class="shead"><h2 id="import-title">Добавить книги</h2>
      <button id="import-close" class="icon" aria-label="Закрыть">${icon("X")}</button>
    </div>
    <div class="content">
      <section id="import-zone">
        <strong>Перетащите книги или папки сюда</strong>
        <div class="import-actions">
          <button class="alt" id="import-pick" autofocus>${icon("BookOpen")}Выбрать файлы</button>
          <button class="alt" id="import-directory">${icon("FolderOpen")}Выбрать папку</button>
          <input type="file" multiple hidden id="import-files">
          <input type="file" webkitdirectory multiple hidden id="import-folder">
        </div>
        <p>Копируем в <b id="import-root"></b>. Оригиналы останутся на месте. Проверить их можно в разделе «Файлы → Исходники».</p>
      </section>
      <section id="import-rules">
        <label for="import-mask">Имена и папки</label>
        <div class="import-actions" id="import-presets"></div>
        <input id="import-mask" type="text" maxlength="500" spellcheck="false" autocomplete="off"
          placeholder="Сохранить имена и вложенные папки" aria-describedby="import-help">
        <details id="import-help"><summary>Как составить маску</summary>
          <p>«Как в библиотеке» читает автора, название книги и порядок дорожек. Пример — <code>Автор/Книга/mp3-128/001 — Введение.mp3</code>. Без названия главы останется <code>001.mp3</code>. Если сведений о книге недостаточно, сохранятся исходные имена и папки.</p>
          <p>Пример для аудио <code>{author}/{album}/{track:02} — {title}</code>. Косая черта задаёт папки от корня библиотеки. Без неё сохраняются исходные папки. Расширение добавится само.</p>
          <p>Имя файла — <code>{filename}</code>, формат — <code>{ext}</code>. Ещё есть <code>{series}</code>, <code>{seriesIndex}</code>, <code>{narrator}</code>, <code>{year}</code>. Вместо отсутствующих данных может появиться «_».</p>
        </details>
        <label class="import-check" id="import-tags" hidden>
          <input type="checkbox" id="import-normalize">
          <span>Обновить теги в аудиокопиях при добавлении
            <small>Автор, альбом и сквозная нумерация. Теги исходных файлов останутся прежними.</small>
          </span>
        </label>
        <label class="import-check"><input type="checkbox" id="import-auto">
          <span>Автоматически перемещать по маске новые файлы из этой папки</span>
        </label>
        <div class="import-actions">
          <button id="import-save" class="alt">Сохранить правило</button>
          <span id="import-saved" role="status"></span>
        </div>
      </section>
      <p id="import-message" role="alert" hidden></p>
      <div id="import-quality" hidden>
        <button class="alt" id="import-compare">Сравнить MP3 с ZIP</button>
        <div id="import-comparison" role="status"></div>
      </div>
      <label id="import-duplicates" class="import-check" hidden>
        <input type="checkbox" id="import-include-duplicates">
        <span>Добавить и совпадающие файлы</span>
      </label>
      <div id="import-plan"></div>
      <button class="alt" id="import-more" hidden>Показать ещё</button>
    </div>
    <footer>
      <div id="import-summary" role="status"></div>
      <button class="alt" id="import-cancel">Отмена</button>
      <button class="mainact" id="import-start" disabled>Добавить</button>
    </footer>`;
  document.querySelector(".dl-room").append(dialog);
  return dialog;
}

export async function openImport({ rootId, root, rows, drop, onDone }) {
  const sources = drop?.items ? captureDrop(drop) : drop;
  const dialog = importDialog();
  const get = (id) => dialog.querySelector("#import-" + id);
  const mask = get("mask"),
    auto = get("auto"),
    summary = get("summary"),
    list = get("plan"),
    message = get("message"),
    start = get("start"),
    close = get("close"),
    cancel = get("cancel"),
    save = get("save"),
    more = get("more");
  const duplicates = get("include-duplicates");
  const saved = preference(rootId);
  let library = saved.mask === LIBRARY_MASK;
  mask.value = library ? "" : saved.mask;
  const normalize = get("normalize");
  auto.checked = saved.auto === true;
  get("root").textContent = "«" + root.name + "»";
  let files = [],
    skipped = 0,
    plan = [],
    shown = 0;
  let task,
    copying = false,
    reading = false,
    timer;
  // Keep explicit exclusions even if the user temporarily types an invalid
  // template. Commit only the exact mask and duplicate choice just previewed.
  const excluded = new WeakSet();
  let planMask = "",
    planTags = false,
    planDuplicates = false;
  const rule = () => (library ? LIBRARY_MASK : mask.value.trim());
  const normalizeTags = () => rule() === LIBRARY_MASK && normalize.checked;
  for (const [title, value] of presets) {
    const button = document.createElement("button");
    button.textContent = title;
    button.value = value;
    button.onclick = () => {
      library = value === LIBRARY_MASK;
      mask.value = library ? "" : value;
      updateMask();
    };
    get("presets").append(button);
  }

  function preferences() {
    const smart = rule() === LIBRARY_MASK;
    mask.placeholder = smart
      ? "Автор / Книга / формат / 001 — Глава.mp3"
      : "Сохранить имена и вложенные папки";
    get("tags").hidden =
      !smart || !plan.some((item) => item.to && item.taggable);
    if (!smart) normalize.checked = false;
    for (const button of get("presets").children)
      button.setAttribute("aria-pressed", String(button.value === rule()));
    if (!rule()) auto.checked = false;
    auto.disabled = !rule() || Boolean(task);
    const dirty = rule() !== saved.mask || auto.checked !== saved.auto;
    save.disabled = !rootId || !dirty || Boolean(task);
    get("saved").textContent = dirty
      ? "Изменения не сохранены"
      : saved.auto
        ? "Автоперенос включён"
        : "Автоперенос выключен";
  }
  function warn(text = "") {
    message.textContent = text;
    message.hidden = !text;
    if (text) message.scrollIntoView({ block: "nearest" });
  }
  save.onclick = () => {
    try {
      validateFilingMask(rule());
      const data = { mask: rule(), auto: auto.checked };
      localStorage.setItem(preferenceKey(rootId), JSON.stringify(data));
      window.dispatchEvent(
        new CustomEvent("dowlit-ui-change", { detail: rootId }),
      );
      Object.assign(saved, data);
      preferences();
      get("saved").textContent = "Правило сохранено для этой папки";
      warn();
    } catch (error) {
      warn(error.message);
    }
  };
  auto.onchange = preferences;

  function totals() {
    const queue = plan.filter((item) => item.to && !item.skip);
    const bytes = queue.reduce((total, item) => total + item.source.size, 0);
    const omitted = plan.length + skipped - queue.length;
    summary.textContent = queue.length
      ? "К добавлению " + queue.length + " · " + formatBytes(bytes)
      : files.length || skipped
        ? "Нечего добавлять"
        : "Книги, аудио и ZIP";
    if (omitted) summary.textContent += " · Пропущено " + omitted;
    start.disabled =
      !queue.length ||
      Boolean(task) ||
      planMask !== rule() ||
      planTags !== normalizeTags() ||
      planDuplicates !== duplicates.checked;
  }

  function showMore() {
    const batch = document.createDocumentFragment();
    for (const item of plan.slice(shown, shown + 80)) {
      const label = document.createElement("label");
      label.className = "import-row";
      const check = document.createElement("input"),
        description = document.createElement("span"),
        from = document.createElement("small"),
        result = document.createElement("span");
      check.type = "checkbox";
      check.checked = Boolean(item.to) && !item.skip;
      check.disabled = !item.to;
      check.onchange = () => {
        item.skip = !check.checked;
        if (item.skip) excluded.add(item.source);
        else excluded.delete(item.source);
        totals();
      };
      if (item.renamed) label.dataset.status = "renamed";
      if (!item.to) label.dataset.status = "skipped";
      from.textContent =
        item.from +
        (item.source.size ? " · " + formatBytes(item.source.size) : "");
      result.textContent =
        item.conflict ||
        (item.duplicate
          ? "Совпадает с «" + item.duplicate + "»"
          : (item.sameAs ? "Совпадает с «" + item.sameAs + "». " : "") +
            (item.renamed ? "Имя занято → " : "→ ") +
            item.to);
      if (item.to && item.tags) {
        const { track, total, format } = item.tags;
        const value = format.startsWith("mp3")
          ? String(track).padStart(Math.max(3, String(total).length), "0")
          : track;
        result.textContent += " · Теги " + value + "/" + total;
      } else if (item.to && item.kept && !item.renamed)
        result.textContent += " · Как есть";
      description.append(from, result);
      label.append(check, description);
      batch.append(label);
      shown++;
    }
    list.append(batch);
    more.hidden = shown >= plan.length;
  }
  more.onclick = showMore;
  function controls() {
    for (const control of dialog.querySelectorAll(
      "section button,section input",
    ))
      control.disabled = reading || copying;
    list.inert = Boolean(task);
    more.disabled = Boolean(task);
    duplicates.disabled = Boolean(task);
    get("compare").disabled = Boolean(task);
    get("quality").hidden =
      !files.some((f) => f.extension === "zip") ||
      !files.some((f) => f.extension === "mp3");
    close.disabled = copying;
    cancel.textContent = task ? "Остановить" : "Отмена";
    preferences();
    totals();
  }

  async function prepare(pending) {
    clearTimeout(timer);
    if (copying) return;
    task?.abort();
    reading = Boolean(pending);
    const controller = (task = new AbortController()),
      { signal } = controller;
    warn();
    controls();
    try {
      if (pending) {
        summary.textContent = "Читаем файлы…";
        const result = await inspectSources(root, await pending, {
          signal,
          onProgress: ({ count }) => {
            summary.textContent = "Проверяем файлы · " + count;
          },
        });
        signal.throwIfAborted();
        files.push(...result.files);
        get("comparison").replaceChildren();
        skipped += result.skipped;
        if (!result.files.length)
          warn("Здесь нет доступных книг, аудиофайлов или архивов.");
      }
      summary.textContent = "Проверяем имена…";
      const current = rule();
      const requestedTags = normalizeTags();
      const next = await planImport(root, rows, files, current, {
        signal,
        includeDuplicates: duplicates.checked,
        normalizeTags: requestedTags,
      });
      signal.throwIfAborted();
      planMask = current;
      planTags = requestedTags;
      planDuplicates = duplicates.checked && next.some((item) => item.sameAs);
      plan = next;
      for (const item of plan) item.skip = excluded.has(item.source);
    } catch (error) {
      if (!signal.aborted) {
        planDuplicates = false;
        plan = [];
        warn(error.message);
      }
    } finally {
      if (task === controller) {
        task = null;
        reading = false;
        list.replaceChildren();
        get("duplicates").hidden = !plan.some(
          (item) => item.duplicate || item.sameAs,
        );
        duplicates.checked = planDuplicates;
        shown = 0;
        showMore();
        controls();
      }
    }
  }
  function updateMask() {
    clearTimeout(timer);
    task?.abort();
    preferences();
    start.disabled = true;
    list.inert = true;
    if (files.length) timer = setTimeout(() => prepare(), 220);
    else warn();
  }
  mask.oninput = () => {
    library = false;
    updateMask();
  };
  normalize.onchange = () => prepare();
  duplicates.onchange = () => prepare();
  get("compare").onclick = async () => {
    if (task) return;
    const controller = (task = new AbortController());
    reading = true;
    const out = get("comparison");
    controls();
    out.textContent = "Сверяем содержимое…";
    try {
      const { recommendImportMp3 } = await import("./import-quality.js");
      const choices = await recommendImportMp3(files, {
        signal: controller.signal,
        onProgress: ({ path }) => {
          out.textContent = "Проверяем " + path;
        },
      });
      controller.signal.throwIfAborted();
      out.replaceChildren();
      if (!choices.length)
        out.textContent =
          "Не нашли комплектов, которые можно уверенно сопоставить.";
      for (const choice of choices) {
        const info = document.createElement("p");
        info.textContent =
          choice.archivePath +
          " · ZIP " +
          choice.archiveBitrate +
          " кбит/с, отдельные MP3 " +
          choice.directBitrate +
          " кбит/с. " +
          choice.reason;
        out.append(info);
      }
    } catch (error) {
      out.textContent = controller.signal.aborted
        ? "Проверка остановлена"
        : error.message;
    } finally {
      if (task === controller) {
        task = null;
        reading = false;
        controls();
      }
    }
  };

  for (const id of ["files", "folder"]) {
    const input = get(id);
    input.onchange = () => {
      const items = Array.from(input.files);
      input.value = "";
      if (items.length) prepare(items);
    };
  }
  get("pick").onclick = async () => {
    if (!window.showOpenFilePicker) return get("files").click();
    try {
      const files = await window.showOpenFilePicker({
        multiple: true,
        id: "dowlit-import-files",
      });
      if (dialog.open && files.length) prepare(files);
    } catch (error) {
      if (error.name === "SecurityError") return get("files").click();
      if (error.name !== "AbortError") warn(error.message);
    }
  };
  get("directory").onclick = async () => {
    if (!window.showDirectoryPicker) return get("folder").click();
    try {
      const dir = await window.showDirectoryPicker({
        id: "dowlit-import",
        mode: "read",
      });
      if (dialog.open) prepare([dir]);
    } catch (error) {
      if (error.name !== "AbortError") warn(error.message);
    }
  };
  dialog.ondragover = (event) => {
    event.stopPropagation();
    event.preventDefault();
    event.dataTransfer.dropEffect = task ? "none" : "copy";
    get("zone").classList.toggle("dragging", !task);
  };
  dialog.ondragleave = (event) => {
    if (!dialog.contains(event.relatedTarget))
      get("zone").classList.remove("dragging");
  };
  dialog.ondrop = (event) => {
    event.stopPropagation();
    event.preventDefault();
    get("zone").classList.remove("dragging");
    if (!task) prepare(captureDrop(event.dataTransfer));
  };

  start.onclick = async () => {
    if (task || start.disabled) return;
    copying = true;
    task = new AbortController();
    controls();
    warn();
    summary.textContent = "Готовим копирование…";
    try {
      const {
        copied,
        retagged,
        errors,
        cancelled,
        warnings = [],
      } = await copyImports(root, plan, {
        rootId,
        signal: task.signal,
        onProgress: ({ completed, total }) => {
          summary.textContent = "Копируем " + (completed + 1) + " из " + total;
        },
      });
      if (copied.length) {
        summary.textContent = "Обновляем полки…";
        cancel.disabled = true;
        const done = new Set(copied);
        const completed = plan.filter((item) => done.has(item.to));
        rows = rows.concat(
          completed.map(
            (item) =>
              retagged?.get(item.to) || {
                path: item.to,
                fingerprint: item.source.fingerprint,
              },
          ),
        );
        const transferred = new Set(completed.map((item) => item.source));
        files = files.filter((file) => !transferred.has(file));
        get("comparison").replaceChildren();
        duplicates.checked = false;
        await onDone?.();
      }
      if (!cancelled && !errors.length && !warnings.length) {
        dialog.close();
        return;
      }
      task = null;
      copying = false;
      await prepare();
      warn(
        (cancelled ? "Остановлено. " : "") +
          "Добавлено файлов — " +
          copied.length +
          (warnings.length
            ? ". Предупреждений — " +
              warnings.length +
              ". " +
              warnings[0].message
            : "") +
          (errors.length
            ? ". Ошибок — " +
              errors.length +
              ". " +
              errors[0].path +
              " · " +
              errors[0].message
            : ""),
      );
    } catch (error) {
      plan = [];
      list.replaceChildren();
      warn(error.message);
    } finally {
      cancel.disabled = false;
      copying = false;
      task = null;
      controls();
    }
  };
  function dismiss() {
    task?.abort();
    if (!copying) dialog.close();
  }
  close.onclick = dismiss;
  cancel.onclick = () => (task ? task.abort() : dialog.close());
  dialog.oncancel = (event) => {
    event.preventDefault();
    dismiss();
  };
  dialog.onkeydown = (event) => event.stopPropagation();
  const beforeUnload = (event) => {
    if (copying) {
      event.preventDefault();
      event.returnValue = true;
    }
  };
  window.addEventListener("beforeunload", beforeUnload);
  controls();
  dialog.showModal();
  if (sources) prepare(sources);
  await new Promise((resolve) => {
    dialog.onclose = resolve;
  });
  window.removeEventListener("beforeunload", beforeUnload);
  clearTimeout(timer);
  task?.abort();
  dialog.remove();
}
