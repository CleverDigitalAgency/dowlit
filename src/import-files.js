// The importer only writes new files. Changes to files already in a library
// use the regular transactional rename/backup path via planFiling().
import {
  fileExtension,
  fileKind,
  pathExists,
  previewRenames,
  renderNameTemplate,
  resolveFile,
  validateRelativePath,
  withLibraryLock,
  writeFileSafely,
} from "./local-files.js";
import { readMetadata } from "./metadata.js";
import { fingerprintFile } from "./file-identity.js";

const folded = (path) => path.normalize("NFC").toLowerCase();
const hidden = (path) => path.split("/").some((part) => part.startsWith("."));
const parent = (path) => path.slice(0, Math.max(path.lastIndexOf("/"), 0));
const order = new Intl.Collator("ru", { numeric: true });
const maxFiles = 50000;

export function validateFilingMask(mask) {
  if (!mask) return;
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
  const { fields } = await readMetadata(file, { filename: row.name });
  const stem = row.name.slice(0, -1 - row.extension.length);
  // Keep untagged chapters together when using the album preset.
  const album =
    row.kind === "audio" && row.relativeDirectory
      ? row.relativeDirectory.split("/").at(-1)
      : fields.title || row.title || stem;
  return {
    fields: {
      ...fields,
      album: fields.album || row.title || album,
      track: fields.track || /^\d+/.exec(stem)?.[0],
    },
  };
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
      if (
        !file.size ||
        (row.fingerprint &&
          (await fingerprintFile(file, { signal })) !== row.fingerprint)
      )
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
  const plan = previewRenames(files, mask);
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
  async function walk(source, prefix = "", depth = 0) {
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
        await walk(handle, path + "/", depth + 1);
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
    try {
      onProgress?.({ count: files.length + 1, path });
      const file = row.handle ? await row.handle.getFile() : source;
      if (!file.size) throw Error("Пустой файл");
      row.file = file;
      row.size = file.size;
      row.lastModified = file.lastModified;
      row.fingerprint = await fingerprintFile(file, { signal });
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
  mask = "",
  { signal, includeDuplicates = false } = {},
) {
  validateFilingMask(mask);
  const taken = new Set(),
    folders = new Set(),
    known = new Map(),
    plan = [];
  for (const row of rows) {
    reserve(row.path, taken, folders);
    if (row.fingerprint) {
      if (!known.has(row.fingerprint)) known.set(row.fingerprint, []);
      known.get(row.fingerprint).push(row);
    }
  }
  for (const source of files) {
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
      const proposal = mask
        ? previewRenames([source], mask)[0]
        : { to: source.path };
      if (proposal.conflict) throw Error(proposal.conflict);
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

export async function copyImports(root, plan, { signal, onProgress } = {}) {
  const queue = plan
    .filter(
      (item) => item.to && !item.conflict && !item.duplicate && !item.skip,
    )
    .map(({ source, to }) => ({ source: { ...source }, to }));
  const copied = [],
    errors = [];
  await withLibraryLock(root, async () => {
    for (const [index, { source, to }] of queue.entries()) {
      if (signal?.aborted) break;
      try {
        onProgress?.({ path: to, completed: index, total: queue.length });
        const file = source.handle
          ? await source.handle.getFile()
          : source.file;
        checkSource(source, file);
        if ((await fingerprintFile(file, { signal })) !== source.fingerprint)
          throw Error("Содержимое изменилось. Выберите файл заново.");
        await writeFileSafely(root, to, file, {
          signal,
          overwrite: false,
          alreadyLocked: true,
        });
        copied.push(to);
      } catch (error) {
        if (signal?.aborted) break;
        errors.push({ path: to, message: error.message });
      }
    }
  });
  return { copied, errors, cancelled: Boolean(signal?.aborted) };
}
