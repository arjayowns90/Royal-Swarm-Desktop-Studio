// v2.0 Phase 1: lossless, verified, crash-resumable state.json -> RoyalSwarm.db migration.
// state.json is never modified or deleted; it is also copied once to backups/state.json.pre-v2-backup.bak.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { DB_FILENAME, LEGACY_DB_FILENAME, DB_SCHEMA_VERSION, PRE_V2_BACKUP_NAME, openDatabase, writeFullState, readFullState, canonicalJson, sha256Hex, checkpoint, quickCheck } from "./db_store.mjs";
import { LAST_GOOD_DB_NAME, LEGACY_LAST_GOOD_DB_NAME, markRecoveryPending, pendingRecovery } from "./storage_hygiene.mjs";
import { adoptLegacyDbName } from "./db_rename.mjs"; // v1.1.9 (DAT-18); each module calls the other only at run time
import { backupBaseName, backupFile, backupLabel, findBackupFile, listBackupNames } from "./data_layout.mjs"; // v2.12.1 (DAT-12)

/** Must equal state_store.mjs V2_MARKER_FILE (kept local to avoid a circular import; pinned by a test). */
export const V2_MARKER_NAME = "v2_migrated.marker";
export const V2_MARKER_CONTENT = "2.0.0\n";
const RETRY_CODES = ["EBUSY", "EPERM", "EACCES"];
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(sleepBuf, 0, 0, ms);

function withRetry(fn, { retries = 15, delayMs = 40 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return fn(); } catch (e) {
      if (!RETRY_CODES.includes(e?.code) || attempt > retries) throw e;
      sleepSync(delayMs);
    }
  }
}

const rmIfExists = (p) => withRetry(() => { try { fs.unlinkSync(p); } catch (e) { if (e?.code !== "ENOENT") throw e; } });
const DB_LOGS = Object.freeze(["-wal", "-shm", "-journal"]);
const sidecars = (p) => ["", ...DB_LOGS].map((s) => p + s);

