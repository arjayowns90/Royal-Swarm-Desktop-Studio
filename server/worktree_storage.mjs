// v1.3.0 (WRK-44, DAT-22): the "Working copies" part of Settings › Storage.
//
// preview() only reads: how big the copies of each project are, which ones of older versions still lie in the data folder, and which test
// folders of ended runs are left in the temp folder. Every button sends back the plan id of a preview and nothing else: no path, no name.
// Each item is judged again right before it is touched. Parking is worktrees.park(): a rename in the same folder, never a copy to another drive.
// Nothing in this file runs by itself.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { folderBytes, hygieneLock, PLAN_TTL_MS } from "./storage_hygiene.mjs";
import { ownerAlive, ownerOf, RIG_PREFIX } from "./temp_owner.mjs";
import { removeTree } from "./tree_remove.mjs";

const PAUSED = ["parked", "paused_on_restart"];
const LIVE = ["planning", "working", "reviewing", "running", "waiting", "resting", "awaiting_arm"];
const HASH_RE = /^[0-9a-f]{12}$/;
const RIG_RE = new RegExp(`^${RIG_PREFIX}[A-Za-z0-9]{6}$`);
const fail = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const oneLine = (s, max = 80) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

export function createWorktreeStorage({ dataDir, store, worktrees, keeper = null, inUse = () => null, parkOptions = () => ({}), lock = hygieneLock, tmpDir = os.tmpdir(), now = Date.now, emit = () => {} }) {
  const plans = new Map();
  const legacyRoot = path.join(dataDir, "worktrees");

  /** What a copy belongs to: { label, paused, live }. */
  function about(workerId) {
    const rows = store.studioStore; const m = /^(studio|climb|buzz)_(.+)$/.exec(workerId);
    const job = m?.[1] === "studio" ? rows?.getJob?.(m[2]) : null;
    const run = m && m[1] !== "studio" ? rows?.getHillRun?.(m[2]) : null;
    const it = job || run;
    if (it) return { label: { studio: "Studio job", climb: "Honey Climb", buzz: "Ever-Buzz" }[m[1]], status: it.status, paused: PAUSED.includes(it.status), live: LIVE.includes(it.status) };
    const bee = store.getWorker?.(workerId.replace(/_r\d+$/, "")) || null;
    return { label: bee ? oneLine(bee.task || bee.name || "Bee") : "Bee", status: bee?.status || null, paused: false, live: bee?.status === "working" };
  }
  const projects = () => (store.state.projects || []).filter((p) => p?.path && fs.existsSync(p.path));

  async function legacyRows(byPath) {
    const out = [];
    for (const h of await fsp.readdir(legacyRoot, { withFileTypes: true }).catch(() => [])) {
      if (!h.isDirectory() || h.isSymbolicLink() || !HASH_RE.test(h.name)) continue;
      for (const e of await fsp.readdir(path.join(legacyRoot, h.name), { withFileTypes: true }).catch(() => [])) {
        if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith(".")) continue;
        const dir = path.join(legacyRoot, h.name, e.name); const known = byPath.get(dir.toLowerCase()); const { bytes } = await folderBytes(dir);
        if (!known) { out.push({ workerId: e.name, project: null, bytes, action: "report", why: "No project in Royal-Swarm knows this copy, so it stays.", dir }); continue; }
        const a = about(e.name); const busy = inUse({ workerId: e.name, path: dir });
        const why = busy ? `Stays: ${busy}.` : a.live ? "Stays: its work is not finished." : a.paused ? "Stays: its work is paused. Resume or stop it first." : null;
        out.push({ workerId: e.name, project: known.project, label: a.label, branch: known.branch, bytes, action: why ? "skip" : "park", why, dir });
      }
    }
    return out;
  }
  /** Why a test folder in the temp folder must stay, or null. */
  async function rigStays(dir) {
    const st = await fsp.lstat(dir).catch(() => null);
    if (!st?.isDirectory() || st.isSymbolicLink()) return "it is not a folder of its own";
    const owner = ownerOf(dir); // DAT-22: its age says nothing. Only an owner that is known and gone frees it
    if (!owner) return "it does not say which test run it belongs to";
    return ownerAlive(owner) ? "its test run is still going" : null;
  }
  async function rigRows() {
    const out = [];
    for (const e of await fsp.readdir(tmpDir, { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory() || e.isSymbolicLink() || !RIG_RE.test(e.name)) continue;
      const dir = path.join(tmpDir, e.name); const why = await rigStays(dir);
      out.push({ name: e.name, dir, why, ...(await folderBytes(dir)) });
    }
    return out;
  }

  /** GET /api/storage/worktrees */
  async function preview() {
    const byPath = new Map(); const list = []; const roots = new Set();
    for (const p of projects()) {
      const l = await worktrees.list(p.path, { includeParked: true }).catch(() => null);
      if (!l?.root) continue;
      const rootKey = l.root.toLowerCase(); const again = roots.has(rootKey); roots.add(rootKey); // two projects of one repository share its branches
      const copies = [];
      for (const w of l.worktrees.filter((x) => !x.parked && !byPath.has(path.resolve(x.path).toLowerCase()))) {
        byPath.set(path.resolve(w.path).toLowerCase(), { project: p.name, projectPath: p.path, branch: w.branch });
        if (w.kind === "legacy") continue;
        const a = about(w.workerId);
        copies.push({ label: a.label, status: a.status, branch: w.branch, bytes: (await folderBytes(w.path)).bytes, inUse: inUse({ workerId: w.workerId, path: w.path }), stays: keeper?.whyStays(w.workerId) || null });
      }
      list.push({ id: p.id, name: p.name, location: p.worktreeLocation === "sibling" ? "sibling" : "project", folders: Object.fromEntries(worktrees.placesOf(p.path, l.root).filter((x) => x.kind !== "legacy").map((x) => [x.kind, x.wt])), copies, bytes: copies.reduce((n, c) => n + c.bytes, 0), parked: again ? 0 : l.worktrees.filter((x) => x.parked).length });
    }
    const legacy = await legacyRows(byPath); const rigs = await rigRows();
    for (const [id, x] of plans) if (x.expiresAt <= now()) plans.delete(id);
    const planId = `wplan_${crypto.randomBytes(12).toString("hex")}`; const expiresAt = now() + PLAN_TTL_MS;
    plans.set(planId, { expiresAt, legacy: legacy.filter((x) => x.action === "park").map((x) => ({ workerId: x.workerId, projectPath: byPath.get(x.dir.toLowerCase()).projectPath, dir: x.dir, bytes: x.bytes })), rigs: rigs.filter((r) => !r.why).map((r) => ({ name: r.name, dir: r.dir, bytes: r.bytes })) });
    const sum = (rows) => rows.reduce((n, r) => n + r.bytes, 0); const may = legacy.filter((x) => x.action === "park");
    return {
      planId, expiresAt, projects: list,
      legacy: { folder: legacyRoot, bytes: sum(legacy), parkCount: may.length, parkBytes: sum(may), items: legacy.map(({ dir, ...x }) => (x.action === "report" ? { ...x, folder: dir } : x)) },
      temp: { count: rigs.filter((r) => !r.why).length, bytes: sum(rigs.filter((r) => !r.why)), skipped: rigs.filter((r) => r.why).length },
    };
  }

  function planOf(body) {
    const plan = plans.get(String(body?.planId || ""));
    if (!plan || plan.expiresAt <= now()) throw fail(409, "This preview expired - refresh it and try again", { expired: true });
    if (body?.confirm !== true) throw fail(400, "This needs an explicit confirmation");
    plans.delete(String(body.planId)); // one click, one run
    return plan;
  }

  /** POST /api/storage/worktrees/park-legacy { planId, confirm }: only the user's click ever comes here. */
  async function parkLegacy(body) {
    const plan = planOf(body);
    return lock.run("worktrees-park", async () => {
      const out = { ok: true, parked: 0, freedBytes: 0, stayed: [] };
      for (const x of plan.legacy) {
        const a = about(x.workerId);
        if (a.paused || a.live) { out.stayed.push({ label: a.label, why: "its work is not finished" }); continue; }
        try {
          const r = await worktrees.park(x.projectPath, x.workerId, parkOptions(x.workerId) || {});
          if (r.already) continue; // somebody put it away since the preview: this click freed nothing
          out.parked++; if (!r.left) out.freedBytes += x.bytes;
        } catch (e) { out.stayed.push({ label: a.label, why: String(e?.message || e).slice(0, 400) }); }
      }
      emit("storage", { action: "park_legacy", freedBytes: out.freedBytes });
      return out;
    });
  }

  /** POST /api/storage/worktrees/temp { planId, confirm } */
  async function cleanTemp(body) {
    const plan = planOf(body);
    return lock.run("worktrees-temp", async () => {
      const out = { ok: true, removed: 0, freedBytes: 0, stayed: [] };
      for (const x of plan.rigs) {
        const why = await rigStays(x.dir);
        if (why) { out.stayed.push({ label: x.name, why }); continue; }
        try { await removeTree(x.dir); out.removed++; out.freedBytes += x.bytes; } catch (e) { out.stayed.push({ label: x.name, why: `it could not be deleted (${e?.code || "error"})` }); }
      }
      emit("storage", { action: "clean_test_temp", freedBytes: out.freedBytes });
      return out;
    });
  }
  return { preview, parkLegacy, cleanTemp };
}
