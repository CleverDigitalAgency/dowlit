import { db } from "./db.js";
import { infoForRows } from "./book-info.js";
import { readCatalog, readPositions } from "./portable-store.js";

function unique(rows, key) {
  const result = new Map();
  for (const row of rows) {
    const k = key(row);
    result.set(k, result.has(k) ? null : row);
  }
  return result;
}
const pathOf = (row) => row.path;
const spelling = (row) => row.path.normalize("NFC");

// 1.11.0 could mistake a retagged, renamed track for a new recording when
// a volume returned its destination in a different Unicode form. Only use
// committed work from this profile. The caller rehashes the current bytes.
export async function recoveryCandidates(rootId, root, previous, books) {
  const index = await db.get("meta", "audio-index:" + rootId);
  if (!index?.absent?.length) return [];
  const config = await db.get("meta", "audio-config:" + rootId);
  if (!config?.options || config.blocked) return [];
  const journals = await db.prefix("meta", "optimizer:" + rootId + ":journal:");
  const disk = unique(books, spelling);
  const missing = unique(previous.missing, pathOf);
  const active = unique(previous.files, pathOf);
  const used = new Set(previous.files.map((f) => f.localId));
  const before = unique(index.absent, pathOf);
  const current = unique(index.files, pathOf);
  const candidates = [];
  for (const journal of journals) {
    if (journal.complete !== true) continue;
    for (const step of journal.steps || []) {
      if (
        step.done !== true ||
        step.permanent ||
        !step.from ||
        !step.to ||
        !step.original ||
        !step.after ||
        disk.has(step.from.normalize("NFC"))
      )
        continue;
      const row = disk.get(step.to.normalize("NFC"));
      if (row?.kind !== "audio" || row.path === step.to) continue;
      const old = missing.get(step.from);
      const next = active.get(row.path);
      const a = before.get(step.from);
      const b = current.get(row.path);
      if (
        !old?.localId ||
        !next?.localId ||
        used.has(old.localId) ||
        (step.localId && step.localId !== old.localId) ||
        old.extension !== next.extension ||
        old.fingerprint !== step.original ||
        next.fingerprint !== step.after ||
        next.size !== row.size ||
        next.lastModified !== row.lastModified ||
        a?.fingerprint !== step.original ||
        b?.fingerprint !== step.after ||
        !a.bookId ||
        a.bookId !== b.bookId ||
        !a.fileKey ||
        a.fileKey !== b.fileKey ||
        (step.bookId && String(step.bookId) !== a.bookId) ||
        !a.trackId ||
        !b.trackId ||
        a.trackId === b.trackId ||
        !b.editionId
      )
        continue;
      candidates.push({
        from: step.from,
        to: row.path,
        localId: old.localId,
        after: step.after,
        editionId: b.editionId,
      });
    }
  }
  if (!candidates.length) return [];
  if (config.options.portable) {
    try {
      const disk = await readCatalog(root);
      if (
        !disk ||
        disk.libraryId !== config.libraryId ||
        disk.revision !== config.revision
      )
        return [];
    } catch {
      return [];
    }
  }
  const custom = await infoForRows(rootId);
  const sources = unique(candidates, (r) => r.localId);
  const targets = unique(candidates, (r) => r.to);
  const skip = new Set();
  for (const r of candidates) {
    if (
      !sources.get(r.localId) ||
      !targets.get(r.to) ||
      custom.has(active.get(r.to).localId)
    )
      skip.add(r.editionId);
  }
  // Never strand a listener's newer position, history or annotations.
  const editions = new Map(index.editions?.map((e) => [e.id, e]));
  for (const id of new Set(candidates.map((r) => r.editionId))) {
    if (await db.get("meta", "progress:" + rootId + ":" + id)) skip.add(id);
    if (skip.has(id)) continue;
    try {
      const hall = "dowlit.room3d.v1.audio." + JSON.stringify([rootId, id]);
      if (globalThis.localStorage?.getItem(hall)) skip.add(id);
      if (!config.options.portable) continue;
      const edition = editions.get(id);
      if (
        !edition ||
        (await readPositions(root, config.libraryId, edition)).length
      )
        skip.add(id);
    } catch {
      // An unreadable portable position is not evidence of an empty one.
      skip.add(id);
    }
  }
  return candidates.filter((r) => !skip.has(r.editionId));
}
