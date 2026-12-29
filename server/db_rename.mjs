// v1.1.9 (DAT-18): the chat database is called RoyalSwarm.db now. A folder that still has hivemind.db gets it under the new name at
// the next start: the same file, not a copy. Its write-ahead log is folded into it first, then the file gets the new name as a
// second name (the system itself refuses a taken one) and loses the old name. A stop at any point leaves a complete database
// under at least one name, and the next start goes on from there.
//
// Two different databases in one folder (a downgrade, or a copy put back by hand): RoyalSwarm.db wins unless it holds nothing. The
// other one goes to backups/, never deleted. Nothing is compared by date or count: a restored backup is older on purpose.
//
// A database another program holds open is waited for (BUSY_WAIT_MS), then the start ends with EXIT_DB_BUSY. No second database is
// ever started beside it. src-tauri/src/lib.rs turns both exit codes into a message.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DB_FILENAME, DB_SCHEMA_VERSION, LEGACY_DB_FILENAME } from "./db_store.mjs";
import { assertIntact, canRestoreLastGood, finishCutOffRestore, freeDbBackup, isConfirmedDbCorruption, quarantineFile, restoreFromLastGood, setDbAside, setStrayLogsAside } from "./db_migrate.mjs";
import { pendingRecovery } from "./storage_hygiene.mjs";

export const EXIT_DB_BUSY = 75;
export const EXIT_DB_CHECK = 76;
export const DB_BUSY_TEXT = "Another program has your chat database open. Close it, then start again. Your chats are safe.";
export const DB_CHECK_TEXT = "Your chat database needs a safety check before it can open. Nothing was changed. See the log for the two file names.";
export const BUSY_WAIT_MS = 15_000;
export const BUSY_RETRY_MS = 500;
/** One look at a locked database: SQLite's own wait, counted inside BUSY_WAIT_MS. */
const SQLITE_WAIT_MS = 250;
/** A busy old database beside a healthy new one is left alone for this start; the other call sites do not ask again. */
const LEFT_ALONE_MS = 60_000;

const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SQLITE_CANTOPEN = 14;
const LOCK_CODES = Object.freeze(["EBUSY", "EPERM", "EACCES"]);
/** How a drive says that it has no hard links (exFAT on Windows answers EISDIR). */
const NO_LINK_CODES = Object.freeze(["EXDEV", "ENOSYS", "EPERM", "ENOTSUP", "EOPNOTSUPP", "EISDIR"]);

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepBuf, 0, 0, ms);
const there = (p) => { try { return fs.lstatSync(p, { bigint: true }); } catch (e) { if (e?.code === "ENOENT") return null; throw e; } };

const heldOpen = (what, cause) => Object.assign(new Error(what), { code: "EDBHELDOPEN", cause });
const isBusy = (e) => e?.code === "EDBHELDOPEN" || e?.code === "EBUSY" || (e?.code === "ERR_SQLITE_ERROR" && [SQLITE_BUSY, SQLITE_LOCKED].includes(Number(e.errcode) & 0xff));
/** Run one file step; a locked file is "busy", every other error stays what it is. */
function fileStep(what, step) {
  try { return step(); } catch (e) { throw LOCK_CODES.includes(e?.code) ? heldOpen(`${what} (${e.code})`, e) : e; }
}

/** Notices for Settings > Storage that the state store has not saved yet, and folders whose busy old database is left for the next start. */
const notices = new Map();
const leftAlone = new Map();
const keyOf = (dataDir) => path.resolve(String(dataDir));
/** The notice of an adoption in this process, once: { kind, text, at } or null. */
export function takeAdoptionNotice(dataDir) {
  const n = notices.get(keyOf(dataDir)) ?? null;
  notices.delete(keyOf(dataDir));
  return n;
}
/** Tests only: behave like a new process. */
export function forgetAdoptions() { notices.clear(); leftAlone.clear(); }

// ------------------------------------------------------------------------------------------------ one database file
/** Something SQLite may still have to play back: a write-ahead log with content, or any rollback journal. */
const hasLiveLog = (db) => (there(`${db}-wal`)?.size ?? 0n) > 0n || Boolean(there(`${db}-journal`));

