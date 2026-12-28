import { pruneVacated } from "./cleanup-folders.js";
import { assertPortableUndo } from "./portable-journal.js";
import { savePortable } from "./portable-client.js";
import { db } from "./db.js";
import {
  backupFile,
  getLibraryRootId,
  pathExists,
  resolveFile,
  removePath,
  unchanged,
  verifyTags,
  withLibraryLock,
  writeFileSafely,
} from "./local-files.js";
import { makeSnapshot, restoreSnapshot } from "./optimizer-snapshot.js";
import {
  snapshotOptions,
  beginBatch,
  batchEntries,
  advanceBatch,
  pendingBatch,
  forgetBatch,
  rebaseBatch,
  rebaseReview,
} from "./optimizer-resume.js";
import { fingerprintFile } from "./file-identity.js";
import { readyChanges } from "./optimizer-names.js";
import { writeMetadata } from "./metadata.js";
import { inspectMp3, repairMp3 } from "./mp3-health.js";
import { extractMp3Blob, extractedKey } from "./zip-tracks.js";
import { deliveryPlan, validateReplacement } from "./optimizer-health.js";
import { verifyManifestMatches, validateLocalCopy } from "./optimizer-links.js";
import {
  samePath,
  recordManifestWrite,
  readOwnedManifest,
} from "./manifest-paths.js";
import { scanFolder } from "./cabinet-catalog.js";
import { compareZip, redundantZip } from "./optimizer-zip.js";
import {
  actionsFor,
  busyBooks,
  conflicts,
  openGroup,
  lowerTracks,
  leadingSets,
  trackSets,
  signature,
  fold,
} from "./optimizer.js";

const prefix = (id) => "optimizer:" + id + ":journal:";
const interrupted =
  "Обработка прервана. Для шагов с резервной копией доступна отмена.";
const changed = "Файлы изменились. Запустите проверку заново.";
const fileAt = async (root, path) => (await resolveFile(root, path)).getFile();
const isSide = (p) => /(^|\/)book\.json$/.test(p);
export async function lastBatch(rootId, store = db) {
  const batches = await store.prefix("meta", prefix(rootId));
  const ordered = batches
    .filter((b) => b.steps.length)
    .sort((a, b) => b.started - a.started);
  const latest =
    ordered.find((b) => b.steps.some((s) => !s.permanent)) || ordered[0];
  if (!latest) return;
  const books = batches
    .filter((b) => b.batch === latest.batch && b.steps.length)
    .sort((a, b) => b.index - a.index);
  return {
    batch: latest.batch,
    started: latest.started,
    books,
    restorable: books.reduce(
      (sum, b) => sum + b.steps.filter((s) => !s.permanent).length,
      0,
    ),
    permanent: books.reduce(
      (sum, b) => sum + b.steps.filter((s) => s.permanent).length,
      0,
    ),
  };
}

async function publish(root, rootId, moves, manifests, onProgress) {
  const r = await chrome.runtime.sendMessage({
    action: "localFilesChanged",
    rootId,
    renames: moves,
  });
  if (!r?.ok) throw Error(r?.error || "Не удалось обновить пути загрузок.");
  for (const { record, path } of manifests) {
    const handle = await resolveFile(root, path);
    const buffer = await (await handle.getFile()).arrayBuffer();
    await recordManifestWrite(
      db,
      { ...record, localPath: path },
      handle,
      buffer,
    );
  }
  return scanFolder(rootId, root, {
    renames: moves,
    organize: false,
    alreadyLocked: true,
    onProgress,
  });
}

async function backupSource(root, operation, path) {
  if (!/^[\w-]+$/.test(operation)) throw Error("Неизвестная резервная копия.");
  const dir = await root.getDirectoryHandle(".dowlit-backups");
  const saved = await dir.getDirectoryHandle(operation);
  return fileAt(await saved.getDirectoryHandle("originals"), path);
}

