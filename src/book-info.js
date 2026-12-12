// Local overrides follow files, not paths. A shared artwork record avoids
// copying a large cover into each track (or into the portable index).
import { db } from "./db.js";
import { MAX_COVER } from "./metadata-common.js";

export const infoFields = [
  "title",
  "author",
  "narrator",
  "series",
  "seriesIndex",
  "genre",
];
const prefix = (id) => "book-info:" + id + ":";
const picture = (id, art) => "book-art:" + id + ":" + art;
const identifiers = (book) => [
  ...new Set(
    (book.localIds || book.tracks?.map((t) => t.localId) || []).filter(Boolean),
  ),
];

export async function infoForRows(rootId, storage = db) {
  const data = await storage.prefix("meta", prefix(rootId));
  return new Map(data.map((row) => [row.localId, row]));
}

export async function applyBookInfo(books, storage = db) {
  const roots = new Map();
  for (const b of books) {
    const ids = identifiers(b);
    if (!ids.length || !b.rootId) continue;
    if (!roots.has(b.rootId))
      roots.set(b.rootId, await infoForRows(b.rootId, storage));
    const records = roots.get(b.rootId);
    const saved = ids
      .map((id) => records.get(id))
      .filter(Boolean)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (!saved) continue;
    const changes = { ...saved.fields };
    if (b.manualTitle && b.manualTitle !== saved.groupTitle)
      delete changes.title;
    Object.assign(b, changes, {
      customFields: changes,
      customCover: saved.cover || "",
      customized: true,
    });
    b.searchTags = [b.searchTags, ...Object.values(changes)]
      .filter(Boolean)
      .join(" ");
  }
  return books;
}

export async function saveBookInfo(book, fields, cover, storage = db) {
  const ids = identifiers(book),
    rootId = book.rootId;
  if (!ids.length || !rootId)
    throw Error("Обновите полки перед редактированием книги.");
  const delta = { ...book.customFields };
  for (const key of infoFields) {
    if (!Object.hasOwn(fields, key)) continue;
    const value = String(fields[key] ?? "")
      .trim()
      .slice(0, 512);
    if (value !== (book[key] || "")) delta[key] = value;
  }
  if (Object.hasOwn(delta, "title") && !delta.title)
    throw Error("Укажите название книги.");
  const updates = [];
  let art = cover === null ? "" : book.customCover || "";
  if (cover) {
    if (
      !cover.size ||
      cover.size > MAX_COVER ||
      !/^image\/(jpeg|webp|png)$/.test(cover.type)
    )
      throw Error("Выберите небольшую обложку JPEG, PNG или WebP.");
    art = crypto.randomUUID();
    updates.push({ key: picture(rootId, art), blob: cover });
  }
  const updatedAt = Date.now();
  for (const localId of ids)
    updates.push({
      key: prefix(rootId) + localId,
      localId,
      fields: delta,
      cover: art,
      updatedAt,
      groupTitle: book.manualTitle || "",
    });
  await storage.putMany("meta", updates);
  await tidyArt(book, art, storage);
}
async function tidyArt(book, art, storage) {
  if (!book.customCover || book.customCover === art) return;
  const records = await infoForRows(book.rootId, storage);
  if (![...records.values()].some((r) => r.cover === book.customCover))
    await storage.delete("meta", picture(book.rootId, book.customCover));
}
export async function resetBookInfo(book, storage = db) {
  await storage.putMany(
    "meta",
    [],
    identifiers(book).map((id) => prefix(book.rootId) + id),
  );
  await tidyArt(book, "", storage);
}
export async function localCover({ rootId, customCover }, storage = db) {
  if (customCover)
    return (await storage.get("meta", picture(rootId, customCover)))?.blob;
}

export function issuesFor(book) {
  const reasons = [];
  if (book.duplicates?.length) reasons.push("Дубликат");
  if (!book.author) reasons.push("Нет автора");
  if (!book.customCover && !book.embeddedCover && !book.coverPath)
    reasons.push("Нет обложки");
  return reasons;
}
