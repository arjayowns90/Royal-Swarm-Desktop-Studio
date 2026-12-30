// The one way to write a whole file safely: a power cut, a full disk or a virus scanner never leaves half a file or a stray temporary one.
//
// Node built-ins only, and it stays that way: state_store.mjs imports extensions, storage_hygiene and others that write files too, so a
// writer in there would be an import circle. state_store.mjs passes these names on for older imports.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Transient Windows sharing violations (antivirus / indexer / another reader holding the target open). */
export const RENAME_RETRY_CODES = Object.freeze(["EPERM", "EBUSY", "EACCES"]);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
export function sleepSync(ms) { Atomics.wait(sleepBuf, 0, 0, ms); }

/**
 * fs.renameSync with a Windows-safe retry loop: up to `retries` extra attempts, `delayMs` apart, on EPERM / EBUSY /
 * EACCES. Any other error (or the last transient one) is thrown. Returns the number of attempts made.
 */
export function renameWithRetry(src, dst, { retries = 15, delayMs = 40, renameImpl = fs.renameSync, sleepImpl = sleepSync } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      renameImpl(src, dst);
      return attempt;
    } catch (e) {
      if (!RENAME_RETRY_CODES.includes(e?.code) || attempt > retries) throw e;
      sleepImpl(delayMs);
    }
  }
}

/**
 * Atomic write: temp file in the same folder, then rename (with retry) over the target. `mode`: the access rights of a new file (0o600 for keys).
 * v1.1.11: whatever fails (opening, a full disk, the rename), the temp file goes away again and the first error is thrown.
 */
export function writeFileAtomic(p, data, { mode, ...renameOpts } = {}) {
  const buf = ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data, "utf8"); // anything but a text or bytes throws here
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  let fd = null;
  try {
    // Write + fsync the temp file BEFORE the rename, so a power cut can never leave a renamed-but-empty state file.
    fd = fs.openSync(tmp, "w", mode);
    // v1.1.11: one call may write only a part (a disk that is nearly full), so it goes on until every byte is there.
    for (let offset = 0; offset < buf.length;) {
      const n = fs.writeSync(fd, buf, offset, buf.length - offset);
      if (!(n > 0)) throw Object.assign(new Error("the file could not be written completely"), { code: "EIO" });
      offset += n;
    }
    fs.fsyncSync(fd);
    const open = fd; fd = null; // a close that fails is not tried twice
    fs.closeSync(open);
    renameWithRetry(tmp, p, renameOpts);
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* the first error counts */ } }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw e;
  }
}

export function writeJsonAtomic(p, obj, renameOpts) { writeFileAtomic(p, JSON.stringify(obj, null, 2), renameOpts); }
