// v2.12.1 (DAT-12): the single source of truth for where Royal-Swarm Desktop Studio keeps its files inside <dataDir>
// (%APPDATA%\RoyalSwarmDesktop on Windows). The top level holds only live data and files a person or another tool opens:
//   context/         project context notes (*_context.md)
//   backups/         every safety copy Royal-Swarm writes (*.bak, *.pre-restore-*, rolling last-good copies, damaged files)
//   backups/legacy/  copies that older versions left at the top level, moved here once
//   cache/           internal, per-machine state that is rebuilt when missing (CACHE_FILES)
// RoyalSwarm.db (+ -wal / -shm; hivemind.db before v1.1.9), rules.md, pc_specs.md, claude_rate_limits.json, fable_rate_limits.json,
// shell-settings.json, window_state.json, ui_memory.json, browser_data.json, server.lock (v1.1.10) and v2_migrated.marker stay at the top level:
// the Rust shell, external plugins or the user's own rules read them there.
//
// Readers never assume the move succeeded: findBackupFile() and readableCacheFile() still look at the old place, so a
// locked file, a downgrade or a copy restored by hand keeps working. A context/, backups/ or cache/ that is a link to
// another place is never written through (ownFolder()). Imports nothing from server/ (no cycles).
import fs from "node:fs";
import path from "node:path";

export const CONTEXT_DIR = "context";
export const BACKUPS_DIR = "backups";
export const LEGACY_BACKUPS_DIR = "backups/legacy";
export const CACHE_DIR = "cache";
/** Internal per-machine state files that live in cache/. No Rust code and no external plugin reads any of them. */
export const CACHE_FILES = Object.freeze([
  "usage_bars_cache.json", "models_catalog_cache.json", "cli_plugins_cache.json",
  "live_sync_index.json", "storage_hygiene.json", "cli_watcher_state.json",
]);
/** Names the migration never moves, renames or removes, whatever a pattern says. */
export const ROOT_FILES = Object.freeze([
  "RoyalSwarm.db", "RoyalSwarm.db-wal", "RoyalSwarm.db-shm", "RoyalSwarm.db-journal",
  "hivemind.db", "hivemind.db-wal", "hivemind.db-shm", "hivemind.db-journal", "state.json", "v2_migrated.marker",
  "rules.md", "pc_specs.md", "claude_rate_limits.json", "fable_rate_limits.json",
  "shell-settings.json", "window_state.json", "ui_memory.json", "browser_data.json", "server.lock",
]);
/** ROOT_FILES for a look-up that ignores upper and lower case. */
const ROOT_FILES_LOWER = Object.freeze(ROOT_FILES.map((n) => n.toLowerCase()));
/** Rolling recovery copies that are still in use: they move to backups/ itself, never to backups/legacy/. */
export const ROLLING_BACKUPS = Object.freeze(["RoyalSwarm.db.last-good.bak", "hivemind.db.last-good.bak", "state.json.last-good.bak"]);
/** Every folder a backup can be in, newest home first ("" = the old place at the top level). */
export const BACKUP_SEARCH_DIRS = Object.freeze([BACKUPS_DIR, LEGACY_BACKUPS_DIR, ""]);
export const STALE_TMP_AGE_MS = 60 * 60 * 1000;

