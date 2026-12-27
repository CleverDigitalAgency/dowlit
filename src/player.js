import { watchProfiles } from "./portable-client.js";
import { searchFilter, narratorCredit } from "./cabinet-shelves.js";
import { coverForEdition } from "./cabinet-catalog.js";
import { playbackPower } from "./power.js";
import { listEditions, saveProgress } from "./audio-catalog.js";
import { getLibraryDirectoryById, resolveFile } from "./local-files.js";
import { readChapters } from "./chapters.js";
import {
  normalizeProgress,
  groupPlayerEditions,
  orderedTracks,
  bookTiming,
  playbackPlace,
  move,
  listened,
  mergeRanges,
  eraseHistory,
  recordSeek,
  heardAll,
  finish,
  restart,
  clock,
} from "./player-state.js";

const $ = (id) => document.getElementById(id);
const audio = $("audio");
const channel = new BroadcastChannel("dowlit-player");
const icons = {
  headphones: "M3 15v-3a9 9 0 0 1 18 0v3M3 13h4v8H3zM17 13h4v8h-4z",
  settings: "M3 7h8m4 0h6M3 17h4m4 0h10M11 4h4v6h-4zM7 14h4v6H7z",
  speed: "M3 18a10 10 0 1 1 18 0H3Zm9-4 4-6",
  power:
    "M15 3v3m-6-3v3M3 8h14v6a6 6 0 0 1-6 6H9a6 6 0 0 1-6-6ZM17 9h2a3 3 0 1 1 0 6h-2",
  sleep: "M20 15A9 9 0 0 1 9 4a9 9 0 1 0 11 11Z",
  prev: "M5 5v14m14 0L8 12l11-7Z",
  next: "M19 5v14M5 19l11-7L5 5Z",
  play: "M7 4v16l12-8Z",
  pause: "M6 5h3v14H6zM15 5h3v14h-3z",
  bookmark: "M6 3h12v18l-6-4-6 4ZM9 9h6m-3-3v6",
  back: "M10 5a8.5 8.5 0 1 1-6 5M11 2 8 5l3 3",
};
function icon(node, name) {
  node.querySelector("svg")?.remove();
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [k, v] of Object.entries({
    viewBox: "0 0 24 24",
    "aria-hidden": "true",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.7",
    "stroke-linejoin": "round",
    "stroke-linecap": "round",
  }))
    svg.setAttribute(k, v);
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", icons[name] || icons.back);
  svg.append(path);
  node.prepend(svg);
}
for (const node of document.querySelectorAll("[data-icon]"))
  icon(node, node.dataset.icon);
function el(tag, label = "", className = "") {
  const e = document.createElement(tag);
  e.className = className;
  e.textContent = label;
  return e;
}
function button(label, action, className = "") {
  const b = el("button", label, className);
  b.onclick = () => run(action);
  return b;
}
function choice(label, action, selected) {
  const b = button(label, action, selected ? "selected" : "");
  b.setAttribute("aria-pressed", selected);
  return b;
}
function error(reason, retry = null) {
  $("error-text").textContent = reason.message || reason;
  $("error").hidden = false;
  $("retry").hidden = !retry;
  $("retry").onclick = () => run(retry);
}
$("dismiss").onclick = () => {
  $("error").hidden = true;
};
let actions = Promise.resolve(),
  writes = Promise.resolve();
function run(fn) {
  actions = actions.then(() => fn()).catch(error);
  return actions;
}
let editions = [],
  edition = null,
  unavailableId = "",
  tracks = [],
  chapters = [],
  track = null,
  state = null;
let pane = "chapters",
  focusBook = null,
  historyScope = "one",
  historyView = "timeline",
  search = "",
  filter = "",
  limit = 100,
  ordering = false;
let replay = null,
  undo = null,
  sleepAt = 0,
  sleepStops = 0,
  sleepAtEnd = false,
  pausedAt = 0,
  coverURL = "",
  loaded = false,
  lastPosition = null,
  lastSave = 0,
  lastFlush = 0;
let touched = false,
  pendingFlush = false,
  revision = 0,
  seekSlider = null;
const failedWrites = new Map(),
  unlinked = new Set();
const same = (a, b) => a?.rootId === b?.rootId && a?.id === b?.id;
const identifier = (e) => JSON.stringify([e.rootId, e.id]);
const findEdition = (e) => editions.find((other) => same(other, e));
const label = (e) => [e.version, e.rootName].filter(Boolean).join(" · ");
const dateText = (n) =>
  n
    ? new Date(n).toLocaleDateString("ru", {
        day: "numeric",
        month: "long",
        year: "numeric",
      })
    : "";
const hour = (n) =>
  new Date(n).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" });
