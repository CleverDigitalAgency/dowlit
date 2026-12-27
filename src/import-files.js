import { rememberImportedCopy } from "./import-originals.js";
// The importer only writes new files. Changes to files already in a library
// use the regular transactional rename/backup path via planFiling().
import {
  fileExtension,
  fileKind,
  isLibrarySystemPath,
  pathExists,
  previewRenames,
  renderNameTemplate,
  resolveFile,
  validateRelativePath,
  withLibraryLock,
  writeFileSafely,
} from "./local-files.js";
import { readMetadata } from "./metadata.js";
import { fingerprintFile, rememberImportOriginals } from "./file-identity.js";
import { prepareDownloadAudio } from "./download-tags.js";
import { bookFolder, displayTitle, fileChapter, numberedMp3 } from "./core.js";
import { mp3Meter } from "./mp3-quality.js";

const folded = (path) => path.normalize("NFC").toLowerCase();
const hidden = (path) =>
  isLibrarySystemPath(path) ||
  path.split("/").some((part) => part.startsWith("."));
const parent = (path) => path.slice(0, Math.max(path.lastIndexOf("/"), 0));
const order = new Intl.Collator("ru", { numeric: true });
const maxFiles = 50000;
// A reserved preset, not a filename template. An empty mask still means
// "keep the original names", including in preferences saved by older builds.
export const LIBRARY_MASK = "{library}";

export function validateFilingMask(mask) {
  if (!mask || mask === LIBRARY_MASK) return;
  if (hidden(mask))
    throw Error("Выберите обычную папку и имя без точки в начале.");
  renderNameTemplate(mask);
}

function describe(path) {
  const name = path.split("/").at(-1),
    extension = fileExtension(name);
  return {
    path,
    name,
    extension,
    kind: fileKind(extension),
    relativeDirectory: parent(path),
  };
}

async function fieldsFor(row, file) {
  const { fields, editable, warnings } = await readMetadata(file, {
    filename: row.name,
  });
  const stem = row.name.slice(0, -1 - row.extension.length);
  // Keep untagged chapters together when using the album preset.
  const album =
    row.kind === "audio" && row.relativeDirectory
      ? row.relativeDirectory.split("/").at(-1)
      : fields.title || row.title || stem;
  return {
    // The old masks use fallback values below. The library preset must
    // distinguish a real album from one synthesized from a track title.
    album: fields.album || row.title || "",
    editable: editable && !warnings?.length,
    fields: {
      ...fields,
      album: fields.album || row.title || album,
      track: fields.track || /^\d+/.exec(stem)?.[0],
    },
  };
}

// The identity check already reads the whole source in bounded blocks. Feed
// those same bytes to the MPEG parser, without an extra pass over a big book.
// Unknown or incomplete frames don't prevent a byte-for-byte import.
async function identifySource(row, file, signal) {
  let meter = row.extension === "mp3" ? mp3Meter(file.size) : null;
  const identity = await fingerprintFile(file, {
    signal,
    onChunk(chunk) {
      if (meter) {
        try {
          meter.push(chunk);
        } catch {
          meter = null;
        }
      }
    },
  });
  if (meter) {
    try {
      row.audioQuality = meter.result();
    } catch {}
  }
  return identity;
}

const discName = /^(?:cd|disc|disk|диск)[ ._-]*(\d{1,4})$/iu;
const unknown =
  /^(?:unknown(?: artist| album)?|various artists|без (?:автора|названия|альбома)|неизвестн(?:ый (?:автор|альбом|исполнитель)|ая книга)|разные исполнители|untitled)$/iu;
