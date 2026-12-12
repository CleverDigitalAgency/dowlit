import { isCoverJob, nativeCover } from "./cover-source.js";
// Persist intentions and reconcile Chrome or selected-folder transfer IDs.
const ACTIVE = new Set(["starting", "downloading"]);
const now = () => new Date().toISOString();
export class DownloadQueue {
  constructor({
    database,
    downloads,
    getAccount,
    getSettings,
    authorize,
    changed = () => {},
  }) {
    Object.assign(this, {
      database,
      downloads,
      getAccount,
      getSettings,
      authorize,
      changed,
    });
    this.chain = Promise.resolve();
    this.preparingCovers = new Map();
  }
  serial(fn) {
    const next = this.chain.then(fn);
    this.chain = next.catch(() => {});
    return next;
  }
  async write(job) {
    const previous = await this.database.get("jobs", job.id);
    const comparable = (value) => {
      const { updatedAt, ...rest } = value || {};
      return JSON.stringify(rest);
    };
    if (comparable(previous) === comparable(job)) return job;
    job.updatedAt = now();
    await this.database.put("jobs", job);
    this.changed();
    return job;
  }
  async ensureOwned(id) {
    const job = await this.database.get("jobs", id);
    if (!job || job.accountId !== this.getAccount()?.id)
      throw new Error("Загрузка не найдена для текущего аккаунта");
    return job;
  }
  async enqueue(items) {
    return this.serial(async () => {
      let queued = 0,
        skipped = 0;
      for (const item of items) {
        if (item.accountId !== this.getAccount()?.id)
          throw new Error("Аккаунт изменился. Повторите выбор книг.");
        const previous = await this.database.get("jobs", item.id);
        const saved = await this.database.get("files", item.id);
        if (
          previous &&
          ["queued", "starting", "downloading", "paused"].includes(
            previous.status,
          )
        ) {
          skipped++;
          continue;
        }
        if (
          saved?.state === "completed" &&
          saved.presence === "present" &&
          (!item.folderRootId || saved.localRootId === item.folderRootId)
        ) {
          skipped++;
          continue;
        }
        if (item.accountId !== this.getAccount()?.id)
          throw new Error("Аккаунт изменился. Повторите выбор книг.");
        await this.write({
          ...item,
          status: "queued",
          attempts: 0,
          error: null,
          downloadId: null,
          bytesReceived: 0,
          totalBytes: item.size || 0,
          createdAt: now(),
        });
        queued++;
      }
      return { queued, skipped };
    }).then((result) => {
      void this.pump();
      return result;
    });
  }
  pump() {
    return this.serial(async () => {
      const account = this.getAccount();
      if (!account) return;
      const settings = await this.getSettings();
      if (settings.queuePaused) return;
      const jobs = await this.database.all("jobs", account.id);
      let capacity =
        Math.max(1, Math.min(6, settings.concurrency || 3)) -
        jobs.filter((j) => ACTIVE.has(j.status)).length;
      for (const job of jobs
        .filter((j) => j.status === "queued")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
        if (capacity-- <= 0) break;
        if ((await this.getSettings()).queuePaused) break;
        if (this.getAccount()?.id !== account.id) break;
        await this.write({
          ...job,
          status: "starting",
          ...(isCoverJob(job) && !job.folderRootId ? { coverToken: null } : {}),
          attempts: job.attempts + 1,
          startedAt: now(),
        });
        try {
          // Re-check website identity before handing each book file to Chrome.
          await this.authorize(account.id);
          if (this.getAccount()?.id !== account.id)
            throw new Error(
              "Аккаунт изменился. Повторите загрузку после подключения.",
            );
          const [previousItem] =
            job.downloadId == null
              ? []
              : await this.downloads.search({ id: job.downloadId });
          if (previousItem && (previousItem.paused || previousItem.canResume)) {
            await this.downloads.resume(previousItem.id);
            await this.track(job, previousItem.id);
          } else if (isCoverJob(job) && !job.folderRootId) {
            this.startCover(job);
          } else {
            await this.start(job, job.url);
          }
        } catch (error) {
          const current = await this.database.get("jobs", job.id);
          await this.write({
            ...current,
            status: "failed",
            error: error.message,
          });
        }
      }
      // Starting failures and immediately completed files release a slot.
      const remaining = await this.database.all("jobs", account.id);
      if (
        !(await this.getSettings()).queuePaused &&
        remaining.some((j) => j.status === "queued") &&
        remaining.filter((j) => ACTIVE.has(j.status)).length <
          Math.max(1, Math.min(6, settings.concurrency || 3))
      ) {
        setTimeout(() => void this.pump(), 0);
      }
    });
  }
  async start(job, url) {
    const downloadId = await this.downloads.download(
      {
        url,
        filename: job.path,
        conflictAction: "uniquify",
        saveAs: false,
      },
      job,
    );
    await this.track(job, downloadId);
  }
  async track(job, downloadId) {
    const current = await this.database.get("jobs", job.id);
    await this.write({ ...current, downloadId, status: "downloading" });
    // A tiny file can complete before download() returns.
    const [item] = await this.downloads.search({ id: downloadId });
    if (item) await this.applyItem({ ...current, downloadId }, item);
  }
  startCover(job) {
    // Fetch outside the serial queue so pause/cancel and other jobs remain responsive.
    const controller = new AbortController();
    this.preparingCovers.set(job.id, controller);
    const finish = (cover, error) =>
      this.serial(async () => {
        if (this.preparingCovers.get(job.id) !== controller) return;
        this.preparingCovers.delete(job.id);
        const current = await this.database.get("jobs", job.id);
        if (current?.status !== "starting") return;
        try {
          if (error) throw error;
          if (
            (await this.getSettings()).queuePaused ||
            this.getAccount()?.id !== job.accountId
          ) {
            await this.write({ ...current, status: "queued" });
            return;
          }
          const ready = await this.write({
            ...current,
            coverToken: cover.token,
            size: cover.size,
          });
          await this.ensureOwned(job.id);
          await this.start(ready, cover.url);
        } catch (failure) {
          await this.write({
            ...current,
            status: "failed",
            error: failure.message,
          });
        }
      });
    void nativeCover(job, controller.signal)
      .then(
        (cover) => finish(cover),
        (error) => finish(null, error),
      )
      .finally(() => void this.pump());
  }
  async applyItem(job, item) {
    const current = await this.database.get("jobs", job.id);
    if (!current) return;
    const next = {
      ...current,
      downloadId: item.id,
      bytesReceived: item.bytesReceived || 0,
      totalBytes: item.totalBytes > 0 ? item.totalBytes : current.totalBytes,
      actualFilename: item.filename || current.actualFilename,
    };
    if (item.state === "complete") {
      const actualSize =
        item.fileSize >= 0 ? item.fileSize : item.bytesReceived;
      const invalidSize =
        current.size > 0 && actualSize >= 0 && actualSize !== current.size;
      const invalidType =
        (!current.asset || isCoverJob(current)) &&
        /text\/html|application\/json/.test(item.mime || "");
      if (invalidSize || invalidType) {
        next.status = "failed";
        next.error = invalidSize
          ? `Размер не совпал: ожидалось ${current.size}, получено ${actualSize} байт`
          : "Вместо книги сервер вернул страницу или сообщение. Войдите в ЛитРес и повторите.";
      } else {
        next.status = "completed";
        next.error = null;
        next.completedAt = item.endTime || now();
        const previousFile = await this.database.get("files", current.id);
        const retainLocal =
          previousFile?.presenceSource === "filesystem" &&
          previousFile.downloadId === item.id;
        await this.database.put("files", {
          key: current.id,
          accountId: current.accountId,
          bookId: current.bookId,
          fileKey: current.fileKey,
          format: current.format,
          filename: current.filename,
          path: current.path,
          actualFilename: item.filename,
          size: actualSize,
          expectedSize: current.size,
          downloadId: item.id,
          state: "completed",
          presence: item.exists === false ? "missing" : "present",
          checkedAt: now(),
          completedAt: next.completedAt,
          asset: !!current.asset,
          ...(item.folderRootId
            ? {
                presenceSource: "filesystem",
                localRootId: item.folderRootId,
                localRoot: item.folderRootName,
                localPath: item.localPath,
                localSize: actualSize,
              }
            : {}),
          ...(retainLocal
            ? {
                presence: previousFile.presence,
                presenceSource: "filesystem",
                localPath: previousFile.localPath,
                localRoot: previousFile.localRoot,
                localRootId: previousFile.localRootId,
                localSize: previousFile.localSize,
                localModifiedAt: previousFile.localModifiedAt,
                locallyModified: previousFile.locallyModified,
                size: previousFile.size,
                checkedAt: previousFile.checkedAt,
              }
            : {}),
        });
      }
    } else if (item.state === "interrupted") {
      next.status =
        current.status === "cancelled" || item.error === "USER_CANCELED"
          ? "cancelled"
          : "failed";
      next.error =
        next.status === "cancelled"
          ? null
          : `Загрузка прервана: ${item.error || "нет связи"}`;
    } else if (item.paused) next.status = "paused";
    else next.status = "downloading";
    await this.write(next);
  }
  async onChanged(delta) {
    await this.serial(async () => {
      const jobs = await this.database.all("jobs");
      const job = jobs.find((j) => j.downloadId === delta.id);
      if (!job) return;
      const [item] = await this.downloads.search({ id: delta.id });
      if (item) await this.applyItem(job, item);
      if (delta.exists) {
        const file = await this.database.get("files", job.id);
        if (file && file.presenceSource !== "filesystem")
          await this.database.put("files", {
            ...file,
            presence: delta.exists.current ? "present" : "missing",
            checkedAt: now(),
          });
      }
    });
    void this.pump();
  }
  async onErased(downloadId) {
    await this.serial(async () => {
      for (const file of await this.database.all("files"))
        if (
          file.downloadId === downloadId &&
          file.presenceSource !== "filesystem"
        ) {
          await this.database.put("files", {
            ...file,
            presence: "unknown",
            checkedAt: now(),
          });
        }
      for (const job of await this.database.all("jobs"))
        if (job.downloadId === downloadId && ACTIVE.has(job.status)) {
          await this.write({
            ...job,
            status: "failed",
            error:
              "Запись удалена из истории Chrome. Наличие файла нужно проверить.",
          });
        }
    });
    this.changed();
  }
  async reconcile() {
    await this.serial(async () => {
      const account = this.getAccount();
      for (const job of await this.database.all("jobs")) {
        if (!["starting", "downloading", "paused"].includes(job.status))
          continue;
        if (job.status === "paused" && job.downloadId == null) continue;
        if (job.downloadId != null) {
          const [item] = await this.downloads.search({ id: job.downloadId });
          if (item) {
            if (
              job.accountId !== account?.id &&
              item.state === "in_progress" &&
              !item.paused
            )
              await this.downloads.pause(item.id).catch(() => {});
            if (
              job.accountId === account?.id &&
              job.status === "downloading" &&
              item.state === "interrupted" &&
              item.canResume
            ) {
              await this.write({ ...job, status: "queued", error: null });
              continue;
            }
            await this.applyItem(
              job,
              job.accountId !== account?.id ? { ...item, paused: true } : item,
            );
            continue;
          }
        } else if (job.status === "starting") {
          if (this.preparingCovers.has(job.id)) continue;
          if (job.folderRootId && this.downloads.recover) {
            const match = await this.downloads.recover(job);
            if (match?.state === "complete") await this.applyItem(job, match);
            else
              await this.write({
                ...job,
                downloadId: match?.id || null,
                status: job.accountId === account?.id ? "queued" : "paused",
                error: null,
              });
            continue;
          }
          if (isCoverJob(job) && job.coverToken === null) {
            // Chrome never received this image before the worker stopped.
            await this.write({ ...job, status: "queued" });
            continue;
          }
          // Recover the narrow crash window between download creation and saving its ID.
          const candidates = await this.downloads.search({
            startedAfter: job.startedAt || job.createdAt,
          });
          const match = candidates.find((item) =>
            job.coverToken
              ? item.url?.startsWith(
                  "data:image/jpeg;dowlit=" + job.coverToken + ";base64,",
                )
              : item.url === job.url &&
                item.filename?.replaceAll("\\", "/").endsWith(job.path),
          );
          if (match) {
            await this.applyItem(job, match);
            continue;
          }
        }
        await this.write({
          ...job,
          status: "failed",
          error:
            "Chrome не нашёл загрузку после перезапуска. Проверьте файл и повторите.",
        });
      }
    });
    void this.pump();
  }
  async control(id, action) {
    const result = await this.serial(async () => {
      const job = await this.ensureOwned(id);
      if (action === "cancel" || action === "pause") {
        this.preparingCovers.get(id)?.abort();
        this.preparingCovers.delete(id);
      }
      if (action === "cancel") {
        if (
          job.downloadId != null &&
          !["completed", "failed", "cancelled"].includes(job.status)
        )
          await this.downloads.cancel(job.downloadId).catch(() => {});
        await this.write({ ...job, status: "cancelled", error: null });
      } else if (action === "pause") {
        if (job.status === "downloading" && job.downloadId != null)
          await this.downloads.pause(job.downloadId);
        if (["queued", "downloading", "starting"].includes(job.status))
          await this.write({ ...job, status: "paused" });
      } else if (action === "resume") {
        if (job.status !== "paused") return;
        // Resumed transfers go through the same account and concurrency gates.
        await this.write({ ...job, status: "queued" });
      } else if (action === "retry") {
        if (!["failed", "cancelled"].includes(job.status)) return;
        const [item] =
          job.downloadId == null
            ? []
            : await this.downloads.search({ id: job.downloadId });
        const resumable = job.status !== "cancelled" && item?.canResume;
        await this.write({
          ...job,
          status: "queued",
          downloadId: resumable ? job.downloadId : null,
          error: null,
          bytesReceived: resumable ? job.bytesReceived : 0,
        });
      }
    });
    void this.pump();
    return result;
  }
  async checkFiles({ bookIds, rootId } = {}) {
    const account = this.getAccount();
    if (!account) return;
    for (const file of await this.database.all("files", account.id)) {
      if (bookIds && !bookIds.includes(file.bookId)) continue;
      if (rootId && file.localRootId && file.localRootId !== rootId) continue;
      // A user-granted folder scan is authoritative after local renames/edits.
      if (file.presenceSource === "filesystem") {
        if (this.downloads.checkFilePresence && file.localRootId) {
          const presence = await this.downloads.checkFilePresence(file);
          await this.database.put("files", {
            ...file,
            presence,
            checkedAt: now(),
          });
        }
        continue;
      }
      const [item] =
        file.downloadId == null
          ? []
          : await this.downloads.search({ id: file.downloadId });
      await this.database.put("files", {
        ...file,
        presence: !item
          ? "unknown"
          : item.exists === false
            ? "missing"
            : "present",
        checkedAt: now(),
      });
    }
    this.changed();
  }
  async progress() {
    const account = this.getAccount();
    if (!account) return;
    for (const job of (await this.database.all("jobs", account.id)).filter(
      (j) => j.status === "downloading",
    )) {
      const [item] = await this.downloads.search({ id: job.downloadId });
      if (item) await this.serial(() => this.applyItem(job, item));
    }
  }
}