/** The empty log and the index SQLite left behind. Never touches a log that still counts. */
function dropLeftovers(db) {
  if (hasLiveLog(db)) return;
  for (const s of ["-wal", "-shm"]) if (there(db + s)) fileStep(`${path.basename(db)}${s} is in use`, () => fs.unlinkSync(db + s));
}

/** Open the raw file (no schema, no journal mode: nothing in it changes) and run `use(db)`. Closed in every outcome. */
function withDb(file, use) {
  let db;
  try { db = new DatabaseSync(file); } catch (e) {
    if ((Number(e?.errcode) & 0xff) === SQLITE_CANTOPEN) { try { fs.closeSync(fs.openSync(file, "r+")); } catch (probe) { if (probe?.code === "EBUSY") throw heldOpen(`${path.basename(file)} is in use`, probe); } }
    throw e;
  }
  try {
    db.exec(`PRAGMA busy_timeout = ${SQLITE_WAIT_MS};`);
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    const version = tables.has("meta") ? Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value) : NaN;
    if (version > DB_SCHEMA_VERSION) throw new Error(`${path.basename(file)} uses schema v${version}, newer than this build supports (v${DB_SCHEMA_VERSION}). Update Royal-Swarm Desktop Studio.`);
    return use(db, tables);
  } finally { db.close(); }
}

/** Fold the log into the file and switch to one self-contained file. Anything but a clean answer means another program has it open. */
function fold(file) {
  const name = path.basename(file);
  withDb(file, (db) => {
    const c = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    if (Number(c?.busy) !== 0 || Number(c.log) !== Number(c.checkpointed)) throw heldOpen(`the log of ${name} could not be folded in`);
    const mode = db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode;
    if (mode !== "delete") throw heldOpen(`${name} stayed in ${mode} mode`);
  });
  if (hasLiveLog(file)) throw heldOpen(`${name} was opened again`);
}

/** { state: "data" | "empty" | "corrupt", cause? }. Data = at least one project, thread or message. Any other problem throws. */
function inspect(file) {
  try {
    return withDb(file, (db, tables) => {
      assertIntact(db, "quick_check", path.basename(file));
      return { state: ["projects", "threads", "messages"].some((t) => tables.has(t) && db.prepare(`SELECT 1 AS x FROM ${t} LIMIT 1`).get()) ? "data" : "empty" };
    });
  } catch (cause) {
    if (isConfirmedDbCorruption(cause)) return { state: "corrupt", cause };
    throw cause;
  }
}

/** Give the folded file `from` the name `to`. Never replaces a file: false = the name is taken. */
function moveTo(from, to, link) {
  const name = path.basename(from);
  let linked = false;
  if (!there(from)?.isSymbolicLink()) {
    try { link(from, to); linked = true; } catch (e) {
      if (e?.code === "EEXIST") return false;
      if (!NO_LINK_CODES.includes(e?.code)) throw LOCK_CODES.includes(e?.code) ? heldOpen(`${name} is in use (${e.code})`, e) : e;
    }
  }
  if (linked) {
    try { fs.unlinkSync(from); } catch (e) { try { fs.unlinkSync(to); } catch { /* two names of one file: finishRename() */ } throw heldOpen(`${name} is in use (${e?.code})`, e); }
  } else {
    if (there(to)) return false;
    fileStep(`${name} is in use`, () => fs.renameSync(from, to));
  }
  dropLeftovers(from);
  return true;
}

// ------------------------------------------------------------------------------------------------ the two names
/** One look at the folder. Returns a finished result, or null when something moved and the folder must be looked at again. */
function step(ctx) {
  const { dataDir } = ctx;
  const [oldDb, newDb] = [LEGACY_DB_FILENAME, DB_FILENAME].map((n) => path.join(dataDir, n));
  const [o, n] = [there(oldDb), there(newDb)];
  if (!o || (o.isSymbolicLink() && !fs.existsSync(oldDb))) return { status: "none" };
  if (!n) return adopt(ctx, oldDb, newDb);
  if (o.ino && o.ino === n.ino && o.dev === n.dev) return finishRename(oldDb, newDb);
  return settleTwo(ctx, oldDb, newDb);
}

