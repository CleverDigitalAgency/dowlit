// An exported receipt is evidence of a completed edit, never a runnable plan.
// Reconstruct every object explicitly. Device keys, localIds and download
// patches are not portable. Current links are resolved from restored records.
import {
  validateRelativePath,
  fileExtension,
  fileKind,
  pathExists,
  resolveFile,
  isLibrarySystemPath,
} from "./local-files.js";
import { readCatalog } from "./portable-store.js";
import { readSnapshot } from "./portable-snapshot.js";
import { manifest } from "./cleanup-history.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const id = /^[1-9]\d{0,18}$/;
const fingerprint = /^d1:(?:0|[1-9]\d{0,15}):[a-f0-9]{64}$/;
const isManifest = (path) => /(^|\/)book\.json$/.test(path);
const normalized = (path) => path.normalize("NFC").toLowerCase();
const matches = (pattern, value) =>
  typeof value === "string" && pattern.test(value);
function check(ok) {
  if (!ok)
    throw Error(
      "Не удалось подтвердить журнал оптимизации. Проверьте папку библиотеки.",
    );
}
function bookPath(path) {
  validateRelativePath(path);
  check(
    !isLibrarySystemPath(path) &&
      !path.split("/").some((part) => part.startsWith(".")),
  );
  check(
    isManifest(path) ||
      /(^|\/)cover\.jpg$/i.test(path) ||
      ["audio", "text", "archive"].includes(fileKind(fileExtension(path))) ||
      fileExtension(path) === "html",
  );
  return path;
}

function receipt(step, index) {
  check(step?.done === true);
  const bookId =
    step.bookId == null || step.bookId === ""
      ? undefined
      : Number.isSafeInteger(step.bookId)
        ? String(step.bookId)
        : step.bookId;
  check(bookId === undefined || matches(id, bookId));
  const from = step.created === true ? undefined : bookPath(step.from);
  const to = step.to === null ? null : bookPath(step.to);
  const result = { bookId, from, to, done: true };
  if (step.permanent === true) {
    check(from && !to && /\.zip$/i.test(from));
    return { ...result, permanent: true };
  }
  if (to) {
    check(matches(fingerprint, step.after));
    result.after = step.after;
  }
  if (step.created === true) {
    check(
      !step.from &&
        to &&
        step.committed === true &&
        /\.(mp3|pdf|epub)$/i.test(to),
    );
    return { ...result, created: true, committed: true };
  }
  check(matches(fingerprint, step.original));
  result.original = step.original;
  if (to) {
    check(fileExtension(from) === fileExtension(to));
    check(from === to || normalized(from) !== normalized(to));
  } else check(/\.(zip|mp3)$/i.test(from));
  if (step.reference === true) {
    check(
      to && to !== from && step.original === step.after && !step.snapshotPath,
    );
    result.reference = true;
  } else if (step.snapshotPath !== undefined) {
    check(
      to &&
        fileKind(fileExtension(to)) === "audio" &&
        step.snapshotPath === "snapshots/" + index + ".dwl" &&
        matches(fingerprint, step.snapshotHash),
    );
    result.snapshotPath = step.snapshotPath;
    result.snapshotHash = step.snapshotHash;
  }
  return result;
}
function project(journal) {
  const { batch, started, index, operation, steps } = journal;
  check(
    journal.complete === true &&
      matches(uuid, batch) &&
      matches(uuid, operation) &&
      Number.isSafeInteger(started) &&
      started > 0 &&
      started <= 8640000000000000 &&
      Number.isSafeInteger(index) &&
      index >= 0 &&
      index < 100000 &&
      Array.isArray(steps) &&
      steps.length > 0 &&
      steps.length <= 50000,
  );
  const items = steps.map(receipt);
  check(items.every((s) => s.bookId === items[0].bookId));
  return { batch, started, index, operation, complete: true, steps: items };
}