const title = (t) => t.title || t.name || t.path;
const place = () => ({ trackId: track.id, position: audio.currentTime });
function describe(e, pos) {
  const t = e.tracks.find((t) => t.id === pos.trackId);
  const segment = t?.sections?.findLast((c) => c.start <= pos.position);
  return (
    (segment?.title || (t ? title(t) : "Файл не найден")) +
    " · " +
    clock(pos.position - (segment?.start || 0))
  );
}
function postStatus() {
  notify();
  channel.postMessage({
    event: "status",
    rootId: edition?.rootId,
    editionId: edition?.id,
    title: edition?.title,
    playing: loaded && !audio.paused,
    position: audio.currentTime,
    duration: loaded ? audio.duration : 0,
    trackTitle: track ? title(track) : "",
    trackId: track?.id,
  });
}
function save(e, flush = true, resolve = false) {
  if (unlinked.has(e.rootId)) return writes;
  const ticket = (e.saveTicket = (e.saveTicket || 0) + 1);
  if (flush) {
    e.savedText = "Сохраняем позицию…";
    if (e === edition) savedNotice();
  }
  const snapshot = structuredClone(e.progress);
  writes = writes
    .then(async () => {
      if (unlinked.has(e.rootId)) return;
      const result = await saveProgress(e, snapshot, { flush, resolve });
      if (ticket === e.saveTicket) {
        e.savedText = result.written
          ? "Позиция сохранена в папке и в Chrome"
          : result.portable
            ? "Позиция в Chrome · ожидается запись в папку"
            : "Позиция сохранена в Chrome";
      }
      failedWrites.delete(identifier(e));
      e.conflicts = result?.conflicts || [];
      if (flush || result?.warning) e.warning = result?.warning;
      if (e === edition) savedNotice();
    })
    .catch((err) => {
      e.savedText = "Не удалось сохранить позицию";
      if (e === edition) savedNotice();
      failedWrites.set(identifier(e), e);
      error("Не удалось сохранить «" + e.title + "». " + err.message, () =>
        save(e),
      );
    });
  return writes;
}
function savedNotice() {
  const box = $("saved");
  box.textContent = edition.warning || edition.savedText || "";
  if (edition.conflicts?.length)
    box.append(button("Выбрать сохранённое место", showConflicts));
  else if (edition.warning)
    box.append(button("Повторить запись", () => save(edition)));
}
function persist(flush = true) {
  if (!edition || (!touched && !(flush && pendingFlush))) return writes;
  if (touched) state.updatedAt = Date.now();
  touched = false;
  pendingFlush = !flush;
  lastSave = state.updatedAt;
  if (flush) lastFlush = lastSave;
  return save(edition, flush);
}
function capture() {
  if (!loaded || replay || audio.seeking || lastPosition === null) return;
  const now = audio.currentTime;
  if (now > lastPosition) {
    listened(state, track.id, lastPosition, now);
    Object.assign(state, place());
    touched = true;
  }
  lastPosition = now;
}
function pause() {
  power.setPlaying(false);
  capture();
  audio.pause();
  lastPosition = null;
  pausedAt = Date.now();
  return persist();
}
async function play() {
  if (!loaded) return;
  if (!replay && state.completedAt) return newRun();
  if (audio.ended) {
    const next = tracks[tracks.indexOf(track) + 1];
    if (next) return load({ trackId: next.id, position: 0 }, true);
    await seek({ trackId: track.id, position: 0 }, false);
  }
  if (!replay && prefs.rewind && pausedAt && Date.now() - pausedAt >= 300000) {
    await seek(
      move(tracks, state.durations, track.id, audio.currentTime - 5),
      false,
    );
  }
  pausedAt = 0;
  sleepAtEnd = false;
  lastPosition = audio.currentTime;
  try {
    await audio.play();
    $("error").hidden = true;
    if (!replay) {
      Object.assign(state, place());
      touched = true;
    }
  } catch (err) {
    if (err.name === "NotAllowedError")
      error("Нажмите ▶, чтобы начать слушать.");
    else throw err;
  }
}
function toggle() {
  return audio.paused ? play() : pause();
}
function detach() {
  power.setPlaying(false);
  loaded = false;
  lastPosition = null;
  audio.pause();
  if (audio.src) URL.revokeObjectURL(audio.src);
  audio.removeAttribute("src");
  audio.load();
  track = null;
}
function unavailable(dest, autoplay, message) {
  const failed = edition;
  unavailableId = identifier(failed);
  const point = { trackId: dest.trackId, position: dest.position };
  const preview = replay;
  pause();
  reset();
  error(message, () => {
    const retry = findEdition(failed);
    if (!retry) return refresh();
    return activate(retry, {
      dest: point,
      autoplay,
      permission: true,
      preview,
    });
  });
  notify();
}
async function localFile(e, path, requestPermission = false) {
  const root = await getLibraryDirectoryById(e.rootId, { requestPermission });
  if (!root) throw new Error("Подключите папку заново.");
  return (await resolveFile(root, path)).getFile();
}
function metadata(node, file) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(false), 15000);
    const done = (ok) => {
      clearTimeout(timer);
      node.onloadedmetadata = node.onerror = null;
      if (ok && Number.isFinite(node.duration) && node.duration > 0)
        resolve(node.duration);
      else
        reject(
          new Error(
            "Не удалось прочитать аудио. Проверьте файл и поддержку кодека в Chrome.",
          ),
        );
    };
    node.onloadedmetadata = () => done(true);
    node.onerror = () => done(false);
    node.src = URL.createObjectURL(file);
  });
}
async function inspect(t, file) {
  if (!t.sections && /\.m4[ab]$|\.mp4$/i.test(t.path)) {
    t.sections = (await readChapters(file)).filter((s) => s.start >= 0);
  }
}
function buildChapters() {
  chapters = [];
  for (const t of tracks) {
    const d = state.durations[t.id];
    const items = (t.sections || []).filter((s) => !d || s.start < d);
    if (!items.length || items[0].start > 0)
      items.unshift({ start: 0, title: title(t) });
    for (let i = 0; i < items.length; i++)
      chapters.push({
        trackId: t.id,
        title: items[i].title,
        position: items[i].start,
        end: items[i + 1]?.start ?? d,
      });
  }
}
const currentIndex = () =>
  chapters.findLastIndex(
    (c) => c.trackId === track?.id && c.position <= audio.currentTime + 0.0001,
  );
async function probeDurations(e, token) {
  let changes = 0;
  for (const t of tracks) {
    if (token !== revision) return;
    if (
      state.durations[t.id] &&
      (!/\.m4[ab]$|\.mp4$/i.test(t.path) || t.sections)
    )
      continue;
    const probe = new Audio();
    probe.preload = "metadata";
    try {
      const file = await localFile(e, t.path);
      const d = await metadata(probe, file);
      await inspect(t, file);
      if (token !== revision) return;
      state.durations[t.id] = d;
      if (++changes % 20 === 0) {
        buildChapters();
        updatePosition();
      }
    } catch {
      /* A missing track must not prevent playback of other tracks. */
    } finally {
      URL.revokeObjectURL(probe.src);
      probe.removeAttribute("src");
      probe.load();
    }
  }
  if (token !== revision || !changes) return;
  buildChapters();
  if (pane === "chapters") renderContent();
  updatePosition();
}
async function load(dest, autoplay = false, permission = false) {
  // A sleep deadline can pass while Chrome is reading the next local file.
  const priorStops = sleepStops;
  detach();
  $("error").hidden = true;
  track = tracks.find((t) => t.id === dest.trackId);
  transport();
  if (!track) {
    missing(dest);
    return;
  }
  try {
    const file = await localFile(edition, track.path, permission);
    state.durations[track.id] = await metadata(audio, file);
    await inspect(track, file);
    buildChapters();
    audio.playbackRate = state.speed;
    audio.currentTime = Math.min(audio.duration, dest.position);
    loaded = true;
    if (unavailableId === identifier(edition)) unavailableId = "";
    if (!replay) Object.assign(state, place());
    if (pane === "chapters") renderContent();
    transport();
    if (autoplay && priorStops === sleepStops && !expireSleep()) await play();
  } catch (err) {
    unavailable(
      dest,
      autoplay,
      "Не удалось открыть «" + track.path + "». " + err.message,
    );
  }
}
let coverRevision = 0;
async function setCover(e) {
  const current = ++coverRevision;
  if (coverURL) URL.revokeObjectURL(coverURL);
  coverURL = "";
  $("cover").hidden = true;
  try {
    const file = await coverForEdition(e);
    if (!file || current !== coverRevision || e !== edition) return;
    coverURL = URL.createObjectURL(file);
    $("cover").onerror = () => {
      $("cover").hidden = true;
    };
    $("cover").src = coverURL;
    $("cover").hidden = false;
    mediaInfo();
  } catch {}
}
function syncEdition() {
  $("title").textContent = $("title").title = edition.title;
  document.title = edition.title + " · dowlit";
  $("author").textContent = $("author").title = [
    edition.author,
    narratorCredit(edition.narrator),
  ]
    .filter(Boolean)
    .join(" · ");
  const versions = groupPlayerEditions(editions).find((group) =>
    group.includes(edition),
  ) || [edition];
  $("edition").replaceChildren(
    ...versions.map((e) => new Option(label(e), e.id, false, e === edition)),
  );
  $("speed").value = state.speed;
  tracks = orderedTracks(edition, state);
  setCover(edition);
  buildChapters();
  savedNotice();
}
async function activate(
  e,
  {
    dest,
    autoplay = false,
    preview = null,
    keepPane = false,
    resolve = false,
    permission = false,
  } = {},
) {
  if (!e || unlinked.has(e.rootId)) return;
  if (edition) await pause();
  detach();
  const token = ++revision;
  if (edition && !same(edition, e)) stopSleep();
  edition = e;
  touched = pendingFlush = false;
  undo = null;
  replay = preview;
  state = e.progress;
  pausedAt = dest ? 0 : state.updatedAt;
  $("empty").hidden = true;
  $("layout").hidden = false;
  $("layout").classList.remove("choosing");
  syncEdition();
  updatePreview();
  if (!keepPane) {
    pane = "chapters";
    focusBook = null;
    ordering = false;
    limit = 100;
  }
  renderPane();
  const conflicts = !resolve && !preview && e.conflicts?.length;
  await load(dest || state, autoplay && !conflicts, permission);
  if (!edition) return;
  if (loaded) probeDurations(e, token);
  if (conflicts) showConflicts();
}
async function seek(dest, autoplay = !audio.paused, remember = true) {
  if (!dest) return;
  capture();
  const from = loaded
    ? place()
    : { trackId: state.trackId, position: state.position };
  pausedAt = 0;
  if (replay) replay.end = null;
  if (loaded && dest.trackId === track.id) {
    audio.currentTime = Math.min(audio.duration, Math.max(0, dest.position));
    lastPosition = audio.paused ? null : audio.currentTime;
  } else await load(dest);
  if (!loaded) return;
  if (remember) undo = from;
  if (!replay) {
    if (state.completedAt) restart(state, dest.trackId);
    recordSeek(state, from, place());
    Object.assign(state, place());
    touched = true;
    persist();
  }
  if (autoplay && audio.paused) await play();
  transport();
}
function jump(n) {
  if (loaded)
    return seek(move(tracks, state.durations, track.id, audio.currentTime + n));
}
function chapter(n) {
  if (loaded) return seek(chapters[currentIndex() + n]);
}
async function newRun() {
  if (
    !confirm(
      "Начать новое прослушивание с первой главы? История и закладки сохранятся.",
    )
  )
    return;
  await pause();
  replay = undo = null;
  restart(state, tracks[0].id);
  touched = true;
  updatePreview();
  await load(state, true);
  persist();
  renderPane();
}
function updatePreview() {
  $("preview").hidden = !replay;
  if (replay)
    $("restore").textContent =
      "Вернуться · " +
      (same(replay.origin, edition) ? "" : replay.origin.title + " · ") +
      describe(replay.origin, replay.origin.progress);
}
async function preview(e, dest, end = null) {
  const origin = replay?.origin || edition || e;
  const resume = replay?.resume ?? !audio.paused;
  await activate(e, {
    dest,
    autoplay: true,
    preview: { origin, resume, end },
    keepPane: true,
  });
}
function showConflicts() {
  if (!edition.conflicts?.length) return;
  pause();
  const e = edition;
  const dialog = $("conflict-dialog");
  $("choices").replaceChildren(
    ...[state, ...e.conflicts].map((p, i) =>
      button(
        (i ? "Другая позиция" : "Текущая позиция") +
          " · " +
          dateText(p.updatedAt) +
          " " +
          hour(p.updatedAt) +
          " · " +
          describe(e, p) +
          " · Закладок " +
          (p.bookmarks?.length || 0),
        async () => {
          dialog.close();
          if (e !== edition) return;
          touched = pendingFlush = false;
          state = e.progress = normalizeProgress(e, p);
          await save(e, true, true);
          await activate(e, { resolve: true });
        },
      ),
    ),
  );
  reveal();
  dialog.showModal();
}
$("conflict-close").onclick = () => $("conflict-dialog").close();

