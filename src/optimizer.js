// Pure review phase. Group by the owning manifest or the local edition,
// never by author/title alone. A selection may include only one visible track.
import {
  resolveFile,
  validateRelativePath,
  pathExists,
} from "./local-files.js";
import { snapshotSize } from "./optimizer-snapshot.js";
import { compareZip, redundantZip } from "./optimizer-zip.js";
import { planNames } from "./optimizer-names.js";
import {
  inspectTracks,
  deliveryPlan,
  healthStatus,
} from "./optimizer-health.js";
import { matchManifest } from "./optimizer-links.js";
import { pathIndex, samePath } from "./manifest-paths.js";
import { mp3Meter } from "./mp3-quality.js";

export const parentOf = (path) => path.split("/").slice(0, -1).join("/");
const nameOf = (p) => p.split("/").at(-1);
const join = (base, p) => (base ? base + "/" + p : p);
const norm = (p) => p.normalize("NFC");
export const fold = (p) => norm(p).toLowerCase();
const isMp3 = (p) => /\.mp3$/i.test(p);
const isZip = (p) => /\.zip$/i.test(p);
const audio = (p) => /\.(mp3|m4b|m4a|mp4)$/i.test(p);
const dir = (p) => nameOf(parentOf(p));
const ignored = (p) => p.split("/").some((s) => s.startsWith("."));
export const defaults = {
  zip: true,
  extract: true,
  lower: false,
  names: true,
  folders: false,
  numbers: true,
  tags: true,
  credits: true,
  cover: true,
  compact: true,
  relink: true,
  permanent: true,
};
export function groupLibrary(rows, books = [], selection = null) {
  const owners = new Map();
  for (const b of books) for (const p of b.paths) owners.set(p, b);
  const groups = new Map(),
    loose = new Map();
  for (const row of rows) {
    if (ignored(row.path)) continue;
    const b = owners.get(row.path);
    const managed = row.manifestBase != null;
    const base = managed ? row.manifestBase : parentOf(row.path);
    const key = managed
      ? "manifest:" + base
      : b?.kind !== "file" && b
        ? "edition:" + b.key
        : "path:" + row.path;
    if (!groups.has(key))
      groups.set(key, {
        base,
        key,
        managed,
        title: row.title || b?.title || nameOf(base) || row.name,
        author: row.author || b?.author,
        narrator: row.narrator || b?.narrator,
        rows: [],
      });
    const group = groups.get(key);
    group.rows.push(row);
    if (!managed && isMp3(row.path)) {
      if (!loose.has(base)) loose.set(base, new Set());
      loose.get(base).add(group);
    }
  }
  for (const [key, g] of groups) {
    if (g.managed || g.rows.length !== 1 || loose.get(g.base)?.size !== 1)
      continue;
    const p = g.rows[0].path;
    if (!isZip(p) && !/(^|\/)cover\.jpg$/i.test(p)) continue;
    const target = [...loose.get(g.base)][0];
    target.rows.push(...g.rows);
    groups.delete(key);
  }
  return [...groups.values()].filter(
    (g) =>
      g.rows.some(
        (r) =>
          audio(r.path) ||
          isZip(r.path) ||
          r.kind === "text" ||
          r.kind === "archive" ||
          g.managed,
      ) &&
      (!selection || g.rows.some((r) => selection.has(r.path))),
  );
}
export function busyBooks(jobs, rootId) {
  return new Set(
    jobs
      .filter(
        (j) =>
          j.folderRootId === rootId &&
          (!["completed", "failed", "restricted", "cancelled"].includes(
            j.status,
          ) ||
            ["pending", "processing"].includes(j.postprocess?.status)),
      )
      .map((j) => String(j.bookId)),
  );
}
const byName = (a, b) => a.path.localeCompare(b.path, "ru", { numeric: true });
async function measured(row, signal) {
  const meter = mp3Meter(row.file.size);
  for (let offset = 0; offset < row.file.size; offset += 4 * 1024 * 1024) {
    signal?.throwIfAborted();
    meter.push(
      new Uint8Array(
        await row.file.slice(offset, offset + 4 * 1024 * 1024).arrayBuffer(),
      ),
    );
  }
  return meter.result();
}
// Lower bitrate is never proof of identity. Only offer reversible isolation of
// another complete numbered tier of this exact edition, with opt-in review.
export async function lowerTracks(sets, signal) {
  const tiers = [...sets.values()].filter((a) =>
    /^mp3-\d+$/i.test(dir(a[0].path)),
  );
  if (tiers.length < 2) return [];
  const ordered = tiers.sort(
    (a, b) => Number(dir(b[0].path).slice(4)) - Number(dir(a[0].path).slice(4)),
  );
  const high = ordered[0].slice().sort(byName),
    lower = [];
  const number = (r) => /^(\d+)(?:[ ._-]|$)/.exec(nameOf(r.path))?.[1];
  const measuredHigh = [];
  for (const candidate of ordered.slice(1)) {
    if (candidate.length !== high.length) continue;
    const low = candidate.slice().sort(byName);
    let safe = true;
    for (let i = 0; i < high.length; i++) {
      if (
        Number(number(high[i])) !== i + 1 ||
        Number(number(low[i])) !== i + 1
      ) {
        safe = false;
        break;
      }
      const a = (measuredHigh[i] ??= await measured(high[i], signal)),
        b = await measured(low[i], signal);
      if (
        a.bitrate <= b.bitrate ||
        a.channels < b.channels ||
        a.sampleRate < b.sampleRate ||
        Math.abs(a.seconds - b.seconds) > 1
      ) {
        safe = false;
        break;
      }
    }
    if (safe) lower.push(...low.map((r) => r.path));
  }
  return lower;
}

