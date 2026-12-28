import { planCleanup, applyCleanup } from "./library-cleanup.js";

const $ = (id) => document.getElementById("cleanup-" + id);
const count = (n) => n.toLocaleString("ru-RU");

function list(target, items) {
  const rows = document.createDocumentFragment();
  for (const text of items) {
    const row = document.createElement("li");
    row.textContent = text;
    rows.append(row);
  }
  target.replaceChildren(rows);
}

export async function openCleanup({ root, rootId, write }) {
  const dialog = $("dialog");
  if (dialog.open) return;
  const controller = new AbortController();
  let plan,
    busy,
    applying = false;
  const onProgress = (text) => {
    if (!controller.signal.aborted) $("status").textContent = text;
  };
  function show(
    status,
    { running = false, ready = false, warnings = [] } = {},
  ) {
    busy = running;
    $("status").textContent = status;
    $("progress").hidden = $("stop").hidden = !running;
    $("close").hidden = running;
    $("notice").hidden = $("confirm").hidden = $("cancel").hidden = !ready;
    $("done").hidden = running || ready;
    $("error").hidden = true;
    $("warnings").hidden = !warnings.length;
    list($("warnings"), warnings);
    dialog.querySelector(".cleanup-body").scrollTop = 0;
    // Never move focus to the destructive action as the preview arrives.
    if (dialog.open) $("status").focus({ preventScroll: true });
  }
  function failed(error) {
    if (controller.signal.aborted || error.name === "AbortError") {
      show(applying ? "Очистка остановлена" : "Проверка остановлена");
      return;
    }
    show(
      applying ? "Не удалось завершить очистку" : "Не удалось проверить папку",
    );
    $("error").textContent = error.message || String(error);
    $("error").hidden = false;
  }
  function stop() {
    controller.abort();
    $("stop").disabled = true;
    $("status").textContent = "Останавливаем…";
  }

  $("scope").textContent = "Вся библиотека · " + root.name;
  $("review").hidden = $("result").hidden = true;
  $("details").open = false;
  $("stop").disabled = false;
  $("close").onclick =
    $("done").onclick =
    $("cancel").onclick =
      () => {
        if (!busy) dialog.close();
      };
  $("stop").onclick = stop;
  dialog.oncancel = (event) => {
    if (!busy) return;
    event.preventDefault();
    stop();
  };
  dialog.onclose = () => {
    controller.abort();
    plan = null;
    $("list").replaceChildren();
  };
  $("details").ontoggle = () => {
    if (plan && $("details").open && !$("list").childElementCount)
      list(
        $("list"),
        plan.folders.map((item) => item.path),
      );
  };
  $("confirm").onclick = async () => {
    if (busy || !plan || applying || $("confirm").hidden) return;
    applying = true;
    $("review").hidden = true;
    show("Убираем остатки…", { running: true });
    try {
      const result = await write((directory, signal) => {
        const combined = AbortSignal.any([controller.signal, signal]);
        combined.throwIfAborted();
        return applyCleanup(directory, rootId, plan, {
          signal: combined,
          onProgress,
        });
      });
      const { folders, receipts, cancelled, warnings } = result;
      const skipped = folders.skipped + receipts.skipped;
      $("result").textContent =
        "Удалено папок · " +
        count(folders.removed) +
        "  /  Квитанций · " +
        count(receipts.removed) +
        (skipped ? "  /  Пропущено · " + count(skipped) : "");
      $("result").hidden = false;
      show(cancelled ? "Очистка остановлена" : "Очистка завершена", {
        warnings,
      });
    } catch (error) {
      failed(error);
    }
  };
  show("Проверяем папки и квитанции…", { running: true });
  dialog.showModal();
  try {
    plan = await planCleanup(root, rootId, {
      signal: controller.signal,
      onProgress,
    });
    controller.signal.throwIfAborted();
    const { folders, receipts, warnings } = plan;
    const ready = folders.length + receipts.length > 0;
    $("folders").textContent = count(folders.length);
    $("receipts").textContent = count(receipts.length);
    $("details").hidden = !folders.length;
    $("explain").hidden = !receipts.length;
    $("review").hidden = !ready;
    show(ready ? "Можно удалить" : "Нечего удалять", { ready, warnings });
  } catch (error) {
    failed(error);
  }
}