function mediaInfo() {
  if (!navigator.mediaSession || !edition) return;
  navigator.mediaSession.metadata = new MediaMetadata({
    title: edition.title,
    artist: edition.author || "",
    album: chapters[currentIndex()]?.title || "",
    artwork: coverURL ? [{ src: coverURL }] : [],
  });
}
function transport() {
  const playing = loaded && !audio.paused;
  const text = playing
    ? "Пауза"
    : state?.completedAt && !replay
      ? "Послушать заново"
      : "Воспроизвести";
  $("play").setAttribute("aria-label", text);
  $("play").title = text + " (Пробел)";
  icon($("play"), playing ? "pause" : "play");
  for (const id of ["play", "back", "forward", "add-mark", "keep"])
    $(id).disabled = !loaded;
  $("undo").hidden = !undo;
  if (navigator.mediaSession)
    navigator.mediaSession.playbackState = playing
      ? "playing"
      : loaded
        ? "paused"
        : "none";
  updatePosition();
  mediaInfo();
  postStatus();
}
function fill(id, ranges, duration) {
  const stops = ["#567766 0%"];
  for (const [a, b] of ranges) {
    if (b < 0 || a > duration) continue;
    const start = (Math.max(0, a) * 100) / duration + "%",
      end = (Math.min(duration, b) * 100) / duration + "%";
    stops.push(
      "#567766 " + start,
      "var(--lime) " + start,
      "var(--lime) " + end,
      "#567766 " + end,
    );
  }
  $(id).style.setProperty(
    "--fill",
    "linear-gradient(90deg," + stops.join(",") + ",#567766 100%)",
  );
}
let visibleChapter = null;
function updatePosition() {
  const index = currentIndex(),
    c = loaded && chapters[index];
  $("prev").disabled = !c || index === 0;
  $("next").disabled = !c || index === chapters.length - 1;
  $("position").disabled = !c;
  if (!c) {
    visibleChapter = null;
    $("overall").disabled = true;
    $("track-title").textContent = $("track-title").title = track
      ? title(track)
      : "Выберите главу";
    for (const id of [
      "chapter-number",
      "elapsed",
      "duration",
      "totals",
      "heard",
      "remaining",
    ])
      $(id).textContent = "";
    return;
  }
  if (c !== visibleChapter) {
    visibleChapter = c;
    $("track-title").textContent = $("track-title").title = c.title;
    $("chapter-number").textContent =
      "Глава " + (index + 1) + " из " + chapters.length;
    if (pane === "chapters") highlightChapter();
    mediaInfo();
  }
  const duration = c.end - c.position;
  $("duration").textContent = clock(duration);
  if (seekSlider !== "position") {
    $("position").max = duration;
    $("position").value = audio.currentTime - c.position;
    $("elapsed").textContent = clock(audio.currentTime - c.position);
    $("position").setAttribute("aria-valuetext", $("elapsed").textContent);
    fill(
      "position",
      (state.coverage[track.id] || []).map(([a, b]) => [
        a - c.position,
        b - c.position,
      ]),
      duration,
    );
  }
  const timing = bookTiming(
    tracks,
    state.durations,
    track.id,
    audio.currentTime,
  );
  $("overall").disabled = !timing;
  if (timing && seekSlider !== "overall") {
    const { total, elapsed } = timing;
    $("totals").textContent = clock(elapsed) + " / " + clock(total);
    $("overall").max = total;
    $("overall").value = elapsed;
    $("overall").setAttribute("aria-valuetext", clock(elapsed));
    let offset = 0,
      heard = 0;
    const ranges = [];
    for (const t of tracks) {
      const d = state.durations[t.id];
      for (const [a, b] of state.coverage[t.id] || []) {
        if (a >= d) continue;
        heard += Math.min(b, d) - a;
        ranges.push([offset + a, offset + Math.min(b, d)]);
      }
      offset += d;
    }
    fill("overall", ranges, total);
    $("heard").textContent =
      "Прослушано " +
      (heard && heard / total < 0.01
        ? "<1"
        : Math.floor((100 * heard) / total)) +
      " %";
    $("remaining").textContent =
      "До конца " + clock((total - elapsed) / state.speed);
  } else if (!timing) {
    $("totals").textContent = "Длительность неизвестна";
    $("remaining").textContent = $("heard").textContent = "";
    $("overall").style.removeProperty("--fill");
  }
  if (navigator.mediaSession?.setPositionState)
    navigator.mediaSession.setPositionState({
      duration: audio.duration,
      playbackRate: audio.playbackRate,
      position: Math.min(audio.currentTime, audio.duration),
    });
}
function stopSleep() {
  sleepAt = 0;
  $("sleep").value = "";
  $("countdown").textContent = "";
}
function expireSleep() {
  if (!sleepAt || Date.now() < sleepAt) return false;
  // The final timeupdate precedes ended. Remember a deadline reached during
  // that event so ended cannot start a new track a moment after the pause.
  sleepAtEnd = audio.ended;
  sleepStops++;
  stopSleep();
  pause();
  return true;
}
function tick() {
  // timeupdate also runs when background interval timers are throttled.
  if (!loaded || expireSleep()) return;
  const c = chapters[currentIndex()];
  if (!audio.paused && !audio.seeking) {
    capture();
    if (replay?.end != null && audio.currentTime >= replay.end) {
      replay.end = null;
      pause();
    }
    if (
      $("sleep").value === "chapter" &&
      visibleChapter?.trackId === c?.trackId &&
      visibleChapter?.position < c?.position
    ) {
      stopSleep();
      pause();
    }
    const now = Date.now();
    if (touched && now - lastSave >= 5000) persist(now - lastFlush >= 30000);
  }
  updatePosition();
}
audio.addEventListener("timeupdate", tick);
audio.addEventListener("playing", () =>
  power.setPlaying(loaded && !audio.paused && !audio.ended),
);
for (const name of ["pause", "waiting", "ended", "error", "emptied"])
  audio.addEventListener(name, () => power.setPlaying(false));
