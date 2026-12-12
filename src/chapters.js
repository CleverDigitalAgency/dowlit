// Read only the movie header and referenced text samples, never the audio body.
import { atoms, topAtoms } from "./metadata-mp4.js";
const MAX = 4096;
const find = (list, type) => list.find((a) => a.type === type)?.body;
const child = (body, type) => body && find(atoms(body), type);
function view(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
}
const uint = (b, n) => view(b).getUint32(n);
const wide = (b, n) => Number(view(b).getBigUint64(n));
function title(bytes, i) {
  const encoding =
    bytes[0] === 254 && bytes[1] === 255
      ? "utf-16be"
      : bytes[0] === 255 && bytes[1] === 254
        ? "utf-16le"
        : "utf-8";
  return (
    new TextDecoder(encoding)
      .decode(bytes)
      .replace(/\0/g, "")
      .trim()
      .slice(0, 512) || "Глава " + (i + 1)
  );
}
function nero(b) {
  if (!b || b[0] > 1) return [];
  let off = b[0] === 1 ? 8 : 4;
  const count = b[off++],
    result = [];
  for (let i = 0; i < count; i++) {
    const start = wide(b, off) / 1e7;
    off += 8;
    const len = b[off++];
    if (len === undefined || off + len > b.length) return [];
    result.push({ start, title: title(b.subarray(off, off + len), i) });
    off += len;
  }
  return result;
}
function table(bytes, stride) {
  const n = uint(bytes, 4);
  if (!n || n > MAX || 8 + n * stride > bytes.length)
    throw Error("Invalid chapter table");
  return Array.from({ length: n }, (_, i) =>
    bytes.subarray(8 + i * stride, 8 + (i + 1) * stride),
  );
}
async function quicktime(file, movie, data) {
  const tracks = movie.filter((a) => a.type === "trak").map((a) => a.body);
  const ref = tracks.map((t) => child(child(t, "tref"), "chap")).find(Boolean);
  if (!ref) return [];
  const target = tracks.find((t) => {
    const b = child(t, "tkhd");
    return b && uint(b, b[0] ? 20 : 12) === uint(ref, 0);
  });
  if (!target) return [];
  const mdia = child(target, "mdia"),
    mdhd = child(mdia, "mdhd");
  const scale = uint(mdhd, mdhd[0] ? 20 : 12);
  const list = atoms(child(child(mdia, "minf"), "stbl"));
  const sample = atoms(find(list, "stsd"), 8)[0];
  if (!scale || !["text", "tx3g"].includes(sample?.type)) return [];
  const sizes = find(list, "stsz"),
    fixed = uint(sizes, 4),
    count = uint(sizes, 8);
  if (!count || count > MAX) return [];
  const starts = [];
  let time = 0;
  for (const row of table(find(list, "stts"), 8)) {
    const n = uint(row, 0),
      delta = uint(row, 4);
    if (n > count - starts.length) return [];
    for (let i = 0; i < n; i++) {
      starts.push(time / scale);
      time += delta;
    }
  }
  if (starts.length !== count) return [];
  const large = find(list, "co64");
  const chunks = table(large || find(list, "stco"), large ? 8 : 4);
  const runs = table(find(list, "stsc"), 12);
  const result = [];
  let run = 0;
  for (let chunk = 1; chunk <= chunks.length; chunk++) {
    if (run + 1 < runs.length && uint(runs[run + 1], 0) === chunk) run++;
    const n = uint(runs[run], 4);
    if (uint(runs[run], 0) > chunk || n > count - result.length) return [];
    let off = (large ? wide : uint)(chunks[chunk - 1], 0);
    for (let j = 0; j < n; j++) {
      const i = result.length,
        size = fixed || uint(sizes, 12 + i * 4);
      if (
        size < 2 ||
        size > 65536 ||
        !data.some((d) => off >= d.start + d.header && off + size <= d.end)
      )
        return [];
      const b = new Uint8Array(
        await file.slice(off, off + Math.min(size, 2048)).arrayBuffer(),
      );
      const len = view(b).getUint16(0);
      if (len + 2 > size) return [];
      result.push({
        start: starts[i],
        title: title(b.subarray(2, 2 + len), i),
      });
      off += size;
    }
  }
  return result.length === count ? result : [];
}
const ordered = (chapters) =>
  chapters.length &&
  chapters.every(
    (c, i) =>
      Number.isFinite(c.start) &&
      c.start >= 0 &&
      (!i || c.start > chapters[i - 1].start),
  );
export async function readChapters(file) {
  if (file.name && !/\.(m4b|m4a|mp4)$/i.test(file.name)) return [];
  let fallback = [];
  try {
    const boxes = await topAtoms(file, 1024);
    const moov = boxes.find((a) => a.type === "moov");
    if (!moov || moov.size > 32 * 1024 * 1024) return [];
    const movie = atoms(
      new Uint8Array(
        await file.slice(moov.start + moov.header, moov.end).arrayBuffer(),
      ),
    );
    try {
      const ch = nero(
        child(find(movie, "udta"), "chpl") || find(movie, "chpl"),
      );
      if (ordered(ch)) fallback = ch;
    } catch {}
    // chpl has a one-byte count. A text track can describe a longer book.
    if (fallback.length && fallback.length < 255) return fallback;
    const qt = await quicktime(
      file,
      movie,
      boxes.filter((a) => a.type === "mdat"),
    );
    if (ordered(qt) && qt.length >= fallback.length) return qt;
  } catch {
    /* Unsupported or malformed chapter metadata must not prevent playback. */
  }
  return fallback;
}