async function verifyRemoved(state, item, files, signal) {
  const { root } = state;
  if (item.delivery) {
    if (item.permanent || !item.outputs?.length) throw Error(changed);
    for (const t of item.outputs)
      await unchanged(root, t.path, t.handle, t.file);
    return item.outputs;
  }
  const sets = trackSets(files);
  if (!item.archive) {
    if (!state.lower) state.lower = await lowerTracks(sets, signal);
    if (!state.lower.includes(item.from)) throw Error(changed);
    for (const tracks of sets.values())
      for (const t of tracks)
        if (!state.lower.includes(t.path))
          await unchanged(root, t.path, t.handle, t.file);
    return;
  }
  const tracks = sets.get(item.archive.directory);
  if (!tracks?.length) throw Error(changed);
  const archive = files.find((f) => f.path === item.from);
  const result = await compareZip(archive.file, tracks, { signal });
  const preview = item.archive;
  if (preview.reserve && !item.permanent) {
    if (result.unsafe || result.reserve !== preview.reserve)
      throw Error(changed);
  } else {
    if (
      !redundantZip(preview) ||
      !redundantZip(result) ||
      result.exact !== preview.exact ||
      result.unsafe !== preview.unsafe ||
      result.total !== preview.total ||
      result.matched !== preview.matched
    )
      throw Error(changed);
    // Reconfirm the specific entry → track mapping, including all prefixes.
    for (const kind of ["pairs", "truncated"]) {
      const expected = new Map(
        (preview[kind] || []).map((p) => [p.entry, p.path]),
      );
      if (result[kind].some((p) => expected.get(p.entry) !== p.path))
        throw Error(changed);
    }
  }
  for (const t of tracks) await unchanged(root, t.path, t.handle, t.file);
  return tracks;
}
async function excludeZip(store, step) {
  if (!step.savedKey) return;
  const record = await store.get("files", step.savedKey);
  if (record && samePath(record.localPath, step.from))
    await store.put("files", {
      ...record,
      presence: "missing",
      optimizedTo: step.optimizedTo,
    });
}
// Only patch the few download fields affected by a verified local edit.
// Never journal a full job (it can contain a temporary download URL).
async function rememberDownload(state, step, record, fields) {
  if (!record) return;
  for (const table of ["files", "jobs"]) {
    const current = await state.store.get(table, record.key);
    if (
      !current ||
      current.accountId !== record.accountId ||
      current.fileKey !== record.fileKey ||
      String(current.bookId) !== String(step.bookId) ||
      (table === "jobs"
        ? current.status !== "completed" ||
          current.folderRootId !== state.rootId
        : current.localRootId !== state.rootId ||
          !samePath(current.localPath, record.localPath))
    )
      continue;
    const before = {},
      after = {};
    for (const [key, value] of Object.entries(fields)) {
      if (
        (key === "localPath" && table === "jobs") ||
        (key === "localSize" && table === "jobs") ||
        current[key] === value
      )
        continue;
      if (Object.hasOwn(current, key)) before[key] = current[key];
      after[key] = value;
    }
    if (Object.keys(after).length)
      (step.downloads ??= []).push({
        table,
        key: record.key,
        fileKey: record.fileKey,
        accountId: record.accountId,
        before,
        after,
      });
  }
}
async function patchDownloads(state, step, undo = false) {
  for (const d of step.downloads || []) {
    const current = await state.store.get(d.table, d.key);
    if (
      !current ||
      current.accountId !== d.accountId ||
      current.fileKey !== d.fileKey ||
      String(current.bookId) !== String(step.bookId) ||
      (d.table === "jobs"
        ? current.status !== "completed" ||
          current.folderRootId !== state.rootId
        : current.localRootId !== state.rootId)
    )
      continue;
    const next = { ...current };
    for (const k of Object.keys(d.after)) {
      if (current[k] !== (undo ? d.after : d.before)[k]) continue;
      const patch = undo ? d.before : d.after;
      if (Object.hasOwn(patch, k)) next[k] = patch[k];
      else delete next[k];
    }
    await state.store.put(d.table, next);
  }
}

