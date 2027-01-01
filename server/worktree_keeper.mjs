// v1.3.0 (WRK-44): when a checkout is put away and when it comes back. git_worktrees.mjs knows how; this file knows when.
//
// putAway() runs beside the work that asked for it and never breaks it: a copy that cannot go stays, with its reason for Settings › Storage.
// open() gives work that goes on its folder back. sweepIdle() puts away what nobody used for half an hour. Checkouts of older versions in
// the data folder are never touched by the sweep: only the user's click, or the end of the very job they belong to, parks those.
import fs from "node:fs";

export const IDLE_PARK_MS = 30 * 60_000;
export const IDLE_CHECK_MS = 5 * 60_000;

export function createWorktreeKeeper({ worktrees, now = Date.now, inUse = () => null, parkOptions = () => ({}), idleMs = IDLE_PARK_MS } = {}) {
  const pending = new Set();
  const used = new Map(); // ownerId -> when its folder was last needed; the first look at a folder starts its clock
  const stays = new Map(); // ownerId -> why its folder is still there
  let closed = false;
  const touch = (ownerId) => used.set(ownerId, now());

  /** Put one folder away. -> what park() says, or { parked: false, code, reason }. Never throws. */
  function putAway(projectPath, ownerId) {
    if (closed || !worktrees?.park || !projectPath || !ownerId) return Promise.resolve({ parked: false, reason: "nothing to put away" });
    const p = worktrees.park(projectPath, ownerId, parkOptions(ownerId) || {}).then((r) => { stays.delete(ownerId); used.delete(ownerId); return r; }, (e) => {
      const reason = String(e?.message || e);
      if (e?.status !== 404) { stays.set(ownerId, reason); touch(ownerId); }
      return { parked: false, code: e?.code || null, reason };
    }).finally(() => pending.delete(p));
    pending.add(p);
    return p;
  }

  /** The folder of `wt` ({ ownerId, path, cwd, ... }), made again when it was put away. null = its branch is gone. Throws when it cannot be made. */
  async function open(projectPath, wt) {
    if (!wt?.ownerId) return null;
    touch(wt.ownerId);
    if (!worktrees?.materialize) return fs.existsSync(wt.path) ? wt : null;
    try {
      const { path, cwd } = await worktrees.materialize(projectPath, wt.ownerId);
      return { ...wt, path, cwd };
    } catch (e) { if (e?.status === 404) return null; throw e; } finally { touch(wt.ownerId); }
  }

  /** One look at every project: a folder nobody used for half an hour goes. One after the other, so the disk stays free for the user. */
  async function sweepIdle(projectPaths) {
    const out = [];
    for (const dir of projectPaths) {
      const l = await worktrees.list(dir).catch(() => null);
      for (const w of l?.worktrees || []) {
        if (closed) return out;
        if (w.kind === "legacy" || w.prunable) continue;
        if (!used.has(w.workerId) || inUse({ workerId: w.workerId, path: w.path })) { touch(w.workerId); continue; }
        if (now() - used.get(w.workerId) >= idleMs) out.push({ workerId: w.workerId, ...(await putAway(dir, w.workerId)) });
      }
    }
    return out;
  }

  let timer = null; let sweeping = false;
  function start(projectPaths, everyMs = IDLE_CHECK_MS) {
    clearInterval(timer);
    timer = setInterval(() => {
      if (sweeping) return;
      sweeping = true; sweepIdle(projectPaths()).catch(() => {}).finally(() => { sweeping = false; });
    }, everyMs);
    timer.unref?.();
  }
  return { putAway, open, touch, sweepIdle, start, whyStays: (ownerId) => stays.get(ownerId) || null, settled: async () => { while (pending.size) await Promise.allSettled([...pending]); }, close() { closed = true; clearInterval(timer); } };
}