/** Two names of one file: a rename that was cut off between its two steps. */
function finishRename(oldDb, newDb) {
  const [oldLive, newLive] = [hasLiveLog(oldDb), hasLiveLog(newDb)];
  if (oldLive && newLive) {
    throw Object.assign(new Error(`${DB_CHECK_TEXT} The two names are ${LEGACY_DB_FILENAME} and ${DB_FILENAME}: one file, and each name has a log with changes that are not folded in.`), { code: "EDBRENAMECHECK", exitCode: EXIT_DB_CHECK });
  }
  const spare = oldLive ? newDb : oldDb; // the name without changes of its own goes
  fileStep(`${path.basename(spare)} is in use`, () => fs.unlinkSync(spare));
  dropLeftovers(spare);
  return oldLive ? null : { status: "finished" };
}

/** Only the old name is there. */
function adopt({ dataDir, now, link, notice }, oldDb, newDb) {
  // RoyalSwarm.db was here and its restore was cut off: this old database is a stale one. (notice: settleTwo() has just chosen it.)
  if (!notice && finishCutOffRestore(dataDir, { now })) return null;
  // First of all, so that no way out of here plays the log of a database that is gone onto the one that gets its name.
  if (!fileStep(`the log of ${DB_FILENAME} is in use`, () => setStrayLogsAside(dataDir, now))) return null;
  try { fold(oldDb); } catch (e) {
    if (!isConfirmedDbCorruption(e)) throw e;
    return { status: "recovered", recovery: restoreFromLastGood(dataDir, e, { now, sourceDbName: LEGACY_DB_FILENAME }) };
  }
  if (["-wal", "-shm", "-journal"].some((s) => there(newDb + s))) return null; // appeared since: look again
  return moveTo(oldDb, newDb, link) ? { status: "adopted" } : null;
}

/**
 * Fold a database and move it to a free name in backups/. Returns that name, relative to the data folder. null = it was to be filed
 * as empty, which may be cleaned up one day, but another program has written chats into it since: it stays, look again.
 */
function archive({ dataDir, now, link }, db, tag) {
  fold(db);
  if (tag === "empty" && inspect(db).state !== "empty") return null;
  for (;;) {
    const to = freeDbBackup(dataDir, `${path.basename(db)}.${tag}`, now());
    if (moveTo(db, to, link)) return relative(dataDir, to);
  }
}
const relative = (dataDir, file) => path.relative(dataDir, file).split(path.sep).join("/");
/** Set a damaged database aside. Nothing can be folded in it, so its logs go along. */
function quarantine({ dataDir, now }, db, tag = "corrupt") {
  const name = path.basename(db);
  const to = tag === "corrupt" ? quarantineFile(dataDir, name, now()) : freeDbBackup(dataDir, `${name}.${tag}`, now());
  fileStep(`${path.basename(db)} is in use`, () => setDbAside(db, to));
  return relative(dataDir, to);
}

