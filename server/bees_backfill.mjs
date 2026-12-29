// v1.1.1 (BEE-01): how many bees finished before the Bees panel began to count the ones whose record was dropped.
//
// state.droppedBees exists since v2.14.0 of the older app. Bees dropped before that, and bees of the HiveMind plugin, are in no
// total, but their ids are still in the chats, the Studio tasks, the usage ledger and old backups. This file collects those
// ids once and counts every bee once. state_store.mjs runs it on one start (BACKFILL_KEY) and only ever raises the total.
//
// It only READS. A backup is opened with SQLite's immutable flag, because a normal read-only open leaves -wal / -shm files
// next to it. Links are never followed. A file that cannot be read is skipped: the result is then a little too low, never too high.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { BACKUPS_DIR, LEGACY_BACKUPS_DIR, isBackupCopyName } from "./data_layout.mjs";

/** Top-level state key (one kv row): the backfill ran, and what it found. */
export const BACKFILL_KEY = "beesLifetimeBackfillV1";
/** Not finished yet: the statuses of our own bees, of Studio tasks and of the plugin. */
export const LIVE_BEE_STATUSES = Object.freeze(["working", "queued", "starting", "running", "resting", "pending"]);
/** No new file is opened after this time: the desktop shell waits 45 s for a start. */
export const BACKFILL_BUDGET_MS = 12_000;
const MAX_JSON_BYTES = 256 * 1024 * 1024;
const MAX_ID_CHARS = 200;
const SQLITE_MAGIC = "SQLite format 3\0";

/** Is this record one of Queen Bee's own turns? She is never counted as a worker bee. */
export const isQueenBee = (w) => w?.role === "queen" || /^queen[_-]/i.test(String(w?.id || ""));
const isLive = (status) => LIVE_BEE_STATUSES.includes(status);
const isPlain = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

/** Ids by what is known about them. An id that is a Queen anywhere is a Queen everywhere (the usage ledger has no roles). */
function createTally() {
  const finished = new Set();
  const queens = new Set();
  const add = (id, { role = null, status = null } = {}) => {
    if (typeof id !== "string" || !id.trim() || id.length > MAX_ID_CHARS) return;
    if (isQueenBee({ id, role })) queens.add(id);
    else if (!isLive(status)) finished.add(id);
  };
  const addWorkers = (list) => { for (const w of Array.isArray(list) ? list : []) if (isPlain(w)) add(w.id, w); };
  const addMessages = (map) => {
    for (const list of isPlain(map) ? Object.values(map) : [])
      for (const m of Array.isArray(list) ? list : []) if (m?.role === "worker") add(m.meta?.workerId);
  };
  return { finished, queens, add, addWorkers, addMessages };
}

// A damaged payload gives NULL instead of ending the whole query (CASE runs json_valid() first).
const DB_QUERIES = Object.freeze([
  "SELECT id, status, CASE WHEN json_valid(payload) THEN json_extract(payload, '$.role') END AS role FROM workers",
  "SELECT DISTINCT CASE WHEN json_valid(payload) THEN json_extract(payload, '$.meta.workerId') END AS id FROM messages WHERE role = 'worker'",
  "SELECT DISTINCT worker_id AS id, status FROM studio_tasks WHERE worker_id IS NOT NULL",
  "SELECT DISTINCT worker_id AS id FROM usage_events WHERE worker_id IS NOT NULL",
]);
/** Every table on its own: an old backup does not have all of them. Returns the first error when not one could be read. */
function readDb(db, tally) {
  let read = 0;
  let error = null;
  for (const sql of DB_QUERIES) {
    try { for (const r of db.prepare(sql).iterate()) tally.add(r.id, r); read++; } catch (e) { error ||= e; }
  }
  return read ? null : error;
}

