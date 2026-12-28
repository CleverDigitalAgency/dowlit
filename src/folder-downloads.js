import {
  cachedCover,
  selectAudioSource,
  stageAudioTrack,
  finishAudio,
} from "./audio-delivery.js";
import { isCoverJob } from "./cover-source.js";
import { downloadMime, unexpectedBookMime } from "./download-mime.js";
import { checkBookFormat } from "./download-validation.js";
import { inspectZipTracks, extractedKey } from "./zip-tracks.js";
import { fileChapter } from "./core.js";
import { htmlFromArchive } from "./html-from-archive.js";
import {
  validateRelativePath,
  resolveFile,
  pathExists,
  fileExtension,
  getLibraryRootId,
  withLibraryLock,
  writeFileSafely,
} from "./local-files.js";

// No credentials or signed URLs are written to receipts. Each native writable
// close commits at most 8 MiB; a killed worker loses only its open transaction.
const MAX_CHECKPOINT = 8 * 1024 * 1024;
const VERSION = 1;
const locks = new Map();
const missing = (error) => error?.name === "NotFoundError";
const stop = (signal) => {
  if (signal?.aborted)
    throw (
      signal.reason || new DOMException("Загрузка приостановлена", "AbortError")
    );
};
function failure(code, message, fields = {}) {
  return Object.assign(new Error(message), { code, ...fields });
}
function abortable(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}
async function digest(value) {
  return [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
  ]
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
}
function source(job) {
  const path = validateRelativePath(job.folderPath || job.path);
  const url = new URL(job.url);
  const asset = !!job.asset;
  if (url.protocol === "data:") {
    if (!asset || !/^data:application\/json[;,]/i.test(job.url))
      throw failure(
        "URL",
        "Встроенные данные допустимы только для метаданных книги",
      );
  } else if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !(url.hostname === "litres.ru" || url.hostname.endsWith(".litres.ru"))
  ) {
    throw failure("URL", "Допустима только защищённая ссылка ЛитРес");
  }
  if (
    !asset &&
    (url.hostname !== "www.litres.ru" ||
      !/^\/download_book\//.test(url.pathname))
  )
    throw failure("URL", "Недопустимая ссылка загрузки книги");
  const size = Number(job.size);
  return {
    path,
    url,
    asset,
    expectedSize: Number.isSafeInteger(size) && size > 0 ? size : 0,
  };
}
async function identity(job) {
  const info = source(job);
  const id = [String(job.id), job.url, info.path, info.expectedSize];
  // A later explicit ZIP request must not reuse a set of extracted MP3s.
  if (job.splitMp3) id.push("mp3-tracks");
  const key = await digest(JSON.stringify(id));
  return { ...info, key };
}
async function tempDirectory(root, key, create = false) {
  try {
    const temp = await root.getDirectoryHandle(".dowlit-temp", { create });
    const downloads = await temp.getDirectoryHandle("downloads", { create });
    return await downloads.getDirectoryHandle(key, { create });
  } catch (error) {
    if (missing(error) && !create) return null;
    throw error;
  }
}
async function readReceipt(dir, key) {
  if (!dir) return null;
  try {
    const file = await (await dir.getFileHandle("receipt.json")).getFile();
    if (file.size > 16384)
      throw failure("RECEIPT", "Повреждена контрольная запись загрузки");
    const receipt = JSON.parse(await file.text());
    if (
      receipt.version !== VERSION ||
      receipt.key !== key ||
      !Number.isSafeInteger(receipt.bytesCommitted) ||
      receipt.bytesCommitted < 0
    )
      throw failure("RECEIPT", "Повреждена контрольная запись загрузки");
    if (receipt.path) validateRelativePath(receipt.path);
    return receipt;
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}
async function saveReceipt(dir, receipt) {
  const handle = await dir.getFileHandle("receipt.json", { create: true });
  const writer = await handle.createWritable({
    keepExistingData: false,
    mode: "exclusive",
  });
  try {
    await writer.write(new Blob([JSON.stringify(receipt)]));
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => {});
    throw error;
  }
}
async function partFile(dir) {
  try {
    return await (await dir.getFileHandle("part.bin")).getFile();
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}
async function exclusive(root, key, action, idleOnly = false) {
  const name = `dowlit-download:${getLibraryRootId(root) || root.name}:${key}`;
  if (idleOnly && locks.has(name)) return false;
  const previous = locks.get(name) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  locks.set(name, current);
  await previous;
  try {
    if (idleOnly && globalThis.navigator?.locks)
      return await navigator.locks.request(
        name,
        { ifAvailable: true },
        (lock) => (lock ? action() : false),
      );
    if (globalThis.navigator?.locks)
      return await navigator.locks.request(name, action);
    return await action();
  } finally {
    release();
    if (locks.get(name) === current) locks.delete(name);
  }
}

// A maintenance pass must neither wait for a live download nor open a
// second writer. The download lock always precedes the library lock.
export const withIdleDownload = (root, key, action) =>
  exclusive(root, key, action, true);
export const folderReceiptKey = async (job) => (await identity(job)).key;

// CRC is a recovery identity check, not a cryptographic assertion about LitRes.
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let value = n;
  for (let k = 0; k < 8; k++)
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  crcTable[n] = value;
}
export async function crcFile(file, signal) {
  let crc = 0xffffffff;
  const reader = file.stream().getReader();
  try {
    while (true) {
      stop(signal);
      const { value, done } = await reader.read();
      if (done) break;
      for (const byte of value)
        crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function receiptMatches(root, receipt, signal) {
  if (
    !receipt.path ||
    !Number.isSafeInteger(receipt.crc) ||
    !receipt.totalBytes
  )
    return false;
  try {
    const file = await (await resolveFile(root, receipt.path)).getFile();
    return (
      file.size === (receipt.outputBytes || receipt.totalBytes) &&
      (await crcFile(file, signal)) === receipt.crc
    );
  } catch (error) {
    if (missing(error) || error?.name === "TypeMismatchError") return false;
    throw error;
  }
}
function result(receipt, resumedBytes = 0) {
  return {
    path: receipt.path,
    size: receipt.outputBytes || receipt.totalBytes,
    ...receipt.details,
    verifiedSize: receipt.verifiedSize,
    mime: receipt.mime || "",
    resumedBytes,
    receiptKey: receipt.key,
    receiptCrc: receipt.crc,
  };
}
// Each track owns a small receipt. Keep the parent bounded even for books
// with hundreds of chapters. Never publish an unverified ZIP as a set.
async function readSplit(root, dir, receipt, signal) {
  const n = receipt.splitCount;
  if (!Number.isSafeInteger(n) || n < 1 || n > 65535) return null;
  let size = 0;
  const extractedTracks = [];
  for (let track = 1; track <= n; track++) {
    stop(signal);
    const sub = await dir
      .getDirectoryHandle("track-" + track)
      .catch((error) => {
        if (!missing(error)) throw error;
      });
    const saved = await readReceipt(sub, receipt.key + ":" + track);
    if (
      !saved ||
      saved.state !== "complete" ||
      !(await receiptMatches(root, saved, signal))
    )
      return null;
    const row = result(saved);
    size += row.size;
    extractedTracks.push(row);
  }
  return {
    complete: true,
    state: "complete",
    path: extractedTracks[0].path,
    size,
    bytesCommitted: size,
    totalBytes: size,
    verifiedSize: size,
    mime: "audio/mpeg",
    audioSource: "zip",
    extractedTracks,
    tagWarning: extractedTracks.find((t) => t.tagWarning)?.tagWarning,
    outputFormat: extractedTracks[0].outputFormat,
    audioNote: "Проверено и сохранено отдельных дорожек: " + n,
  };
}
async function splitDownloadedArchive(
  job,
  root,
  dir,
  receipt,
  raw,
  { signal, onProgress, fetchImpl, database },
) {
  const progress = (stage) =>
    onProgress({ bytesReceived: raw.size, totalBytes: raw.size, stage });
  const review = await inspectZipTracks(raw, {
    signal,
    requireOrder: true,
    onProgress: ({ bytes, totalBytes }) =>
      progress(
        "Проверяем MP3 в ZIP · " + Math.floor((100 * bytes) / totalBytes) + "%",
      ),
  });
  if (!review.useArchive) {
    // Keep the only source in full if even one chapter cannot be verified.
    return commit(root, dir, receipt, job.path, signal, 0, {
      blob: raw,
      details: {
        audioSource: "zip",
        outputFormat: job.format,
        healthWarning:
          (review.reason || "Проверка MP3 не пройдена") +
          ". Исходный ZIP сохранён для проверки.",
      },
    });
  }
  const { tracks, outputFormat } = review;
  for (const [i, entry] of tracks.entries()) {
    stop(signal);
    const track = i + 1;
    const sub = await dir.getDirectoryHandle("track-" + track, {
      create: true,
    });
    const key = receipt.key + ":" + track;
    const saved = await readReceipt(sub, key);
    progress("Сохраняем MP3 · " + track + " из " + tracks.length);
    if (
      saved?.sourceCrc === entry.crc &&
      saved.totalBytes === entry.size &&
      ["complete", "committing"].includes(saved.state) &&
      (await receiptMatches(root, saved, signal))
    ) {
      await commit(root, sub, saved, saved.path, signal, entry.size);
      continue;
    }
    // A previously completed chapter may have been renamed or retagged by
    // the user. Refuse to silently reassign a different file to its key.
    const known = await database?.get("files", extractedKey(job, track).key);
    if (known?.presence === "present")
      throw failure(
        "CONFLICT",
        "Одна из дорожек уже была изменена. Проверьте её в разделе «Файлы».",
      );
    const handle = await sub.getFileHandle("part.bin", { create: true });
    const source = { archive: raw, track: entry, outputFormat };
    const filename = entry.name.split("/").pop();
    const chapter = fileChapter(job.splitMp3.book, { filename });
    await stageAudioTrack(source, handle, { signal, onProgress: () => {} });
    const prepared = await finishAudio(
      {
        ...job,
        format: outputFormat,
        audio: {
          ...job.splitMp3,
          track,
          total: tracks.length,
          singleDisc: true,
          chapter,
        },
      },
      await handle.getFile(),
      { signal, fetchImpl, source },
    );
    if (prepared.details.healthWarning)
      throw failure("SIZE", prepared.details.healthWarning);
    prepared.details.filename = filename;
    await commit(
      root,
      sub,
      {
        version: VERSION,
        key,
        state: "ready",
        bytesCommitted: entry.size,
        totalBytes: entry.size,
        sourceCrc: entry.crc,
        mime: "audio/mpeg",
      },
      prepared.path,
      signal,
      0,
      prepared,
    );
  }
  progress("Сверяем сохранённые MP3");
  const complete = { ...receipt, splitCount: tracks.length, state: "complete" };
  const verified = await readSplit(root, dir, complete, signal);
  if (!verified)
    throw failure(
      "SIZE",
      "Не удалось проверить сохранённые дорожки. Повторите загрузку.",
    );
  await saveReceipt(dir, complete);
  await dir.removeEntry("part.bin").catch(() => {});
  return verified;
}
export async function inspectFolderDownload(job, root) {
  const { key, path } = await identity(job);
  const dir = await tempDirectory(root, key);
  const receipt = await readReceipt(dir, key);
  if (job.splitMp3 && receipt?.splitCount) {
    const tracks = await readSplit(root, dir, receipt);
    if (tracks) return tracks;
  }
  if (!receipt)
    return {
      bytesCommitted: 0,
      totalBytes: 0,
      state: "pending",
      path,
      complete: false,
    };
  const complete =
    ["complete", "committing"].includes(receipt.state) &&
    (await receiptMatches(root, receipt));
  const part = await partFile(dir);
  return {
    bytesCommitted: complete
      ? receipt.outputBytes || receipt.totalBytes
      : part?.size || 0,
    totalBytes: (complete && receipt.outputBytes) || receipt.totalBytes || 0,
    ...(complete
      ? { ...receipt.details, verifiedSize: receipt.verifiedSize }
      : {}),
    state: complete ? "complete" : "pending",
    path: receipt.path || path,
    complete,
    mime: receipt.mime || "",
  };
}
export async function discardFolderDownload(job, root) {
  const { key } = await identity(job);
  return exclusive(root, key, async () => {
    try {
      const temp = await root.getDirectoryHandle(".dowlit-temp");
      const downloads = await temp.getDirectoryHandle("downloads");
      await downloads.removeEntry(key, { recursive: true });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  });
}
async function uniquePath(root, desired) {
  if (!(await pathExists(root, desired))) return desired;
  const parts = desired.split("/"),
    name = parts.pop();
  const ext = fileExtension(name),
    suffix = ext ? `.${ext}` : "";
  const stem = suffix ? name.slice(0, -suffix.length) : name;
  const encoder = new TextEncoder();
  for (let n = 1; n <= 10000; n++) {
    const ending = ` (${n})${suffix}`;
    let base = stem;
    while (encoder.encode(base + ending).length > 255)
      base = [...base].slice(0, -1).join("");
    const candidate = [...parts, base + ending].join("/");
    if (!(await pathExists(root, candidate))) return candidate;
  }
  throw failure("CONFLICT", "Не удалось выбрать свободное имя файла");
}
async function commit(
  root,
  dir,
  receipt,
  desired,
  signal,
  resumedBytes,
  prepared,
) {
  return withLibraryLock(root, async () => {
    stop(signal);
    if (
      ["complete", "committing"].includes(receipt.state) &&
      (await receiptMatches(root, receipt, signal))
    ) {
      receipt.state = "complete";
      await saveReceipt(dir, receipt);
      await dir.removeEntry("part.bin").catch(() => {});
      return result(receipt, resumedBytes);
    }
    const part = await partFile(dir);
    if (!part || part.size !== receipt.totalBytes || !part.size)
      throw failure("SIZE", "Временный файл неполон; повторите загрузку");
    const output = prepared?.blob || part;
    receipt.crc = await crcFile(output, signal);
    receipt.outputBytes = output.size;
    if (receipt.verifiedSize === part.size) receipt.verifiedSize = output.size;
    receipt.details = prepared?.details;
    // Never trust a matching filename. Only a durable receipt plus full CRC and
    // size may recover a file committed before the worker was stopped.
    receipt.path = await uniquePath(root, desired);
    receipt.state = "committing";
    await saveReceipt(dir, receipt);
    await writeFileSafely(root, receipt.path, output, {
      backup: false,
      overwrite: false,
      signal,
      alreadyLocked: true,
    });
    receipt.state = "complete";
    await saveReceipt(dir, receipt);
    await dir.removeEntry("part.bin").catch(() => {});
    return result(receipt, resumedBytes);
  });
}
function parseLength(value) {
  if (value === null || value === undefined || value === "") return 0;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw failure("SIZE", "Некорректный размер ответа");
  return Number(value);
}
function rangeHeader(value) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value || "");
  if (!match)
    throw failure("RANGE", "Сервер вернул некорректный диапазон байтов");
  const [start, end, total] = match.slice(1).map(Number);
  if (
    ![start, end, total].every(Number.isSafeInteger) ||
    start > end ||
    end >= total
  )
    throw failure("RANGE", "Сервер вернул некорректный диапазон байтов");
  return { start, end, total };
}
function validateMime(response, asset, isData, htmlBook) {
  const mime = downloadMime(response.headers.get("content-type"));
  if (!isData && unexpectedBookMime(mime, htmlBook))
    throw failure(
      "AUTH",
      "Вместо файла получена страница входа или сообщение сервера",
    );
  if (
    asset &&
    !isData &&
    mime &&
    !mime.startsWith("image/") &&
    !mime.startsWith("application/octet-stream")
  )
    throw failure("CONTENT", "Вместо обложки получен неподдерживаемый ответ");
  return mime;
}
async function looksLikeError(file, asset, isData) {
  if (isData) return false;
  const prefix = new TextDecoder()
    .decode(await file.slice(0, 1024).arrayBuffer())
    .replace(/^\uFEFF/, "")
    .trimStart();
  return (
    /^(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(prefix) ||
    (!asset &&
      /^\{\s*"(?:error|errors|message|detail|status)"\s*:/.test(prefix))
  );
}

export async function startFolderDownload(
  job,
  root,
  {
    headers = {},
    signal,
    onProgress = () => {},
    fetchImpl = globalThis.fetch,
    checkpointBytes = MAX_CHECKPOINT,
    temporary = false,
    database,
    connectTimeoutMs = 60000,
    stallTimeoutMs = 30000,
  } = {},
) {
  const info = await identity(job);
  const cover = isCoverJob(job);
  if (!root || root.kind !== "directory")
    throw failure("PERMISSION", "Выберите рабочую папку");
  if ((await root.queryPermission({ mode: "readwrite" })) !== "granted")
    throw failure("PERMISSION", "Подтвердите доступ к выбранной рабочей папке");
  if (
    !Number.isInteger(checkpointBytes) ||
    checkpointBytes <= 0 ||
    checkpointBytes > MAX_CHECKPOINT
  )
    throw failure("CONFIG", "Контрольная точка должна быть не больше 8 МБ");
  return exclusive(root, info.key, async () => {
    stop(signal);
    const dir = await tempDirectory(root, info.key, true);
    let receipt = await readReceipt(dir, info.key);
    if (job.splitMp3 && receipt?.splitCount) {
      const tracks = await readSplit(root, dir, receipt, signal);
      if (tracks) {
        await dir.removeEntry("part.bin").catch(() => {});
        return tracks;
      }
      receipt = null;
    }
    if (
      receipt &&
      ["complete", "committing"].includes(receipt.state) &&
      (await receiptMatches(root, receipt, signal))
    )
      return commit(root, dir, receipt, info.path, signal, receipt.totalBytes);
    let part = await partFile(dir);
    if (!receipt) {
      // Unowned temporary bytes are never accepted as a download prefix.
      if (part) await dir.removeEntry("part.bin");
      part = null;
      receipt = {
        version: VERSION,
        key: info.key,
        state: "pending",
        bytesCommitted: 0,
        totalBytes: 0,
        mime: "",
        etag: "",
        lastModified: "",
        path: "",
      };
      await saveReceipt(dir, receipt);
    }
    // Archive probes never create a public ZIP or a catalogue/queue row.
    // Reuse durable checkpoints but publish only the selected track.
    let alternative;
    const finish = async (resumedBytes) => {
      stop(signal);
      const raw = await partFile(dir);
      if (!raw || raw.size !== receipt.totalBytes || !raw.size)
        throw failure("SIZE", "Временный файл неполон");
      if (temporary) return raw;
      if (job.splitMp3 && job.format === "mp3-zip")
        return splitDownloadedArchive(job, root, dir, receipt, raw, {
          signal,
          onProgress,
          fetchImpl,
          database,
        });
      let prepared;
      if (job.audio) {
        onProgress({
          bytesReceived: raw.size,
          totalBytes: raw.size,
          stage: "Проверяем аудио и теги",
        });
        prepared = await finishAudio(job, raw, {
          signal,
          fetchImpl,
          source: receipt.audioSource,
          alternative,
        });
        // An unverified changed-size response is never eligible for commit,
        // including after a restart that lost the optional archive.
        if (receipt.requireRecovery && !prepared.details.recovered) {
          await dir.removeEntry("part.bin");
          await dir.removeEntry("receipt.json");
          throw failure(
            "SIZE",
            "Не удалось подтвердить целостность MP3 и восстановить дорожку из ZIP.",
          );
        }
      }
      return commit(
        root,
        dir,
        receipt,
        prepared?.path || info.path,
        signal,
        resumedBytes,
        prepared,
      );
    };
    const ready = receipt.state === "ready" || receipt.state === "committing";
    if (ready && (!job.audioCheck || receipt.audioSource?.track))
      return finish(part?.size || 0);
    if (job.audioCheck) {
      const decision = await selectAudioSource(
        job,
        {
          stage: (archive, signal, onProgress) =>
            startFolderDownload(archive, root, {
              signal,
              headers,
              fetchImpl,
              onProgress,
              temporary: true,
              checkpointBytes,
              connectTimeoutMs,
              stallTimeoutMs,
            }),
          discard: (archive) => discardFolderDownload(archive, root),
        },
        { signal, database, onProgress },
      );
      stop(signal);
      const { archive, alternative: fallback, ...details } = decision;
      alternative = fallback;
      receipt.audioSource = details;
      if (ready && !decision.track) return finish(part?.size || 0);
      if (decision.track) {
        const handle = await dir.getFileHandle("part.bin", { create: true });
        const size = await stageAudioTrack(decision, handle, {
          signal,
          onProgress,
        });
        Object.assign(receipt, {
          bytesCommitted: size,
          totalBytes: size,
          mime: "audio/mpeg",
          state: "ready",
        });
        await saveReceipt(dir, receipt);
        return finish(0);
      }
    }
    let offset = part?.size || 0;
    // Without an entity validator, do not combine bytes from two requests.
    if (
      offset &&
      (cover ||
        receipt.restartRequired ||
        (receipt.totalBytes && offset > receipt.totalBytes) ||
        (!receipt.etag && !receipt.lastModified) ||
        info.url.protocol === "data:")
    )
      offset = 0;
    let resumedBytes = offset;
    const controller = new AbortController();
    const abort = () =>
      controller.abort(
        signal.reason ||
          new DOMException("Загрузка приостановлена", "AbortError"),
      );
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    let timer, reader, writer, response;
    const timeout = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(
        () =>
          controller.abort(
            failure(
              "TIMEOUT",
              "Сервер слишком долго не отвечает; загрузку можно продолжить",
            ),
          ),
        ms,
      );
    };
    const progress = (received, state = "downloading") =>
      onProgress({
        bytesReceived: received,
        bytesCommitted: receipt.bytesCommitted,
        totalBytes: receipt.totalBytes || info.expectedSize,
        state,
      });
    // Both a normal EOF and a confirmed 416 must pass the same checks. A
    // pending v1 receipt can still contain the old catalogue estimate.
    const accept = async (file) => {
      clearTimeout(timer);
      stop(controller.signal);
      const html = !info.asset && job.format === "html";
      const changed = info.expectedSize && info.expectedSize !== file.size;
      try {
        if (
          !html &&
          (await looksLikeError(
            file,
            info.asset,
            info.url.protocol === "data:",
          ))
        )
          throw failure(
            "AUTH",
            "Вместо книги получена страница входа или сообщение сервера",
          );
        if (changed || html) {
          onProgress({
            bytesReceived: file.size,
            totalBytes: file.size,
            stage: "Проверяем файл",
          });
          // LitRes also serves HTML as an inline document. Without a download
          // disposition require the exact decoded length as well as the format.
          if (html && !receipt.attachment && (!info.expectedSize || changed))
            throw failure(
              "SIZE",
              "Не удалось подтвердить HTML-книгу. Сохраните HTML в ZIP и повторите загрузку в ту же папку.",
            );
          let valid;
          try {
            valid =
              !info.asset && (await checkBookFormat(file, job.format, signal));
          } catch (error) {
            stop(signal);
            if (error instanceof DOMException) throw error;
            valid = false;
          }
          if (!valid && html)
            throw failure(
              "SIZE",
              "Ответ не похож на полный текст HTML-книги. Проверьте доступные форматы на ЛитРес.",
            );
          if (!valid && alternative && job.audio)
            receipt.requireRecovery = true;
          else if (!valid)
            throw failure(
              "SIZE",
              "Не удалось подтвердить целостность файла. В каталоге " +
                info.expectedSize +
                " байт, получено " +
                file.size +
                ". Обновите библиотеку и повторите загрузку.",
            );
          if (valid) receipt.verifiedSize = file.size;
        }
      } catch (error) {
        stop(signal);
        if (error.code === "AUTH" || error.code === "SIZE") {
          // Never retry a rejected complete body via 416.
          await dir.removeEntry("part.bin");
          Object.assign(receipt, {
            bytesCommitted: 0,
            totalBytes: 0,
            etag: "",
            lastModified: "",
          });
          await saveReceipt(dir, receipt);
        }
        throw error;
      }
      stop(signal);
      receipt.state = "ready";
      receipt.bytesCommitted = receipt.totalBytes = file.size;
      await saveReceipt(dir, receipt);
      const completed = await finish(resumedBytes);
      progress(file.size, "complete");
      return completed;
    };
    try {
      const requestHeaders = new Headers(info.asset ? {} : headers);
      for (const name of [
        "cookie",
        "host",
        "origin",
        "referer",
        "content-length",
        "range",
        "if-range",
      ])
        requestHeaders.delete(name);
      if (offset) {
        requestHeaders.set("Range", `bytes=${offset}-`);
        requestHeaders.set("If-Range", receipt.etag || receipt.lastModified);
      }
      timeout(connectTimeoutMs);
      try {
        if (cover) {
          // Resolve before creating the part file. A fallback can change both
          // the representation and its length, so never resume across sources.
          const blob = await abortable(
            cachedCover(job.bookId, job.url, fetchImpl),
            controller.signal,
          );
          response = new Response(blob, {
            headers: {
              "Content-Type": blob.type,
              "Content-Length": String(blob.size),
            },
          });
        } else if (job.format === "html" && !offset) {
          response = await htmlFromArchive(job, root, {
            database,
            signal: controller.signal,
          });
          if (response)
            onProgress({
              bytesReceived: 0,
              totalBytes: job.size,
              stage: "Восстанавливаем HTML из ZIP",
            });
        }
        if (!response) {
          stop(controller.signal);
          response = await abortable(
            fetchImpl(info.url.href, {
              headers: requestHeaders,
              cache: "no-store",
              credentials: info.asset ? "omit" : "include",
              redirect: info.asset ? "follow" : "error",
              signal: controller.signal,
            }),
            controller.signal,
          );
        }
      } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        if (cover) throw error;
        throw failure(
          "NETWORK",
          "Не удалось загрузить файл. Проверьте сеть; перенаправление защищённой ссылки не поддерживается.",
          { cause: error },
        );
      }
      timeout(stallTimeoutMs);
      if (
        response.type === "opaqueredirect" ||
        (response.status >= 300 && response.status < 400) ||
        (!info.asset && response.redirected) ||
        (response.url &&
          info.url.protocol !== "data:" &&
          new URL(response.url).protocol !== "https:")
      )
        throw failure(
          "REDIRECT",
          "Сервер перенаправил загрузку. Обновите библиотеку и повторите попытку.",
        );
      if (response.status === 401)
        throw failure(
          "AUTH",
          "Войдите в ЛитРес и обновите библиотеку (HTTP 401)",
          { status: 401 },
        );
      if (response.status === 403)
        throw failure(
          "FORBIDDEN",
          "ЛитРес отказал в скачивании файла (HTTP 403). Проверьте доступ к нему на странице книги.",
          { status: 403 },
        );
      if (response.status === 429)
        throw failure(
          "RATE_LIMIT",
          "ЛитРес временно ограничил загрузки. Повторите позже.",
          { status: 429, retryAfter: response.headers.get("retry-after") },
        );
      if (
        response.status === 416 &&
        offset &&
        /^bytes \*\/\d+$/.test(response.headers.get("content-range") || "")
      ) {
        const total = Number(response.headers.get("content-range").slice(8));
        const unchanged = receipt.etag
          ? response.headers.get("etag") === receipt.etag
          : receipt.lastModified &&
            response.headers.get("last-modified") === receipt.lastModified;
        if (
          unchanged &&
          total === offset &&
          (!receipt.totalBytes || total === receipt.totalBytes)
        ) {
          return await accept(part);
        }
        throw failure(
          "RANGE",
          "Сервер не подтвердил целостность сохранённой части файла",
        );
      }
      if (response.status !== 200 && response.status !== 206)
        throw failure("HTTP", `Сервер вернул HTTP ${response.status}`, {
          status: response.status,
        });
      const attachment =
        /^\s*attachment(?:\s*;|\s*$)/i.test(
          response.headers.get("content-disposition") || "",
        ) ||
        (response.status === 206 && offset > 0 && receipt.attachment);
      const mime = validateMime(
        response,
        info.asset,
        info.url.protocol === "data:",
        !info.asset &&
          job.format === "html" &&
          (attachment || info.expectedSize > 0),
      );
      const contentLength = parseLength(response.headers.get("content-length"));
      if (response.headers.has("content-length") && !contentLength)
        throw failure("SIZE", "Сервер вернул пустой ответ");
      const encoding = response.headers.get("content-encoding")?.toLowerCase();
      const encoded = encoding && encoding !== "identity";
      if (encoded && response.status === 206)
        throw failure(
          "RANGE",
          "Докачка с преобразованием содержимого не поддерживается",
        );
      const etagRaw = response.headers.get("etag") || "";
      const etag = etagRaw.startsWith("W/") ? "" : etagRaw;
      const modified = response.headers.get("last-modified") || "";
      let total;
      if (response.status === 206) {
        const range = rangeHeader(response.headers.get("content-range"));
        if (
          range.start !== offset ||
          range.end !== range.total - 1 ||
          (contentLength && contentLength !== range.end - range.start + 1) ||
          (receipt.totalBytes &&
            offset &&
            receipt.totalBytes !== range.total) ||
          (offset && receipt.etag && etag && receipt.etag !== etag) ||
          (offset &&
            !receipt.etag &&
            receipt.lastModified &&
            modified &&
            receipt.lastModified !== modified)
        )
          throw failure(
            "RANGE",
            "Диапазон или версия файла изменились; повторите загрузку",
          );
        total = range.total;
      } else {
        // A 200 response to Range is a full replacement, never an append.
        offset = 0;
        resumedBytes = 0;
        if (response.headers.has("content-range"))
          throw failure(
            "RANGE",
            "Вместо полного файла сервер вернул диапазон байтов",
          );
        // fetch decodes compressed responses. The encoded length and range
        // validators cannot be used with the resulting decoded file.
        total = encoded ? 0 : contentLength;
      }
      const handle = await dir.getFileHandle("part.bin", { create: true });
      // Clear the old version before publishing a new validator. Otherwise a
      // worker death could label the old prefix with the new response's ETag.
      if (!offset) {
        const reset = await handle.createWritable({
          keepExistingData: false,
          mode: "exclusive",
        });
        await reset.close();
      }
      receipt = {
        ...receipt,
        state: "pending",
        bytesCommitted: offset,
        totalBytes: total,
        restartRequired: false,
        verifiedSize: undefined,
        attachment,
        mime,
        etag: encoded ? "" : etag,
        lastModified: encoded ? "" : modified,
        path: "",
      };
      await saveReceipt(dir, receipt);
      writer = await handle.createWritable({
        keepExistingData: offset > 0,
        mode: "exclusive",
      });
      if (offset) await writer.seek(offset);
      let received = offset,
        pending = 0;
      const checkpoint = async (reopen) => {
        stop(controller.signal);
        await writer.close();
        writer = null;
        const actual = await handle.getFile();
        if (actual.size !== received)
          throw failure("SIZE", "Не удалось полностью записать временный файл");
        receipt.bytesCommitted = received;
        await saveReceipt(dir, receipt);
        progress(received);
        pending = 0;
        if (reopen) {
          writer = await handle.createWritable({
            keepExistingData: true,
            mode: "exclusive",
          });
          await writer.seek(received);
        }
      };
      if (!response.body) throw failure("SIZE", "Сервер вернул пустой ответ");
      reader = response.body.getReader();
      progress(received);
      while (true) {
        stop(controller.signal);
        timeout(stallTimeoutMs);
        const { value, done } = await abortable(
          reader.read(),
          controller.signal,
        );
        if (done) break;
        if (!(value instanceof Uint8Array))
          throw failure("CONTENT", "Сервер вернул неподдерживаемые данные");
        if (
          receipt.totalBytes &&
          received + value.byteLength > receipt.totalBytes
        )
          throw failure("SIZE", "Полученный файл больше ожидаемого размера");
        for (let i = 0; i < value.byteLength;) {
          stop(controller.signal);
          const count = Math.min(
            value.byteLength - i,
            checkpointBytes - pending,
          );
          await writer.write(value.subarray(i, i + count));
          received += count;
          pending += count;
          i += count;
          if (pending === checkpointBytes) await checkpoint(true);
        }
        progress(received);
      }
      if (!received || (receipt.totalBytes && received !== receipt.totalBytes))
        throw failure(
          "SIZE",
          "Файл получен не полностью; загрузку можно продолжить",
        );
      await checkpoint(false);
      return await accept(await handle.getFile());
    } catch (error) {
      if (writer) await writer.abort().catch(() => {});
      if (controller.signal.aborted) throw controller.signal.reason;
      if (error.code === "RANGE" && resumedBytes) {
        receipt.restartRequired = true;
        await saveReceipt(dir, receipt);
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      controller.abort();
      if (reader) {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      } else if (response?.body) await response.body.cancel().catch(() => {});
    }
  });
}
