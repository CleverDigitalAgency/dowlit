import { redundantZip as safeZip } from "./optimizer-zip.js";
import { inspectMp3 } from "./mp3-health.js";
import { resolveFile } from "./local-files.js";
import { fingerprintFile } from "./file-identity.js";
import { validateLocalCopy } from "./optimizer-links.js";
import { clock, validateReplacement } from "./optimizer-health.js";
import { db } from "./db.js";
import {
  groupLibrary,
  reviewBook,
  signature,
  openGroup,
  actionsFor,
  defaults,
  safeForBatch,
  summarize,
  fitBooks,
  busyBooks,
} from "./optimizer.js";
import {
  applyOptimization,
  lastBatch,
  undoOptimization,
  pendingOptimization,
  resumeOptimization,
  forgetOptimization,
} from "./optimizer-write.js";

const fields = {
  artist: "Автор",
  albumArtist: "Автор альбома",
  title: "Глава",
  narrator: "Чтец",
  album: "Книга",
  series: "Серия",
  seriesIndex: "Том",
  year: "Год",
  track: "Дорожка",
  disc: "Диск",
  cover: "Обложка",
};
const healthLabels = {
  ok: "В порядке",
  optimize: "Можно оптимизировать",
  repair: "Можно исправить",
  damaged: "Повреждён звук",
  restricted: "Только на ЛитРес",
  missing: "Нет файла",
  warning: "Нужна проверка",
};
const individual = (b) =>
  b.blocked ||
  b.cardOnly ||
  (b.matches?.length && !b.autoRelink) ||
  (!b.canNormalizeAudio && b.tracks?.some((t) => t.status !== "ok"));
const labels = {
  extract: "Извлечь лучшие MP3 из ZIP",
  zip: "Убрать ZIP с полными или укороченными копиями MP3",
  numbers: "Пронумеровать дорожки в тегах",
  names: "Упорядочить имена файлов",
  folders: "Разложить по авторам и сериям",
  credits: "Записать авторов и чтецов",
  tags: "Обновить названия, серии и год",
  cover: "Добавить недостающие обложки",
  relink: "Исправить подтверждённые пути в book.json",
  lower: "Убрать MP3 меньшего битрейта в резерв",
  compact: "Использовать компактный резерв",
  permanent: "Удалить проверенные дубли ZIP без резервной копии",
};
const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const checkbox = (id, title, checked) => {
  const label = el("label");
  const input = el("input");
  input.type = "checkbox";
  input.id = id;
  input.checked = checked;
  label.append(input, document.createTextNode(title));
  return label;
};
const $ = (id) => document.getElementById("opt-" + id);
// The disk limit and Finder both use decimal units.
const numberFormat = new Intl.NumberFormat("ru-RU", {
  maximumFractionDigits: 2,
});
function fmt(bytes) {
  const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  let scale = 0;
  while (bytes >= 1000 && scale < units.length - 1) {
    bytes /= 1000;
    scale++;
  }
  return numberFormat.format(bytes) + " " + units[scale];
}
const namesFor = (plan) => plan.edits.filter((i) => i.from !== i.to).length;
const tagsFor = (plan) =>
  plan.edits.filter((i) => Object.keys(i.changes).length).length;
function preview(book, plan, details) {
  const list = el("div", null, "opt-changes");
  for (const z of book.archives)
    list.append(
      el("p", "MP3 в ZIP · " + z.matched + " из " + z.total + " · " + z.reason),
    );
  for (const i of plan.remove)
    list.append(
      el(
        "p",
        (i.permanent ? "Удалить без копии" : "В резерв") + " · " + i.from,
        "opt-warn",
      ),
    );
  for (const i of plan.edits) {
    list.append(el("strong", i.extract ? "MP3 · " + i.source.name : i.from));
    if (i.relink) list.append(el("small", "Обновить пути к файлам книги"));
    if (i.repair) list.append(el("small", "Заголовок ID3 будет восстановлен"));
    if (i.to !== i.from) list.append(el("code", "→ " + i.to));
    const tags = Object.entries(i.changes).map(([k, v]) =>
      k === "cover"
        ? "Добавится обложка"
        : (fields[k] || k) + " · " + (i.fields[k] || "—") + " → " + v,
    );
    if (tags.length) list.append(el("small", tags.join("  /  ")));
  }
  if (!list.childNodes.length)
    list.append(el("small", "По выбранным правилам изменений нет."));
  details.replaceChildren(details.firstChild, list);
}

