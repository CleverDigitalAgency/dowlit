// Only the installed extension can read cabinet handles. This adapter is not
// shipped to the public demo, which uses the same renderer and reader.
import { loadCabinet, coverFor } from "./cabinet-catalog.js";
import { resolveFile } from "./local-files.js";

const playable = /^(?:mp3|m4a|m4b|aac|ogg|oga|wav|flac|mp4|webm|opus|weba)$/i;

export async function openCabinet() {
  const rootId = localStorage.getItem("cabinet-root");
  if (!rootId) throw Error("Нет активной папки");
  const { root, rootName, books } = await loadCabinet(rootId, {
    organize: false,
  });
  const rows = new Array(books.length);
  let skipped = 0,
    next = 0;

  // Limit filesystem traffic. Keep the cabinet order even on a slow drive.
  async function worker() {
    while (next < books.length) {
      const index = next++;
      const book = books[index];
      const audio = book.kind === "audio";
      const formats = [];
      for (const [i, item] of book.files.entries()) {
        if (
          audio
            ? !playable.test(item.extension)
            : !item.readable && item.extension !== "pdf"
        )
          continue;
        try {
          const file = await (await resolveFile(root, item.path)).getFile();
          formats.push({
            file,
            format: item.extension.toUpperCase(),
            localId: book.localIds[i] || item.path,
          });
        } catch {
          skipped++;
        }
      }
      if (!formats.length) continue;
      const shared = {
        kind: book.kind,
        title: book.title,
        author: book.author,
        reader: book.narrator,
        series: book.series,
        art: index % 12,
        cover: await coverFor(book).catch(() => null),
      };
      const id = JSON.stringify([rootId, book.id]);
      if (audio) {
        rows[index] = {
          ...shared,
          id,
          format: book.version || formats[0].format,
          tracks: formats.map(({ file }) => ({ title: file.name, src: file })),
        };
      } else {
        const variants = formats.map(({ file, format, localId }) => ({
          ...shared,
          file,
          format,
          tracks: [],
          id: JSON.stringify([rootId, localId]),
        }));
        rows[index] = { ...variants[0], variants };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, books.length) }, worker));
  const library = {
    rootId,
    text: rows.filter((b) => b?.kind === "text"),
    audio: rows.filter((b) => b?.kind === "audio"),
  };
  if (!library.text.length && !library.audio.length) {
    return {
      notice:
        "В папке нет доступных для чтения или прослушивания книг. Сейчас показаны примеры.",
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
