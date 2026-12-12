import { groupTracks } from "./audio-index.js";
import { regroupAudio } from "./audio-catalog.js";
import { formatBytes } from "./core.js";

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function check(checked, action) {
  const box = el("input");
  box.type = "checkbox";
  box.checked = checked;
  box.onchange = () => action(box.checked);
  return box;
}

export function openGroups({
  rootId,
  root,
  rows,
  editions,
  selectedPaths,
  pauseForEdit,
  onDone,
}) {
  if (document.getElementById("audio-groups-dialog")) return;
  const dialog = el("dialog");
  dialog.id = "audio-groups-dialog";
  dialog.setAttribute("aria-labelledby", "ag-heading");
  dialog.innerHTML = `
    <header>
      <h2 id="ag-heading">Группировка аудиокниг</h2>
      <p>Выберите главы, которые хотите объединить в книгу или разделить. Файлы и теги на диске останутся без изменений.</p>
    </header>
    <div class="ag-main">
      <div class="ag-library">
        <input id="ag-search" type="search" placeholder="Книга, автор или путь к файлу" aria-label="Поиск по аудиофайлам">
        <div class="ag-toolbar">
          <label><input type="checkbox" id="ag-all"> Все найденные</label>
          <button class="button button-small button-outline" id="ag-clear">Снять выбор</button>
        </div>
        <div id="ag-list"></div>
      </div>
      <div class="ag-options">
        <fieldset>
          <legend>Как собрать книги</legend>
          <label><input name="group" type="radio" value="named" checked> В одну книгу</label>
          <label class="ag-name">Название аудиокниги
            <input id="ag-title" type="text" maxlength="256" placeholder="Введите название">
          </label>
          <label><input name="group" type="radio" value="folders"> По книге на папку</label>
          <label><input name="group" type="radio" value="files"> Каждый файл отдельно</label>
        </fieldset>
        <section class="ag-result">
          <strong id="ag-count"></strong>
          <div id="ag-preview"></div>
        </section>
        <p>Закладки и история останутся с главами. При объединении продолжите с последнего места, остальные позиции попадут в закладки.</p>
        <p id="ag-excluded" hidden>Книги, связанные с ЛитРес, и файлы других типов в выбор не входят.</p>
      </div>
    </div>
    <footer>
      <div role="status"><strong id="ag-selected"></strong><p id="ag-error"></p></div>
      <button id="ag-cancel" class="button button-outline">Отмена</button>
      <button id="ag-apply" class="button button-primary" disabled>Применить</button>
    </footer>`;
  const get = (id) => dialog.querySelector("#ag-" + id);
  const paths = new Set(selectedPaths);
  const library = new Set(
    rows.filter((r) => r.kind === "audio").map((r) => r.path),
  );
  const items = editions
    .filter((e) => e.rootId === rootId && e.bookId?.startsWith("local:"))
    .flatMap((e) =>
      e.tracks
        .filter((t) => library.has(t.path))
        .map((t) => ({
          ...t,
          editionId: e.id,
          book: e.title,
          search: [e.title, e.author, t.path, t.title]
            .join(" ")
            .toLocaleLowerCase("ru"),
        })),
    );
  const selected = new Set(
    items.filter((t) => paths.has(t.path)).map((t) => t.id),
  );
  const title = get("title"),
    error = get("error"),
    list = get("list"),
    all = get("all");
  get("excluded").hidden =
    paths.size === selected.size && items.length === library.size;
  let mode = "named",
    typed = false,
    busy = false,
    playing = "",
    shown = [],
    limit = 200;
  const channel = new BroadcastChannel("dowlit-player");
  channel.onmessage = ({ data }) => {
    if (data?.event !== "status" || busy) return;
    const current =
      data.playing && data.rootId === rootId ? data.editionId : "";
    if (current !== playing) {
      playing = current;
      update();
    }
  };
  channel.postMessage({ action: "status" });
  function chosen() {
    return items.filter((t) => selected.has(t.id));
  }
  function update() {
    const tracks = chosen();
    if (!typed)
      title.value =
        tracks.length &&
        tracks.every((t) => t.editionId === tracks[0].editionId)
          ? tracks[0].book.slice(0, title.maxLength)
          : "";
    const groups = groupTracks(tracks, mode, title.value, root.name);
    const blocked = tracks.some((t) => t.editionId === playing);
    const count = shown.filter((t) => selected.has(t.id)).length;
    all.checked = !!count && count === shown.length;
    all.indeterminate = !!count && count < shown.length;
    all.disabled = !shown.length;
    get("clear").disabled = !tracks.length;
    get("selected").textContent =
      "Выбрано файлов · " +
      tracks.length +
      (tracks.length
        ? " · " + formatBytes(tracks.reduce((s, t) => s + t.size, 0))
        : "");
    get("count").textContent = groups.length
      ? "Книг из выбранных файлов · " + groups.length
      : "Выберите аудиофайлы";
    get("preview").replaceChildren(
      ...groups.slice(0, 6).map((group) => {
        const row = el("div");
        row.append(
          el("span", group.title || "Без названия"),
          el("b", "Глав · " + group.tracks.length),
        );
        return row;
      }),
    );
    if (groups.length > 6)
      get("preview").append(el("p", "И ещё " + (groups.length - 6)));
    error.textContent = blocked
      ? "Поставьте выбранную книгу на паузу в плеере."
      : "";
    get("apply").disabled =
      busy ||
      blocked ||
      !tracks.length ||
      (mode === "named" && !title.value.trim());
  }
  function render() {
    const query = get("search").value.trim().toLocaleLowerCase("ru");
    shown = items.filter((t) => t.search.includes(query));
    const fragment = document.createDocumentFragment();
    let previous;
    for (const track of shown.slice(0, limit)) {
      if (previous !== track.editionId) {
        fragment.append(el("h3", track.book));
        previous = track.editionId;
      }
      const row = el("label"),
        info = el("span");
      info.append(el("strong", track.title), el("small", track.path));
      row.append(
        check(selected.has(track.id), (on) => {
          if (on) selected.add(track.id);
          else selected.delete(track.id);
          update();
        }),
        info,
      );
      fragment.append(row);
    }
    if (shown.length > limit) {
      const more = el(
        "button",
        "Показать ещё",
        "button button-outline button-small",
      );
      more.onclick = () => {
        limit += 200;
        render();
      };
      fragment.append(more);
    }
    if (!shown.length)
      fragment.append(
        el(
          "p",
          items.length
            ? "Ничего не найдено."
            : "В этой папке нет аудиокниг без привязки к ЛитРес.",
        ),
      );
    list.replaceChildren(fragment);
    update();
  }
  get("search").oninput = () => {
    limit = 200;
    list.scrollTop = 0;
    render();
  };
  all.onchange = () => {
    for (const t of shown)
      if (all.checked) selected.add(t.id);
      else selected.delete(t.id);
    render();
  };
  get("clear").onclick = () => {
    selected.clear();
    render();
  };
  title.oninput = () => {
    typed = true;
    update();
  };
  for (const choice of dialog.querySelectorAll("[name=group]"))
    choice.onchange = () => {
      mode = choice.value;
      title.disabled = mode !== "named";
      update();
    };
  dialog.oncancel = (event) => {
    if (busy) event.preventDefault();
  };
  dialog.onclose = () => {
    channel.close();
    dialog.remove();
  };
  get("cancel").onclick = () => dialog.close();
  get("apply").onclick = async () => {
    if (busy || get("apply").disabled) return;
    busy = true;
    dialog.querySelector(".ag-main").inert = true;
    get("cancel").disabled = get("apply").disabled = true;
    error.textContent = "";
    let saved = false;
    try {
      const tracks = chosen();
      await pauseForEdit?.(
        rootId,
        tracks.map((t) => t.path),
      );
      await regroupAudio(rootId, tracks, { mode, title: title.value });
      saved = true;
      await onDone();
      dialog.close();
    } catch (e) {
      busy = false;
      get("cancel").disabled = false;
      if (saved) {
        channel.close();
        error.textContent = "Группировка сохранена. Обновите список файлов.";
        get("cancel").textContent = "Закрыть";
      } else {
        dialog.querySelector(".ag-main").inert = false;
        update();
        error.textContent = e.message;
      }
    }
  };
  render();
  document.body.append(dialog);
  dialog.showModal();
}
