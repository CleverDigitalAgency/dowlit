import { db } from "./db.js";
import {
  getLibraryDirectoryById,
  isLibrarySystemPath,
  resolveFile,
  withLibraryLock,
} from "./local-files.js";
import {
  buildIndex,
  playableEdition,
  playableProgress,
  regroupIndex,
} from "./audio-index.js";
import { applyBookInfo } from "./book-info.js";
import { normalizeProgress } from "./player-state.js";
import {
  readCatalog,
  persistCatalog,
  readPositions,
  persistPosition,
  keepHistory,
  covers,
  frontier,
  tick,
} from "./portable-store.js";

const indexKey = (root) => "audio-index:" + root;
const configKey = (root) => "audio-config:" + root;
const progressKey = (root, id = "") => "progress:" + root + ":" + id;
// Through 1.9.0 every scan persisted false/false, even when nobody had
// opened the preferences. A catalog revision survives a later opt-out.
// Mark newer choices so an explicit opt-out before the first write sticks.
function needsDefaults(config) {
  return (
    !config?.options ||
    (!config.portabilityVersion &&
      !config.revision &&
      config.options.portable === false &&
      config.options.history === false)
  );
}
export function catalogOptions(config, profile) {
  if (needsDefaults(config))
    return { portable: true, history: profile?.history !== false };
  return { ...config.options };
}
const prefix = (key) => db.prefix("meta", key);
const get = (key) => db.get("meta", key);
const put = (record) => db.put("meta", record);
function broadcast(event, rootId, editionId) {
  if (!globalThis.BroadcastChannel) return;
  const channel = new BroadcastChannel("dowlit-player");
  channel.postMessage({ event, rootId, editionId });
  channel.close();
}
// Unlink takes the registry lock exclusively. A late save must never recreate
// orphan browser records after the user removed the folder.
function lock(name, fn, mode = "exclusive") {
  return globalThis.navigator?.locks
    ? navigator.locks.request(name, { mode }, fn)
    : fn();
}
const registry = (fn) => lock("dowlit-registry", fn, "shared");
const write = (root, fn) => lock("dowlit-audio:" + root, fn);
const warning = (error) =>
  "Данные остались в Chrome. Для записи в папку повторите сканирование. " +
  error.message;
const conflictMessage =
  "На другом устройстве сохранена другая позиция. Выберите место продолжения в плеере.";

function status(config, profile) {
  const options = catalogOptions(config, profile);
  const blocked = options.portable && config?.blocked;
  return {
    options,
    needsScan: needsDefaults(config) || !!config?.pendingImport,
    blocked: !!blocked,
    warning: blocked ? warning(new Error(blocked)) : undefined,
  };
}
export async function getCatalogStatus(rootId) {
  const config = await get(configKey(rootId));
  return status(config, !config && (await get("profile:" + rootId)));
}
export async function getCatalogOptions(rootId) {
  return (await getCatalogStatus(rootId)).options;
}

// The cabinet may close after the index is published but before the last
// book has been restored. A newer scan owns a different completion token.
export async function finishCatalogImport(rootId, token) {
  return registry(() =>
    write(rootId, async () => {
      const config = await get(configKey(rootId));
      if (!token || config?.pendingImport !== token) return;
      delete config.pendingImport;
      await put(config);
    }),
  );
}

function attach(edition, record) {
  edition.conflicts = (record?.alternatives || []).map((row) =>
    playableProgress(edition, row.state),
  );
  edition.clock = record?.clock;
  return playableProgress(edition, record?.state) || null;
}
export async function getProgress(edition) {
  edition.progress = attach(
    edition,
    await get(progressKey(edition.rootId, edition.id)),
  );
  return edition.progress;
}
export async function listEditions({ rootId } = {}) {
  const indexes = rootId
    ? [await get(indexKey(rootId))].filter(Boolean)
    : await prefix("audio-index:");
  const records = new Map(
    (await prefix(rootId ? progressKey(rootId) : "progress:")).map((row) => [
      row.key,
      row,
    ]),
  );
  const result = [];
  for (const index of indexes) {
    for (const item of index.editions) {
      const edition = playableEdition(item);
      if (!edition) continue;
      edition.rootId = index.rootId;
      edition.rootName = index.rootName;
      edition.progress = attach(
        edition,
        records.get(progressKey(index.rootId, edition.id)),
      );
      result.push(edition);
    }
  }
  await applyBookInfo(result);
  return result;
}