async function applyItem(state, review, files, item, output, changes) {
  const { root, signal, journal, store, links, moves } = state;
  const source = files.find((r) => r.path === item.from);
  const { path: from, handle, file, localId } = source;
  const to = output ? item.to : null;
  signal?.throwIfAborted();
  await unchanged(root, from, handle, file);
  const step = {
    from,
    to,
    localId,
    bookId: review.bookId,
    permanent: item.permanent === true,
  };
  const match = review.matches?.find((m) => samePath(m.to, from));
  const prior = links.find(
    (r) =>
      (samePath(r.localPath, from) ||
        (match &&
          r.fileKey === match.key &&
          samePath(r.localPath, match.from))) &&
      (!review.bookId || String(r.bookId) === String(review.bookId)),
  );
  if (isSide(from) && prior) step.metaKey = prior.key;
  if (item.relink)
    for (const m of review.matches) {
      const old = links.find(
        (r) =>
          samePath(r.localPath, m.from) &&
          String(r.bookId) === String(review.bookId) &&
          r.fileKey === m.key,
      );
      const destination = state.written.get(m.to)?.path || m.to;
      await rememberDownload(state, step, old, {
        path: destination,
        localPath: destination,
        actualFilename: destination,
      });
    }
  if (item.repair || item.replace || item.extract) {
    const fields = { healthWarning: "", localSize: output.size };
    if (item.extract)
      Object.assign(fields, {
        audioSource: "zip",
        outputFormat: review.delivery.output,
        bitrate: item.source.bitrate,
        recovered: false,
      });
    if (item.replace)
      Object.assign(fields, {
        audioSource: "local",
        bitrate: item.replace.bitrate,
        recovered: true,
      });
    await rememberDownload(state, step, prior, fields);
  }
  // A rename already has a second, verified copy at its destination.
  // A tag edit can keep the original tags plus the unchanged audio instead
  // of duplicating the audio. Every other reversible action keeps the file.
  if (!step.permanent) {
    step.original = await fingerprintFile(file, { signal });
    if (to)
      step.after =
        output === file
          ? step.original
          : await fingerprintFile(output, { signal });
    if (item.reference && output === file && to !== from) step.reference = true;
    else {
      let payload = file,
        path = from,
        expected = step.original;
      // With corrupt frames, prove that the audio is byte-identical even
      // when the user prefers a full original instead of a tag snapshot.
      if ((item.compact || item.verifyAudio) && changes && output) {
        const snapshot = await makeSnapshot(file, output, from, {
          signal,
          originalHash: step.original,
          outputHash: step.after,
        });
        if (!snapshot) throw Error(changed);
        if (item.compact) {
          if (snapshot.size > item.snapshotBytes) throw Error(changed);
          payload = snapshot;
          path = step.snapshotPath =
            "snapshots/" + journal.steps.length + ".dwl";
          expected = step.snapshotHash = await fingerprintFile(payload, {
            signal,
          });
        }
      }
      const copy = await backupFile(
        root,
        path,
        payload,
        signal,
        journal.operation,
      );
      if (
        (await fingerprintFile(
          await backupSource(root, copy.operationId, path),
          { signal },
        )) !== expected
      )
        throw Error("Не совпала резервная копия.");
    }
  }
  if (!to) {
    const tracks =
      state.verified.get(item) ||
      (await verifyRemoved(state, item, files, signal));
    if (state.verified.has(item)) {
      for (const t of tracks) {
        const kept = state.written.get(t.path) || t;
        await unchanged(root, kept.path, kept.handle, kept.file);
      }
    }
    if (tracks && prior?.format === "mp3-zip") {
      const keys = tracks.map(
        (t) =>
          links.find(
            (r) =>
              samePath(r.localPath, t.path) &&
              r.accountId === prior.accountId &&
              String(r.bookId) === String(prior.bookId),
          )?.fileKey ||
          review.matches?.find((m) => samePath(m.to, t.path))?.key ||
          (item.delivery ? t.fileKey : null),
      );
      if (keys.every(Boolean) && new Set(keys).size === keys.length) {
        step.savedKey = prior.key;
        step.optimizedTo = keys;
      }
    }
  }
  // The checkpoint precedes the first change. Undo recognizes both sides
  // of a partially committed copy and refuses unrelated replacements.
  journal.steps.push(step);
  await store.put("meta", journal);
  await unchanged(root, from, handle, file);
  if (to) {
    await writeFileSafely(root, to, output, {
      signal,
      backup: false,
      alreadyLocked: true,
      overwrite: to === from,
      expected: to === from ? source : null,
    });
    const dest = await resolveFile(root, to),
      written = await dest.getFile();
    if ((await fingerprintFile(written, { signal })) !== step.after)
      throw Error("Не совпала записанная копия.");
    if (changes) await verifyTags(written, changes, to);
    await unchanged(root, to, dest, written);
    item.writtenSize = written.size;
    state.written.set(from, { path: to, handle: dest, file: written });
  }
  if (from !== to) await removePath(root, from, handle, file, signal);
  if (to) moves.push({ from, to, localId });
  else await excludeZip(store, step);
  await patchDownloads(state, step);
  step.done = true;
  await store.put("meta", journal);
}

async function createItem(state, review, item, output, record) {
  const { root, signal, store, journal } = state;
  const { to } = item;
  signal?.throwIfAborted();
  if (
    (await pathExists(root, to)) ||
    (record && (await store.get("files", record.key)))
  )
    throw Error("Путь или запись уже заняты · " + to);
  const step = {
    created: true,
    bookId: review.bookId,
    to,
    after: await fingerprintFile(output, { signal }),
    recordKey: record?.key,
  };
  journal.steps.push(step);
  await store.put("meta", journal);
  await writeFileSafely(root, to, output, {
    signal,
    backup: false,
    alreadyLocked: true,
    overwrite: false,
  });
  step.committed = true;
  await store.put("meta", journal);
  const written = await fileAt(root, to);
  if ((await fingerprintFile(written, { signal })) !== step.after)
    throw Error("Не совпала записанная копия.");
  item.writtenSize = written.size;
  step.done = true;
  await store.put("meta", journal);
  if (record) await store.put("files", record);
}

