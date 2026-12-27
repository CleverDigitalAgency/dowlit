import { db } from "./db.js";
import { isMp3, numberedMp3, formatFilenameTemplate } from "./core.js";
import { prepareDownloadAudio } from "./download-tags.js";
import { compareMp3Archive, writeMp3Entry } from "./mp3-quality.js";
import { inspectMp3 } from "./mp3-health.js";
import { checkBookFormat } from "./download-validation.js";
import { extractMp3Blob, mp3Folder } from "./zip-tracks.js";
import { bestCover } from "./cover-source.js";

// A book can occupy several queue slots. They share the ZIP, progress and
// quality decision. Pausing just one slot must not stop the other listeners.
const checks = new Map(),
  art = new Map();
export function cachedCover(id, url, fetchImpl) {
  const key = JSON.stringify([id, url]);
  if (!art.has(key)) {
    if (art.size >= 4) art.delete(art.keys().next().value);
    const request = bestCover(id, url, { fetchImpl })
      .then(({ blob }) => blob)
      .catch((error) => {
        if (art.get(key) === request) art.delete(key);
        throw error;
      });
    art.set(key, request);
  }
  return art.get(key);
}
export async function finishAudio(
  job,
  blob,
  { signal, fetchImpl, source, alternative },
) {
  const audio = job.audio;
  let healthWarning = "",
    health;
  if (isMp3(job.format)) {
    // Catalogues sometimes describe the damaged file exactly. Verify frame
    // boundaries even when both reported lengths agree with the download.
    health = await inspectMp3(blob, { signal });
    if (health.status !== "ok") {
      healthWarning = health.reason || "Не удалось подтвердить целостность MP3";
      if (
        alternative &&
        alternative.track.bitrate >= (health.bitrate || 0) &&
        alternative.track.channels >= (health.channels || 0) &&
        alternative.track.sampleRate >= (health.sampleRate || 0)
      ) {
        try {
          const candidate = await extractMp3Blob(
            alternative.archive,
            alternative.track,
            { signal },
          );
          const verified = await inspectMp3(candidate, { signal });
          if (verified.status === "ok") {
            blob = candidate;
            health = verified;
            source = alternative;
            healthWarning = "";
          }
        } catch {
          signal?.throwIfAborted();
          // An unavailable alternative must not cost us the only copy.
        }
      }
    }
  } else if (["m4a", "m4b"].includes(job.format)) {
    const valid = await checkBookFormat(blob, job.format, signal).catch(
      () => false,
    );
    signal?.throwIfAborted();
    if (!valid)
      healthWarning =
        "Не удалось подтвердить целостность " + job.format.toUpperCase();
  }
  const cover =
    !healthWarning && audio.writeTags && audio.coverUrl
      ? await cachedCover(job.bookId, audio.coverUrl, fetchImpl).catch(
          () => null,
        )
      : null;
  const data = await prepareDownloadAudio(blob, {
    ...audio,
    writeTags: !healthWarning && audio.writeTags,
    format: job.format,
    cover,
    signal,
  });
  // Accept rewritten tags only when the complete MPEG payload still matches.
  // On a failed edit the original download is preferable to silent damage.
  if (data.changed && health) {
    const tagged = await inspectMp3(data.blob, { signal });
    if (
      tagged.status !== "ok" ||
      !health.audio ||
      tagged.audio !== health.audio
    ) {
      data.blob = blob;
      data.changed = false;
      data.warning =
        "Проверка после записи тегов не пройдена. Сохранён оригинал.";
    }
  }
  const details = {
    chapter: data.chapter,
    audioSource: source?.track ? "zip" : "direct",
    audioNote: source?.reason || "",
    outputFormat: source?.outputFormat || job.format,
    bitrate: source?.track?.bitrate,
    tagsChanged: data.changed,
    tagWarning: data.warning,
    healthWarning,
    recovered: !!source?.recovered,
  };
  let path = job.folderPath || job.path;
  if (isMp3(job.format)) {
    const components = path.split("/");
    if (source?.track && components.length > 1)
      components[components.length - 2] = source.outputFormat;
    if (!audio.template)
      components[components.length - 1] = numberedMp3(
        audio.track,
        audio.total,
        data.chapter,
      );
    else if (
      audio.template.includes("{chapter}") ||
      audio.template.includes("{format}")
    ) {
      const file = {
        ...audio,
        chapter: data.chapter,
        format: details.outputFormat,
      };
      components[components.length - 1] = formatFilenameTemplate(
        { ...audio.book, id: job.bookId },
        file,
        audio.template,
      );
    }
    path = components.join("/");
  }
  return { blob: data.blob, path, details };
}
async function review(job, database, access, signal, notify) {
  const key = job.audioCheck;
  const recipe = await database.get("meta", key);
  if (
    !recipe ||
    recipe.folderRootId !== job.folderRootId ||
    recipe.accountId !== job.accountId ||
    recipe.bookId !== job.bookId
  )
    throw Error("План проверки MP3 изменился. Обновите список загрузок.");
  const resultKey = "result:" + key;
  const saved = await database.get("meta", resultKey);
  if (saved && !saved.useArchive && !recipe.requiredFormat && !saved.recovery)
    return saved;
  let result, archive;
  try {
    archive = await access.stage(recipe.archive, signal, (p) =>
      notify({
        stage: "Загружаем ZIP для проверки",
        done: p.bytesReceived,
        total: p.totalBytes,
      }),
    );
    result = await compareMp3Archive(archive, recipe.tracks, {
      signal,
      onProgress: (p) =>
        notify({
          stage: "Сравниваем дорожки",
          done: p.bytes,
          total: p.totalBytes,
        }),
    });
    if (
      saved?.useArchive &&
      (!result.useArchive ||
        saved.tracks.some(
          (track, i) =>
            result.tracks[i]?.crc !== track.crc ||
            result.tracks[i]?.size !== track.size,
        ))
    )
      throw Error(
        "Версия MP3 в ZIP изменилась. Проверьте сохранённые дорожки перед докачкой.",
      );
    // Keep a strictly matched, verified second copy available until all
    // original MP3s have passed inspection. Never pair by position alone.
    result.recovery =
      !result.useArchive &&
      !!result.tracks?.length &&
      result.tracks.length === recipe.tracks.length &&
      result.tracks.every((track, i) => {
        const direct = recipe.tracks[i];
        const seconds = Number(direct.seconds);
        const rate =
          Number(direct.bitrate) ||
          Number(/^mp3-(\d+)$/i.exec(direct.format)?.[1]);
        const bitrate = rate >= 8000 ? rate / 1000 : rate;
        return (
          seconds > 0 &&
          Math.abs(seconds - track.seconds) <= 1.05 &&
          track.bitrate >= bitrate &&
          track.sampleRate >= (direct.sampleRate || 0) &&
          track.channels >= (direct.channels || 0)
        );
      });
    if (result.useArchive || result.recovery)
      result.outputFormat = mp3Folder(result.tracks);
  } catch (error) {
    signal.throwIfAborted();
    if (
      saved?.useArchive ||
      ["AUTH", "RATE_LIMIT", "PERMISSION"].includes(error.code)
    )
      throw error;
    result = {
      useArchive: false,
      reason: "ZIP недоступен. Выбраны отдельные MP3",
      tracks: [],
    };
  }
  signal.throwIfAborted();
  if (
    recipe.requiredFormat &&
    (!result.useArchive || recipe.requiredFormat !== result.outputFormat)
  )
    throw Error(
      "В архиве нет версии ранее сохранённых дорожек. Остановили докачку, чтобы не смешивать разные издания.",
    );
  if (!saved)
    await database.put("meta", {
      ...result,
      folderRootId: job.folderRootId,
      key: resultKey,
    });
  if (!result.useArchive && !result.recovery) {
    await access.discard(recipe.archive).catch(() => {});
    return result;
  }
  return { ...result, archive };
}
export async function selectAudioSource(
  job,
  access,
  { database = db, signal, onProgress = () => {} } = {},
) {
  if (!job.audioCheck) return null;
  signal?.throwIfAborted();
  const key = job.audioCheck;
  let op = checks.get(key);
  if (!op || op.controller.signal.aborted) {
    const controller = new AbortController();
    const listeners = new Set();
    op = { controller, listeners, finished: false };
    const notify = (data) => {
      op.progress = data;
      for (const send of listeners) send(data);
    };
    op.promise = review(job, database, access, controller.signal, notify)
      .then((result) => {
        op.finished = true;
        return result;
      })
      .catch((error) => {
        if (checks.get(key) === op) checks.delete(key);
        throw error;
      });
    checks.set(key, op);
  }
  const update = ({ stage, done, total }) =>
    onProgress({
      bytesReceived: 0,
      totalBytes: job.size,
      stage:
        stage +
        (total
          ? " · " + Math.min(100, Math.floor((100 * done) / total)) + "%"
          : ""),
    });
  op.listeners.add(update);
  if (op.progress && !op.finished) update(op.progress);
  let stop;
  try {
    const abort = new Promise((_, reject) => {
      stop = () =>
        reject(
          signal.reason || new DOMException("Проверка отменена", "AbortError"),
        );
      signal?.addEventListener("abort", stop, { once: true });
    });
    const result = await Promise.race([op.promise, abort]);
    if (!result.useArchive) {
      const choice = { reason: result.reason };
      if (result.recovery && result.tracks[job.archiveIndex])
        choice.alternative = {
          track: result.tracks[job.archiveIndex],
          archive: result.archive,
          // Folder membership keeps the chapter in sequence. The measured
          // bitrate is retained independently on the catalogue row.
          outputFormat: job.format,
          reason:
            "Отдельная дорожка не прошла проверку. Сохранена проверенная копия из ZIP",
          recovered: true,
        };
      return choice;
    }
    const track = result.tracks[job.archiveIndex];
    if (!track) throw Error("Нет соответствующей дорожки в архиве");
    return {
      track,
      archive: result.archive,
      reason: result.reason,
      outputFormat: result.outputFormat,
    };
  } finally {
    signal?.removeEventListener("abort", stop);
    op.listeners.delete(update);
    if (!op.listeners.size && !op.finished) op.controller.abort();
  }
}

