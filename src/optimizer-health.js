import { inspectMp3 } from "./mp3-health.js";
import { topAtoms } from "./metadata-mp4.js";
import { readChapters } from "./chapters.js";
import { compareMp3Archive } from "./mp3-quality.js";
import { planExtracted } from "./optimizer-names.js";
import { mpegFrame, xingInfo } from "./mp3-quality.js";
import { extractMp3Blob, inspectZipTracks, mp3Folder } from "./zip-tracks.js";
import { numberedMp3 } from "./core.js";
import { samePath } from "./manifest-paths.js";

const basename = (p) => p.split("/").at(-1);
const order = (a, b) => a.path.localeCompare(b.path, "ru", { numeric: true });
export function clock(seconds) {
  const n = Math.max(0, Math.floor(Number(seconds) || 0));
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60]
    .map((x) => String(x).padStart(2, "0"))
    .slice(n >= 3600 ? 0 : 1)
    .join(":");
}
async function movie(file) {
  const moov = (await topAtoms(file, 1024)).find((b) => b.type === "moov");
  if (!moov) return;
  const body = file.slice(moov.start + moov.header, moov.end);
  const mvhd = (await topAtoms(body, 1024)).find((b) => b.type === "mvhd");
  if (!mvhd) return;
  const view = new DataView(
    await body
      .slice(
        mvhd.start + mvhd.header,
        Math.min(mvhd.end, mvhd.start + mvhd.header + 32),
      )
      .arrayBuffer(),
  );
  const v = view.getUint8(0);
  if (v > 1) return;
  const scale = view.getUint32(v ? 20 : 12);
  const seconds =
    (v ? Number(view.getBigUint64(24)) : view.getUint32(16)) / scale;
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  return { seconds, chapters: await readChapters(file) };
}

// No Files, decoded samples or directory handles are persisted in a report.
export async function inspectTracks(files, sets, { signal, progress, cache }) {
  const tracks = [],
    alternatives = [],
    notes = [],
    infoNotes = [];
  for (const set of sets.values()) {
    for (const row of set.slice().sort(order)) {
      signal?.throwIfAborted();
      const {
        status,
        issues,
        reason,
        seconds,
        bitrate,
        hash,
        offset,
        channels,
        sampleRate,
        constant,
      } = await inspectMp3(row.file, {
        signal,
        onProgress: progress,
        cache,
        path: row.path,
      });
      let expected;
      if (status === "damaged" && bitrate) {
        const header = new Uint8Array(
          await row.file.slice(offset, offset + 64).arrayBuffer(),
        );
        const frames = xingInfo(header)?.frames;
        if (frames)
          expected = (frames * mpegFrame(header, 0).samples) / sampleRate;
        else if (constant)
          expected = (row.file.size - offset) / (125 * bitrate);
      }
      tracks.push({
        path: row.path,
        status,
        issues,
        reason,
        seconds,
        bitrate,
        hash,
        offset,
        channels,
        sampleRate,
        expected,
      });
      if (status !== "ok") notes.push(basename(row.path) + " · " + reason);
    }
  }
  if (sets.size === 1) {
    const sum = tracks.reduce((s, t) => s + t.seconds, 0);
    for (const { path, file } of files.filter((r) =>
      /\.m4[ab]$/i.test(r.path),
    )) {
      signal?.throwIfAborted();
      try {
        const info = await movie(file);
        if (!info) continue;
        const { seconds, chapters } = info;
        const format = path.split(".").at(-1).toUpperCase();
        const starts = chapters.map((c) => c.start);
        const numbered = tracks.every(
          (t, i) =>
            Number(/^(\d+)(?:\D|$)/.exec(basename(t.path))?.[1]) === i + 1,
        );
        const aligned =
          numbered &&
          starts.length === tracks.length &&
          starts.every(
            (s, i) =>
              Number.isFinite(s) &&
              s >= 0 &&
              s < seconds &&
              (!i || s > starts[i - 1]),
          );
        if (aligned)
          tracks.forEach((t, i) => {
            if (t.status === "damaged" && !t.expected)
              t.expected = (starts[i + 1] ?? seconds) - starts[i];
          });
        const differences = [];
        if (aligned)
          tracks.forEach((t, i) => {
            const other = (starts[i + 1] ?? seconds) - starts[i];
            if (t.status === "ok" && Math.abs(t.seconds - other) > 10)
              differences.push({
                path: t.path,
                seconds: t.seconds,
                other,
                start: starts[i],
              });
          });
        alternatives.push({
          path,
          format,
          seconds,
          starts: aligned ? starts : [],
          count: starts.length,
          differences,
        });
        if (
          tracks.every((t) => t.status === "ok") &&
          Math.abs(sum - seconds) > Math.max(10, tracks.length * 0.1)
        )
          infoNotes.push(
            format +
              (seconds > sum ? " длиннее" : " короче") +
              " комплекта MP3 на " +
              clock(Math.abs(seconds - sum)) +
              ". Обе версии сохранятся.",
          );
      } catch {
        signal?.throwIfAborted(); /* planNames reports invalid containers */
      }
    }
  }
  return { tracks, alternatives, notes, infoNotes };
}

