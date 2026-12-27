// v1.0.0 (DAT-13): the first start after the rebrand. Copies the data of the older product (%APPDATA%\HivemindDesktop) into
// this app's own folder (%APPDATA%\RoyalSwarmDesktop), once, before anything opens a file there.
//
// The old folder is only ever READ: nothing in it is moved, renamed, changed or deleted, so it stays a complete way back.
// Copied: the database, context/, attachments/, cache/, plugins, the signed-in Browser profile, settings, keys, sign-ins and
// the newest backups. Left out: worktrees/ (12 GB and more of project copies), downloads, logs and caches that rebuild.
//
// Safe to stop at any point: every file gets its final name only when it is complete, and the database comes last. While
// there is no database in the new folder, the next start simply goes on. IMPORT_MARKER then makes sure it never runs again.
// The shell checks the same names (legacy_source_for() in src-tauri/src/lib.rs), so keep both in step.
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKUPS_DIR, findBackupFile } from "./data_layout.mjs";
import { DB_FILENAME } from "./db_store.mjs";
import { LAST_GOOD_DB_NAME } from "./storage_hygiene.mjs";
import { INSTALLER_PRESET_FILE, decodePresetText } from "./state_store.mjs";

export const IMPORT_MARKER = "legacy_import.json";
/** Work folder of an import that is not finished. */
export const IMPORT_STAGE = "legacy-import.tmp";
export const NEWEST_BACKUPS = 3;
const STATE_FILE = "state.json";
const DB_SIDECARS = Object.freeze(["-wal", "-journal"]); // -shm is rebuilt by SQLite itself
/** Top-level folders that stay behind. LocalImageGen (AI models, many GB) is still found at its old place. */
export const SKIPPED_FOLDERS = Object.freeze(["worktrees", "updates", "hygiene-trash", "webview2-splash", "browser-profile", "LocalImageGen", BACKUPS_DIR]);
const SKIPPED_FILES_RE = /\.log$|\.tmp$|\.tmp-[\w-]+$|\.lock$|-mixer\.ico$|^hivemind-mcp-none\.json$/i;
/** Parts of the Browser profile that Chromium rebuilds. Cookies, sign-ins and site data are not among them. */
const PROFILE_CACHES = new Set(["cache", "code cache", "gpucache", "dawncache", "dawngraphitecache", "dawnwebgpucache", "graphitedawncache", "grshadercache", "shadercache", "cachestorage", "scriptcache", "crashpad", "browsermetrics", "component_crx_cache", "extensions_crx_cache", "lockfile"]);
const RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const PARALLEL_COPIES = 12;
const SPACE_RESERVE = 512 * 1024 * 1024;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const statOf = (p) => { try { return fs.statSync(p); } catch { return null; } };

/** Does this data folder still wait for its one import? */
export function importDue(dataDir, legacyDir) {
  const has = (name) => fs.existsSync(path.join(dataDir, name));
  if (!legacyDir || path.resolve(legacyDir).toLowerCase() === path.resolve(dataDir).toLowerCase()) return false;
  if (!statOf(legacyDir)?.isDirectory() || has(IMPORT_MARKER) || has(DB_FILENAME)) return false;
  return !has(STATE_FILE) || has(IMPORT_STAGE); // a state.json next to the work folder comes from an import that was cut off
}

