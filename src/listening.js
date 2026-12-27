import { listEditions, getProgress } from "./audio-catalog.js";
import { groupPlayerEditions, orderedTracks } from "./player-state.js";
import { db } from "./db.js";
import { getLibraryDirectoryById, resolveFile } from "./local-files.js";
const el = (tag, css, label) => {
  const n = document.createElement(tag);
  if (css) n.className = css;
  if (label) n.textContent = label;
  return n;
};
function clock(t) {
  const s = Math.floor(Math.max(0, Number(t) || 0));
  return [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60]
    .slice(s >= 3600 ? 0 : 1)
    .map((n, i) => (i ? String(n).padStart(2, "0") : String(n)))
    .join(":");
}
const playerURL = () => chrome.runtime.getURL("src/player.html");
async function playerTab() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["TAB"] });
  return contexts.find(
    (c) =>
      c.tabId >= 0 &&
      (c.frameId == null || c.frameId === 0) &&
      c.documentUrl?.split(/[?#]/)[0] === playerURL(),
  );
}
export function listening({ showError, demo = false }) {
  const channel = demo ? null : new BroadcastChannel("dowlit-player");
  async function open(edition, action, trackId) {
    const command = {
      action,
      editionId: edition?.id,
      rootId: edition?.rootId,
      trackId,
    };
    if (parent !== window && parent.dowlitShell?.openPlayer)
      return parent.dowlitShell.openPlayer(command);
    const tab = await playerTab();
    if (tab) {
      await chrome.tabs.update(tab.tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      if (action) channel?.postMessage(command);
    } else {
      const url = new URL(playerURL());
      if (edition) {
        url.searchParams.set("root", edition.rootId);
        url.searchParams.set("edition", edition.id);
      }
      if (trackId) url.searchParams.set("track", trackId);
      if (action === "showHistory") url.searchParams.set("history", "1");
      await chrome.tabs.create({ url: url.href });
    }
  }
  const link = document.querySelector("#player-link");
  if (demo) {
    link.hidden = true;
    return { detail() {}, visible() {} };
  }
  link.onclick = (e) => {
    if (!e.metaKey && !e.ctrlKey) {
      e.preventDefault();
      open().catch(showError);
    }
  };
  const control = (caption, fn, desc) => {
    const b = el("button", "listen-control", caption);
    b.type = "button";
    b.title = desc || caption;
    b.setAttribute("aria-label", b.title);
    b.onclick = () => Promise.resolve(fn()).catch(showError);
    return b;
  };
  const bar = el("section", "listen-bar"),
    name = control("", () => open(), "Открыть плеер");
  bar.setAttribute("aria-label", "Управление плеером");
  const time = el("span", "listen-time");
  const cmd = (action) => channel.postMessage({ action });
  const toggle = control("▶", () => cmd("toggle"), "Воспроизведение или пауза");
  bar.append(
    name,
    time,
    control("↶", () => cmd("back"), "Перемотать назад"),
    toggle,
    control("↷", () => cmd("forward"), "Перемотать вперёд"),
  );
  bar.hidden = true;
  document.querySelector(".destination-bar").after(bar);
  const shelf = el("section", "listen-shelf"),
    cards = el("div", "listen-cards");
  shelf.hidden = true;
  shelf.append(el("h2", "", "Продолжить слушать"), cards);
  document.getElementById("main").prepend(shelf);
  let editions = [],
    request = 0,
    visible = true,
    last = "";
  const embedded = parent !== window && !!parent.dowlitShell;
  const coverUrls = new Set();
  async function cover(edition, art) {
    if (!edition.coverPath || !/\.(jpe?g|png|webp)$/i.test(edition.coverPath))
      return;
    try {
      const root = await getLibraryDirectoryById(edition.rootId);
      const file = await (await resolveFile(root, edition.coverPath)).getFile();
      if (file.size > 15 * 1024 * 1024 || !art.isConnected) return;
      const img = el("img");
      img.alt = "";
      img.src = URL.createObjectURL(file);
      coverUrls.add(img.src);
      art.replaceChildren(img);
    } catch {
      /* A disconnected folder still has its saved position. */
    }
  }
  async function refresh() {
    const token = ++request;
    const data = await listEditions();
    if (token !== request) return;
    editions = data;
    renderRecent();
  }
  function renderRecent() {
    // The parent cabinet already shows its own recent books and covers.
    if (embedded) return;
    const recent = editions
      .filter((e) => e.progress?.trackId && !e.progress.completedAt)
      .sort((a, b) => b.progress.updatedAt - a.progress.updatedAt)
      .slice(0, 4);
    shelf.hidden = !visible || !recent.length;
    const ids = JSON.stringify(
      recent.map((e) => [e.rootId, e.id, e.title, e.coverPath, e.version]),
    );
    if (last !== ids) {
      last = ids;
      cards.replaceChildren();
      for (const url of coverUrls) URL.revokeObjectURL(url);
      coverUrls.clear();
      recent.forEach((e) => {
        const card = el("article", "listen-card"),
          art = el("span", "listen-art", "♫");
        const play = control(
          "",
          () => open(e, "play"),
          "Продолжить " + e.title,
        );
        const label = el("span");
        label.append(
          el("strong", "", e.title),
          el("small", ""),
          el("small", ""),
        );
        play.append(art, label);
        card.append(
          play,
          control("◷", () => open(e, "showHistory"), "История " + e.title),
        );
        cards.append(card);
        void cover(e, art);
      });
    }
    recent.forEach((e, i) => {
      const p = e.progress,
        tracks = orderedTracks(e, { order: p.order || [] }),
        idx = tracks.findIndex((t) => t.id === p.trackId),
        ds = tracks.slice(idx).map((t) => p.durations?.[t.id] || t.duration);
      const [sub, stat] = cards.children[i].querySelectorAll("small");
      sub.textContent = [e.version, e.rootName].filter(Boolean).join(" · ");
      const remaining =
        idx >= 0 && ds.every(Boolean)
          ? " · осталось " +
            clock((ds.reduce((a, b) => a + b, 0) - p.position) / (p.speed || 1))
          : "";
      stat.textContent =
        idx < 0
          ? "Нужно найти дорожку"
          : "▶ " +
            (idx + 1) +
            "/" +
            e.tracks.length +
            " · " +
            clock(p.position) +
            remaining;
    });
  }
  let timer;
  channel.onmessage = ({ data }) => {
    if (data.event === "status") {
      bar.hidden = !data.editionId;
      name.textContent = data.title;
      name.title = [data.title, data.trackTitle].join(" · ");
      toggle.textContent = data.playing ? "Ⅱ" : "▶";
      time.textContent =
        clock(data.position) +
        (data.duration ? " / " + clock(data.duration) : "");
    }
    if (embedded && data.event === "progressChanged") return;
    if (data.event === "progressChanged" && !document.hidden) {
      const e = editions.find(
        (e) => e.rootId === data.rootId && e.id === data.editionId,
      );
      if (e) {
        getProgress(e).then(renderRecent).catch(showError);
        return;
      }
    }
    if (["progressChanged", "catalogChanged"].includes(data.event)) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!document.hidden) refresh().catch(showError);
      }, 200);
    }
  };
  const sync = async () => {
    if (document.hidden) return;
    cmd("status");
    if (!embedded && !(await playerTab())) bar.hidden = true;
    await refresh();
  };
  document.addEventListener("visibilitychange", () => sync().catch(showError));
  chrome.tabs.onRemoved.addListener(() => {
    if (!bar.hidden) sync().catch(showError);
  });
  chrome.runtime.onMessage.addListener((m) => {
    if (m.event === "folderUnlinked") sync().catch(showError);
  });
  sync().catch(showError);
  // Refresh a previously scanned library once its download batch has settled.
  const indexed = new Map();
  function downloads(jobs) {
    const busy = new Set(),
      latest = new Map();
    for (const j of jobs) {
      const id = j.folderRootId;
      if (!id) continue;
      if (
        ["queued", "downloading", "starting"].includes(j.status) ||
        j.postprocess?.status === "processing"
      )
        busy.add(id);
      if (j.status === "completed")
        latest.set(
          id,
          Math.max(latest.get(id) || 0, Date.parse(j.updatedAt) || 0),
        );
    }
    for (const [id, at] of latest) {
      if (!at || busy.has(id) || indexed.get(id) === at) continue;
      indexed.set(id, at);
      navigator.locks
        .request("dowlit-auto-index:" + id, async () => {
          const config = await db.get("meta", "audio-config:" + id);
          if (!config || config.scannedAt >= at) return;
          const root = await getLibraryDirectoryById(id);
          if (!root) return;
          const { scanFolder } = await import("./cabinet-catalog.js");
          const result = await scanFolder(id, root);
          if (result.warning) showError(new Error(result.warning));
        })
        .catch(showError);
    }
  }
  return {
    open,
    refresh,
    downloads,
    visible(v) {
      visible = v;
      shelf.hidden = !v || !cards.children.length;
    },
    detail(container, book) {
      for (const [e] of groupPlayerEditions(
        editions.filter((e) => e.bookId === String(book.id)),
      )) {
        const line = el("div", "listen-detail");
        line.append(
          el("span", "", [e.version, e.rootName].join(" · ")),
          control("▶ Слушать", () => open(e, "play")),
          control("История", () => open(e, "showHistory")),
        );
        container.append(line);
      }
    },
  };
}
