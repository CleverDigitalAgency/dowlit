import { openArchiveReader } from "./archive.js";

const MPEG1 = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];
const MPEG2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const PROGRESS_INTERVAL = 4 * 1024 * 1024;
const abort = (signal) => {
  if (signal?.aborted)
    throw signal.reason || new DOMException("Проверка отменена", "AbortError");
};

// Read only Layer III frame headers at exact boundaries. This helper is
// shared with the recovery preview, which must validate every following frame.
export function mpegFrame(bytes, start = 0) {
  if (start + 4 > bytes.length || bytes[start] !== 255) return;
  const b = bytes[start + 1],
    c = bytes[start + 2],
    d = bytes[start + 3];
  const version = (b >> 3) & 3;
  const bitrate = (version === 3 ? MPEG1 : MPEG2)[c >> 4];
  const sampleRate =
    [44100, 48000, 32000][(c >> 2) & 3] /
    (version === 3 ? 1 : version === 2 ? 2 : 4);
  if (
    (b & 0xe6) !== 0xe2 ||
    version === 1 ||
    !bitrate ||
    !sampleRate ||
    (d & 3) === 2
  )
    return;
  const channels = d >> 6 === 3 ? 1 : 2;
  const samples = version === 3 ? 1152 : 576;
  const length =
    Math.floor((samples * 125 * bitrate) / sampleRate) + ((c >> 1) & 1);
  return { length, bitrate, sampleRate, samples, channels };
}

// Info/Xing is optional. When present, an intact final frame alone isn't
// sufficient evidence that an encoder's advertised audio is all there.
export function xingInfo(bytes, start = 0) {
  const frame = mpegFrame(bytes, start);
  if (!frame) return;
  const mono = frame.channels === 1;
  const side = frame.samples === 1152 ? (mono ? 17 : 32) : mono ? 9 : 17;
  const pos = start + 4 + side;
  if (pos + 16 > bytes.length || pos + 16 > start + frame.length) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset + pos, 16);
  const label = view.getUint32(0);
  if (label !== 0x496e666f && label !== 0x58696e67) return;
  const flags = view.getUint32(4);
  if (!flags || flags > 15) return;
  const frames = flags & 1 ? view.getUint32(8) : 0;
  const length = flags & 2 ? view.getUint32(flags & 1 ? 12 : 8) : 0;
  return { frames, length };
}

