// A part number, a copy of the album title or a provider filename is not a
// chapter name. Use the same rule for preview, downloaded tags and migration.
const fold = (s) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replaceAll("ё", "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ");
const ordinal =
  /^(?:(?:глава|часть|дорожка|трек|диск|chapter|part|audio|track|disc|cd)[\s._№#-]*\d{1,6}(?:\s*\/\s*\d{1,6})?|[[(]\d{1,6}[\])]|0\d{1,5}|\d{1,3}(?=[.:\-_–—)]|\s+[-–—]))(?:$|[\s.:)_–—-]+)/iu;

export function chapterName(value, book = {}) {
  if (typeof value !== "string" || value.length > 1024) return "";
  const fromFile = /\.(?:mp3|m4[ab]|mp4)$/i.test(value.trim());
  let text = value
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.(?:mp3|m4[ab]|mp4)$/i, "")
    .replace(/\s*\[\d+-[a-f\d]{6,}\]$/i, "")
    .trim();
  if (fromFile) text = text.replace(/^\d{1,3}\s+(?=\p{L})/u, "");
  if (
    /https?:\/\/|www\.|^(?:[a-z]:[\\/]|[\\/]|\.{1,2}[\\/])|\ufffd/iu.test(text)
  )
    return "";
  const title = typeof book?.title === "string" ? book.title.trim() : "";
  const titles = [title, title.split(/[.:]\s+/)[0], book?.album];
  const names = new Set(
    titles.filter(Boolean).map((s) => fold(String(s)).trim()),
  );
  for (let pass = 0; pass < 4; pass++) {
    if (names.has(fold(text).trim())) return "";
    const next = text.replace(ordinal, "").trim();
    if (next !== text) {
      text = next;
      continue;
    }
    const prefix = titles.find(
      (name) =>
        typeof name === "string" &&
        name &&
        text.toLowerCase().startsWith(name.toLowerCase()) &&
        /^(?:\s+[-–—]\s+|[.:]\s+)/.test(text.slice(name.length)),
    );
    if (prefix) {
      text = text.slice(prefix.length).replace(/^[\s.:\-–—]+/, "");
      continue;
    }
    break;
  }
  text = text.replace(/[_\s]+/gu, " ").trim();
  const key = fold(text).trim();
  if (
    !/\p{L}/u.test(key) ||
    names.has(key) ||
    names.has(key.replace(/ \d+$/, "")) ||
    /^(?:unknown(?: title| track)?|untitled|без названия|неизвестн(?:ая дорожка|ый трек)|track|трек|audio)(?: \d+)?$/u.test(
      key,
    ) ||
    /^[a-f0-9]{16,}$/i.test(key)
  )
    return "";
  return text;
}
