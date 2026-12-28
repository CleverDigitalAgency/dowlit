// Walk only old paths supplied by completed operations. Never infer emptiness
// from scanDirectory: that view hides metadata, partial downloads and sidecars.
import { isLibrarySystemPath, validateRelativePath } from "./local-files.js";

const missing = (e) => e?.name === "NotFoundError";
const same = (a, b) => a === b || a.isSameEntry(b);
const text = new TextDecoder();
const nfc = (s) => s.normalize("NFC");

// macOS on exFAT may leave a 4 KiB AppleDouble companion after a successful
// removal. Recognise only the Chrome layout with an empty FinderInfo and
// resource fork. Finder tags, custom icons, extra attributes, and all other
// layouts block cleanup. Never strip attributes from an existing object.
export async function isDisposableSidecar(handle) {
  if (handle?.kind !== "file" || !handle.name.startsWith("._")) return false;
  const file = await handle.getFile();
  if (file.size !== 4096) return false;
  const b = new Uint8Array(await file.arrayBuffer());
  const view = new DataView(b.buffer);
  const u32 = (p) => view.getUint32(p);
  const str = (p, q) => text.decode(b.subarray(p, q));
  const empty = (p, q) => !b.subarray(p, q).some(Boolean);
  // Two directory entries: FinderInfo + attributes, and the blank resource.
  if (
    u32(0) !== 0x00051607 ||
    u32(4) !== 0x00020000 ||
    str(8, 24) !== "Mac OS X        " ||
    view.getUint16(24) !== 2 ||
    u32(26) !== 9 ||
    u32(30) !== 50 ||
    u32(34) !== 3760 ||
    u32(38) !== 2 ||
    u32(42) !== 3810 ||
    u32(46) !== 286 ||
    !empty(50, 84) ||
    str(84, 88) !== "ATTR" ||
    u32(88) !== 0 ||
    u32(92) !== 3810 ||
    u32(96) !== 184 ||
    !empty(104, 119) ||
    b[119] !== 2
  )
    return false;
  const size = u32(156);
  if (
    u32(120) !== 184 ||
    u32(124) !== 11 ||
    u32(152) !== 195 ||
    u32(100) !== 11 + size ||
    ![21, 57].includes(size) ||
    str(128, 152) !== "\0\0\x15com.apple.provenance\0" ||
    str(160, 184) !== "\0\0\x15com.apple.quarantine\0" ||
    !/^[0-9a-f]{4};[0-9a-f]{8};Chrome;(?:[0-9a-f-]{36})?$/i.test(
      str(195, 195 + size),
    ) ||
    !empty(195 + size, 3810)
  )
    return false;
  const blank = (p) =>
    u32(p) === 256 &&
    u32(p + 4) === 256 &&
    u32(p + 8) === 0 &&
    u32(p + 12) === 30;
  return (
    blank(3810) &&
    str(3826, 3872) === "This resource fork intentionally left blank   " &&
    empty(3872, 4066) &&
    blank(4066) &&
    empty(4082, 4090) &&
    view.getUint16(4090) === 28 &&
    u32(4092) === 0x001effff
  );
}

async function sidecar(parent, name) {
  try {
    return await parent.getFileHandle("._" + name);
  } catch (e) {
    if (!missing(e)) throw e;
  }
}

// Only the companion observed before removal can be collected, and only if
// macOS did not already remove it. A reappearing file OR folder wins.
export async function removeOrphanSidecar(parent, name, handle) {
  if (!handle || !name || name.startsWith(".") || handle.name !== "._" + name)
    return false;
  const current = await sidecar(parent, name);
  if (
    !current ||
    !(await same(handle, current)) ||
    !(await isDisposableSidecar(current))
  )
    return false;
  try {
    await parent.getFileHandle(name);
    return false;
  } catch (e) {
    if (!missing(e)) return false;
  }
  const last = await sidecar(parent, name);
  if (
    !last ||
    !(await same(current, last)) ||
    !(await isDisposableSidecar(last))
  )
    return false;
  await parent.removeEntry(handle.name, { recursive: false });
  return true;
}