const LEGACY_BACKUP_RES = Object.freeze([/\.bak(?:$|[-._])/i, /^state\.backup\..+\.json$/i, /\.corrupt-\d+$/i]);
const CONTEXT_RE = /_context\.md$/i;
/** Any half-written file: never moved. Only OWNED_TMP_RE may ever be deleted. */
const HALF_WRITTEN_RE = /\.tmp-[\w-]+$/;
/** The app's own files that are written through "<name>.tmp-<pid>-<random>" (at the top level, in cache/ or in backups/). */
const TMP_STORES = Object.freeze([
  ...ROOT_FILES, ...CACHE_FILES, ...ROLLING_BACKUPS, "mcp_servers.json", "claude_bees_mcp.json", "machine_local.json", "scheduled_tasks.json",
  "workflows.json", "workflow_runs.json", "plugins.json", "adblock.json", "accounts.json", "machine_quotas.json", "sync_state.json",
  "media_store.json", "royal_sky.json", "peer_shares.json", "peer_sync.json", "remote_devices.json", "remote_web_push.json", "installer_preset.json",
]);
/** A write leftover of one of those files: "state.json.tmp-1234-ab12cd34", "usage_bars_cache.json.tmp-1234-mxknlxug-ab12cd". Never "personal.tmp-notes". */
export const OWNED_TMP_RE = new RegExp(`^(?:${TMP_STORES.map((n) => n.replace(/[.]/g, "\\.")).join("|")})\\.tmp-\\d+-[0-9a-z]{6,12}(?:-[0-9a-f]{6})?$`);
const DB_SIDECARS = Object.freeze(["-wal", "-shm", "-journal"]);
const RETRY_CODES = Object.freeze(["EBUSY", "EPERM", "EACCES"]);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

const under = (dataDir, rel) => path.join(String(dataDir), ...rel.split("/"));
export const contextDir = (dataDir) => under(dataDir, CONTEXT_DIR);
export const backupsDir = (dataDir) => under(dataDir, BACKUPS_DIR);
export const legacyBackupsDir = (dataDir) => under(dataDir, LEGACY_BACKUPS_DIR);
export const cacheDir = (dataDir) => under(dataDir, CACHE_DIR);

/**
 * <dataDir>/<rel> when it is missing or a real folder inside the data folder. null when it, or a folder above it, is a link,
 * a junction or a plain file: nothing is ever written through that.
 */
function ownFolder(dataDir, rel) {
  const parts = rel.split("/");
  let dir = String(dataDir);
  for (const part of parts) {
    dir = path.join(dir, part);
    let st;
    try { st = fs.lstatSync(dir); } catch (e) { return e?.code === "ENOENT" ? under(dataDir, rel) : null; }
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  try { return path.relative(fs.realpathSync(String(dataDir)), fs.realpathSync(dir)) === path.join(...parts) ? dir : null; } catch { return null; }
}

/** <dataDir>/context/<slug>_context.md for a project name ("My Sample Game" or "my_sample_game_context.md"). */
export function contextFile(dataDir, name) {
  const slug = String(name ?? "").replace(/\.md$/i, "").replace(/_context$/i, "").trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "");
  if (!slug) throw new Error("a context note needs a project name");
  return path.join(contextDir(dataDir), `${slug}_context.md`);
}

const bareName = (name) => {
  const n = String(name ?? "");
  if (!n || n === "." || n === ".." || /[\\/]/.test(n)) throw new Error("expected a bare file name");
  return n;
};

/**
 * Where a NEW backup called `name` is written. Creates backups/ (a failure surfaces when the caller writes the copy). When
 * backups/ is a link to another place, the copy goes to the old top-level place, where every reader still looks.
 */
export function backupFile(dataDir, name) {
  const dir = ownFolder(dataDir, BACKUPS_DIR) ?? String(dataDir);
  try { fs.mkdirSync(dir, { recursive: true }); } catch { /* the write itself reports it */ }
  return path.join(dir, bareName(name));
}

/** "backups/<name>": how a copy written by backupFile() is named in results and messages. */
export const backupLabel = (name) => `${BACKUPS_DIR}/${bareName(name)}`;

/** The newest existing backup called `name` in backups/, backups/legacy/ or the old top-level place, else null. */
export function findBackupFile(dataDir, name) {
  let best = null;
  for (const rel of BACKUP_SEARCH_DIRS) {
    const p = path.join(under(dataDir, rel), bareName(name));
    let st;
    try { st = fs.statSync(p); } catch { continue; }
    if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { p, mtimeMs: st.mtimeMs };
  }
  return best?.p ?? null;
}

