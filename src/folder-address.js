// Directory handles expose only the final component. This optional address is
// a display label, keyed by handle identity and never used for file operations.
export function validateFolderAddress(value, name) {
  let path = value.trim().replace(/^"(.*)"$/, "$1");
  if (/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(path))
    throw new Error("В пути есть непечатаемые символы.");
  const drive = /^[a-z]:[\\/]/i.test(path);
  const network = path.startsWith("\\\\") || path.startsWith("//");
  const windows = drive || network;
  if (!windows && !path.startsWith("/"))
    throw new Error("Вставьте полный путь от корня диска или сетевой папки.");
  path = path.replace(windows ? /[\\/]+$/ : /\/+$/, "");
  const parts = (drive ? path.slice(2) : path)
    .split(windows ? /[\\/]/ : "/")
    .filter(Boolean);
  if (
    !parts.length ||
    (network && parts.length < 2) ||
    parts.some(
      (part) =>
        part === "." || part === ".." || (windows && /[<>:"|?*]/.test(part)),
    )
  )
    throw new Error("Укажите прямой путь до выбранной папки.");
  const normalize = (text) => {
    const result = text.normalize("NFC");
    return windows ? result.toLowerCase() : result;
  };
  if (normalize(parts.at(-1)) !== normalize(name))
    throw new Error(`Путь должен заканчиваться именем папки «${name}».`);
  return path;
}

const key = (id) => `dowlit:path:${id}`;
export function storedPath(folder) {
  try {
    const path = localStorage.getItem(key(folder.rootId));
    return path ? validateFolderAddress(path, folder.name) : "";
  } catch {
    return "";
  }
}

export function createFolderAddress({ demo, toast, refresh, showError }) {
  const row = document.createElement("div");
  row.id = "folder-address";
  row.hidden = true;
  row.innerHTML = `
    <code id="folder-address-path" dir="ltr"></code>
    <small id="folder-address-source"></small>
    <button type="button" id="folder-address-copy">Копировать путь</button>
    <button type="button" id="folder-address-edit"></button>`;
  document.querySelector(".destination-info").append(row);

  const dialog = document.createElement("dialog");
  dialog.id = "folder-address-dialog";
  dialog.setAttribute("aria-labelledby", "folder-address-title");
  dialog.innerHTML = `
    <form>
      <h2 id="folder-address-title">Полный путь к папке</h2>
      <p id="folder-address-hint">Chrome сообщает только имя папки. Для показа в шапке вставьте её путь. Dowlit сверит имя, но не может проверить весь адрес. Место скачивания останется прежним.</p>
      <label for="folder-address-input" id="folder-address-name"></label>
      <input type="text" dir="ltr" id="folder-address-input" maxlength="4096"
       aria-describedby="folder-address-hint folder-address-help folder-address-error"
       spellcheck="false" autocomplete="off">
      <p id="folder-address-help">На Mac выделите папку в Finder и нажмите ⌥⌘C. В Windows откройте папку в Проводнике и скопируйте путь из адресной строки.</p>
      <p id="folder-address-error" role="alert"></p>
      <div class="address-actions">
        <button type="button" class="button button-outline" id="folder-address-remove">Убрать путь</button>
        <button type="button" class="button button-outline" id="folder-address-cancel">Отмена</button>
        <button type="submit" class="button button-primary" id="folder-address-save">Сохранить</button>
      </div>
    </form>`;
  document.body.append(dialog);

  const part = (id) => document.getElementById("folder-address-" + id);
  const input = part("input");
  const tabs = document.getElementById("destination-tabs");
  function revealTab() {
    const active = tabs.querySelector(".destination-tab.active");
    if (!active) return;
    const item = (
      active.closest(".folder-tab-pair") || active
    ).getBoundingClientRect();
    const visible = tabs.getBoundingClientRect();
    if (item.left < visible.left) tabs.scrollLeft += item.left - visible.left;
    else if (item.right > visible.right)
      tabs.scrollLeft += item.right - visible.right;
  }
  window.addEventListener("resize", revealTab);
  let current;
  function render(folder) {
    if (folder?.rootId !== current?.rootId) {
      if (dialog.open) dialog.close();
      requestAnimationFrame(revealTab);
    }
    current = folder;
    row.hidden = !folder?.rootId;
    if (row.hidden) return;
    const path = demo ? "/Библиотека/" + folder.name : storedPath(folder);
    const display = part("path");
    display.hidden = !path;
    if (display.textContent !== path) display.textContent = path;
    part("source").textContent = demo
      ? "Пример пути"
      : path
        ? "Указан вручную"
        : "Chrome показывает только имя папки";
    part("copy").hidden = !path || demo;
    part("edit").hidden = demo;
    part("edit").textContent = path ? "Изменить" : "Указать полный путь";
    part("edit").setAttribute(
      "aria-label",
      path ? "Изменить полный путь" : "Указать полный путь",
    );
  }
  part("edit").onclick = () => {
    input.value = storedPath(current);
    part("name").textContent = current.name;
    part("remove").hidden = !input.value;
    part("error").textContent = "";
    dialog.showModal();
    input.focus();
    input.select();
  };
  part("cancel").onclick = () => dialog.close();
  input.oninput = () => {
    part("error").textContent = "";
  };
  function save(path) {
    try {
      if (path) localStorage.setItem(key(current.rootId), path);
      else localStorage.removeItem(key(current.rootId));
      dialog.close();
      render(current);
    } catch {
      part("error").textContent = "Не удалось сохранить изменение в браузере.";
    }
  }
  dialog.querySelector("form").onsubmit = (event) => {
    event.preventDefault();
    if (!dialog.open) return;
    try {
      save(validateFolderAddress(input.value, current.name));
    } catch (error) {
      part("error").textContent = error.message;
      input.focus();
    }
  };
  part("remove").onclick = () => save("");
  part("copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(part("path").textContent);
      toast("Путь скопирован");
    } catch {
      toast("Выделите путь и скопируйте вручную.");
    }
  };
  window.addEventListener("storage", (event) => {
    if (current && (event.key === null || event.key === key(current.rootId)))
      render(current);
  });

  // The page initiating removal can receive both the broadcast and the reply.
  const removed = new Set();
  async function unlinked(rootId) {
    if (removed.has(rootId)) return;
    removed.add(rootId);
    localStorage.removeItem(key(rootId));
    const url = new URL(location.href);
    if (url.searchParams.get("root") === rootId) {
      url.searchParams.delete("root");
      url.searchParams.delete("file");
      history.replaceState(history.state, "", url);
    }
    if (current?.rootId === rootId) location.reload();
    else await refresh();
  }

  function tab(button, entry, active) {
    if (!entry.rootId || demo) return button;
    const group = document.createElement("div");
    group.className = "folder-tab-pair";
    const unlink = document.createElement("button");
    unlink.type = "button";
    unlink.className = "unlink-folder";
    unlink.dataset.unlinkId = entry.rootId;
    if (active) unlink.id = "unlink-folder";
    unlink.textContent = "×";
    unlink.title = `Убрать «${button.textContent.trim()}» из Dowlit`;
    unlink.setAttribute("aria-label", unlink.title);
    unlink.disabled = button.disabled;
    unlink.onclick = async () => {
      const path = storedPath(entry);
      const label =
        button.textContent.trim() + (path ? ` (указанный путь — ${path})` : "");
      if (
        !window.confirm(
          `Убрать папку «${label}» из Dowlit? Приложение забудет её адрес, список файлов и историю загрузок в эту папку для всех аккаунтов. Ожидающая распаковка ZIP будет отменена. Данные плеера и читалки в Chrome для этой папки удалятся. Книги, резервные копии и данные в .dowlit на диске останутся. Папку можно добавить снова.`,
        )
      )
        return;
      unlink.disabled = true;
      try {
        const result = await chrome.runtime.sendMessage({
          action: "unlinkFolder",
          rootId: entry.rootId,
        });
        if (!result?.ok)
          throw new Error(result?.error || "Не удалось убрать папку");
        await unlinked(entry.rootId);
      } catch (error) {
        unlink.disabled = false;
        showError(error);
      }
    };
    group.append(button, unlink);
    return group;
  }
  if (!demo)
    globalThis.chrome?.runtime?.onMessage?.addListener((message) => {
      if (message?.event !== "folderUnlinked" || !message.rootId) return;
      unlinked(message.rootId).catch(showError);
    });
  return { render, tab };
}
