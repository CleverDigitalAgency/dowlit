// sql.js 1.14.1, dist/sql-asm-memory-growth.js. Runs offline in a classic
// worker under the extension's normal "script-src 'self'" policy.
importScripts("./vendor/sql-asm.js");

// One fresh database per export. Never run SQL supplied by files or messages.
// UTC timestamps are milliseconds since the epoch. Audio positions are seconds.
const schema = `
  PRAGMA application_id = 0x44574c54;
  PRAGMA user_version = 2;
  PRAGMA foreign_keys = ON;
  BEGIN;
  CREATE TABLE library (library_id TEXT PRIMARY KEY, revision TEXT, history_enabled INTEGER);
  CREATE TABLE books (id TEXT PRIMARY KEY, kind TEXT, title TEXT, author TEXT, version TEXT, narrator TEXT);
  CREATE TABLE files (
    path TEXT PRIMARY KEY, book_id TEXT REFERENCES books(id), size INTEGER,
    track_id TEXT, ordinal INTEGER, duration_seconds REAL
  );
  CREATE TABLE positions (
    book_id TEXT PRIMARY KEY REFERENCES books(id), track_id TEXT, seconds REAL, speed REAL,
    paragraph INTEGER, paragraph_offset REAL, progress REAL, updated_at INTEGER
  );
  CREATE TABLE bookmarks (
    book_id TEXT REFERENCES books(id), track_id TEXT, seconds REAL, note TEXT,
    paragraph INTEGER, paragraph_offset REAL, progress REAL, created_at INTEGER
  );
  CREATE TABLE history (
    book_id TEXT REFERENCES books(id), started_at INTEGER, ended_at INTEGER, kind TEXT,
    track_id TEXT, from_seconds REAL, to_seconds REAL, target_track_id TEXT
  );
  CREATE INDEX tracks ON files(book_id, ordinal);
  CREATE INDEX marks ON bookmarks(book_id, created_at);
  CREATE INDEX sessions ON history(book_id, started_at);
`;

self.onmessage = async ({ data }) => {
  let db;
  try {
    const SQL = await initSqlJs();
    db = new SQL.Database();
    db.run(schema);
    for (const name of [
      "library",
      "books",
      "files",
      "positions",
      "bookmarks",
      "history",
    ]) {
      const rows = data[name];
      if (!rows.length) continue;
      const fields = rows[0].map(() => "?").join(",");
      const insert = db.prepare(`INSERT INTO ${name} VALUES (${fields})`);
      try {
        for (const row of rows) insert.run(row);
      } finally {
        insert.free();
      }
    }
    db.run("COMMIT");
    const bytes = db.export();
    self.postMessage({ bytes }, [bytes.buffer]);
  } catch (error) {
    self.postMessage({ error: String(error.message || error) });
  } finally {
    db?.close();
  }
};