/** Two different databases. See the table in docs/DESIGN_RULES.md (DAT-18). */
function settleTwo(ctx, oldDb, newDb) {
  const { dataDir, now, link } = ctx;
  const notice = (text) => ({ kind: "database-name", text, at: Number(now()) });
  const mine = inspect(newDb);
  try {
    const old = inspect(oldDb);
    if (mine.state === "corrupt") {
      // Its own last-good copy comes first: an old database beside it is usually left over from a downgrade, and older.
      if (old.state !== "data" || canRestoreLastGood(dataDir)) { restoreFromLastGood(dataDir, mine.cause, { now }); return null; }
      fold(oldDb);
      const aside = quarantine(ctx, newDb);
      ctx.notice = notice(`Your chat database was damaged and had no usable safety copy. The older database ${LEGACY_DB_FILENAME} is in use now, so the newest chats may be missing. The damaged file was kept as ${aside}.`);
      return moveTo(oldDb, newDb, link) ? { status: "adopted" } : null;
    }
    if (old.state === "corrupt") {
      if (mine.state === "empty") {
        // The chats were in the damaged one: its good copy takes over, or the start is blocked and both files stay where they are.
        const makeRoom = () => { const kept = archive(ctx, newDb, "empty"); return kept && (() => moveTo(path.join(dataDir, kept), newDb, link)); };
        const recovery = restoreFromLastGood(dataDir, old.cause, { now, sourceDbName: LEGACY_DB_FILENAME, makeRoom });
        return recovery && { status: "recovered", recovery };
      }
      // ".corrupt." stops every later restore (hasQuarantinedDb()), so a leftover gets that name only while a restore is pending.
      const aside = quarantine(ctx, oldDb, pendingRecovery(dataDir) ? "corrupt" : "superseded");
      return { status: "kept_new", notice: notice(`A second, damaged chat database (${LEGACY_DB_FILENAME}) was found and set aside as ${aside}. Your chats were not changed.`) };
    }
    if (mine.state === "empty" && old.state === "data") {
      fold(oldDb); // first: while another program has it open, nothing moves
      if (!archive(ctx, newDb, "empty")) return null;
      return moveTo(oldDb, newDb, link) ? { status: "adopted" } : null;
    }
    if (old.state === "empty") return archive(ctx, oldDb, "empty") && { status: "kept_new" };
    return { status: "kept_new", notice: notice(`Two chat databases were found. ${DB_FILENAME} stays in use. The other one (${LEGACY_DB_FILENAME}) was kept as ${archive(ctx, oldDb, "superseded")} and is never cleaned up on its own.`) };
  } catch (e) {
    if (mine.state !== "data" || !isBusy(e)) throw e;
    leftAlone.set(keyOf(dataDir), performance.now());
    return { status: "left_for_next_start" };
  }
}

/**
 * Give the database of a data folder its new name when it still has the old one. Called before anything else opens, moves or creates a
 * file there (server/index.mjs), and once more by every function that would otherwise start an empty database. Without an old
 * database this is one existsSync(). Returns { status: "none" | "adopted" | "finished" | "recovered" | "kept_new" |
 * "left_for_next_start", notice?, recovery? }. Throws with exitCode EXIT_DB_BUSY when another program keeps it open, and with
 * EXIT_DB_CHECK when only a person can say which log is the right one. Both leave the databases as they are.
 */
export function adoptLegacyDbName(dataDir, { now = Date.now, log = null, waitMs = BUSY_WAIT_MS, retryMs = BUSY_RETRY_MS, link = fs.linkSync } = {}) {
  if (!dataDir || !fs.existsSync(path.join(dataDir, LEGACY_DB_FILENAME))) return { status: "none" };
  const key = keyOf(dataDir);
  if (performance.now() - (leftAlone.get(key) ?? -Infinity) < LEFT_ALONE_MS && fs.existsSync(path.join(dataDir, DB_FILENAME))) return { status: "left_for_next_start" };
  const say = (line) => { try { log?.(`[database name] ${line}`); } catch { /* logging never stops a start */ } };
  const until = performance.now() + waitMs;
  const ctx = { dataDir, now, link, notice: null }; // notice: said once, also when the last step had to be tried again
  for (;;) {
    let result = null;
    let busy = null; // of this look only: a file that was busy a moment ago neither delays the next step nor gets the blame
    try { result = step(ctx); } catch (e) { if (!isBusy(e)) throw e; busy = e; }
    if (result) {
      if (ctx.notice) result.notice ??= ctx.notice;
      if (result.notice) notices.set(key, result.notice);
      if (result.status !== "none") say(`${LEGACY_DB_FILENAME} -> ${DB_FILENAME}: ${result.status}${result.notice ? `. ${result.notice.text}` : ""}`);
      return result;
    }
    if (performance.now() + (busy ? retryMs : 0) >= until) throw Object.assign(new Error(`${DB_BUSY_TEXT} (${LEGACY_DB_FILENAME}: ${busy?.message ?? "it keeps changing"})`), { code: "EDBRENAMEBUSY", exitCode: EXIT_DB_BUSY, cause: busy });
    if (busy) sleepSync(retryMs);
  }
}