function meaningful(value) {
  const text = String(value ?? "").trim();
  return /[\p{L}\p{N}]/u.test(text) && !unknown.test(text) ? text : "";
}
function classify(row) {
  if (row.error || !["text", "audio"].includes(row.kind)) return;
  const fields = row.tags?.fields || {};
  const author =
    meaningful(fields.albumArtist) ||
    meaningful(fields.artist) ||
    meaningful(row.author);
  if (!author) return;
  let source = row.relativeDirectory ?? parent(row.path);
  const disc = discName.exec(source.split("/").at(-1));
  if (disc) source = parent(source);
  const part = Number(
    /^\d+/.exec(fields.track)?.[0] ??
      /^(?:(?:глава|часть|chapter|track|part)[ ._-]*)?(\d+)(?=[\s._—–-])/iu.exec(
        row.name,
      )?.[1],
  );
  let title =
    row.kind === "text"
      ? meaningful(fields.title || row.title)
      : meaningful(row.tags?.album ?? fields.album);
  if (!title && row.kind === "audio") {
    if (row.extension !== "mp3") title = meaningful(fields.title);
    else if (Number.isFinite(part)) {
      const folder = meaningful(source.split("/").at(-1));
      if (
        !/^(?:mp3(?:-\d+)?|audio|music|downloads?|desktop|inbox|аудио(?:книги)?|музыка|загрузки|входящие|\d+)$/iu.test(
          folder,
        ) &&
        folded(folder) !== folded(author)
      )
        title = folder;
    }
  }
  if (!title) return;
  const book = { title, authors: [author] };
  return {
    row,
    book,
    source,
    path: bookFolder(book, { destination: "folder" }),
    disc: Number(/^\d+/.exec(fields.disc)?.[0] || disc?.[1] || 1),
    part: Number.isSafeInteger(part) && part <= 999999 ? part : Infinity,
  };
}
function targetPlans(rows, keepDuplicates = false) {
  const groups = new Map(),
    destinations = new Map(),
    paths = new Map();
  for (const row of rows) {
    const info = classify(row);
    if (!info) continue;
    const key = JSON.stringify(
      [info.book.authors[0], info.book.title, info.source, row.extension].map(
        folded,
      ),
    );
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(info);
  }
  for (const group of groups.values()) {
    const { row, path, book } = group[0];
    const mp3 = row.extension === "mp3";
    const rate = row.audioQuality?.bitrate;
    // A VBR book or an edition with mixed rates belongs together.
    const format =
      mp3 &&
      rate &&
      group.every(
        ({ row }) =>
          row.audioQuality?.constant && row.audioQuality.bitrate === rate,
      )
        ? "mp3-" + rate
        : row.extension;
    const target = path + "/" + format;
    const dest = folded(target);
    // Two editions in distinct source folders must not become a single
    // playlist just because their album and author tags happen to match.
    if (destinations.has(dest)) {
      for (const previous of destinations.get(dest)) paths.delete(previous.row);
      destinations.set(dest, []);
      continue;
    }
    destinations.set(dest, group);
    group.sort(
      (a, b) =>
        a.disc - b.disc ||
        a.part - b.part ||
        order.compare(a.row.path, b.row.path),
    );
    const numbers = new Map();
    for (const { row } of group) {
      const key = keepDuplicates ? row : row.fingerprint || row;
      if (!numbers.has(key)) numbers.set(key, numbers.size + 1);
    }
    const count = numbers.size;
    const retain =
      group.every(
        (item) => item.disc === group[0].disc && Number.isFinite(item.part),
      ) && new Set(group.map((item) => item.part)).size === group.length;
    const offset = retain && group[0].part === 0 ? 1 : 0;
    const largest = retain ? group.at(-1).part + offset : count;
    const sourceTotal = group.reduce((prev, { row }) => {
      const stated = Number(/\/(\d+)$/.exec(row.tags?.fields?.track)?.[1]);
      return stated > prev && stated <= 65535 ? stated : prev;
    }, 0);
    const total = Math.max(count, largest, retain ? sourceTotal : 0);
    for (const { row, part } of group) {
      const index = numbers.get(keepDuplicates ? row : row.fingerprint || row);
      const track = retain ? part + offset : index;
      const chapter =
        mp3 &&
        fileChapter(book, {
          title: row.tags?.fields?.title,
          filename: row.name,
        });
      const name = mp3
        ? numberedMp3(track, total, chapter)
        : (count > 1
            ? String(track).padStart(Math.max(3, String(total).length), "0") +
              " — "
            : "") +
          displayTitle(book.title) +
          "." +
          row.extension;
      const tags =
        row.tags?.editable &&
        (mp3 || ["m4a", "m4b", "mp4"].includes(row.extension))
          ? {
              book,
              format,
              track,
              total,
              chapter: chapter || "",
              singleDisc: !retain,
            }
          : undefined;
      paths.set(row, { to: target + "/" + name, tags });
    }
  }
  return rows.map((row) => {
    const to = paths.get(row)?.to || row.path;
    return {
      id: row.id,
      from: row.path,
      to,
      changed: to !== row.path,
      sourceSize: row.size,
      sourceLastModified: row.lastModified,
      kept: !paths.has(row),
      tags: paths.get(row)?.tags,
    };
  });
}

function checkSource(row, file) {
  if (
    (row.size != null && row.size !== file.size) ||
    (row.lastModified != null && row.lastModified !== file.lastModified)
  )
    throw Error("Файл изменился. Выберите его заново.");
}

