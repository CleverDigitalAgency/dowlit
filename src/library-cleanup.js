// A preview owns the exact set of handles that were inspected. The UI gets
// display values only. Never reconstruct deletion targets from UI input.
import { db } from "./db.js";
import { optimizedArchive } from "./core.js";
import { getLibraryRootId, withLibraryLock } from "./local-files.js";
import { previousNames, booksById } from "./cleanup-history.js";
import { busyBooks } from "./optimizer.js";
import { pendingBatch } from "./optimizer-resume.js";
import { planFolders, cleanFolders } from "./cleanup-folders.js";
import { planReceipts, cleanReceipts } from "./receipt-cleanup.js";

const previews = new WeakMap();
const changed = "Библиотека или план изменились. Откройте очистку заново.";
async function checkIdle(root, id, store) {
  const saved = await store.get("meta", "library-root:" + id);
  if (
    !id ||
    (getLibraryRootId(root) && getLibraryRootId(root) !== id) ||
    (saved?.handle && !(await root.isSameEntry(saved.handle)))
  )
    throw Error(changed);
  if (await pendingBatch(id, store))
    throw Error(
      "Сначала завершите или сбросьте незаконченный план оптимизации.",
    );
  if (busyBooks(await store.all("jobs"), id).size)
    throw Error("Дождитесь завершения загрузок в эту папку.");
}

async function retiredPaths(root, id, store, signal, warnings) {
  const paths = new Set();
  const prefix = "optimizer:" + id + ":journal:";
  const journals = store.prefix
    ? await store.prefix("meta", prefix)
    : (await store.all("meta")).filter((j) => j.key?.startsWith(prefix));
  for (const j of journals) {
    if (j.complete !== true || !Array.isArray(j.steps)) continue;
    for (const step of j.steps)
      if (step?.done === true && step.from && step.from !== step.to)
        paths.add(step.from);
  }
  const books = booksById(await store.all("files"), id);
  for (const records of books.values())
    for (const f of records.values()) {
      if (
        f?.format === "mp3-zip" &&
        f.localPath &&
        optimizedArchive({ key: f.fileKey, format: f.format }, f, (key) =>
          records.get(key),
        )
      )
        paths.add(f.localPath);
    }
  try {
    if (books.size)
      await previousNames(
        root,
        new Set(journals.map((j) => j.operation)),
        books,
        paths,
        signal,
      );
  } catch {
    signal?.throwIfAborted();
    warnings.push(
      "Часть старых путей проверить не удалось. Эти папки останутся на диске.",
    );
  }
  return paths;
}

const progress = (fn, text) => (count, total) => {
  if (!total || count % 10 === 0 || count === total)
    fn?.(text + " · " + count + (total ? " из " + total : ""));
};
export async function planCleanup(
  root,
  rootId,
  { store = db, signal, onProgress } = {},
) {
  signal?.throwIfAborted();
  await checkIdle(root, rootId, store);
  const warnings = [];
  const paths = await retiredPaths(root, rootId, store, signal, warnings);
  const folders = await planFolders(root, paths, {
    signal,
    onProgress: progress(onProgress, "Проверяем папки"),
  });
  let receipts = [];
  try {
    receipts = await planReceipts(root, rootId, {
      store,
      signal,
      onProgress: progress(onProgress, "Проверяем квитанции"),
    });
  } catch {
    warnings.push(
      "Не удалось проверить квитанции загрузок. Они останутся на диске.",
    );
  }
  signal?.throwIfAborted();
  const preview = {
    folders: folders.map(({ path }) => ({ path })),
    receipts: receipts.map(({ key, path }) => ({ key, path })),
    warnings,
  };
  previews.set(preview, { root, rootId, folders, receipts, store });
  return preview;
}

export async function applyCleanup(
  root,
  rootId,
  preview,
  { signal, onProgress } = {},
) {
  const plan = previews.get(preview);
  previews.delete(preview);
  if (!plan || rootId !== plan.rootId || !(await root.isSameEntry(plan.root)))
    throw Error(changed);
  const { store } = plan;
  const warnings = [];
  const folders = await withLibraryLock(root, async () => {
    await checkIdle(root, rootId, store);
    return cleanFolders(root, plan.folders, {
      signal,
      onProgress: progress(onProgress, "Убираем пустые папки"),
    });
  });
  // The download writer acquires a transfer lock before the library lock.
  // Release our library lock first to avoid lock inversion.
  let receipts = { removed: 0, skipped: 0 };
  if (plan.receipts.length && !signal?.aborted) {
    try {
      receipts = await cleanReceipts(root, rootId, plan.receipts, {
        store,
        signal,
        onProgress: progress(onProgress, "Убираем квитанции"),
      });
    } catch {
      receipts.skipped = plan.receipts.length;
    }
  }
  if (folders.skipped + receipts.skipped)
    warnings.push(
      "Часть данных изменилась или недоступна. Проверьте остатки ещё раз.",
    );
  return {
    folders,
    receipts,
    warnings,
    cancelled: !!signal?.aborted || !!receipts.cancelled,
  };
}