function writeMarkerAtomic(markerPath) {
  const tmp = `${markerPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const fd = fs.openSync(tmp, "w");
  try { fs.writeFileSync(fd, V2_MARKER_CONTENT); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { withRetry(() => fs.renameSync(tmp, markerPath)); } catch (e) { rmIfExists(tmp); throw e; }
}

/** Copy state.json to the pre-v2 backup once (a copy in any backup place counts, none is overwritten). Returns its path or null. */
function ensurePreV2Backup(dataDir, statePath) {
  const existing = findBackupFile(dataDir, PRE_V2_BACKUP_NAME);
  if (existing || !fs.existsSync(statePath)) return existing;
  const backupPath = backupFile(dataDir, PRE_V2_BACKUP_NAME);
  withRetry(() => fs.copyFileSync(statePath, backupPath, fs.constants.COPYFILE_EXCL));
  return backupPath;
}

// ---------------------------------------------------------------- v2.5.1 confirmed corruption -> last-good restore
const SQLITE_CORRUPT = 11;
const SQLITE_CORRUPT_VTAB = 267; // damaged search index only: rebuildable, never worth restoring an older database for
const SQLITE_NOTADB = 26;
const CHECK_FAILED = "EDBCHECKFAILED";
/** Quarantined corrupt databases of either name: RoyalSwarm.db.corrupt.<ts>.bak (its sidecars are <that name>-wal / -shm / -journal). */
export const DB_QUARANTINE_RE = /^(?:RoyalSwarm|hivemind)\.db\.corrupt\..+\.bak(?:-wal|-shm|-journal)?$/;

/**
 * True ONLY for confirmed corruption: SQLITE_CORRUPT, SQLITE_NOTADB, or an integrity PRAGMA that completed and reported
 * damage. SQLITE_BUSY, a full disk, I/O, permission, schema and migration errors are never corruption.
 */
export function isConfirmedDbCorruption(e) {
  if (!e) return false;
  if ([CHECK_FAILED, "SQLITE_CORRUPT", "SQLITE_NOTADB"].includes(e.code)) return true;
  if (e.code !== "ERR_SQLITE_ERROR" || e.errcode === SQLITE_CORRUPT_VTAB) return false;
  return [SQLITE_CORRUPT, SQLITE_NOTADB].includes(Number(e.errcode) & 0xff);
}

/** Trouble of the moment (a full disk, a locked file, too many open files): it says nothing about the backup that was being read. */
const PASSING_CODES = Object.freeze(["ENOSPC", "EBUSY", "EACCES", "EPERM", "EMFILE", "ENFILE", "EAGAIN", "ENOMEM", "EIO"]);
const PASSING_SQLITE = Object.freeze([5, 6, 7, 10, 13, 14]); // BUSY, LOCKED, NOMEM, IOERR, FULL, CANTOPEN
const isPassing = (e) => PASSING_CODES.includes(e?.code) || (e?.code === "ERR_SQLITE_ERROR" && PASSING_SQLITE.includes(Number(e.errcode) & 0xff));

/** Run quick_check / integrity_check; a completed check that reports damage throws a confirmed-corruption error. */
export function assertIntact(db, pragma, name = DB_FILENAME) {
  const vals = db.prepare(`PRAGMA ${pragma}`).all().map((r) => Object.values(r)[0]);
  if (vals.length !== 1 || vals[0] !== "ok") throw Object.assign(new Error(`${name} failed ${pragma}: ${vals.slice(0, 5).join("; ")}`), { code: CHECK_FAILED });
}

function verifyExisting(dbPath) {
  const { db } = openDatabase(dbPath);
  try { assertIntact(db, "quick_check"); } finally { db.close(); }
}

/** Looks in every backup place: a damaged database set aside anywhere must block an empty start. */
const quarantinedDbs = (dataDir) => listBackupNames(dataDir, DB_QUARANTINE_RE);
export const hasQuarantinedDb = (dataDir) => quarantinedDbs(dataDir).length > 0;
const preV2Of = (backupPath) => (backupPath ? { backupPath } : {});
const blockedError = (why, cause, name = DB_FILENAME) => Object.assign(
  new Error(`${name} is damaged and could not be restored automatically: ${why}. No new database was created, so your files are still in the data folder. Restore a backup or contact support before starting again.`),
  { code: "EDBRECOVERYBLOCKED", cause },
);

/** Copy the last-good backup next to the database and prove the COPY is usable. Returns its path; throws when it is not. */
function stageLastGood(dataDir, src) {
  const staged = path.join(dataDir, `${DB_FILENAME}.restore-${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    withRetry(() => fs.copyFileSync(src, staged, fs.constants.COPYFILE_EXCL));
    const db = new DatabaseSync(staged);
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE;"); // one self-contained file, no sidecars
      assertIntact(db, "integrity_check");
      const version = Number(db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value);
      if (!(version <= DB_SCHEMA_VERSION)) throw new Error(`unsupported schema version ${version}`);
      if (!Object.keys(readFullState(db)).length) throw new Error("it contains no saved data");
    } finally { db.close(); }
    const fd = fs.openSync(staged, "r+");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return staged;
  } catch (e) {
    for (const p of sidecars(staged)) { try { rmIfExists(p); } catch { /* best effort */ } }
    throw e;
  }
}

/**
 * A verified copy of the newest usable last-good backup, under the new or the old name (a damaged one falls back to the other):
 * { staged, mtime }, or { why } when there is none. A copy that only cannot be read right now throws: it is not a bad one, and an
 * older database must not take its place.
 */
function stageNewestLastGood(dataDir) {
  const copies = [findBackupFile(dataDir, LAST_GOOD_DB_NAME), findBackupFile(dataDir, LEGACY_LAST_GOOD_DB_NAME)].filter(Boolean)
    .map((file) => ({ file, mtime: fs.statSync(file).mtime })).sort((a, b) => b.mtime - a.mtime);
  const problems = [];
  for (const { file, mtime } of copies) {
    try { return { staged: stageLastGood(dataDir, file), mtime }; } catch (e) {
      if (isPassing(e)) throw Object.assign(new Error(`The safety copy ${path.basename(file)} cannot be read right now (${e.message}). It was not replaced; start again.`), { code: e.code, errcode: e.errcode, cause: e });
      problems.push(`${path.basename(file)} is not usable (${e?.message || e})`);
    }
  }
  return { why: problems.join("; ") || `there is no ${LAST_GOOD_DB_NAME}` };
}