// Split journals by stable track identity in one pass, including portions of
// sessions spanning several books. Preserve other playheads as bookmarks on
// a merge. The source records remain intact for a late player/device write.
function regroupProgress(config, editions, sources) {
  const byTrack = new Map();
  const targets = editions.map((edition) => {
    const target = {
      edition,
      states: new Set(),
      bookmarks: [],
      history: [],
      order: [],
      coverage: {},
      durations: {},
    };
    for (const track of edition.tracks) byTrack.set(track.id, target);
    return target;
  });
  for (const { edition, state } of sources) {
    for (const { id } of edition.tracks) {
      const group = byTrack.get(id);
      if (!group) continue;
      group.states.add(state);
      group.coverage[id] = state.coverage[id];
      group.durations[id] = state.durations[id];
    }
    for (const id of state.order) byTrack.get(id)?.order.push(id);
    for (const mark of state.bookmarks)
      byTrack.get(mark.trackId)?.bookmarks.push(mark);
    for (const session of state.history) {
      const parts = new Map();
      for (const event of session.events) {
        const group = byTrack.get(event.trackId);
        if (!group) continue;
        if (!parts.has(group)) parts.set(group, []);
        parts.get(group).push(event);
      }
      for (const [group, events] of parts)
        group.history.push({
          ...session,
          events,
          run: session.run - state.run,
        });
    }
  }
  return targets
    .filter((group) => group.states.size)
    .map((group) => {
      const { edition, history, coverage, bookmarks, order, durations } = group;
      const states = [...group.states].sort(
        (a, b) => b.updatedAt - a.updatedAt,
      );
      const [latest, ...others] = states.filter(
        (s) => byTrack.get(s.trackId) === group,
      );
      for (const prior of others) {
        if (!prior.updatedAt && !prior.position) continue;
        bookmarks.push({
          id: crypto.randomUUID(),
          trackId: prior.trackId,
          position: prior.position,
          createdAt: prior.updatedAt,
          note: "Место до объединения",
        });
      }
      history.sort((a, b) => a.startedAt - b.startedAt);
      const run = states.reduce((n, s) => Math.max(n, s.run), 1);
      for (const session of history) session.run += run;
      const last = history.at(-1),
        event = last?.events.at(-1);
      const crossed = event?.target && byTrack.get(event.target) !== group;
      const fallback = event
        ? {
            trackId: crossed ? event.trackId : event.target || event.trackId,
            position: crossed ? event.from : event.to,
            updatedAt: last.endedAt,
          }
        : {};
      const state = normalizeProgress(edition, {
        ...(latest || fallback),
        run,
        speed: (latest || states[0]).speed,
        order,
        coverage,
        durations,
        history,
        bookmarks: bookmarks.sort((a, b) => b.createdAt - a.createdAt),
        completedAt:
          states.every((s) => s.completedAt) &&
          edition.tracks.every((t) => Object.hasOwn(coverage, t.id))
            ? states[0].completedAt
            : null,
        completions: [...new Set(states.flatMap((s) => s.completions))].sort(
          (a, b) => a - b,
        ),
      });
      return {
        key: progressKey(config.rootId, edition.id),
        clock: tick(config.device),
        dirty: true,
        history: false,
        state,
      };
    });
}

export async function regroupAudio(rootId, selected, options) {
  const root = await getLibraryDirectoryById(rootId);
  if (!root) throw new Error("Подключите папку и обновите список файлов.");
  return withLibraryLock(root, async () => {
    // The picker can remain open while other tabs rename or retag chapters.
    // Check before taking the player lock so playback can keep saving.
    for (const track of selected) {
      const file = await resolveFile(root, track.path)
        .then((h) => h.getFile())
        .catch(() => null);
      if (
        !file ||
        file.size !== track.size ||
        file.lastModified !== track.lastModified
      )
        throw new Error(
          "Аудиофайл изменился. Обновите список файлов перед группировкой.",
        );
    }
    return registry(() =>
      lock("dowlit-index:" + rootId, () =>
        write(rootId, async () => {
          const index = await get(indexKey(rootId)),
            config = await get(configKey(rootId));
          if (!index || !config)
            throw new Error("Подключите папку и обновите список файлов.");
          const { affected, editions } = await regroupIndex(
            index,
            selected,
            options,
          );
          const portable = config.options.portable && !config.blocked;
          const stale =
            "На другом устройстве появились изменения. Обновите список файлов перед группировкой.";
          if (
            portable &&
            (await readCatalog(root))?.revision !== config.revision
          )
            throw new Error(stale);
          const sources = [];
          for (const edition of affected) {
            const record = await get(progressKey(rootId, edition.id));
            if (record?.alternatives?.length)
              throw new Error(
                "Сначала выберите позицию для книги «" +
                  edition.title +
                  "» в плеере.",
              );
            if (portable) {
              const remote = await readPositions(
                root,
                config.libraryId,
                edition,
              );
              if (remote.some((r) => !record || !covers(record.clock, r.clock)))
                throw new Error(stale);
            }
            if (record)
              sources.push({
                edition,
                state: normalizeProgress(edition, record.state),
              });
          }
          // One transaction for all books. The caller's rescan persists the new
          // catalog and dirty positions under the existing portability preferences.
          await db.putMany("meta", [
            index,
            ...regroupProgress(config, editions, sources),
          ]);
          broadcast("catalogChanged", rootId);
        }),
      ),
    );
  });
}
const snapshot = ({ clock, state, history }) => ({ clock, state, history });