// The caller chooses which *new* entries may be moved. Never silently move
// anything unsupported, hidden or no longer identical to the indexed file.
export async function planFiling(root, rows, mask, { signal } = {}) {
  if (!mask) return [];
  validateFilingMask(mask);
  const files = [],
    skipped = [];
  for (const entry of rows) {
    signal?.throwIfAborted();
    const row = { ...entry, ...describe(entry.path) };
    if (row.kind === "other" || hidden(row.path)) continue;
    try {
      const file = await (await resolveFile(root, row.path)).getFile();
      checkSource(row, file);
      const fingerprint =
        mask === LIBRARY_MASK
          ? await identifySource(row, file, signal)
          : row.fingerprint && (await fingerprintFile(file, { signal }));
      if (!file.size || (row.fingerprint && fingerprint !== row.fingerprint))
        throw Error("Файл изменился после проверки.");
      files.push({
        ...row,
        size: file.size,
        lastModified: file.lastModified,
        tags: await fieldsFor(row, file),
      });
    } catch (error) {
      signal?.throwIfAborted();
      skipped.push({
        from: row.path,
        to: row.path,
        changed: false,
        conflict: error.message,
      });
    }
  }
  const plan =
    mask === LIBRARY_MASK
      ? targetPlans(files, true)
      : previewRenames(files, mask);
  for (const item of plan) {
    signal?.throwIfAborted();
    if (item.changed && !item.conflict) {
      try {
        if (await pathExists(root, item.to)) item.conflict = "Имя уже занято";
      } catch (error) {
        item.conflict = error.message;
      }
    }
  }
  return [...plan, ...skipped];
}

// A source is either a browser File from a picker or a dropped file/directory
// handle. Materialize the selection *before* writing, including when the user
// drops the library's parent folder. Do not import the library into itself.
export async function inspectSources(
  root,
  sources,
  { signal, onProgress } = {},
) {
  const files = [];
  let skipped = 0,
    visited = 0;
  async function walk(source, prefix = "", depth = 0, parent = null) {
    signal?.throwIfAborted();
    if (++visited > maxFiles * 2 || depth > 32)
      throw Error(
        "Слишком много вложенных папок или файлов. Выберите часть папки.",
      );
    const path = prefix + (source.webkitRelativePath || source.name);
    if (hidden(path)) {
      skipped++;
      return;
    }
    if (source.kind === "directory") {
      if (await root.isSameEntry?.(source)) {
        skipped++;
        return;
      }
      for await (const [, handle] of source.entries())
        await walk(handle, path + "/", depth + 1, source);
      return;
    }
    const row = describe(path);
    if (row.kind === "other") {
      skipped++;
      return;
    }
    if (files.length >= maxFiles)
      throw Error("За раз можно добавить до 50 000 файлов.");
    row.handle = source.kind === "file" ? source : null;
    row.parent = parent;
    try {
      onProgress?.({ count: files.length + 1, path });
      const file = row.handle ? await row.handle.getFile() : source;
      if (!file.size) throw Error("Пустой файл");
      row.file = file;
      row.size = file.size;
      row.lastModified = file.lastModified;
      row.fingerprint = await identifySource(row, file, signal);
      row.tags = await fieldsFor(row, file);
    } catch (error) {
      signal?.throwIfAborted();
      row.error = error.message;
    }
    files.push(row);
  }
  for (const source of sources) await walk(source);
  signal?.throwIfAborted();
  files.sort((a, b) => order.compare(a.path, b.path));
  return { files, skipped };
}

function reserve(path, taken, folders) {
  taken.add(folded(path));
  for (let dir = parent(path); dir; dir = parent(dir)) folders.add(folded(dir));
}

async function destination(root, wanted, taken, folders, signal) {
  for (let dir = parent(wanted); dir; dir = parent(dir)) {
    if (taken.has(folded(dir))) throw Error("Вместо папки уже есть файл");
  }
  const extension = fileExtension(wanted.split("/").at(-1));
  const stem = wanted.slice(0, -extension.length - 1);
  for (let n = 1; n <= 1000; n++) {
    signal?.throwIfAborted();
    const path =
      n === 1
        ? wanted
        : validateRelativePath(stem + " (" + n + ")." + extension);
    if (
      !taken.has(folded(path)) &&
      !folders.has(folded(path)) &&
      !(await pathExists(root, path))
    ) {
      reserve(path, taken, folders);
      return path;
    }
  }
  throw Error("Не удалось подобрать свободное имя");
}

// An inventory entry can go stale while a picker is open. Do not skip a new
// copy merely because an older matching path used to exist.
async function matchedPath(root, matches, signal) {
  for (const row of matches) {
    if (row.planned) return row.path;
    signal?.throwIfAborted();
    try {
      const file = await (await resolveFile(root, row.path)).getFile();
      if (file.size === row.size && file.lastModified === row.lastModified)
        return row.path;
      if ((await fingerprintFile(file, { signal })) === row.fingerprint)
        return row.path;
    } catch (error) {
      if (!["NotFoundError", "TypeMismatchError"].includes(error.name))
        throw error;
    }
  }
}