/** Could restoreFromLastGood() work right now? Changes nothing. Throws when the copy cannot be read at the moment. */
export function canRestoreLastGood(dataDir) {
  if (hasQuarantinedDb(dataDir)) return false;
  const { staged } = stageNewestLastGood(dataDir);
  if (staged) rmIfExists(staged);
  return Boolean(staged);
}

/** "<name>.<tag>.<time>.bak" in backups/, with a number behind the time when a file or a sidecar already has that name. */
export function freeDbBackup(dataDir, stem, at) {
  for (let i = 0; ; i++) {
    const file = backupFile(dataDir, `${stem}.${Number(at)}${i ? `-${i}` : ""}.bak`);
    if (!sidecars(file).some((p) => fs.existsSync(p))) return file;
  }
}

/** The bare name a pending recovery has recorded for the damaged database `dbName`, or null. */
function recordedQuarantine(recovery, dbName) {
  const name = backupBaseName(recovery?.quarantinedDb);
  return path.basename(name) === name && name.startsWith(`${dbName}.`) && DB_QUARANTINE_RE.test(name) && !DB_LOGS.some((s) => name.endsWith(s)) ? name : null;
}

/** Where a damaged database goes: under the name a pending recovery has recorded when that is still free, else under a new one. */
export function quarantineFile(dataDir, dbName, at) {
  const recorded = recordedQuarantine(pendingRecovery(dataDir), dbName);
  const file = recorded && backupFile(dataDir, recorded);
  return file && !sidecars(file).some((p) => fs.existsSync(p)) ? file : freeDbBackup(dataDir, `${dbName}.corrupt`, at);
}

/**
 * Rename a database and its sidecars together to `to`, the main file FIRST, so an interrupted move never leaves it behind detached
 * from its log. All or nothing: a failure puts the parts back and throws. Returns the function that undoes it.
 * sidecarsOnly: only the logs move, the database itself is never touched. The undo never replaces a database that another program has
 * put there since, and never gives it these logs.
 */
export function setDbAside(dbPath, to, { sidecarsOnly = false } = {}) {
  const moved = [];
  const undo = () => { if (!fs.existsSync(dbPath)) for (const s of moved.reverse()) { try { withRetry(() => fs.renameSync(to + s, dbPath + s)); } catch { /* still safe under the other name; the next start is blocked */ } } };
  try {
    for (const s of sidecarsOnly ? DB_LOGS : ["", ...DB_LOGS]) {
      if (!fs.existsSync(dbPath + s)) continue;
      withRetry(() => fs.renameSync(dbPath + s, to + s));
      moved.push(s);
    }
  } catch (e) { undo(); throw e; }
  return undo;
}

/**
 * Before a file gets the name RoyalSwarm.db: logs that lie there without their database must never be played back onto it. Returns the
 * undo, or null when there is a RoyalSwarm.db after all: then nothing moves, because the logs are its own.
 */
export function setStrayLogsAside(dataDir, now = Date.now) {
  const dbPath = path.join(dataDir, DB_FILENAME);
  const to = DB_LOGS.some((s) => fs.existsSync(dbPath + s)) ? freeDbBackup(dataDir, `${DB_FILENAME}.stray`, now()) : null;
  if (fs.existsSync(dbPath)) return null; // asked last, right before the move
  return to ? setDbAside(dbPath, to, { sidecarsOnly: true }) : () => {};
}

/** The verified copy becomes RoyalSwarm.db, never over another one. Returns nothing; a failure puts the logs back and throws. */
function placeRestored(dataDir, staged, now) {
  const dbPath = path.join(dataDir, DB_FILENAME);
  const undo = setStrayLogsAside(dataDir, now);
  if (!undo) throw new Error(`there is a ${DB_FILENAME} again`);
  try {
    try {
      withRetry(() => fs.linkSync(staged, dbPath));
      try { withRetry(() => fs.unlinkSync(staged)); } catch { /* staged link already placed; tidy cleans leftover */ }
    } catch (e) {
      if (e?.code === "EEXIST") throw new Error(`there is a ${DB_FILENAME} again`);
      if (!["EXDEV", "ENOSYS", "EPERM", "ENOTSUP", "EISDIR"].includes(e?.code)) throw e;
      if (fs.existsSync(dbPath)) throw new Error(`there is a ${DB_FILENAME} again`);
      withRetry(() => fs.renameSync(staged, dbPath));
    }
  } catch (e) { undo(); throw e; }
}