// Only the first 52 bytes of each segment survive between chunks. A few
// producers concatenate parts as MPEG + ID3v1 + ID3v2 + MPEG. Accept exactly
// this bridge, never seek past arbitrary junk or a hole in the stream.
export function mp3Meter(size) {
  const header = new Uint8Array(10);
  const first = new Uint8Array(52);
  let used = 0,
    needed = 4,
    offset = 0,
    skip = 0,
    frames = 0,
    samples = 0,
    rates = 0,
    sampleRate = 0,
    channels = 0,
    firstBitrate = 0,
    constant = true;
  let awaitingId3 = false,
    segmentFrames = 0,
    segmentStart = 0,
    bridges = 0,
    firstUsed = 0;
  let audioOffset = 0,
    hasFooter = false,
    truncated = false,
    initialTag = false;

  function finishSegment(end) {
    if (segmentFrames < 3) throw Error("Дорожка MP3 неполная");
    const info = xingInfo(first.subarray(0, firstUsed));
    if (!info) return;
    if (
      (info.length && info.length !== end - segmentStart) ||
      (info.frames &&
        info.frames !== segmentFrames &&
        info.frames + 1 !== segmentFrames)
    ) {
      truncated =
        info.length > end - segmentStart || info.frames > segmentFrames;
      throw Error("Длина MP3 не совпадает с заголовком Info/Xing");
    }
  }

  function consumeHeader() {
    const id3 = header[0] === 73 && header[1] === 68 && header[2] === 51;
    if (awaitingId3 && !id3) throw Error("Не найден ID3v2 на стыке частей MP3");
    if (id3 && (!frames || awaitingId3)) {
      if (needed === 4) {
        needed = 10;
        return;
      }
      if (!frames) {
        if (initialTag) throw Error("Повторный начальный тег ID3");
        initialTag = true;
      }
      const [version, , flags, a, b, c, d] = header.subarray(3);
      if (
        version < 2 ||
        version > 4 ||
        (a | b | c | d) >= 128 ||
        flags & (version === 2 ? 0x3f : version === 3 ? 0x1f : 0x0f)
      )
        throw new Error("Неверный заголовок ID3");
      skip =
        (a << 21) +
        (b << 14) +
        (c << 7) +
        d +
        (version === 4 && flags & 16 ? 10 : 0);
      if (awaitingId3) {
        if (!skip || offset + skip + 4 > size)
          throw Error("Повреждённый стык частей MP3");
        bridges++;
        awaitingId3 = false;
      }
    } else if (header[0] === 84 && header[1] === 65 && header[2] === 71) {
      finishSegment(offset - 4);
      skip = 124;
      hasFooter = size - offset === 124;
      awaitingId3 = !hasFooter;
      if (awaitingId3) segmentFrames = 0;
    } else {
      const f = mpegFrame(header);
      if (
        !f ||
        (frames && (sampleRate !== f.sampleRate || channels !== f.channels))
      )
        throw new Error("Не удалось подтвердить параметры MP3");
      if (!segmentFrames) {
        segmentStart = offset - 4;
        first.set(header.subarray(0, 4));
        firstUsed = 4;
        if (!frames) audioOffset = segmentStart;
      }
      skip = f.length - 4;
      if (!frames) firstBitrate = f.bitrate;
      else if (f.bitrate !== firstBitrate) constant = false;
      segmentFrames++;
      frames++;
      samples += f.samples;
      rates += f.bitrate;
      sampleRate = f.sampleRate;
      channels = f.channels;
    }
    used = 0;
    needed = 4;
  }
  function parameters() {
    return {
      bitrate: frames ? Math.round(rates / frames) : 0,
      constant,
      seconds: sampleRate ? samples / sampleRate : 0,
      sampleRate,
      channels,
    };
  }
  return {
    push(data) {
      for (let pos = 0; pos < data.length;) {
        if (skip) {
          const count = Math.min(data.length - pos, skip);
          if (segmentFrames === 1 && firstUsed < first.length) {
            const take = Math.min(count, first.length - firstUsed);
            first.set(data.subarray(pos, pos + take), firstUsed);
            firstUsed += take;
          }
          offset += count;
          pos += count;
          skip -= count;
        } else {
          while (used < needed && pos < data.length) {
            header[used++] = data[pos++];
            offset++;
          }
          if (used === needed) consumeHeader();
        }
      }
    },
    state() {
      const params = parameters();
      if (offset === size && skip && segmentFrames && !hasFooter)
        params.seconds =
          (samples - (sampleRate >= 32000 ? 1152 : 576)) / sampleRate;
      return {
        ...params,
        frames,
        bridges,
        offset: audioOffset,
        position: offset - used,
        truncated: truncated || (offset === size && (skip > 0 || used > 0)),
      };
    },
    result() {
      if (frames < 3 || used || skip || offset !== size || awaitingId3)
        throw Error("Дорожка MP3 неполная");
      if (!hasFooter) finishSegment(size);
      return parameters();
    },
  };
}

async function directQuality(file, signal) {
  if (file.blob) {
    const meter = mp3Meter(file.blob.size);
    const chunk = 256 * 1024;
    for (let i = 0; i < file.blob.size; i += chunk) {
      abort(signal);
      meter.push(
        new Uint8Array(await file.blob.slice(i, i + chunk).arrayBuffer()),
      );
    }
    abort(signal);
    return { ...meter.result(), tolerance: 0.15 };
  }
  const rate =
    Number(file.bitrate) || Number(/^mp3-(\d+)$/i.exec(file.format)?.[1]);
  const bitrate = rate >= 8000 ? rate / 1000 : rate;
  // Approximate duration only for a known bit rate. File size alone cannot
  // establish quality. A large embedded image can make the estimate unreliable.
  const provided = Number(file.seconds) > 0;
  const seconds = provided ? Number(file.seconds) : file.size / (125 * bitrate);
  if (!(
    bitrate > 0 &&
    bitrate <= 320 &&
    seconds > 0 &&
    Number.isFinite(seconds)
  ))
    throw new Error(
      "Недостаточно данных для сравнения длительности или битрейта",
    );
  return {
    bitrate,
    seconds,
    sampleRate: Number(file.sampleRate),
    channels: Number(file.channels),
    tolerance: provided ? 1.05 : Math.min(8, seconds * 0.02 + 0.05),
  };
}

const basename = (name) =>
  name.split("/").at(-1).normalize("NFC").toLowerCase();
function trackKey(name) {
  const stem = basename(name)
    .replace(/\.mp3$/i, "")
    .trim();
  const digits =
    /^(?:(?:часть|глава|трек|track|part|chapter)[ ._-]*)?(\d{1,6})(?:$|[ ._–—-]+[^\d])/u.exec(
      stem,
    )?.[1];
  return digits === undefined ? stem : "#" + Number(digits);
}