// One local download row must own a reference. Never persist raw database
// keys (which include the previous browser's root identifier).
export function encodeJournals(rows = [], files = [], pendingBatch, onInvalid) {
  const links = new Map(files.map((f) => [f.key, f]));
  const journals = [];
  const incomplete = new Set([pendingBatch]);
  for (const entry of rows) {
    if (entry.complete !== true) {
      incomplete.add(entry.batch);
      continue;
    }
    if (!entry.steps?.length) continue;
    try {
      const journal = project(entry);
      for (const [i, step] of journal.steps.entries()) {
        const raw = entry.steps[i];
        const record = links.get(raw.metaKey || raw.savedKey || raw.recordKey);
        if (
          record &&
          String(record.bookId) === step.bookId &&
          matches(/^[a-zA-Z0-9:_.%+!~*'()-]{1,512}$/, record.fileKey) &&
          !record.fileKey.includes(":folder:")
        )
          step.fileKey = record.fileKey;
      }
      journals.push(journal);
    } catch {
      // Do not publish just half a batch, or prevent other settings syncing.
      incomplete.add(entry.batch);
      onInvalid?.();
    }
  }
  const completed = journals.filter((j) => !incomplete.has(j.batch));
  return completed.length ? { schema: 1, journals: completed } : undefined;
}

export function decodeJournals(data, rootId, libraryId, downloads) {
  if (data === undefined) return [];
  check(
    data?.schema === 1 &&
      Array.isArray(data.journals) &&
      data.journals.length <= 50000 &&
      matches(uuid, libraryId) &&
      matches(/^[\w-]{1,128}$/, rootId),
  );
  const links = new Map(),
    titles = new Map();
  for (const d of downloads) {
    for (const b of d.books) titles.set(b.id, b.title);
    for (const f of d.files) {
      const key = f.bookId + ":" + f.fileKey;
      links.set(key, links.has(key) ? null : f);
    }
  }
  const keys = new Set(),
    operations = new Set();
  return data.journals.map((row) => {
    const j = project(row);
    const key = "optimizer:" + rootId + ":journal:" + j.batch + ":" + j.index;
    check(!keys.has(key) && !operations.has(j.operation));
    keys.add(key);
    operations.add(j.operation);
    for (const [i, s] of j.steps.entries()) {
      const link = row.steps[i].fileKey;
      if (typeof link !== "string") continue;
      const file = links.get(s.bookId + ":" + link);
      if (
        !file ||
        file.localRootId !== rootId ||
        normalized(file.localPath) !== normalized(s.to || s.from)
      )
        continue;
      if (s.created && file.archiveKey) s.recordKey = file.key;
      else if (!s.to && file.format === "mp3-zip") {
        s.savedKey = file.key;
        if (file.optimizedTo?.length) s.optimizedTo = [...file.optimizedTo];
      } else if (s.from && isManifest(s.from) && file.format === "metadata")
        s.metaKey = file.key;
    }
    const book = j.steps[0];
    const title =
      titles.get(book.bookId) || (book.to || book.from).split("/").at(-1);
    return { ...j, key, title, imported: true, libraryId, indexed: true };
  });
}

// A locally supplied book.json is read by the scanner but has no download
// record and so may not have a catalog row of its own. Prove it belongs
// to this directory via an actual indexed child declared in the manifest.
async function checkManifest(root, handle, step, active, signal) {
  const book = await manifest(handle);
  check(book && String(book.id) === step.bookId);
  const row = active.get(normalized(step.to));
  if (row !== undefined) {
    check(row && (!row.bookId || row.bookId === step.bookId));
    return;
  }
  const base = step.to.slice(0, -"book.json".length);
  for (const f of book.files) {
    signal?.throwIfAborted();
    if (
      !f ||
      f.fragment ||
      typeof f.path !== "string" ||
      !f.path.normalize("NFC").startsWith(base.normalize("NFC"))
    )
      continue;
    const child = active.get(normalized(f.path));
    if (
      !child ||
      child.bookId !== step.bookId ||
      !["text", "audio", "archive"].includes(child.kind) ||
      (child.fileKey && child.fileKey !== f.key)
    )
      continue;
    bookPath(f.path);
    const actual = await resolveFile(root, child.path);
    if (!(await actual.isSameEntry(await resolveFile(root, f.path)))) continue;
    const sibling = child.path
      .split("/")
      .slice(0, base.split("/").length - 1)
      .join("/");
    const side = (sibling ? sibling + "/" : "") + "book.json";
    if (await handle.isSameEntry(await resolveFile(root, side))) return;
  }
  check(false);
}

// An untrusted folder cannot grant permission to remove a newly created
// file, replace a different edition, or write through a case/Unicode alias.
// The caller also previews all original/after bytes and backups under lock
// before starting any writes, and confirms the paths with the user.
export async function assertPortableUndo(root, rootId, books, store, signal) {
  if (!books.some((j) => j.imported)) return;
  signal?.throwIfAborted();
  const binding = await store.get("meta", "profile:" + rootId);
  const config = await store.get("meta", "audio-config:" + rootId);
  const folder = await store.get("meta", "library-root:" + rootId);
  check(
    folder?.handle &&
      (folder.handle === root || (await folder.handle.isSameEntry(root))),
  );
  check(
    binding &&
      !binding.restorePending &&
      config?.options?.portable &&
      !config.blocked &&
      config.libraryId === binding.libraryId,
  );
  const disk = await readSnapshot(root, "profile.json");
  check(
    disk &&
      disk.libraryId === binding.libraryId &&
      disk.revision === binding.revision &&
      disk.checksum === binding.checksum &&
      !binding.pendingWrite,
  );
  check(disk.value.optimizer?.schema === 1);
  const receipts = new Map(
    disk.value.optimizer.journals.map((j) => [j.operation, j]),
  );
  const catalog = await readCatalog(root);
  check(
    catalog &&
      catalog.libraryId === binding.libraryId &&
      catalog.revision === config.revision,
  );
  const active = new Map(),
    touched = new Set();
  for (const f of catalog.files) {
    const k = normalized(f.path);
    active.set(k, active.has(k) ? null : f);
  }
  for (const journal of books) {
    check(
      journal.imported === true &&
        journal.libraryId === binding.libraryId &&
        journal.key ===
          "optimizer:" +
            rootId +
            ":journal:" +
            journal.batch +
            ":" +
            journal.index,
    );
    const checked = project(journal);
    const saved = receipts.get(checked.operation);
    check(saved && JSON.stringify(project(saved)) === JSON.stringify(checked));
    for (const s of checked.steps) {
      signal?.throwIfAborted();
      if (s.permanent) continue;
      if (s.created)
        throw Error(
          "После переноса нельзя автоматически удалить созданные файлы. Сохраните их или отмените операцию в прежнем профиле.",
        );
      for (const path of new Set([s.from, s.to].filter(Boolean))) {
        const key = normalized(path);
        check(!touched.has(key));
        touched.add(key);
      }
      if (s.from !== s.to)
        check(
          !active.has(normalized(s.from)) && !(await pathExists(root, s.from)),
        );
      if (!s.to) continue;
      const row = active.get(normalized(s.to));
      const handle = await resolveFile(root, s.to);
      if (isManifest(s.to)) {
        await checkManifest(root, handle, s, active, signal);
        check(s.after.startsWith("d1:" + (await handle.getFile()).size + ":"));
        if (!row) continue;
      } else check(row && (row.bookId || undefined) === s.bookId);
      check(
        row &&
          s.after.startsWith("d1:" + row.size + ":") &&
          (!row.fingerprint || row.fingerprint === s.after),
      );
      check(
        row.path === s.to ||
          (await handle.isSameEntry(await resolveFile(root, row.path))),
      );
      if (s.to === s.from) check(isManifest(s.to) || row.kind === "audio");
    }
  }
}
