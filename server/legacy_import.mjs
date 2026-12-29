// v1.0.0 (DAT-13): the first start after the rebrand. Copies the data of the older product (%APPDATA%\HivemindDesktop) into
// this app's own folder (%APPDATA%\RoyalSwarmDesktop), once, before anything opens a file there.
//
// This file only ever READS the old folder: nothing in it is moved, renamed, changed or deleted here. When the copy is done
// it is checked once more, file by file (proveCopy()). The files that passed are listed by name in IMPORT_MARKER
// (cleanup.verifiedFiles), and server/legacy_cleanup.mjs may delete those originals and nothing else.
// Copied: the database, context/, attachments/, cache/, plugins, the signed-in Browser profile, settings, keys, sign-ins and
// the newest backups. Left out: worktrees/ (12 GB and more of project copies), downloads, logs and caches that rebuild.
//
// Safe to stop at any point: every file gets its final name only when it is complete, and the database comes last. While
// there is no database in the new folder, the next start simply goes on. IMPORT_MARKER then makes sure it never runs again.
// A file that was locked (a sign-in the Browser still held) does not stop the start: its name goes into marker.pending, every
// later start tries only those names again, and the old folder is not tidied before the list is empty.
// The shell checks the same names (legacy_source_for() in src-tauri/src/lib.rs), so keep both in step.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKUPS_DIR, findBackupFile } from "./data_layout.mjs";
import { DB_FILENAME, LEGACY_DB_FILENAME } from "./db_store.mjs"; // the older app keeps the old name, this app's copy gets the new one
import { LEGACY_LAST_GOOD_DB_NAME } from "./storage_hygiene.mjs";
import { INSTALLER_PRESET_FILE, decodePresetText } from "./state_store.mjs";

export const IMPORT_MARKER = "legacy_import.json";
/** Work folder of an import that is not finished. */
export const IMPORT_STAGE = "legacy-import.tmp";
export const NEWEST_BACKUPS = 3;
const STATE_FILE = "state.json";
const DB_SIDECARS = Object.freeze(["-wal", "-journal"]); // -shm is rebuilt by SQLite itself
/** Top-level folders that stay behind. LocalImageGen (AI models, many GB) is found and used at its old place (installCandidates() in server/local_image.mjs). */
export const SKIPPED_FOLDERS = Object.freeze(["worktrees", "updates", "hygiene-trash", "webview2-splash", "browser-profile", "LocalImageGen", BACKUPS_DIR]);
const SKIPPED_FILES_RE = /\.log$|\.tmp$|\.tmp-[\w-]+$|\.lock$|-mixer\.ico$|^(?:hivemind|royalswarm)-mcp-none\.json$/i;
/** Parts of the Browser profile that Chromium rebuilds. Cookies, sign-ins and site data are not among them. */
const PROFILE_CACHES = new Set(["cache", "code cache", "gpucache", "dawncache", "dawngraphitecache", "dawnwebgpucache", "graphitedawncache", "grshadercache", "shadercache", "cachestorage", "scriptcache", "crashpad", "browsermetrics", "component_crx_cache", "extensions_crx_cache", "lockfile"]);
const RETRY_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);
const PARALLEL_COPIES = 12;
const SPACE_RESERVE = 512 * 1024 * 1024;
/** A retry of locked files happens during a normal start, which the shell only waits 45 s for. */
const RETRY_BUDGET_MS = 10_000;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const statOf = (p) => { try { return fs.statSync(p); } catch { return null; } };
/** Names in the marker always use "/". */
const portable = (rel) => rel.split(path.sep).join("/");

