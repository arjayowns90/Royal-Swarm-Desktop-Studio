// One-time cleanup: Antigravity workers that an earlier version imported as if they were chats.
//
// Owns: deciding which old imports go, which move to Archived and which stay, and doing it once.
// Does NOT own: what counts as a chat today (chat_import.mjs), deleting a thread and what belongs to it
// (StateStore.deleteThreads), backups (StateStore.writeCleanupBackup).
// Data flow: untouched imports -> fresh evidence from disk -> a whole plan -> verified backup -> archive flags -> deletes in small groups.
// Partners: index.mjs (runs it after the startup imports), agy_metadata.mjs, chat_import.mjs, state_store.mjs.
// Rules: V2M-09. Two separate proofs for a delete, a backup before the first change, and only copies: the CLI logs stay.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agyRowOf, isAgyWorkerRow, readAgyAnnotation, readAgySummaries } from "./agy_metadata.mjs";
import { antigravityTranscript, findChatFiles, idOf, importRootLists, isTransientFsError, readClaudeOpening, readHead } from "./chat_import.mjs";
import { STALE_WORKER_STATUSES } from "./state_store.mjs";

/** state key: { at, removed, archived, kept, backup } once the cleanup finished. */
export const AGY_CLEAN_KEY = "agyImportCleanV1";
/** state key while it is unfinished: chats it already archived, so one the user takes back out is not archived again. */
export const AGY_CLEAN_ARCHIVED_KEY = "agyImportCleanV1Archived";
/** Chats deleted per save. Every save writes the whole state, so one each took half a minute on a 70 MB database. */
const REMOVE_GROUP = 20;
const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

/** An import exactly as it came in: never continued, pinned, renamed, filed, archived or set up, and no bee works on it. */
function isUnclaimed(store, t) {
  return Boolean(t) && /^(?:antigravity|claude):./.test(String(t.importedKey || "")) && store.isUntouchedImport(t)
    && !t.pinned && !t.titleCustomized && !t.projectId && !t.archived && !t.directModel && !store.state.settings?.threadBackgrounds?.[t.id]
    && !(store.state.workers || []).some((w) => w?.threadId === t.id && STALE_WORKER_STATUSES.includes(w.status));
}

/** "remove" | "archive" | "active" | "keep" | "unresolved" for one Antigravity log. */
async function judgeAntigravity(root, id, summariesOf) {
  const file = antigravityTranscript(root, id);
  if (!file) return "keep";
  try { if (!(await readHead(file, 4096, { throwTransient: true })).trim()) return "keep"; } catch { return "unresolved"; }
  const dataRoot = path.dirname(root);
  const note = await readAgyAnnotation(dataRoot, id);
  if (note.state === "unreadable") return "unresolved";
  if (note.state === "present" && !note.archived) return "active";
  const summaries = await summariesOf(dataRoot);
  if (summaries.state === "unreadable") return "unresolved";
  const worker = isAgyWorkerRow(agyRowOf(summaries, id));
  if (note.state === "present") return worker ? "keep" : "archive";
  return worker ? "remove" : "keep"; // both proofs: no annotation AND a worker row
}

/** "remove" | "keep" | "unresolved" for one Claude log. */
async function judgeClaude(file) {
  try {
    const o = await readClaudeOpening(file);
    // both proofs in the record that opens the log: a chat that was continued by the SDK later is still a chat
    return /^sdk/i.test(o.entrypoint || "") && o.turnOrigin === "sdk" && o.turns === 0 ? "remove" : "keep";
  } catch (e) { return isTransientFsError(e) ? "unresolved" : "keep"; }
}

/** Read-only: what would happen to every unclaimed import. Returns { remove, archive, active, keep, unresolved } (thread ids). */
async function buildPlan(store, { homeDir, shouldStop }) {
  const plan = { remove: [], archive: [], active: [], keep: [], unresolved: [] };
  const roots = importRootLists(homeDir, store.getChatImportDirs());
  const done = new Set(store.state[AGY_CLEAN_ARCHIVED_KEY] || []);
  const memo = new Map(); // one fresh copy of each summaries database per run
  const summariesOf = (dir) => { if (!memo.has(dir)) memo.set(dir, readAgySummaries(dir, { fresh: true })); return memo.get(dir); };
  let claudeLogs = null;
  for (const t of store.state.threads.filter((x) => isUnclaimed(store, x))) {
    if (shouldStop()) return null;
    const at = t.importedKey.indexOf(":");
    const id = t.importedKey.slice(at + 1);
    const verdicts = new Set();
    if (t.importedKey.slice(0, at) === "antigravity") {
      for (const r of roots.antigravity) if (antigravityTranscript(r, id)) verdicts.add(await judgeAntigravity(r, id, summariesOf));
    } else {
      claudeLogs ||= roots.claude.flatMap((r) => findChatFiles("claude", r));
      for (const c of claudeLogs) if (idOf(c) === id) verdicts.add(await judgeClaude(c.file));
    }
    // no log left, or two copies of it that disagree: the thread stays
    let verdict = verdicts.has("unresolved") ? "unresolved" : verdicts.size === 1 ? [...verdicts][0] : "keep";
    if (verdict === "archive" && done.has(t.id)) verdict = "keep";
    plan[verdict].push(t.id);
    await yieldToLoop();
  }
  return plan;
}

