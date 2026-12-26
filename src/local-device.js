import { copyBook, copyPaths } from "./cabinet-copy.js";
import { narratorCredit } from "./cabinet-shelves.js";
import { formatBytes } from "./core.js";
import { fileExtension, getLibraryRootId, resolveFile } from "./local-files.js";

function message(error) {
  switch (error.name) {
    case "NotAllowedError":
    case "SecurityError":
      return "Проверьте доступ к библиотеке и разрешите запись в папку на устройстве.";
    case "NotFoundError":
    case "NotReadableError":
      return "Файл или папка недоступны. Проверьте подключение устройства и обновите библиотеку.";
    case "QuotaExceededError":
      return "На устройстве недостаточно свободного места.";
    case "NoModificationAllowedError":
      return "Запись в эту папку недоступна. Выберите другую папку.";
    default:
      return error.message || "Не удалось скопировать книгу.";
  }
}

// Validate the full edition before writing the first chapter. The file manager
// can stay open while the library is being reorganised in another application.
async function checkFiles(root, files, signal) {
  for (const file of files) {
    signal.throwIfAborted();
    const current = await (await resolveFile(root, file.path)).getFile();
    if (
      current.size !== file.size ||
      (file.lastModified != null && current.lastModified !== file.lastModified)
    )
      throw Error(
        "Файл изменился. Обновите библиотеку и повторите копирование. " +
          file.path,
      );
  }
}