function sourceTree(paths) {
  const tree = new Map();
  for (const path of paths) {
    try {
      validateRelativePath(path);
    } catch {
      continue;
    }
    const parts = nfc(path).split("/");
    if (isLibrarySystemPath(path) || parts.some((part) => part.startsWith(".")))
      continue;
    parts.pop();
    let node = tree;
    for (const part of parts) {
      if (!node.has(part)) node.set(part, new Map());
      node = node.get(part);
    }
  }
  return tree;
}

export async function planFolders(root, paths, { signal, onProgress } = {}) {
  const plan = [];
  const tree = sourceTree(paths);
  async function visit(parent, branches, prefix) {
    signal?.throwIfAborted();
    const entries = new Map(),
      names = new Map();
    for await (const [name, handle] of parent.entries()) {
      signal?.throwIfAborted();
      entries.set(name, handle);
      const token = nfc(name);
      names.set(token, names.has(token) ? null : name);
      if (!branches.size) return false;
    }
    const covered = new Set();
    for (const [part, children] of branches) {
      const name = names.get(part);
      const dir = entries.get(name);
      if (!name || dir?.kind !== "directory" || covered.has(name)) continue;
      const path = prefix + name;
      signal?.throwIfAborted();
      const companion = entries.get("._" + name);
      if (!(await visit(dir, children, path + "/"))) continue;
      if (companion && !(await isDisposableSidecar(companion))) continue;
      covered.add(name);
      if (companion) covered.add(companion.name);
      plan.push({ path, handle: dir, companion });
      if (plan.length % 25 === 0) onProgress?.(plan.length);
    }
    return entries.size === covered.size;
  }
  if (tree.size) await visit(root, tree, "");
  return plan;
}

async function removeEmpty(root, item, signal) {
  const parts = validateRelativePath(item.path).split("/");
  if (isLibrarySystemPath(item.path) || parts.some((p) => p.startsWith(".")))
    return false;
  const name = parts.pop();
  let parent = root;
  for (const p of parts) parent = await parent.getDirectoryHandle(p);
  const dir = await parent.getDirectoryHandle(name);
  if (!(await same(item.handle, dir))) return false;
  const current = await sidecar(parent, name);
  if (
    current &&
    (!item.companion ||
      !(await same(item.companion, current)) ||
      !(await isDisposableSidecar(current)))
  )
    return false;
  for await (const _ of dir.entries()) return false;
  signal?.throwIfAborted();
  // Even if a new child arrives after the last check, the OS refuses this.
  await parent.removeEntry(name, { recursive: false });
  if (current) await removeOrphanSidecar(parent, name, current);
  return true;
}

// Called under the same library lock as the move, or the confirmed cleanup.
export async function cleanFolders(root, plan, { signal, onProgress } = {}) {
  let removed = 0,
    skipped = 0;
  for (const item of plan) {
    if (signal?.aborted) break;
    try {
      if (await removeEmpty(root, item, signal)) removed++;
      else skipped++;
    } catch (e) {
      if (signal?.aborted) break;
      skipped++;
    }
    if ((removed + skipped) % 10 === 0)
      onProgress?.(removed + skipped, plan.length);
  }
  return { removed, skipped };
}

// Only run after all writes and journal updates have succeeded. A failure
// collecting leftover folders must not turn a committed move into a retry.
export async function pruneVacated(root, paths, result, signal) {
  if (!paths.size || result.errors.length || signal?.aborted) return;
  try {
    const plan = await planFolders(root, paths, { signal });
    if (plan.length)
      result.cleanup = await cleanFolders(root, plan, { signal });
  } catch {
    if (!signal?.aborted)
      result.cleanupWarning =
        "Остатки можно проверить в разделе «Файлы → Очистка».";
  }
}