/**
 * Run the cleanup once. Returns null when there is nothing to do, else { status, plan, removed, archived, backup, ... }:
 *   "dry-run"    the plan only, nothing written
 *   "done"       finished, never runs again
 *   "incomplete" stopped, or something could not be read: the next start goes on with fresh evidence and a new backup
 *   "failed"     no backup or a failed save: the next start tries again
 */
export async function runAgyImportCleanup({ store, homeDir = os.homedir(), dryRun = false, shouldStop = () => false } = {}) {
  if (store.state[AGY_CLEAN_KEY] || shouldStop()) return null;
  if (process.env.NODE_TEST_CONTEXT && homeDir === os.homedir()) return null; // tests never read the host's real CLI files
  if (!store.state.threads.some((t) => isUnclaimed(store, t))) {
    if (!dryRun) store.state[AGY_CLEAN_KEY] = { at: Date.now(), removed: 0, archived: 0, kept: 0, backup: null }; // kept by the next save
    return null;
  }
  const plan = await buildPlan(store, { homeDir, shouldStop });
  if (!plan) return { status: "incomplete", plan: null, removed: 0, archived: 0, backup: null };
  const out = { status: "dry-run", plan, removed: 0, archived: 0, backup: null, maxPauseMs: 0, removeMs: 0 };
  if (dryRun) return out;
  if (shouldStop()) return { ...out, status: "incomplete" };
  const state = store.state;
  const still = (id) => { const t = store.getThread(id); return isUnclaimed(store, t) ? t : null; };
  try {
    if (plan.remove.length || plan.archive.length) {
      const dest = store.cleanupBackupPath(`agy-import-v1-${Date.now()}`); // its own name: an existing file is never written again
      store.writeCleanupBackup(dest);
      if (!fs.existsSync(dest)) throw new Error("the backup was not written");
      out.backup = path.basename(dest);
    }
    const moved = [];
    let marked = 0;
    for (const id of plan.active) if (still(id) && store.applySourceArchived(id, false)) marked++;
    for (const id of plan.archive) {
      const t = still(id);
      if (!t) continue;
      moved.push([t, t.archived, t.sourceArchived]);
      t.archived = true;
      t.sourceArchived = true;
    }
    const before = state[AGY_CLEAN_ARCHIVED_KEY];
    if (moved.length) state[AGY_CLEAN_ARCHIVED_KEY] = [...(before || []), ...moved.map(([t]) => t.id)];
    if (moved.length || marked) {
      try { store.save(); } catch (e) {
        for (const [t, archived, sourceArchived] of moved) Object.assign(t, { archived, sourceArchived });
        if (before) state[AGY_CLEAN_ARCHIVED_KEY] = before; else delete state[AGY_CLEAN_ARCHIVED_KEY];
        throw e;
      }
    }
    for (const [t] of moved) store.emit("thread", t);
    out.archived = moved.length;
    for (let i = 0; i < plan.remove.length; i += REMOVE_GROUP) {
      await yieldToLoop();
      if (shouldStop()) return { ...out, status: "incomplete" };
      const group = plan.remove.slice(i, i + REMOVE_GROUP).filter(still); // not one the user picked up in the meantime
      const t0 = performance.now();
      if (group.length) store.deleteThreads(group);
      const ms = performance.now() - t0;
      out.removed += group.length;
      out.removeMs += ms;
      out.maxPauseMs = Math.max(out.maxPauseMs, ms);
    }
    if (plan.unresolved.length) return { ...out, status: "incomplete" };
    const progress = state[AGY_CLEAN_ARCHIVED_KEY];
    state[AGY_CLEAN_KEY] = { at: Date.now(), removed: out.removed, archived: out.archived, kept: plan.active.length + plan.keep.length, backup: out.backup };
    delete state[AGY_CLEAN_ARCHIVED_KEY];
    try { store.save(); } catch (e) {
      delete state[AGY_CLEAN_KEY];
      if (progress) state[AGY_CLEAN_ARCHIVED_KEY] = progress;
      throw e;
    }
    return { ...out, status: "done" };
  } catch (e) {
    console.warn(`old Antigravity imports not cleaned up, tried again on the next start (${e?.code || e?.name || "error"})`);
    return { ...out, status: "failed" };
  }
}