const lstat = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const realFile = (p) => { const st = lstat(p); return st?.isFile() && !st.isSymbolicLink() ? st : null; };
/** A real folder whose `levels` nearest parents are real folders too (a junction counts as a link). */
function realDir(dir, levels) {
  for (let i = 0, d = dir; i <= levels; i++, d = path.dirname(d)) { const st = lstat(d); if (!st?.isDirectory() || st.isSymbolicLink()) return false; }
  return true;
}
/** The backup copies in one folder (not below it), newest first. */
function copiesIn(dir, levels) {
  if (!realDir(dir, levels)) return [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter(isBackupCopyName).map((n) => ({ file: path.join(dir, n), st: realFile(path.join(dir, n)) }))
    .filter((x) => x.st?.size > 0).sort((a, b) => b.st.mtimeMs - a.st.mtimeMs);
}

function readCopy({ file, st }, tally) {
  const head = Buffer.alloc(SQLITE_MAGIC.length);
  const fd = fs.openSync(file, "r");
  try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
  if (head.toString("latin1") === SQLITE_MAGIC) {
    const url = pathToFileURL(file);
    url.searchParams.set("immutable", "1");
    const db = new DatabaseSync(url, { readOnly: true });
    try { const error = readDb(db, tally); if (error) throw error; } finally { db.close(); }
    return;
  }
  if (st.size > MAX_JSON_BYTES) throw new Error("too large");
  const data = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  tally.addWorkers(data?.workers);
  tally.addMessages(data?.messages);
}

/**
 * Count every worker bee that ever finished, each once -> { totalUnique, currentlyListed, missingCount }.
 *   db              the open RoyalSwarm.db (null in JSON mode, which passes currentMessages instead)
 *   currentWorkers  state.workers: what the panel can list. A bee that works right now counts nowhere.
 *   legacyBackupsDir / swarmStatePath   left out = the usual places, null = not read. Under the test runner the plugin's file
 *                   is read only when it is named.
 *   onSkip(name, error)   a file that could not be read
 */
export function computeLifetimeDroppedBees({
  db = null, dataDir = null, currentWorkers = [], currentMessages = null, legacyBackupsDir = undefined, swarmStatePath = undefined,
  env = process.env, budgetMs = BACKFILL_BUDGET_MS, onSkip = () => {},
} = {}) {
  const end = performance.now() + budgetMs;
  const tally = createTally();
  const skip = (file, error) => { try { onSkip(path.basename(file), error); } catch { /* only a report */ } };
  const current = (Array.isArray(currentWorkers) ? currentWorkers : []).filter(isPlain);
  tally.addWorkers(current);
  const listed = new Set(tally.finished);
  const liveNow = new Set(current.filter((w) => isLive(w.status)).map((w) => w.id));
  tally.addMessages(currentMessages);
  if (db) { const error = readDb(db, tally); if (error) skip("RoyalSwarm.db", error); }

  const oldDir = legacyBackupsDir !== undefined ? legacyBackupsDir : dataDir ? path.join(path.dirname(path.resolve(dataDir)), "HivemindDesktop", ...LEGACY_BACKUPS_DIR.split("/")) : null;
  const plugin = swarmStatePath !== undefined ? swarmStatePath : env.NODE_TEST_CONTEXT ? null : env.CLI_SWARM_STATE || path.join(os.homedir(), ".gemini", "config", "cli_swarm_state.json");
  const pluginFile = plugin ? realFile(plugin) : null;
  const copies = [
    ...(pluginFile ? [{ file: plugin, st: pluginFile }] : []),
    // parents checked: backups/ inside our own folder; HivemindDesktop/backups/legacy with the folder of the older app
    ...(dataDir ? [...copiesIn(path.join(dataDir, BACKUPS_DIR), 0), ...copiesIn(path.join(dataDir, ...LEGACY_BACKUPS_DIR.split("/")), 1)] : []),
    ...(oldDir ? copiesIn(oldDir, 2) : []),
  ];
  for (const copy of copies) {
    if (performance.now() > end) { skip(copy.file, new Error("out of time")); continue; }
    try { readCopy(copy, tally); } catch (e) { skip(copy.file, e); }
  }

  const counts = (id) => !tally.queens.has(id) && !liveNow.has(id);
  const totalUnique = [...tally.finished].filter(counts).length;
  const currentlyListed = [...listed].filter(counts).length;
  return { totalUnique, currentlyListed, missingCount: Math.max(0, totalUnique - currentlyListed) };
}
