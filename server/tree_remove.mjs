// v1.3.0 (DAT-22, WRK-44): delete one of OUR folders completely, and say so when it did not work.
//
// Windows refuses to delete a read-only file (Git marks its objects that way), and a virus scanner may hold one for a moment. Links and
// junctions inside the folder are removed as links: nothing behind them is ever touched. Node built-ins only: test rigs and scripts use it too.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const RM = Object.freeze({ recursive: true, force: true, maxRetries: 10, retryDelay: 150 });

/** Take the read-only mark off everything below `dir`. Links are left alone, and an entry that cannot be read is skipped. */
export function stripReadOnly(dir) {
  const todo = [dir];
  while (todo.length) {
    const at = todo.pop(); let ents;
    try { ents = fs.readdirSync(at, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isSymbolicLink()) continue;
      const p = path.join(at, e.name);
      if (e.isDirectory()) { todo.push(p); continue; }
      try { if (!(fs.lstatSync(p).mode & 0o200)) fs.chmodSync(p, 0o666); } catch { /* the delete below reports it */ }
    }
  }
}

/** Delete `dir` with everything in it. Throws when something is left. A `dir` that is itself a link only loses the link. */
export function removeTreeSync(dir) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isSymbolicLink()) { try { fs.rmSync(dir, { ...RM, maxRetries: 1 }); } catch { stripReadOnly(dir); } }
  fs.rmSync(dir, RM);
  if (fs.lstatSync(dir, { throwIfNoEntry: false })) throw Object.assign(new Error(`this folder could not be deleted: ${dir}`), { code: "ENOTEMPTY" });
}

/** The same without holding up the server. */
export async function removeTree(dir) {
  const there = () => fsp.lstat(dir).catch((e) => { if (e?.code === "ENOENT") return null; throw e; }); // "could not look" is not "gone"
  const st = await there();
  if (!st) return;
  if (!st.isSymbolicLink()) { try { await fsp.rm(dir, { ...RM, maxRetries: 1 }); } catch { stripReadOnly(dir); } }
  await fsp.rm(dir, RM);
  if (await there()) throw Object.assign(new Error(`this folder could not be deleted: ${dir}`), { code: "ENOTEMPTY" });
}
