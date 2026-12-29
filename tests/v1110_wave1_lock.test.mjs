// v1.1.10, wave 1B (DAT-20): one server per data folder (#1), and a taken port ends the start cleanly with its own exit code (D1).
// Real servers and real child processes on temporary folders. The desktop half (D1, D2) is tested in src-tauri/src/lib.rs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKUP_DISPOSABLE } from "../server/backup_sync.mjs";
import { DATA_BUSY_TEXT, LOCK_FILE, LOCK_WAIT_MS, acquireDataLock } from "../server/data_lock.mjs";
import { ROOT_FILES, migrateDataLayout } from "../server/data_layout.mjs";
import { startServer } from "../server/index.mjs";
import { tempDir } from "./temp_dirs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LOCKED = { exitCode: 75, code: "EDATABUSY" };
const opts = (dataDir, over = {}) => ({ port: 0, dataDir, homeDir: path.join(path.dirname(dataDir), "home"), swarmStatePath: path.join(path.dirname(dataDir), "swarm.json"), lockWaitMs: 0, discover: async () => ({ at: 1, clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {} }), metricsOptions: { enabled: false }, startScheduler: false, liveSyncOptions: false, workTimerOptions: false, storageHygiene: false, localImageOptions: { allowHostDetect: false }, ...over });
const fresh = () => path.join(tempDir("rsds-lock-"), "data");
const post = (url, p, body) => fetch(url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** The real program in its own process: { child, out(), exit } (exit = its code). */
const children = new Set();
function program(dataDir, port, env = {}) {
  const base = path.dirname(dataDir); const e = { ...process.env, ROYALSWARM_DATA_DIR: dataDir, HM_DATA_DIR: dataDir, APPDATA: path.join(base, "appdata"), USERPROFILE: base, HOME: base, PORT: String(port), ...env };
  for (const k of ["NODE_TEST_CONTEXT", "ROYALSWARM_PARENT_PID", "HIVEMIND_PARENT_PID"]) delete e[k];
  const child = spawn(process.execPath, [path.join(ROOT, "server", "index.mjs")], { cwd: base, env: e, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child); let text = ""; for (const s of [child.stdout, child.stderr]) s.on("data", (d) => { text += d; });
  const exit = new Promise((r) => child.on("exit", (code, signal) => { children.delete(child); r(code ?? signal); }));
  return { child, out: () => text, exit };
}
process.on("exit", () => { for (const c of children) c.kill(); });
async function until(fn, what, ms = 20_000) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 25)); } }
const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => r(port)); }); });

test("#1: a second server on the same folder is refused, however the folder is written, and the first keeps every chat", async () => {
  const dataDir = fresh(); const a = await startServer(opts(dataDir));
  try {
    const names = [dataDir, dataDir + path.sep, path.join(dataDir, "..", "data")];
    const link = path.join(path.dirname(dataDir), "link"); fs.symlinkSync(dataDir, link, "junction"); names.push(link);
    for (const d of names) await assert.rejects(startServer(opts(d)), LOCKED, d);
    const made = await Promise.all(Array.from({ length: 120 }, (_, i) => post(a.url, "/api/threads", { title: `chat ${i}` }).then((r) => r.ok)));
    assert.equal(made.filter(Boolean).length, 120);
    assert.deepEqual(fs.readdirSync(dataDir).filter((n) => n.startsWith(`${LOCK_FILE}-`)), [], "no side files");
  } finally { await a.close(); }
  const b = await startServer(opts(dataDir));
  try { assert.equal(b.store.state.threads.filter((t) => /^chat \d+$/.test(t.title)).length, 120, "closed, started again, all there"); } finally { await b.close(); }
});

test("#1: two folders do not block each other, and the wait ends as soon as the first server is gone", async () => {
  const dataDir = fresh(); const [a, other] = await Promise.all([startServer(opts(dataDir)), startServer(opts(fresh()))]);
  await other.close();
  const waiting = startServer(opts(dataDir, { lockWaitMs: 15_000 })); await new Promise((r) => setTimeout(r, 150)); await a.close();
  await (await waiting).close(); assert.equal(LOCK_WAIT_MS, 15_000);
});

