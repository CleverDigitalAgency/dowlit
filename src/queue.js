import { isCoverJob, nativeCover } from "./cover-source.js";
import { downloadMime, unexpectedBookMime } from "./download-mime.js";
import { extractedKey } from "./zip-tracks.js";
// Persist intentions and reconcile Chrome or selected-folder transfer IDs.
const ACTIVE = new Set(["starting", "downloading"]);
const now = () => new Date().toISOString();
// Older profiles have a pause switch but no pause ID. A new global pause
// (including one caused by a lost login) invalidates every prior exception.
const pauseId = (settings) =>
  settings.queuePaused ? settings.queuePauseId || "legacy" : null;
const canRun = (job, settings) =>
  !settings.queuePaused || job.runDuringPause === pauseId(settings);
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
    this.manifests = new Map();
  }
  serial(fn) {
    const next = this.chain.then(fn);
    this.chain = next.catch(() => {});
    return next;
  }
  // Flush the paths actually used (including embedded chapters) only once
  // per finished book instead of rewriting book.json after every track.
  rememberBook(job) {
    if (
      job.folderRootId &&
      this.downloads.finishBook &&
      ["completed", "failed", "cancelled"].includes(job.status)
    )
      this.manifests.set(
        JSON.stringify([job.accountId, job.bookId, job.folderRootId]),
        job,
      );
  }
  async finishBooks(jobs, account) {
    if (!this.manifests.size) return;
    const running = new Set(
      jobs
        .filter(
          (j) =>
            j.folderRootId &&
            ["queued", "starting", "downloading"].includes(j.status),
        )
        .map((j) => JSON.stringify([j.accountId, j.bookId, j.folderRootId])),
    );
    for (const [key, job] of this.manifests) {
      if (job.accountId !== account.id || running.has(key)) continue;
      this.manifests.delete(key);
      try {
        await this.downloads.finishBook(job);
      } catch (error) {
        const current = await this.database.get("jobs", job.id);
        if (current?.status === "completed")
          await this.database.put("jobs", {
            ...current,
            manifestWarning: error.message,
          });
        this.changed();
      }
    }
  }
  async write(job) {
    if (
      job.runDuringPause &&
      job.status !== "queued" &&
      !ACTIVE.has(job.status)
    )
      delete job.runDuringPause;
    const previous = await this.database.get("jobs", job.id);
    const comparable = (value) => {
      const { updatedAt, ...rest } = value || {};
      return JSON.stringify(rest);
    };
    if (comparable(previous) === comparable(job)) return job;
    job.updatedAt = now();
    await this.database.put("jobs", job);
    this.rememberBook(job);
    if (
      job.audioCheck &&
      ["completed", "cancelled", "failed"].includes(job.status)
    )
      await this.release([job]);
    this.changed();
    return job;
  }
  async release(jobs, options) {
    if (!this.downloads.release) return;
    try {
      await this.downloads.release(jobs, options);
    } catch (error) {
      // Recovery retries stale temporary data at next startup.
      console.warn("Не удалось освободить временный архив", error.message);
    }
  }
  async ensureOwned(id) {
    const job = await this.database.get("jobs", id);
    if (!job || job.accountId !== this.getAccount()?.id)
      throw new Error("Загрузка не найдена для текущего аккаунта");
    return job;
  }
  // Reclassify old failures and dormant jobs without touching completed
  // files or resuming anything when a publisher lifts a restriction.
  syncRestrictions(owner, books) {
    const flags = new Map(
      books
        .filter(
          (b) =>
            b.accountId === owner && typeof b.downloadRestricted === "boolean",
        )
        .map((b) => [String(b.id), b]),
    );
    if (!flags.size) return;
    return this.serial(async () => {
      if (this.getAccount()?.id !== owner) return;
      for (const job of await this.database.all("jobs", owner)) {
        if (job.asset || this.getAccount()?.id !== owner) continue;
        const book = flags.get(String(job.bookId));
        if (!book) continue;
        if (
          book.downloadRestricted &&
          ["failed", "paused", "queued", "restored"].includes(job.status)
        ) {
          await this.write({
            ...job,
            status: "restricted",
            stage: "",
            error: null,
          });
        } else if (!book.downloadRestricted && job.status === "restricted") {
          // The new files may have entirely different IDs. A confirmed
          // restoration opens a fresh plan, never a retry of the old URL.
          if (
            book.downloadRecheck ||
            !book.formatsLoaded ||
            !book.formats?.length
          )
            continue;
          await this.write({
            ...job,
            status: "restored",
            stage: "",
            error: null,
          });
        }
      }
    });
  }
  async enqueue(items) {
    return this.serial(async () => {
      const replaced = [];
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
          if (item.audioCheck && previous?.audioCheck !== item.audioCheck)
            replaced.push({ ...item, status: "skipped" });
          skipped++;
          continue;
        }
        if (
          saved?.state === "completed" &&
          saved.presence === "present" &&
          (!item.folderRootId || saved.localRootId === item.folderRootId)
        ) {
          if (item.audioCheck && previous?.audioCheck !== item.audioCheck)
            replaced.push({ ...item, status: "skipped" });
          skipped++;
          continue;
        }
        if (item.accountId !== this.getAccount()?.id)
          throw new Error("Аккаунт изменился. Повторите выбор книг.");
        if (previous?.audioCheck && previous.audioCheck !== item.audioCheck)
          replaced.push({ ...previous, status: "superseded" });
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
      if (replaced.length) await this.release(replaced);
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
      const jobs = await this.database.all("jobs", account.id);
      await this.finishBooks(jobs, account);
      let capacity =
        Math.max(1, Math.min(6, settings.concurrency || 3)) -
        jobs.filter((j) => ACTIVE.has(j.status)).length;
      if (capacity <= 0) return;
      const pending = jobs.filter(
        (j) => j.status === "queued" && canRun(j, settings),
      );
      if (!pending.length) return;
      for (const job of pending.sort((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      )) {
        if (capacity-- <= 0) break;
        if (!canRun(job, await this.getSettings())) break;
        if (this.getAccount()?.id !== account.id) break;
        // A previously reviewed plan or paused job may predate a rights change.
        if (
          !job.asset &&
          job.bookId &&
          (await this.database.get("books", account.id + ":" + job.bookId))
            ?.downloadRestricted
        ) {
          await this.write({
            ...job,
            status: "restricted",
            error: null,
            stage: "",
          });
          capacity++;
          continue;
        }
        const starting = await this.write({
          ...job,
          status: "starting",
          ...(isCoverJob(job) && !job.folderRootId ? { coverToken: null } : {}),
          attempts: job.attempts + 1,
          startedAt: now(),
        });
        try {
          // Re-check website identity before handing each book file to Chrome.
          await this.authorize(account.id, job);
          if (this.getAccount()?.id !== account.id)
            throw new Error(
              "Аккаунт изменился. Повторите загрузку после подключения.",
            );
          const [previousItem] =
            job.downloadId == null
              ? []
              : await this.downloads.search({ id: job.downloadId });
          if (!canRun(job, await this.getSettings())) {
            await this.write({ ...starting, status: "paused" });
            break;
          }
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
      const currentSettings = await this.getSettings();
      if (
        remaining.some(
          (j) => j.status === "queued" && canRun(j, currentSettings),
        ) &&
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
            !canRun(current, await this.getSettings()) ||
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
  async applyItem(job, item, { poll = false } = {}) {
    const current = await this.database.get("jobs", job.id);
    if (!current) return;
    // A progress lookup runs outside the serial queue. Never let its snapshot
    // undo a pause, cancellation, completion or a new transfer of this file.
    if (
      poll &&
      (current.accountId !== this.getAccount()?.id ||
        current.status !== "downloading" ||
        current.downloadId !== item.id ||
        current.attempts !== job.attempts ||
        current.updatedAt !== job.updatedAt)
    )
      return;
    const next = {
      ...current,
      downloadId: item.id,
      bytesReceived: item.bytesReceived || 0,
      totalBytes: item.totalBytes > 0 ? item.totalBytes : current.totalBytes,
      actualFilename: item.filename || current.actualFilename,
      ...(item.stage || current.stage ? { stage: item.stage || "" } : {}),
    };
    if (item.state === "complete") {
      const actualSize =
        item.fileSize >= 0 ? item.fileSize : item.bytesReceived;
      const sameFolder =
        item.folderRootId && item.folderRootId === current.folderRootId;
      // Only the selected-folder writer can verify a changed representation.
      // Keep the catalogue size as part of the original checkpoint identity.
      const verified =
        sameFolder &&
        Number.isSafeInteger(actualSize) &&
        actualSize > 0 &&
        item.verifiedSize === actualSize &&
        item.bytesReceived === actualSize &&
        item.totalBytes === actualSize;
      const processed =
        sameFolder &&
        current.audio &&
        (item.tagsChanged || item.audioSource === "zip");
      const invalidSize =
        !verified &&
        !processed &&
        current.size > 0 &&
        actualSize >= 0 &&
        actualSize !== current.size;
      const verifiedHtml =
        verified && current.format === "html" && !current.asset;
      const invalidType =
        (!current.asset || isCoverJob(current)) &&
        unexpectedBookMime(downloadMime(item.mime), verifiedHtml);
      if (invalidSize || invalidType) {
        next.status = "failed";
        next.error = invalidSize
          ? `Размер не совпал: ожидалось ${current.size}, получено ${actualSize} байт`
          : "Тип ответа сервера не соответствует выбранному формату книги. Проверьте доступные форматы на ЛитРес.";
      } else {
        next.status = "completed";
        next.error = null;
        if (verified) next.verifiedSize = actualSize;
        next.completedAt = item.endTime || now();
        const details = item.audioSource
          ? {
              audioSource: item.audioSource,
              outputFormat: item.outputFormat,
              chapter: item.chapter,
              bitrate: item.bitrate,
              healthWarning: item.healthWarning,
              recovered: item.recovered,
              audioNote: item.audioNote,
              tagWarning: item.tagWarning,
              tagsChanged: item.tagsChanged,
            }
          : {};
        const extracted =
          sameFolder && current.splitMp3 && item.extractedTracks?.length
            ? item.extractedTracks
            : [];
        if (extracted.length) details.extractedCount = extracted.length;
        Object.assign(next, details);
        const previousFile = await this.database.get("files", current.id);
        const retainLocal =
          previousFile?.presenceSource === "filesystem" &&
          previousFile.downloadId === item.id;
        const saved = {
          key: current.id,
          ...details,
          accountId: current.accountId,
          bookId: current.bookId,
          fileKey: current.fileKey,
          format: current.format,
          filename: current.filename,
          path: current.path,
          actualFilename: item.filename,
          ...(item.folderRootId && item.receipt
            ? { receipt: item.receipt }
            : {}),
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
        };
        if (extracted.length) {
          const tracks = extracted.map((entry, i) => ({
            ...saved,
            ...extractedKey(current, i + 1),
            archiveKey: current.fileKey,
            track: i + 1,
            total: extracted.length,
            filename: entry.filename,
            format: entry.outputFormat,
            path: entry.path,
            localPath: entry.path,
            actualFilename: entry.path,
            size: entry.size,
            localSize: entry.size,
            expectedSize: entry.size,
            chapter: entry.chapter,
            bitrate: entry.bitrate,
            tagsChanged: entry.tagsChanged,
            tagWarning: entry.tagWarning,
            presence: "present",
            extractedCount: undefined,
          }));
          // Commit the replacement set and virtual parent atomically. A
          // delayed duplicate completion must not revert a later local edit.
          if (!retainLocal || !previousFile.optimizedTo?.length) {
            Object.assign(saved, {
              presence: "missing",
              localPath: current.path,
              actualFilename: current.path,
              optimizedTo: tracks.map((t) => t.fileKey),
            });
            await this.database.putMany("files", [saved, ...tracks]);
          }
        } else await this.database.put("files", saved);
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
      if (!job || job.status === "restricted" || job.status === "restored")
        return;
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
  // Older queues could reject an already verified HTML document on the
  // final MIME check. Never requeue it or prompt for disk access on startup.
  async restoreVerifiedHtml(job) {
    if (
      job.status !== "failed" ||
      job.format !== "html" ||
      job.asset ||
      !job.folderRootId ||
      !job.downloadId ||
      !Number.isSafeInteger(job.bytesReceived) ||
      job.bytesReceived <= 0 ||
      job.bytesReceived !== job.totalBytes ||
      job.accountId !== this.getAccount()?.id ||
      !this.downloads.verifiedHtml
    )
      return false;
    const item = await this.downloads.verifiedHtml(job).catch(() => null);
    if (!item || job.accountId !== this.getAccount()?.id) return false;
    await this.applyItem(job, item);
    return true;
  }
  async reconcile() {
    await this.serial(async () => {
      const account = this.getAccount();
      const jobs = await this.database.all("jobs");
      await this.release(jobs, { reconcile: true });
      for (const job of jobs) {
        if (job.status === "failed") {
          await this.restoreVerifiedHtml(job);
          continue;
        }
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
  async controlChange(job, action, scope) {
    const transition = (status, fields) => {
      const next = { ...job, status, ...fields };
      if (scope && status === "queued") next.runDuringPause = scope;
      else delete next.runDuringPause;
      return next;
    };
    if (action === "cancel" || action === "pause") {
      if (
        !ACTIVE.has(job.status) &&
        job.status !== "queued" &&
        !(action === "cancel" && job.status === "paused")
      )
        return;
      this.preparingCovers.get(job.id)?.abort();
      this.preparingCovers.delete(job.id);
      if (action === "cancel") {
        if (job.downloadId != null) {
          try {
            await this.downloads.cancel(job.downloadId);
          } catch (error) {
            // Chrome can drop a history entry while a command is pending.
            // A transfer still in progress must not be reported as cancelled.
            const [item] = await this.downloads.search({ id: job.downloadId });
            if (item?.state === "in_progress") throw error;
            if (item?.state === "complete") {
              await this.applyItem(job, item);
              return;
            }
          }
        }
        return transition("cancelled", { error: null });
      }
      if (job.status === "downloading" && job.downloadId != null)
        await this.downloads.pause(job.downloadId);
      return transition("paused");
    }
    // Resumed transfers go through the same account and concurrency gates.
    // Jobs added during a global pause can still be marked as queued.
    if (
      action === "resume" &&
      (job.status === "paused" ||
        (scope && job.status === "queued" && job.runDuringPause !== scope))
    )
      return transition("queued");
    if (action === "retry" && ["failed", "cancelled"].includes(job.status)) {
      const [item] =
        job.status === "cancelled" || job.downloadId == null
          ? []
          : await this.downloads.search({ id: job.downloadId });
      const resumable = item?.canResume;
      return transition("queued", {
        downloadId: resumable ? job.downloadId : null,
        error: null,
        stage: "",
        bytesReceived: resumable ? item.bytesReceived || 0 : 0,
        totalBytes: (resumable && item.totalBytes) || job.size || 0,
      });
    }
  }
  async control(id, action) {
    await this.serial(async () => {
      const scope = pauseId(await this.getSettings());
      const job = await this.ensureOwned(id);
      if (action === "retry" && (await this.restoreVerifiedHtml(job))) return;
      const next = await this.controlChange(job, action, scope);
      if (next) {
        await this.write(next);
        if (action === "retry" && next.audioCheck) await this.release([next]);
      }
    });
    void this.pump();
  }
  async controlJobs(action, accountId, ids) {
    if (!["pause", "resume", "cancel", "retry"].includes(action))
      throw new Error("Неизвестная команда для загрузок.");
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 50000 ||
      ids.some((id) => typeof id !== "string" || !id.trim() || id.length > 1024)
    )
      throw new Error("Некорректный список загрузок.");
    return this.controlBatch(action, accountId, new Set(ids));
  }
  controlAll(action, accountId) {
    return this.controlBatch(action, accountId);
  }
  async controlBatch(action, accountId, selected) {
    // Keep the whole command on one serial turn. In particular, cancelling a
    // running download must not start a queued one before its turn to cancel.
    const { error, updated } = await this.serial(async () => {
      const assertOwner = () => {
        if (!accountId || this.getAccount()?.id !== accountId)
          throw new Error("Аккаунт изменился. Повторите действие.");
      };
      assertOwner();
      const owned = await this.database.all("jobs", accountId);
      const jobs = selected
        ? owned.filter((job) => selected.has(job.id))
        : owned;
      // Validate the entire selection before affecting a single transfer.
      if (selected && jobs.length !== selected.size)
        throw new Error(
          "Часть загрузок не найдена для текущего аккаунта. Обновите список.",
        );
      // "Retry failed" explicitly starts only the failed subset, just like
      // retrying one book. Leave all other jobs and the global pause alone.
      const scope =
        selected || action === "retry"
          ? pauseId(await this.getSettings())
          : null;
      const updates = [];
      let restored = 0;
      let firstError;
      for (const job of jobs) {
        assertOwner();
        if (action === "retry" && job.status !== "failed") continue;
        try {
          if (action === "retry" && (await this.restoreVerifiedHtml(job))) {
            restored++;
            continue;
          }
          const next = await this.controlChange(job, action, scope);
          if (next) updates.push({ ...next, updatedAt: now() });
        } catch (error) {
          // An individual Chrome failure must not leave the rest running.
          firstError ??= error;
        }
      }
      if (updates.length) {
        assertOwner();
        await this.database.putMany("jobs", updates);
        for (const job of updates) this.rememberBook(job);
        if (
          (action === "retry" || action === "cancel") &&
          updates.some((j) => j.audioCheck)
        )
          await this.release(updates);
        this.changed();
      }
      return { error: firstError, updated: updates.length + restored };
    });
    if (selected || action === "resume" || action === "retry") void this.pump();
    if (error) throw error;
    return { updated };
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
      if (item)
        await this.serial(() => this.applyItem(job, item, { poll: true }));
    }
  }
}
