// v1.0.0 (DAT-14): tidies the older product's data folder (%APPDATA%\HivemindDesktop) away, once, after its data was copied.
//
// Runs only when server/legacy_import.mjs has proven the copy: IMPORT_MARKER says { cleanup: { state: "due" } }. That is the
// case when every file arrived with its full size and the copied database passed PRAGMA integrity_check. Anything else says
// "kept", and then nothing here touches the old folder, now or at a later start.
//
// Two folders are never deleted: worktrees/ with anything in it (project copies with unfinished work), and LocalImageGen
// (AI models, many GB), which moves over to the new data folder instead, or stays when the user's settings name it there.
//
// Safe to stop at any point: a file that is still in use is left for the next pass or the next start ("running"). When the
// older app was used again after the copy, its folder holds something new, so it stays.
import fs from "node:fs";
import path from "node:path";
import { DB_FILENAME } from "./db_store.mjs";
import { IMPORT_MARKER, databaseSignature } from "./legacy_import.mjs";
import { LEGACY_DATA_FOLDER } from "./state_store.mjs";
import { MACHINE_LOCAL_FILE } from "./voice_models.mjs";

export const WORKTREES = "worktrees";
export const MODELS = "LocalImageGen";
/** Pauses between the passes: the older version's update helper still holds its own files for a moment. */
export const PASS_WAITS_MS = Object.freeze([1000, 3000, 8000]);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const lstatOf = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** The folder itself, by its own name, next to the new one, and no link. Nothing else is ever cleaned. */
function isLegacyFolder(dataDir, legacyDir) {
  if (!dataDir || !legacyDir) return false;
  const [here, old] = [path.resolve(dataDir), path.resolve(legacyDir)];
  return path.basename(old) === LEGACY_DATA_FOLDER && same(path.dirname(old), path.dirname(here)) && !same(old, here) && Boolean(lstatOf(old)?.isDirectory());
}

/** worktrees/ is only gone when it was empty. A link or an unreadable folder counts as "in use". */
async function dropEmptyWorktrees(dir) {
  try { await fs.promises.rmdir(dir); return true; } catch { return !lstatOf(dir); }
}

/** Did the user save the model folder at its old place? Then it is found by that path and has to stay there. */
function modelsSavedThere(dataDir, dir) {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, MACHINE_LOCAL_FILE), "utf8"))?.localImageGenDir;
    return typeof saved === "string" && Boolean(saved) && `${path.resolve(saved)}${path.sep}`.toLowerCase().startsWith(`${path.resolve(dir)}${path.sep}`.toLowerCase());
  } catch { return false; }
}

/** One pass over the old folder. -> { stays: names that are kept on purpose, left: [{ name, error }] still in use } */
async function pass(dataDir, legacyDir) {
  const out = { stays: [], left: [] };
  const names = await fs.promises.readdir(legacyDir);
  names.sort((a, b) => Number(b.startsWith(DB_FILENAME)) - Number(a.startsWith(DB_FILENAME)));
  for (const name of names) {
    const p = path.join(legacyDir, name);
    try {
      if (same(name, WORKTREES)) { if (!(await dropEmptyWorktrees(p))) out.stays.push(name); }
      else if (same(name, MODELS)) {
        const to = path.join(dataDir, MODELS);
        if (lstatOf(to) || modelsSavedThere(dataDir, p)) out.stays.push(name); // a folder the new one already has is never replaced or mixed
        else await fs.promises.rename(p, to);
      } else await fs.promises.rm(p, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); // links are removed, never followed
    } catch (e) { out.left.push({ name, error: e?.code || String(e?.message || e) }); }
  }
  return out;
}

/**
 * Clean the old folder when the import allowed it. Never throws. -> { status: "not_due" | "kept" | "partly" | "done", ... }.
 * "done" with stays: [] = the folder is gone; stays: ["worktrees"] = only that is left there.
 */
export async function cleanUpLegacyData({ dataDir, legacyDir, log = null, waits = PASS_WAITS_MS } = {}) {
  const say = (line) => { try { log?.(`[first start] ${line}`); } catch { /* logging never stops a start */ } };
  try {
    if (!isLegacyFolder(dataDir, legacyDir)) return { status: "not_due" };
    const file = path.join(dataDir, IMPORT_MARKER);
    let marker = null;
    try { marker = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { status: "not_due" }; }
    const state = marker?.cleanup?.state;
    if (state !== "due" && state !== "running") return { status: "not_due" };
    const save = (cleanup) => {
      marker = { ...marker, cleanup };
      fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(marker, null, 2)}\n`, "utf8");
      fs.renameSync(`${file}.tmp`, file);
    };
    const keep = (reason) => {
      save({ state: "kept", reason });
      say(`WARNING: the older app's folder stays as it is: ${reason}`);
      return { status: "kept", reason };
    };

    const oldDb = path.join(legacyDir, DB_FILENAME);
    if (!(lstatOf(path.join(dataDir, DB_FILENAME))?.size > 0)) return keep("the new folder has no database");
    if (state === "due" ? databaseSignature(legacyDir) !== marker.cleanup.source : Boolean(lstatOf(oldDb))) return keep("the older app was used again after the copy");
    if (state === "due") {
      // Windows refuses this while the older app has its database open. It changes nothing.
      try { fs.renameSync(oldDb, oldDb); } catch (e) { say(`the older app's folder is still in use (${e?.code || e?.message}); it is tidied at the next start`); return { status: "partly", left: [{ name: DB_FILENAME, error: e?.code }] }; }
      fs.rmSync(oldDb, { force: true });
      save({ state: "running" });
    }

    for (let i = 0; ; i++) {
      const r = await pass(dataDir, legacyDir);
      if (!r.left.length) {
        if (!r.stays.length) await fs.promises.rmdir(legacyDir); // plain rmdir: refuses a folder with anything in it
        save({ state: "done", stays: r.stays });
        say(r.stays.length ? `the older app's folder is tidied; only ${r.stays.join(" and ")} stays there` : "the older app's folder is gone; everything is in the new one");
        return { status: "done", stays: r.stays };
      }
      if (i >= waits.length) {
        say(`the older app's folder is tidied, except ${r.left.slice(0, 3).map((x) => `${x.name} (${x.error})`).join(", ")}; tried again at the next start`);
        return { status: "partly", left: r.left };
      }
      await wait(waits[i]);
    }
  } catch (e) {
    say(`WARNING: the older app's folder could not be tidied: ${e?.message || e}`);
    return { status: "partly", left: [], error: String(e?.message || e) };
  }
}
