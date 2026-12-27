import { db } from "./db.js";
import {
  fileExtension,
  isLibrarySystemPath,
  matchPaths,
  resolveFile,
  resolveSpelling,
} from "./local-files.js";
import { commitFileIdentities } from "./reader-store.js";

const chunkSize = 4 * 1024 * 1024;
const key = (rootId) => "file-identity:" + rootId;
const tracked = new Set(["audio", "text", "archive"]);

// WebCrypto's digest has no incremental API. Chain fixed-size SHA-256 blocks
// so the middle of a multi-GB audiobook is checked too, with constant memory.
// The version includes the chunking rule. Names and timestamps are not hashed.
export async function fingerprintFile(file, { signal, onChunk } = {}) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(file?.size) || file.size < 0)
    throw new TypeError("Не удалось определить размер файла.");
  const chain = new Uint8Array(64);
  for (let start = 0; start < file.size; start += chunkSize) {
    signal?.throwIfAborted();
    const end = Math.min(file.size, start + chunkSize);
    const block = await file.slice(start, end).arrayBuffer();
    if (block.byteLength !== end - start)
      throw new Error("Файл изменился во время чтения.");
    signal?.throwIfAborted();
    chain.set(new Uint8Array(await crypto.subtle.digest("SHA-256", block)), 32);
    chain.set(new Uint8Array(await crypto.subtle.digest("SHA-256", chain)));
    onChunk?.(new Uint8Array(block));
  }
  signal?.throwIfAborted();
  const digest = Array.from(chain.subarray(0, 32), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return "d1:" + file.size + ":" + digest;
}

export async function cachedInventory(rootId) {
  const stored = await db.get("meta", key(rootId));
  if (!stored) return { files: [], missing: [] };
  // Legacy indexes on macOS could treat a sidecar as an original, a
  // duplicate, or a missing book. It must never participate in a relink.
  const inventory = { ...stored };
  for (const field of ["files", "missing", "hints", "vacated"]) {
    if (!stored[field]) continue;
    inventory[field] = stored[field].filter(
      (item) => !isLibrarySystemPath(field === "vacated" ? item[0] : item.path),
    );
    if (inventory[field].length !== stored[field].length)
      inventory.needsCleanup = true;
  }
  return inventory;
}

// Associate an opt-in, retagged copy with the input bytes until the next
// successful local scan assigns it a stable ID. Never infer this by path.
const importKey = (rootId) => "import-originals:" + rootId;
export async function rememberImportOriginals(rootId, pairs) {
  if (!rootId || !pairs.length) return;
  const key = importKey(rootId);
  const previous = await db.get("meta", key);
  await db.put("meta", { key, pairs: [...(previous?.pairs || []), ...pairs] });
}

function group(items, by) {
  const groups = new Map();
  for (const item of items) {
    const k = by(item);
    if (!k) continue;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(item);
  }
  return groups;
}
const byContent = ({ fingerprint, extension }) =>
  fingerprint && extension + ":" + fingerprint;
const byPath = (file) => file.path;

async function identify(root, row, prior, signal) {
  if (
    prior?.fingerprint &&
    prior.size === row.size &&
    prior.lastModified === row.lastModified &&
    Number.isFinite(row.lastModified)
  )
    return prior.fingerprint;
  const handle = row.handle ?? (await resolveFile(root, row.path));
  const file = await handle.getFile();
  if (file.size !== row.size || file.lastModified !== row.lastModified)
    throw new Error("Файл изменился во время проверки. Обновите папку.");
  if (typeof file.slice !== "function") return "";
  return fingerprintFile(file, { signal });
}