// A portable catalog loses the old sidecar paths on its first clean scan.
// Publish a corrected playhead using the ordinary position sync protocol
// while that mapping is still available, so a fresh profile can resume.
async function repairPlayhead(config, edition, record, systemTracks) {
  const state = playableProgress(edition, record?.state, systemTracks);
  if (state === record?.state) return record;
  const corrected = {
    ...record,
    state,
    dirty: true,
    clock: tick(config.device, record.clock),
  };
  await put(corrected);
  return corrected;
}

// The history setting affects both reading and writing. Private sessions survive
// import of another device's public position in the same book.
async function syncPosition(root, config, edition, local, systemTracks) {
  const share = config.options.history;
  const incoming = await readPositions(root, config.libraryId, edition);
  if (!local && !incoming.length) return null;
  const remote = incoming.map((row) => ({
    ...row,
    history: share && row.history,
    state:
      share && row.history ? row.state : keepHistory(row.state, local?.state),
  }));
  // Re-import a previously hidden history when a user explicitly enables it.
  const promoted =
    local &&
    share &&
    !local.history &&
    remote.find(
      (row) =>
        row.history &&
        covers(row.clock, local.clock) &&
        covers(local.clock, row.clock),
    );
  const heads = frontier([
    ...(local ? [promoted || snapshot(local)] : []),
    ...remote,
    ...(local?.alternatives || []),
  ]);
  const [main, ...alternatives] = heads;
  let record = {
    ...main,
    alternatives,
    key: progressKey(config.rootId, edition.id),
    dirty: !!(local?.dirty && main.clock === local.clock),
  };
  record = await repairPlayhead(config, edition, record, systemTracks);
  if (!alternatives.length) {
    if (
      !record.dirty &&
      !record.history &&
      share &&
      (local?.state.history?.length ||
        local?.state.completedAt ||
        local?.state.completions?.length ||
        Object.values(local?.state.coverage || {}).some(
          (ranges) => ranges?.length,
        ))
    ) {
      record.clock = tick(config.device, record.clock);
      record.dirty = true;
    }
    if (record.dirty) {
      await persistPosition(root, config, edition, record);
      record.history = share;
      record.dirty = false;
    }
  }
  await put(record);
  return record;
}

export async function saveProgress(
  edition,
  state,
  { flush = false, resolve = false } = {},
) {
  const { rootId, id } = edition;
  // The player keeps updating state while I/O is in progress.
  const copy = structuredClone(state);
  return registry(() =>
    write(rootId, async () => {
      const config = await get(configKey(rootId));
      if (!config)
        throw new Error(
          "Папка отключена. Добавьте её снова в разделе «На компьютере».",
        );
      const key = progressKey(rootId, id);
      const prior = await get(key);
      const alternatives = prior?.alternatives || [];
      const clocks = resolve
        ? [prior?.clock, ...alternatives.map((x) => x.clock)]
        : [edition.clock];
      // A scan may have imported a newer position while this tab was playing.
      const clock = tick(config.device, ...clocks, {
        [config.device]: prior?.clock?.[config.device] || 0,
      });
      if (!resolve && prior && !covers(clock, prior.clock))
        alternatives.push(snapshot(prior));
      let record = {
        key,
        clock,
        state: copy,
        dirty: true,
        history: false,
        alternatives: resolve
          ? []
          : frontier(alternatives).filter((alt) => !covers(clock, alt.clock)),
      };
      await put(record); // Commit to the profile *before* trying removable storage.
      let problem;
      if (flush && config.options.portable) {
        try {
          if (config.blocked) throw new Error(config.blocked);
          const root = await getLibraryDirectoryById(rootId);
          if (!root) throw new Error("Диск недоступен.");
          record = await syncPosition(root, config, edition, record);
        } catch (error) {
          problem = warning(error);
        }
      }
      attach(edition, record);
      broadcast("progressChanged", rootId, id);
      return {
        portable: config.options.portable,
        written: config.options.portable && !record.dirty,
        warning:
          problem || (edition.conflicts.length ? conflictMessage : undefined),
        conflicts: edition.conflicts,
      };
    }),
  );
}