export async function planImport(
  root,
  rows,
  files,
  mask = LIBRARY_MASK,
  { signal, includeDuplicates = false, normalizeTags = false } = {},
) {
  validateFilingMask(mask);
  const taken = new Set(),
    folders = new Set(),
    known = new Map(),
    plan = [];
  for (const row of rows) {
    reserve(row.path, taken, folders);
    for (const signature of [row.fingerprint, row.originalFingerprint]) {
      if (!signature) continue;
      if (!known.has(signature)) known.set(signature, []);
      known.get(signature).push(row);
    }
  }
  const library =
    mask === LIBRARY_MASK ? targetPlans(files, includeDuplicates) : null;
  for (const [index, source] of files.entries()) {
    signal?.throwIfAborted();
    const item = { source, from: source.path };
    plan.push(item);
    if (source.error || !source.fingerprint) {
      item.conflict = source.error || "Не удалось проверить файл";
      continue;
    }
    try {
      const match = await matchedPath(
        root,
        known.get(source.fingerprint) || [],
        signal,
      );
      if (match && !includeDuplicates) {
        item.duplicate = match;
        continue;
      }
      if (match) item.sameAs = match;
      const proposal = library
        ? library[index]
        : mask
          ? previewRenames([source], mask)[0]
          : { to: source.path };
      if (proposal.conflict) throw Error(proposal.conflict);
      if (proposal.kept) item.kept = true;
      if (proposal.tags) {
        item.taggable = true;
        if (normalizeTags) item.tags = proposal.tags;
      }
      const wanted = validateRelativePath(proposal.to);
      item.to = await destination(root, wanted, taken, folders, signal);
      item.renamed = item.to !== wanted;
      known.set(source.fingerprint, [{ path: item.to, planned: true }]);
    } catch (error) {
      signal?.throwIfAborted();
      item.conflict = error.message;
    }
  }
  return plan;
}

export async function copyImports(
  root,
  plan,
  { signal, onProgress, rootId } = {},
) {
  const queue = plan
    .filter(
      (item) => item.to && !item.conflict && !item.duplicate && !item.skip,
    )
    .map(({ source, to, tags }) => ({ source: { ...source }, to, tags }));
  const retagged = new Map(),
    warnings = [];
  const copied = [],
    errors = [];
  await withLibraryLock(root, async () => {
    for (const [index, { source, to, tags }] of queue.entries()) {
      if (signal?.aborted) break;
      try {
        onProgress?.({ path: to, completed: index, total: queue.length });
        const file = source.handle
          ? await source.handle.getFile()
          : source.file;
        checkSource(source, file);
        if ((await fingerprintFile(file, { signal })) !== source.fingerprint)
          throw Error("Содержимое изменилось. Выберите файл заново.");
        const prepared =
          tags && (await prepareDownloadAudio(file, { ...tags, signal }));
        const copy = prepared?.blob || file;
        const tagged =
          prepared?.changed && (await fingerprintFile(copy, { signal }));
        await writeFileSafely(root, to, copy, {
          signal,
          overwrite: false,
          alreadyLocked: true,
        });
        if (tagged)
          retagged.set(to, {
            path: to,
            fingerprint: tagged,
            originalFingerprint: source.fingerprint,
          });
        if (prepared?.warning)
          warnings.push({ path: to, message: prepared.warning });
        copied.push(to);
        if (rootId) {
          try {
            await rememberImportedCopy({
              rootId,
              root,
              source,
              path: to,
              copyFingerprint: tagged || source.fingerprint,
              signal,
            });
          } catch (error) {
            warnings.push({
              path: to,
              message:
                "Не удалось связать копию с исходником. " + error.message,
            });
          }
        }
      } catch (error) {
        if (signal?.aborted) break;
        errors.push({ path: to, message: error.message });
      }
    }
    // The files are already committed. A failed metadata write must not
    // hide them from the caller or prevent the post-import rescan.
    if (rootId && retagged.size) {
      try {
        await rememberImportOriginals(
          rootId,
          Array.from(retagged.values(), (row) => [
            row.fingerprint,
            row.originalFingerprint,
          ]),
        );
      } catch (error) {
        warnings.push({
          message:
            "Копии сохранены, но при повторном импорте возможны дубликаты. " +
            error.message,
        });
      }
    }
  });
  return {
    copied,
    errors,
    cancelled: Boolean(signal?.aborted),
    ...(retagged.size ? { retagged } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
