// v1.0.0 (DAT-14): tidies the older product's data folder (%APPDATA%\HivemindDesktop) after its data was copied.
//
// Runs only when server/legacy_import.mjs has proven the copy: IMPORT_MARKER says { cleanup: { state: "due", source,
// verifiedFiles } }. "pending" (a locked file is still missing) and "kept" (any doubt) mean that nothing here is touched.
//
// It deletes the old database, which was copied and checked as a whole, and the files named in verifiedFiles: each one only
// when its original is still the one that was copied and its copy still has that size. Then folders that are empty now go,
// with a plain rmdir. There is no recursive delete: older backups, logs, worktrees/ with anything in it, LocalImageGen
// (AI models) and everything that was added or changed later was never copied, so it stays.
//
// Safe to stop at any point: the marker says "running" before the first delete, and a file that is still in use is left for
// the next pass or the next start. When the older app was used again after the copy, its folder stays.
import fs from "node:fs";
import path from "node:path";
import { BACKUPS_DIR } from "./data_layout.mjs";
import { DB_FILENAME, LEGACY_DB_FILENAME } from "./db_store.mjs";
import { IMPORT_MARKER, SKIPPED_FOLDERS, databaseSignature } from "./legacy_import.mjs";
import { LEGACY_DATA_FOLDER } from "./state_store.mjs";

/** Pauses between the passes: the older version's update helper still holds its own files for a moment. */
export const PASS_WAITS_MS = Object.freeze([1000, 3000, 8000]);
/** Folders that were never copied (worktrees/, LocalImageGen, ...): not even looked into. */
const NEVER_COPIED = new Set(SKIPPED_FOLDERS.filter((n) => n !== BACKUPS_DIR).map((n) => n.toLowerCase()));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const lstatOf = (p) => { try { return fs.lstatSync(p); } catch { return null; } };
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/** The folder itself, by its own name, next to the new one, and no link. Nothing else is ever cleaned. */
function isLegacyFolder(dataDir, legacyDir) {
  if (!dataDir || !legacyDir) return false;
  const [here, old] = [path.resolve(dataDir), path.resolve(legacyDir)];
  return path.basename(old) === LEGACY_DATA_FOLDER && same(path.dirname(old), path.dirname(here)) && !same(old, here) && Boolean(lstatOf(old)?.isDirectory());
}

/** A name from the marker as a path below the old folder, or null: never outside, never a folder that was not copied. */
function relOf(name) {
  if (typeof name !== "string" || !name || path.isAbsolute(name) || /^[A-Za-z]:/.test(name)) return null;
  const parts = name.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || (path.sep === "\\" && p.includes("\\"))) || NEVER_COPIED.has(parts[0].toLowerCase())) return null;
  return path.join(...parts);
}

/** May this original go? Only when it is the very file that was copied, in its real place, and the copy is complete. */
function mayGo(dataDir, legacyDir, rel, f) {
  const old = path.join(legacyDir, rel);
  const st = lstatOf(old);
  if (!st?.isFile() || st.size !== f.size || st.mtimeMs !== f.mtimeMs) return false;
  const copy = lstatOf(path.join(dataDir, rel));
  if (!copy?.isFile() || copy.size !== f.size) return false;
  try { return same(fs.realpathSync(path.dirname(old)), path.join(fs.realpathSync(legacyDir), path.dirname(rel))); } catch { return false; } // no link on the way
}

/** One pass over the verified files. -> those that could not be deleted: [{ name, error }] */
async function dropVerified(dataDir, legacyDir, files) {
  const left = [];
  for (const f of files) {
    const rel = relOf(f?.path);
    if (!rel || !mayGo(dataDir, legacyDir, rel, f)) continue;
    try { await fs.promises.unlink(path.join(legacyDir, rel)); } catch (e) { if (e?.code !== "ENOENT") left.push({ name: f.path, error: e?.code || String(e?.message || e) }); }
  }
  return left;
}

/** Remove what is empty, from the inside out. rmdir refuses a folder with anything in it. Links are no folders here. */
async function dropEmptyFolders(dir, top = true) {
  let entries = [];
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const sub = path.join(dir, e.name);
    if (!top || !NEVER_COPIED.has(e.name.toLowerCase())) await dropEmptyFolders(sub, false);
    await fs.promises.rmdir(sub).catch(() => {});
  }
}

/**
 * Clean the old folder when the import allowed it. Never throws. -> { status: "not_due" | "kept" | "partly" | "done", ... }.
 * "done" with stays: [] = the folder is gone; else stays names what is left at its top level, on purpose.
 */
export async function cleanUpLegacyData({ dataDir, legacyDir, log = null, waits = PASS_WAITS_MS } = {}) {
  const say = (line) => { try { log?.(`[first start] ${line}`); } catch { /* logging never stops a start */ } };
  try {
    if (!isLegacyFolder(dataDir, legacyDir)) return { status: "not_due" };
    const file = path.join(dataDir, IMPORT_MARKER);
    let marker = null;
    try { marker = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { status: "not_due" }; }
    const { state, source, verifiedFiles } = marker?.cleanup ?? {};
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

    const oldDb = path.join(legacyDir, LEGACY_DB_FILENAME);
    const oldDbThere = Boolean(lstatOf(oldDb));
    if (!Array.isArray(verifiedFiles)) return keep("there is no list of the files that were checked");
    if (!(lstatOf(path.join(dataDir, DB_FILENAME))?.size > 0)) return keep("the new folder has no database");
    // "running" without the old database = stopped after it was deleted. With it, it must still be the one that was copied.
    if ((state === "due" || oldDbThere) && databaseSignature(legacyDir) !== source) return keep("the older app was used again after the copy");
    if (oldDbThere) {
      // Windows refuses this while the older app has its database open. It changes nothing.
      try { fs.renameSync(oldDb, oldDb); } catch (e) { say(`the older app's folder is still in use (${e?.code || e?.message}); it is tidied at the next start`); return { status: "partly", left: [{ name: LEGACY_DB_FILENAME, error: e?.code }] }; }
    }
    if (state === "due") save({ state: "running", source, verifiedFiles });
    for (const s of ["", "-wal", "-shm", "-journal"]) fs.rmSync(oldDb + s, { force: true }); // the database itself first

    for (let i = 0; ; i++) {
      const left = await dropVerified(dataDir, legacyDir, verifiedFiles);
      if (!left.length) {
        await dropEmptyFolders(legacyDir);
        const stays = (await fs.promises.readdir(legacyDir)).sort();
        if (!stays.length) await fs.promises.rmdir(legacyDir); // plain rmdir: refuses a folder with anything in it
        save({ state: "done", stays });
        say(stays.length ? `the older app's folder is tidied; what was not copied stays there: ${stays.slice(0, 8).join(", ")}${stays.length > 8 ? ` and ${stays.length - 8} more` : ""}` : "the older app's folder is gone; everything is in the new one");
        return { status: "done", stays };
      }
      if (i >= waits.length) {
        say(`the older app's folder is tidied, except ${left.slice(0, 3).map((x) => `${x.name} (${x.error})`).join(", ")}; tried again at the next start`);
        return { status: "partly", left };
      }
      await wait(waits[i]);
    }
  } catch (e) {
    say(`WARNING: the older app's folder could not be tidied: ${e?.message || e}`);
    return { status: "partly", left: [], error: String(e?.message || e) };
  }
}
