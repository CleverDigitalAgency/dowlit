// A receipt is the writer's crash checkpoint, not a disposable cache until
// the live transfer or a restored receipt matches the queue and disk.
import {
  recoveredJob,
  restoredIndex,
  verifyRecovered,
} from "./receipt-recovery.js";
import { db } from "./db.js";
import { optimizedArchive } from "./core.js";
import { folderReceiptKey, withIdleDownload } from "./folder-downloads.js";
import { pathIndex, samePath } from "./manifest-paths.js";
import {
  getLibraryRootId,
  isLibrarySystemPath,
  pathExists,
  resolveFile,
  withLibraryLock,
} from "./local-files.js";
import { isDisposableSidecar, removeOrphanSidecar } from "./cleanup-folders.js";

const keyPattern = /^[0-9a-f]{64}$/;
const owner = (file, key = file.fileKey) =>
  JSON.stringify([file.accountId, String(file.bookId), key]);

async function context(root, rootId, store, signal) {
  if (!rootId || (getLibraryRootId(root) && getLibraryRootId(root) !== rootId))
    return;
  const folder = await store.get("meta", "library-root:" + rootId);
  if (
    folder?.rootId !== rootId ||
    !folder.handle ||
    !(await root.isSameEntry(folder.handle))
  )
    return;
  let downloads;
  try {
    const temp = await root.getDirectoryHandle(".dowlit-temp");
    downloads = await temp.getDirectoryHandle("downloads");
  } catch (error) {
    if (error.name === "NotFoundError") return;
    throw error;
  }
  const keys = new Set();
  for await (const [name, handle] of downloads.entries()) {
    if (signal?.aborted) return;
    if (handle.kind === "directory" && keyPattern.test(name)) keys.add(name);
  }
  if (!keys.size) return;
  const [index, files, journals] = await Promise.all([
    store.get("meta", "local-index:" + rootId),
    store.all("files"),
    store.prefix("meta", "optimizer:" + rootId + ":journal:"),
  ]);
  if (index?.rootId !== rootId || !index.files?.length) return;
  const saved = new Map();
  for (const file of files) {
    if (file.localRootId !== rootId) continue;
    const key = owner(file);
    saved.set(key, saved.has(key) ? null : file);
  }
  return {
    root,
    rootId,
    store,
    downloads,
    keys,
    saved,
    rows: pathIndex(index.files),
    edits: pathIndex(
      journals
        .filter((j) => j.complete && j.indexed)
        .flatMap((j) => j.steps.filter((s) => s.done)),
      (s) => s.from,
    ),
  };
}

// Use the exact on-disk spelling and refuse ambiguous NFC aliases.
async function present(ctx, file) {
  const row = ctx.rows.get(file.localPath);
  if (
    !row ||
    file.presence !== "present" ||
    file.localRootId !== ctx.rootId ||
    isLibrarySystemPath(row.path) ||
    (!row.bookId && file.format !== "metadata") ||
    (row.bookId && String(row.bookId) !== String(file.bookId)) ||
    !row.size ||
    row.size !== file.localSize ||
    row.lastModified !== file.localModifiedAt
  )
    return false;
  const disk = await (await resolveFile(ctx.root, row.path)).getFile();
  return disk.size === row.size && disk.lastModified === row.lastModified;
}

async function covered(ctx, file, transfer, signal, recovered) {
  const step = ctx.edits.get(transfer.path);
  const edited = step && String(step.bookId) === String(file.bookId);
  if (file.presence === "present") {
    if (recovered)
      return (
        (await present(ctx, file)) &&
        verifyRecovered(ctx, recovered, transfer, signal)
      );
    const row = ctx.rows.get(file.localPath);
    if (
      !row ||
      (edited &&
        step.after &&
        row.fingerprint &&
        step.after !== row.fingerprint)
    )
      return false;
    if (
      !samePath(transfer.path, file.localPath) &&
      !(edited && samePath(step.to, file.localPath))
    )
      return false;
    if (
      file.localSize !== transfer.bytesReceived &&
      !(edited && samePath(step.to, file.localPath)) &&
      !(file.format === "metadata" && file.manifestDigest)
    )
      return false;
    return present(ctx, file);
  }
  const lookup = (key) => ctx.saved.get(owner(file, key));
  if (
    (!recovered &&
      (!edited ||
        step.to !== null ||
        step.savedKey !== file.key ||
        JSON.stringify(step.optimizedTo) !==
          JSON.stringify(file.optimizedTo))) ||
    !samePath(file.localPath, transfer.path) ||
    !optimizedArchive(
      { format: file.format, key: file.fileKey },
      file,
      lookup,
    ) ||
    ctx.rows.get(file.localPath) !== undefined ||
    (await pathExists(ctx.root, file.localPath))
  )
    return false;
  const seen = new Set();
  for (const key of file.optimizedTo) {
    signal?.throwIfAborted();
    const track = lookup(key);
    const path = track.localPath.normalize("NFC");
    if (seen.has(path) || !/\.mp3$/i.test(path) || !(await present(ctx, track)))
      return false;
    seen.add(path);
  }
  return true;
}

