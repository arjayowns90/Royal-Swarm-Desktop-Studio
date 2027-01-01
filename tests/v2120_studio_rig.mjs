// v2.12.0: the offline Studio rig of the v2120 suites: fake CLIs, real git repositories, a real SQLite database. No test in here.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { StateStore } from "../server/state_store.mjs";
import { createStudioServices } from "../server/studio_services.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";
import { pidAlive, RIG_PREFIX, sweepTestRoots, writeOwner } from "../server/temp_owner.mjs";
import { removeTree } from "../server/tree_remove.mjs";
import { createFileChecks } from "../server/uncommitted_files.mjs";

if (!process.env.RSDS_TEST_TMP) sweepTestRoots({ isAlive: (o) => pidAlive(o.pid) }); // DAT-22: what an ended run left behind; inside a test run its runner does this
const root = fs.mkdtempSync(path.join(os.tmpdir(), RIG_PREFIX));
writeOwner(root);
// DAT-01: nothing in this rig may ever fall back to the live data of whoever runs the tests
process.env.ROYALSWARM_DATA_DIR = path.join(root, "default"); process.env.CLI_SWARM_STATE = path.join(root, "board.json");
const closers = [];
/** DAT-22: a test with files of 60 MB and more deletes them itself, not only the end of the whole suite. */
export const dropAfter = (t, dir) => { t.after(() => removeTree(dir)); return dir; };
/** DAT-22: every closer runs, whatever the one before it did, and a folder that stays behind fails the suite. */
export async function closeAll() {
  const failed = [];
  for (const c of closers.splice(0)) { try { await c(); } catch (e) { failed.push(e); } }
  try { await removeTree(root); } catch (e) { failed.push(new Error(`the temp folder of this suite is still there: ${root} (${e.message})`)); }
  if (failed.length) throw new AggregateError(failed, `the Studio rig could not clean up: ${failed.map((e) => e.message).join("; ")}`);
}
let seq = 0;
const tmp = (tag) => { const d = path.join(root, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
export const write = (dir, rel, text) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
export const has = (dir, rel) => fs.existsSync(path.join(dir, rel));
export const json = (marker, v) => `${marker}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
export async function until(fn, what, ms = 60_000) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 10)); }
}
export async function git(cwd, ...args) {
  const r = await execHiddenAsync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.error}`);
  return r.stdout.trim();
}
export async function makeRepo() {
  const dir = tmp("repo");
  write(dir, "ui/view.txt", "one\ntwo\nthree\n"); write(dir, "core/calc.txt", "calc\n"); write(dir, "check.mjs", 'import fs from "node:fs";\nif (fs.existsSync("ui/bad.txt")) { console.error(`AssertionError: expected 1 to equal 2 at ${process.cwd()}/ui/bad.txt:${process.pid} in ${Date.now()} ms`); process.exit(1); }\n');
  write(dir, "package.json", JSON.stringify({ name: "demo", scripts: { test: "node check.mjs" } }));
  await git(dir, "init", "-q", "-b", "main");
  for (const [k, v] of [["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["user.name", "Test Bee"], ["user.email", "bee@example.invalid"], ["core.hooksPath", path.join(dir, ".no-hooks")]]) await git(dir, "config", k, v);
  await git(dir, "add", "-A"); await git(dir, "commit", "-q", "-m", "initial");
  return dir;
}

const seat = (id, o = {}) => ({ id, label: id, cli: id, runner: id, model: `${id}-m`, effort: "medium", tier: "flagship", quotaGroup: id, capabilities: ["code", "fix", "test", "review", "read_heavy", "summarize"], defaultPrio: "normal", available: true, ...o });
const PROVIDERS = () => ({
  fable: seat("fable", { cli: "claude", runner: "claude", quotaGroup: "claude", capabilities: ["queen", "plan", "review"], queenOnly: true }),
  claude: seat("claude"), codex: seat("codex", { readOnlyShell: true }), // v1.1.4 (WRK-41): like the real catalog
  gemini: seat("gemini", { cli: "agy", runner: "agy", capabilities: ["code", "review", "read_heavy", "summarize"] }),
});
const stateWith = ({ order = ["claude", "codex", "gemini"], priorities = {}, enabled = {} } = {}) => buildRouterState({ providers: PROVIDERS(), telemetry: {}, priorities, enabled, order, protocol: "full_tilt", safety: {}, claudeActive: 0 });
const kindOf = (o) => (/You review finished work of somebody else/.test(o.prompt) ? "blind" : /You are a fresh pair of eyes/.test(o.prompt) ? "investigate" : /## Studio job finished/.test(o.prompt) ? "queen_review" : /## Now: plan the work/.test(o.prompt) ? "plan" : /## Now: review/.test(o.prompt) ? "lead_review" : /You are a worker of the/.test(o.prompt) ? "worker" : "queen");
const deptOf = (o) => /(?:Lead of (?:the )?|worker of the )"([^"]+)"/.exec(o.prompt)?.[1] || null;
/** The "## Task" text of a worker prompt, e.g. "A". */
const taskOf = (o) => /## Task\n(.*)/.exec(o.prompt)?.[1] || null;
export const QUOTA = { ok: false, text: "", error: "RESOURCE_EXHAUSTED: Individual quota reached. Resets in 30m44s" };

function fakeRunners(script) {
  const live = new Map(); const log = []; let n = 0;
  return {
    log, live,
    startRun(o) {
      const runId = `run_${++n}`; const kind = kindOf(o); let end; const stopped = new Promise((r) => { end = r; });
      const rec = { runId, kind, dept: deptOf(o), task: taskOf(o), provider: o.provider.id, o }; log.push(rec); live.set(runId, { end });
      const answer = new Promise((r) => setTimeout(r, 5)).then(() => (live.has(runId) ? script(kind, o, rec) : ""))
        .then((t) => (typeof t === "string" ? { ok: true, text: t, steps: [] } : { ok: true, steps: [], text: "", ...t }), (e) => ({ ok: false, text: "", steps: [], error: e.message }));
      return { runId, pid: 0, promise: Promise.race([answer, stopped]).then((r) => { live.delete(runId); return r; }) };
    },
    stopRun: async (id) => { live.get(id)?.end({ ok: false, stopped: true, text: "", steps: [], error: "stopped" }); return { ok: true, confirmed: true }; },
    killAll: async () => { for (const id of [...live.keys()]) live.get(id)?.end({ ok: false, stopped: true, text: "", steps: [], error: "killed" }); return []; },
    listRuns: () => [...live.keys()].map((runId) => ({ runId })),
  };
}
export const T = (task, extra = {}) => ({ name: task, task, taskType: "code", needs: [], ...extra });
/** to: departments the Queen briefs; plans: { dept: tasks }; worker(o, rec) edits o.cwd. */
export const script = ({ to = ["UI"], plans = {}, worker = null, quota = () => false, over = {} } = {}) => async (kind, o, rec) => {
  if (kind !== "queen" && kind !== "queen_review" && quota(rec)) return QUOTA;
  const r = over[kind] ? await over[kind](o, rec) : undefined; if (r !== undefined) return r;
  if (kind === "queen") return `REPLY_TO_USER:\nOn it.\n\n${json("DEPT_DISPATCH", { departments: to.map((d) => (typeof d === "string" ? { dept: d, brief: `Do ${d}` } : d)) })}`;
  if (kind === "plan") return json("DEPT_DISPATCH", { tasks: plans[rec.dept] || [T(`Improve ${rec.dept}`)] });
  if (kind === "worker") { const w = worker ? await worker(o, rec) : undefined; if (w !== undefined) return w; write(o.cwd, `${rec.dept.toLowerCase()}/${rec.task.replace(/\W+/g, "_")}.txt`, `${rec.task}\n`); return "done"; }
  if (kind === "blind") return '{"verdict": "pass", "findings": []}';
  if (kind === "investigate") return "The real cause is ui/view.txt:2.";
  if (kind === "lead_review") return json("DEPT_REPORT", { status: "done", summary: `${rec.dept} is finished` });
  return "REPLY_TO_USER:\nDone.";
};
export async function makeHive({ run, workspace = "isolated_worktrees", protocol = "full_tilt", slots = 6, depts = ["UI", "Core"], router = {}, orchOptions = {}, studio = {}, waitMs, telemetry = { providers: {} } }) {
  const dataDir = tmp("data"); const dir = await makeRepo();
  const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" });
  store.setProtocol(protocol); store.updateSettings({ safety: { maxParallelWorkers: slots }, specialtyRouting: false }); // these tests are about the quota order; tests/v280_* covers specialties
  const project = store.addProject({ name: "Demo", path: dir }); store.updateProject(project.id, { studio: { enabled: true, workspace, ...studio } });
  const thread = store.addThread({ title: "Chat", projectId: project.id });
  const runners = fakeRunners(run); const worktrees = createWorktreeManager({ dataDir }); let orch = null; const events = []; const fileChecks = createFileChecks({ worktrees, emit: (type, data) => events.push({ type, ...data }), ...(waitMs ? { waitMs } : {}) });
  const getRouterState = async () => stateWith(router);
  let hive = null;
  const boot = () => {
    hive = createStudioServices({ store, dataDir, orchestrator: () => orch, runners, worktrees, fileChecks, emit: () => {}, getRouterState, getTelemetry: async () => telemetry });
    orch = new Orchestrator({ store, getRouterState, runners, emit: () => {}, worktrees, fileChecks, studio: hive.studio, jobRegistry: { ...hive.registry, stopAll: hive.stopAll, activeCount: hive.activeCount }, launchStaggerMs: 0, ...orchOptions });
    orch.launchStaggerMs = 0;
  };
  boot();
  const ids = {}; for (const name of depts) ids[name] = hive.studio.createDept({ projectId: project.id, name, owns: [name.toLowerCase()], icon: "🎨" }).id;
  closers.push(() => fileChecks.closeAll(), () => hive.close(), () => hive.stopAll("shutdown"), () => hive.keeper.settled(), async () => { await Promise.allSettled([...orch.parking]); }, () => store.close?.()); // one closer each
  const h = {
    store, dir, dataDir, runners, get hive() { return hive; }, get studio() { return hive.studio; }, get orch() { return orch; }, worktrees, fileChecks, events, ids, pid: project.id, tid: thread.id, rows: () => store.studioStore,
    /** v1.1.4: the app starts again on the same saved data: nothing that only lived in memory is left. */
    async restart() { const old = hive; await old.stopAll("shutdown"); old.close(); boot(); },
    job: () => until(() => hive.studio.jobs(project.id)[0], "a Studio job"),
    async go() { await orch.handleMessage(thread.id, "go"); return h.job(); },
    async finish(status = "ready") { const j = await h.job(); await hive.studio.whenDone(j.id); const now = hive.studio.job(j.id); assert.equal(now.status, status, now.reason || ""); return now; },
    messages: () => store.getMessages(thread.id), cards: () => store.getMessages(thread.id).filter((m) => m.meta?.questions?.action), spent: (id) => store.studioStore.getJob(id || hive.studio.jobs(project.id)[0].id).spent,
    click: (card, label) => orch.respondQuestions(thread.id, card.id, { answers: [{ selected: [label] }] }),
    tasks: (tier = 3) => h.rows().listTasks(hive.studio.jobs(project.id)[0].id).filter((t) => t.tier === tier),
    of: (kind) => runners.log.filter((r) => r.kind === kind),
    active: () => hive.studio.summary(project.id).activeJob,
    show: (rel, ref) => git(dir, "show", `${ref}:${rel}`),
    branches: async () => (await git(dir, "branch", "--list", "hmd/*", "--format=%(refname:short)")).split("\n").filter(Boolean),
  };
  return h;
}
