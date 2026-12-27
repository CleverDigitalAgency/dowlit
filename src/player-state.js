import { groupShelfBooks } from "./shelf-books.js";

// Small, portable data model. Positions are media seconds, dates are epoch ms.
const object = (x) => x && typeof x === "object";
const rows = (x) => (Array.isArray(x) ? x : []);
const time = (x) => Number.isFinite(x) && x >= 0 && x < 1e8;
const date = (x) => Number.isSafeInteger(x) && x > 0 && x < 1e14;
const str = (x) => (typeof x === "string" ? x.slice(0, 512) : "");
const runNumber = (x) => (Number.isInteger(x) && x > 0 && x <= 1e6 ? x : 1);

// The shelf decides which recordings belong together. Keep references to the
// original editions: each has its own position, history and bookmarks.
export function groupPlayerEditions(editions) {
  const books = editions.map((edition) => {
    const files = orderedTracks(
      edition,
      edition.progress || normalizeProgress(edition),
    );
    const path = files[0]?.path || "";
    return {
      ...edition,
      kind: "audio",
      path,
      extension: path.split(".").at(-1).toLowerCase(),
      paths: files.map((t) => t.path),
      files,
      lastPlayed: edition.progress?.updatedAt,
      source: edition,
    };
  });
  return groupShelfBooks(books).map((card) =>
    card.editions.map((item) => item.source),
  );
}

