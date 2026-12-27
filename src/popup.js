import { formatBytes } from "./core.js";
const $ = (id) => document.getElementById(id);
async function api(action, params = {}) {
  const response = await chrome.runtime.sendMessage({ action, ...params });
  if (!response?.ok) {
    const e = new Error(
      response?.error || "Не удалось связаться с расширением.",
    );
    e.code = response?.code;
    throw e;
  }
  return response.data;
}
function error(e) {
  $("error").textContent = e.message || String(e);
  $("error").hidden = false;
  $("loading").hidden = true;
  $("content").hidden = false;
}
async function openLibrary(route = "library") {
  try {
    await api("openLibrary", { hash: `#${route}` });
    window.close();
  } catch (e) {
    error(e);
  }
}
function render(s) {
  $("loading").hidden = true;
  $("content").hidden = false;
  const connected = !!s.account;
  $("welcome").hidden = connected;
  $("connected").hidden = !connected;
  if (!connected) return;
  const status = s.connection?.status || "connected",
    needsAuth = ["expired", "account-changed", "restored"].includes(status);
  $("auth-note").hidden = !needsAuth;
  $("auth-title").textContent =
    status === "account-changed"
      ? "В браузере другой аккаунт"
      : "Войдите снова на ЛитРес";
  $("auth-description").textContent =
    status === "account-changed"
      ? "Загрузки прежнего аккаунта на паузе. Войдите в нужный аккаунт или подтвердите подключение нового."
      : "Ваш каталог и история сохранены. Новые загрузки приостановлены до подтверждения входа.";
  $("account-label").textContent = s.account.label || "ЛитРес подключён";
  $("total").textContent = s.stats?.total ?? s.books?.length ?? 0;
  $("saved").textContent = s.stats?.downloaded ?? 0;
  const fresh = s.stats?.new ?? 0;
  $("new").textContent = fresh;
  $("new-btn").hidden = !fresh;
  $("new-btn").textContent = `Посмотреть новое · ${fresh}`;
  const jobs = (s.jobs || []).filter((j) =>
    ["queued", "starting", "downloading", "paused"].includes(j.status),
  );
  $("queue").hidden = !jobs.length;
  if (jobs.length) {
    const current = jobs.find((j) => j.status === "downloading") || jobs[0],
      total = Number(current.totalBytes) || 0,
      bytes = Number(current.bytesReceived) || 0,
      pct = total ? Math.min(100, Math.round((bytes / total) * 100)) : 0;
    $("queue-title").textContent =
      current.bookTitle || current.filename || "Сохранение книг";
    $("queue-count").textContent =
      current.status === "paused" ? "На паузе" : `${jobs.length} в очереди`;
    $("queue-progress").style.width = `${pct}%`;
    $("queue-bytes").textContent =
      `${formatBytes(bytes)}${total ? ` / ${formatBytes(total)}` : ""}`;
    $("queue-percent").textContent = `${pct}%`;
  }
  if (s.sync?.running) $("last-sync").textContent = "Обновляем библиотеку…";
  else if (s.sync?.error) {
    $("last-sync").textContent = "Не удалось обновить библиотеку";
  } else if (s.sync?.lastSuccess) {
    const date = new Date(s.sync.lastSuccess);
    $("last-sync").textContent = Number.isNaN(date.getTime())
      ? ""
      : "Проверено " +
        new Intl.DateTimeFormat("ru", {
          day: "numeric",
          month: "short",
          hour: "2-digit",
          minute: "2-digit",
        }).format(date);
  } else $("last-sync").textContent = "";
}
let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    render(await api("getState"));
  } catch (e) {
    error(e);
  } finally {
    refreshing = false;
  }
}
async function connect(btn, feedback) {
  btn.disabled = true;
  feedback.hidden = false;
  feedback.textContent = "Проверяем вход…";
  try {
    await api("connect");
    feedback.hidden = true;
    await openLibrary();
  } catch (e) {
    feedback.textContent =
      e.code === "AUTH"
        ? "Пока не удалось подтвердить вход. Откройте ЛитРес, войдите в аккаунт и вернитесь к проверке."
        : e.message;
    feedback.hidden = false;
    await refresh();
  } finally {
    btn.disabled = false;
  }
}
$("connect-btn").addEventListener("click", () =>
  connect($("connect-btn"), $("welcome-feedback")),
);
$("reauth-btn").addEventListener("click", () =>
  connect($("reauth-btn"), $("reauth-feedback")),
);
$("open-btn").addEventListener("click", () => openLibrary());
$("new-btn").addEventListener("click", () => openLibrary("new"));
document
  .querySelectorAll("[data-route]")
  .forEach((b) =>
    b.addEventListener("click", () => openLibrary(b.dataset.route)),
  );
refresh();
setInterval(refresh, 2000);
