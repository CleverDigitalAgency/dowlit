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
        const identity = await this.api.getAccount();
        if (identity.id !== account.id)
          throw Object.assign(
            new Error(
              "Аккаунт ЛитРес изменился. Подключите нужный аккаунт заново.",
            ),
            { code: "AUTH_MISMATCH" },
          );
        const raw = await this.api.fetchLibrary({
          signal: this.controller.signal,
          onProgress: (count) => {
            if (generation !== this.generation) return;
            this.state.count =
              typeof count === "number" ? count : count.count || 0;
            this.changed();
          },
        });
        if (generation !== this.generation) return;
        const finalIdentity = await this.api.getAccount();
        if (finalIdentity.id !== account.id)
          throw Object.assign(
            new Error(
              "Аккаунт изменился во время проверки. Каталог не заменён.",
            ),
            { code: "AUTH_MISMATCH" },
          );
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
          const book = {
            ...this.normalizeBook(item, prior || {}),
            id,
            key: `${account.id}:${id}`,
            accountId: account.id,
            firstSeenAt: prior?.firstSeenAt || stamp,
            lastSeenAt: stamp,
            isNew: prior?.isNew || (!prior && baseline),
            available: true,
          };
          books.push(book);
          if (!prior && baseline) fresh.push(id);
        }
        for (const [id, book] of old)
          if (!seen.has(id)) books.push({ ...book, available: false });
        if (generation !== this.generation) return;
        const syncState = {
          baselineCompletedAt: previous?.baselineCompletedAt || stamp,
          lastSuccess: stamp,
          count: raw.length,
          pendingNotificationIds: [
            ...new Set([...(previous?.pendingNotificationIds || []), ...fresh]),
          ].filter((id) => books.some((book) => book.id === id && book.isNew)),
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
          );
          if (delivered)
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
