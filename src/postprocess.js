import {
  getLibraryDirectory,
  getLibraryDirectoryById,
  getLibraryRootId,
  resolveFile,
  scanDirectory,
} from "./local-files.js";
import { extractArchive } from "./archive.js";

async function send(action, params = {}) {
  const result = await chrome.runtime.sendMessage({ action, ...params });
  if (!result?.ok)
    throw new Error(result?.error || "Не удалось обновить каталог");
  return result.data;
}

export function processingCandidates(job, rootName, rootId) {
  const planned = String(job.path || "")
    .replaceAll("\\", "/")
    .split("/");
  const actual = String(job.actualFilename || "")
    .replaceAll("\\", "/")
    .split("/")
    .pop();
  if (actual) planned[planned.length - 1] = actual;
  const candidates = [planned.join("/")];
  const index = planned.lastIndexOf(rootName);
  if (index >= 0 && index < planned.length - 1)
    candidates.unshift(planned.slice(index + 1).join("/"));
  if (rootId && job.localRootId === rootId && job.localPath)
    candidates.unshift(job.localPath);
  return [...new Set(candidates)];
}

export async function processPendingJobs({
  rpc = send,
  getRoot = getLibraryDirectory,
  getRootById = getLibraryDirectoryById,
  getRootId = getLibraryRootId,
  extract = extractArchive,
  resolve = resolveFile,
  scan = scanDirectory,
  signal,
  reclaimAbandoned = false,
} = {}) {
  const state = await rpc("getState");
  if (!state.account) return { processed: 0 };
  const jobs = state.jobs.filter(
    (job) =>
      job.status === "completed" &&
      job.extractArchives &&
      (!job.postprocess ||
        job.postprocess.status === "pending" ||
        (job.postprocess.status === "processing" &&
          (reclaimAbandoned || job.postprocess.leaseUntil < Date.now()))),
  );
  if (!jobs.length) return { processed: 0 };
  let processed = 0,
    waitingForFolder = false;
  const scannedRoots = new Map();
  for (const job of jobs) {
    if (signal?.aborted) break;
    let root;
    try {
      root = job.folderRootId
        ? await getRootById(job.folderRootId)
        : await getRoot();
    } catch {
      waitingForFolder = true;
      continue;
    }
    if (!root) {
      waitingForFolder = true;
      continue;
    }
    const rootId = await getRootId(root);
    const lease = await rpc("claimProcessing", {
      id: job.id,
      reclaimAbandoned,
    });
    if (!lease.claimed) continue;
    try {
      let handle, path;
      for (const candidate of processingCandidates(
        { ...job, ...lease.job },
        root.name,
        rootId,
      )) {
        try {
          handle = await resolve(root, candidate);
          path = candidate;
          break;
        } catch (error) {
          if (
            error.name !== "NotFoundError" &&
            error.name !== "TypeMismatchError"
          )
            throw error;
        }
      }
      if (!handle)
        throw new Error(
          "Архив не найден в подключённой папке. Выберите папку LitRes внутри загрузок Chrome или перенесите архив туда.",
        );
      const archive = await handle.getFile();
      const expectedSize = Number(
        job.verifiedSize || job.size || job.totalBytes,
      );
      if (expectedSize > 0 && archive.size !== expectedSize)
        throw new Error(
          "Размер архива изменился после скачивания. Проверьте файл в локальной библиотеке.",
        );
      if (!/\.zip$/i.test(path))
        throw new Error("Автоматически распаковываются только файлы ZIP");
      const result = await extract(
        archive,
        root,
        path.replace(/\.zip$/i, "") + " — распаковано",
        { signal, keepArchive: true },
      );
      await rpc("finishProcessing", {
        id: job.id,
        token: lease.token,
        files: result.files,
      });
      processed++;
      scannedRoots.set(rootId, root);
    } catch (error) {
      await rpc("finishProcessing", {
        id: job.id,
        token: lease.token,
        cancelled: error.name === "AbortError" || signal?.aborted,
        error: error.message,
      });
    }
  }
  for (const [rootId, root] of scannedRoots) {
    const rows = await scan(root, { signal });
    await rpc("recordLocalScan", {
      rootId,
      files: rows.map((row) => ({
        path: row.path,
        name: row.name,
        size: row.size,
        lastModified: row.lastModified,
        bookId: row.bookId,
        title: row.title,
        author: row.author,
        kind: row.kind,
        extension: row.extension,
      })),
    });
  }
  return { processed, ...(waitingForFolder ? { waitingForFolder: true } : {}) };
}

export function startLocalProcessing() {
  let running = false,
    closed = false;
  const controller = new AbortController();
  const run = async () => {
    if (running || closed) return;
    running = true;
    try {
      const process = (reclaimAbandoned) =>
        processPendingJobs({ signal: controller.signal, reclaimAbandoned });
      if (navigator.locks)
        await navigator.locks.request(
          "dowlit-postprocessing",
          { ifAvailable: true },
          (lock) => (lock ? process(true) : undefined),
        );
      else await process(false);
    } catch {
      /* No granted directory is a normal state. Explicit actions show errors. */
    } finally {
      running = false;
    }
  };
  const listener = (message) => {
    if (message.event === "stateChanged") void run();
  };
  chrome.runtime.onMessage.addListener(listener);
  const timer = setInterval(run, 15000);
  void run();
  const stop = () => {
    closed = true;
    controller.abort();
    clearInterval(timer);
    chrome.runtime.onMessage.removeListener(listener);
  };
  addEventListener("pagehide", stop, { once: true });
  return stop;
}