export async function openGroup(root, g, signal) {
  const list = g.rows.slice();
  if (g.managed) list.push({ path: join(g.base, "book.json") });
  const files = [];
  for (const row of list) {
    signal?.throwIfAborted();
    const path = validateRelativePath(row.path);
    const handle = await resolveFile(root, path),
      file = await handle.getFile();
    if (
      row.size != null &&
      (file.size !== row.size || file.lastModified !== row.lastModified)
    )
      throw Error("Состав папки изменился. Обновите список файлов.");
    files.push({ path, file, handle, localId: row.localId });
  }
  return files;
}
export function signature(files) {
  return JSON.stringify(
    files
      .map(({ path, file, localId }) => [
        path,
        file.size,
        file.lastModified,
        localId,
      ])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}
export function trackSets(files) {
  const sets = new Map();
  for (const row of files.filter((r) => isMp3(r.path))) {
    const dir = parentOf(row.path);
    if (!sets.has(dir)) sets.set(dir, []);
    sets.get(dir).push(row);
  }
  return sets;
}
export function leadingSets(sets, lower) {
  const excluded = new Set(lower);
  return new Map(
    [...sets].filter(
      ([, tracks]) => !tracks.every((t) => excluded.has(t.path)),
    ),
  );
}
export async function reviewBook(
  g,
  files,
  {
    signal,
    progress,
    links = [],
    busy = new Set(),
    restricted = new Set(),
    zipCheck = compareZip,
  } = {},
) {
  signal?.throwIfAborted();
  const warnings = [],
    archives = [],
    unlinked = [];
  const side = files.find((f) => nameOf(f.path) === "book.json");
  let book = {
    title: g.title,
    authors: g.author ? [g.author] : [],
    narrators: g.narrator ? [g.narrator] : [],
    files: [],
  };
  if (side) {
    if (side.file.size > 8 * 1024 * 1024)
      throw Error("Слишком большой book.json");
    const data = JSON.parse(await side.file.text());
    if (
      !data.title ||
      !Array.isArray(data.files) ||
      !data.id ||
      data.schemaVersion !== 1
    )
      throw Error("Неизвестный формат book.json. Изменения пропущены.");
    book = data;
  }
  if (busy.has(String(book.id)))
    throw Error("У книги есть незавершённые загрузки.");
  const records = links.filter((r) => String(r.bookId) === String(book.id));
  if (new Set(records.map((r) => r.accountId)).size > 1)
    throw Error("У книги несколько аккаунтов. Сверьте папку.");
  const byPath = pathIndex(book.files.filter((f) => !f.fragment));
  const linked = pathIndex(records, (r) => r.localPath);
  for (const row of files) {
    const f = byPath.get(row.path),
      record = linked.get(row.path);
    if (
      f === null ||
      record === null ||
      (f && record?.fileKey && record.fileKey !== f.key)
    )
      throw Error("Неоднозначная привязка файла · " + row.path);
    row.fileKey = record?.fileKey || f?.key;
  }
  const cardOnly =
    !!side &&
    !files.some(
      (r) => r !== side && !samePath(r.path, join(g.base, "cover.jpg")),
    );
  const onlyOnline = cardOnly && restricted.has(String(book.id));
  if (cardOnly)
    warnings.push(
      onlyOnline
        ? "Скачивание недоступно на ЛитРес. Можно добавить свою копию."
        : "Есть только карточка и обложка.",
    );
  const sets = trackSets(files),
    cache = new Map();
  const {
    tracks,
    alternatives,
    notes: issues,
    infoNotes,
  } = await inspectTracks(files, sets, { signal, progress, cache });
  const bad = tracks.some((t) => t.status !== "ok");
  // Known gaps affect playback, not the order of tracks or readable tags.
  // Keep these notices distinct from ambiguous paths and unsupported files.
  const audioNotes = [...issues];
  let lower = [];
  if (side && sets.size > 1 && !bad)
    try {
      lower = await lowerTracks(sets, signal);
    } catch (e) {
      signal?.throwIfAborted();
      warnings.push(e.message);
    }
  let delivery;
  for (const archive of files.filter(
    (r) =>
      isZip(r.path) &&
      (!side || /\.mp3\.zip$/i.test(r.path) || dir(r.path) === "mp3-zip"),
  )) {
    let best;
    for (const [directory, tracks] of sets) {
      const result = await zipCheck(archive.file, tracks, {
        signal,
        onProgress: progress,
        cache,
      });
      if (
        !best ||
        result.exact ||
        (!best.subsetOnly &&
          !best.reserve &&
          (result.subsetOnly ||
            result.reserve ||
            result.matched > best.matched))
      )
        best = {
          ...result,
          directory,
          path: archive.path,
          size: archive.file.size,
        };
      if (result.exact) break;
    }
    if (!best) {
      const result = await zipCheck(archive.file, [], {
        signal,
        onProgress: progress,
        cache,
      });
      if (
        !result.total &&
        !/\.mp3\.zip$/i.test(archive.path) &&
        dir(archive.path) !== "mp3-zip"
      )
        continue;
      best = { ...result, path: archive.path, size: archive.file.size };
    }
    if (bad) best.unsafe = true;
    archives.push(best);
  }

  if (
    archives.length === 1 &&
    !bad &&
    !archives[0].exact &&
    !archives[0].reserve &&
    !archives[0].subsetOnly
  ) {
    delivery = await deliveryPlan(
      { ...book, base: g.base },
      archives[0],
      files,
      leadingSets(sets, lower),
      { signal },
    );
    if (sets.size > 1 && lower.length)
      warnings.push(
        "В папке несколько комплектов MP3. Проверьте отдельные дорожки меньшего битрейта и уберите их в резерв отдельным шагом.",
      );
    if (delivery) {
      archives[0].reason = delivery.reason;
      if (sets.size)
        warnings.push(
          "В ZIP выше битрейт. Проверьте соответствие издания перед заменой.",
        );
    }
  }
  for (const z of archives) {
    if (!z.exact && z.path !== delivery?.path) {
      const notes = z.subsetOnly && !z.unsafe ? audioNotes : warnings;
      notes.push(z.reason + " Совпало " + z.matched + " из " + z.total + ".");
    }
    if (z.unsafe && z.exact && !redundantZip(z)) warnings.push(z.reason);
  }
  const matches = side
    ? matchManifest({ ...book, base: g.base }, files, archives)
    : [];
  const autoRelink =
    !!matches.length &&
    !bad &&
    archives.length === 1 &&
    archives[0].exact &&
    !archives[0].unsafe;
  if (matches.length)
    (autoRelink ? infoNotes : warnings).unshift(
      "Можно восстановить пути в book.json · " + matches.length + ".",
    );
  const resolved = {
    ...book,
    base: g.base,
    files: book.files.map((f) => {
      const m = matches.find((x) => x.key === f.key);
      return m ? { ...f, path: m.to } : f;
    }),
  };
  const repaired = pathIndex(resolved.files.filter((f) => !f.fragment));
  for (const row of files) {
    const entry = repaired.get(row.path);
    if (entry) row.fileKey = entry.key;
    if (
      side &&
      row !== side &&
      !entry &&
      !samePath(row.path, join(g.base, "cover.jpg"))
    )
      unlinked.push(row.path);
  }
  if (unlinked.length)
    warnings.unshift(
      "В book.json нет путей к файлам · " +
        unlinked.length +
        ". Сначала проверьте привязки.",
    );
  const headers = tracks.filter((t) => t.status === "header");
  const planned = await planNames(
    resolved,
    files.map((row) => {
      const h = headers.find((t) => t.path === row.path);
      return h ? { ...row, file: row.file.slice(h.offset) } : row;
    }),
    { signal },
  );
  const source = new Map(files.map((r) => [r.path, r]));
  const items = planned.items.map((item) => {
    const r = source.get(item.from);
    if (!r) throw Error("Неизвестный путь в плане");
    let to = item.to;
    // Non-managed editions can share their directory with unrelated books.
    if (!side) to = join(parentOf(item.from), nameOf(to));
    if (fold(item.from) === fold(to)) to = item.from;
    return {
      ...item,
      to,
      size: r.file.size,
      localId: r.localId,
      fileKey: r.fileKey,
    };
  });
  if (
    items.length !== files.length ||
    new Set(items.map((i) => i.from)).size !== files.length
  )
    throw Error("План не покрывает все файлы книги.");
  // Capture estimates while the original File objects are still available.
  // An unsupported layout keeps a full backup. Never infer it from a suffix.
  for (const i of items) {
    if (!i.reason && audio(i.from) && Object.keys(i.changes).length) {
      signal?.throwIfAborted();
      i.snapshotBytes = await snapshotSize(source.get(i.from).file, i.from, {
        signal,
      });
    }
  }
  const notes = [
    ...new Set([
      ...warnings,
      ...audioNotes,
      ...planned.warnings,
      ...items.map((i) => i.reason).filter(Boolean),
    ]),
  ];
  const report = {
    canNormalizeAudio:
      audioNotes.length > 0 &&
      !warnings.length &&
      !planned.warnings.length &&
      !matches.length &&
      !delivery &&
      !items.some((i) => i.reason) &&
      tracks.every((t) => ["ok", "damaged", "header"].includes(t.status)),
    tracks,
    alternatives,
    infoNotes,
    autoRelink,
    delivery,
    matches,
    cardOnly,
    restricted: onlyOnline,
    copyFormats: cardOnly
      ? book.files
          .filter(
            (f) =>
              !f.fragment &&
              ["pdf", "epub"].includes(f.format) &&
              !records.some(
                (r) => r.format === f.format || samePath(r.localPath, f.path),
              ),
          )
          .map((f) => f.format)
      : [],
    key: g.key,
    author: g.author,
    narrator: g.narrator,
    base: g.base,
    title: String(book.title),
    bookId: book.id,
    signature: signature(files),
    managed: !!side,
    items,
    archives,
    lower,
    warnings: notes,
    blocked: !!unlinked.length,
  };
  report.health = healthStatus(report);
  return report;
}
function selectedTags(i, options) {
  const changes = {};
  for (const [field, v] of Object.entries(i.changes || {})) {
    const key =
      field === "cover"
        ? "cover"
        : ["track", "disc"].includes(field)
          ? "numbers"
          : ["artist", "albumArtist", "narrator"].includes(field)
            ? "credits"
            : "tags";
    if (options[key]) changes[field] = v;
  }
  return changes;
}
export function safeForBatch(b) {
  return (
    !b.blocked &&
    !b.cardOnly &&
    (!b.matches?.length || b.autoRelink === true) &&
    (b.canNormalizeAudio === true ||
      (!b.warnings.length && !b.tracks?.some((t) => t.status !== "ok")))
  );
}

export function actionsFor(review, options) {
  const edits = [],
    remove = [];
  if (review.blocked) return { edits, remove };
  const sideItem = review.items.find((i) => nameOf(i.from) === "book.json");
  const sideBytesForAction = sideItem?.size || 0;
  const none = { edits, remove };
  if (review.cardOnly) {
    if (!options.copy || !review.localCopy || !sideItem) return none;
    const item = {
      ...review.localCopy,
      from: sideItem.from,
      create: true,
      copy: true,
      changes: {},
    };
    return { edits: [item], remove, sideBytes: sideBytesForAction };
  }
  const relink = !!review.matches?.length;
  if (relink && (!review.autoRelink || !options.relink || !sideItem)) {
    if (options.relink && sideItem)
      edits.push({ ...sideItem, to: sideItem.from, changes: {}, relink: true });
    return { edits, remove };
  }
  const affected = new Map(
    (review.tracks || [])
      .filter((t) => t.status !== "ok")
      .map((t) => [t.path, t]),
  );
  if (
    affected.size &&
    (!review.canNormalizeAudio || options.replace || options.repair)
  ) {
    if (options.replace && review.replacement) {
      const item = review.items.find((i) => i.from === review.replacement.path);
      if (item)
        edits.push({
          ...item,
          to: item.from,
          changes: {},
          replace: review.replacement,
        });
    } else if (options.repair)
      for (const h of review.tracks.filter(
        (t) =>
          t.status === "header" &&
          (!review.headerPath || review.headerPath === t.path),
      )) {
        const item = review.items.find((i) => i.from === h.path);
        if (item && !item.reason && Object.keys(item.changes).length)
          edits.push({ ...item, to: item.from, repair: h });
      }
    return { edits, remove, sideBytes: edits.length ? sideBytesForAction : 0 };
  }
  if (affected.size && options.subset) return none;
  if (review.delivery && options.extract && !affected.size) {
    const archive = review.items.find((i) => i.from === review.delivery.path);
    for (const item of review.delivery.entries)
      edits.push({
        ...item,
        to: options.names ? item.to : item.basic,
        changes: selectedTags(item, options),
        extract: true,
      });
    remove.push({ ...archive, delivery: true, permanent: false });
    return { edits, remove, sideBytes: sideBytesForAction };
  }
  if (options.subset) {
    const z = review.archives.find(
      (a) =>
        (a.subsetOnly || a.reserve) &&
        !a.unsafe &&
        (!review.subsetPath || a.path === review.subsetPath),
    );
    if (z)
      remove.push({
        ...review.items.find((i) => i.from === z.path),
        archive: z,
        permanent: false,
      });
    return { edits, remove };
  }
  for (const i of review.items) {
    const z = review.archives.find(
      (a) =>
        a.path === i.from &&
        redundantZip(a) &&
        ((!a.unsafe && a.exact) || review.canNormalizeAudio),
    );
    if (
      (z && options.zip) ||
      (!review.canNormalizeAudio &&
        review.lower.includes(i.from) &&
        options.lower)
    ) {
      remove.push({ ...i, archive: z, permanent: !!(z && options.permanent) });
      continue;
    }
    const track = affected.get(i.from);
    const header = track?.status === "header";
    const changes = header && !options.tags ? {} : selectedTags(i, options);
    const target = join(
      options.folders ? parentOf(i.to) : parentOf(i.from),
      options.names ? nameOf(i.to) : nameOf(i.from),
    );
    const to = fold(target) === fold(i.from) ? i.from : target;
    const retag = !!Object.keys(changes).length;
    const side = sideItem === i;
    if (i.from !== to || retag || (side && relink)) {
      const patch = { ...i, to, changes };
      if (side && relink) patch.relink = true;
      if (retag && header) patch.repair = track;
      if (retag && track?.status === "damaged") patch.verifyAudio = true;
      if (!side && options.compact && !patch.repair) {
        if (!retag) patch.reference = true;
        else if (
          Number.isSafeInteger(i.snapshotBytes) &&
          i.snapshotBytes > 0 &&
          i.snapshotBytes < i.size
        )
          patch.compact = true;
      }
      edits.push(patch);
    }
  }
  // A tag rewrite can also change the size recorded in the manifest.
  const side =
    edits.length && review.items.find((i) => /(^|\/)book\.json$/.test(i.from));
  const sideBytes =
    side && !edits.some((i) => i.from === side.from) ? side.size : 0;
  return { edits, remove, sideBytes, compact: !!options.compact };
}
// The extension cannot query free space on the external volume. Budget
// independently of any future ZIP deletion, with room for a simultaneous
// replacement, artwork and allocation rounding on common external disks.
const allocation = 128 * 1024;
const rounded = (n) => Math.ceil(n / allocation) * allocation;
export function summarize(plans) {
  let saved = 0,
    backup = 0,
    max = 0,
    files = 0,
    permanent = 0,
    growth = 0,
    compactCount = 0;
  for (const { edits, remove, sideBytes, compact } of plans) {
    if (sideBytes) {
      backup += compact ? rounded(sideBytes) : sideBytes;
      files++;
      max = Math.max(max, sideBytes);
    }
    for (const item of [...edits, ...remove]) {
      files++;
      if (item.permanent) {
        saved += item.size;
        permanent++;
        continue;
      }
      const output = item.source?.size || item.size;
      const tags = !!Object.keys(item.changes || {}).length;
      // A non-trailing moov may be replaced by a free atom and a new moov.
      const extra = tags
        ? rounded(
            16384 +
              (item.changes.cover ? 262144 : 0) +
              (/\.m4[ab]$|\.mp4$/i.test(item.from)
                ? item.snapshotBytes || 0
                : 0),
          )
        : 0;
      growth +=
        extra + (item.create ? output : Math.max(0, output - item.size));
      max = Math.max(max, item.size, output + extra);
      if (item.compact || item.reference) compactCount++;
      if (item.create || item.reference) continue;
      const cost = item.compact ? item.snapshotBytes : item.size;
      backup += compact ? rounded(cost) : cost;
    }
  }
  return {
    saved,
    backup,
    max,
    working: max,
    files,
    permanent,
    growth,
    compactCount,
    required: backup + growth + max,
  };
}
export function fitBooks(reviews, options, limit) {
  const picked = [];
  let used = 0,
    largest = 0;
  for (const review of reviews) {
    if (!safeForBatch(review)) continue;
    const s = summarize([actionsFor(review, options)]);
    const peak = Math.max(largest, s.max);
    if (!s.files || used + s.backup + s.growth + peak > limit) continue;
    used += s.backup + s.growth;
    largest = peak;
    picked.push(review.key);
  }
  return picked;
}
export async function conflicts(root, plans) {
  const taken = new Set();
  for (const { edits } of plans)
    for (const item of edits) {
      validateRelativePath(item.from);
      validateRelativePath(item.to);
      if (
        taken.has(fold(item.to)) ||
        (item.to !== item.from && (await pathExists(root, item.to)))
      )
        throw Error("Путь уже занят · " + item.to);
      taken.add(fold(item.to));
    }
}