/**
 * Replace a confirmed-corrupt database with a verified copy of the newest usable last-good backup. The caller must have closed
 * every handle first. The damaged database and its sidecars are renamed together into quarantine, never deleted; a
 * failed swap puts them back. Throws EDBRECOVERYBLOCKED instead of ever continuing with an empty database.
 * sourceDbName: the damaged file. When it still has the old name, RoyalSwarm.db gets the good copy first and the damaged file is set
 * aside second, so a crash in between leaves both, never neither (DAT-18). An existing RoyalSwarm.db is never replaced that way.
 * makeRoom: called once the copy is verified, to move an empty RoyalSwarm.db away. Returns its undo, or null to call the restore off
 * (then this returns null and nothing has changed).
 */
export function restoreFromLastGood(dataDir, cause, { now = Date.now, sourceDbName = DB_FILENAME, makeRoom = null } = {}) {
  if (!isConfirmedDbCorruption(cause)) throw cause;
  const dbPath = path.join(dataDir, DB_FILENAME);
  const earlier = quarantinedDbs(dataDir);
  if (earlier.length) throw blockedError(`a damaged database was already set aside earlier (${earlier[0]})`, cause, sourceDbName);
  const { staged, mtime, why } = stageNewestLastGood(dataDir);
  if (!staged) throw blockedError(why, cause, sourceDbName);
  const dropStaged = () => { try { rmIfExists(staged); } catch { /* best effort */ } };
  let putBack = null;
  if (makeRoom) {
    try { putBack = makeRoom(); } catch (e) { dropStaged(); throw e; }
    if (!putBack) { dropStaged(); return null; }
  }
  const giveUp = (why, e) => {
    try { putBack?.(); } catch { /* it holds nothing, and it is safe in backups/ */ }
    dropStaged();
    return blockedError(`${why} (${e?.code || e?.message || e})`, cause, sourceDbName);
  };

  const quarantine = quarantineFile(dataDir, sourceDbName, now());
  const recovery = { restoredFromLastGood: true, restoredFromDate: mtime.toISOString(), quarantinedDb: backupLabel(path.basename(quarantine)), restoredAt: Number(now()) };
  // Persist the pending-recovery lock BEFORE swapping the database so an immediate crash never opens GC/pruning.
  try { markRecoveryPending(dataDir, recovery); } catch (e) { throw giveUp("could not record recovery lock", e); }
  const renamed = sourceDbName !== DB_FILENAME;
  let undo = null;
  try {
    if (!renamed) undo = setDbAside(dbPath, quarantine);
    placeRestored(dataDir, staged, now);
  } catch (e) {
    undo?.();
    throw giveUp("the files could not be swapped", e);
  }
  if (renamed) { try { setDbAside(path.join(dataDir, sourceDbName), quarantine); } catch { /* it stays beside the good database; the next look sets it aside under the same name (settleTwo() in db_rename.mjs) */ } }
  return recovery;
}

/**
 * A restore of RoyalSwarm.db that was cut off after the damaged file went into quarantine and before the good copy took its place:
 * finish it. The caller has seen that RoyalSwarm.db is missing. Returns false when there is nothing to finish; throws
 * EDBRECOVERYBLOCKED, with nothing changed, when no usable copy is left. An older database never fills the gap.
 */
export function finishCutOffRestore(dataDir, { now = Date.now } = {}) {
  const recovery = pendingRecovery(dataDir);
  const name = recordedQuarantine(recovery, DB_FILENAME);
  if (!name || !findBackupFile(dataDir, name)) return false;
  const { staged, mtime, why } = stageNewestLastGood(dataDir);
  if (!staged) throw blockedError(`an earlier restore was cut off, and ${why}`);
  try {
    markRecoveryPending(dataDir, { ...recovery, restoredFromDate: mtime.toISOString(), restoredAt: Number(now()) });
    placeRestored(dataDir, staged, now);
  } catch (e) {
    try { rmIfExists(staged); } catch { /* best effort */ }
    throw blockedError(`an earlier restore was cut off and could not be finished (${e?.code || e?.message || e})`, e);
  }
  return true;
}

/**
 * Migrate <dataDir>/state.json into <dataDir>/RoyalSwarm.db. Returns
 * { status: "already_migrated" | "migrated" | "fresh", dbPath, backupPath?, markerPath, sha256?, recovery? }.
 * A confirmed-corrupt database is replaced by its verified last-good copy first (`recovery` describes it).
 * Throws (writing neither the database nor the marker) on corrupt state.json or a round-trip mismatch.
 */
