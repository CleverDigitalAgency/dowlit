import { openArchiveReader } from "./archive.js";
import { getLibraryRootId, resolveFile } from "./local-files.js";

const MAX_HTML = 32 * 1024 * 1024;

// LitRes lists HTML and HTML.ZIP as two representations of the same file.
// Only use our completed sibling download, never a filename search on disk.
export async function htmlFromArchive(job, root, { database, signal } = {}) {
  if (
    job.format !== "html" ||
    job.asset ||
    job.fragment ||
    !database ||
    !job.accountId ||
    !job.bookId ||
    !job.folderRootId ||
    !/^\d+:[^:]+:html$/.test(job.fileKey) ||
    !/^[^/\\]+\.html$/i.test(job.filename) ||
    !Number.isSafeInteger(job.size) ||
    job.size <= 0 ||
    job.size > MAX_HTML
  )
    return null;
  signal?.throwIfAborted();
  const rootId = getLibraryRootId(root);
  if (rootId && rootId !== job.folderRootId) return null;
  const fileKey = job.fileKey + ".zip";
  const key = `${job.accountId}:${job.bookId}:${fileKey}:folder:${job.folderRootId}`;
  const saved = await database.get("files", key);
  signal?.throwIfAborted();
  if (
    !saved ||
    saved.key !== key ||
    saved.accountId !== job.accountId ||
    saved.bookId !== job.bookId ||
    saved.fileKey !== fileKey ||
    saved.localRootId !== job.folderRootId ||
    saved.format !== "html.zip" ||
    saved.state !== "completed" ||
    saved.presence !== "present" ||
    saved.presenceSource !== "filesystem" ||
    !/^folder:.+/.test(saved.downloadId) ||
    saved.downloadId === "folder:imported" ||
    saved.asset ||
    saved.fragment ||
    saved.locallyModified ||
    !/\.zip$/i.test(saved.localPath)
  )
    return null;

  try {
    const file = await (await resolveFile(root, saved.localPath)).getFile();
    if (
      file.size !== saved.localSize ||
      file.size !== saved.size ||
      (saved.localModifiedAt && file.lastModified !== saved.localModifiedAt)
    )
      return null;
    const reader = await openArchiveReader(file, { signal });
    const html = reader.entries.filter(({ name }) => /\.html?$/i.test(name));
    if (
      html.length !== 1 ||
      html[0].name !== job.filename ||
      html[0].size !== job.size
    )
      return null;
    // Do not expose any bytes until the reader has verified size and CRC.
    const chunks = [];
    await reader.read(html[0].name, (chunk) => chunks.push(chunk), { signal });
    return new Response(new Blob(chunks), {
      headers: {
        "Content-Type": "text/html",
        "Content-Disposition": "attachment",
        "Content-Length": String(job.size),
      },
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (error.name === "AbortError") throw error;
    // A removed or damaged ZIP must not block the normal download.
    return null;
  }
}
