// Both the worker and the pages use these two small envelopes. Their contents
// are untrusted. A checksum detects damage, it does not authorize any action.
import { writeManagedFile, verifyCatalog } from "./portable-store.js";
import { db } from "./db.js";

const id = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const limit = 64 * 1024 * 1024;
const conflict = () =>
  new Error(
    "Копия данных в .dowlit изменилась. Запись остановлена, проверьте папку.",
  );
const invalid = (name) =>
  new Error(
    "Не удалось проверить .dowlit/" + name + ". Исходный файл сохранён.",
  );

async function checksum(text) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

async function decode(file, name) {
  if (file.size > limit) throw invalid(name);
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw invalid(name);
  }
  if (
    data?.schema !== 1 ||
    !id.test(data.libraryId) ||
    !id.test(data.revision) ||
    !data.value ||
    typeof data.value !== "object" ||
    Array.isArray(data.value) ||
    data.checksum !== (await checksum(JSON.stringify(data.value)))
  )
    throw invalid(name);
  return data;
}

export async function readSnapshot(root, name) {
  try {
    const dir = await root.getDirectoryHandle(".dowlit");
    const handle = await dir.getFileHandle(name);
    return await decode(await handle.getFile(), name);
  } catch (error) {
    if (error.name === "NotFoundError") return null;
    throw error;
  }
}

export async function storeSnapshot(root, name, previous, value) {
  const { libraryId } = previous;
  // The file commit and IndexedDB commit cannot be atomic together. Adopt
  // only the exact bytes we intended to publish if the last writer stopped
  // between them. A different revision still has to pass the regular guard.
  if (previous.pendingWrite) {
    const { pendingWrite, ...base } = previous;
    const current = await readSnapshot(root, name);
    previous =
      current &&
      current.libraryId === libraryId &&
      current.revision === pendingWrite.revision &&
      current.checksum === pendingWrite.checksum
        ? { ...base, ...pendingWrite }
        : base;
  }
  const text = JSON.stringify(value);
  if (!id.test(libraryId) || text.length > limit) throw invalid(name);
  const hash = await checksum(text);
  const revision = crypto.randomUUID();
  const blob = new Blob(
    [
      JSON.stringify({
        schema: 1,
        libraryId,
        revision,
        checksum: hash,
        value,
      }),
    ],
    { type: "application/json" },
  );
  if (blob.size > limit) throw invalid(name);
  const dir = await root.getDirectoryHandle(".dowlit", {
    create: !previous.revision,
  });
  function verify(current) {
    if (
      !current ||
      current.libraryId !== libraryId ||
      current.revision !== previous.revision ||
      current.checksum !== previous.checksum
    )
      throw conflict();
  }
  if (previous.revision) {
    // Don't recreate a missing snapshot, e.g. when the drive was replaced.
    const handle = await dir.getFileHandle(name);
    if (hash === previous.checksum) {
      verify(await decode(await handle.getFile(), name));
      return previous;
    }
  }
  const pendingWrite = { revision, checksum: hash, savedAt: Date.now() };
  if (previous.key) await db.put("meta", { ...previous, pendingWrite });
  await writeManagedFile(
    dir,
    name,
    blob,
    async (file) => verify(await decode(file, name)),
    { requireExisting: !!previous.revision },
  );
  return { ...previous, ...pendingWrite };
}

// A background save may race a folder disconnection or an explicit opt-out.
// Re-read permissions and bindings under the same locks as the player.
export function withSnapshot(rootId, run) {
  return navigator.locks.request("dowlit-registry", { mode: "shared" }, () =>
    navigator.locks.request("dowlit-index:" + rootId, { mode: "shared" }, () =>
      navigator.locks.request("dowlit-audio:" + rootId, async () => {
        const folder = await db.get("meta", "library-root:" + rootId);
        if (!folder?.handle) return null;
        const config = await db.get("meta", "audio-config:" + rootId);
        if (config?.blocked) throw new Error(config.blocked);
        if (config?.revision) await verifyCatalog(folder.handle, config);
        const binding = await db.get("meta", "profile:" + rootId);
        if (
          binding &&
          config?.revision &&
          binding.libraryId !== config.libraryId
        )
          throw conflict();
        return run(folder.handle, config, binding);
      }),
    ),
  );
}
