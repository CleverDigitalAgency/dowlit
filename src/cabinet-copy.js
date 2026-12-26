import { safeSegment } from "./core.js";
import {
  fileExtension,
  pathExists,
  resolveFile,
  validateRelativePath,
  writeFileSafely,
} from "./local-files.js";

// Keep complete editions together, even if chapters in different folders share names.
export function copyPaths(book, paths) {
  // Validate the entire selection before creating even the first destination.
  const remaining = new Set(book.paths);
  if (!paths.length || paths.some((path) => !remaining.delete(path)))
    throw Error("Состав книги изменился. Обновите полки.");
  const names = paths.map((p) => validateRelativePath(p).split("/").at(-1));
  const group = paths.length > 1;
  const folder = group
    ? safeSegment(
        [book.author, book.title, book.version].filter(Boolean).join(" — "),
        115,
      ) + "/"
    : "";
  const width = Math.max(3, String(names.length).length);
  return names.map((name, i) => {
    if (!group || book.kind !== "audio")
      return validateRelativePath(folder + name);
    const number = String(i + 1).padStart(width, "0");
    const extension = fileExtension(name);
    const stem = name.slice(0, -extension.length - 1);
    // The transfer follows the player's track order even after manual changes.
    // Replace an existing ordinal once, without stripping dates from titles.
    const visibleNumber = /^(\d{4,6})\s+—\s+/.exec(stem);
    const caption =
      visibleNumber && Number(visibleNumber[1]) <= names.length
        ? stem.slice(visibleNumber[0].length)
        : stem
            .replace(
              /^(?:(?:трек|глава|часть|track|part)[ _.-]*)?(?:\d{1,3}|0\d{3,5}|\d{4,6}(?=$))(?:(?:\s*[-–—._)]\s*|\s+)|$)/iu,
              "",
            )
            .trim();
    const suffix = caption ? " — " + safeSegment(caption, 220) : "";
    return validateRelativePath(folder + number + suffix + "." + extension);
  });
}
export async function copyBook(book, paths, root, target, progress, signal) {
  paths = [...paths];
  const outputs = copyPaths(book, paths);
  const completed = [];
  for (let i = 0; i < paths.length; i++) {
    signal?.throwIfAborted();
    progress(i, paths.length);
    const source = await (await resolveFile(root, paths[i])).getFile();
    const out = outputs[i];
    let name = out;
    // Keep compound extensions such as .fb2.zip recognizable on the device.
    const extension = fileExtension(out.split("/").at(-1));
    const at = extension ? out.length - extension.length - 1 : out.length;
    for (let n = 2; await pathExists(target, name); n++) {
      signal?.throwIfAborted();
      if (n > 1000) throw Error("Не удалось подобрать свободное имя файла.");
      name = out.slice(0, at) + " (" + n + ")" + out.slice(at);
    }
    await writeFileSafely(target, name, source, { overwrite: false, signal });
    completed.push(name);
    progress(i + 1, paths.length);
  }
  return completed;
}