function completed(ctx, job, file, transfer) {
  return (
    job?.status === "completed" &&
    job.folderRootId === ctx.rootId &&
    !["pending", "processing"].includes(job.postprocess?.status) &&
    file?.key === job.id &&
    file.state === "completed" &&
    file.downloadId === job.downloadId &&
    file.localRootId === ctx.rootId &&
    job.downloadId?.startsWith("folder:") &&
    job.downloadId !== "folder:imported" &&
    transfer?.id === job.downloadId &&
    transfer.state === "complete" &&
    !transfer.paused &&
    !transfer.canResume &&
    transfer.job?.id === job.id &&
    !transfer.job.splitMp3 &&
    transfer.job.folderRootId === ctx.rootId &&
    job.accountId &&
    job.bookId &&
    job.fileKey &&
    owner(file) === owner(job) &&
    owner(transfer.job) === owner(job) &&
    file.format === job.format &&
    transfer.job.format === job.format &&
    transfer.bytesReceived > 0 &&
    transfer.bytesReceived === transfer.totalBytes &&
    job.bytesReceived === transfer.bytesReceived &&
    job.totalBytes === transfer.totalBytes
  );
}

async function pair(dir, name) {
  try {
    return await dir.getFileHandle("._" + name);
  } catch (error) {
    if (error.name !== "NotFoundError") throw error;
  }
}

// Re-read the entire small checkpoint. A pending state, part.bin, split
// archive, unknown entry or nonempty resource fork disqualifies the folder.
async function inspect(
  ctx,
  job,
  file,
  transfer,
  signal,
  expected,
  restoredKey,
) {
  if (!restoredKey && !completed(ctx, job, file, transfer)) return;
  const key = restoredKey || (await folderReceiptKey(transfer.job));
  if (!ctx.keys.has(key) || (expected && key !== expected.key)) return;
  const dir = await ctx.downloads.getDirectoryHandle(key);
  const handle = await dir.getFileHandle("receipt.json");
  const blob = await handle.getFile();
  if (blob.size > 16384) return;
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(
    await blob.arrayBuffer(),
  );
  const r = JSON.parse(raw);
  if (
    r.version !== 1 ||
    r.key !== key ||
    r.state !== "complete" ||
    !r.path ||
    (!restoredKey && r.path !== transfer.path) ||
    r.splitCount ||
    !Number.isSafeInteger(r.totalBytes) ||
    r.totalBytes <= 0 ||
    r.bytesCommitted !== r.totalBytes ||
    (!restoredKey &&
      (r.outputBytes ?? r.totalBytes) !== transfer.bytesReceived) ||
    !Number.isInteger(r.crc) ||
    r.crc < 0 ||
    r.crc > 0xffffffff
  )
    return;
  const recovered = restoredKey && ctx.recovered(r);
  if (restoredKey) {
    if (!recovered) return;
    if (expected) {
      if (
        job?.id !== recovered.job.id ||
        !recoveredJob(ctx, job, file) ||
        job.totalBytes !== recovered.job.totalBytes ||
        file.localPath !== expected.currentPath ||
        file.localSize !== expected.currentSize ||
        file.localModifiedAt !== expected.currentStamp ||
        JSON.stringify(file.receipt) !==
          JSON.stringify(recovered.file.receipt) ||
        JSON.stringify(file.optimizedTo) !==
          JSON.stringify(recovered.file.optimizedTo)
      )
        return;
    } else ({ job, file } = recovered);
  }
  const digest = [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw)),
    ),
  ]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const stamp = blob.lastModified;
  if (
    expected &&
    (expected.stamp !== stamp ||
      expected.digest !== digest ||
      expected.path !== r.path ||
      expected.downloadId !== job.downloadId ||
      !(await handle.isSameEntry(expected.handle)) ||
      !(await dir.isSameEntry(expected.dir)))
  )
    return;
  if (!(await covered(ctx, file, recovered ? r : transfer, signal, recovered)))
    return;
  const outer = await pair(ctx.downloads, key);
  if (outer && !(await isDisposableSidecar(outer))) return;
  let inner;
  for await (const [name, item] of dir.entries()) {
    if (name === "receipt.json") continue;
    if (name !== "._receipt.json" || !(await isDisposableSidecar(item))) return;
    inner = item;
  }
  return {
    entry: {
      key,
      path: r.path,
      id: job.id,
      downloadId: job.downloadId,
      ...(recovered
        ? {
            restored: true,
            currentPath: file.localPath,
            currentSize: file.localSize,
            currentStamp: file.localModifiedAt,
          }
        : {}),
      stamp,
      digest,
      dir,
      handle,
    },
    dir,
    handle,
    outer,
    inner,
    raw,
  };
}

