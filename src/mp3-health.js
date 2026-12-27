import { readSyncSafe, validateChanges } from "./metadata-common.js";
import { parseMp3, writeMp3 } from "./metadata-id3.js";
import { mp3Meter, mpegFrame, xingInfo } from "./mp3-quality.js";

const BLOCK = 4 * 1024 * 1024;
const hashBlock = (data) => crypto.subtle.digest("SHA-256", data);

// Same fixed-boundary digest as fingerprintFile. An inflater can deliver an
// arbitrary number of bytes per write. Neither chunk sizes nor filenames
// should influence a match.
function digest(size) {
  const buffer = new Uint8Array(Math.min(BLOCK, size));
  const chain = new Uint8Array(64);
  let used = 0,
    length = 0;
  async function flush() {
    const hash = await hashBlock(buffer.subarray(0, used));
    chain.set(new Uint8Array(hash), 32);
    chain.set(new Uint8Array(await hashBlock(chain)));
    used = 0;
  }
  return {
    async push(bytes) {
      length += bytes.length;
      if (length > size) throw Error("Размер файла изменился при проверке.");
      while (bytes.length) {
        const count = Math.min(buffer.length - used, bytes.length);
        buffer.set(bytes.subarray(0, count), used);
        used += count;
        bytes = bytes.subarray(count);
        if (used === buffer.length) await flush();
      }
    },
    async finish() {
      if (used) await flush();
      const hex = Array.from(chain.subarray(0, 32), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
      return "d1:" + length + ":" + hex;
    },
  };
}

// A second digest, excluding ID3v2 and ID3v1, is only a diagnostic. Even a
// confirmed identical MPEG stream never authorizes discarding different tags.
export async function inspectMp3Stream(
  size,
  read,
  { signal, onProgress = () => {} } = {},
) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(size) || size <= 0)
    throw Error("Пустая дорожка или неизвестный размер MP3.");
  const full = digest(size),
    audio = digest(size);
  const header = new Uint8Array(10),
    tail = new Uint8Array(128);
  const meter = mp3Meter(size);
  let failed = "",
    start = 0,
    offset = 0,
    pending = 0;
  await read(async (bytes) => {
    signal?.throwIfAborted();
    await full.push(bytes);
    const from = offset;
    offset += bytes.length;
    pending += bytes.length;
    if (pending >= BLOCK || offset === size) {
      await onProgress(pending);
      pending = 0;
      signal?.throwIfAborted();
    }
    // Keep hashing after a parse error. Byte identity is independent from
    // integrity, and damaged files can be identical inside and outside ZIP.
    if (failed) return;
    try {
      meter.push(bytes);
      if (from < 10) {
        header.set(bytes.subarray(0, 10 - from), from);
        if (offset < 10) return;
        if (header[0] === 73 && header[1] === 68 && header[2] === 51)
          start =
            10 +
            readSyncSafe(header, 6) +
            (header[3] === 4 && header[5] & 16 ? 10 : 0);
      }
    } catch (e) {
      failed = e.message;
      return;
    }
    if (size < 138) return;
    if (from < 10 && !start) await audio.push(header);
    const begin = Math.max(10, start, from);
    const end = Math.min(offset, size - 128);
    if (begin < end) await audio.push(bytes.subarray(begin - from, end - from));
    const last = Math.max(from, size - 128);
    if (last < offset)
      tail.set(bytes.subarray(last - from), last - (size - 128));
  });
  signal?.throwIfAborted();
  if (offset !== size) throw Error("Не удалось прочитать дорожку полностью.");
  const hash = await full.finish();
  if (!failed)
    try {
      meter.result();
    } catch (e) {
      failed = e.message;
    }
  const state = meter.state();
  const info = { ...state, hash, status: "ok", reason: "", issues: [] };
  if (failed) {
    info.status = state.frames >= 3 ? "damaged" : "unknown";
    info.reason = failed;
    info.issues.push({ at: state.seconds, reason: failed });
  } else {
    if (size >= 138) {
      if (!(tail[0] === 84 && tail[1] === 65 && tail[2] === 71))
        await audio.push(tail);
      info.audio = await audio.finish();
    }
    if (state.bridges)
      info.reason = "Проверены стыки частей MP3 · " + state.bridges;
  }
  signal?.throwIfAborted();
  return info;
}