audio.addEventListener("pause", () => {
  if (loaded && audio.paused && lastPosition !== null) pause();
  transport();
  if (pane === "history" && edition) renderContent();
});
audio.addEventListener("play", () => {
  if (loaded) transport();
});
audio.addEventListener("error", () => {
  if (!loaded) return;
  const failed = track;
  run(() => {
    if (loaded && failed === track && audio.error)
      unavailable(
        place(),
        true,
        "Воспроизведение прервалось. Проверьте доступ к папке и файл.",
      );
  });
});
audio.addEventListener("ended", () =>
  run(async () => {
    if (!loaded || !audio.ended) return;
    capture();
    if (replay) return pause();
    const next = tracks[tracks.indexOf(track) + 1];
    const stop = expireSleep() || sleepAtEnd || $("sleep").value === "chapter";
    sleepAtEnd = false;
    if (stop || !next) stopSleep();
    if (next) {
      pausedAt = 0;
      await load({ trackId: next.id, position: 0 }, !stop);
      if (!edition) return;
    } else if (!edition.missingTracks?.length && heardAll(tracks, state))
      finish(state);
    touched = true;
    persist();
    renderPane();
    transport();
  }),
);
function readIntervals() {
  const defaults = { back: 10, forward: 30, rewind: false };
  try {
    const raw = JSON.parse(localStorage.getItem("player-settings") || "{}");
    for (const name of ["back", "forward"]) {
      const n = raw?.[name];
      if (Number.isInteger(n) && n >= 1 && n <= 300) defaults[name] = n;
    }
    defaults.rewind = raw?.rewind === true;
  } catch {
    // A damaged preference should never prevent opening a book.
  }
  return defaults;
}
let prefs = readIntervals();
function setIntervals() {
  for (const id of ["back", "forward"]) {
    $(id).querySelector("span").textContent = prefs[id];
    $(id).title =
      (id === "back" ? "Назад" : "Вперёд") + " на " + prefs[id] + " с";
    $(id).setAttribute("aria-label", $(id).title);
    $("seconds-" + id).value = prefs[id];
  }
  $("rewind").checked = prefs.rewind;
}
setIntervals();
$("settings").onclick = () => {
  setIntervals();
  $("preferences").showModal();
};
$("preferences").querySelector("form").onsubmit = () => {
  prefs = {
    back: Number($("seconds-back").value),
    forward: Number($("seconds-forward").value),
    rewind: $("rewind").checked,
  };
  localStorage.setItem("player-settings", JSON.stringify(prefs));
  window.dispatchEvent(new Event("dowlit-ui-change"));
  setIntervals();
  notify();
};
for (let rate = 50; rate <= 300; rate += 5)
  $("speed").add(new Option(rate / 100 + "×", rate / 100));
$("speed").onchange = () => {
  state.speed = audio.playbackRate = Number($("speed").value);
  touched = true;
  persist();
  updatePosition();
};
$("sleep").onchange = () => {
  const m = Number($("sleep").value);
  sleepAt = m ? Date.now() + 60000 * m : 0;
  $("countdown").textContent = m ? clock(60 * m) : "";
  notify();
};
$("edition").onchange = () => {
  const e = findEdition({ rootId: edition.rootId, id: $("edition").value });
  run(() => activate(e, { autoplay: !audio.paused }));
};
let sliderChapter;
for (const id of ["position", "overall"]) {
  // Keep precise pointer seeking, but move in audible steps from the keyboard.
  $(id).onkeydown = (event) => {
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      !["ArrowLeft", "ArrowRight"].includes(event.code)
    )
      return;
    const back = event.code === "ArrowLeft";
    event.preventDefault();
    const seconds = event.shiftKey ? 60 : back ? prefs.back : prefs.forward;
    run(() => jump(back ? -seconds : seconds));
  };
  $(id).oninput = () => {
    if (!seekSlider) sliderChapter = chapters[currentIndex()];
    seekSlider = id;
    $(id === "position" ? "elapsed" : "totals").textContent = clock(
      Number($(id).value),
    );
  };
  $(id).onchange = () => {
    const n = Number($(id).value),
      c = sliderChapter || chapters[currentIndex()];
    const dest =
      id === "position"
        ? { trackId: c.trackId, position: c.position + n }
        : move(tracks, state.durations, tracks[0].id, n);
    seekSlider = sliderChapter = null;
    run(() => seek(dest));
  };
  $(id).onblur = () => {
    seekSlider = sliderChapter = null;
  };
}
function addMark(existing) {
  const e = edition;
  if (!existing && !loaded) return;
  const b = existing || {
    id: crypto.randomUUID(),
    ...place(),
    createdAt: Date.now(),
  };
  $("bookmark-place").textContent = describe(e, b);
  $("bookmark-note").value = b.note || "";
  const dialog = $("bookmark-dialog");
  dialog.querySelector("form").onsubmit = () => {
    if (e !== edition) return;
    b.note = $("bookmark-note").value.trim();
    if (!existing) state.bookmarks.unshift(b);
    touched = true;
    persist();
    setPane("marks");
  };
  dialog.showModal();
}
$("bookmark-cancel").onclick = () => $("bookmark-dialog").close();
const commands = {
  play: toggle,
  back: () => jump(-prefs.back),
  forward: () => jump(prefs.forward),
  prev: () => chapter(-1),
  next: () => chapter(1),
  undo: () => seek(undo),
  "add-mark": () => addMark(),
  restore: () => activate(replay.origin, { autoplay: replay.resume }),
  keep: () => {
    if (!loaded) return;
    const from = { trackId: state.trackId, position: state.position };
    replay = null;
    if (state.completedAt) restart(state, track.id);
    recordSeek(state, from, place());
    Object.assign(state, place());
    lastPosition = audio.paused ? null : audio.currentTime;
    touched = true;
    persist();
    updatePreview();
    setPane("chapters");
    transport();
    if (audio.paused && !audio.ended) return play();
  },
};
for (const [id, fn] of Object.entries(commands)) $(id).onclick = () => run(fn);
function setupMedia() {
  const handlers = {
    play,
    pause,
    stop: pause,
    previoustrack: commands.prev,
    nexttrack: commands.next,
    seekforward: (e) => jump(e.seekOffset || prefs.forward),
    seekbackward: (e) => jump(-(e.seekOffset || prefs.back)),
    seekto: (e) => seek({ trackId: track.id, position: e.seekTime }),
  };
  for (const [name, fn] of Object.entries(handlers)) {
    try {
      navigator.mediaSession?.setActionHandler(name, (e) => {
        if (loaded) run(() => fn(e));
      });
    } catch {}
  }
}
let keyboardFocus = false;
window.addEventListener("pointerdown", () => {
  keyboardFocus = false;
});
window.addEventListener("keydown", (e) => {
  if (e.code === "Tab") keyboardFocus = true;
  if (
    !loaded ||
    e.altKey ||
    e.ctrlKey ||
    e.metaKey ||
    e.isComposing ||
    document.querySelector("dialog[open]") ||
    e.target.closest("input,select,textarea,[contenteditable]")
  )
    return;
  if (
    e.code === "Space" &&
    keyboardFocus &&
    e.target.matches("button,summary,a")
  )
    return;
  const fn = {
    Space: toggle,
    ArrowLeft: e.shiftKey ? () => jump(-60) : commands.back,
    ArrowRight: e.shiftKey ? () => jump(60) : commands.forward,
    BracketLeft: commands.prev,
    BracketRight: commands.next,
    KeyB: commands["add-mark"],
  }[e.code];
  if (!fn) return;
  e.preventDefault();
  if (!e.repeat || e.code.startsWith("Arrow")) run(fn);
});