/** Relative names ("backups/x.bak", "x.bak") of every file whose bare name matches `re` in any backup place. */
export function listBackupNames(dataDir, re) {
  const out = [];
  for (const rel of BACKUP_SEARCH_DIRS) {
    let names = [];
    try { names = fs.readdirSync(under(dataDir, rel)); } catch (e) { if (!["ENOENT", "ENOTDIR"].includes(e?.code)) throw e; } // unreadable is not "none"
    for (const n of names) if (re.test(n)) out.push(rel ? `${rel}/${n}` : n);
  }
  return out;
}

const COPY_OF_LIVE_RE = /^(?:royalswarm\.db|hivemind\.db|state\.json)(?:$|\.)/i;
/** Is this bare name in a backup folder a copy of the database or of state.json? No sidecar and no half-written file. */
export function isBackupCopyName(name) {
  const n = String(name ?? "");
  if (DB_SIDECARS.some((s) => n.endsWith(s)) || HALF_WRITTEN_RE.test(n) || /\.tmp$/i.test(n)) return false;
  return COPY_OF_LIVE_RE.test(n) || LEGACY_BACKUP_RES.some((re) => re.test(n));
}

/** Drop a known backup folder prefix ("backups/legacy/x.bak" -> "x.bak"); any other path is returned unchanged. */
export function backupBaseName(rel) {
  const s = String(rel ?? "");
  for (const dir of [LEGACY_BACKUPS_DIR, BACKUPS_DIR]) if (s.startsWith(`${dir}/`) && !s.slice(dir.length + 1).includes("/")) return s.slice(dir.length + 1);
  return s;
}

/** Where a cache file is written (the old top-level place when cache/ is a link to another place). */
export function cacheFile(dataDir, name) {
  if (!CACHE_FILES.includes(name)) throw new Error(`${name} is not a registered cache file`);
  return path.join(ownFolder(dataDir, CACHE_DIR) ?? String(dataDir), name);
}

/** Where a cache file is read: cache/ first, then the old top-level place, else the (missing) cache/ path. */
export function readableCacheFile(dataDir, name) {
  const p = cacheFile(dataDir, name);
  if (fs.existsSync(p)) return p;
  const old = path.join(String(dataDir), name);
  return fs.existsSync(old) ? old : p;
}

// ------------------------------------------------------------------------------------------------ startup migration
const lstat = (p) => { try { return fs.lstatSync(p, { bigint: true }); } catch { return null; } };
/** Two names of one file: a move that was interrupted between its two steps. */
function sameFile(a, b) {
  const x = lstat(a);
  const y = lstat(b);
  return Boolean(x?.isFile() && y?.isFile() && x.ino && x.ino === y.ino && x.dev === y.dev);
}

/** Run one file step and wait out a brief antivirus / indexer lock. */
function patiently(step) {
  for (let attempt = 1; ; attempt++) {
    try { return step(); } catch (e) {
      if (!RETRY_CODES.includes(e?.code) || attempt >= 3) throw e;
      Atomics.wait(sleepBuf, 0, 0, 25);
    }
  }
}
/** A file another program holds open cannot be renamed, not even to its own name. Changes nothing. */
const assertMovable = (p) => patiently(() => fs.renameSync(p, p));

/** Give `from` the second name `to`. The system itself refuses a taken name (EEXIST), so there is no gap between a check and the write. */
function placeExclusive(from, to) {
  try { fs.linkSync(from, to); return; } catch (e) { if (e?.code === "EEXIST") throw e; } // else: a drive without hard links
  const st = fs.statSync(from);
  fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  fs.utimesSync(to, st.atime, st.mtime);
}

/**
 * Move files that belong together ([[from, to], ...], the main file first): all of them or none. Never replaces a file. Every
 * new name exists before the first old one goes, and the main file goes last, so a crash in between loses nothing and the
 * next start finishes the same move (sameFile()).
 */