export function openDeviceCopy({ book, root, filesCount, icon, onBusy }) {
  if (document.querySelector("#device-dialog[open]")) return;
  const audio = book.kind === "audio";
  const paths = book.paths.slice();
  const files = new Map(book.files.map((file) => [file.path, file]));
  const dialog = document.createElement("dialog");
  dialog.id = "device-dialog";
  dialog.setAttribute("aria-labelledby", "device-title");
  dialog.innerHTML = `
    <h2 id="device-title">Копия на устройство</h2>
    <div class="device-body">
      <div class="device-card">
        <span id="device-icon"></span>
        <div>
          <h3 id="device-book"></h3>
          <p id="device-author"></p>
          <strong id="device-summary"></strong>
        </div>
      </div>
      <label id="device-choice" hidden>Формат книги<select id="device-format"></select></label>
      <p id="device-destination"></p>
      <details id="device-preview"><summary>Имена файлов на устройстве</summary><ul id="device-list"></ul></details>
      <p id="device-hint">Выберите папку подключённого диска или ридера. При совпадении имён новая копия получит номер. Файлы в библиотеке останутся на месте.</p>
    </div>
    <div class="device-footer">
      <progress id="device-progress" aria-label="Копирование" hidden></progress>
      <p id="device-status" role="status" aria-live="polite"></p>
      <div class="device-buttons">
        <button id="device-close" class="button button-outline">Отмена</button>
        <button id="device-stop" class="button button-outline" hidden>Остановить</button>
        <button id="device-pick" class="button button-primary" autofocus>Выбрать папку на устройстве</button>
      </div>
    </div>`;
  const get = (id) => dialog.querySelector("#device-" + id);
  const format = get("format"),
    picker = get("pick"),
    close = get("close"),
    stop = get("stop"),
    status = get("status"),
    bar = get("progress"),
    preview = get("preview"),
    destination = get("destination");
  get("book").textContent = book.title;
  get("author").textContent = [
    book.author,
    audio && narratorCredit(book.narrator),
    audio && book.version,
  ]
    .filter(Boolean)
    .join(" · ");
  get("icon").append(icon(audio ? "headphones" : "book"));
  picker.prepend(icon("folder"));
  if (!audio && paths.length > 1) {
    get("choice").hidden = false;
    for (const path of paths) {
      const ext = files.get(path)?.extension || fileExtension(path);
      format.add(
        new Option(ext.toUpperCase() + " · " + path.split("/").at(-1), path),
      );
    }
  }
  let task, selection, outputs;
  function showOutput(names, target) {
    outputs = names;
    const folder = names.length > 1 ? names[0].split("/")[0] : "";
    destination.textContent =
      (target
        ? "На устройстве · " + target + "/"
        : folder
          ? "Будет создана папка · "
          : "Имя на устройстве · ") + (folder || names[0]);
    preview.hidden = names.length < 2;
    get("list").replaceChildren();
    if (preview.open) showNames();
  }
  function showNames() {
    if (!preview.open || get("list").childElementCount) return;
    const fragment = document.createDocumentFragment();
    for (const name of outputs) {
      const item = document.createElement("li");
      item.textContent = name.split("/").at(-1);
      fragment.append(item);
    }
    get("list").append(fragment);
  }
  function feedback(text, error = false) {
    status.textContent = text;
    status.classList.toggle("danger", error);
  }
  function prepare() {
    if (task) return;
    feedback("");
    picker.disabled = true;
    try {
      selection = audio || paths.length <= 1 ? paths : [format.value];
      if (selection.some((path) => !files.has(path)))
        throw Error("Состав книги изменился. Обновите библиотеку.");
      const bytes = selection.reduce(
        (sum, path) => sum + files.get(path).size,
        0,
      );
      get("summary").textContent = [
        filesCount(selection.length),
        formatBytes(bytes),
        audio && selection.length > 1 && "В порядке плеера",
      ]
        .filter(Boolean)
        .join(" · ");
      showOutput(copyPaths(book, selection));
      if (!window.showDirectoryPicker)
        throw Error("В этом браузере выбор папки недоступен.");
      picker.disabled = false;
    } catch (error) {
      preview.hidden = true;
      destination.textContent = "";
      feedback(message(error), true);
    }
  }
  picker.onclick = async () => {
    if (task || picker.disabled) return;
    const { signal } = (task = new AbortController());
    const selected = selection.slice();
    let target,
      completed = 0,
      success = false;
    picker.disabled = format.disabled = close.disabled = true;
    feedback("");
    try {
      onBusy?.(true);
      target = await window.showDirectoryPicker({
        id: "dowlit-device",
        mode: "readwrite",
      });
      picker.hidden = close.hidden = get("hint").hidden = true;
      stop.hidden = stop.disabled = bar.hidden = false;
      stop.focus();
      bar.removeAttribute("value");
      feedback("Проверяем файлы…");
      if (await root.isSameEntry(target))
        throw Error("Выберите другую папку. Это ваша библиотека.");
      const rootId = getLibraryRootId(root);
      if (rootId && book.rootId !== rootId)
        throw Error("Папка библиотеки изменилась. Откройте книгу заново.");
      await checkFiles(
        root,
        selected.map((path) => files.get(path)),
        signal,
      );
      bar.max = selected.length;
      const written = await copyBook(
        book,
        selected,
        root,
        target,
        (done, total) => {
          completed = done;
          bar.value = done;
          feedback(
            "Копирование · " + done + " из " + total + " · " + target.name,
          );
        },
        signal,
      );
      success = true;
      showOutput(written, target.name);
      feedback(
        "Скопировано " +
          completed +
          " из " +
          selected.length +
          " · " +
          target.name,
      );
    } catch (error) {
      if (!target && error.name === "AbortError") return;
      const detail = signal.aborted
        ? "Копирование остановлено."
        : message(error);
      feedback(
        detail +
          (completed
            ? " Скопировано " + completed + " из " + selected.length + "."
            : ""),
        !signal.aborted,
      );
    } finally {
      const finished = success || completed > 0;
      task = null;
      onBusy?.(false);
      bar.hidden = stop.hidden = true;
      picker.hidden = get("hint").hidden = format.disabled = finished;
      picker.disabled = close.hidden = close.disabled = false;
      close.textContent = success ? "Готово" : finished ? "Закрыть" : "Отмена";
      (finished ? close : picker).focus();
    }
  };
  stop.onclick = () => {
    stop.disabled = true;
    task?.abort();
    feedback("Останавливаем копирование…");
  };
  preview.ontoggle = showNames;
  format.onchange = prepare;
  close.onclick = () => dialog.close();
  dialog.oncancel = (event) => {
    if (task) event.preventDefault();
  };
  dialog.onclose = () => dialog.remove();
  prepare();
  document.body.append(dialog);
  dialog.showModal();
}
