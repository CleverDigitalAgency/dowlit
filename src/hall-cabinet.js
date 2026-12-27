import { watchProfiles } from "./portable-client.js";
// Only the installed extension can read cabinet handles. This adapter is not
// shipped to the public demo, which uses the same renderer and reader.
import { loadCabinet, coverFor } from "./cabinet-catalog.js";
import { resolveFile } from "./local-files.js";
import { groupShelfBooks, shelfFormat } from "./shelf-books.js";

const playable = /^(?:mp3|m4a|m4b|aac|ogg|oga|wav|flac|mp4|webm|opus|weba)$/i;
const readable = (item) =>
  item.readable || /^(?:a[46]\.)?pdf$/i.test(item.extension);

export async function openCabinet({
  snapshot = null,
  rootId = snapshot?.rootId || globalThis.localStorage?.getItem("cabinet-root"),
  onProgress,
} = {}) {
  if (!rootId) throw Error("Нет активной папки");
  if (snapshot?.rootId && snapshot.rootId !== rootId)
    throw Error("Выбранная папка изменилась. Обновите полки.");
  const { root, rootName, books } =
    snapshot || (await loadCabinet(rootId, { organize: false }));
  const cards = groupShelfBooks(books);
  const rows = new Array(cards.length);
  let skipped = 0,
    completed = 0,
    next = 0;

  async function readFile(item) {
    try {
      return await (await resolveFile(root, item.path)).getFile();
    } catch {
      skipped++;
      return null;
    }
  }

  // Limit filesystem traffic. Keep the cabinet order even on a slow drive.
  async function worker() {
    while (next < cards.length) {
      const index = next++;
      const book = cards[index];
      const variants = [];
      const shared = {
        kind: book.kind,
        title: book.title,
        author: book.author,
        reader: book.narrator,
        series: book.series,
        art: index % 12,
      };
      if (book.kind === "audio") {
        // Each recording keeps the player's chapter order and edition ID.
        for (const edition of book.editions) {
          const tracks = [];
          for (const item of edition.files) {
            if (!playable.test(item.extension)) continue;
            const file = await readFile(item);
            if (file) tracks.push({ title: file.name, src: file });
          }
          if (tracks.length)
            variants.push({
              ...shared,
              id: JSON.stringify([rootId, edition.id]),
              format: edition.version || shelfFormat(edition),
              tracks,
            });
        }
      } else {
        // Only fall back to export-only documents if there is no readable
        // file left on disk. A document's ID survives changes to its path.
        for (const canRead of [true, false]) {
          if (variants.length) break;
          for (const [i, item] of book.files.entries()) {
            if (readable(item) !== canRead) continue;
            const file = await readFile(item);
            if (!file) continue;
            variants.push({
              ...shared,
              exportOnly: !canRead,
              file,
              format: shelfFormat(item),
              tracks: [],
              id: JSON.stringify([rootId, book.localIds[i] || item.path]),
            });
          }
        }
      }
      if (variants.length) {
        const cover = await coverFor(book).catch(() => null);
        for (const variant of variants) variant.cover = cover;
        rows[index] = { ...variants[0], variants };
      }
      completed++;
      onProgress?.(completed, cards.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, cards.length) }, worker));
  const library = {
    rootId,
    text: rows.filter((b) => b?.kind === "text"),
    audio: rows.filter((b) => b?.kind === "audio"),
  };
  if (!library.text.length && !library.audio.length) {
    return {
      notice: "В папке нет доступных книг. Сейчас показаны примеры.",
    };
  }
  return {
    name: rootName,
    library,
    notice: skipped
      ? "Часть файлов недоступна. Обновите папку в кабинете."
      : "",
  };
}

// UI settings written here belong to the hall's own window, including when
// embedded. The shell's watcher only observes writes in the parent window.
watchProfiles();
