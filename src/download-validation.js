// Catalogue sizes may describe a previous edition. A different byte count
// needs independent evidence from the actual file, before tagging or publishing.
import { openArchiveReader } from "./archive.js";
import { topAtoms } from "./metadata-mp4.js";
import { mp3Meter } from "./mp3-quality.js";

const zipContent = {
  "fb2.zip": /\.fb2$/i,
  "rtf.zip": /\.rtf$/i,
  "html.zip": /\.html?$/i,
  "txt.zip": /\.txt$/i,
  "mp3-zip": /\.mp3$/i,
  "mp3.zip": /\.mp3$/i,
  epub: /^META-INF\/container\.xml$/i,
  "ios.epub": /^META-INF\/container\.xml$/i,
  fb3: /(?:^|\/)body\.xml$/i,
};
async function checkArchive(file, format, signal) {
  const reader = await openArchiveReader(file, { signal });
  if (
    !reader.entries.some(
      ({ name, size }) => size && zipContent[format].test(name),
    )
  )
    return false;
  // Verify CRCs and lengths by streaming. No unpacked copy on disk.
  for (const { name } of reader.entries)
    await reader.read(name, () => {}, { signal });
  return true;
}

async function checkAudio(file, signal) {
  const boxes = await topAtoms(file, 4096);
  signal?.throwIfAborted();
  const movie = boxes.find((b) => b.type === "moov");
  if (
    !movie ||
    !boxes.some((b) => b.type === "ftyp" && b.size >= b.header + 8) ||
    !boxes.some((b) => b.type === "mdat" && b.size > b.header)
  )
    return false;
  // Only read box headers, including on multi-gigabyte books.
  const children = await topAtoms(
    file.slice(movie.start + movie.header, movie.end),
    4096,
  );
  return children.some((b) => b.type === "trak" && b.size > b.header);
}

export async function checkBookFormat(file, format, signal) {
  signal?.throwIfAborted();
  if (Object.hasOwn(zipContent, format))
    return checkArchive(file, format, signal);
  if (/^(m4a|m4b|mp4)$/.test(format)) return checkAudio(file, signal);
  if (/^mp3(?:-\d+|-vbr)?$/.test(format)) {
    const meter = mp3Meter(file.size);
    for await (const chunk of file.stream()) {
      signal?.throwIfAborted();
      meter.push(chunk);
    }
    meter.result();
    return true;
  }
  const head = await file.slice(0, 8192).text();
  const tail = await file.slice(-4096).text();
  if (/^(?:a[46]\.)?pdf$/.test(format))
    return /^%PDF-\d\.\d/.test(head) && /%%EOF[\0\s]*$/.test(tail);
  if (format === "fb2")
    return /<FictionBook\b/i.test(head) && /<\/FictionBook>\s*$/i.test(tail);
  if (format === "rtf") return /^\{\\rtf\d/.test(head) && /\}\s*$/.test(tail);
  if (format === "html") {
    if (!/<html\b/i.test(head) || !/<\/html>\s*$/i.test(tail)) return false;
    // Even an exact-length response may be a login page or an interstitial.
    let carry = "";
    for await (const chunk of file
      .stream()
      .pipeThrough(new TextDecoderStream())) {
      signal?.throwIfAborted();
      const text = carry + chunk;
      if (
        /<(?:form|script|iframe|input|object|embed)\b|http-equiv\s*=\s*["']?refresh\b/i.test(
          text,
        )
      )
        return false;
      carry = text.slice(-64);
    }
    return true;
  }
  // A plain TXT or an unknown binary has no reliable end marker.
  return false;
}
