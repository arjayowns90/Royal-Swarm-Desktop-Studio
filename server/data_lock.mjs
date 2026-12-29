// v1.1.10 (DAT-20): one server per data folder. Every server keeps the chats in memory and saves them as a whole, so two servers on one
// folder used to delete each other's new chats without a word.
//
// The lock is an open SQLite transaction (BEGIN EXCLUSIVE) on a small file of its own, <dataDir>/server.lock. The system lets go of it by
// itself when the program ends in any way, so nothing stale can stay behind: there is no process number to check and no file to delete.
// The file holds one empty page, has no side files (journal_mode DELETE, and the lock itself writes nothing) and is never removed.
//
// Known limit: a server older than v1.1.10 does not ask for this lock.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const LOCK_FILE = "server.lock";
/** How a start ends when the folder is taken (the same number, and so the same words in the shell, as EXIT_DB_BUSY in server/db_rename.mjs). */
export const EXIT_DATA_BUSY = 75;
/** How a start ends when another program took the port between the choice and the start. The shell tries again with a new one. */
export const EXIT_PORT_BUSY = 77;
/** Long enough for a closing server (10 s at most), short enough for the 45 s the shell waits for a start. */
export const LOCK_WAIT_MS = 15_000;
const RETRY_MS = 100;
/** A file that cannot be opened for a moment (a virus scanner, a backup program) gets this long before it is an error. */
const OPEN_WAIT_MS = 2_000;
export const DATA_BUSY_TEXT = "Royal-Swarm is already running with this data folder. Close the other one, then start again. Your chats are safe.";

const SQLITE_BUSY = 5; const SQLITE_LOCKED = 6; const SQLITE_CANTOPEN = 14; const SQLITE_NOTADB = 26;
const codeOf = (e) => (e?.code === "ERR_SQLITE_ERROR" ? Number(e.errcode) & 0xff : 0);

/**
 * Take the lock of a data folder, or wait up to waitMs for it. Returns { file, release() }; release() may be called twice.
 * Throws exitCode 75 only when another server really holds it. Missing rights or a damaged file is a normal start error.
 */
export async function acquireDataLock(dataDir, { waitMs = LOCK_WAIT_MS, retryMs = RETRY_MS } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, LOCK_FILE);
  const t0 = performance.now();
  for (;;) {
    let db = null;
    try {
      db = new DatabaseSync(file);
      db.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE;");
      // A new, empty file gets its first page once. From then on the lock writes nothing, so no journal file lies beside it while it is held.
      if (!db.prepare("PRAGMA user_version").get().user_version) db.exec("PRAGMA user_version = 1;");
      db.exec("BEGIN EXCLUSIVE;");
      let held = db;
      return { file, release() { const d = held; held = null; if (!d) return; try { d.exec("ROLLBACK"); } catch { /* closing lets go as well */ } try { d.close(); } catch { /* closed */ } } };
    } catch (e) {
      try { db?.close(); } catch { /* never opened */ }
      const code = codeOf(e); const waited = performance.now() - t0; const busy = code === SQLITE_BUSY || code === SQLITE_LOCKED;
      if (busy && waited >= waitMs) throw Object.assign(new Error(DATA_BUSY_TEXT, { cause: e }), { code: "EDATABUSY", exitCode: EXIT_DATA_BUSY, dataDir });
      if (!busy && (code !== SQLITE_CANTOPEN || waited >= Math.min(waitMs, OPEN_WAIT_MS))) {
        const why = code === SQLITE_NOTADB ? "it holds something else. Delete this one file, then start again" : String(e?.message || e);
        throw Object.assign(new Error(`The lock file of the data folder cannot be used (${file}): ${why}`, { cause: e }), { code: "EDATALOCK", dataDir });
      }
    }
    await new Promise((r) => setTimeout(r, retryMs));
  }
}

/** A taken port gets its own exit code; every other start error stays what it is. */
export function namePortError(e) {
  if (e?.code === "EADDRINUSE" && !e.exitCode) e.exitCode = EXIT_PORT_BUSY;
  return e;
}