/** Every file to copy: { from, rel, size, must }. Links are never followed. must = a missing copy stops the import. */
async function plan(legacyDir) {
  const files = [];
  const skipped = [];
  const walk = async (rel) => {
    const inProfile = rel.split(path.sep)[0] === "browser-profile-native";
    let entries = [];
    try { entries = await fs.promises.readdir(path.join(legacyDir, rel), { withFileTypes: true }); } catch (e) { skipped.push({ name: rel, error: e?.code || "unreadable" }); return; }
    for (const e of entries) {
      const sub = path.join(rel, e.name);
      if (inProfile && PROFILE_CACHES.has(e.name.toLowerCase())) continue;
      if (e.isSymbolicLink()) skipped.push({ name: sub, error: "link" });
      else if (e.isDirectory()) await walk(sub);
      else if (e.isFile()) await add(sub, false);
    }
  };
  const add = async (rel, must) => {
    try { const st = await fs.promises.stat(path.join(legacyDir, rel)); files.push({ from: path.join(legacyDir, rel), rel, size: st.size, must }); } catch (e) { skipped.push({ name: rel, error: e?.code || "unreadable" }); }
  };
  const databaseFiles = [DB_FILENAME, `${DB_FILENAME}-wal`, `${DB_FILENAME}-shm`, `${DB_FILENAME}-journal`];
  for (const e of await fs.promises.readdir(legacyDir, { withFileTypes: true })) {
    if (e.isSymbolicLink()) skipped.push({ name: e.name, error: "link" });
    else if (e.isDirectory()) { if (!SKIPPED_FOLDERS.some((n) => n.toLowerCase() === e.name.toLowerCase())) await walk(e.name); }
    else if (e.isFile() && !databaseFiles.includes(e.name.toLowerCase()) && !SKIPPED_FILES_RE.test(e.name)) await add(e.name, true);
  }
  // the rolling last-good copies and the newest few others, each with its sidecars
  const backups = path.join(legacyDir, BACKUPS_DIR);
  let names = [];
  try { names = (await fs.promises.readdir(backups, { withFileTypes: true })).filter((e) => e.isFile()).map((e) => e.name); } catch { /* no backups yet */ }
  const main = names.filter((n) => !/-(?:wal|shm|journal)$/.test(n) && !SKIPPED_FILES_RE.test(n)).map((n) => ({ n, at: statOf(path.join(backups, n))?.mtimeMs ?? 0 })).sort((a, b) => b.at - a.at);
  const rolling = main.filter((x) => x.n.includes(".last-good."));
  for (const { n } of [...rolling, ...main.filter((x) => !rolling.includes(x)).slice(0, NEWEST_BACKUPS)]) {
    for (const s of ["", "-wal", "-journal"]) if (names.includes(n + s)) await add(path.join(BACKUPS_DIR, n + s), false);
  }
  return { files, skipped };
}

/** One file, complete or not there at all. A file that is already in the new folder is never replaced. */
async function copyWhole(from, to) {
  if (fs.existsSync(to)) return false;
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  const part = `${to}.importing`;
  for (let attempt = 1; ; attempt++) {
    try {
      const st = await fs.promises.stat(from);
      await fs.promises.copyFile(from, part);
      await fs.promises.utimes(part, st.atime, st.mtime).catch(() => {});
      await fs.promises.rename(part, to);
      return true;
    } catch (e) {
      if (!RETRY_CODES.has(e?.code) || attempt >= 4) { await fs.promises.rm(part, { force: true }).catch(() => {}); throw e; }
      await wait(150 * attempt);
    }
  }
}

/** Fold the write-ahead log of our own copy into it and check every page. Throws when the copy is not a sound database. */
function settleDatabase(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 3000; PRAGMA wal_checkpoint(TRUNCATE);");
    const verdict = db.prepare("PRAGMA quick_check").all().map((r) => Object.values(r)[0]);
    if (verdict.length !== 1 || verdict[0] !== "ok") throw new Error(`quick_check: ${verdict.slice(0, 2).join("; ")}`);
  } finally { db.close(); }
}

/** A sound copy of the old database in the work folder: { file, from } or null when the old folder has none. */
async function stageDatabase(legacyDir, stage) {
  const parts = ["", ...DB_SIDECARS];
  const source = path.join(legacyDir, DB_FILENAME);
  if (!fs.existsSync(source)) return null;
  const target = path.join(stage, DB_FILENAME);
  const clear = () => { for (const s of ["", "-wal", "-shm", "-journal"]) fs.rmSync(target + s, { force: true }); };
  const signature = () => parts.map((s) => { const st = statOf(source + s); return st ? `${st.size}:${st.mtimeMs}` : "-"; }).join("|");
  let problem = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      clear();
      const before = signature();
      for (const s of parts) if (fs.existsSync(source + s)) await fs.promises.copyFile(source + s, target + s);
      if (signature() !== before) throw new Error("the older app is still writing to it");
      settleDatabase(target);
      return { file: target, from: "database" };
    } catch (e) { problem = e; await wait(250 * attempt); }
  }
  const good = findBackupFile(legacyDir, LAST_GOOD_DB_NAME);
  if (good) {
    try {
      clear();
      for (const s of parts) if (fs.existsSync(good + s)) await fs.promises.copyFile(good + s, target + s);
      settleDatabase(target);
      return { file: target, from: "last-good copy" };
    } catch { /* reported below */ }
  }
  clear();
  throw new Error(`its database could not be copied (${problem?.message || problem})`);
}