async function deliver(state, review, plan, files, content, cover, group) {
  const { root, links, signal } = state;
  const zip = files.find((f) => f.path === review.delivery.path);
  const archive = links.find(
    (r) =>
      samePath(r.localPath, zip.path) &&
      String(r.bookId) === String(review.bookId) &&
      r.format === "mp3-zip",
  );
  const book = {
    ...(content || {
      title: review.title,
      authors: group.author ? [group.author] : [],
      narrators: group.narrator ? [group.narrator] : [],
      files: [],
    }),
    base: review.base,
  };
  for (const file of files)
    file.fileKey = review.items.find((i) => i.from === file.path)?.fileKey;
  const sets = trackSets(files);
  const fresh = await deliveryPlan(
    book,
    zip,
    files,
    leadingSets(sets, await lowerTracks(sets, signal)),
    { signal },
  );
  if (!fresh || JSON.stringify(fresh) !== JSON.stringify(review.delivery))
    throw Error(changed);
  const tracks = [];
  for (const item of plan.edits) {
    signal?.throwIfAborted();
    const raw = await extractMp3Blob(zip.file, item.source, { signal });
    const scanned = await inspectMp3(raw, { signal });
    if (scanned.status !== "ok") throw Error(scanned.reason || changed);
    const changes = Object.keys(item.changes).length
      ? await readyChanges(item.changes, cover)
      : null;
    const output = changes
      ? await writeMetadata(raw, changes, { filename: item.to })
      : raw;
    if (changes) {
      await verifyTags(output, changes, item.to);
      const final = await inspectMp3(output, { signal });
      if (
        final.status !== "ok" ||
        !scanned.audio ||
        final.audio !== scanned.audio
      )
        throw Error("Изменился звук при записи тегов.");
    }
    const fields = {
      track: item.track,
      total: item.total,
      outputFormat: fresh.output,
      bitrate: item.source.bitrate,
      chapter: item.changes.title || item.fields.title || "",
      localSize: output.size,
      path: item.to,
    };
    const filename = item.source.name.split("/").at(-1);
    if (item.create) {
      const record = archive && {
        ...archive,
        ...extractedKey({ ...archive, folderRootId: state.rootId }, item.track),
        ...fields,
        archiveKey: archive.fileKey,
        filename,
        format: fresh.output,
        localPath: item.to,
        actualFilename: item.to,
        size: output.size,
        expectedSize: output.size,
        localSize: output.size,
        presence: "present",
        optimizedTo: undefined,
      };
      if (record && record.fileKey !== item.key) throw Error(changed);
      await createItem(state, review, item, output, record);
      if (content)
        content.files.push({
          ...fields,
          key: item.key,
          archiveKey: content.files.find((f) => samePath(f.path, zip.path))
            ?.key,
          kind: "audio",
          format: fresh.output,
          filename,
          size: output.size,
          fragment: false,
        });
    } else {
      await applyItem(state, review, files, item, output);
      if (content) {
        const f = content.files.find((f) => samePath(item.from, f.path));
        if (!f) throw Error(changed);
        Object.assign(f, fields);
      }
    }
    const handle = await resolveFile(root, item.to);
    tracks.push({
      path: item.to,
      handle,
      file: await handle.getFile(),
      fileKey: item.key,
    });
  }
  // Only after *all* children are readable and verified, move the ZIP to
  // the reversible backup. Never make an upgrade a permanent deletion.
  await applyItem(
    state,
    review,
    files,
    { ...plan.remove[0], outputs: tracks },
    null,
  );
}