function moveAll(pairs) {
  for (const [from] of pairs) assertMovable(from);
  const placed = [];
  try {
    for (const [from, to] of pairs) { if (!sameFile(from, to)) placeExclusive(from, to); placed.push([from, to]); }
    for (const [from] of [...pairs].reverse()) patiently(() => fs.unlinkSync(from));
  } catch (e) {
    for (const [from, to] of placed.reverse()) {
      try { if (!lstat(from)) placeExclusive(to, from); fs.unlinkSync(to); } catch { /* the file still exists under at least one name */ }
    }
    throw e;
  }
}

const DB_PARTS = Object.freeze(["", ...DB_SIDECARS]);
/** `name` in `dir`, or a variant that still fits the retention grammar ("x.dup1.bak", "x.dup1.json", "x.bak-1-dup1"). A sidecar without its copy never lands beside another one. */
function freeName(from, dir, name) {
  const taken = (n) => {
    const side = DB_SIDECARS.find((s) => n.endsWith(s));
    return !sameFile(from, path.join(dir, n)) && (DB_PARTS.some((s) => lstat(path.join(dir, n + s))) || Boolean(side && lstat(path.join(dir, n.slice(0, -side.length)))));
  };
  if (!taken(name)) return name;
  for (let i = 1; ; i++) {
    const m = /^(.+)(\.bak|\.json)$/i.exec(name);
    const n = m ? `${m[1]}.dup${i}${m[2]}` : `${name}-dup${i}`;
    if (!taken(n)) return n;
  }
}

/** Move one backup together with its SQLite sidecars (`parts`) to a free name in `dir`; all of them keep one shared stem. Returns that path. */
function moveUnit(from, parts, dir, name = path.basename(from)) {
  const to = path.join(dir, freeName(from, dir, name));
  moveAll(parts.map((s) => [from + s, to + s]));
  return to;
}

/** A note or cache that may exist in both places: the newer one keeps the name, the other one becomes the ONE rolling backups/legacy/<name>.prev.bak. */
function moveNewer(from, dir, legacyDir) {
  const name = path.basename(from);
  const to = path.join(dir, name);
  const cur = lstat(to);
  if (!cur || sameFile(from, to)) { moveAll([[from, to]]); return; }
  const prev = path.join(legacyDir(), `${name}.prev.bak`);
  const keepAsPrev = (p) => patiently(() => fs.renameSync(p, prev)); // the only move that replaces a file: our own previous copy
  if (!cur.isFile() || cur.mtimeNs >= lstat(from).mtimeNs) { keepAsPrev(from); return; }
  assertMovable(from);
  keepAsPrev(to);
  try { moveAll([[from, to]]); } catch (e) { try { moveAll([[prev, to]]); } catch { /* kept as .prev.bak */ } throw e; }
}

/** A rolling last-good copy with its sidecars: the newer copy keeps the name in backups/, the other one goes to backups/legacy/ as a whole. */
function moveRolling(from, parts, dir, legacyDir) {
  const name = path.basename(from);
  const to = path.join(dir, name);
  const there = DB_PARTS.filter((s) => lstat(to + s));
  const pairs = parts.map((s) => [from + s, to + s]);
  if (!there.length || sameFile(from, to)) { moveAll(pairs); return; }
  const cur = lstat(to);
  if (cur && (!cur.isFile() || cur.mtimeNs >= lstat(from).mtimeNs)) { moveUnit(from, parts, legacyDir(), `${name}.bak`); return; }
  for (const [p] of pairs) assertMovable(p);
  const spare = path.join(legacyDir(), freeName(to, legacyDir(), `${name}.bak`));
  moveAll(there.map((s) => [to + s, spare + s]));
  try { moveAll(pairs); } catch (e) { try { moveAll(there.map((s) => [spare + s, to + s])); } catch { /* kept in backups/legacy/ */ } throw e; }
}

