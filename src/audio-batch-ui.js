import {
  audioInventory,
  audioPlan,
  audioTokens,
  orderAudio,
} from "./audio-batch.js";
import { readMetadata } from "./metadata.js";
import { validateChanges } from "./metadata-common.js";
import { formatBytes } from "./core.js";

const labels = {
  title: "Заголовок главы",
  album: "Альбом · книга",
  artist: "Автор / исполнитель",
  narrator: "Чтец",
  albumArtist: "Автор альбома",
  composer: "Композитор",
  genre: "Жанр",
  year: "Год",
  disc: "Диск",
  series: "Серия",
  seriesIndex: "Номер в серии",
  language: "Язык",
  comment: "Комментарий",
};
const captions = {
  n: "Номер по порядку",
  chapter: "Заголовок без начального номера",
  folder: "Имя папки",
  author: "Автор альбома или исполнитель",
  narrator: "Чтец",
  filename: "Имя без расширения",
  ext: "Расширение",
  count: "Число дорожек",
  track: "Тег дорожки",
  format: "Формат",
  bookId: "Идентификатор ЛитРес",
};
const defaults = {
  rename: true,
  mask: "{n} — {chapter}.{ext}",
  start: "1",
  step: "1",
  digits: "3",
  track: "number",
  reset: false,
  empty: false,
  find: "",
  replace: "",
  parse: "",
  "chapter-from": "auto",
};
const templates = [
  ["Номер и название главы", {}],
  [
    "Главы с нумерацией 001",
    {
      digits: "3",
      mask: "{n} — {title}.{ext}",
      values: { title: "Глава {n}" },
    },
  ],
  [
    "Автор / Книга / Дорожки",
    {
      mask: "{author}/{album}/{n} — {chapter}.{ext}",
      digits: "3",
      reset: true,
    },
  ],
  [
    "Книга и чтец",
    { mask: "{album} ({narrator})/{n} — {chapter}.{ext}", reset: true },
  ],
  [
    "Только имена из тегов",
    { track: "keep", mask: "{track:02} — {title}.{ext}" },
  ],
  [
    "Только теги из имён",
    { rename: false, track: "keep", parse: "{track} - {title}" },
  ],
  ["Только теги без переименования", { rename: false, track: "keep" }],
];
const storageKey = "dowlit-audio-templates-v1";
const $ = (id) => document.getElementById("ab-" + id);
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}
function button(text, title, action, cls = "ab-small") {
  const b = el("button", cls, text);
  b.type = "button";
  b.title = title;
  b.setAttribute("aria-label", title);
  b.onclick = action;
  return b;
}
function saved() {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey) || "[]");
    return Array.isArray(data)
      ? data.filter(
          (s) =>
            typeof s?.name === "string" &&
            s.rules &&
            typeof s.rules === "object",
        )
      : [];
  } catch {
    return [];
  }
}
function feedback(text = "") {
  $("alert").textContent = text;
  $("alert").hidden = !text;
}
export function audioBatchEditor({ apply, filesCount }) {
  const dialog = document.getElementById("audio-batch-dialog");
  const work = dialog.querySelector(".ab-work"),
    foot = dialog.querySelector(".ab-foot");
  let session, activeField, artUrl;
  const fields = Object.keys(labels);
  const form = $("form");
  form.onsubmit = (e) => e.preventDefault();
  $("jump").onclick = (e) => {
    const id = e.target.closest("[data-jump]")?.dataset.jump;
    if (!id) return;
    if (id === "tools") $("tools").open = true;
    const target =
      id === "view"
        ? dialog.querySelector(".ab-view")
        : $(
            {
              names: "preset",
              numbers: "start",
              tags: "title",
              tools: "tools",
            }[id],
          ).closest("section");
    target.scrollIntoView({ block: "start", behavior: "instant" });
    target
      .querySelector("input:not(:disabled):not([type=hidden]),select,summary")
      ?.focus({ preventScroll: true });
  };
  function clearState(key, clear) {
    const input = $(key);
    input.disabled = clear;
    input.nextElementSibling.textContent = clear ? "↶" : "−";
    input.nextElementSibling.title =
      (clear ? "Оставить" : "Очистить") + " · " + labels[key];
    input.nextElementSibling.setAttribute(
      "aria-label",
      input.nextElementSibling.title,
    );
    input.placeholder = clear
      ? "Очистить тег"
      : input.dataset.hint || "Не менять";
    if (clear) input.value = "";
  }
  for (const [i, key] of fields.entries()) {
    const label = el("label", "", labels[key]),
      wrap = el("div", "ab-input");
    label.htmlFor = "ab-" + key;
    const input = el("input");
    input.id = label.htmlFor;
    input.maxLength = 2000;
    input.onfocus = () => (activeField = input);
    wrap.append(
      input,
      button(
        "−",
        "Очистить " + labels[key],
        () => {
          clearState(key, !input.disabled);
          render();
        },
        "ab-clear",
      ),
    );
    const container = el("div");
    container.append(label, wrap);
    $(i < 4 ? "fields" : "extra-fields").append(container);
  }
  $("mask").onfocus = () => (activeField = $("mask"));
  const insert = (token) => {
    const input = activeField?.disabled ? $("mask") : activeField;
    if (!input || input.disabled) return;
    input.setRangeText(
      "{" + token + "}",
      input.selectionStart,
      input.selectionEnd,
      "end",
    );
    input.focus();
    render();
  };
  for (const [i, key] of audioTokens.entries()) {
    $(i < 6 ? "tokens" : "more-tokens").append(
      button(
        "{" + key + "}",
        captions[key] || labels[key],
        () => insert(key),
        "ab-token",
      ),
    );
  }
  for (const example of [
    "{n} — {chapter}.{ext}",
    "{n:03} — {album} — {title}.{ext}",
    "{author}/{album}/{n} — {chapter}.{ext}",
  ]) {
    $("examples").append(
      button(
        example,
        example,
        () => {
          $("mask").value = example;
          render();
        },
        "ab-example",
      ),
    );
  }
  function rules() {
    const result = { values: {}, padId3: true };
    for (const key of Object.keys(defaults)) {
      const node = $(key);
      result[key] = node.type === "checkbox" ? node.checked : node.value;
    }
    for (const key of fields) {
      const input = $(key);
      if (input.disabled) result.values[key] = null;
      else if (input.value.trim()) result.values[key] = input.value;
    }
    return result;
  }
  function setRules(def) {
    const current = { ...defaults, ...def };
    for (const key of Object.keys(defaults)) {
      const node = $(key);
      if (node.type === "checkbox") node.checked = !!current[key];
      else node.value = current[key];
    }
    for (const key of fields) {
      clearState(key, def.values?.[key] === null);
      $(key).value = def.values?.[key] || "";
    }
    if (session.readonly && !def.track) $("track").value = "keep";
    if (current.find || current.parse || current["chapter-from"] === "filename")
      $("tools").open = true;
    if (fields.slice(4).some((k) => Object.hasOwn(def.values || {}, k)))
      dialog.querySelector(".ab-extra").open = true;
    $("filename").hidden = !$("rename").checked;
    activeField = $("mask");
  }
  function presets(value = "0") {
    $("preset").replaceChildren(
      ...templates.map(([name], i) => new Option(name, String(i))),
      ...saved().map(
        ({ name }, i) => new Option("Мой · " + name, "custom-" + i),
      ),
    );
    $("preset").value = value;
    $("delete").hidden = !value.startsWith("custom-");
  }
  $("preset").onchange = () => {
    const id = $("preset").value,
      custom = id.startsWith("custom-");
    const config = custom
      ? saved()[Number(id.slice(7))]?.rules
      : templates[Number(id)]?.[1];
    if (!config) return;
    $("delete").hidden = !custom;
    $("savebox").hidden = true;
    setRules(config);
    render();
  };
  $("save").onclick = () => {
    $("savebox").hidden = !$("savebox").hidden;
    if (!$("savebox").hidden) $("preset-name").focus();
  };
  $("store").onclick = () => {
    const name = $("preset-name").value.trim(),
      list = saved();
    if (!name || list.some((x) => x.name === name))
      return feedback("Укажите новое имя шаблона.");
    list.push({ name, rules: rules() });
    try {
      localStorage.setItem(storageKey, JSON.stringify(list));
      window.dispatchEvent(new Event("dowlit-ui-change"));
    } catch {
      return feedback("Не удалось сохранить шаблон в Chrome.");
    }
    presets("custom-" + (list.length - 1));
    $("savebox").hidden = true;
    $("preset-name").value = "";
    feedback();
  };
  $("delete").onclick = () => {
    const savedPresets = saved();
    const index = Number($("preset").value.slice(7));
    if (
      !savedPresets[index] ||
      !confirm("Удалить шаблон «" + savedPresets[index].name + "»?")
    )
      return;
    savedPresets.splice(index, 1);
    localStorage.setItem(storageKey, JSON.stringify(savedPresets));
    window.dispatchEvent(new Event("dowlit-ui-change"));
    presets();
    setRules({});
    render();
  };
  function updateArt() {
    if (artUrl) URL.revokeObjectURL(artUrl);
    artUrl = null;
    const c = session.cover !== undefined ? session.cover : session.firstCover;
    $("image").hidden = !c;
    $("image").removeAttribute("src");
    if (c) {
      artUrl = URL.createObjectURL(new Blob([c.data], { type: c.mime }));
      $("image").src = artUrl;
    }
    $("reset-cover").hidden = session.cover === undefined;
    $("cover-label").textContent =
      session.cover === null
        ? "Обложки будут удалены"
        : session.cover
          ? "Новая обложка"
          : c
            ? "Обложка первой дорожки"
            : "Обложка";
  }
  $("image-file").onchange = async (event) => {
    const file = event.target.files?.[0],
      current = session;
    event.target.value = "";
    if (!file || !current) return;
    try {
      if (file.size > 15 * 1024 * 1024)
        throw Error("Выберите JPEG или PNG до 15 МБ.");
      const cover = {
        data: new Uint8Array(await file.arrayBuffer()),
        mime: file.type,
      };
      if (session !== current || current.review) return;
      validateChanges({ cover });
      current.cover = cover;
      updateArt();
      render();
    } catch (e) {
      if (current === session) feedback(e.message);
    }
  };
  $("choose-cover").onclick = () => $("image-file").click();
  $("remove-cover").onclick = () => {
    session.cover = null;
    updateArt();
    render();
  };
  $("reset-cover").onclick = () => {
    session.cover = undefined;
    updateArt();
    render();
  };
  $("credit").onclick = () => {
    clearState("narrator", false);
    $("narrator").value = "{narrator}";
    $("narrator").focus({ preventScroll: true });
    render();
  };
  $("keep").onclick = () => {
    for (const key of fields) {
      clearState(key, false);
      $(key).value = "";
    }
    $("parse").value = "";
    $("track").value = "keep";
    session.cover = undefined;
    session.overrides.clear();
    updateArt();
    render();
  };
  const labelFor = (key) =>
    labels[key] || { track: "Дорожка", cover: "Обложка" }[key];
  function diff(source, item, body) {
    for (const [key, value] of Object.entries(item.changes)) {
      const line = el("div", "ab-change");
      const old =
        key === "cover"
          ? source.hasCover
            ? "есть"
            : "нет"
          : source.tags.fields[key];
      line.append(
        el("span", "", labelFor(key)),
        el("del", "", old || "—"),
        el("span", "", "→"),
        el(
          "b",
          "",
          key === "cover" ? (value ? "Новая" : "Удалить") : value || "Очистить",
        ),
      );
      body.append(line);
    }
  }
  function move(index, target) {
    if (index === target || target < 0 || target >= session.sources.length)
      return;
    const a = session.sources;
    const down = target > index;
    a.splice(target, 0, ...a.splice(index, 1));
    $("order").value = "manual";
    render();
    const row = $("list").children[target];
    row?.scrollIntoView({ block: "nearest" });
    row
      ?.querySelector(
        down ? ".ab-down:enabled, .ab-up:only-child" : ".ab-up:enabled",
      )
      ?.focus({ preventScroll: true });
  }
  function individual(container, index) {
    const item = session.plan[index];
    const box = el("div", "ab-edit-title"),
      input = el("input");
    input.value =
      session.overrides.get(item.from) ??
      item.changes.title ??
      session.sources[index].tags.fields.title ??
      "";
    input.placeholder = "Индивидуальный заголовок";
    input.maxLength = 1000;
    input.setAttribute("aria-label", "Заголовок дорожки");
    const save = () => {
      if (input.value.trim())
        session.overrides.set(item.from, input.value.trim());
      else session.overrides.delete(item.from);
      render();
    };
    const original = input.value;
    input.onblur = (e) => {
      if (
        input.value === original ||
        box.contains(e.relatedTarget) ||
        !input.isConnected ||
        session?.review
      )
        return;
      save();
    };
    input.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        save();
      }
      if (e.key === "Escape") {
        e.preventDefault();
        input.value = original;
        render();
      }
    };
    box.append(
      input,
      button("Готово", "Применить заголовок к этой дорожке", save),
      button("Сброс", "Убрать индивидуальный заголовок", () => {
        session.overrides.delete(item.from);
        render();
      }),
    );
    container.querySelector(".ab-edit-title")?.remove();
    container.append(box);
    input.select();
  }
  function trackRow(source, item, index) {
    const row = el("div", "ab-row"),
      body = el("div", "ab-body"),
      name = el("div", "ab-target", item.to);
    row.dataset.from = item.from;
    const badge = el("span", "ab-index", item.number || String(index + 1));
    if (item.from !== item.to) body.append(el("div", "ab-old", item.from));
    body.append(name);
    if (item.conflict) {
      row.classList.add("ab-conflict");
      body.append(el("p", "ab-error", item.conflict));
    } else if (!item.changed) body.append(el("small", "", "Без изменений"));
    if (session.review) diff(source, item, body);
    else if (Object.keys(item.changes).length) {
      const details = el("details", "ab-diff");
      const changed = Object.entries(item.changes).map(([k, v]) =>
        k === "cover"
          ? v
            ? "Новая обложка"
            : "Удалить обложку"
          : labelFor(k) + " · " + (v || "очистить"),
      );
      details.append(el("summary", "", changed.join("    /    ")));
      details.ontoggle = () => {
        if (details.open && details.children.length === 1)
          diff(source, item, details);
      };
      body.append(details);
    }
    if (!source.tags.editable)
      body.append(el("small", "", "Доступно только переименование"));
    row.append(badge, body);
    if (!session.review) {
      const tools = el("div", "ab-row-actions");
      const up = button(
        "↑",
        "Переместить выше",
        () => move(index, index - 1),
        "ab-up",
      );
      const down = button(
        "↓",
        "Переместить ниже",
        () => move(index, index + 1),
        "ab-down",
      );
      up.disabled = !index;
      down.disabled = index === session.sources.length - 1;
      tools.append(up, down);
      if (source.tags.editable)
        tools.append(
          button(
            "✎",
            "Заголовок этой дорожки",
            () => individual(body, index),
            "ab-edit",
          ),
        );
      tools.append(
        button(
          "×",
          "Исключить из обработки",
          () => {
            session.excluded.add(item.from);
            session.sources.splice(index, 1);
            render();
          },
          "ab-exclude",
        ),
      );
      row.append(tools);
      badge.draggable = true;
      badge.title = "Перетащите номер, чтобы изменить порядок";
      badge.ondragstart = (e) => {
        session.drag = index;
        e.dataTransfer.setData("text/plain", String(index));
        e.dataTransfer.effectAllowed = "move";
      };
      badge.ondragend = () => {
        if (session) delete session.drag;
      };
      row.ondragover = (e) => {
        if (session.drag !== undefined) {
          e.preventDefault();
          row.classList.add("ab-drop");
        }
      };
      row.ondragleave = () => row.classList.remove("ab-drop");
      row.ondrop = (e) => {
        e.preventDefault();
        if (session.drag === undefined) return;
        const old = session.drag;
        delete session.drag;
        move(old, index);
      };
    }
    return row;
  }
  function displayRows() {
    const { sources, plan, limit, review } = session;
    const fragment = document.createDocumentFragment();
    let i = 0;
    for (; i < plan.length; i++) {
      if (review && !plan[i].changed) continue;
      if (fragment.childElementCount === limit) break;
      fragment.append(trackRow(sources[i], plan[i], i));
    }
    if (i < plan.length)
      fragment.append(
        button("Показать ещё", "Следующие дорожки", () => {
          session.limit += 100;
          displayRows();
        }),
      );
    $("list").replaceChildren(fragment);
  }
  function render() {
    if (!session || session.loading || session.review) return;
    feedback();
    const opts = rules(),
      s = session;
    $("filename").hidden = !opts.rename;
    const plan = (s.plan = audioPlan(
      s.sources,
      {
        ...opts,
        chapterFrom: opts["chapter-from"],
        emptyOnly: opts.empty,
        cover: s.cover,
        rootName: s.rootName,
        overrides: s.overrides,
      },
      s.inventory,
    ));
    const changes = plan.filter((x) => x.changed);
    const bad = plan.filter((x) => x.conflict);
    const renamed = changes.filter((x) => x.from !== x.to).length;
    const tags = changes.filter((x) => Object.keys(x.changes).length).length;
    const size = changes.reduce((sum, x) => sum + x.sourceSize, 0);
    $("review").disabled = !changes.length || !!bad.length;
    $("count").textContent = bad.length
      ? "Конфликтов · " + bad.length
      : changes.length
        ? "К изменению · " + filesCount(changes.length)
        : "Нет изменений";
    $("backup").textContent = bad.length
      ? "Исправьте маску или исключите дорожки."
      : "Копии оригиналов · " + formatBytes(size) + " в .dowlit-backups";
    $("summary").replaceChildren(
      el("span", "", "Дорожек " + plan.length),
      el("span", "", "Новых имён " + renamed),
      el("span", "", "Правок тегов · " + tags),
    );
    if (bad.length)
      $("summary").append(
        button(
          "К конфликту",
          "Показать конфликт",
          () => {
            const index = plan.indexOf(bad[0]);
            if (index >= s.limit) {
              s.limit = index + 1;
              displayRows();
            }
            $("list")
              .querySelector(".ab-conflict")
              ?.scrollIntoView({ block: "center" });
          },
          "ab-link",
        ),
      );
    if (s.excluded.size)
      $("summary").append(
        button(
          "Вернуть исключённые · " + s.excluded.size,
          "Вернуть исключённые дорожки",
          () => {
            s.sources.push(
              ...s.original.filter((r) => s.excluded.has(r.row.path)),
            );
            s.excluded.clear();
            if ($("order").value !== "manual") sort();
            else render();
          },
          "ab-link",
        ),
      );
    displayRows();
  }
  function sort() {
    session.sources = orderAudio(
      session.original.filter((s) => !session.excluded.has(s.row.path)),
      $("order").value,
    );
    $("list").scrollTop = 0;
    render();
  }
  $("order").onchange = sort;
  $("reverse").onclick = () => {
    session.sources.reverse();
    $("order").value = "manual";
    render();
  };
  form.addEventListener("input", (e) => {
    if (!["ab-preset", "ab-preset-name", "ab-image-file"].includes(e.target.id))
      render();
  });
  function review(on) {
    if (!session || session.writing) return;
    session.review = on;
    dialog.classList.toggle("ab-reviewing", on);
    $("heading").textContent = on ? "Проверка изменений" : "Имена и теги";
    $("preview-title").textContent = on ? "Что изменится" : "Предпросмотр";
    $("apply").hidden = $("back").hidden = !on;
    $("jump").hidden = $("review").hidden = on;
    work.scrollTop = 0;
    $("note").hidden = on ? false : !session.note;
    $("note").textContent = on
      ? "Сначала Dowlit проверит весь список. Перед изменением каждой дорожки сохранит оригинал. Если прервать операцию, готовые файлы останутся изменёнными."
      : session.note;
    $("list").scrollTop = 0;
    feedback();
    if (on) {
      displayRows();
      $("back").focus();
    } else render();
  }
  $("review").onclick = () => {
    if (!$("review").disabled) review(true);
  };
  $("back").onclick = () => review(false);
  $("apply").onclick = async () => {
    const s = session;
    if (!s?.review || s.writing) return;
    s.writing = true;
    $("apply").disabled = $("back").disabled = $("close").disabled = true;
    try {
      await apply(s.plan, s.folder, () => dialog.close());
    } catch (e) {
      if (dialog.open) feedback(e.message);
      else throw e;
    } finally {
      s.writing = false;
      $("apply").disabled = $("back").disabled = $("close").disabled = false;
    }
  };
  dialog.addEventListener("cancel", (e) => {
    if (session?.writing) e.preventDefault();
  });
  $("close").onclick = () => dialog.close();
  dialog.addEventListener("close", () => {
    if (dialog.open) return;
    session = null;
    $("list").replaceChildren();
    if (artUrl) URL.revokeObjectURL(artUrl);
    artUrl = null;
    form.reset();
  });
  return async function open(
    items,
    all,
    folder,
    rootName,
    { title, skipped = 0, book = false } = {},
  ) {
    if (!items.length) throw Error("Выберите аудиодорожки для обработки.");
    if (dialog.open) throw Error("Редактор аудиокниг уже открыт.");
    const s = (session = {
      folder,
      rootName,
      original: [],
      sources: [],
      inventory: audioInventory(all),
      loading: true,
      limit: 100,
      excluded: new Set(),
      overrides: new Map(),
    });
    dialog.classList.remove("ab-reviewing");
    $("jump").hidden = work.hidden = foot.hidden = true;
    $("loading").hidden = false;
    $("loading").textContent = "Читаем теги…";
    $("heading").textContent = "Имена и теги";
    $("scope").textContent = [
      title || rootName,
      filesCount(items.length),
      skipped ? "Пропущено без аудио · " + skipped : "",
    ]
      .filter(Boolean)
      .join(" · ");
    $("scope").title = $("scope").textContent;
    feedback();
    dialog.showModal();
    for (const [i, row] of items.entries()) {
      if (session !== s || !dialog.open) return;
      $("loading").textContent =
        "Читаем теги · " + (i + 1) + " из " + items.length;
      try {
        const file = await row.handle.getFile();
        if (file.size !== row.size || file.lastModified !== row.lastModified)
          throw Error("Файл изменился. Обновите список файлов.");
        const { cover, ...tags } = await readMetadata(file, {
          filename: row.name,
        });
        if (i === 0) s.firstCover = cover;
        s.original.push({ row, tags, hasCover: !!cover });
      } catch (e) {
        s.original.push({
          row,
          tags: { editable: false, fields: {} },
          error: e.message,
        });
      }
    }
    if (session !== s || !dialog.open) return;
    const restricted = s.original.filter((x) => !x.tags.editable).length;
    s.readonly = restricted > 0;
    s.note = restricted
      ? "Только переименование для " +
        filesCount(restricted) +
        ". Для записи тегов исключите эти дорожки."
      : "";
    for (const key of fields) {
      const values = new Set(s.original.map((x) => x.tags.fields[key] || ""));
      $(key).dataset.hint =
        values.size > 1 ? "Разные значения" : [...values][0] || "Не менять";
    }
    const missing = s.original.filter((x) => !x.tags.fields.narrator);
    const known = new Set(missing.map((x) => x.row.narrator));
    $("credit").hidden =
      !missing.length || !!restricted || missing.some((x) => !x.row.narrator);
    $("credit").textContent =
      known.size === 1
        ? "Чтец из карточки · " + [...known][0]
        : "Заполнить чтецов из карточек";
    for (const node of form.querySelectorAll("details")) node.open = false;
    presets();
    setRules({});
    updateArt();
    $("savebox").hidden = true;
    $("loading").hidden = true;
    work.hidden = foot.hidden = false;
    s.loading = false;
    $("order").value = book ? "source" : "name";
    sort();
    review(false);
    form.scrollTop = 0;
    $("mask").focus({ preventScroll: true });
  };
}