async function readSlices(file, signal, write) {
  for (let start = 0; start < file.size; start += BLOCK) {
    signal?.throwIfAborted();
    const end = Math.min(start + BLOCK, file.size);
    const part = await file.slice(start, end).arrayBuffer();
    if (part.byteLength !== end - start)
      throw Error("Дорожка изменилась во время проверки.");
    await write(new Uint8Array(part));
  }
  signal?.throwIfAborted();
}

export async function prefixHash(file, size, signal) {
  if (!(size > 0 && size <= file.size))
    throw Error("Неизвестная длина части MP3.");
  const hash = digest(size);
  await readSlices(file.slice(0, size), signal, hash.push);
  const result = await hash.finish();
  signal?.throwIfAborted();
  return result;
}

// Probe the next three frames only at the diagnostic stage. The normal
// scanner never skips bad bytes and these results cannot qualify for cleanup.
function firstChain(bytes, start = 0, expected = null) {
  for (let i = start; i < bytes.length - 4; i++) {
    if (bytes[i] !== 255) continue;
    const a = mpegFrame(bytes, i);
    if (!a) continue;
    const compatible = (f) =>
      f && f.channels === a.channels && f.sampleRate === a.sampleRate;
    if (expected && !compatible(expected)) continue;
    const b = mpegFrame(bytes, i + a.length);
    if (compatible(b) && compatible(mpegFrame(bytes, i + a.length + b.length)))
      return i;
  }
  return -1;
}

// A lost tag header can leave the old artwork and some text before the
// first MPEG frame. Only a self-describing, complete stream is recoverable.
// Do not strip arbitrary leading data, a segment with audio or a junk file.
async function lostHeader(file, info, signal) {
  const head = new Uint8Array(
    await file.slice(0, Math.min(file.size, BLOCK)).arrayBuffer(),
  );
  signal?.throwIfAborted();
  if (head.length < 64 || !head.subarray(0, 16).every((v) => v === 0)) return;
  const offset = firstChain(head);
  if (offset < 16) return;
  const xing = xingInfo(head, offset);
  if (!xing?.length || !xing.frames || file.size - offset !== xing.length)
    return;
  const body = file.slice(offset);
  const payload = await inspectMp3Stream(
    body.size,
    (write) => readSlices(body, signal, write),
    { signal },
  );
  if (
    payload.status !== "ok" ||
    payload.offset ||
    payload.bridges ||
    payload.frames !== xing.frames + 1
  )
    return;
  const reason =
    "Повреждено начало тега ID3. Аудиопоток цел, можно восстановить теги.";
  return {
    ...payload,
    hash: info.hash,
    offset,
    status: "header",
    reason,
    issues: [{ at: 0, reason }],
  };
}

function time(s) {
  const total = Math.floor(Math.max(0, s));
  return [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60]
    .slice(total >= 3600 ? 0 : 1)
    .map((v) => String(v).padStart(2, "0"))
    .join(":");
}