export async function openOptimizer({
  root,
  rootId,
  rows,
  books,
  selection,
  writableRoot,
  after,
}) {
  const dialog = document.getElementById("optimizer-dialog");
  if (dialog.open) return;
  const groups = groupLibrary(rows, books, selection);
  const options = { ...defaults };
  let controller,
    batch,
    pending,
    resuming = false,
    reviews = [],
    mode,
    restoring = false;
  const chosen = new Set();

  let playing,
    url,
    single,
    epoch = 0;
  function stopPlayer() {
    epoch++;
    if (playing) {
      playing.pause();
      playing.removeAttribute("src");
      playing.remove();
      playing = null;
    }
    if (url) URL.revokeObjectURL(url);
    url = null;
  }
  const intent = () => (single ? { [single.action]: true } : options);
  function showDiagnostics(b, list) {
    const section = el("div", null, "opt-diagnostics");
    list.prepend(section);
    const button = (text, handler, target = section) => {
      const btn = el("button", text, "button button-small button-outline");
      btn.type = "button";
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await handler();
        } catch (e) {
          target.append(el("small", e.message, "opt-warn"));
        } finally {
          btn.disabled = false;
        }
      };
      target.append(btn);
      return btn;
    };
    function listen(label, path, at, parent, offset = 0) {
      button(
        label,
        async () => {
          stopPlayer();
          const seq = epoch;
          const file = await (await resolveFile(root, path)).getFile();
          if (seq !== epoch || !dialog.open || !parent.isConnected) return;
          const mime = /\.mp3$/i.test(path) ? "audio/mpeg" : "audio/mp4";
          const player = (playing = el("audio"));
          player.controls = true;
          player.setAttribute(
            "aria-label",
            label + " · " + path.split("/").at(-1),
          );
          player.src = url = URL.createObjectURL(
            file.slice(offset, file.size, mime),
          );
          player.onloadedmetadata = () => {
            player.currentTime = Math.max(
              0,
              Math.min(at - 4, player.duration - 4),
            );
          };
          parent.append(player);
          try {
            await player.play();
          } catch (e) {
            if (seq === epoch && e.name !== "NotAllowedError")
              throw Error("Не удалось воспроизвести этот фрагмент.");
          }
        },
        parent,
      );
    }
    function choose(label, accept, action, target = section) {
      button(
        label,
        () => {
          const input = el("input");
          input.type = "file";
          input.accept = accept;
          input.onchange = async () => {
            const file = input.files[0];
            if (!file) return;
            const status = el("small", "Проверяем файл…");
            target.append(status);
            stopPlayer();
            const seq = epoch;
            try {
              const [book, kind] = await action(file);
              if (
                seq === epoch &&
                dialog.open &&
                mode === "review" &&
                target.isConnected
              )
                one(book, kind, label, file);
            } catch (e) {
              target.append(el("small", e.message, "opt-warn"));
            } finally {
              status.remove();
            }
          };
          input.click();
        },
        target,
      );
    }
    function one(book, action, label, file) {
      single = { book, action, label, file };
      confirm(false);
    }
    if (b.matches?.length) {
      for (const m of b.matches)
        section.append(el("small", m.from + " → " + m.to));
      if (!b.blocked && !b.autoRelink)
        button("Исправить пути в book.json", () =>
          one(b, "relink", "Исправить пути в book.json"),
        );
    }
    if (b.copyFormats?.length && !b.blocked) {
      const formats = b.copyFormats.map((f) => f.toUpperCase()).join(", ");
      section.append(
        el(
          "small",
          "Подойдёт ваша копия в формате " +
            formats +
            ". Сверьте название и издание. Оригинал останется на месте.",
        ),
      );
      choose(
        "Добавить свою копию",
        b.copyFormats.map((f) => "." + f).join(","),
        async (file) => {
          const side = await (
            await resolveFile(root, b.base + "/book.json")
          ).getFile();
          if (side.size > 8 * 1024 * 1024) throw Error("Проверьте book.json.");
          const details = await validateLocalCopy(
            { ...JSON.parse(await side.text()), base: b.base },
            file,
            { root },
          );
          return [
            {
              ...b,
              localCopy: {
                ...details,
                size: file.size,
                hash: await fingerprintFile(file),
              },
            },
            "copy",
          ];
        },
      );
    }
    if (!b.tracks?.length) return;
    const bad = b.tracks.filter((t) => t.status !== "ok");
    section.append(
      el(
        "small",
        "MP3 проверено · " + b.tracks.length + "  /  Замечаний · " + bad.length,
      ),
    );
    for (const message of b.infoNotes || [])
      section.append(el("small", message));
    for (const a of b.alternatives || []) {
      for (const d of a.differences || []) {
        const row = el("div", null, "opt-listen");
        const at = Math.min(d.seconds, d.other);
        row.append(
          el(
            "small",
            d.path.split("/").at(-1) +
              " · MP3 " +
              clock(d.seconds) +
              " / " +
              a.format +
              " ≈ " +
              clock(d.other),
          ),
        );
        listen("▶ MP3 · " + clock(at), d.path, at, row);
        listen("Сравнить · " + a.format, a.path, a.start + at, row);
        section.append(row);
      }
    }
    for (const [index, t] of b.tracks.entries()) {
      if (t.status === "ok") continue;
      const group = el("div", null, "opt-problem");
      section.append(group);
      group.append(
        el("strong", t.path.split("/").at(-1)),
        el("small", t.reason),
      );
      for (const issue of t.issues) {
        const row = el("div", null, "opt-listen");
        group.append(row);
        listen(
          "▶ MP3 · " + clock(issue.at),
          t.path,
          issue.at,
          row,
          t.status === "header" ? t.offset : 0,
        );
        for (const other of b.alternatives) {
          const start = other.starts[index];
          const at =
            start == null
              ? 0
              : Math.min(
                  start + issue.at,
                  other.starts[index + 1] ?? other.seconds,
                );
          listen(
            "Сравнить · " +
              other.format +
              (start == null ? " с начала" : " ≈ " + clock(at)),
            other.path,
            at,
            row,
          );
        }
      }
      if (b.blocked || b.matches?.length) continue;
      if (
        t.status === "header" &&
        actionsFor({ ...b, headerPath: t.path }, { repair: true }).edits.length
      )
        button(
          "Восстановить заголовок ID3",
          () =>
            one(
              { ...b, headerPath: t.path },
              "repair",
              "Восстановить заголовок ID3",
            ),
          group,
        );
      if (t.status === "damaged" || t.status === "unknown")
        choose(
          "Выбрать исправленный MP3",
          ".mp3",
          async (file) => {
            if (!/\.mp3$/i.test(file.name)) throw Error("Выберите MP3.");
            const info = await inspectMp3(file);
            validateReplacement(t, info);
            return [
              {
                ...b,
                replacement: {
                  path: t.path,
                  hash: info.hash,
                  original: t.hash,
                  seconds: info.seconds,
                },
              },
              "replace",
            ];
          },
          group,
        );
    }
    for (const z of b.archives) {
      for (const part of z.truncated || []) {
        const row = el("div", null, "opt-listen");
        section.append(row);
        row.append(
          el(
            "small",
            part.entry +
              " · в ZIP отсутствует " +
              clock(part.seconds - part.at),
          ),
        );
        listen("▶ Полная дорожка · " + clock(part.at), part.path, part.at, row);
      }
      if (!b.blocked && z.reserve && !b.matches?.length && !z.unsafe) {
        const label =
          z.reserve === "tags"
            ? "Убрать ZIP с другими тегами в резерв"
            : "Убрать ZIP меньшего битрейта в резерв";
        button(label, () => one({ ...b, subsetPath: z.path }, "subset", label));
      }
      if (!b.blocked && z.subsetOnly && !b.matches?.length && !z.unsafe)
        button("Убрать обрезанный ZIP в резерв", () =>
          one(
            { ...b, subsetPath: z.path },
            "subset",
            "Убрать обрезанный ZIP в резерв",
          ),
        );
    }
  }

  function shown(b) {
    const filter = $("filter").value;
    if (filter in healthLabels) return (b.health || "warning") === filter;
    if (filter === "notes") return b.warnings.length > 0;
    if (filter === "zip") return b.archives.some(safeZip);
    if (filter === "chosen") return chosen.has(b.key);
    return true;
  }
  const at = () =>
    single
      ? [single.book]
      : reviews.filter((r) => shown(r) && chosen.has(r.key) && !individual(r));
  const plans = () => at().map((r) => actionsFor(r, intent()));
  function stage(next) {
    stopPlayer();
    mode = next;
    const visible = {
      busy: ["busy", "stop"],
      pending: ["pending", "resume", "forget", "undo"],
      review: ["review", "apply", "undo"],
      confirm: ["summary", "back", "confirm"],
      done: ["summary", "done", "undo"],
    }[next];
    for (const id of [
      "busy",
      "pending",
      "resume",
      "forget",
      "review",
      "apply",
      "undo",
      "summary",
      "back",
      "confirm",
      "done",
      "stop",
    ])
      $(id).hidden = !visible.includes(id);
    $("undo").hidden ||= !batch?.restorable;
    $("undo").hidden ||= !!pending && pending.batch !== batch?.batch;
    $("error").textContent = "";
    $("cost").textContent = "";
    $("confirm").disabled = false;
    $("confirm").classList.remove("opt-delete");
    $("close").disabled = next === "busy";
    dialog.querySelector(".opt-scroll").scrollTop = 0;
  }
  function progress(text, i = 0, n = 0) {
    $("current").textContent = text;
    $("progress").max = n || 1;
    if (n) $("progress").value = i;
    else $("progress").removeAttribute("value");
  }
  function cost() {
    const good = reviews.filter((b) => shown(b) && safeForBatch(b));
    const all = $("all");
    all.disabled = !good.length;
    all.checked = !!good.length && good.every((b) => chosen.has(b.key));
    all.indeterminate = !all.checked && good.some((b) => chosen.has(b.key));
    const p = plans(),
      s = summarize(p);
    const input = $("limit");
    const overBudget =
      !input.validity.valid ||
      (input.value && s.required > input.valueAsNumber * 1e9);
    $("apply").disabled = !s.files || !!overBudget;
    $("size").textContent = fmt(s.saved);
    $("backup").textContent = fmt(s.backup);
    $("needed").textContent =
      "Нужно около " +
      fmt(s.required) +
      (s.working ? ", из них временно до " + fmt(s.working) : "");
    const regular = Object.keys(defaults).every(
      (k) => defaults[k] === options[k],
    );
    const onlyZip =
      options.zip &&
      Object.keys(options).every(
        (k) =>
          !options[k] || ["zip", "permanent", "compact", "relink"].includes(k),
      );
    $("defaults").setAttribute("aria-pressed", String(regular));
    $("only-zip").setAttribute("aria-pressed", String(onlyZip));
    $("plan").textContent = regular
      ? "Отдельные MP3, имена, теги, обложки и пути к файлам. M4B и M4A остаются в библиотеке."
      : onlyZip
        ? "Уберём ZIP, где каждая дорожка совпадает с отдельным MP3 целиком или с его началом. Имена и теги останутся прежними." +
          (p.some((x) => x.edits.some((i) => i.relink))
            ? " Восстановим подтверждённые пути в book.json."
            : "")
        : "Пользовательский план. Раскройте правила, чтобы сверить настройки.";
    if (s.permanent)
      $("plan").append(
        el(
          "span",
          "Удалим навсегда только проверенные дубли ZIP · " + s.permanent,
          "opt-warn",
        ),
      );
    $("cost").textContent = overBudget
      ? "Проверьте лимит места или подберите книги по размеру."
      : s.files
        ? "Книг в плане · " +
          p.filter((x) => x.edits.length || x.remove.length).length +
          "   /   Файлов · " +
          s.files
        : "Нет изменений для выбранных книг";
  }
  function draw() {
    stopPlayer();
    const list = $("list"),
      fragment = document.createDocumentFragment();
    const old = new Set(
      [...list.querySelectorAll("details[open]")].map((d) => d.dataset.key),
    );
    for (const b of reviews) {
      if (!shown(b)) continue;
      const row = el("div", null, "opt-book"),
        box = el("input");
      box.type = "checkbox";
      box.checked = chosen.has(b.key);
      box.disabled = !!individual(b);
      box.setAttribute("aria-label", "Выбрать · " + b.title);
      box.onchange = () => {
        box.checked ? chosen.add(b.key) : chosen.delete(b.key);
        if ($("filter").value === "chosen") draw();
        else cost();
      };
      const detail = el("details"),
        head = el("summary");
      detail.dataset.key = b.key;
      const plan = actionsFor(b, options),
        summary = [];
      if (plan.edits.some((i) => i.relink)) summary.push("Исправить связи");
      const extracted = plan.edits.filter((i) => i.extract).length;
      if (extracted) summary.push("MP3 из ZIP · " + extracted);
      if (plan.remove.length) summary.push("Убрать · " + plan.remove.length);
      if (namesFor(plan)) summary.push("Пути · " + namesFor(plan));
      if (tagsFor(plan)) summary.push("Теги · " + tagsFor(plan));
      const bytes = b.archives
        .filter(safeZip)
        .reduce((sum, z) => sum + z.size, 0);
      const caption = el("div");
      caption.append(el("strong", b.title));
      if (b.base !== b.title || b.author)
        caption.append(
          el("small", b.base === b.title ? b.author : b.base || root.name),
        );
      const normalize = b.canNormalizeAudio && plan.edits.length > 0;
      if (normalize)
        caption.append(
          el(
            "small",
            "Можно обработать. Звуковые данные останутся без изменений.",
          ),
        );
      else if (b.warnings.length)
        caption.append(
          el(
            "small",
            b.warnings[0] +
              (b.warnings.length > 1
                ? " (ещё " + (b.warnings.length - 1) + ")"
                : ""),
            "opt-warn",
          ),
        );
      const meta = el("div");
      const badge = el(
        "span",
        b.health === "optimize" && !summary.length
          ? "Вне плана"
          : healthLabels[b.health] || healthLabels.warning,
        "opt-health",
      );
      badge.dataset.health = b.health || "warning";
      meta.append(badge);
      meta.append(
        el(
          "strong",
          bytes ? "ZIP · " + fmt(bytes) : b.blocked ? "Пропуск" : "",
        ),
        el("small", summary.join("  /  ") || "Без изменений"),
      );
      head.append(caption, meta);
      detail.append(head);
      detail.ontoggle = () => {
        if (!detail.open && playing && detail.contains(playing)) stopPlayer();
        if (detail.open && detail.childElementCount === 1) {
          preview(b, plan, detail);
          showDiagnostics(b, detail.lastChild);
          for (const w of b.warnings.slice(normalize ? 0 : 1))
            if (
              !b.tracks?.some((t) => t.reason && w.endsWith(t.reason)) &&
              !b.archives.some((z) => w.startsWith(z.reason))
            )
              detail.lastChild.append(el("small", w, "opt-warn"));
        }
      };
      detail.open = old.has(b.key);
      row.append(box, detail);
      fragment.append(row);
    }
    list.replaceChildren(
      fragment.childNodes.length
        ? fragment
        : el("p", "Книг по этому фильтру нет."),
    );
    cost();
  }
  function showReview() {
    single = null;
    stage("review");
    $("count").textContent = reviews.length;
    $("attention").textContent = reviews.filter(
      (b) => b.warnings.length,
    ).length;
    $("scope").textContent =
      (selection
        ? "Проверены все файлы выбранных книг. "
        : "Проверена вся папка. ") +
      "В план входят только отмеченные книги под текущим фильтром.";
    for (const o of $("filter").options) {
      if (!(o.value in healthLabels)) continue;
      const count = reviews.filter(
        (b) => (b.health || "warning") === o.value,
      ).length;
      o.textContent = healthLabels[o.value] + " · " + count;
      o.disabled = !count;
    }
    $("options").replaceChildren();
    $("only-zip").disabled = !reviews.some((b) => b.archives.some(safeZip));
    if (batch?.books.some((b) => !b.complete))
      $("error").textContent =
        "В папке есть незавершённая обработка. Проверьте последнюю операцию перед продолжением.";
    for (const [k, title] of Object.entries(labels)) {
      if (k === "extract" && !reviews.some((b) => b.delivery)) continue;
      if (k === "lower" && !reviews.some((b) => b.lower.length)) continue;
      const label = checkbox("opt-" + k, title, options[k]);
      if (k === "permanent") label.className = "opt-warn";
      label.firstChild.onchange = () => {
        options[k] = label.firstChild.checked;
        if (k === "zip" && !options.zip) {
          $("permanent").checked = options.permanent = false;
        }
        $("permanent").disabled = !options.zip;
        draw();
      };
      $("options").append(label);
    }
    $("permanent").disabled = !options.zip;
    draw();
  }
  async function analyze(force = false) {
    controller = new AbortController();
    const { signal } = controller;
    stage("busy");
    $("status").textContent = "Проверяем файлы без изменений";
    $("stop").disabled = false;
    progress("Читаем каталог…");
    reviews = [];
    chosen.clear();
    $("filter").value = "all";
    try {
      batch = await lastBatch(rootId);
      pending = await pendingOptimization(rootId);
      if (pending) return showPending();
      const links = (await db.all("files")).filter(
        (r) => r.localRootId === rootId,
      );
      const jobs = await db.all("jobs");
      const busy = busyBooks(jobs, rootId);
      const restricted = new Set(
        jobs
          .filter(
            (j) =>
              j.folderRootId === rootId &&
              j.status === "restricted" &&
              !j.asset,
          )
          .map((j) => String(j.bookId)),
      );
      for (const b of await db.all("books")) {
        if (
          b.downloadRestricted &&
          links.some(
            (r) =>
              r.accountId === b.accountId && String(r.bookId) === String(b.id),
          )
        )
          restricted.add(String(b.id));
      }
      let read = 0,
        hits = 0;
      for (const [i, g] of groups.entries()) {
        signal.throwIfAborted();
        const update = () =>
          progress(
            i +
              1 +
              " из " +
              groups.length +
              " · " +
              g.title +
              (read ? " · Прочитано " + fmt(read) : ""),
            i,
            groups.length,
          );
        update();
        try {
          const files = await openGroup(root, g, signal);
          const key = "optimizer:" + rootId + ":cache:5:" + g.key;
          const stamp = signature(files);
          const cached = !force && (await db.get("meta", key));
          let report;
          if (
            cached?.report?.signature === stamp &&
            !busy.has(String(cached.report.bookId)) &&
            !cached.report.warnings.length &&
            cached.report.title === (g.title || cached.report.title)
          ) {
            report = cached.report;
            hits++;
          } else {
            report = await reviewBook(g, files, {
              signal,
              links,
              restricted,
              busy,
              progress: (bytes) => {
                read += bytes;
                update();
              },
            });
            await db.put("meta", { key, report }).catch(() => {});
          }
          reviews.push(report);
          if (safeForBatch(report)) chosen.add(report.key);
        } catch (e) {
          signal.throwIfAborted();
          reviews.push({
            key: g.key,
            base: g.base,
            title: g.title,
            archives: [],
            lower: [],
            items: [],
            warnings: [e.message],
            blocked: true,
          });
        }
      }
      signal.throwIfAborted();
      showReview();
      if (hits)
        $("scope").textContent += " Из прошлой проверки · " + hits + ".";
    } catch (e) {
      finish(
        signal.aborted
          ? "Проверка остановлена. Файлы не изменились."
          : e.message,
      );
    }
  }
  function finish(text, errors = []) {
    stage("done");
    $("summary").replaceChildren(
      el("h3", text),
      ...errors.map((s) => el("p", s, "opt-warn")),
    );
    if (pending)
      $("summary").append(
        el(
          "p",
          "Чтобы продолжить незавершённый план, снова откройте оптимизацию для этой папки.",
        ),
      );
  }
  function showPending() {
    stage("pending");
    $("pending-stats").textContent =
      "Готово книг · " +
      pending.completed +
      "   /   Осталось · " +
      pending.remaining +
      (pending.title ? "   /   " + pending.title : "");
  }
  function warnPermanent(box, count, saved) {
    if (!count) return;
    box.append(
      el(
        "p",
        "Удалим навсегда " +
          count +
          " ZIP" +
          (saved ? " (" + fmt(saved) + ")" : "") +
          ". Сначала проверим, что каждая дорожка совпадает с отдельным MP3 целиком или с его началом, байт в байт. Удаление архивов нельзя отменить.",
        "opt-warn opt-notice",
      ),
    );
    $("confirm").classList.add("opt-delete");
    $("confirm").textContent =
      (resuming ? "Продолжить и удалить " : "Применить и удалить ") +
      count +
      " ZIP навсегда";
  }
  function confirmResume() {
    restoring = false;
    resuming = true;
    stage("confirm");
    const box = $("summary");
    box.replaceChildren(
      el("h3", "Продолжить обработку в папке «" + root.name + "»?"),
      el("p", $("pending-stats").textContent),
      el(
        "p",
        "Применим ранее выбранные правила к оставшимся книгам из сохранённого плана. Текущее выделение не учитывается.",
      ),
    );
    $("confirm").textContent = "Продолжить обработку";
    warnPermanent(box, pending.permanent);
  }
  function confirm(undo) {
    restoring = undo;
    resuming = false;
    stage("confirm");
    const box = $("summary");
    $("confirm").textContent = undo ? "Восстановить" : "Подтвердить изменения";
    if (undo) {
      box.replaceChildren(
        el("h3", "Отменить обработку в папке «" + root.name + "»?"),
        el(
          "p",
          new Date(batch.started).toLocaleString("ru") +
            " · Файлов в резерве " +
            batch.restorable +
            ". Изменённые после обработки файлы не будут перезаписаны.",
        ),
        el(
          "p",
          "Будут восстановлены все доступные копии последней операции в этой папке. Текущее выделение не учитывается.",
        ),
      );
      if (batch.permanent)
        box.append(
          el(
            "p",
            "Безвозвратно удалённых ZIP · " +
              batch.permanent +
              ". Восстановить их из резерва нельзя.",
            "opt-warn",
          ),
        );
      const imported = batch.books.some((b) => b.imported);
      if (imported) {
        box.append(
          el(
            "p",
            "Журнал загружен из папки библиотеки. Проверьте пути перед восстановлением. Изменённые версии сохранятся в резерве.",
            "opt-warn",
          ),
        );
        $("confirm").textContent = "Подтвердить восстановление";
      }
      for (const b of batch.books) {
        if (!b.steps.some((s) => !s.permanent)) continue;
        if (!imported) {
          box.append(el("small", b.title));
          continue;
        }
        const group = el("details");
        group.append(el("summary", b.title));
        for (const step of b.steps) {
          if (step.permanent) continue;
          group.append(
            el(
              "p",
              step.created
                ? "Созданный файл · " + step.to
                : step.from === step.to
                  ? "Восстановить содержимое · " + step.from
                  : (step.to || "Из резерва") + " → " + step.from,
            ),
          );
        }
        box.append(group);
      }
      if (imported && batch.books.some((b) => b.steps.some((s) => s.created))) {
        $("confirm").disabled = true;
        box.append(
          el(
            "p",
            "В плане есть созданные файлы. Для их отмены нужен прежний профиль Chrome.",
            "opt-warn",
          ),
        );
      }
      return;
    }
    const p = plans(),
      s = summarize(p),
      removed = p.flatMap((x) => x.remove);
    $("confirm").disabled = !s.files;
    box.replaceChildren(
      el(
        "h3",
        single
          ? single.label + " · " + single.book.title
          : "Применить изменения в папке «" + root.name + "»?",
      ),
    );
    if (!single) {
      const total = p.filter((x) => x.edits.length || x.remove.length).length;
      const stats = el("div", null, "opt-stats");
      for (const [title, value] of [
        ["книг в плане", total],
        ["файлов", s.files],
        ["удаление ZIP", fmt(s.saved)],
        ["на резерв", fmt(s.backup)],
      ]) {
        const item = el("div");
        item.append(el("b", value), title);
        stats.append(item);
      }
      const selectedBooks = at();
      const details = [
        ["Имена и пути", p.reduce((n, x) => n + namesFor(x), 0)],
        ["Теги", p.reduce((n, x) => n + tagsFor(x), 0)],
        [
          "Восстановить ID3",
          p.flatMap((x) => x.edits).filter((i) => i.repair).length,
        ],
        [
          "Пути в book.json",
          p.reduce(
            (sum, x, index) =>
              sum +
              (x.edits.some((i) => i.relink)
                ? selectedBooks[index].matches.length
                : 0),
            0,
          ),
        ],
        ["Убрать в резерв", removed.length - s.permanent],
      ]
        .filter(([, n]) => n)
        .map(([title, n]) => title + " · " + n);
      box.append(stats);
      // A monolithic edition can carry an unrelated publisher title. Surface
      // that conflict before confirming a library-wide metadata update.
      const conflicts = p
        .flatMap((plan) => plan.edits)
        .filter((i) => {
          const prior = i.fields?.title,
            next = i.changes?.title;
          if (
            !prior ||
            !next ||
            !/\.m4[ab]$/i.test(i.from) ||
            i.fields.album !== prior
          )
            return false;
          const words = (title) =>
            title.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
          const current = new Set(words(prior));
          return !words(next).some((word) => current.has(word));
        });
      if (conflicts.length) {
        const section = el("details", null, "opt-removed");
        section.open = conflicts.length === 1;
        section.append(
          el(
            "summary",
            "Название в аудиофайле отличается от карточки · " +
              conflicts.length,
          ),
        );
        for (const i of conflicts)
          section.append(
            el(
              "small",
              i.from.split("/").at(-1) +
                " · «" +
                i.fields.title +
                "» → «" +
                i.changes.title +
                "»",
            ),
          );
        box.append(section);
      }
      if (details.length) box.append(el("p", details.join("   /   ")));
      box.append(
        el(
          "p",
          "MP3, M4B и M4A останутся в библиотеке. Разница в длительности между форматами не влияет на выбор.",
        ),
      );
    }
    box.append(el("p", "После обработки уберём освободившиеся пустые папки."));
    warnPermanent(box, s.permanent, s.saved);
    if (single) {
      if (single.file)
        box.append(
          el(
            "p",
            "Источник · " + single.file.name + " · " + fmt(single.file.size),
          ),
        );
      if (single.action === "copy")
        box.append(
          el(
            "p",
            "Проверьте издание. Копия будет привязана как локальный файл. Статус покупки останется прежним.",
          ),
        );
      if (single.action === "replace")
        box.append(
          el(
            "p",
            "Длительность новой дорожки · " +
              clock(single.book.replacement.seconds) +
              ". Сверьте главу и голос чтеца. Исходная дорожка сохранится в резерве.",
            "opt-warn",
          ),
        );
      if (single.action === "subset")
        box.append(
          el(
            "p",
            "ZIP сохранится в резерве. Файлы в нём отличаются от отдельных MP3, перед подтверждением сверьте издание.",
          ),
        );
      if (single.action === "repair")
        box.append(
          el(
            "p",
            "Заново запишем теги, сохранив звуковые данные. Дорожки с пропусками звука останутся без изменений.",
          ),
        );
      for (const item of p[0].edits) box.append(el("small", item.to));
    }
    const extracted = p.flatMap((x) => x.edits).filter((i) => i.extract);
    if (extracted.length)
      box.append(
        el(
          "p",
          "Отдельных MP3 из ZIP · " +
            extracted.length +
            ". После проверки всех дорожек архив перейдёт в резерв. M4B и M4A сохранятся. Перенос папки этой книги доступен после повторной проверки.",
        ),
      );
    if (extracted.some((i) => !i.create))
      box.append(
        el(
          "p",
          "У MP3 в архиве выше битрейт. Длительности совпадают, но запись может отличаться. Предыдущие MP3 сохранятся в резерве.",
          "opt-warn",
        ),
      );
    if (s.required) {
      const space = el("div", null, "opt-notice");
      space.append(
        el(
          "strong",
          "До запуска нужно примерно " + fmt(s.required) + " свободного места",
        ),
        el(
          "div",
          "Резерв ≈ " +
            fmt(s.backup) +
            "   /   Прирост файлов до " +
            fmt(s.growth) +
            "   /   Временно до " +
            fmt(s.working),
        ),
        el(
          "div",
          "Chrome не показывает свободное место в папке. Оставьте запас на диске.",
        ),
      );
      if (s.backup || s.compactCount)
        space.append(
          el(
            "div",
            "Данные для отмены хранятся в .dowlit-backups." +
              (s.compactCount
                ? " Файлов с компактным резервом · " + s.compactCount
                : ""),
          ),
        );
      box.append(space);
    }
    if (options.lower && removed.some((r) => !r.archive && !r.delivery))
      box.append(
        el(
          "p",
          "У дорожек меньший битрейт и близкая длительность. Содержимое может отличаться. При переносе в резерв эта версия перестанет отображаться в плеере.",
          "opt-warn",
        ),
      );
    if (removed.length) {
      const files = el("details", null, "opt-removed");
      files.append(
        el(
          "summary",
          "Показать файлы для удаления или переноса в резерв · " +
            removed.length,
        ),
      );
      for (const r of removed)
        files.append(
          el(
            "small",
            (r.permanent ? "Удалить · " : "В резерв · ") +
              r.from +
              (r.archive?.subsetOnly
                ? " · В архиве укороченные копии"
                : r.archive?.sameDefects
                  ? " · Те же дефекты в обеих копиях"
                  : ""),
          ),
        );
      box.append(files);
    }
  }
  async function apply() {
    if (mode !== "confirm" || (pending && !resuming && !restoring)) return;
    const previousBatch = batch?.batch,
      resumedBatch = pending?.batch;
    const selected = restoring || resuming ? [] : at();
    const summary = restoring || resuming ? null : summarize(plans());
    const confirmed = resuming ? !!pending.permanent : !!summary?.permanent;
    stage("busy");
    controller = new AbortController();
    $("status").textContent = restoring
      ? "Восстанавливаем оригиналы"
      : "Применяем план по одной книге";
    $("stop").disabled = false;
    progress("Проверяем доступ…");
    try {
      const target = await writableRoot();
      if (root.isSameEntry && !(await root.isSameEntry(target)))
        throw Error("Активная папка изменилась.");
      const opts = {
        signal: controller.signal,
        onProgress: progress,
        confirmPermanent: confirmed,
        resumable: !single,
        copySource: single?.file,
        reviewedBooks: restoring ? batch.books : undefined,
      };
      const result = restoring
        ? await undoOptimization(target, rootId, batch.batch, opts)
        : resuming
          ? await resumeOptimization(target, rootId, pending.batch, opts)
          : await applyOptimization(
              target,
              rootId,
              selected,
              groups,
              { ...intent(), permanent: confirmed },
              opts,
            );
      if (result.scan) await after(result.scan);
      single = null;
      batch = await lastBatch(rootId);
      pending = await pendingOptimization(rootId);
      finish(
        (restoring ? "Восстановлено книг · " : "Обработано книг · ") +
          result.completed,
        result.errors,
      );
      if (!pending && !result.errors.length && summary?.permanent)
        $("cost").textContent =
          "Удалено ZIP · " + summary.permanent + "   /   " + fmt(summary.saved);
      if (result.journalWarning)
        $("summary").append(el("p", result.journalWarning, "opt-warn"));
      if (result.cleanup?.removed)
        $("cost").textContent +=
          ($("cost").textContent ? "   /   " : "") +
          "Убрано пустых папок · " +
          result.cleanup.removed;
      if (result.cleanup?.skipped || result.cleanupWarning)
        $("summary").append(
          el(
            "p",
            result.cleanupWarning ||
              "Часть папок пропущена. Проверьте их в разделе «Файлы → Очистка».",
          ),
        );
    } catch (e) {
      batch = await lastBatch(rootId).catch(() => null);
      pending = await pendingOptimization(rootId).catch(() => pending);
      finish("Проверьте результат", [e.message]);
    }
    // A ZIP-only operation may leave an older, unrelated undo entry.
    if (
      resuming
        ? batch?.batch !== resumedBatch
        : restoring || batch?.batch === previousBatch
    )
      $("undo").hidden = true;
  }
  $("all").onchange = () => {
    for (const r of reviews.filter(shown)) {
      if (!$("all").checked) chosen.delete(r.key);
      else if (safeForBatch(r)) chosen.add(r.key);
    }
    draw();
  };
  $("defaults").onclick = () => {
    Object.assign(options, defaults);
    $("filter").value = "all";
    showReview();
  };
  $("only-zip").onclick = () => {
    for (const k of Object.keys(options))
      options[k] = ["zip", "permanent", "compact", "relink"].includes(k);
    $("filter").value = "zip";
    showReview();
  };
  $("fit").onclick = () => {
    const limit = $("limit").valueAsNumber;
    if (!Number.isFinite(limit) || !$("limit").validity.valid) {
      $("limit").focus();
      return;
    }
    const picked = fitBooks(at(), options, limit * 1e9);
    if (!picked.length) {
      $("cost").textContent =
        "Нет подходящих книг. Измените лимит или выделение.";
      return;
    }
    chosen.clear();
    for (const key of picked) chosen.add(key);
    $("filter").value = "chosen";
    draw();
  };
  $("limit").value = "";
  $("limit").oninput = cost;
  $("rules").open = false;
  $("budget").open = false;
  $("filter").onchange = draw;
  $("close").onclick = $("done").onclick = () => dialog.close();
  $("undo").onclick = () => {
    single = null;
    confirm(true);
  };
  $("apply").onclick = () => confirm(false);
  $("resume").onclick = confirmResume;
  $("forget").onclick = async () => {
    stage("busy");
    $("status").textContent = "Сбрасываем незавершённый план…";
    $("stop").disabled = true;
    progress("Файлы и резервные копии останутся на месте.");
    try {
      await forgetOptimization(rootId, pending.batch);
      await analyze();
    } catch (e) {
      showPending();
      $("error").textContent = e.message;
    }
  };
  $("confirm").onclick = apply;
  $("back").onclick = () => {
    if (pending) showPending();
    else if (restoring) analyze();
    else showReview();
  };
  $("stop").onclick = () => {
    controller.abort();
    $("stop").disabled = true;
    $("status").textContent = "Завершаем текущий шаг…";
  };
  $("recheck").onclick = () => analyze(true);
  $("folder").textContent = root.name;
  dialog.oncancel = (e) => {
    if (mode === "busy") e.preventDefault();
  };
  dialog.onclose = () => {
    stopPlayer();
    single = null;
  };
  dialog.showModal();
  await analyze();
}
