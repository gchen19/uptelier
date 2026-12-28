'use strict';

// Read-only looks into an agent's own SQLite database (OpenCode, Antigravity).
// node:sqlite came with Node 22.5 and needs no flag since 22.13; without it
// these agents have no messages view, and their screen is shown instead.

let sqlite;
function lib() {
  if (sqlite === undefined) { try { sqlite = require('node:sqlite'); } catch (_) { sqlite = null; } }
  return sqlite;
}

// use(all): all(sql, ...params) -> rows. Opened and closed each time: the
// agent owns the file, and may replace it with an update.
// -> what use() returns, or `fallback` where the database can't be read (not
// there, another layout, busy for too long).
function readDb(file, use, fallback = null) {
  const s = lib();
  if (!s) return fallback;
  let db;
  try {
    db = new s.DatabaseSync(file, { readOnly: true, timeout: 250 });
    return use((sql, ...params) => db.prepare(sql).all(...params));
  } catch (_) {
    return fallback;
  } finally { try { if (db) db.close(); } catch (_) { /* closed */ } }
}

module.exports = { readDb, available: () => !!lib() };