async function applyBook(state, review, group, plan) {
  const { root, signal, store, links, manifests } = state;
  const files = await openGroup(root, group, signal);
  if (signature(files) !== review.signature) throw Error(changed);
  const src = (p) => files.find((r) => r.path === p);
  const cover = files.find((r) => /(^|\/)cover\.jpg$/.test(r.path))?.file;
  const side = files.find((r) => isSide(r.path));
  const owner =
    side &&
    links.find(
      (r) => samePath(r.localPath, side.path) && r.format === "metadata",
    );
  const owned = owner && (await readOwnedManifest(store, owner, side.file));
  const editSide = plan.edits.find((e) => !e.copy && isSide(e.from));
  const content = side && JSON.parse(await side.file.text());
  if (side && String(content.id) !== String(review.bookId))
    throw Error(changed);
  if (editSide?.relink) {
    await verifyManifestMatches(
      { ...content, base: review.base },
      files,
      review.archives,
      review.matches,
      { signal, root },
    );
    for (const m of review.matches) {
      const f = content.files.find((f) => f.key === m.key);
      f.path = m.to;
      f.localSize = src(m.to).file.size;
    }
  }
  const copy = plan.edits.find((i) => i.copy);
  if (copy) {
    const file = state.copySource;
    const validated = await validateLocalCopy(
      { ...content, base: review.base },
      file,
      { signal, root },
    );
    if (
      copy.key !== validated.key ||
      copy.to !== validated.to ||
      copy.size !== file.size ||
      copy.hash !== (await fingerprintFile(file, { signal }))
    )
      throw Error(changed);
    await createItem(state, review, copy, file);
    Object.assign(
      content.files.find((f) => f.key === copy.key),
      { source: "local", path: copy.to, localSize: file.size },
    );
  }
  const delivery = plan.remove.some((i) => i.delivery);
  if (delivery)
    await deliver(state, review, plan, files, content, cover, group);
  const moves = plan.edits.filter((e) => !isSide(e.from) && !e.extract);
  const rewrite = async (item, changes) => {
    const file = src(item.from).file;
    if (item.repair) return repairMp3(file, item.repair, changes, { signal });
    if (item.replace) {
      const replacement = await inspectMp3(state.copySource, { signal });
      validateReplacement(
        review.tracks.find((t) => t.path === item.from),
        replacement,
      );
      item.replace.bitrate = replacement.bitrate;
      if (
        replacement.status !== "ok" ||
        replacement.hash !== item.replace.hash ||
        (await inspectMp3(file, { signal })).hash !== item.replace.original
      )
        throw Error(changed);
      return state.copySource;
    }
    return changes
      ? writeMetadata(file, changes, { filename: item.from })
      : file;
  };
  // A bad cover or incompatible tag must not partially rewrite a book.
  for (const item of moves) {
    signal?.throwIfAborted();
    if (!Object.keys(item.changes).length) continue;
    const changes = await readyChanges(item.changes, cover);
    const candidate = await rewrite(item, changes);
    await verifyTags(candidate, changes, item.to);
  }
  const keepers = new Set(
    plan.remove
      .filter((i) => i.archive)
      .flatMap((i) =>
        [...i.archive.pairs, ...(i.archive.truncated || [])].map((x) => x.path),
      ),
  );
  if (plan.remove.some((i) => keepers.has(i.from)))
    throw Error("Нельзя убрать одновременно ZIP и совпавшие с ним дорожки.");
  // Keep the cover readable until every embedded copy is finished.
  moves.sort(
    (a, b) =>
      Number(/cover\.jpg$/i.test(a.from)) - Number(/cover\.jpg$/i.test(b.from)),
  );
  // Compare the originals, including ID3, before changing them. Keep the
  // ZIP until the whole book and its reversible patches have been verified.
  for (const item of plan.remove.filter((i) => i.permanent)) {
    if (!redundantZip(item.archive)) throw Error(changed);
    state.verified.set(item, await verifyRemoved(state, item, files, signal));
  }
  for (const item of plan.remove.filter((i) => !i.delivery && !i.permanent))
    await applyItem(state, review, files, item, null);
  for (const [i, item] of moves.entries()) {
    if (moves.length > 1) state.stepProgress?.(i + 1, moves.length);
    const changes = Object.keys(item.changes).length
      ? await readyChanges(item.changes, cover)
      : null;
    const output = await rewrite(item, changes);
    await applyItem(state, review, files, item, output, changes);
  }
  // Keep the list of available formats even when an archive was excluded.
  if (side && (editSide || moves.length || copy || delivery)) {
    for (const f of content.files) {
      if (!f?.path || f.fragment) continue;
      const move = moves.find((e) => fold(e.from) === fold(f.path));
      if (move) {
        f.path = move.to;
        f.localSize = move.writtenSize;
      }
    }
    const item = editSide || { from: side.path, to: side.path };
    const output = new Blob([JSON.stringify(content, null, 2)]);
    await applyItem(state, review, files, item, output);
    if (owned) manifests.push({ record: owner, path: item.to });
  }
  for (const item of state.verified.keys())
    await applyItem(state, review, files, item, null);
}