test("#1: a killed server leaves nothing stale; a second program ends with 75 and plain words", async () => {
  const dataDir = fresh(); const [p1, p2] = [await freePort(), await freePort()];
  const first = program(dataDir, p1); await until(() => /listening on/.test(first.out()), "the first server");
  await assert.rejects(acquireDataLock(dataDir, { waitMs: 0 }), LOCKED);
  const second = program(dataDir, p2); const code = await second.exit;
  assert.equal(code, 75, second.out()); assert.ok(second.out().includes(DATA_BUSY_TEXT));
  first.child.kill("SIGKILL"); await first.exit;
  const held = await acquireDataLock(dataDir, { waitMs: 5000 }); held.release(); held.release();
});

test("#1: missing rights or a foreign file is its own error, never 'already running'", async () => {
  const dir = tempDir("rsds-lock-"); fs.writeFileSync(path.join(dir, LOCK_FILE), "these are not our bytes, and there are enough of them ".repeat(40));
  await assert.rejects(acquireDataLock(dir, { waitMs: 0 }), (e) => e.code === "EDATALOCK" && e.exitCode === undefined && e.message.includes(LOCK_FILE));
  const file = path.join(tempDir("rsds-lock-"), "file"); fs.writeFileSync(file, "x"); await assert.rejects(acquireDataLock(file, { waitMs: 0 }), (e) => e.exitCode === undefined);
});

test("#1: a start that fails closes its database and frees the folder", async () => {
  const dataDir = fresh();
  await assert.rejects(startServer(opts(dataDir, { hardwareOptions: { get probe() { throw new Error("broken on purpose"); } } })), /broken on purpose/);
  const s = await startServer(opts(dataDir)); await s.close(); fs.rmSync(dataDir, { recursive: true }); // an open handle would refuse this on Windows
});

test("D1: a taken port gives 77 with everything closed again; the same folder starts right after on another port", async () => {
  const taken = net.createServer(); await new Promise((r) => taken.listen(0, "127.0.0.1", r)); const { port } = taken.address(); const dataDir = fresh();
  try {
    await assert.rejects(startServer(opts(dataDir, { port })), { code: "EADDRINUSE", exitCode: 77 });
    (await acquireDataLock(dataDir, { waitMs: 0 })).release(); fs.renameSync(dataDir, `${dataDir}-moved`); fs.renameSync(`${dataDir}-moved`, dataDir); // nothing holds a file in it
    const p = program(dataDir, port); assert.equal(await p.exit, 77, p.out()); assert.match(p.out(), /EADDRINUSE/);
    const s = await startServer(opts(dataDir)); await s.close();
  } finally { taken.close(); }
});

test("D1: the health answer names the launch id of this start, without a token, and the id opens nothing", async () => {
  const id = "ab".repeat(32); process.env.ROYALSWARM_LAUNCH_ID = id; let s; try { s = await startServer(opts(fresh(), { requireAuth: true })); } finally { delete process.env.ROYALSWARM_LAUNCH_ID; }
  try {
    const r = await (await fetch(`${s.url}/api/health`)).json(); assert.deepEqual([r.ok, r.name, r.launch, r.own], [true, "royal-swarm-desktop-studio", id, undefined]); assert.ok(!JSON.stringify(r).includes(s.accessToken));
    assert.equal((await fetch(`${s.url}/api/state`, { headers: { "x-royalswarm-token": id } })).status, 401);
  } finally { await s.close(); }
  process.env.ROYALSWARM_LAUNCH_ID = "x"; const again = await startServer(opts(fresh())); assert.equal(process.env.ROYALSWARM_LAUNCH_ID, undefined, "no bee inherits it"); await again.close();
  const plain = await startServer(opts(fresh())); try { assert.equal("launch" in (await (await fetch(`${plain.url}/api/health`)).json()), false); } finally { await plain.close(); }
});

test("#1: tidying and backups leave the lock file alone", () => {
  assert.ok(ROOT_FILES.includes(LOCK_FILE) && BACKUP_DISPOSABLE.includes(LOCK_FILE));
  const dir = tempDir("rsds-lock-"); fs.writeFileSync(path.join(dir, LOCK_FILE), ""); migrateDataLayout(dir); assert.ok(fs.existsSync(path.join(dir, LOCK_FILE)));
});