// Recover synchronization for timestamps only. Keep work bounded on files
// with a large corrupt region or a deliberately enormous number of gaps.
async function describeGaps(file, info, signal) {
  let pos = info.position,
    at = info.seconds;
  const issues = [];
  while (pos < file.size && issues.length < 12) {
    signal?.throwIfAborted();
    let bytes = new Uint8Array(
      await file.slice(pos, pos + 65536).arrayBuffer(),
    );
    const zero = bytes.length >= 4 && bytes.subarray(0, 4).every((v) => !v);
    // A wiped suffix can span many chunks. Confirm it all the way to EOF,
    // without retaining those bytes or scanning a huge unrelated file twice.
    let zeroBytes = 0;
    while (
      bytes.length === 65536 &&
      bytes.every((v) => !v) &&
      pos + zeroBytes + bytes.length < file.size
    ) {
      zeroBytes += bytes.length;
      signal?.throwIfAborted();
      bytes = new Uint8Array(
        await file
          .slice(pos + zeroBytes, pos + zeroBytes + 65536)
          .arrayBuffer(),
      );
    }
    const resumed = firstChain(bytes, zeroBytes ? 0 : 1, info);
    const next = resumed < 0 ? -1 : zeroBytes + resumed;
    const reason = zero
      ? next === -1 &&
        pos + zeroBytes + bytes.length === file.size &&
        bytes.every((v) => !v)
        ? "Конец MP3 заполнен нулями"
        : "Внутри MP3 обнаружен обнулённый участок"
      : "Повреждена последовательность кадров MP3";
    issues.push({ at, reason });
    if (next < 0) break;
    pos += next;
    at += next / (info.bitrate * 125);
    const meter = mp3Meter(file.size - pos);
    for (let i = pos; i < file.size; i += BLOCK) {
      signal?.throwIfAborted();
      const chunk = new Uint8Array(
        await file.slice(i, i + BLOCK).arrayBuffer(),
      );
      try {
        meter.push(chunk);
      } catch {
        break;
      }
    }
    const rest = meter.state();
    if (!rest.position || rest.position === file.size - pos || !rest.frames)
      break;
    pos += rest.position;
    at += rest.seconds;
  }
  if (issues.length) {
    info.issues = issues;
    info.reason =
      issues[0].reason + " · " + issues.map((s) => time(s.at)).join(", ");
  }
}

// One preview cache per book, keyed by the immutable File snapshot. Never
// pass this cache when validating the final copy or removing an archive.
export async function inspectMp3(file, { signal, onProgress, cache } = {}) {
  signal?.throwIfAborted();
  if (cache?.has(file)) return cache.get(file);
  if (file.size === 0) {
    const reason = "Пустой файл MP3";
    return {
      ...mp3Meter(0).state(),
      status: "unknown",
      hash: await digest(0).finish(),
      reason,
      issues: [{ at: 0, reason }],
    };
  }
  let result = await inspectMp3Stream(
    file.size,
    (write) => readSlices(file, signal, write),
    { signal, onProgress },
  );
  if (result.status === "unknown" && !result.frames)
    result = (await lostHeader(file, result, signal)) || result;
  else if (
    result.status === "damaged" &&
    !result.truncated &&
    result.position < file.size
  )
    await describeGaps(file, result, signal);
  signal?.throwIfAborted();
  cache?.set(file, result);
  return result;
}

export async function repairMp3(file, health, changes, { signal } = {}) {
  signal?.throwIfAborted();
  if (health?.status !== "header" || !health.hash || !health.offset)
    throw Error(
      "Восстановление разрешено только для проверенного аудиопотока.",
    );
  validateChanges(changes);
  const fresh = await inspectMp3(file, { signal });
  if (
    fresh.status !== "header" ||
    fresh.offset !== health.offset ||
    fresh.hash !== health.hash
  )
    throw Error("Дорожка изменилась. Повторите проверку.");
  const payload = file.slice(fresh.offset);
  const output = await writeMp3(payload, changes, { legacyPlayers: true });
  const tag = await parseMp3(output);
  const check = await inspectMp3(output, { signal });
  if (
    !tag.editable ||
    !tag.end ||
    tag.warnings.length ||
    output.size - tag.end !== payload.size ||
    check.status !== "ok" ||
    !fresh.audio ||
    check.audio !== fresh.audio
  )
    throw Error("Не удалось подтвердить сохранность аудиопотока.");
  signal?.throwIfAborted();
  return output;
}