function checkRoot(root, rootId) {
  if (!rootId || (getLibraryRootId(root) && getLibraryRootId(root) !== rootId))
    throw Error("Выбрана другая папка.");
}
async function run(root, rootId, opts, task) {
  const { store = db, signal, onProgress = () => {}, refresh = publish } = opts;
  checkRoot(root, rootId);
  return withLibraryLock(root, async () => {
    const state = {
      root,
      rootId,
      store,
      onProgress,
      signal,
      copySource: opts.copySource,
      retired: new Set(),
      moves: [],
      manifests: [],
      links: (await store.all("files")).filter((f) => f.localRootId === rootId),
    };
    const result = { errors: [], completed: 0 };
    try {
      await task(state, result);
    } catch (e) {
      result.errors.push(
        e.name === "AbortError" ? "Операция остановлена." : e.message,
      );
    }
    if (state.started)
      try {
        // A retry can first roll back a rename then perform it again.
        // Publish only its final direction, including on partial failure.
        const movedFrom = new Map(state.moves.map((m) => [m.from, m.to]));
        const finalMoves = state.moves.filter(
          (m) =>
            !state.reversed?.has(m) ||
            m.from === m.to ||
            movedFrom.get(m.to) !== m.from,
        );
        const finalManifests = [
          ...new Map(state.manifests.map((r) => [r.record.key, r])).values(),
        ];
        result.scan = await refresh(
          root,
          rootId,
          finalMoves,
          finalManifests,
          () => onProgress("Обновляем библиотеку…"),
        );
        // The final checkpoint is acknowledged only after stable local IDs
        // and book.json ownership have also reached the catalogue.
        if (state.finalJournal)
          await commitJournal(state, state.finalJournal, true);
        if (state.committed?.length)
          await store.putMany(
            "meta",
            state.committed.map((j) => ({ ...j, indexed: true })),
          );
      } catch (e) {
        result.errors.push("Обновите папку. " + e.message);
      }
    // scanFolder publishes the index before the final journal checkpoint.
    // Flush again after commit so closing Chrome now cannot lose the last book.
    if (
      state.started &&
      store === db &&
      refresh === publish &&
      state.finalJournal &&
      !result.errors.length
    )
      result.journalWarning = await savePortable(rootId);
    await pruneVacated(root, state.retired, result, signal);
    return result;
  });
}
function confirmDeletion(plans, opts) {
  if (
    opts.confirmPermanent !== true &&
    plans.some((p) => p.remove.some((item) => item.permanent))
  )
    throw Error("Подтвердите удаление ZIP без резервной копии.");
}

export async function pendingOptimization(rootId, store = db) {
  const p = await pendingBatch(rootId, store);
  if (!p) return;
  return {
    batch: p.batch,
    title: p.remaining[0].title,
    remaining: p.remaining.length,
    completed: p.completed,
    permanent: p.remaining.reduce((sum, r) => sum + r.permanent, 0),
  };
}
export function forgetOptimization(rootId, batch, store = db) {
  return withLibraryLock({ name: rootId }, () =>
    forgetBatch(rootId, batch, store),
  );
}

function retiredPaths(state, journal) {
  for (const step of journal.steps)
    if (step.done && step.from && step.from !== step.to)
      state.retired.add(step.from);
}
async function commitJournal(state, journal, resumable) {
  journal.complete = true;
  await state.store.put("meta", journal);
  if (resumable)
    await advanceBatch(state.rootId, journal.batch, journal.index, state.store);
  retiredPaths(state, journal);
  if (resumable) (state.committed ??= []).push(journal);
}
async function finishBook(state, result, journal, resumable) {
  if (resumable && state.finalIndex === journal.index) {
    journal.ready = true;
    await state.store.put("meta", journal);
    state.finalJournal = journal;
  } else await commitJournal(state, journal, resumable);
  result.completed++;
}
async function executeEntries(
  state,
  result,
  { batch, started, entries },
  resumable,
  start = 0,
) {
  const { rootId, store, signal, onProgress } = state;
  state.finalIndex = entries.at(-1)?.index;
  for (const [position, { index, review, group, plan }] of entries.entries()) {
    signal?.throwIfAborted();
    if (!plan.edits.length && !plan.remove.length) continue;
    if (!group) throw Error(changed);
    const total = start + entries.length,
      offset = start + position;
    const caption = offset + 1 + " из " + total + " · " + review.title;
    state.stepProgress = (n, count) =>
      onProgress(
        caption + " · файл " + n + " из " + count,
        offset + (n - 1) / count,
        total,
      );
    onProgress(review.title, offset, total);
    state.started = true;
    state.lower = null;
    state.written = new Map();
    state.verified = new Map();
    state.journal = {
      key: prefix(rootId) + batch + ":" + index,
      started,
      batch,
      index,
      operation: crypto.randomUUID(),
      title: review.title,
      steps: [],
    };
    try {
      await applyBook(state, review, group, plan);
      await finishBook(state, result, state.journal, resumable);
    } catch (error) {
      signal?.throwIfAborted();
      throw Error(
        review.title +
          " · " +
          error.message +
          (state.journal.steps.length ? " " + interrupted : ""),
      );
    }
  }
}

async function checkBusy(state, reviews) {
  const busy = busyBooks(await state.store.all("jobs"), state.rootId);
  if (reviews.some((r) => busy.has(String(r.bookId))))
    throw Error("У книги есть незавершённые загрузки.");
}

export function applyOptimization(
  root,
  rootId,
  reviews,
  groups,
  options,
  opts = {},
) {
  const selected = snapshotOptions(options);
  const plans = reviews.map((r) => actionsFor(r, selected));
  confirmDeletion(plans, opts);
  return run(root, rootId, opts, async (state, result) => {
    const { store, signal } = state;
    if (await pendingBatch(rootId, store))
      throw Error("Сначала продолжите или сбросьте незавершённый план.");
    const entries = reviews.map((review, index) => ({
      review,
      index,
      group: groups.find((g) => g.key === review.key),
      plan: plans[index],
    }));
    if (entries.some((e) => !e.group)) throw Error(changed);
    await conflicts(root, plans);
    await checkBusy(state, reviews);
    const resumable =
      (selected.compact || opts.resumable === true) &&
      !selected.copy &&
      !selected.replace &&
      !selected.repair &&
      !selected.subset;
    const payload = resumable
      ? await beginBatch(rootId, reviews, plans, selected, { store, signal })
      : { batch: crypto.randomUUID(), started: Date.now(), entries };
    await executeEntries(state, result, payload, resumable);
  });
}