function align(entries, files) {
  const mp3 = entries.filter(
    (e) =>
      /\.mp3$/i.test(e.name) && !/^(?:__MACOSX\/)|(?:^|\/)\._/.test(e.name),
  );
  if (!mp3.length) throw new Error("В архиве нет дорожек MP3");
  if (!files.length) {
    const order = new Intl.Collator("ru", {
      numeric: true,
      sensitivity: "base",
    });
    return mp3.sort((a, b) => order.compare(a.name, b.name));
  }
  if (mp3.length !== files.length)
    throw new Error("Разное число дорожек в архиве и у ЛитРес");
  // Never pair tracks just by ZIP directory order (often lexical or arbitrary).
  for (const key of [basename, trackKey]) {
    const remaining = new Map(mp3.map((entry) => [key(entry.name), entry]));
    if (remaining.size !== files.length) continue;
    const ordered = files.map((file) => {
      const id = key(file.filename);
      const match = remaining.get(id);
      remaining.delete(id);
      return match;
    });
    if (ordered.every(Boolean)) return ordered;
  }
  throw new Error("Не удалось однозначно сопоставить дорожки");
}

const readers = new WeakMap();
async function readerFor(file, signal) {
  abort(signal);
  const cached = readers.get(file);
  if (cached) return cached;
  const reader = await openArchiveReader(file, { signal });
  readers.set(file, reader);
  return reader;
}

// Only replace a whole, unambiguously matched edition. At least one track
// must be better and no track can be worse. No output files are created here.
export async function compareMp3Archive(
  file,
  files = [],
  { signal, onProgress } = {},
) {
  try {
    const reader = await readerFor(file, signal);
    const entries = align(reader.entries, files);
    const totalBytes = entries.reduce((n, e) => n + e.size, 0);
    const tracks = [];
    let bytes = 0,
      lastProgress = 0,
      better = false,
      fallback = "";
    for (const entry of entries) {
      abort(signal);
      const meter = mp3Meter(entry.size);
      function progress() {
        lastProgress = bytes;
        return onProgress?.({
          completed: tracks.length,
          total: entries.length,
          bytes,
          totalBytes,
          path: entry.name,
        });
      }
      await reader.read(
        entry.name,
        (chunk) => {
          meter.push(chunk);
          bytes += chunk.length;
          if (bytes - lastProgress >= PROGRESS_INTERVAL) return progress();
        },
        { signal },
      );
      const track = { ...entry, ...meter.result() };
      if (files.length) {
        const direct = await directQuality(files[tracks.length], signal);
        if (Math.abs(track.seconds - direct.seconds) > direct.tolerance)
          fallback ||= "Разная длительность дорожек";
        if (
          track.bitrate < direct.bitrate ||
          track.sampleRate < direct.sampleRate ||
          track.channels < direct.channels
        )
          fallback ||= "В архиве есть дорожки более низкого качества";
        // A single Info/Xing frame or rounding can move a short VBR track by
        // 1 kb/s. Don't replace an edition for a difference that small.
        if (track.bitrate >= direct.bitrate + 2) better = true;
      }
      tracks.push(track);
      await progress();
      abort(signal);
    }
    if (fallback || (files.length && !better))
      return {
        useArchive: false,
        reason: fallback || "Существенного выигрыша в битрейте нет",
        tracks,
      };
    return {
      useArchive: true,
      reason: files.length
        ? "Битрейт MP3 в архиве выше"
        : "Проверены MP3 из архива",
      tracks,
    };
  } catch (error) {
    abort(signal);
    if (error?.name === "AbortError") throw error;
    return {
      useArchive: false,
      reason: error.message || "Не удалось проверить архив",
      tracks: [],
    };
  }
}

// 'track' can be persisted across worker restarts. Re-bind it by name, size
// and checksum to the selected ZIP before streaming into a temporary writer.
// The caller closes that writer only on success, or aborts it on any error.
export async function writeMp3Entry(file, track, write, { signal } = {}) {
  const reader = await readerFor(file, signal);
  const entry = reader.entries.find((e) => e.name === track.name);
  if (
    !entry ||
    !/\.mp3$/i.test(entry.name) ||
    entry.size !== track.size ||
    entry.crc !== track.crc
  )
    throw new Error("Содержимое архива изменилось после проверки");
  await reader.read(entry.name, write, { signal });
}