const toolbar = $("toolbar"),
  content = $("content");
function setPane(name) {
  pane = !edition && name !== "history" ? "books" : name;
  limit = 100;
  if (name === "history") {
    focusBook = null;
    if (!edition) historyScope = "all";
  }
  if (name !== "chapters") ordering = false;
  search = filter = "";
  renderPane();
  content.scrollTop = 0;
}
for (const b of $("tabs").children) b.onclick = () => setPane(b.dataset.pane);
function filterbar() {
  const wrap = el("div", "", "filterbar"),
    input = el("input"),
    choose = el("select");
  input.type = "search";
  input.placeholder = "Название, автор, чтец…";
  input.setAttribute("aria-label", "Поиск книг");
  input.value = search;
  input.oninput = () => {
    search = input.value;
    limit = 100;
    renderContent();
  };
  choose.setAttribute("aria-label", "Статус");
  for (const [id, title] of [
    ["", "Все статусы"],
    ["progress", "В процессе"],
    ["done", "Завершены"],
    ["again", "Слушаю повторно"],
  ])
    choose.add(new Option(title, id));
  choose.value = filter;
  choose.onchange = () => {
    filter = choose.value;
    limit = 100;
    renderContent();
  };
  wrap.append(input, choose);
  toolbar.append(wrap);
}
function filtered() {
  const matches = searchFilter(search);
  return editions.filter((e) => {
    const p = e.progress;
    if (filter === "done" && !p.completedAt) return false;
    if (filter === "progress" && (!p.updatedAt || p.completedAt)) return false;
    if (filter === "again" && (p.run < 2 || p.completedAt)) return false;
    return matches(
      e.title,
      e.author,
      e.narrator,
      e.searchTags,
      e.rootName,
      e.version,
    );
  });
}
function showHistory(e) {
  setPane("history");
  focusBook = e;
  historyScope = e ? "one" : "all";
  renderPane();
}
async function clearHistory(targets, session) {
  const text = session
    ? "Удалить этот сеанс?"
    : targets.length === 1
      ? "Удалить историю аудиоверсии «" + targets[0].title + "»?"
      : "Удалить историю всех аудиокниг в подключённых папках, включая скрытые фильтрами?";
  if (
    !confirm(
      text +
        " Прослушанные отрывки исчезнут со шкалы. Место остановки, отметка о завершении и закладки сохранятся. Старые записи других профилей и резервные копии на диске могут сохраниться.",
    )
  )
    return;
  capture();
  for (const e of targets) {
    const s = e.progress;
    if (
      !s.history.length &&
      !s.completions.length &&
      !Object.values(s.coverage).some((x) => x.length)
    )
      continue;
    eraseHistory(s, session);
    if (e === edition) {
      touched = pendingFlush = false;
      updatePosition();
    }
    await save(e);
    if (e.warning && e !== edition) error(e.warning);
  }
  renderPane();
}
function renderPane() {
  if (!edition && !editions.length) return;
  if (!edition && pane !== "history") pane = "books";
  for (const tab of $("tabs").children)
    tab.setAttribute("aria-current", tab.dataset.pane === pane);
  toolbar.replaceChildren();
  if (pane === "chapters") {
    toolbar.append(el("strong", ordering ? "Порядок файлов" : "Содержание"));
    if (tracks.length > 1)
      toolbar.append(
        button(ordering ? "Готово" : "Изменить порядок", () => {
          ordering = !ordering;
          renderPane();
        }),
      );
    if (!ordering) {
      if (!state.completedAt)
        toolbar.append(
          button("Завершить", async () => {
            if (replay)
              return error(
                "Вернитесь к месту остановки или продолжите отсюда.",
              );
            if (!confirm("Отметить эту аудиоверсию как прослушанную?")) return;
            await pause();
            finish(state);
            touched = true;
            persist();
            transport();
            renderPane();
          }),
        );
      toolbar.append(button("Послушать заново", newRun));
    }
  } else if (pane === "marks") {
    toolbar.append(
      el("strong", "Закладки · " + state.bookmarks.length),
      button("+ Добавить", () => addMark()),
    );
  } else if (pane === "books") {
    toolbar.append(el("strong", "На компьютере"), button("Обновить", refresh));
    filterbar();
  } else {
    const e = focusBook || edition;
    if (!e) historyScope = "all";
    const one = historyScope === "one";
    const scope = (s, name) =>
      choice(
        name,
        () => {
          limit = 100;
          historyScope = s;
          renderPane();
        },
        s === historyScope,
      );
    if (e)
      toolbar.append(
        scope("one", same(e, edition) ? "Эта книга" : "Выбранная книга"),
        scope("all", "Все книги"),
      );
    if (edition && focusBook && !same(focusBook, edition))
      toolbar.append(button("Текущая книга", () => showHistory(edition)));
    toolbar.append(
      button(
        "Очистить историю",
        () => clearHistory(one ? [e] : editions),
        "danger",
      ),
    );
    if (one) {
      const name = el("p", e.title + " · " + label(e));
      name.title = name.textContent;
      toolbar.append(name);
    } else {
      filterbar();
      for (const [v, n] of [
        ["timeline", "По дням"],
        ["list", "По книгам"],
      ])
        toolbar.append(
          choice(
            n,
            () => {
              historyView = v;
              limit = 100;
              renderPane();
            },
            historyView === v,
          ),
        );
    }
  }
  renderContent();
}
function highlightChapter() {
  const index = currentIndex();
  for (const node of content.querySelectorAll("[data-chapter]")) {
    node.setAttribute(
      "aria-current",
      String(Number(node.dataset.chapter) === index),
    );
  }
}
function renderChapters() {
  const items = ordering ? tracks : chapters;
  items.forEach((c, i) => {
    const row = el("div", "", "row");
    const b = button(
      "",
      () => seek(ordering ? { trackId: c.id, position: 0 } : c, true),
      "item",
    );
    b.append(
      el("span", String(i + 1).padStart(2, "0"), "index"),
      el("span", ordering ? title(c) : c.title),
    );
    row.append(b);
    if (ordering) {
      for (const offset of [-1, 1]) {
        const arrow = button(offset < 0 ? "↑" : "↓", () => {
          const j = i + offset;
          [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
          state.order = tracks.map((t) => t.id);
          touched = true;
          persist();
          buildChapters();
          renderContent();
          updatePosition();
        });
        arrow.setAttribute("aria-label", offset < 0 ? "Поднять" : "Опустить");
        arrow.disabled = !tracks[i + offset];
        row.append(arrow);
      }
    } else {
      b.dataset.chapter = i;
      b.append(el("span", clock(c.end - c.position), "numeric"));
    }
    content.append(row);
  });
  highlightChapter();
}
function entry(header, note) {
  const item = el("article", "", "entry"),
    actions = el("div", "", "actions");
  item.append(el("strong", header), el("p", note), actions);
  content.append(item);
  return actions;
}
function page(items, render) {
  items.slice(0, limit).forEach(render);
  if (items.length > limit)
    content.append(
      button(
        "Показать ещё",
        () => {
          limit += 100;
          renderContent();
        },
        "button",
      ),
    );
}
function renderMarks() {
  page(state.bookmarks, (b) => {
    const actions = entry(
      b.note || describe(edition, b),
      dateText(b.createdAt),
    );
    actions.append(
      button("▶ " + describe(edition, b), () => preview(edition, b)),
      button("Изменить", () => addMark(b)),
      button(
        "Удалить",
        () => {
          if (!confirm("Удалить закладку?")) return;
          state.bookmarks = state.bookmarks.filter((m) => m !== b);
          touched = true;
          persist();
          renderPane();
        },
        "danger",
      ),
    );
  });
}
function renderBooks(historyOnly) {
  const list = filtered()
    .filter((e) => !historyOnly || e.progress.updatedAt)
    .sort(
      (a, b) =>
        b.progress.updatedAt - a.progress.updatedAt ||
        a.title.localeCompare(b.title),
    );
  page(groupPlayerEditions(list), (group) => {
    const actions = entry(group[0].title, "");
    const version = el("select");
    if (group.length > 1) {
      const preferred = group.includes(edition)
        ? edition
        : group.find((e) => identifier(e) !== unavailableId);
      version.setAttribute("aria-label", "Запись · " + group[0].title);
      for (const e of group)
        version.add(new Option(e.version, e.id, false, e === preferred));
      actions.append(version);
    }
    const chosen = () => group[version.selectedIndex] || group[0];
    const listen = button("", () => {
      const recording = chosen();
      return activate(recording, { autoplay: !recording.progress.completedAt });
    });
    const describeVersion = () => {
      const e = chosen(),
        s = e.progress;
      const status = s.completedAt
        ? "Завершена"
        : s.run > 1
          ? "Проход " + s.run
          : "";
      actions.parentElement.querySelector("strong").textContent = e.title;
      actions.parentElement.querySelector("p").textContent = [
        e.author,
        narratorCredit(e.narrator),
        group.length > 1 ? e.rootName : label(e),
        status,
        s.updatedAt ? describe(e, s) : "",
      ]
        .filter(Boolean)
        .join(" · ");
      listen.textContent = s.completedAt
        ? "Открыть"
        : s.updatedAt
          ? "▶ Продолжить"
          : "▶ Слушать";
    };
    version.onchange = describeVersion;
    describeVersion();
    actions.append(
      listen,
      button("История", () => showHistory(chosen())),
    );
  });
}
function renderEvents(box, e, s) {
  for (const event of s.events) {
    const start = { trackId: event.trackId, position: event.from };
    const seek = event.kind === "seek";
    const end = {
      trackId: seek ? event.target : event.trackId,
      position: event.to,
    };
    const row = el("div", "", "row");
    if (seek) {
      row.append(
        button(describe(e, start), () => preview(e, start), "item"),
        el("span", "→"),
        button(describe(e, end), () => preview(e, end), "item"),
      );
    } else
      row.append(
        button(
          "▶ " + describe(e, start) + " – " + describe(e, end),
          () => preview(e, start, end.position),
          "item",
        ),
      );
    box.append(row);
  }
  box.append(button("Удалить сеанс", () => clearHistory([e], s), "danger"));
}
function renderTimeline() {
  const one = historyScope === "one";
  const list = one ? [focusBook || edition] : filtered();
  const events = list
    .flatMap((e) => [
      ...e.progress.history.map((s) => ({ e, s, at: s.startedAt })),
      ...e.progress.completions.map((at) => ({ e, at })),
      ...e.progress.bookmarks.map((b) => ({ e, b, at: b.createdAt })),
    ])
    .sort((a, b) => b.at - a.at);
  let day;
  page(events, ({ e, s, b, at }, index) => {
    const date = dateText(at);
    if (date !== day) {
      day = date;
      content.append(el("h3", date));
    }
    const prefix = one ? "" : e.title + " · " + label(e) + " · ";
    if (b) {
      const row = el("div", "", "row");
      row.append(
        button(
          prefix + "Закладка · " + (b.note || describe(e, b)),
          () => preview(e, b),
          "item",
        ),
      );
      content.append(row);
      return;
    }
    if (!s) {
      content.append(
        el("p", prefix + "Прослушивание завершено · " + hour(at), "entry"),
      );
      return;
    }
    const box = el("details"),
      summary = el("summary", prefix + hour(at) + " – " + hour(s.endedAt));
    const seconds = s.events.reduce(
      (sum, x) => (x.kind === "listen" ? sum + x.to - x.from : sum),
      0,
    );
    summary.append(
      el(
        "small",
        " · " +
          clock(seconds) +
          " аудио" +
          (s.run > 1 ? " · Проход " + s.run : ""),
      ),
    );
    box.append(summary);
    box.open = index === 0;
    box.ontoggle = () => {
      if (box.open && box.childElementCount === 1) renderEvents(box, e, s);
    };
    content.append(box);
  });
}
function renderContent() {
  if (!edition && !editions.length) return;
  content.replaceChildren();
  if (pane === "chapters") renderChapters();
  else if (pane === "marks") renderMarks();
  else if (pane === "books") renderBooks(false);
  else if (historyScope === "all" && historyView === "list") renderBooks(true);
  else renderTimeline();
  if (!content.childElementCount)
    content.append(
      el(
        "p",
        pane === "marks"
          ? "Нажмите B во время прослушивания, чтобы сохранить место."
          : pane === "history"
            ? "Здесь появится история прослушивания."
            : "Нет совпадений",
        "faint",
      ),
    );
}

function missing(dest) {
  const old = edition.missingTracks?.find((t) => t.id === dest.trackId)?.name;
  error(
    "Не нашли дорожку" +
      (old ? " «" + old + "»" : "") +
      ". Верните файл и просканируйте папку или выберите его замену.",
  );
  const box = $("error-text"),
    pick = el("select");
  pick.setAttribute("aria-label", "Новая дорожка");
  for (const t of tracks) pick.add(new Option(t.path, t.id));
  if (!tracks.length) return;
  const previous = dest.trackId;
  box.append(
    el("br"),
    pick,
    button("Заменить · " + clock(dest.position), async () => {
      if (
        !confirm(
          "Привязать место остановки, закладки и историю отсутствующего файла к выбранной дорожке?",
        )
      )
        return;
      const id = pick.value;
      await load({ trackId: id, position: dest.position });
      if (!loaded) return;
      if (state.trackId === previous) state.trackId = id;
      state.coverage[id] = mergeRanges([
        ...(state.coverage[id] || []),
        ...(state.coverage[previous] || []),
      ]);
      delete state.coverage[previous];
      for (const b of state.bookmarks)
        if (b.trackId === previous) b.trackId = id;
      for (const s of state.history)
        for (const event of s.events) {
          if (event.trackId === previous) event.trackId = id;
          if (event.target === previous) event.target = id;
        }
      touched = true;
      persist();
      renderPane();
      updatePreview();
    }),
  );
}
function showChooser() {
  $("layout").hidden = !editions.length;
  $("empty").hidden = !!editions.length;
  $("layout").classList.add("choosing");
  if (editions.length) renderPane();
  else content.replaceChildren();
}
function reset() {
  revision++;
  detach();
  edition = state = replay = undo = focusBook = null;
  touched = pendingFlush = false;
  tracks = [];
  chapters = [];
  pane = "books";
  search = filter = "";
  limit = 100;
  ordering = false;
  seekSlider = sliderChapter = null;
  if (coverURL) URL.revokeObjectURL(coverURL);
  coverURL = "";
  $("cover").removeAttribute("src");
  $("edition").replaceChildren();
  $("title").textContent = $("author").textContent = "";
  $("error").hidden = true;
  stopSleep();
  for (const d of document.querySelectorAll("dialog[open]")) d.close();
  showChooser();
  document.title = "dowlit · Плеер";
  if (navigator.mediaSession) navigator.mediaSession.metadata = null;
  transport();
}
async function refresh(request = null) {
  await writes;
  const result = await listEditions();
  editions = result
    .filter((e) => !unlinked.has(e.rootId))
    .map((e) => {
      e.progress = normalizeProgress(e, e.progress);
      return failedWrites.get(identifier(e)) || e;
    });
  if (focusBook) focusBook = findEdition(focusBook);
  if (edition) {
    const updated = findEdition(edition);
    if (!updated) reset();
    else {
      const dest = loaded ? place() : state;
      const playing = !audio.paused;
      const replacement =
        loaded && updated.tracks.find((t) => t.id === track.id);
      const changed =
        !replacement ||
        replacement.path !== track.path ||
        replacement.lastModified !== track.lastModified ||
        replacement.size !== track.size;
      if (
        audio.paused &&
        !touched &&
        !pendingFlush &&
        !replay &&
        JSON.stringify(updated.clock) !== JSON.stringify(edition.clock)
      ) {
        await activate(updated, { keepPane: true });
      } else {
        capture();
        const oldTracks = new Map(tracks.map((t) => [t.id, t]));
        for (const t of updated.tracks) {
          const old = oldTracks.get(t.id);
          if (old && old.size === t.size) t.sections = old.sections;
          else delete state.durations[t.id];
        }
        const priorClock = edition.clock;
        Object.assign(edition, updated, { progress: state, clock: priorClock });
        editions[editions.indexOf(updated)] = edition;
        if (same(focusBook, edition)) focusBook = edition;
        if (replay) replay.origin = findEdition(replay.origin) || edition;
        syncEdition();
        if (changed) {
          await load(dest, playing);
          if (!edition) return;
        } else track = tracks.find((t) => t.id === track.id);
        if (loaded) probeDurations(edition, ++revision);
        updatePreview();
        renderPane();
        transport();
      }
    }
  }
  const target =
    request?.editionId &&
    findEdition({ id: request.editionId, rootId: request.rootId });
  // Opening the library or its history must not touch an audio file. A
  // saved position can refer to a removed file or to an unplugged drive.
  if (!edition) showChooser();
  if (request?.editionId && !target) {
    error(
      "Аудиоверсия не найдена. Просканируйте папку в разделе «На компьютере».",
    );
    return;
  }
  if (editions.length && request?.action === "showHistory")
    showHistory(target || null);
  if (target && request?.action === "play") {
    if (!same(edition, target) || replay || !loaded) await activate(target);
    if (!loaded || $("conflict-dialog").open) return;
    setPane("chapters");
    if (request.trackId && request.trackId !== track?.id)
      await seek({ trackId: request.trackId, position: 0 }, true);
    else if (audio.paused && !state.completedAt) await play();
  }
}
function setup() {
  setupMedia();
  channel.onmessage = ({ data }) => {
    if (data?.action === "status") return postStatus();
    if (data?.event === "catalogChanged" || data?.action === "refresh")
      run(refresh);
    if (data?.action === "play" || data?.action === "showHistory") {
      if (document.querySelector("dialog[open]")) return;
      if (data.action === "showHistory") reveal();
      run(() => refresh(data));
    }
    if (loaded && ["toggle", "back", "forward"].includes(data?.action))
      run(data.action === "toggle" ? toggle : commands[data.action]);
    if (data?.action === "focus")
      run(async () => {
        reveal();
        const tab = await chrome.tabs.getCurrent();
        if (tab) await chrome.tabs.update(tab.id, { active: true });
      });
  };
  chrome.runtime.onMessage.addListener((message) => {
    if (message.event !== "folderUnlinked") return;
    unlinked.add(message.rootId);
    run(async () => {
      for (const [key, e] of failedWrites)
        if (e.rootId === message.rootId) failedWrites.delete(key);
      if (edition?.rootId === message.rootId) reset();
      await refresh();
    });
  });
  setInterval(() => {
    if (sleepAt) {
      $("countdown").textContent = clock(
        Math.ceil((sleepAt - Date.now()) / 1000),
      );
      expireSleep();
    }
    if (loaded) postStatus();
  }, 1000);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && loaded && !audio.paused) {
      capture();
      persist();
    }
  });
  window.addEventListener("pagehide", () => {
    pause();
    channel.postMessage({ event: "status", playing: false });
  });
}
const query = new URLSearchParams(location.search);
const request = {
  action: query.has("history")
    ? "showHistory"
    : query.has("edition")
      ? "play"
      : null,
  editionId: query.get("edition"),
  trackId: query.get("track"),
  rootId: query.get("root"),
};
// A cabinet may exist in several tabs. Only the first explicit playback
// command or full-player view claims the same lock as the standalone player.
const embedded = window !== window.top;
let owner = false,
  busy = false,
  acquiring;