export async function stageAudioTrack(source, handle, { signal, onProgress }) {
  const writer = await handle.createWritable({
    keepExistingData: false,
    mode: "exclusive",
  });
  let received = 0;
  try {
    await writeMp3Entry(
      source.archive,
      source.track,
      async (bytes) => {
        await writer.write(bytes);
        received += bytes.length;
        onProgress({
          bytesReceived: received,
          totalBytes: source.track.size,
          stage: "Извлекаем MP3 из ZIP",
        });
      },
      { signal },
    );
    signal?.throwIfAborted();
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
  return received;
}

// Only persisted jobs own a probe. Reconcile holds even if Chrome stopped
// between the final write to the jobs store and removal of the temporary ZIP.
export async function releaseAudioChecks(
  jobs,
  discard,
  database = db,
  { reconcile = false } = {},
) {
  const keys = new Map();
  for (const job of jobs) {
    if (!job.audioCheck) continue;
    if (!keys.has(job.audioCheck)) keys.set(job.audioCheck, new Map());
    keys.get(job.audioCheck).set(job.id, job.status);
  }
  if (reconcile) {
    for (const row of await database.prefix("meta", "audio-check:"))
      if (!keys.has(row.key)) keys.set(row.key, new Map());
  }
  for (const [key, updates] of keys) {
    const recipe = await database.get("meta", key);
    if (!recipe) continue;
    const pending = new Set(reconcile ? [] : recipe.pending);
    const retryable = new Set(reconcile ? [] : recipe.retryable);
    for (const [id, status] of updates) {
      pending.delete(id);
      retryable.delete(id);
      if (["queued", "starting", "downloading", "paused"].includes(status))
        pending.add(id);
      if (["failed", "cancelled"].includes(status)) retryable.add(id);
    }
    recipe.pending = [...pending];
    recipe.retryable = [...retryable];
    if (pending.size) {
      recipe.cleaned = false;
      await database.put("meta", recipe);
      continue;
    }
    const flight = checks.get(key);
    if (flight && !flight.finished) {
      flight.controller.abort();
      await flight.promise.catch(() => {});
    }
    checks.delete(key);
    if (!recipe.cleaned) await discard(recipe.archive, recipe.folderRootId);
    if (retryable.size) {
      await database.put("meta", { ...recipe, cleaned: true });
      continue;
    }
    await database.delete("meta", "result:" + key);
    await database.delete("meta", key);
  }
}
