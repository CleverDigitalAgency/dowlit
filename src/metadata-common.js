export const FIELDS = [
  "title",
  "artist",
  "album",
  "albumArtist",
  "composer",
  "narrator",
  "genre",
  "year",
  "track",
  "disc",
  "comment",
  "language",
  "series",
  "seriesIndex",
];
export const BOOK_FIELDS = [
  "title",
  "artist",
  "genre",
  "year",
  "comment",
  "language",
  "series",
  "seriesIndex",
];
export const MAX_TAG = 64 * 1024 * 1024;
export const MAX_BOOK = 100 * 1024 * 1024;
export const MAX_COVER = 20 * 1024 * 1024;
export const utf8 = new TextEncoder();
export const emptyFields = (fields = BOOK_FIELDS) =>
  Object.fromEntries(fields.map((field) => [field, ""]));
// Both ID3 user text and iTunes freeforms can name the voice independently
// of the work's composer. Preserve unrelated custom tags verbatim.
export const isNarratorTag = (name) =>
  /^(?:readers?|narrators?)$/i.test(name?.trim() || "");
// AppleDouble sidecars on removable drives can have the exact same audio
// or book extension as their originals. Reject them before format detection.
const systemEntry =
  /^(?:\.DS_Store|\.AppleDouble|\.Spotlight-V100|\.Trashes|\.Trash(?:-\d+)?|\.fseventsd|__MACOSX|\$RECYCLE\.BIN|System Volume Information|Thumbs\.db|desktop\.ini)$/i;
export const isLibrarySystemPath = (path) =>
  typeof path === "string" &&
  path
    .split("/")
    .some((name) => name.startsWith("._") || systemEntry.test(name));
export function concat(...parts) {
  const output = new Uint8Array(
    parts.reduce((sum, part) => sum + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}
export function ascii(bytes, start = 0, end = bytes.length) {
  let value = "";
  for (let i = start; i < end; i++) value += String.fromCharCode(bytes[i]);
  return value;
}
export const asciiBytes = (text) =>
  Uint8Array.from(text, (character) => character.charCodeAt(0));
export function uint32(value) {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}
export function read32(bytes, offset) {
  if (offset < 0 || offset + 4 > bytes.length)
    throw new Error("Повреждённый размер блока метаданных");
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(0);
}
export function syncSafe(value) {
  return Uint8Array.of(
    (value >>> 21) & 127,
    (value >>> 14) & 127,
    (value >>> 7) & 127,
    value & 127,
  );
}
export function readSyncSafe(bytes, offset) {
  if (
    offset + 4 > bytes.length ||
    bytes.subarray(offset, offset + 4).some((value) => value & 128)
  )
    throw new Error("Некорректный размер ID3");
  return (
    (bytes[offset] << 21) |
    (bytes[offset + 1] << 14) |
    (bytes[offset + 2] << 7) |
    bytes[offset + 3]
  );
}
export function base64Encode(bytes) {
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 16384)
    text += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  return btoa(text);
}
export function base64Decode(text) {
  const compact = text.replace(/\s/g, "");
  if (compact.length > MAX_COVER * 1.4)
    throw new Error("Обложка превышает ограничение 20 МБ");
  return Uint8Array.from(atob(compact), (char) => char.charCodeAt(0));
}
export function validateChanges(changes, supported = FIELDS) {
  if (!changes || typeof changes !== "object" || Array.isArray(changes))
    throw new Error("Ожидается список изменений метаданных");
  for (const [key, value] of Object.entries(changes)) {
    if (key === "cover") {
      if (value === null) continue;
      if (
        !(value?.data instanceof Uint8Array) ||
        !["image/jpeg", "image/png"].includes(value.mime)
      )
        throw new Error("Обложка должна быть изображением JPEG или PNG");
      if (!value.data.length || value.data.length > MAX_COVER)
        throw new Error("Размер обложки должен быть от 1 байта до 20 МБ");
      const png =
        value.data.length >= 8 &&
        ascii(value.data, 1, 4) === "PNG" &&
        value.data[0] === 137;
      const jpeg =
        value.data.length >= 3 &&
        value.data[0] === 255 &&
        value.data[1] === 216 &&
        value.data[2] === 255;
      if (!(value.mime === "image/png" ? png : jpeg))
        throw new Error("Содержимое обложки не соответствует формату JPEG/PNG");
      continue;
    }
    if (!supported.includes(key))
      throw new Error(`Поле «${key}» не поддерживается этим форматом`);
    if (
      typeof value !== "string" ||
      value.length > 100_000 ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)
    )
      throw new Error(`Недопустимое значение поля «${key}»`);
  }
}
