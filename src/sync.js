import { downloadUrl, normalizeFiles } from "./core.js";

const watching = (book) => book?.downloadRestricted || book?.downloadRecheck;

// A restricted edition deliberately caches an empty, "loaded" file list.
// Revisit only those editions, and only when the catalogue doesn't still
// explicitly prohibit downloads. This reads metadata, never the file itself.
async function checkRestorations(api, raw, watchedIds, signal) {
  const candidates = new Set();
  for (const item of raw) {
    const id = String(item.id ?? item.art_id);
    if (item.is_drm !== true && watchedIds.has(id)) candidates.add(id);
  }
  const restored = new Map();
  for (const id of candidates) {
    try {
      signal.throwIfAborted();
      const meta = await api.fetchBook(id, { signal });
      if (String(meta.id ?? meta.art_id) !== id || meta.is_drm !== false)
        continue;
      signal.throwIfAborted();
      const files = normalizeFiles(await api.fetchFiles(id, { signal })).filter(
        (file) => {
          if (file.fragment) return false;
          try {
            downloadUrl(id, file);
            return true;
          } catch {
            return false;
          }
        },
      );
      if (files.length)
        restored.set(id, {
          files,
          formats: [...new Set(files.map((file) => file.format))],
          formatsLoaded: true,
          formatsError: null,
          formatsUpdatedAt: Date.now(),
        });
    } catch (error) {
      if (
        error.name === "AbortError" ||
        ["AUTH", "AUTH_MISMATCH"].includes(error.code)
      )
        throw error;
      // A bad edition response is inconclusive. Keep the old restriction and
      // try next sync, without turning an isolated error into a catalogue failure.
      if (["NETWORK", "RATE_LIMIT"].includes(error.code)) break;
    }
  }
  return restored;
}

// Commit only complete scans; never turn an interrupted request into an empty catalog.
export class LibrarySync {
  constructor({
    database,
    api,
    normalizeBook,
    changed = () => {},
    notify = async () => {},
  }) {
    Object.assign(this, { database, api, normalizeBook, changed, notify });
    this.state = {
      running: false,
      phase: "",
      count: 0,
      lastSuccess: null,
      error: null,
    };
    this.generation = 0;
    this.flight = null;
  }
  cancel() {
    this.generation++;
    this.controller?.abort();
    this.flight = null;
    this.state = { ...this.state, running: false, phase: "", error: null };
  }
  run(account) {
    if (this.flight) return this.flight;
    const generation = ++this.generation;
    this.controller = new AbortController();
    const { signal } = this.controller;
    this.state = {
      ...this.state,
      running: true,
      phase: "library",
      count: 0,
      error: null,
    };
    this.changed();
    this.flight = (async () => {
      try {
        const identity = await this.api.getAccount({ signal });
        if (generation !== this.generation) return;
        if (identity.id !== account.id)
          throw Object.assign(
            new Error(
              "Аккаунт ЛитРес изменился. Подключите нужный аккаунт заново.",
            ),
            { code: "AUTH_MISMATCH" },
          );
        const raw = await this.api.fetchLibrary({
          signal,
          onProgress: (count) => {
            if (generation !== this.generation) return;
            this.state.count =
              typeof count === "number" ? count : count.count || 0;
            this.changed();
          },
        });
        if (generation !== this.generation) return;
        const watchedIds = new Set(
          (await this.database.all("books", account.id))
            .filter(watching)
            .map((b) => b.id),
        );
        if (generation !== this.generation) return;
        let restored = new Map();
        if (watchedIds.size) {
          this.state.phase = "formats";
          this.changed();
          restored = await checkRestorations(this.api, raw, watchedIds, signal);
          if (generation !== this.generation) return;
        }
        const finalIdentity = await this.api.getAccount({ signal });
        if (finalIdentity.id !== account.id)
          throw Object.assign(
            new Error(
              "Аккаунт изменился во время проверки. Каталог не заменён.",
            ),
            { code: "AUTH_MISMATCH" },
          );
        // Preserve changes made in the UI while the network checks ran.
        const old = new Map(
          (await this.database.all("books", account.id)).map((b) => [b.id, b]),
        );
        const previous = await this.database.get("meta", `sync:${account.id}`);
        const baseline = !!previous?.baselineCompletedAt;
        const stamp = new Date().toISOString();
        const books = [];
        const seen = new Set();
        const fresh = [];
        for (const item of raw) {
          const id = String(item.id ?? item.art_id);
          if (seen.has(id)) continue;
          seen.add(id);
          const prior = old.get(id);
          const verified = watching(prior) && restored.get(id);
          // A partial catalogue record alone must not unlock a stale job.
          const edition = watching(prior)
            ? { ...item, is_drm: !verified }
            : item;
          const book = {
            ...this.normalizeBook(edition, prior || {}),
            ...verified,
            id,
            key: `${account.id}:${id}`,
            accountId: account.id,
            firstSeenAt: prior?.firstSeenAt || stamp,
            lastSeenAt: stamp,
            available: true,
          };
          if (verified) {
            book.downloadRecheck = false;
            book.downloadRestored = true;
          }
          if (verified || (!prior && baseline)) {
            book.isNew = true;
            fresh.push(id);
          } else book.isNew = !!book.isNew;
          books.push(book);
        }
        for (const [id, book] of old)
          if (!seen.has(id))
            books.push({
              ...book,
              available: false,
              ...(book.downloadRestored
                ? { isNew: false, downloadRestored: false }
                : {}),
            });
        if (generation !== this.generation) return;
        const unread = new Map(
          books.filter((b) => b.available && b.isNew).map((b) => [b.id, b]),
        );
        const syncState = {
          baselineCompletedAt: previous?.baselineCompletedAt || stamp,
          lastSuccess: stamp,
          count: raw.length,
          pendingNotificationIds: [
            ...new Set([...(previous?.pendingNotificationIds || []), ...fresh]),
          ].filter((id) => unread.has(id)),
        };
        await this.database.commitCatalog(account.id, books, syncState);
        if (generation !== this.generation) return;
        this.state = {
          ...this.state,
          lastSuccess: stamp,
          count: raw.length,
          error: null,
        };
        if (syncState.pendingNotificationIds.length) {
          const delivered = await this.notify(
            account,
            syncState.pendingNotificationIds,
            syncState.pendingNotificationIds.filter(
              (id) => unread.get(id).downloadRestored,
            ).length,
          );
          if (delivered && generation === this.generation)
            await this.database.put("meta", {
              key: `sync:${account.id}`,
              ...syncState,
              pendingNotificationIds: [],
            });
        }
        return { count: raw.length, newCount: fresh.length };
      } catch (error) {
        if (generation === this.generation) {
          this.state.error = error.message;
          throw error;
        }
      } finally {
        if (generation === this.generation) {
          this.state.running = false;
          this.state.phase = "";
        }
        if (generation === this.generation) this.flight = null;
        this.changed();
      }
    })();
    return this.flight;
  }
}
