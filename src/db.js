// Durable device-local catalog. Credentials never enter this database.
const NAME = "dowlit-device-library";
const VERSION = 1;
const KEYS = {
  accounts: "id",
  books: "key",
  files: "key",
  jobs: "id",
  meta: "key",
};
let connection;
export function openDatabase() {
  if (!connection)
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open(NAME, VERSION);
      request.onupgradeneeded = () => {
        for (const [name, keyPath] of Object.entries(KEYS)) {
          if (!request.result.objectStoreNames.contains(name)) {
            const store = request.result.createObjectStore(name, { keyPath });
            if (["books", "files", "jobs"].includes(name))
              store.createIndex("accountId", "accountId");
          }
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          connection = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        connection = null;
        reject(request.error);
      };
      request.onblocked = () => {
        connection = null;
        reject(new Error("Закройте другие окна dowlit для обновления базы."));
      };
    });
  return connection;
}
async function operation(name, mode, run) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(name, mode);
    let result;
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = transaction.onerror = () =>
      reject(transaction.error || new Error("Ошибка локальной базы"));
    try {
      run(transaction.objectStore(name), (value) => {
        result = value;
      });
    } catch (error) {
      transaction.abort();
      reject(error);
    }
  });
}
export const db = {
  // Jobs and file records must describe the same point in time.
  async downloadSnapshot(rootId) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(
        ["books", "jobs", "files", "meta"],
        "readonly",
      );
      const jobs = tx.objectStore("jobs").getAll();
      const books = tx.objectStore("books").getAll();
      const files = tx.objectStore("files").getAll();
      const checks = tx
        .objectStore("meta")
        .getAll(IDBKeyRange.bound("audio-check:", "audio-check:\uffff"));
      // Read the completed edits and their download keys in the same transaction.
      const prefix = "optimizer:" + rootId + ":journal:";
      const journals =
        rootId &&
        tx
          .objectStore("meta")
          .getAll(IDBKeyRange.bound(prefix, prefix + "\uffff"));
      const pending =
        rootId && tx.objectStore("meta").get("optimizer:" + rootId + ":resume");
      tx.oncomplete = () =>
        resolve({
          jobs: jobs.result,
          books: books.result,
          files: files.result,
          checks: checks.result,
          journals: journals?.result,
          pendingBatch: pending?.result?.batch,
        });
      tx.onabort = () =>
        reject(tx.error || new Error("Не удалось прочитать очередь"));
    });
  },
  async importProfile(profile, downloads, journals = []) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(Object.keys(KEYS), "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () =>
        reject(tx.error || new Error("Не удалось восстановить очередь"));
      try {
        for (const { account, books, files, jobs, meta } of downloads) {
          for (const [name, rows] of Object.entries({
            accounts: [account],
            books,
            files,
            jobs,
            meta,
          })) {
            const store = tx.objectStore(name);
            for (const row of rows) {
              const lookup = store.getKey(row[KEYS[name]]);
              lookup.onsuccess = () => {
                if (lookup.result === undefined) store.add(row);
              };
            }
          }
        }
        // Never allow a copied profile to overwrite an existing journal.
        for (const journal of journals) tx.objectStore("meta").add(journal);
        tx.objectStore("meta").add(profile);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  },
  // Forget references atomically across accounts. Never modify the directory.
  async unlinkFolder(rootId) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = database.transaction(["jobs", "files", "meta"], "readwrite");
      let active = false,
        blocked;
      tx.oncomplete = () => resolve({ active });
      tx.onabort = () =>
        reject(blocked || tx.error || new Error("Не удалось отключить папку"));
      function visit(store, fn) {
        const req = tx.objectStore(store).openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          fn(cursor, cursor.value);
          if (!blocked) cursor.continue();
        };
      }
      visit("jobs", (cursor, job) => {
        if (job.folderRootId !== rootId) return;
        if (
          !(job.portableRetry && job.status === "paused" && !job.downloadId) &&
          ![
            "completed",
            "failed",
            "restricted",
            "cancelled",
            "restored",
          ].includes(job.status)
        ) {
          blocked = new Error(
            "У папки есть незавершённые загрузки. Завершите или отмените их в разделе «Загрузки» соответствующего аккаунта.",
          );
        } else if (
          job.status === "completed" &&
          job.postprocess?.status === "processing" &&
          job.postprocess.leaseUntil > Date.now()
        ) {
          blocked = new Error(
            "Дождитесь завершения распаковки архива в этой папке.",
          );
        }
        if (blocked) tx.abort();
        else cursor.delete();
      });
      visit("files", (cursor, file) => {
        if (file.localRootId !== rootId) return;
        if (
          file.key.endsWith(":folder:" + rootId) ||
          String(file.downloadId).startsWith("folder:")
        )
          cursor.delete();
        else {
          // A Chrome download may have been matched during a scan.
          for (const field of [
            "localRootId",
            "localRoot",
            "localPath",
            "localSize",
            "localModifiedAt",
            "locallyModified",
            "presenceSource",
          ])
            delete file[field];
          cursor.update({ ...file, presence: "unknown" });
        }
      });
      visit("meta", (cursor, row) => {
        if (row.key === "local-library-root" && row.rootId === rootId) {
          active = true;
          cursor.delete();
        } else if (
          row.key === "library-root:" + rootId ||
          row.key === "profile:" + rootId ||
          row.key === "interface:" + rootId ||
          row.key === "local-index:" + rootId ||
          row.key === "file-identity:" + rootId ||
          row.key.startsWith("optimizer:" + rootId + ":") ||
          row.key === "import-originals:" + rootId ||
          row.key.startsWith("import-copy:" + rootId + ":") ||
          row.key.startsWith("detached-reading:" + rootId + ":") ||
          row.key.startsWith("book-info:" + rootId + ":") ||
          row.key.startsWith("book-art:" + rootId + ":") ||
          row.key === "audio-index:" + rootId ||
          row.key === "audio-config:" + rootId ||
          row.key.startsWith("progress:" + rootId + ":") ||
          row.key.startsWith("reading:" + rootId + ":") ||
          row.key.startsWith("local-tags:" + rootId + ":") ||
          ((row.key.startsWith("audio-check:") ||
            row.key.startsWith("result:audio-check:")) &&
            row.folderRootId === rootId) ||
          (row.key.startsWith("plan:") && row.destination?.rootId === rootId) ||
          (row.key.startsWith("transfer:") && row.job?.folderRootId === rootId)
        )
          cursor.delete();
      });
    });
  },
  prefix: (name, prefix) =>
    operation(name, "readonly", (store, done) => {
      const request = store.getAll(
        IDBKeyRange.bound(prefix, prefix + "\uffff"),
      );
      request.onsuccess = () => done(request.result);
    }),
  get: (name, key) =>
    operation(name, "readonly", (store, done) => {
      const request = store.get(key);
      request.onsuccess = () => done(request.result);
    }),
  all: (name, accountId) =>
    operation(name, "readonly", (store, done) => {
      const request =
        accountId === undefined
          ? store.getAll()
          : store.index("accountId").getAll(accountId);
      request.onsuccess = () => done(request.result);
    }),
  put: (name, value) =>
    operation(name, "readwrite", (store, done) => {
      store.put(value);
      done(value);
    }),
  putMany: (name, values, remove = []) =>
    operation(name, "readwrite", (store, done) => {
      remove.forEach((key) => store.delete(key));
      values.forEach((value) => store.put(value));
      done(values.length);
    }),
  delete: (name, key) =>
    operation(name, "readwrite", (store) => store.delete(key)),
  async commitCatalog(accountId, books, syncState) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(["books", "meta"], "readwrite");
      for (const book of books) transaction.objectStore("books").put(book);
      transaction
        .objectStore("meta")
        .put({ key: `sync:${accountId}`, ...syncState });
      transaction.oncomplete = resolve;
      transaction.onabort = transaction.onerror = () =>
        reject(
          transaction.error || new Error("Не удалось сохранить библиотеку"),
        );
    });
  },
};

// Same transaction boundary is used by tests with a deterministic in-memory adapter.
export function memoryDatabase() {
  const stores = Object.fromEntries(
    Object.keys(KEYS).map((key) => [key, new Map()]),
  );
  const clone = (value) =>
    value === undefined ? undefined : structuredClone(value);
  return {
    async get(name, key) {
      return clone(stores[name].get(key));
    },
    async all(name, accountId) {
      return [...stores[name].values()]
        .filter((row) => accountId === undefined || row.accountId === accountId)
        .map(clone);
    },
    async put(name, row) {
      stores[name].set(row[KEYS[name]], clone(row));
      return clone(row);
    },
    async putMany(name, rows, remove = []) {
      remove.forEach((key) => stores[name].delete(key));
      for (const row of rows) stores[name].set(row[KEYS[name]], clone(row));
      return rows.length;
    },
    async delete(name, key) {
      stores[name].delete(key);
    },
    async commitCatalog(accountId, books, state) {
      await this.putMany("books", books);
      await this.put("meta", { key: `sync:${accountId}`, ...state });
    },
  };
}