const busyMessage =
  "Плеер уже открыт в другой вкладке. Вернитесь к нему или закройте ту вкладку.";
const power = playbackPower(
  chrome,
  localStorage,
  () => {
    $("power").disabled = power.pending;
    $("power").setAttribute("aria-pressed", String(power.enabled));
    notify();
  },
  error,
);

$("power").onclick = () => power.toggle().catch(error);
function refreshIntervals() {
  prefs = readIntervals();
  if (!$("preferences").open) setIntervals();
  notify();
}
window.addEventListener("dowlit-preferences-restored", refreshIntervals);
window.addEventListener("storage", (event) => {
  if (event.key === "player-awake") power.restore().catch(error);
  if (event.key === "player-settings") refreshIntervals();
});

function reveal() {
  if (embedded) window.dispatchEvent(new Event("dowlitshow"));
}
function notify() {
  if (embedded)
    window.dispatchEvent(
      new CustomEvent("dowlitstatus", { detail: snapshot() }),
    );
}
function snapshot() {
  const index = loaded ? currentIndex() : -1;
  return {
    id: edition?.id || "",
    editionId: edition?.id || "",
    rootId: edition?.rootId || "",
    title: edition?.title || "",
    author: edition?.author || "",
    trackId: track?.id || "",
    trackTitle: track ? title(track) : "",
    chapter: chapters[index]?.title || "",
    chapterNumber: index + 1,
    chapterCount: chapters.length,
    trackCount: tracks.length,
    position: loaded ? audio.currentTime : 0,
    duration: loaded ? audio.duration : 0,
    bookmarks: state?.bookmarks.length || 0,
    replay: !!replay,
    place:
      loaded && !replay
        ? playbackPlace(tracks, state, track.id, audio.currentTime)
        : null,
    speed: state?.speed || 1,
    back: prefs.back,
    forward: prefs.forward,
    loaded,
    playing: loaded && !audio.paused,
    sleep:
      $("sleep").value === "chapter" ? "chapter" : Number($("sleep").value),
    sleepAt,
    power: power.enabled,
    powerActive: power.active,
    powerPending: power.pending,
    busy,
    error: $("error").hidden ? "" : $("error-text").textContent,
  };
}
function acquire() {
  if (owner) return Promise.resolve();
  if (acquiring) return acquiring;
  acquiring = new Promise((resolve, reject) => {
    navigator.locks
      .request("dowlit-player", { ifAvailable: true }, async (lock) => {
        busy = !lock;
        if (!lock) {
          reject(
            Object.assign(new Error(busyMessage), { code: "PLAYER_BUSY" }),
          );
          return;
        }
        setup();
        owner = true;
        $("error").hidden = true;
        resolve();
        return new Promise(() => {}); // Chrome releases the lock with this document.
      })
      .catch(reject);
  }).finally(() => {
    acquiring = null;
  });
  return acquiring;
}
function focusOwner() {
  channel.postMessage({ action: "focus" });
}
function bridgeCommand(fn) {
  // Serialize actions with the existing shortcuts, transport and catalog writes,
  // but report any failure to the calling cabinet rather than swallowing it.
  const result = actions
    .then(async () => {
      await acquire();
      await fn();
      return snapshot();
    })
    .finally(notify);
  actions = result.catch(() => {});
  return result;
}
function checkLoaded() {
  if (!loaded)
    throw new Error(
      snapshot().error || "Сначала выберите доступную аудиокнигу.",
    );
}
async function chooseEdition(
  id,
  { rootId, trackId, play: autoplay = false } = {},
) {
  if (!id) throw new Error("Выберите аудиокнигу.");
  const match = (e) => e.id === id && (!rootId || e.rootId === rootId);
  let item = editions.find(match);
  if (!item) {
    await refresh();
    item = editions.find(match);
  }
  if (!item) throw new Error("Аудиоверсия не найдена. Обновите папку.");
  if (trackId && !item.tracks.some((t) => t.id === trackId))
    throw new Error("Дорожка не найдена. Обновите папку.");
  if (!same(edition, item) || replay || !loaded)
    await activate(item, {
      dest:
        trackId && trackId !== item.progress.trackId
          ? { trackId, position: 0 }
          : undefined,
    });
  if ($("conflict-dialog").open) {
    reveal();
    return;
  }
  if (trackId && trackId !== track?.id) {
    checkLoaded();
    if (!autoplay && !audio.paused) await pause();
    await seek({ trackId, position: 0 }, autoplay);
  }
  checkLoaded();
  if (autoplay && audio.paused) await play();
}
const ready = power.restore().catch(error);
if (embedded) {
  window.dowlitPlayer = Object.freeze({
    ready,
    snapshot,
    focusOwner,
    pausePlayback: () =>
      owner
        ? bridgeCommand(async () => {
            if (loaded && !audio.paused) await pause();
          })
        : Promise.resolve(snapshot()),
    pauseForEdit: (rootId, paths) =>
      owner
        ? bridgeCommand(async () => {
            const changed = new Set(paths);
            if (
              edition?.rootId === rootId &&
              tracks.some((t) => changed.has(t.path))
            )
              await pause();
          })
        : Promise.resolve(),
    refresh: () =>
      owner ? bridgeCommand(() => refresh()) : Promise.resolve(snapshot()),
    load: (id, options) => bridgeCommand(() => chooseEdition(id, options)),
    toggle: () =>
      bridgeCommand(async () => {
        if (!loaded) await refresh();
        if ($("conflict-dialog").open) {
          reveal();
          return;
        }
        checkLoaded();
        await toggle();
      }),
    skip: (seconds) =>
      bridgeCommand(() => {
        checkLoaded();
        if (Number.isFinite(seconds)) return jump(seconds);
      }),
    seek: (seconds) =>
      bridgeCommand(() => {
        checkLoaded();
        if (Number.isFinite(seconds))
          return seek({ trackId: track.id, position: seconds });
      }),
    speed: (value) =>
      bridgeCommand(() => {
        checkLoaded();
        const rate = Math.round(Number(value) * 20) / 20;
        if (!(rate >= 0.5 && rate <= 3))
          throw new Error("Выберите скорость от 0,5× до 3×.");
        $("speed").value = String(rate);
        $("speed").onchange();
      }),
    bookmark: (note = "") =>
      bridgeCommand(async () => {
        checkLoaded();
        state.bookmarks.unshift({
          id: crypto.randomUUID(),
          ...place(),
          createdAt: Date.now(),
          note: String(note).trim().slice(0, 512),
        });
        touched = true;
        await persist();
        if (pane === "marks") renderContent();
        if (failedWrites.has(identifier(edition)))
          throw new Error("Не удалось сохранить закладку.");
      }),
    showPane: (name, target) =>
      bridgeCommand(async () => {
        if (!edition) await refresh();
        if (!editions.length) return;
        if (name === "history") {
          const e =
            target &&
            findEdition({
              rootId: target.rootId,
              id: target.id || target.editionId,
            });
          if (target && !e)
            throw new Error("Аудиоверсия не найдена. Обновите папку.");
          showHistory(e || null);
        } else
          setPane(
            ["books", "marks", "chapters"].includes(name)
              ? name
              : name === "bookmarks"
                ? "marks"
                : "chapters",
          );
      }),
    setSleep: (value) =>
      bridgeCommand(async () => {
        if (!edition) await refresh();
        const next = value ? String(value) : "";
        if (!Array.from($("sleep").options).some((o) => o.value === next))
          throw new Error("Выберите длительность таймера.");
        $("sleep").value = next;
        $("sleep").onchange();
      }),
    togglePower: () => power.toggle().then(snapshot),
  });
} else {
  acquire()
    .then(async () => {
      history.replaceState(null, "", location.pathname);
      await run(() => refresh(request));
    })
    .catch(async (err) => {
      if (err.code !== "PLAYER_BUSY") return error(err);
      focusOwner();
      if (request.action) channel.postMessage(request);
      error(busyMessage);
      const tab = await chrome.tabs.getCurrent();
      if (tab) await chrome.tabs.remove(tab.id);
    })
    .catch(error);
}

watchProfiles();
