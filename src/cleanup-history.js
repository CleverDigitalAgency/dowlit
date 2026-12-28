import { resolveFile } from "./local-files.js";
export function booksById(files, id) {
  const books = new Map();
  for (const file of files) {
    if (!file || file.localRootId !== id || !file.bookId || !file.fileKey)
      continue;
    const key = String(file.bookId);
    if (!books.has(key)) books.set(key, new Map());
    const records = books.get(key);
    records.set(file.fileKey, records.has(file.fileKey) ? null : file);
  }
  return books;
}

export async function manifest(handle) {
  const file = await handle.getFile();
  if (file.size > 8 * 1024 * 1024) return;
  const book = JSON.parse(await file.text());
  if (book?.schemaVersion === 1 && book.id && Array.isArray(book.files))
    return book;
}

// The extension may have been reinstalled. Recover old names from original
// book.json copies only when the same book is still registered and present.
// Never include any path inside the backup tree itself.
export async function previousNames(root, known, books, paths, signal, onBook) {
  let backups;
  try {
    backups = await root.getDirectoryHandle(".dowlit-backups");
  } catch (e) {
    if (e.name === "NotFoundError") return;
    throw e;
  }
  async function visit(dir, prefix, depth, originals) {
    for await (const [name, handle] of dir.entries()) {
      signal?.throwIfAborted();
      if (name.startsWith(".")) continue;
      if (handle.kind === "directory" && depth < 40) {
        await visit(handle, prefix + name + "/", depth + 1, originals);
        continue;
      }
      if (name !== "book.json" || !prefix || handle.kind !== "file") continue;
      try {
        const old = await manifest(handle);
        const records = books.get(String(old?.id));
        const current = records?.get("metadata");
        if (
          !old ||
          current?.presence !== "present" ||
          !current.localPath?.endsWith("/book.json")
        )
          continue;
        const live = await manifest(await resolveFile(root, current.localPath));
        if (!live || String(live.id) !== String(old.id)) continue;
        const active = new Set(
          live.files.filter((f) => f && !f.fragment).map((f) => f.key),
        );
        const base = prefix.normalize("NFC");
        onBook?.({ old, live, base, records, originals });
        paths?.add(prefix + name);
        for (const f of old.files) {
          if (
            !f?.key ||
            f.fragment ||
            !records.get(f.key) ||
            !active.has(f.key)
          )
            continue;
          if (
            typeof f.path === "string" &&
            f.path.normalize("NFC").startsWith(base)
          )
            paths?.add(f.path);
        }
      } catch {
        /* Unrecognised or unreadable backups confer no ownership. */
      }
    }
  }
  for await (const [op, dir] of backups.entries()) {
    signal?.throwIfAborted();
    if (
      dir.kind !== "directory" ||
      known.has(op) ||
      !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(op)
    )
      continue;
    let originals;
    try {
      originals = await dir.getDirectoryHandle("originals");
    } catch (e) {
      if (e.name === "NotFoundError") continue;
      throw e;
    }
    await visit(originals, "", 0, originals);
  }
}