// Adopt an existing folder's identifiers even if this profile initially did
// a browser-only scan. Trust cached tag samples only from this profile.
export async function indexLibrary(
  rootId,
  rows,
  { options, renames, signal, importToken } = {},
) {
  return registry(() =>
    lock("dowlit-index:" + rootId, async () => {
      const root = await getLibraryDirectoryById(rootId);
      if (!root) throw new Error("Сначала подключите папку библиотеки.");
      const cached = await get(indexKey(rootId));
      const existing = await get(configKey(rootId));
      // A profile can be restored before the first scan. Keep validating
      // its identity until a catalog revision has been committed, including
      // retries after a failed scan or a disconnected drive.
      const profile = !existing?.revision && (await get("profile:" + rootId));
      const previous = catalogOptions(existing, profile);
      options ||= previous;
      options = {
        portable: !!options.portable,
        history: !!options.portable && !!options.history,
      };
      const config = {
        key: configKey(rootId),
        rootId,
        options,
        portabilityVersion: 1,
        device: existing?.device || crypto.randomUUID(),
        libraryId:
          profile?.libraryId || existing?.libraryId || crypto.randomUUID(),
        revision: existing?.revision,
        scannedAt: Date.now(),
      };
      // Honor revocation before any expensive file access.
      if (
        existing &&
        ((!options.portable && previous.portable) ||
          (!options.history && previous.history))
      )
        await write(rootId, () =>
          put({ ...existing, options, portabilityVersion: 1 }),
        );
      let disk;
      if (options.portable) {
        try {
          disk = await readCatalog(root);
          if (
            (config.revision || (profile?.libraryId && disk)) &&
            disk?.libraryId !== config.libraryId
          )
            throw new Error(
              "Файл каталога был удалён или заменён. Проверьте подключённую папку.",
            );
        } catch (error) {
          config.blocked = error.message;
        }
      }
      const fromDisk =
        !!disk && !config.blocked && disk.revision !== config.revision;
      if (fromDisk) config.libraryId = disk.libraryId;
      const saved = (await db.all("files")).filter(
        (file) => file.localRootId === rootId && file.presence === "present",
      );
      const source = fromDisk ? disk : cached;
      const known = new Map(source?.unavailable);
      if (source?.editions) {
        const byId = new Map(source.files.map((file) => [file.trackId, file]));
        for (const book of source.editions)
          for (const track of book.tracks)
            if (track.localId && byId.has(track.id))
              known.set(track.localId, byId.get(track.id));
      }
      const priorFiles = [...(source?.absent || []), ...(source?.files || [])];
      const systemTracks = new Map(
        priorFiles
          .filter((f) => f.trackId && isLibrarySystemPath(f.path))
          .map((f) => [f.trackId, f.path]),
      );
      const index = await buildIndex(root, rows, {
        previous: priorFiles,
        known,
        trustCache: !fromDisk,
        saved,
        signal,
        renames,
      });
      signal?.throwIfAborted();
      let problem;
      if (options.portable && !config.blocked) {
        try {
          config.revision = await persistCatalog(
            root,
            config.libraryId,
            index,
            disk,
          );
        } catch (error) {
          config.blocked = error.message;
        }
      }
      if (
        importToken &&
        options.portable &&
        !config.blocked &&
        (!existing?.revision ||
          existing.pendingImport ||
          !existing.options?.portable ||
          previous.history !== options.history ||
          fromDisk)
      )
        config.pendingImport = importToken;
      await write(rootId, () =>
        db.putMany("meta", [
          config,
          { key: indexKey(rootId), rootId, rootName: root.name, ...index },
        ]),
      );
      const sync = !config.blocked && options.portable;
      if (sync || systemTracks.size) {
        for (const edition of index.editions) {
          signal?.throwIfAborted();
          try {
            const record = await write(rootId, async () => {
              const local = await get(progressKey(rootId, edition.id));
              return sync
                ? syncPosition(root, config, edition, local, systemTracks)
                : repairPlayhead(config, edition, local, systemTracks);
            });
            if (record?.alternatives?.length) problem ||= conflictMessage;
          } catch (error) {
            problem = warning(error);
          }
        }
      }
      broadcast("catalogChanged", rootId);
      const info = status(config);
      return {
        ...info,
        editions: await listEditions({ rootId }),
        warning: info.warning || problem,
      };
    }),
  );
}
