// v1.3.0 (DAT-22): who a folder in the system's temp folder belongs to, and when it may go.
//
// Two ways to name the owner, and nothing else ever counts. Age and a prefix alone never delete anything: another Royal-Swarm may use it.
//   test roots      rsds-test-* and hmd-v2120-studio-*: an owner file with the process id and its start time
//   the app itself  <prefix><process id>-<random>: the id is in the name, so there is no moment without an owner
// The test runner, the release check, the test rig and the server all use it.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { psHiddenArgs } from "./subprocess.mjs";
import { removeTree, removeTreeSync } from "./tree_remove.mjs";

export const OWNER_FILE = ".rsds-owner.json";
export const TEST_ROOT_PREFIX = "rsds-test-";
export const RIG_PREFIX = "hmd-v2120-studio-";
/** Every prefix the app itself uses for a working folder or file in the temp folder. */
export const RUNTIME_PREFIXES = Object.freeze(["hmd-qa-", "hmd-seed-", "hmd-idx-", "hmd-save-", "hmd-ignore-", "hmd-look-", "hmd-plugin-", "hmd-verify-", "hmd-mcp-", "hmd-prompt-", "hmd-sky-", "hmd-bimp-", "hmd-blind-review-", "hmd-fresh-start-", "hmd-notepad-", "rsds-agy-"]);
const RUNTIME_RE = new RegExp(`^(?:${RUNTIME_PREFIXES.join("|")})(\\d{1,10})-[A-Za-z0-9]+(?:\\.lock)?$`);
const START_SLACK_MS = 5000;

/** The start of an mkdtemp() name that carries this process as its owner. */
export const ownedPrefix = (prefix) => `${prefix}${process.pid}-`;
/** When this process started, as the system counts it. */
export const ownStart = () => Math.round(performance.timeOrigin);

/** Is a process with this id running? An answer that is not a clear no counts as yes. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code !== "ESRCH"; }
}
/** The start time of another running process, or null when the system does not say. Windows gives a used id out again. */
function startOf(pid) {
  if (pid === process.pid) return ownStart();
  if (process.platform !== "win32") return null;
  const r = spawnSync("powershell.exe", psHiddenArgs(["-Command", `[DateTimeOffset]::new((Get-Process -Id ${pid}).StartTime).ToUnixTimeMilliseconds()`]), { encoding: "utf8", windowsHide: true, timeout: 15_000 });
  const at = Number(String(r.stdout || "").trim());
  return r.status === 0 && at > 0 ? at : null;
}
/** Does the owner still run? Only a dead process, or another one that got the same id later, is a no. */
export function ownerAlive(owner, { alive = pidAlive, start = startOf } = {}) {
  if (!alive(owner.pid)) return false;
  const at = start(owner.pid);
  return at === null || Math.abs(at - owner.startedAt) <= START_SLACK_MS;
}
export const writeOwner = (dir) => fs.writeFileSync(path.join(dir, OWNER_FILE), JSON.stringify({ pid: process.pid, startedAt: ownStart() }), { flag: "wx" });
/** The owner a test root names, or null when it names none that can be read. */
export function ownerOf(dir) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(dir, OWNER_FILE), "utf8"));
    return Number.isInteger(o?.pid) && o.pid > 0 && Number.isFinite(o.startedAt) ? { pid: o.pid, startedAt: o.startedAt } : null;
  } catch { return null; }
}
const realDirs = (parent, prefix) => { try { return fs.readdirSync(parent, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink() && e.name.startsWith(prefix)).map((e) => path.join(parent, e.name)); } catch { return []; } };

/** Delete the test roots whose owner file names a process that ended. A root without one is left alone. -> { removed, failed } */
export function sweepTestRoots({ parent = os.tmpdir(), prefixes = [TEST_ROOT_PREFIX, RIG_PREFIX], isAlive = ownerAlive } = {}) {
  const out = { removed: [], failed: [] };
  for (const dir of prefixes.flatMap((p) => realDirs(parent, p))) {
    const owner = ownerOf(dir);
    if (!owner || isAlive(owner)) continue;
    try { removeTreeSync(dir); out.removed.push(dir); } catch (e) { out.failed.push({ dir, error: String(e?.message || e) }); }
  }
  return out;
}

/**
 * The one temp folder of a test run. Everything the run starts inherits it as TEMP and TMP, so whatever a killed test leaves behind goes with
 * it. A run inside another run (release:check starts test:all) uses the outer one. -> { dir, close() }; close() returns an error text or null.
 */
export function openTestTemp({ env = process.env, log = console.error } = {}) {
  const outer = env.RSDS_TEST_TMP; const owner = outer ? ownerOf(outer) : null;
  if (owner && ownerAlive(owner)) return { dir: outer, close: () => null };
  const swept = sweepTestRoots();
  for (const f of swept.failed) log(`test temp: an old folder could not be deleted: ${f.dir} (${f.error})`);
  const before = Object.fromEntries(["RSDS_TEST_TMP", "TEMP", "TMP", "TMPDIR"].map((k) => [k, env[k]]));
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), TEST_ROOT_PREFIX)));
  writeOwner(dir);
  for (const k of Object.keys(before)) env[k] = dir;
  return { dir, close() {
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete env[k]; else env[k] = v; }
    try { removeTreeSync(dir); return null; } catch (e) { const error = `test temp: ${dir} could not be deleted (${e?.message || e}). The next run tries again.`; log(error); return error; }
  } };
}

/** At the start of the app: delete what a Royal-Swarm that ended left in the temp folder. Exact names, real files and folders, dead owners. -> { removed, failed } */
export async function sweepRuntimeTemp({ parent = os.tmpdir(), alive = pidAlive, log = console.warn } = {}) {
  const out = { removed: 0, failed: 0 };
  for (const e of await fs.promises.readdir(parent, { withFileTypes: true }).catch(() => [])) {
    const m = RUNTIME_RE.exec(e.name);
    if (!m || e.isSymbolicLink() || !(e.isDirectory() || e.isFile()) || Number(m[1]) === process.pid || alive(Number(m[1]))) continue;
    try { await removeTree(path.join(parent, e.name)); out.removed++; } catch (err) { out.failed++; log(`temp folder ${e.name} of an ended run could not be deleted: ${err?.code || err?.message || err}`); }
  }
  return out;
}