/** The installer of a new product cannot know about the old settings: tell its preset to keep them. */
function keepRouting(dataDir) {
  const file = path.join(dataDir, INSTALLER_PRESET_FILE);
  try {
    const preset = JSON.parse(decodePresetText(fs.readFileSync(file)).replace(/^\uFEFF/, ""));
    if (preset && typeof preset === "object" && preset.applied !== true && preset.upgrade !== true) fs.writeFileSync(file, JSON.stringify({ ...preset, upgrade: true }, null, 2), "utf8");
  } catch { /* no preset, or not readable: applyInstallerPreset() deals with it */ }
}

/**
 * Copy the old data folder into `dataDir` when that is still due. Throws (and leaves no database behind, so the next start
 * tries again) when the chats or a settings file cannot be copied. -> { status: "not_due" | "imported", ... }.
 */
export async function importLegacyData({ dataDir, legacyDir, log = null, now = Date.now, freeBytes = (dir) => { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } } = {}) {
  if (!dataDir || !importDue(dataDir, legacyDir)) return { status: "not_due" };
  const startedAt = now();
  const say = (line) => { try { log?.(`[first start] ${line}`); } catch { /* logging never stops a start */ } };
  const stage = path.join(dataDir, IMPORT_STAGE);
  try {
    fs.mkdirSync(stage, { recursive: true });
    const { files, skipped } = await plan(legacyDir);
    const dbBytes = ["", ...DB_SIDECARS].reduce((n, s) => n + (statOf(path.join(legacyDir, DB_FILENAME + s))?.size ?? 0), 0);
    const need = files.reduce((n, f) => n + f.size, dbBytes) + SPACE_RESERVE;
    const free = freeBytes(dataDir);
    if (free < need) throw new Error(`the drive needs ${Math.ceil(need / 1024 ** 2)} MB of free space, and ${Math.floor(free / 1024 ** 2)} MB are free`);
    say(`copying ${files.length} files (${Math.round((need - SPACE_RESERVE) / 1024 ** 2)} MB) from the older app; its folder is not changed`);

    let copied = 0;
    let bytes = 0;
    const last = files.filter((f) => f.rel === STATE_FILE); // like the database: only when the rest is there
    const queue = files.filter((f) => f.rel !== STATE_FILE);
    const copy = async (f) => {
      try { if (await copyWhole(f.from, path.join(dataDir, f.rel))) { copied++; bytes += f.size; } } catch (e) {
        if (f.must || e?.code === "ENOSPC") throw new Error(`${f.rel} could not be copied (${e?.code || e?.message})`);
        skipped.push({ name: f.rel, error: e?.code || "unreadable" });
      }
    };
    let next = 0;
    const workers = await Promise.allSettled(Array.from({ length: PARALLEL_COPIES }, async () => { while (next < queue.length) await copy(queue[next++]); }));
    const failed = workers.find((w) => w.status === "rejected");
    if (failed) throw failed.reason;
    const db = await stageDatabase(legacyDir, stage);
    for (const f of last) await copy(f);
    keepRouting(dataDir);
    if (db) { bytes += statOf(db.file)?.size ?? 0; fs.renameSync(db.file, path.join(dataDir, DB_FILENAME)); }

    const report = { version: 1, from: path.basename(legacyDir), at: new Date(now()).toISOString(), files: copied + (db ? 1 : 0), bytes, database: db?.from ?? "none", skippedFolders: SKIPPED_FOLDERS.filter((n) => n !== BACKUPS_DIR), skipped: skipped.slice(0, 200) };
    fs.writeFileSync(path.join(dataDir, IMPORT_MARKER), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
    say(`done: ${report.files} files in ${Math.round((now() - startedAt) / 100) / 10} s${db && db.from !== "database" ? `; the database came from its ${db.from}` : ""}${skipped.length ? `; ${skipped.length} left out (${skipped.slice(0, 3).map((s) => `${s.name}: ${s.error}`).join("; ")})` : ""}`);
    return { status: "imported", ...report, skipped };
  } catch (e) {
    throw new Error(`The data of Hivemind Desktop could not be copied: ${e?.message || e}. Nothing was changed there. Close Hivemind Desktop if it is still running, then start this app again.`);
  }
}