export function migrateStateJsonToSqlite(dataDir, { now = Date.now } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  adoptLegacyDbName(dataDir, { now }); // DAT-18: a database under its old name is never taken for "no database"
  const statePath = path.join(dataDir, "state.json");
  const dbPath = path.join(dataDir, DB_FILENAME);
  const tmpPath = `${dbPath}.tmp`;
  const markerPath = path.join(dataDir, V2_MARKER_NAME);

  if (fs.existsSync(dbPath)) {
    let recovery = null;
    try { verifyExisting(dbPath); } catch (e) {
      recovery = restoreFromLastGood(dataDir, e, { now }); // rethrows anything that is not confirmed corruption
      verifyExisting(dbPath);
    }
    const restored = recovery ? { recovery } : {};
    for (const p of sidecars(tmpPath)) rmIfExists(p);
    if (fs.existsSync(markerPath)) return { status: "already_migrated", dbPath, markerPath, ...restored, ...preV2Of(findBackupFile(dataDir, PRE_V2_BACKUP_NAME)) };
    // Interrupted right after the rename: finish the remaining (idempotent) steps.
    const bak = ensurePreV2Backup(dataDir, statePath);
    writeMarkerAtomic(markerPath);
    return { status: "already_migrated", dbPath, markerPath, ...restored, ...preV2Of(bak) };
  }

  // An interrupted recovery: the damaged database is in quarantine and nothing took its place. Never start empty (or
  // re-import a stale state.json) over that.
  const orphaned = quarantinedDbs(dataDir);
  if (orphaned.length) throw blockedError(`the database is missing and a damaged one was set aside (${orphaned[0]})`);

  if (!fs.existsSync(statePath)) {
    for (const p of sidecars(tmpPath)) rmIfExists(p);
    const { db } = openDatabase(dbPath);
    try { quickCheck(db); } finally { db.close(); }
    writeMarkerAtomic(markerPath);
    return { status: "fresh", dbPath, markerPath };
  }

  // 1. Parse state.json (a corrupt file aborts before anything is written).
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(statePath, "utf8").replace(/^﻿/, ""));
  } catch (e) {
    throw new Error(`Cannot migrate to ${DB_FILENAME}: state.json is not valid JSON (${e?.message || e}). Nothing was changed.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cannot migrate to ${DB_FILENAME}: state.json is not a JSON object. Nothing was changed.`);
  }

  // 2. Remove any leftover temp DB from an interrupted attempt.
  for (const p of sidecars(tmpPath)) rmIfExists(p);

  // 3. Write + read back through a temp DB, then fold the WAL into the single file.
  let roundTrip;
  try {
    const { db } = openDatabase(tmpPath);
    try {
      writeFullState(db, parsed);
      roundTrip = readFullState(db);
      quickCheck(db);
      checkpoint(db, "TRUNCATE");
    } finally { db.close(); }
  } catch (e) {
    for (const p of sidecars(tmpPath)) { try { rmIfExists(p); } catch { /* best effort */ } }
    throw e;
  }

  // 4. Verify the round trip is byte-identical in canonical form.
  const before = canonicalJson(parsed);
  const after = canonicalJson(roundTrip);
  const sha256 = sha256Hex(before);
  if (before !== after || sha256 !== sha256Hex(after)) {
    for (const p of sidecars(tmpPath)) { try { rmIfExists(p); } catch { /* best effort */ } }
    throw new Error(`Migration round-trip mismatch (state.json ${sha256} vs ${DB_FILENAME} ${sha256Hex(after)}). Nothing was changed.`);
  }

  // 5. Keep a one-time copy of the original state.json (state.json itself is never touched).
  const backupPath = ensurePreV2Backup(dataDir, statePath);

  // 6. Atomic rename into place, then clear any temp sidecars.
  withRetry(() => fs.renameSync(tmpPath, dbPath));
  for (const p of sidecars(tmpPath)) rmIfExists(p);

  // 7. Marker last: v1.x refuses to run against this folder from now on.
  writeMarkerAtomic(markerPath);
  return { status: "migrated", dbPath, backupPath, markerPath, sha256 };
}
