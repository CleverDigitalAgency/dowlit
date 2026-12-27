import { openArchiveReader } from "./archive.js";
import { validateRelativePath } from "./local-files.js";
import { inspectMp3, inspectMp3Stream, prefixHash } from "./mp3-health.js";

const mp3 = (name) => /\.mp3$/i.test(name);

// A defect in both copies is a playback warning. An archive is redundant
// only if every entry (including ID3) maps to a distinct loose MP3, in full
// or as its exact prefix. Unknown data and weaker matches stay out.
export function redundantZip(z) {
  if (!z?.total || z.reserve || z.pairs?.length !== z.matched) return false;
  if (z.exact)
    return z.matched === z.total && (!z.unsafe || z.sameDefects === true);
  return !!(
    z.subsetOnly &&
    !z.unsafe &&
    z.truncated?.length &&
    z.matched + z.truncated.length === z.total
  );
}
const archives = new WeakMap();
let nextId = 0;
function archiveId(file) {
  if (!archives.has(file)) archives.set(file, ++nextId);
  return archives.get(file);
}

// Never rely on ZIP order, names, durations or bitrates as proof. Every byte
// of a shorter file must match a unique, healthy local track from byte zero.
// An incomplete comparison yields no cleanup proposal.
async function matchPrefixes(packed, loose, pairs, signal) {
  const used = new Set(pairs.map((item) => item.path));
  const exact = new Set(pairs.map((item) => item.entry));
  const matches = [];
  let budget = 256;
  for (const part of packed) {
    if (exact.has(part.entry)) continue;
    if (part.frames < 3 || (part.status !== "ok" && !part.truncated)) return [];
    let found;
    for (const row of loose) {
      if (
        row.file.size <= part.size ||
        row.seconds <= part.seconds ||
        row.offset !== part.offset ||
        row.sampleRate !== part.sampleRate ||
        row.channels !== part.channels
      )
        continue;
      // Bound work for unrelated editions with hundreds of short tracks.
      if (--budget < 0) return [];
      if ((await prefixHash(row.file, part.size, signal)) !== part.hash)
        continue;
      if (found || used.has(row.path)) return [];
      found = row;
    }
    if (!found) return [];
    used.add(found.path);
    matches.push({
      entry: part.entry,
      path: found.path,
      at: part.seconds,
      seconds: found.seconds,
    });
  }
  return matches;
}

function byHash(entries) {
  const map = new Map();
  for (const entry of entries)
    map.set(entry.hash, map.has(entry.hash) ? null : entry);
  return map;
}

// Explicit, reversible isolation only. Different ID3 tags may be valuable.
// For lower bitrates require a complete numeric sequence on both sides,
// matching durations, healthy frames and no higher-quality channel or rate.
function reserveKind(packed, loose) {
  if (
    packed.length !== loose.length ||
    [...packed, ...loose].some((t) => t.status !== "ok" || !t.audio)
  )
    return;
  const hashes = new Set(loose.map((t) => t.audio));
  if (
    hashes.size === loose.length &&
    packed.every((t) => hashes.delete(t.audio))
  )
    return "tags";
  const sort = (rows) =>
    rows
      .map((t) => ({
        ...t,
        n: Number(
          /^(\d+)(?=[^\d]|$)/.exec((t.entry || t.path).split("/").at(-1))?.[1],
        ),
      }))
      .sort((a, b) => a.n - b.n);
  const a = sort(packed),
    b = sort(loose);
  if (
    [a, b].some(
      (set) =>
        ![0, 1].includes(set[0].n) || set.some((t, i) => t.n !== set[0].n + i),
    )
  )
    return;
  if (
    a.every(
      (t, i) =>
        Math.abs(t.seconds - b[i].seconds) <= 0.15 &&
        b[i].bitrate >= t.bitrate + 2 &&
        b[i].sampleRate >= t.sampleRate &&
        b[i].channels >= t.channels,
    )
  )
    return "lower";
}

