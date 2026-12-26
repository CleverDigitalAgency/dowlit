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

// Read frame boundaries, not a sample of the start of a track. In particular, a
// VBR file's first frame may carry a Xing header at a completely different rate.
// Only ten header bytes survive between chunks. Large ID3 images are skipped.
export function mp3Meter(size) {
  const header = new Uint8Array(10);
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

  function consumeHeader() {
    if (
      header[0] === 0x49 &&
      header[1] === 0x44 &&
      header[2] === 0x33 &&
      !frames
    ) {
      if (needed === 4) {
        needed = 10;
        return;
      }
      const [version, , flags, a, b, c, d] = header.subarray(3);
      if (version < 2 || version > 4 || (a | b | c | d) >= 128)
        throw new Error("Неверный заголовок ID3");
      skip =
        (a << 21) +
        (b << 14) +
        (c << 7) +
        d +
        (version === 4 && flags & 16 ? 10 : 0);
    } else if (
      header[0] === 0x54 &&
      header[1] === 0x41 &&
      header[2] === 0x47 &&
      size - offset === 124
    ) {
      skip = 124; // ID3v1
    } else {
      const version = (header[1] >> 3) & 3;
      const bitrate = (version === 3 ? MPEG1 : MPEG2)[header[2] >> 4];
      const hz =
        [44100, 48000, 32000][(header[2] >> 2) & 3] /
        (version === 3 ? 1 : version === 2 ? 2 : 4);
      const count = header[3] >> 6 === 3 ? 1 : 2;
      if (
        header[0] !== 255 ||
        (header[1] & 0xe6) !== 0xe2 ||
        version === 1 ||
        !bitrate ||
        !hz ||
        (header[3] & 3) === 2 ||
        (frames && (sampleRate !== hz || channels !== count))
      )
        throw new Error("Не удалось подтвердить параметры MP3");
      const duration = version === 3 ? 1152 : 576;
      skip =
        Math.floor((duration * 125 * bitrate) / hz) +
        ((header[2] >> 1) & 1) -
        4;
      if (!frames) firstBitrate = bitrate;
      else if (bitrate !== firstBitrate) constant = false;
      frames++;
      samples += duration;
      rates += bitrate;
      sampleRate = hz;
      channels = count;
    }
    used = 0;
    needed = 4;
  }

  return {
    push(data) {
      for (let pos = 0; pos < data.length; ) {
        if (skip) {
          const count = Math.min(data.length - pos, skip);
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
    result() {
      if (frames < 3 || used || skip || offset !== size)
        throw new Error("Дорожка MP3 неполная");
      return {
        bitrate: Math.round(rates / frames),
        constant,
        seconds: samples / sampleRate,
        sampleRate,
        channels,
      };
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
  if (
    !(bitrate > 0 && bitrate <= 320 && seconds > 0 && Number.isFinite(seconds))
  )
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
