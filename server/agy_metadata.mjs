// Antigravity's own notes about its conversations: which ones a person opened in its window, and which ones it started itself.
//
// Owns: reading annotations/<id>.pbtxt and conversation_summaries.db beside a scanned brain/ folder.
// Does NOT own: what a chat is (chat_import.mjs decides), following the archive flag (live_sync.mjs), removing old imports
// (agy_import_cleanup.mjs).
// Data flow: data folder -> private temp copy of the database and its -wal -> five columns -> a map by conversation id.
// Partners: chat_import.mjs, live_sync.mjs, agy_import_cleanup.mjs.
// Rules: V2M-09. The folder always comes from the caller and nothing in it is ever written, locked or opened as a database.
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export const AGY_ANNOTATIONS_DIR = "annotations";
export const AGY_SUMMARIES_DB = "conversation_summaries.db";
export const AGY_CLI_SOURCE = "CORTEX_TRAJECTORY_SOURCE_CLI";
/** A copy younger than this is used again, even when Antigravity wrote in the meantime (a busy scan makes one copy). */
export const AGY_SNAPSHOT_REUSE_MS = 30_000;
/** A failed read is remembered this long, so one scan of many logs does not copy a broken database for each of them. */
const FAILED_REUSE_MS = 5_000;
const COPY_TRIES = 3;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** stat() that keeps "not there" (null) apart from "could not look" (throws). */
async function statOrNull(file) {
  try { return await fsp.stat(file); } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}

/**
 * The annotation Antigravity writes for a conversation of its window. Its presence is the proof, not its content: a file
 * full of NUL bytes left by a crash still counts. Only a missing file is "absent"; a locked one is "unreadable".
 * Returns { state: "present" | "absent" | "unreadable", archived }. Never throws.
 */
export async function readAgyAnnotation(dataRoot, id) {
  if (!ID_RE.test(String(id || ""))) return { state: "unreadable", archived: false };
  try {
    const text = await fsp.readFile(path.join(dataRoot, AGY_ANNOTATIONS_DIR, `${id}.pbtxt`), "utf8");
    // quoted values go first, also one that was cut off (v1.2.1: right behind a backslash too): a title may say archived:true
    const bare = text.replace(/"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)/g, '""');
    return { state: "present", archived: /(?:^|[\s{},;"])archived\s*:\s*true\b/.test(bare) };
  } catch (e) { return { state: e?.code === "ENOENT" ? "absent" : "unreadable", archived: false }; }
}

/** Is there any Antigravity metadata beside the scanned folder? "Could not look" counts as yes, so it never opens the gate. */
export async function hasAgyMetadata(dataRoot) {
  for (const name of [AGY_ANNOTATIONS_DIR, AGY_SUMMARIES_DB]) {
    try { if (await statOrNull(path.join(dataRoot, name))) return true; } catch { return true; }
  }
  return false;
}

/** Size and time of the database and its -wal ("" for a missing -wal), or null when there is no database. */
async function fingerprint(db) {
  const main = await statOrNull(db);
  if (!main) return null;
  const wal = await statOrNull(`${db}-wal`);
  return `${main.size}:${main.mtimeMs}|${wal ? `${wal.size}:${wal.mtimeMs}` : ""}`;
}

const TEMP_PREFIX = "rsds-agy-";
const STALE_TEMP_MS = 3_600_000;
/** Remove our own temp copies a crash left behind more than an hour ago. Best effort: never throws, never looks outside the temp folder. */
export async function sweepAgyTemp({ tmpRoot = os.tmpdir(), now = Date.now() } = {}) {
  try {
    for (const e of await fsp.readdir(tmpRoot, { withFileTypes: true })) {
      if (!e.isDirectory() || !e.name.startsWith(TEMP_PREFIX) || !/^[A-Za-z0-9]{6}$/.test(e.name.slice(TEMP_PREFIX.length))) continue; // the exact shape of mkdtemp()
      const dir = path.join(tmpRoot, e.name);
      try { if (now - (await fsp.stat(dir)).mtimeMs > STALE_TEMP_MS) await fsp.rm(dir, { recursive: true, force: true }); } catch { /* in use or gone */ }
    }
  } catch { /* the next start tries again */ }
}
let swept = null; // once per run of the app

/** Copy the database and its -wal, then read the copy. The -shm is left out on purpose: SQLite builds a new one beside the copy. */
async function readCopy(db) {
  await (swept ||= sweepAgyTemp());
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX));
  let copy = null;
  try {
    const dst = path.join(dir, "summaries.db");
    const before = await fingerprint(db);
    await fsp.copyFile(db, dst);
    if (!before?.endsWith("|")) await fsp.copyFile(`${db}-wal`, `${dst}-wal`);
    if ((await fingerprint(db)) !== before) return null; // written while it was copied
    copy = new DatabaseSync(dst, { readOnly: true });
    const rows = new Map();
    for (const r of copy.prepare("SELECT conversation_id, source, agent_name, parent_conversation_id, nesting_depth FROM conversation_summaries").all())
      rows.set(String(r.conversation_id).toLowerCase(), { source: String(r.source ?? ""), agentName: String(r.agent_name ?? "").trim(), parentId: String(r.parent_conversation_id ?? "").trim(), depth: Number(r.nesting_depth) || 0 });
    return { sig: before, rows };
  } finally {
    try { copy?.close(); } catch { /* the folder is removed next */ }
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

const snapshots = new Map(); // database path -> { at, sig, value }
const loading = new Map(); // database path -> Promise (one copy at a time)

/**
 * Every row of conversation_summaries.db, read from a private copy. Returns { state: "ok" | "absent" | "unreadable", rows }
 * with rows by conversation id. fresh: true always makes a new copy. Never throws: a missing column, a locked file or a
 * database that keeps changing is "unreadable".
 */
export async function readAgySummaries(dataRoot, { fresh = false } = {}) {
  const db = path.join(dataRoot, AGY_SUMMARIES_DB);
  const none = (state) => ({ state, rows: new Map() });
  let sig;
  try { sig = await fingerprint(db); } catch { return none("unreadable"); }
  if (!sig) return none("absent");
  const hit = snapshots.get(db);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (!fresh && hit && (hit.value.state === "ok" ? hit.sig === sig || age < AGY_SNAPSHOT_REUSE_MS : age < FAILED_REUSE_MS)) return hit.value;
  if (!fresh && loading.has(db)) return loading.get(db);
  const job = (async () => {
    let got = null;
    for (let i = 0; i < COPY_TRIES && !got; i++) {
      try { got = await readCopy(db); } catch { got = null; }
    }
    const value = got ? { state: "ok", rows: got.rows } : none("unreadable");
    snapshots.set(db, { at: Date.now(), sig: got?.sig ?? sig, value });
    return value;
  })();
  loading.set(db, job);
  try { return await job; } finally { if (loading.get(db) === job) loading.delete(db); }
}

/** The summary row of one conversation, or null. */
export const agyRowOf = (summaries, id) => summaries.rows.get(String(id || "").toLowerCase()) || null;
/** Started by Antigravity itself: a named agent, a child conversation, or a nested one. (Research workers have depth 0.) */
export const isAgyWorkerRow = (row) => Boolean(row && (row.agentName || row.parentId || row.depth > 0));
/** Started from its command line. */
export const isAgyCliRow = (row) => row?.source === AGY_CLI_SOURCE;
