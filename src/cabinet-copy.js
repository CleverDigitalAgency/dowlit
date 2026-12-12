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
  return names.map((n, i) =>
    validateRelativePath(
      folder +
        (group && book.kind === "audio"
          ? String(i + 1).padStart(
              Math.max(2, String(names.length).length),
              "0",
            ) + " — "
          : "") +
        n,
    ),
  );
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