export function mergeRanges(ranges) {
  const merged = [];
  for (const [a, b] of ranges
    .filter((r) => Array.isArray(r) && time(r[0]) && time(r[1]) && r[1] > r[0])
    .sort((a, b) => a[0] - b[0])) {
    const last = merged.at(-1);
    if (last && a <= last[1] + 0.04) last[1] = Math.max(b, last[1]);
    else merged.push([a, b]);
  }
  return merged;
}
export function normalizeProgress(edition, input) {
  const raw = object(input) ? input : {};
  const known = [...edition.tracks, ...(edition.missingTracks || [])];
  const tracks = new Set(known.map((t) => t.id));
  const order = [...new Set(rows(raw.order).filter((id) => tracks.has(id)))];
  const coverage = Object.create(null),
    durations = Object.create(null);
  for (const { id, duration } of known) {
    const d = raw.durations?.[id] || duration;
    if (time(d) && d > 0) durations[id] = d;
    coverage[id] = mergeRanges(rows(raw.coverage?.[id]));
  }
  const validPlace = (x) => object(x) && str(x.trackId) && time(x.position);
  const history = rows(raw.history)
    .filter((s) => object(s) && date(s.startedAt))
    .map((s) => ({
      id: str(s.id),
      run: runNumber(s.run),
      startedAt: s.startedAt,
      endedAt: date(s.endedAt) ? s.endedAt : s.startedAt,
      events: rows(s.events)
        .filter(
          (e) =>
            object(e) &&
            str(e.trackId) &&
            time(e.from) &&
            time(e.to) &&
            ((e.kind === "listen" && e.to > e.from) ||
              (e.kind === "seek" && str(e.target))),
        )
        .map((e) => ({
          kind: e.kind,
          trackId: str(e.trackId),
          from: e.from,
          to: e.to,
          ...(e.kind === "seek" ? { target: str(e.target) } : {}),
        })),
    }))
    .filter((s) => s.events.length);
  return {
    trackId: str(raw.trackId) || order[0] || edition.tracks[0]?.id || "",
    position: time(raw.position) ? raw.position : 0,
    speed:
      Number.isFinite(raw.speed) && raw.speed >= 0.5 && raw.speed <= 3
        ? raw.speed
        : 1,
    updatedAt: date(raw.updatedAt) ? raw.updatedAt : 0,
    run: runNumber(raw.run),
    completedAt: date(raw.completedAt) ? raw.completedAt : null,
    completions: rows(raw.completions).filter(date),
    bookmarks: rows(raw.bookmarks)
      .filter(validPlace)
      .map((b) => ({
        id: str(b.id),
        trackId: str(b.trackId),
        position: b.position,
        note: str(b.note),
        createdAt: date(b.createdAt) ? b.createdAt : 0,
      })),
    order,
    durations,
    coverage,
    history,
  };
}
export function orderedTracks(edition, state) {
  const byId = new Map(edition.tracks.map((t) => [t.id, t]));
  const ids = new Set([...state.order, ...byId.keys()]);
  return Array.from(ids, (id) => byId.get(id)).filter(Boolean);
}
export function bookTiming(tracks, durations, trackId, position) {
  let elapsed = null,
    total = 0;
  for (const t of tracks) {
    const d = durations[t.id];
    if (!d) return null;
    if (t.id === trackId) elapsed = total + Math.min(position, d);
    total += d;
  }
  return elapsed === null ? null : { elapsed, total };
}
// A chapter fraction is only an estimate while the other track lengths are unknown.
export function playbackPlace(
  tracks,
  state,
  trackId = state.trackId,
  position = state.position,
) {
  if (state.completedAt) return { progress: 1, approximate: false };
  const timing = bookTiming(tracks, state.durations, trackId, position);
  if (timing)
    return {
      progress: Math.min(1, Math.max(0, timing.elapsed / timing.total)),
      approximate: false,
    };
  const i = tracks.findIndex((t) => t.id === trackId);
  const duration = state.durations[trackId];
  const fraction = duration ? Math.min(1, Math.max(0, position / duration)) : 0;
  return {
    progress: i < 0 ? 0 : (i + fraction) / tracks.length,
    approximate: true,
  };
}
export function move(tracks, durations, id, position) {
  let i = tracks.findIndex((t) => t.id === id);
  if (i < 0) return null;
  while (position < 0 && i > 0) {
    const d = durations[tracks[i - 1].id];
    if (!d) break;
    position += d;
    i--;
  }
  while (
    i < tracks.length - 1 &&
    durations[tracks[i].id] &&
    position >= durations[tracks[i].id]
  ) {
    position -= durations[tracks[i].id];
    i++;
  }
  return {
    trackId: tracks[i].id,
    position: Math.max(
      0,
      Math.min(position, durations[tracks[i].id] || Infinity),
    ),
  };
}
export function sessionFor(state, now = Date.now()) {
  const last = state.history.at(-1);
  if (
    last &&
    last.run === state.run &&
    now >= last.endedAt &&
    now - last.endedAt < 15 * 60_000 &&
    new Date(now).toDateString() === new Date(last.startedAt).toDateString()
  ) {
    last.endedAt = now;
    return last;
  }
  const s = {
    id: crypto.randomUUID(),
    run: state.run,
    startedAt: now,
    endedAt: now,
    events: [],
  };
  state.history.push(s);
  return s;
}
// Called only for continuous playback between seeks. Replays bypass this journal.
export function listened(state, trackId, from, to, now = Date.now()) {
  if (!time(from) || !time(to) || to <= from) return;
  const events = sessionFor(state, now).events;
  const last = events.at(-1);
  if (
    last?.kind === "listen" &&
    last.trackId === trackId &&
    Math.abs(last.to - from) < 0.04
  )
    last.to = to;
  else events.push({ kind: "listen", trackId, from, to });
  state.coverage[trackId] = mergeRanges([
    ...(state.coverage[trackId] || []),
    [from, to],
  ]);
}
export function recordSeek(state, from, dest) {
  if (
    dest.trackId === from.trackId &&
    Math.abs(dest.position - from.position) < 0.05
  )
    return;
  sessionFor(state).events.push({
    kind: "seek",
    trackId: from.trackId,
    from: from.position,
    target: dest.trackId,
    to: dest.position,
  });
}
// Coverage is part of listening history. Rebuild it after a deletion so an
// erased session leaves no segment behind, while overlapping listens survive.
export function eraseHistory(state, session) {
  state.history = session ? state.history.filter((s) => s !== session) : [];
  if (!session) state.completions = [];
  const heard = Object.create(null);
  for (const s of state.history)
    if (s.run === state.run) {
      for (const e of s.events)
        if (e.kind === "listen") {
          (heard[e.trackId] ??= []).push([e.from, e.to]);
        }
    }
  for (const id of Object.keys(heard)) heard[id] = mergeRanges(heard[id]);
  state.coverage = heard;
}
export function heardAll(tracks, state) {
  return (
    tracks.length > 0 &&
    tracks.every((t) => {
      const d = state.durations[t.id];
      if (!d) return false;
      const heard = (state.coverage[t.id] || []).reduce(
        (sum, [start, end]) => sum + Math.max(0, Math.min(d, end) - start),
        0,
      );
      return d - heard <= Math.min(1, d * 0.02);
    })
  );
}
export function finish(state, now = Date.now()) {
  if (state.completedAt) return;
  state.completedAt = now;
  state.completions.push(now);
}
export function restart(state, trackId) {
  state.run++;
  state.trackId = trackId;
  state.completedAt = null;
  state.position = 0;
  state.coverage = Object.create(null);
}
export function clock(value) {
  if (!Number.isFinite(value)) return "—";
  const s = Math.floor(Math.max(0, value));
  const pad = (x) => String(x).padStart(2, "0");
  const h = Math.floor(s / 3600),
    m = Math.floor(s / 60) % 60;
  return (h ? h + ":" + pad(m) : m) + ":" + pad(s % 60);
}
