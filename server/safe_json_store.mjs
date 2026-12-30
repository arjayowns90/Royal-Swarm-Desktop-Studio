// v1.1.10 (DAT-21): the one careful reader for the app's small JSON files. Many stores used to treat "cannot be read right now" and
// "damaged" like "nothing saved yet", and the next save then wrote that emptiness over everything the user had.
//
//   missing  -> the defaults
//   fine     -> loaded, with or without a byte mark in front
//   busy     -> (a virus scanner, a backup or sync program has it) tried again for a moment. Until it can be read, every change is refused
//               with 409 and STORE_UNAVAILABLE; the next read and the next change try again and load it into memory first
//   damaged  -> not JSON, or not this store's shape: the exact bytes are copied to backups/<name>.corrupt-<time> before anything is
//               written. Without a copy nothing is written. The same goes for a file in which single entries had to be left out
//
// Order for a store: ready() first, then change the memory, then save(). Everything here is synchronous and the data folder belongs to one
// server (DAT-20), so two changes of one file can never overlap. Imports only data_layout.mjs, so every store can use it.
import fs from "node:fs";
import path from "node:path";
import { backupFile } from "./data_layout.mjs";

export const STORE_UNAVAILABLE = "STORE_UNAVAILABLE";
/** A file that cannot be read or written right now: 409 and STORE_UNAVAILABLE in every answer, also when the error kept the code of the system. */
export const isStoreUnavailable = (e) => e?.code === STORE_UNAVAILABLE || e?.storeUnavailable === true;
/** What the user may read about an error. The message of a failed write holds the full path, and with it the name of the Windows account. */
export const publicMessageOf = (e) => String(e?.publicMessage || e?.message || e);
/**
 * v1.1.11: a write that failed (locked, full, read-only) gets the same answer as a read that failed. The error itself stays what it was, with its
 * code (ENOSPC, EPERM). Anything that is no error of the file system is a bug and stays untouched.
 */
export function markWriteFailure(e, what, name) {
  if (!(e instanceof Error) || isStoreUnavailable(e) || !/^E[A-Z0-9]+$/.test(String(e.code ?? ""))) return e;
  const full = e.code === "ENOSPC" || e.code === "EDQUOT";
  return Object.assign(e, { status: 409, storeUnavailable: true, publicMessage: `${what} cannot be saved right now, so nothing was changed. ${full ? "The disk is full: free some space" : `Another program may be using ${name}. Wait a moment`}, then try again.` });
}
const BUSY_CODES = Object.freeze(["EBUSY", "EACCES", "EPERM"]);
const WAITS_MS = Object.freeze([20, 40, 80]);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleep = (ms) => Atomics.wait(sleepBuf, 0, 0, ms);
const unavailable = (message, cause) => Object.assign(new Error(message, { cause }), { status: 409, code: STORE_UNAVAILABLE });

export const isPlainObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** What is wrong, for the log. Never the message itself: V8 quotes a piece of the file in it, and that can be a password or a key. */
function damageOf(e) {
  if (!(e instanceof SyntaxError)) return "not the expected shape";
  const at = / in JSON at position (\d{1,15})(?: \(line \d+ column \d+\))?$/.exec(e.message)?.[1];
  return at ? `bad JSON near position ${at}` : "bad JSON";
}
/** For decode(): the value is not what this store writes. */
export function wrongShape() { throw new Error("not the expected shape"); }

/**
 * One file. what: how a message calls the content ("Your scheduled tasks").
 * decode(json, lost): the checked content; throws for a wrong shape, calls lost() for each entry it leaves out.
 * adopt(value): put it into the store's memory; null means the defaults. write(payload): the store's own atomic writer.
 * live: the file is read again at every look (a store without a memory of its own).
 */
export function createSafeJson({ file, dataDir = path.dirname(file), what, decode, adopt, write, live = false, now = Date.now, log = console.log }) {
  const name = path.basename(file);
  let status = "new";
  let cause = null;
  let original = null; // bytes that must be in backups/ before this file is written again
  let copied = false;
  let stale = false; // the last write failed: the file counts, not the memory
  let told = false;

  function keepOriginal() {
    if (!original || copied) return;
    const prefix = `${name}.corrupt-`; const dir = path.dirname(backupFile(dataDir, name));
    let names = []; try { names = fs.readdirSync(dir).filter((n) => n.startsWith(prefix)); } catch { /* no backups yet */ }
    // the same damaged file, met again at every start, needs one copy only
    copied = names.some((n) => { try { return original.equals(fs.readFileSync(path.join(dir, n))); } catch { return false; } });
    for (let at = Math.trunc(Number(now())) || Date.now(); !copied; at++) {
      try { fs.writeFileSync(backupFile(dataDir, `${prefix}${at}`), original, { flag: "wx", mode: 0o600 }); copied = true; } catch (e) { if (e?.code !== "EEXIST") throw e; }
    }
  }
  function keepBytes(bytes) { if (!original?.equals(bytes)) { original = bytes; copied = false; } }

  function look(waits) {
    let bytes = null;
    for (let i = 0; ; i++) {
      try { bytes = Buffer.from(fs.readFileSync(file)); break; } catch (e) {
        if (e?.code === "ENOENT") break;
        if (!BUSY_CODES.includes(e?.code) || i >= waits.length) { status = "busy"; cause = e; return; }
        sleep(waits[i]);
      }
    }
    stale = false; cause = null;
    if (!bytes) { status = "missing"; original = null; adopt(null); return; }
    let value; let lost = 0;
    try { value = decode(JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")), () => { lost++; }); } catch (e) {
      status = "damaged"; keepBytes(bytes);
      try { keepOriginal(); } catch { /* tried again before the first change */ }
      if (!told) { told = true; log(`[storage] ${name} is damaged (${damageOf(e)}). ${copied ? "A copy is in backups/." : "It could not be copied yet, so it is not changed."}`); }
      adopt(null);
      return;
    }
    status = "ok"; if (lost) keepBytes(bytes); else original = null;
    if (lost && !told) { told = true; log(`[storage] ${name}: ${lost} entr${lost === 1 ? "y" : "ies"} could not be read. The file is copied to backups/ before it is changed.`); }
    adopt(value);
  }

  look(WAITS_MS);
  return {
    file,
    /** "ok" | "missing" | "busy" | "damaged" */
    status: () => status,
    /** Before a read: one more try when the file was busy. Never throws. */
    fresh() { if (live || status === "busy" || stale) look([]); },
    /** Before a change: the memory holds what the file holds, and a damaged original is copied. Throws 409 while that is not possible. */
    ready() {
      if (live || stale || status === "busy" || status === "damaged") look(WAITS_MS);
      if (status === "busy") throw unavailable(`${what} cannot be read right now, so nothing was changed. Another program may be using ${name}. Try again in a moment.`, cause);
      try { keepOriginal(); } catch (e) { throw unavailable(`${name} is damaged and could not be copied, so nothing was changed. Free some disk space or close other programs, then try again.`, e); }
    },
    /** Write the new content. A write that fails leaves the old file, and the next look takes it from there. */
    save(payload) {
      if (status === "busy" || (original && !copied)) throw unavailable(`${what} cannot be saved right now, so nothing was changed. Try again in a moment.`, cause);
      try { write(payload); } catch (e) { stale = true; throw markWriteFailure(e, what, name); }
      status = "ok"; original = null; stale = false;
    },
  };
}
