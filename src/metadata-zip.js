import { Inflate, Zip, ZipPassThrough, ZipDeflate } from "./vendor/fflate.js";
import { MAX_BOOK, utf8 } from "./metadata-common.js";
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++)
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const value of bytes) crc = crcTable[(crc ^ value) & 255] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function safeName(name) {
  if (
    !name ||
    /^[\/]/.test(name) ||
    /[\\\u0000-\u001f]/.test(name) ||
    name.split("/").some((part) => part === ".." || part === "__proto__") ||
    /^[a-z]:/i.test(name)
  )
    throw new Error("EPUB содержит небезопасный путь");
  return name;
}
export async function readBookZip(file, { epub = true } = {}) {
  if (file.size > MAX_BOOK)
    throw new Error("Поддерживаются книжные архивы не более 100 МБ");
  const bytes = new Uint8Array(await file.arrayBuffer()),
    view = new DataView(bytes.buffer);
  const u16 = (offset) => view.getUint16(offset, true),
    u32 = (offset) => view.getUint32(offset, true);
  let end = -1;
  for (
    let offset = bytes.length - 22;
    offset >= Math.max(0, bytes.length - 65557);
    offset--
  )
    if (
      u32(offset) === 0x06054b50 &&
      offset + 22 + u16(offset + 20) === bytes.length
    ) {
      end = offset;
      break;
    }
  if (end < 0) throw new Error("Повреждённый EPUB/ZIP");
  const count = u16(end + 10),
    centralSize = u32(end + 12),
    central = u32(end + 16);
  if (
    u16(end + 4) ||
    u16(end + 6) ||
    count !== u16(end + 8) ||
    count === 65535 ||
    central === 0xffffffff ||
    centralSize === 0xffffffff
  )
    throw new Error("Многотомный EPUB/ZIP64 пока не поддерживается");
  if (count > 10000 || central + centralSize > end)
    throw new Error("Некорректный каталог EPUB");
  const entries = [];
  let offset = central,
    total = 0;
  const names = new Set();
  for (let index = 0; index < count; index++) {
    if (offset + 46 > central + centralSize || u32(offset) !== 0x02014b50)
      throw new Error("Повреждённый каталог EPUB");
    const flags = u16(offset + 8),
      compression = u16(offset + 10),
      compressed = u32(offset + 20),
      size = u32(offset + 24);
    const nameLength = u16(offset + 28),
      extra = u16(offset + 30),
      comment = u16(offset + 32),
      start = u32(offset + 42);
    if (
      offset + 46 + nameLength + extra + comment > central + centralSize ||
      flags & 1 ||
      ![0, 8].includes(compression) ||
      compressed === 0xffffffff ||
      size === 0xffffffff ||
      start === 0xffffffff
    )
      throw new Error("Зашифрованный или неподдерживаемый EPUB");
    const mode = u32(offset + 38) >>> 16;
    if ((mode & 0xf000) === 0xa000)
      throw new Error("Символические ссылки внутри EPUB не поддерживаются");
    const name = safeName(
      new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(offset + 46, offset + 46 + nameLength),
      ),
    );
    if (names.has(name))
      throw new Error("EPUB содержит повторяющиеся имена файлов");
    names.add(name);
    total += size;
    if (
      total > MAX_BOOK ||
      size > MAX_BOOK ||
      (size > 1024 * 1024 && size / Math.max(1, compressed) > 500)
    )
      throw new Error(
        "Распакованный EPUB превышает безопасное ограничение 100 МБ",
      );
    if (start + 30 > central || u32(start) !== 0x04034b50)
      throw new Error("Повреждённый локальный заголовок EPUB");
    const content = start + 30 + u16(start + 26) + u16(start + 28);
    if (
      content + compressed > central ||
      u16(start + 6) & 1 ||
      u16(start + 8) !== compression
    )
      throw new Error("Повреждённая запись EPUB");
    const localName = new TextDecoder("utf-8", { fatal: true }).decode(
      bytes.subarray(start + 30, start + 30 + u16(start + 26)),
    );
    if (localName !== name)
      throw new Error("Имена в каталоге и заголовке EPUB не совпадают");
    entries.push({
      name,
      size,
      crc: u32(offset + 16),
      content,
      compressed,
      compression,
    });
    offset += 46 + nameLength + extra + comment;
  }
  if (offset !== central + centralSize)
    throw new Error("Некорректная длина каталога EPUB");
  const files = Object.create(null);
  let actualTotal = 0;
  for (const entry of entries) {
    if (!entry.compression) {
      files[entry.name] = bytes.slice(
        entry.content,
        entry.content + entry.compressed,
      );
      actualTotal += entry.compressed;
    } else {
      const chunks = [];
      let actualSize = 0;
      const inflate = new Inflate((chunk) => {
        actualSize += chunk.length;
        actualTotal += chunk.length;
        if (actualSize > entry.size || actualTotal > MAX_BOOK)
          throw new Error(
            "Распакованные данные EPUB превышают объявленный размер",
          );
        chunks.push(chunk.slice());
      });
      try {
        // Bound expansion of each compressed chunk, including archives lying about size.
        for (let consumed = 0; consumed < entry.compressed; consumed += 16384) {
          const end = Math.min(consumed + 16384, entry.compressed);
          inflate.push(
            bytes.subarray(entry.content + consumed, entry.content + end),
            end === entry.compressed,
          );
        }
        if (!entry.compressed) inflate.push(new Uint8Array(), true);
      } catch {
        throw new Error(
          "Повреждённый EPUB или превышение безопасного размера распаковки",
        );
      }
      const output = new Uint8Array(actualSize);
      let cursor = 0;
      for (const chunk of chunks) {
        output.set(chunk, cursor);
        cursor += chunk.length;
      }
      files[entry.name] = output;
    }
    if (
      actualTotal > MAX_BOOK ||
      files[entry.name].length !== entry.size ||
      crc32(files[entry.name]) !== entry.crc
    )
      throw new Error("EPUB повреждён: контрольная сумма файла не совпала");
  }
  if (
    epub &&
    (!files.mimetype ||
      new TextDecoder().decode(files.mimetype) !== "application/epub+zip")
  )
    throw new Error("Архив не является EPUB");
  return files;
}
export function writeBookZip(files) {
  let size = 0,
    failure;
  const chunks = [];
  const zip = new Zip((error, bytes) => {
    if (error) failure = error;
    else chunks.push(bytes);
  });
  // Add explicitly: integer-like ZIP names must not precede mimetype via object ordering.
  const mime = new ZipPassThrough("mimetype");
  zip.add(mime);
  mime.push(utf8.encode("application/epub+zip"), true);
  for (const [name, bytes] of Object.entries(files)) {
    size += bytes.length;
    if (size > MAX_BOOK) throw new Error("Обновлённая книга превышает 100 МБ");
    if (name !== "mimetype") {
      const entry = new ZipDeflate(safeName(name), { level: 6 });
      zip.add(entry);
      entry.push(bytes, true);
    }
  }
  zip.end();
  if (failure) throw new Error("Не удалось записать EPUB");
  return new Blob(chunks, { type: "application/epub+zip" });
}