// Cache only for the current folder's preview. A destructive action must
// reopen the files and call compareZip without a cache.
export async function compareZip(
  archiveFile,
  tracks,
  { signal, onProgress = () => {}, cache } = {},
) {
  let total = 0,
    unsafe = false,
    truncated = [];
  const result = (reason, pairs = [], exact = false) => ({
    exact,
    unsafe,
    truncated,
    subsetOnly: truncated.length > 0,
    matched: pairs.length,
    total,
    reason,
    pairs,
  });
  try {
    signal?.throwIfAborted();
    const reader = await openArchiveReader(archiveFile, { signal, bulk: true });
    total = reader.entries.filter((item) => mp3(item.name)).length;
    if (!total) return result("В архиве нет дорожек MP3.");
    if (!tracks.length) return result("Рядом с архивом нет отдельных MP3.");
    const paths = new Set();
    for (const { path } of tracks) {
      const key = validateRelativePath(path).normalize("NFC").toLowerCase();
      if (!mp3(key) || paths.has(key))
        return result("Не удалось однозначно определить отдельные MP3.");
      paths.add(key);
    }

    const packed = [],
      loose = [];
    for (const item of reader.entries) {
      // An enclosure always prevents cleanup. Check its CRC as well so a
      // damaged ZIP is reported as such, without extracting it to disk.
      if (!mp3(item.name)) {
        await reader.read(item.name, () => {}, { signal });
        await onProgress(item.size);
        continue;
      }
      const key = cache && JSON.stringify([archiveId(archiveFile), item.name]);
      let info = cache?.get(key);
      if (!info) {
        info = await inspectMp3Stream(
          item.size,
          (write) => reader.read(item.name, write, { signal }),
          { signal, onProgress },
        );
        signal?.throwIfAborted();
        cache?.set(key, info);
      }
      packed.push({ entry: item.name, size: item.size, ...info });
    }
    for (const { path, file } of tracks) {
      const info = await inspectMp3(file, { signal, onProgress, cache });
      loose.push({ path, file, ...info });
    }
    unsafe = loose.some((item) => item.status !== "ok");
    signal?.throwIfAborted();
    const direct = byHash(loose),
      archived = byHash(packed);
    const pairs = [];
    const audio = new Set(loose.map((item) => item.audio));
    let ambiguous = false,
      differentTags = false;
    for (const { hash, entry, audio: stream } of packed) {
      const track = direct.get(hash);
      if (!archived.get(hash) || track === null) ambiguous = true;
      else if (track) pairs.push({ entry, path: track.path });
      else if (stream && audio.has(stream)) differentTags = true;
    }
    if (reader.entries.length !== total)
      return result("В ZIP есть дополнительные файлы. Сохраните архив.", pairs);
    if (ambiguous)
      return result(
        "В комплекте есть повторяющиеся дорожки. Сверьте их вручную.",
        pairs,
      );
    if (!unsafe && pairs.length !== total) {
      const reserve = reserveKind(packed, loose);
      if (reserve)
        return {
          ...result(
            reserve === "tags"
              ? "Звук идентичен, теги ID3 различаются."
              : "Дорожки в ZIP имеют меньший битрейт. Сверьте издание.",
            pairs,
          ),
          reserve,
        };
    }
    if (differentTags)
      return result("Есть одинаковые аудиоданные с разными тегами ID3.", pairs);
    if (total !== tracks.length)
      return result("Количество дорожек в ZIP и в папке различается.", pairs);
    if (pairs.length !== total) {
      if (!unsafe) {
        truncated = await matchPrefixes(packed, loose, pairs, signal);
        if (truncated.length)
          return result(
            "В ZIP обрезаны дорожки · " +
              truncated.length +
              ". Полные MP3 уже в папке.",
            pairs,
          );
      }
      return result("Содержимое дорожек в ZIP и в папке различается.", pairs);
    }
    if (unsafe) {
      if (!loose.every((t) => ["ok", "header", "damaged"].includes(t.status)))
        return result(
          "Не все файлы распознаны как MP3. ZIP сохранится.",
          pairs,
          true,
        );
      return {
        ...result(
          "В ZIP те же MP3 с теми же дефектами. Все файлы совпадают побайтно.",
          pairs,
          true,
        ),
        sameDefects: true,
      };
    }
    return result("Все дорожки совпадают побайтно, включая теги.", pairs, true);
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.name === "AbortError") throw error;
    return result(error.message || "Не удалось проверить ZIP.");
  }
}