export async function planReceipts(
  root,
  rootId,
  { store = db, signal, onProgress } = {},
) {
  signal?.throwIfAborted();
  const ctx = await context(root, rootId, store, signal);
  signal?.throwIfAborted();
  if (!ctx) return [];
  const jobs = (await store.all("jobs")).filter(
    (j) => j.folderRootId === rootId && j.status === "completed",
  );
  const work = jobs.filter((j) => j.downloadId).map((job) => ({ job }));
  if (jobs.some((j) => j.downloadId === null)) {
    ctx.recovered = await restoredIndex(ctx, jobs, signal);
    for (const key of ctx.keys) work.push({ key });
  }
  const plan = [];
  let completed = 0;
  const check = async ({ job, key }) => {
    signal?.throwIfAborted();
    try {
      const file = job && ctx.saved.get(owner(job));
      const transfer =
        job && (await store.get("meta", "transfer:" + job.downloadId));
      const result = await inspect(ctx, job, file, transfer, signal, null, key);
      if (result) plan.push(result.entry);
    } catch {
      signal?.throwIfAborted();
    }
    onProgress?.(++completed, work.length);
  };
  for (let i = 0; i < work.length; i += 4)
    await Promise.all(work.slice(i, i + 4).map(check));
  // Refuse duplicate receipts claiming one job, or conflicting owners of
  // one directory. No enumeration order may break a tie.
  const duplicates = new Set(),
    seen = new Set();
  for (const item of plan)
    for (const id of ["job:" + item.id, "key:" + item.key]) {
      if (seen.has(id)) duplicates.add(id);
      seen.add(id);
    }
  signal?.throwIfAborted();
  return plan
    .filter(
      (x) => !duplicates.has("job:" + x.id) && !duplicates.has("key:" + x.key),
    )
    .sort((a, b) => a.path.localeCompare(b.path));
}

async function remove(ctx, item, signal) {
  if (
    !keyPattern.test(item?.key) ||
    !item.id ||
    (!item.downloadId && !item.restored)
  )
    return false;
  return withIdleDownload(ctx.root, item.key, () =>
    withLibraryLock(ctx.root, async () => {
      signal?.throwIfAborted();
      const { store, downloads } = ctx;
      const [job, file, transfer] = await Promise.all([
        store.get("jobs", item.id),
        store.get("files", item.id),
        item.restored ? null : store.get("meta", "transfer:" + item.downloadId),
      ]);
      const check = await inspect(
        ctx,
        job,
        file,
        transfer,
        signal,
        item,
        item.restored ? item.key : null,
      );
      if (!check) return false;
      const { dir, handle, inner, outer, raw } = check;
      const last = await store.get("jobs", item.id);
      if (
        !(item.restored
          ? recoveredJob(ctx, last, file) && last.totalBytes === job.totalBytes
          : completed(ctx, last, file, transfer)) ||
        !(await dir.isSameEntry(
          await downloads.getDirectoryHandle(item.key),
        )) ||
        !(await handle.isSameEntry(await dir.getFileHandle("receipt.json")))
      )
        return false;
      const current = await handle.getFile();
      if (
        current.size > 16384 ||
        current.lastModified !== item.stamp ||
        (await current.text()) !== raw
      )
        return false;
      for await (const [name, item] of dir.entries()) {
        if (name === "receipt.json") continue;
        if (
          !inner ||
          name !== "._receipt.json" ||
          !(await item.isSameEntry(inner))
        )
          return false;
      }
      signal?.throwIfAborted();
      await dir.removeEntry("receipt.json", { recursive: false });
      if (inner) await removeOrphanSidecar(dir, "receipt.json", inner);
      if (
        !(await dir.isSameEntry(await downloads.getDirectoryHandle(item.key)))
      )
        return false;
      await downloads.removeEntry(item.key, { recursive: false });
      if (outer) await removeOrphanSidecar(downloads, item.key, outer);
      return true;
    }),
  );
}

export async function cleanReceipts(
  root,
  rootId,
  plan,
  { store = db, signal, onProgress } = {},
) {
  let removed = 0,
    skipped = 0;
  const cancelled = () => ({ removed, skipped, cancelled: true });
  if (signal?.aborted) return cancelled();
  const ctx = await context(root, rootId, store, signal);
  if (signal?.aborted) return cancelled();
  if (!ctx) return { removed, skipped: plan.length };
  if (plan.some((x) => x.restored)) {
    try {
      ctx.recovered = await restoredIndex(ctx, await store.all("jobs"), signal);
    } catch (error) {
      if (signal?.aborted) return cancelled();
      throw error;
    }
  }
  for (const [i, item] of plan.entries()) {
    if (signal?.aborted) return cancelled();
    try {
      if (await remove(ctx, item, signal)) removed++;
      else skipped++;
    } catch {
      if (signal?.aborted) return cancelled();
      skipped++;
    }
    onProgress?.(i + 1, plan.length);
  }
  return signal?.aborted ? cancelled() : { removed, skipped };
}