/**
 * Tidy an existing data folder (every start, idempotent, before anything opens a file in it). Only regular files at the
 * top level are looked at; links and folders are left alone. Each move is on its own, so one locked file never stops the
 * others or the start, and it is simply tried again next time. A target folder that is a link to another place is skipped the
 * same way. Nothing but stale write leftovers of the app's own files (OWNED_TMP_RE) is deleted.
 * Returns { backups, context, cache, removedTmp, skipped: [{ name, error }] }.
 */
export function migrateDataLayout(dataDir, { now = Date.now, log = null } = {}) {
  const out = { backups: 0, context: 0, cache: 0, removedTmp: 0, skipped: [] };
  if (!dataDir) return out;
  const files = new Set();
  let names = [];
  try { names = fs.readdirSync(dataDir); } catch { return out; }
  for (const n of names) {
    if (ROOT_FILES_LOWER.includes(n.toLowerCase())) continue;
    try { const st = fs.lstatSync(path.join(dataDir, n)); if (st.isFile()) files.add(n); } catch { /* gone meanwhile */ }
  }
  const attempt = (name, kind, fn) => {
    try { fn(); if (kind) out[kind]++; } catch (e) { out.skipped.push({ name, error: String(e?.code || e?.message || e) }); }
  };
  /** The folder to move into, checked right before every move and created when missing. */
  const home = (rel) => {
    const dir = ownFolder(dataDir, rel);
    if (!dir) throw new Error(`${rel}/ is not a real folder inside the data folder`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const legacy = () => home(LEGACY_BACKUPS_DIR);

  for (const name of files) {
    if (HALF_WRITTEN_RE.test(name)) continue; // never a backup, a note or a cache
    const from = path.join(dataDir, name);
    if (CACHE_FILES.includes(name)) { attempt(name, "cache", () => moveNewer(from, home(CACHE_DIR), legacy)); continue; }
    if (CONTEXT_RE.test(name)) { attempt(name, "context", () => moveNewer(from, home(CONTEXT_DIR), legacy)); continue; }
    if (!LEGACY_BACKUP_RES.some((re) => re.test(name))) continue;
    const owner = DB_SIDECARS.find((s) => name.endsWith(s) && files.has(name.slice(0, -s.length)));
    if (owner) continue; // travels with its database copy
    const suffixes = DB_PARTS.filter((s) => files.has(name + s));
    if (ROLLING_BACKUPS.includes(name)) attempt(name, "backups", () => moveRolling(from, suffixes, home(BACKUPS_DIR), legacy));
    else attempt(name, "backups", () => moveUnit(from, suffixes, legacy()));
  }

  for (const dir of [String(dataDir), ownFolder(dataDir, CACHE_DIR), ownFolder(dataDir, BACKUPS_DIR)]) {
    let list = [];
    try { if (dir) list = fs.readdirSync(dir); } catch { list = []; }
    for (const n of list) {
      if (!OWNED_TMP_RE.test(n)) continue;
      const p = path.join(dir, n);
      try {
        const st = fs.lstatSync(p);
        if (!st.isFile() || Number(now()) - st.mtimeMs < STALE_TMP_AGE_MS) continue;
        fs.unlinkSync(p);
        out.removedTmp++;
      } catch (e) { out.skipped.push({ name: n, error: String(e?.code || e?.message || e) }); }
    }
  }

  const parts = [[out.backups, "backups"], [out.context, "context notes"], [out.cache, "cache files"]].filter(([n]) => n).map(([n, what]) => `${n} ${what} moved`);
  if (out.removedTmp) parts.push(`${out.removedTmp} stale temp files removed`);
  if (out.skipped.length) parts.push(`${out.skipped.length} left in place (${out.skipped.slice(0, 3).map((s) => `${s.name}: ${s.error}`).join("; ")})`);
  if (parts.length) { try { log?.(`[data layout] ${parts.join(", ")}`); } catch { /* logging never stops a start */ } }
  return out;
}