/** Does this data folder still wait for its one import? */
export function importDue(dataDir, legacyDir) {
  const has = (name) => fs.existsSync(path.join(dataDir, name));
  if (!legacyDir || path.resolve(legacyDir).toLowerCase() === path.resolve(dataDir).toLowerCase()) return false;
  if (!statOf(legacyDir)?.isDirectory() || has(IMPORT_MARKER) || has(DB_FILENAME) || has(LEGACY_DB_FILENAME)) return false;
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
  const databaseFiles = [LEGACY_DB_FILENAME, `${LEGACY_DB_FILENAME}-wal`, `${LEGACY_DB_FILENAME}-shm`, `${LEGACY_DB_FILENAME}-journal`];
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

/** What the old database looks like from outside. It changes as soon as the older app writes to it again. */
export function databaseSignature(legacyDir) {
  return ["", ...DB_SIDECARS].map((s) => { const st = statOf(path.join(legacyDir, LEGACY_DB_FILENAME + s)); return st?.size ? `${st.size}:${st.mtimeMs}` : "-"; }).join("|");
}

const sha256 = (file) => new Promise((resolve, reject) => {
  const h = createHash("sha256");
  fs.createReadStream(file).on("error", reject).on("data", (d) => h.update(d)).on("end", () => resolve(h.digest("hex")));
});

/** Is the file that is already here the same one? Same size and the same bytes; a time alone proves nothing. */
async function sameFile(from, st, to) {
  try {
    const here = await fs.promises.stat(to);
    if (!here.isFile() || here.size !== st.size) return false;
    return (await sha256(from)) === (await sha256(to));
  } catch { return false; }
}

/**
 * One file, complete or not there at all. A file that is already in the new folder is never replaced.
 * -> { how: "copied" | "same" | "differs", size, mtimeMs }, with the size and time of the original that was copied.
 */
async function copyWhole(from, to, tries = 4) {
  const part = `${to}.importing`;
  for (let attempt = 1; ; attempt++) {
    try {
      const st = await fs.promises.stat(from);
      const seen = { size: st.size, mtimeMs: st.mtimeMs };
      if (fs.existsSync(to)) return { how: (await sameFile(from, st, to)) ? "same" : "differs", ...seen };
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      await fs.promises.copyFile(from, part);
      const now = await fs.promises.stat(from);
      if (now.size !== st.size || now.mtimeMs !== st.mtimeMs || (await fs.promises.stat(part)).size !== st.size) throw Object.assign(new Error("it changed while it was copied"), { code: "EBUSY" });
      await fs.promises.utimes(part, st.atime, st.mtime).catch(() => {});
      await fs.promises.rename(part, to);
      return { how: "copied", ...seen };
    } catch (e) {
      if (!RETRY_CODES.has(e?.code) || attempt >= tries) { await fs.promises.rm(part, { force: true }).catch(() => {}); throw e; }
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

/**
 * A sound copy of the old database in the work folder: { file, from, source } or null when the old folder has none.
 * source = its signature from BEFORE the copy: whatever is written there from then on is not in the copy.
 */
async function stageDatabase(legacyDir, stage) {
  const parts = ["", ...DB_SIDECARS];
  const source = path.join(legacyDir, LEGACY_DB_FILENAME);
  if (!fs.existsSync(source)) return null;
  const target = path.join(stage, DB_FILENAME);
  const clear = () => { for (const s of ["", "-wal", "-shm", "-journal"]) fs.rmSync(target + s, { force: true }); };
  let problem = null;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      clear();
      const before = databaseSignature(legacyDir);
      for (const s of parts) if (fs.existsSync(source + s)) await fs.promises.copyFile(source + s, target + s);
      if (databaseSignature(legacyDir) !== before) throw new Error("the older app is still writing to it");
      settleDatabase(target);
      return { file: target, from: "database", source: before };
    } catch (e) { problem = e; await wait(250 * attempt); }
  }
  const good = findBackupFile(legacyDir, LEGACY_LAST_GOOD_DB_NAME);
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

/** Every page and every index entry of the copy that is now in use. "ok", or what SQLite found. */
function fullCheck(file) {
  try {
    const db = new DatabaseSync(file);
    try { return db.prepare("PRAGMA integrity_check(3)").all().map((r) => Object.values(r)[0]).join("; "); } finally { db.close(); }
  } catch (e) { return String(e?.message || e); }
}

/** Does the original still look like the one that was copied, and has the copy its full size? */
function proven(dataDir, legacyDir, rel, seen) {
  const [here, old] = [statOf(path.join(dataDir, rel)), statOf(path.join(legacyDir, rel))];
  return Boolean(here?.isFile() && old?.isFile() && old.size === seen.size && old.mtimeMs === seen.mtimeMs && here.size === seen.size);
}

/**
 * Which files are really here? -> { doubt, verified }. verified = [{ path, size, mtimeMs }], the only originals the cleanup
 * may delete. A file that was here before and is another one is not on the list, so its original stays.
 * doubt = null, or the first reason why the old folder has to stay as a whole.
 */
function proveCopy({ dataDir, legacyDir, results, skipped, db }) {
  const links = skipped.filter((s) => s.error === "link");
  const verified = [];
  if (links.length) return { verified, doubt: `${links.length} files could not be copied (${links.slice(0, 3).map((s) => `${s.name}: ${s.error}`).join("; ")})` };
  if (!db) return { verified, doubt: "it has no database" };
  if (db.from !== "database") return { verified, doubt: `the database came from its ${db.from}` };
  for (const [rel, seen] of results) {
    if (seen.how === "differs") continue;
    if (!proven(dataDir, legacyDir, rel, seen)) return { verified: [], doubt: `${rel} is not the same in the new folder` };
    verified.push({ path: portable(rel), size: seen.size, mtimeMs: seen.mtimeMs });
  }
  const verdict = fullCheck(path.join(dataDir, DB_FILENAME));
  return { verified, doubt: verdict === "ok" ? null : `the integrity check of the copied database failed (${verdict})` };
}

/** What the cleanup may do. Files that could not be copied yet hold it back until a later start has them. */
function cleanupPlan({ doubt, pending, source, verifiedFiles }) {
  if (doubt) return { state: "kept", reason: doubt };
  return { state: pending.length ? "pending" : "due", source, verifiedFiles };
}

function saveMarker(dataDir, marker) {
  const file = path.join(dataDir, IMPORT_MARKER);
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(marker, null, 2)}\n`, "utf8");
  fs.renameSync(`${file}.tmp`, file);
}

/**
 * A later start: only the files an import could not copy (marker.pending) are tried again, once each. What is in the new
 * folder by now is never replaced. Never throws, a start does not depend on it. null = nothing is waiting.
 */
async function retryPending({ dataDir, legacyDir, say }) {
  try {
    let marker = null;
    try { marker = JSON.parse(fs.readFileSync(path.join(dataDir, IMPORT_MARKER), "utf8")); } catch { return null; }
    const names = (Array.isArray(marker?.pending) ? marker.pending : []).filter((n) => typeof n === "string" && n);
    if (!names.length || !legacyDir || !statOf(legacyDir)?.isDirectory()) return null;
    const waits = (rel) => names.some((n) => portable(rel) === n || portable(rel).startsWith(`${n}/`)); // a name can be a folder that was unreadable
    const { files, skipped } = await plan(legacyDir);
    const problems = skipped.filter((s) => waits(s.name));
    const verified = [];
    let copied = 0;
    const until = Date.now() + RETRY_BUDGET_MS;
    for (const f of files.filter((x) => waits(x.rel))) {
      if (Date.now() > until) { problems.push({ name: f.rel, error: "no time left" }); continue; }
      try {
        const r = await copyWhole(f.from, path.join(dataDir, f.rel), 1);
        if (r.how === "copied") copied++;
        if (r.how !== "differs") verified.push({ path: portable(f.rel), size: r.size, mtimeMs: r.mtimeMs });
      } catch (e) { problems.push({ name: f.rel, error: e?.code || "unreadable" }); }
    }
    const pending = problems.filter((s) => s.error !== "link").map((s) => portable(s.name));
    let { cleanup } = marker;
    if (cleanup?.state === "pending") {
      const link = problems.find((s) => s.error === "link");
      const doubt = databaseSignature(legacyDir) !== cleanup.source ? "the older app was used again after the copy" : link ? `${link.name} is a link` : null;
      cleanup = cleanupPlan({ doubt, pending, source: cleanup.source, verifiedFiles: [...(Array.isArray(cleanup.verifiedFiles) ? cleanup.verifiedFiles : []), ...verified] });
    }
    saveMarker(dataDir, { ...marker, pending, cleanup });
    say(`${copied} files that were locked at the first start are copied now${pending.length ? `; ${pending.length} are still waiting (${pending.slice(0, 3).join(", ")})` : ""}`);
    return { status: "retried", copied, pending };
  } catch (e) {
    say(`WARNING: the files that are still missing could not be copied: ${e?.message || e}`);
    return null;
  }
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
 * tries again) when the chats or a settings file cannot be copied. -> { status: "not_due" | "imported" | "retried", ... }.
 */
export async function importLegacyData({ dataDir, legacyDir, log = null, now = Date.now, freeBytes = (dir) => { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } } = {}) {
  const say = (line) => { try { log?.(`[first start] ${line}`); } catch { /* logging never stops a start */ } };
  if (!dataDir || !importDue(dataDir, legacyDir)) return (dataDir && (await retryPending({ dataDir, legacyDir, say }))) || { status: "not_due" };
  const startedAt = now();
  const stage = path.join(dataDir, IMPORT_STAGE);
  try {
    fs.mkdirSync(stage, { recursive: true });
    const { files, skipped } = await plan(legacyDir);
    const dbBytes = ["", ...DB_SIDECARS].reduce((n, s) => n + (statOf(path.join(legacyDir, LEGACY_DB_FILENAME + s))?.size ?? 0), 0);
    const need = files.reduce((n, f) => n + f.size, dbBytes) + SPACE_RESERVE;
    const free = freeBytes(dataDir);
    if (free < need) throw new Error(`the drive needs ${Math.ceil(need / 1024 ** 2)} MB of free space, and ${Math.floor(free / 1024 ** 2)} MB are free`);
    say(`copying ${files.length} files (${Math.round((need - SPACE_RESERVE) / 1024 ** 2)} MB) from the older app; its folder is not changed`);

    const results = new Map(); // rel -> what copyWhole() said
    let bytes = 0;
    const last = files.filter((f) => f.rel === STATE_FILE); // like the database: only when the rest is there
    const queue = files.filter((f) => f.rel !== STATE_FILE);
    const copy = async (f) => {
      try { const r = await copyWhole(f.from, path.join(dataDir, f.rel)); results.set(f.rel, r); if (r.how === "copied") bytes += r.size; } catch (e) {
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
    if (db) { bytes += statOf(db.file)?.size ?? 0; fs.renameSync(db.file, path.join(dataDir, DB_FILENAME)); }
    const { doubt, verified } = proveCopy({ dataDir, legacyDir, results, skipped, db });
    const pending = skipped.filter((x) => x.error !== "link").map((x) => portable(x.name));
    const copied = [...results.values()].filter((r) => r.how === "copied").length;
    keepRouting(dataDir);

    const report = { version: 1, from: path.basename(legacyDir), at: new Date(now()).toISOString(), files: copied + (db ? 1 : 0), bytes, database: db?.from ?? "none", skippedFolders: SKIPPED_FOLDERS.filter((n) => n !== BACKUPS_DIR), skipped: skipped.slice(0, 200), pending, cleanup: cleanupPlan({ doubt, pending, source: db?.source, verifiedFiles: verified }) };
    saveMarker(dataDir, report);
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
    say(`done: ${report.files} files in ${Math.round((now() - startedAt) / 100) / 10} s${db && db.from !== "database" ? `; the database came from its ${db.from}` : ""}${skipped.length ? `; ${skipped.length} left out (${skipped.slice(0, 3).map((s) => `${s.name}: ${s.error}`).join("; ")})` : ""}`);
    if (pending.length) say(`WARNING: ${pending.length} files could not be copied yet (${pending.slice(0, 3).join(", ")}); tried again at the next start`);
    if (doubt) say(`WARNING: the older app's folder stays exactly as it is: ${doubt}`);
    return { status: "imported", ...report, skipped };
  } catch (e) {
    throw new Error(`The data of Hivemind Desktop could not be copied: ${e?.message || e}. Nothing was changed there. Close Hivemind Desktop if it is still running, then start this app again.`);
  }
}