// Plan either a new standalone set or a reversible, whole-edition upgrade.
// An archive with a supplement must always stay intact.
export async function deliveryPlan(
  book,
  archive,
  files,
  sets,
  { signal } = {},
) {
  if (sets.size > 1) return;
  const zip = files.find((row) => row.path === archive.path);
  const direct = sets.size ? [...sets.values()][0].slice().sort(order) : [];
  const original = direct.map((r) => ({
    filename:
      book.files.find((f) => samePath(f.path, r.path))?.filename ||
      basename(r.path),
    blob: r.file,
  }));
  const result = await inspectZipTracks(zip.file, {
    signal,
    requireOrder: !direct.length,
  });
  if (!result.useArchive) return;
  const checked = direct.length
    ? await compareMp3Archive(zip.file, original, { signal })
    : result;
  if (!checked.useArchive || !checked.tracks.length) return;
  const tracks = checked.tracks;
  const output = mp3Folder(tracks);
  const manifest = book.files.find((f) => samePath(f.path, archive.path));
  const prefix = book.base ? book.base + "/" : "";
  if (
    direct.length &&
    !direct.every(
      (r, i) => Number(/^(\d+)(?:\D|$)/.exec(basename(r.path))?.[1]) === i + 1,
    )
  )
    return;
  if (
    new Set(tracks.map((t) => t.name.normalize("NFC").toLowerCase())).size !==
    tracks.length
  )
    return;
  const entries = [];
  const art = files.find((f) => samePath(f.path, prefix + "cover.jpg"))?.file;
  for (const [i, t] of tracks.entries()) {
    const track = i + 1;
    const old = direct[i];
    const numbered = numberedMp3(track, tracks.length);
    const raw = await extractMp3Blob(zip.file, t, { signal });
    const { name, fields, changes } = await planExtracted(
      book,
      raw,
      t,
      track,
      tracks.length,
      art,
    );
    const key =
      old?.fileKey ||
      (manifest?.key || "local:mp3-zip") + ":extracted:" + track;
    const folder = prefix + output + "/";
    entries.push({
      track,
      total: tracks.length,
      key,
      source: t,
      from: old?.path || archive.path,
      to: folder + name,
      basic: folder + numbered,
      create: !old,
      size: old?.file.size || t.size,
      changes,
      fields,
    });
  }
  if (
    entries.some((e) =>
      book.files.some((f) =>
        f.key === e.key
          ? e.create
          : [e.to, e.basic].some((p) =>
              samePath(f.path?.toLowerCase(), p.toLowerCase()),
            ),
      ),
    )
  )
    return;
  return { path: archive.path, output, entries, reason: checked.reason };
}

export function healthStatus(b) {
  if (b.restricted) return "restricted";
  if (b.cardOnly) return "missing";
  if (b.tracks?.some((t) => t.status === "damaged")) return "damaged";
  if (
    b.matches?.length ||
    b.tracks?.some((t) => t.status === "header") ||
    b.archives.some((z) => z.subsetOnly)
  )
    return "repair";
  if (b.warnings.length || b.blocked) return "warning";
  return b.delivery ||
    b.archives.some((z) => z.exact && !z.unsafe) ||
    b.lower.length ||
    b.items.some((i) => i.from !== i.to || Object.keys(i.changes || {}).length)
    ? "optimize"
    : "ok";
}

export function validateReplacement(track, info) {
  const expected = track.expected;
  if (
    !["damaged", "unknown"].includes(track.status) ||
    info.status !== "ok" ||
    info.seconds + 0.15 < track.seconds ||
    (expected &&
      Math.abs(info.seconds - expected) > Math.max(1, expected * 0.002)) ||
    info.sampleRate < track.sampleRate ||
    info.channels < track.channels ||
    info.bitrate < track.bitrate
  )
    throw Error(
      "Проверьте целостность, длину и качество новой дорожки." +
        (expected ? " Ожидаемая длительность ≈ " + clock(expected) + "." : ""),
    );
}
