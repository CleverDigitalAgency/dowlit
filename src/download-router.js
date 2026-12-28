// Routes each persistent job to Chrome Downloads or its captured library folder.
// Authentication is resolved at start/resume and is never written to the database.
import { resolveFile } from "./local-files.js";
import { downloadMime } from "./download-mime.js";
const isFolder = (id) => typeof id === "string" && id.startsWith("folder:");
function audioResult(value) {
  if (!value.audioSource) return undefined;
  const {
    audioSource,
    audioNote,
    chapter,
    outputFormat,
    bitrate,
    recovered,
    healthWarning,
    extractedTracks,
    tagWarning,
    tagsChanged,
  } = value;
  return {
    audioSource,
    audioNote,
    chapter,
    outputFormat,
    bitrate,
    recovered,
    healthWarning,
    extractedTracks,
    tagWarning,
    tagsChanged,
  };
}
export class DownloadRouter {
  constructor({
    database,
    downloads,
    getRoot,
    getHeaders,
    start,
    inspect,
    discard,
    release,
    finishBook,
    onChanged = () => {},
  }) {
    Object.assign(this, {
      database,
      downloads,
      getRoot,
      getHeaders,
      start,
      inspect,
      discard,
      release,
      finishBook,
      onChanged,
    });
    this.active = new Map();
  }
  key(id) {
    return `transfer:${id}`;
  }
  item(record) {
    return {
      id: record.id,
      url: record.job.url,
      filename: record.path || record.job.path,
      state: record.state,
      paused: !!record.paused,
      canResume: !!record.canResume,
      bytesReceived: record.bytesReceived || 0,
      totalBytes: record.totalBytes || record.job.size || 0,
      fileSize: record.state === "complete" ? record.bytesReceived : -1,
      verifiedSize: record.verifiedSize,
      mime: record.mime || "",
      stage: record.stage,
      ...record.audioResult,
      error: record.error,
      endTime: record.endTime,
      exists: record.exists,
      folderRootId: record.job.folderRootId,
      folderRootName: record.job.folderRootName,
      localPath: record.path || record.job.path,
      ...(record.receipt ? { receipt: record.receipt } : {}),
    };
  }
  async download(options, job) {
    if (!job?.folderRootId) return this.downloads.download(options);
    const root = await this.getRoot(job.folderRootId);
    const id = `folder:${crypto.randomUUID()}`;
    const record = {
      key: this.key(id),
      id,
      createdAt: new Date().toISOString(),
      job: { ...job },
      state: "in_progress",
      paused: false,
      canResume: true,
      bytesReceived: 0,
      totalBytes: job.size || 0,
    };
    await this.database.put("meta", record);
    this.run(record, root);
    return id;
  }
  run(record, root) {
    if (this.active.has(record.id)) return;
    const operation = {
      record,
      controller: new AbortController(),
      updates: Promise.resolve(),
      lastSave: 0,
      stopping: null,
    };
    this.active.set(record.id, operation);
    const persist = () => {
      const snapshot = structuredClone(record);
      operation.updates = operation.updates
        .catch(() => {})
        .then(() => this.database.put("meta", snapshot));
      return operation.updates;
    };
    operation.promise = (async () => {
      try {
        const headers = await this.getHeaders(record.job);
        const result = await this.start(record.job, root, {
          headers,
          database: this.database,
          signal: operation.controller.signal,
          onProgress: (progress) => {
            if (operation.stopping) return;
            record.stage = progress.stage || "";
            record.bytesReceived = progress.bytesReceived || 0;
            record.totalBytes = progress.totalBytes || record.totalBytes;
            if (Date.now() - operation.lastSave > 500) {
              operation.lastSave = Date.now();
              // A Chrome storage/IDB progress update also makes recovery inspectable.
              void persist().catch(() => {});
              this.onChanged({ id: record.id });
            }
          },
        });
        Object.assign(record, {
          state: "complete",
          paused: false,
          canResume: false,
          bytesReceived: result.size,
          totalBytes: result.size,
          verifiedSize: result.verifiedSize,
          path: result.path,
          receipt:
            result.receiptKey && Number.isInteger(result.receiptCrc)
              ? {
                  key: result.receiptKey,
                  crc: result.receiptCrc,
                  path: result.path,
                }
              : undefined,
          stage: "",
          audioResult: audioResult(result),
          mime: result.mime || "",
          exists: true,
          error: null,
          endTime: new Date().toISOString(),
        });
      } catch (error) {
        if (operation.stopping === "pause")
          Object.assign(record, {
            state: "in_progress",
            paused: true,
            canResume: true,
            error: null,
          });
        else
          Object.assign(record, {
            state: "interrupted",
            paused: false,
            canResume: operation.stopping !== "cancel",
            error:
              operation.stopping === "cancel" ? "USER_CANCELED" : error.message,
          });
      } finally {
        await persist().catch(() => {});
        this.active.delete(record.id);
        this.onChanged({ id: record.id });
      }
    })();
    // Transfer errors become durable DownloadItem states above, never unhandled promises.
    void operation.promise.catch(() => {});
  }
  async search(query) {
    if (!isFolder(query.id)) return this.downloads.search(query);
    const live = this.active.get(query.id);
    if (live) return [this.item(live.record)];
    const record = await this.database.get("meta", this.key(query.id));
    if (!record) return [];
    if (record.state !== "complete" && record.error !== "USER_CANCELED") {
      try {
        const root = await this.getRoot(record.job.folderRootId);
        const saved = await this.inspect(record.job, root);
        if (saved?.complete)
          Object.assign(record, {
            state: "complete",
            path: saved.path,
            stage: "",
            audioResult: audioResult(saved),
            bytesReceived: saved.size ?? saved.bytesCommitted,
            totalBytes: saved.size ?? saved.totalBytes,
            verifiedSize: saved.verifiedSize,
            mime: saved.mime || "",
            paused: false,
            canResume: false,
            exists: true,
            error: null,
            endTime: new Date().toISOString(),
          });
        else
          Object.assign(record, {
            bytesReceived: saved?.bytesCommitted || 0,
            totalBytes: saved?.totalBytes || record.totalBytes,
            state: record.paused ? "in_progress" : "interrupted",
            canResume: true,
            error: record.paused
              ? null
              : record.error ||
                "Обработка остановилась. Продолжение с сохранённой части.",
          });
      } catch (error) {
        Object.assign(record, {
          state: record.paused ? "in_progress" : "interrupted",
          canResume: true,
          error: error.message,
        });
      }
      await this.database.put("meta", record);
    }
    return [this.item(record)];
  }
  // A completed transfer in IndexedDB alone is not proof the original
  // file is still there. Inspect its receipt and CRC without starting a job.
  async verifiedHtml(job) {
    const id = job.downloadId;
    if (!isFolder(id) || this.active.has(id)) return null;
    const record = await this.database.get("meta", this.key(id));
    if (
      record?.state !== "complete" ||
      record.id !== id ||
      record.job?.id !== job.id ||
      record.job.accountId !== job.accountId ||
      record.job.folderRootId !== job.folderRootId ||
      record.job.bookId !== job.bookId ||
      record.job.fileKey !== job.fileKey ||
      record.job.format !== "html" ||
      record.job.asset ||
      downloadMime(record.mime) !== "text/html" ||
      record.verifiedSize !== job.bytesReceived ||
      record.bytesReceived !== record.verifiedSize ||
      record.totalBytes !== record.verifiedSize
    )
      return null;
    const root = await this.getRoot(job.folderRootId);
    if (!root) return null;
    const saved = await this.inspect(job, root);
    if (
      !saved?.complete ||
      saved.path !== record.path ||
      saved.verifiedSize !== record.verifiedSize ||
      saved.totalBytes !== record.verifiedSize ||
      saved.bytesCommitted !== record.verifiedSize ||
      downloadMime(saved.mime) !== "text/html"
    )
      return null;
    return this.item(record);
  }
  async recover(job) {
    const matches = (
      await (this.database.prefix
        ? this.database.prefix("meta", "transfer:folder:")
        : this.database.all("meta"))
    ).filter(
      (row) =>
        row.key?.startsWith("transfer:folder:") &&
        row.job?.id === job.id &&
        row.job.folderRootId === job.folderRootId &&
        row.job.path === job.path,
    );
    const record = matches
      .sort((a, b) =>
        String(a.createdAt || "").localeCompare(String(b.createdAt || "")),
      )
      .at(-1);
    return record ? (await this.search({ id: record.id }))[0] : null;
  }
  async pause(id) {
    if (!isFolder(id)) return this.downloads.pause(id);
    const live = this.active.get(id);
    if (live) {
      live.stopping = "pause";
      live.controller.abort();
      await live.promise;
      return;
    }
    const record = await this.database.get("meta", this.key(id));
    if (record && record.state !== "complete") {
      Object.assign(record, {
        paused: true,
        state: "in_progress",
        canResume: true,
        error: null,
      });
      await this.database.put("meta", record);
    }
  }
  async resume(id) {
    if (!isFolder(id)) return this.downloads.resume(id);
    if (this.active.has(id)) return;
    const record = await this.database.get("meta", this.key(id));
    if (!record)
      throw new Error("Задание папки не найдено. Повторите скачивание.");
    const root = await this.getRoot(record.job.folderRootId);
    Object.assign(record, {
      paused: false,
      state: "in_progress",
      stage: "",
      error: null,
      canResume: true,
    });
    await this.database.put("meta", record);
    this.run(record, root);
  }
  async cancel(id) {
    if (!isFolder(id)) return this.downloads.cancel(id);
    const live = this.active.get(id);
    if (live) {
      live.stopping = "cancel";
      live.controller.abort();
      await live.promise;
    }
    const record = await this.database.get("meta", this.key(id));
    if (!record || record.state === "complete") return;
    try {
      await this.discard(
        record.job,
        await this.getRoot(record.job.folderRootId),
      );
    } catch {}
    Object.assign(record, {
      state: "interrupted",
      paused: false,
      canResume: false,
      error: "USER_CANCELED",
    });
    await this.database.put("meta", record);
  }
  async checkFilePresence(file) {
    if (file.extractedCount && file.optimizedTo?.length) return "missing";
    try {
      const root = await this.getRoot(file.localRootId);
      const actual = await (
        await resolveFile(root, file.localPath || file.path)
      ).getFile();
      if (
        file.downloadId === "folder:imported" &&
        actual.size !== file.localSize
      )
        return "unknown";
      return "present";
    } catch (error) {
      return ["NotFoundError", "TypeMismatchError"].includes(error.name)
        ? "missing"
        : "unknown";
    }
  }
}
