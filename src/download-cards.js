import { matchesJob, summarizeJobs } from "./download-groups.js";
import { formatBytes } from "./core.js";

const typeNames = {
  audio: "Аудио",
  text: "Текст",
  assets: "Обложка и описание",
  other: "Прочее",
};
const typeIcons = {
  audio: "headphones",
  text: "book",
  assets: "info",
  other: "file",
};
const filename = (job) =>
  String(job.localPath || job.actualFilename || job.path || job.filename || "")
    .split(/[\\/]/)
    .pop() || "Файл";
function statusOf(s) {
  if (s.onlyRestricted) return "restricted";
  if (s.onlyRestored) return "restored";
  if (s.completed === s.total) return "completed";
  if (s.transferring.some((j) => j.status === "downloading"))
    return "downloading";
  if (s.transferring.length) return "starting";
  if (s.active) return "queued";
  if (s.failed) return "failed";
  if (s.paused) return "paused";
  return "cancelled";
}

export function createDownloadCards({
  node,
  icon,
  bookLink,
  button,
  fileCount,
  labels,
  formatLabels,
  control,
}) {
  const list = document.getElementById("jobs");
  const expanded = new Set();
  const snapshots = new WeakMap();
  const picker = document.getElementById("job-picker");
  const select = picker.querySelector("select");
  let pickerIds = null;
  const formatName = (key) =>
    formatLabels[key] ||
    { cover: "Обложка", metadata: "Описание" }[key] ||
    key ||
    "Файл";
  const summaryFor = (jobs, filter) =>
    summarizeJobs(
      filter === "restricted"
        ? jobs.filter((j) => matchesJob(j, filter))
        : jobs,
    );

  function meter(s, name) {
    const box = node("div", "job-meter");
    const line = node("div", "job-top-line");
    const status = statusOf(s);
    const label =
      (status === "completed" && s.review
        ? "Проверьте аудио"
        : labels[status]) +
      (s.failed && status !== "failed" ? " · ошибок " + s.failed : "") +
      (s.restricted && !s.onlyRestricted
        ? " · только на ЛитРес " + s.restricted
        : "");
    line.append(node("span", "job-status " + status, label));
    box.append(line);
    if (s.onlyRestricted || s.onlyRestored) return box;
    const value =
      s.unknown && s.total === 1 && !s.completed ? "…" : s.percent + "%";
    line.append(node("strong", "", value));
    const track = node("div", "job-progress");
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-label", "Загрузка · " + name);
    if (value !== "…") track.setAttribute("aria-valuenow", String(s.percent));
    track.setAttribute(
      "aria-valuetext",
      s.completed + " из " + s.total + (value !== "…" ? " · " + value : ""),
    );
    const bar = node("span");
    bar.style.width = s.percent + "%";
    track.append(bar);
    box.append(track);
    return box;
  }
  function size(s) {
    if (s.unknown)
      return s.received ? formatBytes(s.received) + " получено" : "";
    if (!s.bytes) return "";
    return (
      (s.received && s.completed !== s.total
        ? formatBytes(s.received) + " из "
        : "") + formatBytes(s.bytes)
    );
  }
  function toggle(host, group, name, key, kind, className) {
    const open = expanded.has(key);
    const container = node("div", "job-disclosure");
    const trigger = button("", "", null, className);
    const arrow = icon("chevron");
    arrow.classList.add("job-chevron");
    trigger.append(arrow);
    // The link and disclosure are separate keyboard and pointer targets.
    const style =
      className === "job-toggle" ? "job-file-icon" : "job-kind-icon";
    const symbol = bookLink(group, style) || node("span", style);
    symbol.append(icon(typeIcons[kind] || "library"));
    container.append(trigger, symbol);
    host.append(container);
    trigger.setAttribute("aria-expanded", String(open));
    trigger.setAttribute("aria-label", name);
    return trigger;
  }
  function disclosure(host, trigger, key, contents) {
    let body;
    function update() {
      const open = expanded.has(key);
      trigger.setAttribute("aria-expanded", String(open));
      if (open) {
        body = contents();
        host.append(body);
      } else body?.remove();
    }
    trigger.onclick = () => {
      if (expanded.has(key)) expanded.delete(key);
      else expanded.add(key);
      update();
    };
    if (expanded.has(key)) update();
  }
  function actions(jobs, name, filter, inspect = false) {
    const row = node("div", "job-actions");
    const single = jobs.length === 1 ? jobs[0] : null;
    const visible = jobs.filter(
      (job) =>
        !["restricted", "restored"].includes(job.status) &&
        matchesJob(job, filter),
    );
    if (!visible.length) return row;
    function add(action, label, glyph, invoke) {
      const b = button("", action, glyph, "icon-button");
      b.title = label;
      b.setAttribute("aria-label", label + " · " + name);
      if (invoke) b.onclick = () => invoke(b);
      else b.dataset.jobId = single.id;
      row.append(b);
    }
    function command(key, label, glyph, candidates) {
      if (!candidates.length) return;
      if (single) add(key + "-job", label, glyph);
      else
        add(
          key + "-group",
          label + " · " + fileCount(candidates.length),
          glyph,
          (b) =>
            control(
              b,
              key,
              candidates.map((j) => j.id),
              name,
            ),
        );
    }
    const active = visible.filter((j) => matchesJob(j, "active"));
    command("pause", "Приостановить", "pause", active);
    command(
      "resume",
      "Продолжить",
      "play",
      visible.filter((j) => j.status === "paused"),
    );
    command(
      "retry",
      single ? "Повторить" : "Повторить ошибки",
      "refresh",
      visible.filter(
        (j) => j.status === "failed" || (single && j.status === "cancelled"),
      ),
    );
    command(
      "cancel",
      "Отменить",
      "x",
      visible.filter((j) => j.status === "paused" || matchesJob(j, "active")),
    );
    if (single?.postprocess?.status === "failed")
      add("retry-processing", "Повторить распаковку", "refresh");
    if (
      single?.status === "completed" &&
      (single.downloadId || single.folderRootId)
    )
      add("show-file", "Показать в папке", "folder");
    if (inspect && !single)
      add("inspect-files", "Выбрать отдельный файл", "list", () =>
        inspectFiles(visible, name),
      );
    return row;
  }

  function healthIssues(host, jobs) {
    const warnings = jobs.filter((j) => j.healthWarning);
    if (!warnings.length) return;
    const first = warnings[0];
    host.append(
      node(
        "div",
        "job-error",
        filename(first) +
          " · " +
          first.healthWarning +
          (warnings.length > 1 ? " · ещё " + (warnings.length - 1) : ""),
      ),
    );
  }
  function issues(host, jobs) {
    healthIssues(host, jobs);
    const errors = jobs.filter((j) => j.status === "failed" && j.error);
    if (errors.length) {
      const first = errors[0];
      host.append(
        node(
          "div",
          "job-error",
          (jobs.length > 1 ? filename(first) + " · " : "") +
            first.error +
            (errors.length > 1 ? " · ещё " + (errors.length - 1) : ""),
        ),
      );
    }
    const archive =
      jobs.find((j) => j.postprocess?.status === "failed") ||
      jobs.find((j) => j.extractArchives && j.status === "completed");
    if (archive) {
      const p = archive.postprocess || { status: "pending" };
      const message = {
        failed: "Не удалось распаковать ZIP",
        processing: "Распаковываем ZIP…",
        completed: "ZIP распакован · исходный архив сохранён",
        pending:
          "Распаковка ZIP ожидает доступа к папке и открытой страницы Dowlit",
      };
      host.append(
        node(
          "div",
          p.status === "failed" ? "job-error" : "job-processing",
          message[p.status] + (p.error ? " · " + p.error : ""),
        ),
      );
    }
  }
  // The optional file selector is created on demand. The queue itself never
  // builds a list of chapters, even for an expanded format with hundreds of files.
  function inspectFiles(jobs, name) {
    pickerIds = jobs.map((j) => j.id);
    picker.querySelector("h2").textContent = name;
    select.replaceChildren(
      ...jobs.map((j, i) => new Option(filename(j), String(i))),
    );
    const first = jobs.findIndex(
      (j) =>
        j.status === "failed" ||
        j.healthWarning ||
        j.status === "downloading" ||
        j.status === "cancelled",
    );
    select.selectedIndex = Math.max(first, 0);
    updatePicker(jobs);
    picker.showModal();
  }
  function updatePicker(jobs) {
    const byId = new Map(jobs.map((j) => [j.id, j]));
    select.onchange = () => {
      const job = byId.get(pickerIds[select.selectedIndex]);
      if (!job || job.status === "restricted" || job.status === "restored")
        return picker.close();
      const body = picker.querySelector(".job-picked");
      const summary = summarizeJobs([job]);
      body.replaceChildren(
        node(
          "div",
          "job-destination",
          job.localPath || job.actualFilename || job.path || filename(job),
        ),
        meter(summary, filename(job)),
        node("small", "", size(summary)),
        actions([job], filename(job), "all"),
      );
      issues(body, [job]);
    };
    select.onchange();
  }
  picker.onclose = () => {
    pickerIds = null;
    select.onchange = null;
    select.replaceChildren();
    picker.querySelector(".job-picked").replaceChildren();
  };

  function formatRow(format, filter) {
    const { jobs, folder } = format;
    const s = summaryFor(jobs, filter);
    const chosen =
      jobs.find((job) => job.outputFormat)?.outputFormat || format.key;
    const label = formatName(chosen)
      .replace(/^mp3-(\d+)$/i, "MP3 · $1 кбит/с")
      .replace(/^mp3-vbr$/i, "MP3 · переменный битрейт");
    const row = node("div", "job-format");
    const info = node("div", "job-tracks");
    const top = node("div", "job-format-name");
    top.append(node("strong", "", label));
    if (s.onlyRestricted || s.onlyRestored) {
      info.append(
        top,
        node(
          "div",
          "job-destination",
          s.onlyRestored
            ? "Ранее выбранный формат. Проверьте доступные файлы заново."
            : "Скачивание файла недоступно",
        ),
      );
      row.append(info, meter(s, label));
      return row;
    }
    if (jobs.length > 1)
      top.append(node("span", "", s.completed + " из " + s.total));
    info.append(top);
    const stage = s.transferring.find((j) => j.stage)?.stage;
    if (stage) info.append(node("div", "job-current", stage));
    if (jobs.length === 1) {
      const current = jobs[0];
      const text = node("div", "job-filename", filename(current));
      text.title =
        current.localPath || current.actualFilename || current.path || "";
      info.append(text);
    } else {
      for (const job of s.transferring) {
        if (job.stage) continue;
        const part = summarizeJobs([job]);
        const what = job.status === "starting" ? "Подготовка" : "Сейчас";
        info.append(
          node(
            "div",
            "job-current",
            what +
              " · " +
              filename(job) +
              (part.unknown ? "" : " · " + part.percent + "%"),
          ),
        );
      }
    }
    const dest = node(
      "div",
      "job-destination",
      [folder, size(s)].filter(Boolean).join(" · "),
    );
    info.append(dest);
    const checked =
      jobs.find((j) => j.recovered) || jobs.find((j) => j.audioNote);
    if (checked)
      info.append(
        node(
          "div",
          "job-processing",
          (checked.audioSource === "zip"
            ? "Дорожки из ZIP · "
            : "Отдельные MP3 · ") + checked.audioNote,
        ),
      );
    const manifestError = jobs.find((j) => j.manifestWarning);
    if (manifestError)
      info.append(
        node(
          "div",
          "job-error",
          "Пути в book.json не обновлены · " + manifestError.manifestWarning,
        ),
      );
    const tagError = jobs.find((j) => j.tagWarning);
    if (tagError)
      info.append(
        node("div", "job-processing", "Теги · " + tagError.tagWarning),
      );
    issues(info, jobs);
    row.append(
      info,
      meter(s, label),
      actions(jobs, label + " · " + folder, filter, true),
    );
    return row;
  }
  function typeRow(group, type, filter) {
    const key = group.key + "/" + type.key;
    const row = node("section", "job-type");
    const name = typeNames[type.key];
    const trigger = toggle(row, group, name, key, type.key, "job-type-toggle");
    const body = node("span", "job-type-meta");
    const s = summaryFor(type.jobs, filter);
    const formats = [...new Set(type.formats.map((f) => formatName(f.key)))];
    body.append(
      node("strong", "", name),
      node(
        "span",
        "job-type-list",
        type.key === "assets" ? "" : formats.join(" · "),
      ),
      node(
        "span",
        "job-type-count",
        s.onlyRestricted || s.onlyRestored
          ? labels[statusOf(s)]
          : s.completed + " из " + s.total,
      ),
    );
    if (s.failed) body.append(node("span", "job-error", "Ошибок " + s.failed));
    trigger.append(body);
    disclosure(row, trigger, key, () => {
      const body = node("div", "job-formats");
      for (const format of type.formats) body.append(formatRow(format, filter));
      return body;
    });
    return row;
  }
  function card(group, filter) {
    const { key, title, jobs } = group;
    // Covers and book.json are often queued last, hence first in the history.
    const types = [...group.types].sort(
      (a, b) => Number(a.key === "assets") - Number(b.key === "assets"),
    );
    const row = node("article", "job-card");
    row.dataset.bookKey = key;
    const head = node("div", "job-heading");
    const s = summaryFor(jobs, filter);
    const trigger = toggle(
      head,
      group,
      title,
      key,
      types[0]?.key || "other",
      "job-toggle",
    );
    const body = node("span", "job-body");
    const caption = node("strong", "job-title", title);
    caption.title = title;
    const kinds =
      types
        .filter((t) => t.key !== "assets")
        .map((t) => typeNames[t.key])
        .join(" · ") || typeNames.assets;
    body.append(
      caption,
      node(
        "span",
        "job-meta",
        (s.onlyRestricted
          ? [kinds, "Скачивание файла недоступно"]
          : s.onlyRestored
            ? [kinds, "Выберите формат для скачивания"]
            : [kinds, s.completed + " из " + s.total, size(s)]
        )
          .filter(Boolean)
          .join(" · "),
      ),
    );
    if (jobs.length === 1 && !s.onlyRestricted) issues(body, jobs);
    else healthIssues(body, jobs);
    trigger.append(body);
    const controls = actions(jobs, title, filter);
    if (s.onlyRestored) {
      const download = button(
        "Скачать",
        null,
        "download",
        "button button-small button-outline",
      );
      download.dataset.previewId = group.id;
      controls.append(download);
    } else if (s.onlyRestricted) {
      const link = bookLink(group, "button button-small button-outline");
      if (link) {
        link.textContent = "Открыть ↗";
        controls.append(link);
      }
    }
    head.append(meter(s, title), controls);
    row.append(head);
    disclosure(row, trigger, key, () => {
      const details = node("div", "job-details");
      for (const type of types) details.append(typeRow(group, type, filter));
      return details;
    });
    return row;
  }
  function render(page, jobs, filter) {
    if (picker.open && pickerIds) updatePicker(jobs);
    const focus = document.activeElement;
    const owner = focus.closest(".job-card");
    const index = owner
      ? [...owner.querySelectorAll("button, a")].indexOf(focus)
      : -1;
    while (list.childElementCount > page.length) list.lastElementChild.remove();
    page.forEach((group, i) => {
      const old = list.children[i];
      const stamp = JSON.stringify([
        filter,
        group.title,
        group.url,
        group.key,
        group.jobs,
      ]);
      if (snapshots.get(old) === stamp) return;
      const row = card(group, filter);
      snapshots.set(row, stamp);
      if (!old) list.append(row);
      else old.replaceWith(row);
    });
    if (owner && !focus.isConnected) {
      const row = [...list.children].find(
        (r) => r.dataset.bookKey === owner.dataset.bookKey,
      );
      const next = row?.querySelectorAll("button, a")[index];
      const target =
        next &&
        next.tagName === focus.tagName &&
        next.dataset.action === focus.dataset.action
          ? next
          : row?.querySelector(".job-toggle");
      target?.focus({ preventScroll: true });
    }
  }
  return { render, reset: () => expanded.clear() };
}
