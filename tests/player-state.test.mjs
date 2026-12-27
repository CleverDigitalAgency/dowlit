import test from "node:test";
import assert from "node:assert/strict";
import {
  groupPlayerEditions,
  normalizeProgress,
  orderedTracks,
  listened,
  recordSeek,
  eraseHistory,
  finish,
  heardAll,
  restart,
  move,
  bookTiming,
  playbackPlace,
  clock,
} from "../src/player-state.js";

const edition = {
  tracks: [
    { id: "a", duration: 60 },
    { id: "b", duration: 120 },
  ],
};
const place = (trackId, position) => ({ trackId, position });

test("the player groups formats without mixing folders, manual editions or playback state", () => {
  const recording = (id, path, props = {}) => {
    const item = {
      id,
      rootId: "library",
      bookId: "112",
      title: "Дорога",
      tracks: [{ id, path }],
      ...props,
    };
    item.progress = normalizeProgress(item);
    return item;
  };
  const mp3 = recording("a", "Треки/01.mp3");
  const m4b = recording("b", "Книга.m4b");
  const other = recording("b", "Книга.m4b", { rootId: "backup" });
  const split = recording("c", "Приложение.mp3", { manualTitle: "Отдельно" });
  const all = [mp3, m4b, other, split];
  assert.deepEqual(groupPlayerEditions(all), [[mp3, m4b], [other], [split]]);
  mp3.progress.updatedAt = 123;
  const [variants] = groupPlayerEditions(all);
  assert.equal(variants[0], mp3);
  assert.equal(variants[1], m4b);
  assert.equal(m4b.progress.updatedAt, 0);
  const loose = recording("d", "Море/Море.m4b", { bookId: "local:1" });
  const chapters = recording("e", "Море/MP3/01.mp3", { bookId: "local:2" });
  chapters.tracks.push({ id: "f", path: "Море/MP3/02.mp3" });
  assert.deepEqual(groupPlayerEditions([loose, chapters]), [[chapters, loose]]);
});

test("seeking skips unheard ranges, and filling the gap counts only once", () => {
  const s = normalizeProgress(edition);
  listened(s, "a", 0, 20);
  recordSeek(s, place("a", 20), place("a", 50));
  listened(s, "a", 50, 60);
  listened(s, "b", 0, 120);
  assert.deepEqual(s.coverage.a, [
    [0, 20],
    [50, 60],
  ]);
  assert.equal(heardAll(edition.tracks, s), false);
  listened(s, "a", 19, 55);
  assert.deepEqual(s.coverage.a, [[0, 60]]);
  assert.equal(heardAll(edition.tracks, s), true);
  assert.equal(s.history[0].events[1].kind, "seek");
});

test("short updates coalesce, while a gap, another day and a second run split sessions", () => {
  const s = normalizeProgress(edition);
  const t = new Date(2026, 1, 11, 23, 40).getTime();
  listened(s, "a", 0, 1, t);
  listened(s, "a", 1, 2, t + 1000);
  listened(s, "b", 0, 3, t + 19 * 60000);
  listened(s, "b", 3, 5, t + 21 * 60000);
  assert.equal(s.history.length, 3);
  assert.equal(s.history[0].events.length, 1);
  s.bookmarks.push({ ...place("b", 5), id: "1", note: "Цитата" });
  finish(s, t + 22 * 60000);
  finish(s, t + 22 * 60000);
  restart(s, "a");
  listened(s, "a", 0, 1, t + 23 * 60000);
  const restored = normalizeProgress(edition, JSON.parse(JSON.stringify(s)));
  assert.equal(restored.history.length, 4);
  assert.equal(restored.run, 2);
  assert.equal(restored.completedAt, null);
  assert.deepEqual(restored.completions, [t + 22 * 60000]);
  assert.equal(restored.bookmarks[0].note, "Цитата");
  assert.deepEqual(restored.coverage.b, []);
});

test("whole-book seeks use the chosen order, handle chapter boundaries and unknown duration", () => {
  const s = normalizeProgress(edition, { order: ["b", "bad", "b"] });
  const tracks = orderedTracks(edition, s);
  assert.deepEqual(bookTiming(tracks, s.durations, "a", 24), {
    elapsed: 144,
    total: 180,
  });
  assert.deepEqual(move(tracks, s.durations, "b", 120), place("a", 0));
  assert.deepEqual(move(tracks, s.durations, "a", -20), place("b", 100));
  assert.deepEqual(move(tracks, s.durations, "b", 300), place("a", 60));
  delete s.durations.b;
  assert.equal(bookTiming(tracks, s.durations, "a", 0), null);
  assert.deepEqual(move(tracks, s.durations, "a", -20), place("a", 0));
  assert.equal(clock(3665), "1:01:05");
});

test("malformed portable records don't pollute progress or destroy missing track references", () => {
  const s = normalizeProgress(edition, {
    trackId: "old",
    position: 14,
    coverage: { a: [null, [1], [-1, 20], [7, 3]] },
    speed: 100,
    completions: [1e29, null],
    bookmarks: [null, place("a", Infinity)],
    history: [
      {
        startedAt: 1,
        events: [{ kind: "listen", trackId: "b", from: 20, to: 10 }, null],
      },
    ],
  });
  assert.deepEqual(s.history, []);
  assert.deepEqual(s.completions, []);
  assert.deepEqual(s.bookmarks, []);
  assert.deepEqual(s.coverage.a, []);
  assert.equal(s.speed, 1);
  assert.equal(s.trackId, "old");
  assert.equal(s.position, 14);
});

test("erasing one session retains overlaps; erasing all keeps position and completion status", () => {
  const s = normalizeProgress(edition, { trackId: "b", position: 10 });
  listened(s, "a", 0, 25, 1000);
  listened(s, "a", 20, 42, 2000000);
  finish(s, 2000001);
  eraseHistory(s, s.history[0]);
  assert.deepEqual(s.coverage.a, [[20, 42]]);
  eraseHistory(s);
  assert.deepEqual(Object.keys(s.coverage), []);
  assert.equal(s.completedAt, 2000001);
  assert.equal(s.trackId, "b");
  assert.equal(s.position, 10);
});

test("shelf progress and current playback share timing even for long books and unknown track lengths", () => {
  const tracks = [{ id: "a" }, { id: "b" }];
  const state = { trackId: "a", position: 15, durations: { a: 60 } };
  assert.deepEqual(playbackPlace(tracks, state), {
    progress: 0.125,
    approximate: true,
  });
  assert.equal(playbackPlace(tracks, state, "b", 35).progress, 0.5);
  state.durations.b = 600;
  assert.deepEqual(playbackPlace(tracks, state, "b", 270), {
    progress: 0.5,
    approximate: false,
  });
  state.completedAt = 100;
  assert.equal(playbackPlace(tracks, state).progress, 1);
  assert.equal(clock(90001), "25:00:01");
});