// Call on a complete scan, inside the caller's library file lock. No filesystem
// handles are persisted here. A cancelled/failed hash leaves the previous
// inventory (and all reading positions) untouched.
export async function reconcileFiles(
  rootId,
  root,
  rows,
  { renames = [], signal, onProgress, recover } = {},
) {
  signal?.throwIfAborted();
  const previous = await cachedInventory(rootId);
  const pending = await db.get("meta", importKey(rootId));
  const importLinks = new Map(pending?.pairs);
  const old = [...previous.files, ...previous.missing];
  const active = new Map(previous.files.map((file) => [file.path, file]));
  const known = group(old, byPath);
  const now = Date.now();
  const books = rows.filter(
    (row) => tracked.has(row.kind) && !isLibrarySystemPath(row.path),
  );
  // A disk may return a different Unicode spelling from the editor's target.
  // Resolve both sides before choosing the fingerprint cache or assigning IDs.
  const edits = new Map();
  if (renames.length) {
    const sourcePath = matchPaths(
      renames.map((r) => r.from),
      resolveSpelling(known.keys()),
    );
    const targetPath = matchPaths(
      renames.map((r) => r.to),
      resolveSpelling(books.map(byPath)),
    );
    for (const move of renames) {
      const to = targetPath(move.to);
      edits.set(to, { ...move, from: sourcePath(move.from), to });
    }
  }
  const candidates =
    recover &&
    !renames.length &&
    previous.missing.some((f) => f.kind === "audio")
      ? await recover(rootId, root, previous, books)
      : [];
  const verify = new Set(candidates.map((r) => r.to));
  const files = [];
  for (const row of books) {
    signal?.throwIfAborted();
    const { path, size, lastModified, kind } = row;
    const prior = edits.has(path) || verify.has(path) ? null : active.get(path);
    const fingerprint = await identify(root, row, prior, signal);
    files.push({
      path,
      size,
      lastModified,
      kind,
      extension: row.extension || fileExtension(path),
      fingerprint,
    });
    onProgress?.({
      count: files.length,
      total: books.length,
      path,
      phase: "fingerprint",
    });
  }
  signal?.throwIfAborted();

  const repairs = [];
  if (candidates.length) {
    const hashes = new Map(files.map((f) => [f.path, f.fingerprint]));
    const changed = new Set(
      candidates
        .filter((r) => hashes.get(r.to) !== r.after)
        .map((r) => r.editionId),
    );
    for (const { from, to, localId, editionId } of candidates) {
      if (changed.has(editionId)) continue;
      const move = { from, to, localId };
      repairs.push(move);
      edits.set(to, move);
    }
  }
  const used = new Set();
  const superseded = new Set();
  const moves = [];
  const added = [];
  let ambiguous = false;
  function claim(file, source) {
    if (!source || used.has(source.localId)) return;
    file.localId = source.localId;
    file.addedAt = source.addedAt;
    if (source.originalFingerprint)
      file.originalFingerprint = source.originalFingerprint;
    used.add(source.localId);
    // A replacement may now own a missing book's old download path. Reading
    // follows the ID, but reporting a path-only move would steal its link.
    if (
      edits.has(file.path) ||
      (source.path !== file.path &&
        (active.get(source.path) === source ||
          known.get(source.path)?.length === 1))
    )
      moves.push({
        from: edits.get(file.path)?.from || source.path,
        to: file.path,
      });
  }

  // Confirmed edits win even after a tag rewrite changed the bytes. Then
  // reserve every unchanged path before attempting any inference.
  for (const file of files) {
    const edit = edits.get(file.path);
    if (!edit) continue;
    const candidates = known.get(edit.from) || [];
    const target = active.get(file.path);
    // Another open tab may have scanned a tag edit before its acknowledgement,
    // assigning a provisional ID. Prefer the editor's actual source in that case.
    const confirmed =
      edit.localId &&
      (candidates.find((item) => item.localId === edit.localId) ||
        (target?.localId === edit.localId && target));
    const source =
      confirmed ||
      active.get(edit.from) ||
      (candidates.length === 1 && candidates[0]);
    if (source?.extension !== file.extension) continue;
    claim(file, source);
    if (
      confirmed &&
      file.localId === edit.localId &&
      target &&
      target.localId !== file.localId &&
      target.fingerprint === file.fingerprint &&
      target.lastModified === file.lastModified
    )
      superseded.add(target.localId);
  }
  for (const file of files) {
    if (file.localId) continue;
    const prior = active.get(file.path);
    if (
      prior &&
      prior.fingerprint === file.fingerprint &&
      (file.fingerprint ||
        (prior.size === file.size && prior.lastModified === file.lastModified))
    )
      claim(file, prior);
    else if (file.fingerprint) {
      const candidates = (known.get(file.path) || []).filter(
        (item) =>
          item.fingerprint === file.fingerprint && !used.has(item.localId),
      );
      if (candidates.length === 1) claim(file, candidates[0]);
    }
  }
  const absent = (file) =>
    !used.has(file.localId) && !superseded.has(file.localId);
  const unseen = group(old.filter(absent), byContent);
  const arrivals = group(
    files.filter((file) => !file.localId),
    byContent,
  );
  for (const [signature, targets] of arrivals) {
    const sources = unseen.get(signature);
    if (!sources) continue;
    if (sources.length === 1 && targets.length === 1)
      claim(targets[0], sources[0]);
    else ambiguous = true;
  }
  // On a fresh installation a portable bookmark or edited cover may refer
  // to an existing localId. Never use an imported size/date as a cache hit.
  // Only attach that ID after a full content match, never as a rename.
  if (!old.length && previous.hints?.length) {
    const hints = group(previous.hints, (h) => h.fingerprint);
    const actual = group(files, (f) => f.fingerprint);
    for (const [digest, rows] of actual) {
      const possible = hints.get(digest);
      if (!possible) continue;
      const indexed = group(possible, byPath);
      for (const file of rows) {
        const matches =
          indexed.get(file.path) || (rows.length === 1 ? possible : []);
        if (matches.length !== 1) continue;
        const hint = matches[0];
        if (
          used.has(hint.localId) ||
          fileExtension(hint.path) !== file.extension
        )
          continue;
        used.add(hint.localId);
        file.localId = hint.localId;
        file.addedAt = hint.addedAt;
      }
    }
  }
  const copies = group(files, (file) => file.fingerprint);
  const originals = new Set(
    old.filter((file) => !file.duplicateOf).map((file) => file.localId),
  );
  const vacated = new Map(previous.vacated);
  for (const file of previous.files) vacated.set(file.path, file.localId);
  for (const [i, file] of files.entries()) {
    if (!file.originalFingerprint && importLinks.has(file.fingerprint))
      file.originalFingerprint = importLinks.get(file.fingerprint);
    if (!file.localId) {
      file.localId = crypto.randomUUID();
      file.addedAt = now;
      // Only genuinely new files can be candidates for automatic filing.
      if (
        previous.key &&
        !previous.hints &&
        !vacated.has(file.path) &&
        !unseen.has(byContent(file)) &&
        copies.get(file.fingerprint)?.length === 1
      )
        added.push(books[i]);
    }
    // A historical backup at a vacated name is not a new copy's progress.
    const lastOwner = vacated.get(file.path);
    if (
      lastOwner &&
      (lastOwner !== file.localId || active.get(file.path)?.reused)
    )
      file.reused = true;
    vacated.delete(file.path);
    file.duplicateOf = null;
  }
  for (const group of copies.values()) {
    if (group.length < 2) continue;
    // Prefer the established original, including when it has just moved.
    const original =
      group.find((file) => originals.has(file.localId)) ||
      group.reduce((a, b) => (a.addedAt <= b.addedAt ? a : b));
    for (const file of group)
      if (file !== original) file.duplicateOf = original.path;
  }
  const missing = old
    .filter(absent)
    .map((file) => ({ ...file, missingSince: file.missingSince ?? now }));
  const inventory = { key: key(rootId), files, missing, vacated: [...vacated] };
  const unchanged =
    previous.key &&
    !previous.needsCleanup &&
    previous.files.length === files.length &&
    files.every((file, i) => {
      const prior = previous.files[i];
      return (
        prior.localId === file.localId &&
        prior.path === file.path &&
        prior.lastModified === file.lastModified &&
        prior.originalFingerprint === file.originalFingerprint &&
        prior.fingerprint === file.fingerprint
      );
    });
  const problem = unchanged
    ? undefined
    : await commitFileIdentities(rootId, root, previous, inventory, signal);
  if (pending) await db.delete("meta", importKey(rootId));
  for (const [i, file] of files.entries()) {
    const { localId, addedAt, fingerprint, duplicateOf, originalFingerprint } =
      file;
    Object.assign(books[i], { localId, addedAt, fingerprint, duplicateOf });
    if (originalFingerprint) books[i].originalFingerprint = originalFingerprint;
  }
  const warning = [
    problem,
    ambiguous &&
      "Обнаружены одинаковые файлы. Места чтения и прослушивания сохранены отдельно, пока нельзя однозначно определить новые имена.",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    renames: moves,
    repairs,
    missing,
    added,
    warning: warning || undefined,
  };
}