// An abrupt browser exit may leave committed books whose catalogue
// refresh was not acknowledged. Only replay verified destinations.
async function restoreMoves(state, journal) {
  const { root, store, signal } = state;
  for (const step of journal.steps) {
    if (step.permanent) continue;
    if (
      !step.done ||
      (step.to &&
        (await fingerprintFile(await fileAt(root, step.to), { signal })) !==
          step.after)
    )
      throw Error(changed);
    if (step.to && step.from)
      state.moves.push({
        from: step.from,
        to: step.to,
        localId: step.localId,
      });
    if (step.metaKey) {
      const record = await store.get("files", step.metaKey);
      if (record) state.manifests.push({ record, path: step.to });
    }
  }
  retiredPaths(state, journal);
  state.started = true;
}
// Reopening must not trust an old selection or replay completed operations.
// If the last ZIP was removed just before the tab closed, the rest of the
// book is already committed. Recheck the outputs and finish its journal.
async function recoverBook(state, result, entry, journal) {
  const { root, rootId, store, signal } = state;
  state.started = true;
  state.onProgress("Проверяем прерванную книгу · " + entry.review.title);
  const deleted = [];
  for (const step of journal.steps)
    if (step.permanent && !(await pathExists(root, step.from)))
      deleted.push(step);
  if (deleted.length || journal.ready) {
    const expected = entry.plan.remove.filter((i) => i.permanent);
    if (
      expected.length !== deleted.length ||
      !expected.every((i) => deleted.some((s) => s.from === i.from))
    )
      throw Error(changed);
    await restoreMoves(state, journal);
    for (const step of deleted) {
      await excludeZip(store, step);
      step.done = true;
    }
    await finishBook(state, result, journal, true);
    return null;
  }
  // For interrupted edits, roll back just this book. Never discard its
  // old journal before validating every original, including untouched files.
  for (const step of journal.steps) await undoStep(state, journal, step, true);
  const firstReverse = state.moves.length;
  for (const step of [...journal.steps].reverse())
    await undoStep(state, journal, step);
  state.reversed = new Set(state.moves.slice(firstReverse));
  const files = await openGroup(root, entry.group, signal);
  const review = await rebaseReview(entry.review, files, journal.steps, {
    signal,
  });
  const replaced = await rebaseBatch(
    rootId,
    journal.batch,
    journal.index,
    review,
    store,
  );
  state.links = (await store.all("files")).filter(
    (f) => f.localRootId === rootId,
  );
  return replaced;
}
export function resumeOptimization(root, rootId, batch, opts = {}) {
  return run(root, rootId, opts, async (state, result) => {
    const { store } = state;
    const saved = await pendingBatch(rootId, store);
    if (!saved || saved.batch !== batch) throw Error(changed);
    const entries = await batchEntries(rootId, batch, store);
    confirmDeletion(
      entries.map((e) => e.plan),
      opts,
    );
    await checkBusy(
      state,
      entries.map((e) => e.review),
    );
    if (saved.completed) {
      const journals = await store.prefix("meta", prefix(rootId) + batch + ":");
      for (const journal of journals.filter((j) => j.complete && !j.indexed)) {
        await restoreMoves(state, journal);
        (state.committed ??= []).push(journal);
      }
    }
    state.finalIndex = entries.at(-1)?.index;
    if (saved.partial) {
      const journal = await store.get(
        "meta",
        prefix(rootId) + batch + ":" + entries[0].index,
      );
      const entry = await recoverBook(state, result, entries.shift(), journal);
      if (entry) entries.unshift(entry);
    }
    await conflicts(
      root,
      entries.map((e) => e.plan),
    );
    await executeEntries(
      state,
      result,
      { ...saved, entries },
      true,
      saved.total - entries.length,
    );
  });
}
async function undoStep(state, journal, step, preview = false) {
  const { root, signal, store, moves, manifests } = state;
  const { from, to, original, after, localId } = step;
  if (step.permanent) return;
  if (step.created) {
    const handle = (await pathExists(root, to))
      ? await resolveFile(root, to)
      : null;
    const snapshot = handle && (await handle.getFile());
    if (
      handle &&
      (!step.committed ||
        (await fingerprintFile(snapshot, { signal })) !== after)
    )
      throw Error("Созданный файл изменён или не подтверждён · " + to);
    const entry = step.recordKey && (await store.get("files", step.recordKey));
    if (entry && !samePath(entry.localPath, to)) throw Error(changed);
    if (preview) return;
    if (handle) {
      await removePath(root, to, handle, snapshot, signal);
      state.retired.add(to);
    }
    if (entry) await store.delete("files", step.recordKey);
    return;
  }
  const target =
    to && (await pathExists(root, to)) ? await resolveFile(root, to) : null;
  const snapshot = target && (await target.getFile());
  const current = snapshot && (await fingerprintFile(snapshot, { signal }));
  if (target && current !== after && !(to === from && current === original))
    throw Error("Файл изменён после оптимизации · " + to);
  const exists = await pathExists(root, from);
  if (
    exists &&
    from !== to &&
    (await fingerprintFile(await fileAt(root, from), { signal })) !== original
  )
    throw Error("Исходный путь занят · " + from);
  const needsRestore = !exists || (to === from && current !== original);
  let backup;
  if (needsRestore) {
    if (step.reference || step.snapshotPath) {
      if (!snapshot || current !== after)
        throw Error("Для отмены нужен сохранённый файл · " + to);
      backup = snapshot;
      if (step.snapshotPath) {
        const delta = await backupSource(
          root,
          journal.operation,
          step.snapshotPath,
        );
        if ((await fingerprintFile(delta, { signal })) !== step.snapshotHash)
          throw Error("Резерв метаданных изменился · " + from);
        backup = await restoreSnapshot(snapshot, delta, {
          signal,
          outputHash: current,
          originalHash: original,
        });
      }
    } else backup = await backupSource(root, journal.operation, from);
    if (
      !step.snapshotPath &&
      (await fingerprintFile(backup, { signal })) !== original
    )
      throw Error("Резервная копия изменилась · " + from);
  }
  if (preview) return;
  if (needsRestore) {
    await writeFileSafely(root, from, backup, {
      backup: !!journal.imported && !!exists,
      overwrite: !!exists,
      signal,
      alreadyLocked: true,
      expected: exists ? { file: snapshot, handle: target } : null,
    });
  }
  const restored = await resolveFile(root, from),
    file = await restored.getFile();
  if ((await fingerprintFile(file, { signal })) !== original)
    throw Error("Не удалось проверить восстановленный файл.");
  if (target && to !== from) {
    await unchanged(root, from, restored, file);
    if (journal.imported && after !== original)
      await backupFile(root, to, snapshot, signal);
    await removePath(root, to, target, snapshot, signal);
    state.retired.add(to);
  }
  if (step.savedKey) {
    const record = await store.get("files", step.savedKey);
    if (samePath(record?.localPath, from)) {
      delete record.optimizedTo;
      await store.put("files", { ...record, presence: "present" });
    }
  }
  await patchDownloads(state, step, true);
  if (step.metaKey) {
    const record = await store.get("files", step.metaKey);
    if (record) manifests.push({ record, path: from });
  }
  if (to) moves.push({ from: to, to: from, localId });
}
export async function undoOptimization(root, rootId, batch, opts = {}) {
  return run(root, rootId, opts, async (state, result) => {
    const { store, signal, onProgress } = state;
    const last = await lastBatch(rootId, store);
    if (!last || last.batch !== batch)
      throw Error("Журнал изменился. Откройте его заново.");
    const pending = await pendingBatch(rootId, store);
    if (pending && pending.batch !== batch)
      throw Error("Сначала завершите или сбросьте текущий план.");
    const busy = busyBooks(await store.all("jobs"), rootId);
    if (last.books.some((j) => j.imported)) {
      if (JSON.stringify(opts.reviewedBooks) !== JSON.stringify(last.books))
        throw Error(
          "Сверьте пути в перенесённом журнале и подтвердите восстановление.",
        );
      await assertPortableUndo(root, rootId, last.books, store, signal);
      // Validate the entire imported batch before writing even one book.
      for (const journal of last.books) {
        if (journal.steps.some((step) => busy.has(String(step.bookId))))
          throw Error("Дождитесь завершения загрузок.");
        for (const step of journal.steps)
          await undoStep(state, journal, step, true);
      }
    }
    for (const [i, journal] of last.books.entries()) {
      if (journal.steps.some((step) => busy.has(String(step.bookId))))
        throw Error("Дождитесь завершения загрузок.");
      onProgress(journal.title, i, last.books.length);
      for (const step of journal.steps)
        await undoStep(state, journal, step, true);
      if (i === 0) await forgetBatch(rootId, batch, store);
      state.started = true;
      while (journal.steps.length) {
        signal?.throwIfAborted();
        await undoStep(state, journal, journal.steps.at(-1));
        journal.steps.pop();
        await store.put("meta", journal);
      }
      await store.delete("meta", journal.key);
      result.completed++;
    }
  });
}
