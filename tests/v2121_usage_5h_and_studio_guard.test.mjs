// v2.12.1: (1) no 5-hour bar for a plan without a 5-hour limit (TEL-01), (2) Queen Bee cannot start plain writing bees around
// Hive Studio (HST-16), (3) a finished Studio job that waits for Merge / Keep stays visible in every chat of its project, also
// after compaction and Fresh Start (HST-13). Synthetic data, fake CLIs and temp folders only.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createQuotaGate } from "../server/cycle_engine.mjs";
import { parseOauthUsage } from "../server/claude_oauth_usage.mjs";
import { readableCacheFile } from "../server/data_layout.mjs";
import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { buildRouterState, pickForTask } from "../server/router.mjs";
import * as realRunners from "../server/runners.mjs";
import { StateStore } from "../server/state_store.mjs";
import { createStudioServices } from "../server/studio_services.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";
import { USAGE_CACHE_FILE, buildTelemetry, createTelemetry, loadUsageCache, readClaudeRateLimits, saveUsageCache, updateUsageCache } from "../server/telemetry.mjs";
import { studioChatCards } from "../web/hill_card.js";
import { createUsage, minimalTrackHtml, usageRows } from "../web/usage_chart.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2121-guard-"));
const closers = [];
after(async () => {
  for (const c of closers) { try { await c(); } catch { /* already closed */ } }
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* a slow antivirus may still hold a file */ }
});
let seq = 0;
const tmp = (tag) => { const d = path.join(root, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ==================================================================================================== Fix 3: usage
const MIN = 60_000; const HOUR = 60 * MIN; const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-20T12:00:00Z"); const sec = (ms) => Math.floor(ms / 1000);
const SEATS = { claude: { label: "Opus", tier: "flagship", available: true }, fable: { label: "Fable", tier: "flagship", available: true }, codex: { label: "Codex", tier: "flagship", available: true } };
/** What was found in the cache file: a 5h value whose window ended 16 days ago, and no word that the limit is gone. */
const GHOST = { source: "claude-oauth", weeklyPct: 40, weeklyResetsAt: T0 + 3 * DAY, weeklyAt: T0 - HOUR, weeklySource: "claude-oauth", weeklyLiveAt: T0 - HOUR,
  fiveHPct: 86, fiveHResetsAt: T0 - 16 * DAY, fiveHAt: T0 - 16 * DAY - HOUR, fiveHSource: "claude-oauth", fiveHLiveAt: T0 - 16 * DAY - HOUR, fiveHAbsentAt: 0, at: T0 - HOUR };
const weeklyFile = (model, pct, at = T0) => ({ at: sec(at), model, rate_limits: { seven_day: { used_percentage: pct, resets_at: sec(T0 + 3 * DAY) } } });

function rig({ cached = null, files = {}, oauth = null } = {}) {
  const dir = tmp("usage"); const clock = { now: T0 }; const net = { oauth };
  const at = (n) => path.join(dir, n);
  for (const [n, v] of Object.entries(files)) fs.writeFileSync(at(`${n}.json`), JSON.stringify(v));
  const usageCache = at(USAGE_CACHE_FILE);
  if (cached) saveUsageCache(usageCache, { providers: cached, meta: {} }, T0);
  const creds = at("creds.json"); fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: "test-token", expiresAt: T0 + 30 * DAY } }));
  const tel = createTelemetry({
    getProviders: async () => SEATS, getAgyPath: () => null, agyRunner: async () => ({ ok: false, error: "none" }), now: () => clock.now,
    paths: { claudeRl: at("claude.json"), fableRl: at("fable.json"), codexRl: at("codex.json"), codexSessions: at("none"), ownClaudeRl: at("own-claude.json"), ownFableRl: at("own-fable.json"), usageCache },
    oauthUsage: { credsPath: creds, fetchImpl: async () => (net.oauth ? { ok: true, status: 200, json: async () => net.oauth } : { ok: false, status: 503, json: async () => ({}) }) },
  });
  return { tel, clock, net, dir, cache: () => loadUsageCache(usageCache).providers, async read(dt = 0) { clock.now += dt; return (await tel.get({ force: true })).providers; } };
}
const ULTRA = { seven_day: { utilization: 41, resets_at: new Date(T0 + 3 * DAY).toISOString() }, seven_day_fable: { utilization: 22, resets_at: new Date(T0 + 3 * DAY).toISOString() } };
const five = (r) => [r.fiveHPct, r.fiveHResetsAt, r.fiveHAbsent];

describe("a plan without a 5-hour limit (TEL-01)", () => {
  test("the live answer without five_hour says so for both Claude seats; one that cannot be read says nothing", () => {
    for (const body of [ULTRA, { ...ULTRA, five_hour: null }]) {
      const r = parseOauthUsage(body, T0);
      for (const seat of ["claude", "fable"]) assert.deepEqual([r[seat].fiveHPct, r[seat].fiveHResetsAt, r[seat].fiveHAbsentAt], [null, null, T0], seat);
    }
    assert.equal(parseOauthUsage({ ...ULTRA, five_hour: { utilization: 0, resets_at: null } }, T0).claude.fiveHAbsentAt, 0, "an idle window is still a window");
    assert.equal(parseOauthUsage({ ...ULTRA, five_hour: { usage: "?" } }, T0).claude.fiveHAbsentAt, 0);
    assert.equal(parseOauthUsage({ ...ULTRA, limits: [{ kind: "session", group: "session", percent: 9 }] }, T0).claude.fiveHPct, 9, "the newer list counts too");
  });

  test("only a clean weekly-only answer means no 5h limit: a broken, renamed or scoped 5h entry says nothing", () => {
    const at = (extra) => { const r = parseOauthUsage({ ...ULTRA, ...extra }, T0); return [r.claude.fiveHAbsentAt, r.fable.fiveHAbsentAt]; };
    assert.deepEqual(at({ limits: [{ kind: "weekly", group: "weekly", percent: 41 }] }), [T0, T0], "weekly entries are no trace of a 5h window");
    for (const five_hour of [false, 0, "", {}, [], "soon", { utilization: null }]) assert.deepEqual(at({ five_hour }), [0, 0], JSON.stringify(five_hour));
    for (const key of ["five_hour_fable", "fiveHour", "5h", "session"]) assert.deepEqual(at({ [key]: { note: "?" } }), [0, 0], key);
    for (const entry of [{ kind: "session", group: "session", scope: { model: { display_name: "Fable" } }, percent: 9 }, { kind: "rolling_5h" }, { group: "five_hour", percent: null }])
      assert.deepEqual(at({ limits: [entry] }), [0, 0], JSON.stringify(entry));
    for (const seven_day of [undefined, null, false, {}]) assert.equal(parseOauthUsage({ ...ULTRA, seven_day }, T0)?.claude?.fiveHAbsentAt || 0, 0, "without a readable weekly value the answer is not a weekly-only plan");
    const f = path.join(tmp("bad"), "claude.json"); const file = (five_hour) => { const j = weeklyFile("", 33); j.rate_limits.five_hour = five_hour; fs.writeFileSync(f, JSON.stringify(j)); return readClaudeRateLimits(f).fiveHAbsentAt; };
    assert.equal(file(null), T0); for (const v of [false, 0, "", {}]) assert.equal(file(v), 0, `file: ${JSON.stringify(v)}`);
  });

  test("a rate-limit file with seven_day only says so too, with its own time", () => {
    const d = tmp("file"); const f = path.join(d, "claude.json");
    fs.writeFileSync(f, JSON.stringify(weeklyFile("", 33))); const r = readClaudeRateLimits(f);
    assert.deepEqual([r.weeklyPct, r.fiveHPct, r.fiveHResetsAt, r.fiveHAbsentAt], [33, null, null, T0]);
    fs.writeFileSync(f, JSON.stringify({ at: sec(T0), rate_limits: { five_hour: { used_percentage: 5 } } })); assert.equal(readClaudeRateLimits(f).fiveHAbsentAt, 0);
  });

  for (const [name, opts] of [["claude-oauth", { oauth: ULTRA }], ["claude-cli files", { files: { claude: weeklyFile("", 41), fable: weeklyFile("claude-fable-5-2", 22) } }]])
    test(`${name}: the 16-day-old 86 % is gone from the snapshot and from the cache file, and stays gone`, async () => {
      const r = rig({ cached: { claude: GHOST, fable: GHOST }, ...opts });
      for (const seat of ["claude", "fable"]) assert.equal(r.tel.peek().providers[seat].fiveHPct, null, `${seat}: not even before the first read`);
      for (let i = 0; i < 2; i++) {
        const p = await r.read(i * MIN);
        for (const seat of ["claude", "fable"]) {
          assert.deepEqual(five(p[seat]), [null, null, true], seat); assert.ok(p[seat].weeklyPct > 0);
          const saved = r.cache()[seat]; assert.deepEqual([saved.fiveHPct, saved.fiveHResetsAt], [null, null]); assert.ok(saved.fiveHAbsentAt >= T0);
        }
        assert.deepEqual(usageRows(Object.entries(p).map(([id, usage]) => ({ id, usage })), "5h", r.clock.now), []);
        r.net.oauth = null; // the endpoint goes down: the cache must not bring it back
      }
    });

  test("a cached 5h value is dropped once its window is over, or once the provider said later that there is none", () => {
    const show = (o) => buildTelemetry({ providers: { claude: SEATS.claude }, readings: {}, nowMs: T0, cache: { claude: { ...GHOST, ...o } } }).providers.claude;
    assert.deepEqual([show({}).fiveHPct, show({ fiveHResetsAt: T0 }).fiveHPct], [null, null]);
    const running = { fiveHResetsAt: T0 + HOUR, fiveHAt: T0 - HOUR, fiveHLiveAt: T0 - HOUR };
    assert.equal(show(running).fiveHPct, 86, "a window that still runs stays");
    assert.deepEqual(five(show({ ...running, fiveHAbsentAt: T0 - MIN })), [null, null, true]);
    assert.equal(show({}).weeklyPct, 40, "the weekly bar is untouched");
  });

  test("a 5h value without any time is dropped when the cache is read; an entry with nothing left in it leaves the file", async () => {
    const undated = { ...GHOST, fiveHResetsAt: null, fiveHAt: 0, fiveHLiveAt: 0 }; const only = { ...GHOST, weeklyPct: null, weeklyResetsAt: null, weeklyAt: 0 };
    const r = rig({ cached: { claude: undated, fable: { ...undated, weeklyPct: null }, codex: only } });
    assert.deepEqual([r.cache().claude.fiveHPct, r.cache().claude.weeklyPct, r.cache().fable], [null, 40, undefined]);
    assert.equal(r.cache().codex.fiveHPct, 86, "it has a time, so it is read");
    const c = { providers: { codex: { ...only }, claude: { ...only, fiveHResetsAt: T0 + HOUR, fiveHAt: T0 - HOUR } }, meta: { codex: { label: "Codex" }, claude: { label: "Opus" } } };
    const read = { source: "codex-sessions", at: T0, weeklyPct: null, fiveHPct: null };
    assert.equal(updateUsageCache(c, { codex: read, claude: { ...read, source: "claude-cli" } }, SEATS, T0), true);
    assert.deepEqual([Object.keys(c.providers), Object.keys(c.meta)], [["claude"], ["claude"]], "the ended one is gone, the running one stays"); assert.equal(c.providers.claude.fiveHPct, 86);
  });

  test("a file that still names a 5h window which is over shows no bar, also right after a start", async () => {
    const old = weeklyFile("", 41, T0 - DAY); old.rate_limits.five_hour = { used_percentage: 86, resets_at: sec(T0 - DAY + HOUR) };
    const p = (await rig({ files: { claude: old } }).read()).claude; assert.equal(p.fiveHPct, null); assert.equal(p.weeklyPct, 41);
    assert.deepEqual(usageRows([{ id: "claude", usage: p }], "5h", T0), []);
  });

  test("the usage cache is still read at its old place when it could not be moved", async () => {
    const dir = tmp("oldplace"); const run = { ...GHOST, fiveHPct: null, fiveHResetsAt: null, fiveHAt: 0 }; saveUsageCache(path.join(dir, USAGE_CACHE_FILE), { providers: { claude: run }, meta: {} }, T0);
    const none = path.join(dir, "none.json"); const paths = { claudeRl: none, fableRl: none, codexRl: none, codexSessions: none, ownClaudeRl: none, ownFableRl: none, usageCache: path.join(dir, "cache", USAGE_CACHE_FILE), usageCacheRead: readableCacheFile(dir, USAGE_CACHE_FILE) };
    const tel = createTelemetry({ getProviders: async () => SEATS, getAgyPath: () => null, agyRunner: async () => ({ ok: false }), now: () => T0, paths, oauthUsage: { credsPath: none, fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }) } });
    assert.equal((await tel.get({ force: true })).providers.claude.weeklyPct, 40);
  });

  test("a weekly-only CLI event never hides a 5h window that still runs; the live answer does", async () => {
    const run = { ...GHOST, fiveHResetsAt: T0 + 2 * HOUR, fiveHAt: T0 - HOUR, fiveHLiveAt: T0 - HOUR };
    const files = { claude: weeklyFile("", 41), fable: weeklyFile("claude-fable-5-2", 22) };
    const r = rig({ cached: { claude: run, fable: run }, files });
    assert.equal((await r.read()).claude.fiveHPct, 86, "Claude's own events often name one window only");
    r.net.oauth = ULTRA; assert.deepEqual(five((await r.read(2 * MIN)).claude), [null, null, true]);
    const later = rig({ cached: { claude: run, fable: run }, files }); assert.deepEqual(five((await later.read(2 * HOUR + MIN)).claude), [null, null, true], "and it goes when that window ends");
  });

  test("routing: no 5h limit means no 85 % worker cap, and only the live answer lets autonomous work run on the weekly limit alone", async () => {
    const pick = (telemetry) => pickForTask("code", buildRouterState({ providers: { claude: { id: "claude", label: "Claude", cli: "claude", runner: "claude", model: "claude-opus-5-6", tier: "flagship", quotaGroup: "claude", capabilities: ["code"], available: true } }, telemetry, priorities: {}, enabled: {}, order: ["claude"], protocol: "full_tilt", safety: {}, claudeActive: 0 }));
    const live = rig({ cached: { claude: GHOST, fable: GHOST }, oauth: ULTRA }); const p = await live.read();
    assert.equal(pick(p).provider?.id, "claude");
    assert.notEqual(pick({ ...p, claude: { ...p.claude, fiveHPct: 86, fiveHResetsAt: T0 + HOUR } }).provider?.id, "claude", "a real 86 % still caps workers");
    const gate = (row) => createQuotaGate({ getUsage: async () => row, pools: ["claude"], now: () => T0 }).check();
    assert.equal((await gate(p.claude)).allowed, true);
    const file = (await rig({ files: { claude: weeklyFile("", 41) } }).read()).claude; assert.equal(file.fiveHAbsent, true);
    assert.equal((await gate(file)).reason, "telemetry_unavailable", "a file that merely lacks the window is not the provider's word");
  });
});

describe("usage charts draw a row only for a limit that exists", () => {
  const H7 = { weeklyPct: 40, weeklyResetsAt: Date.now() + DAY };
  const list = [{ id: "codex", usage: { ...H7, fiveHPct: null, fiveHAbsent: true } }, { id: "claude", usage: { ...H7, fiveHPct: null } }, { id: "gemini", usage: { ...H7, fiveHPct: 0 } }, { id: "gclaude", usage: { weeklyPct: null, fiveHPct: 30, fiveHResetsAt: Date.now() + HOUR } },
    { id: "fable", usage: { ...H7, fiveHPct: 86, fiveHResetsAt: Date.now() - DAY } }, { id: "old", usage: { ...H7, fiveHPct: 0, fiveHResetPassed: true } }, { id: "none", usage: null }];
  const ids = (win) => usageRows(list, win).map((p) => p.id);
  test("7d: weekly limits only; 5h: running or idle 5-hour limits only", () => {
    assert.deepEqual(ids("7d"), ["codex", "claude", "gemini", "fable", "old"]);
    assert.deepEqual(ids("5h"), ["gemini", "gclaude"], "an idle 0 % window is a real one");
    assert.deepEqual(ids(), ["codex", "claude", "gemini", "gclaude", "fable", "old"], "chips: any limit");
  });

  /** The panel's elements, just enough for createUsage(). */
  function panel(rows) {
    const el = (id) => ({ id, innerHTML: "", textContent: "", hidden: true, dataset: {}, style: { setProperty() {} }, classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, setAttribute() {}, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] });
    const parts = new Map(); const part = (sel) => { if (!parts.has(sel)) parts.set(sel, el(sel)); return parts.get(sel); };
    part("#uToggle").querySelector = (sel) => part(`toggle ${sel}`);
    const rootEl = { ...el("root"), querySelector: part, contains: () => true, closest: () => null };
    const u = createUsage(rootEl, { getProviders: () => rows, color: () => "#fff", shortName: (id) => id, longName: (id) => id, storage: null });
    u.render(); return part;
  }
  const rowIds = (html) => [...html.matchAll(/class="hb-row"[^>]*data-pid="([^"]+)"/g)].map((m) => m[1]);
  test("expanded and minimal agree, and the status line names no 5h value that is not there", () => {
    const at = panel(list);
    assert.deepEqual(rowIds(at("#wkChart").innerHTML), ids("7d")); assert.deepEqual(rowIds(at("#fhChart").innerHTML), ids("5h"));
    const marks = [...at("#uTrackFh").innerHTML.matchAll(/class="u-marker"[^>]*data-pid="([^"]+)"/g)].map((m) => m[1]); assert.deepEqual(marks, ids("5h"));
    assert.doesNotMatch(panel([list[4]])("#uStatus").innerHTML, /5h/);
  });
  test("nobody has a 5-hour limit: one quiet line instead of empty bars", () => {
    const at = panel(list.slice(0, 2));
    assert.match(at("#fhChart").innerHTML, /No active 5-hour limits/); assert.doesNotMatch(at("#fhChart").innerHTML, /hb-row/); assert.equal(rowIds(at("#wkChart").innerHTML).length, 2);
    assert.match(at("#uTrackFh").innerHTML, /No active 5-hour limits/); assert.match(minimalTrackHtml("7d", []), /no live readings/);
    assert.match(panel([])("#fhChart").innerHTML, /No live readings yet/, "nothing was read at all: say how to get readings");
  });
});

// ==================================================================================================== Fix 4: Studio
const json = (marker, v) => `${marker}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
const PLAIN = (items) => `REPLY_TO_USER:\nOn it.\n\n${json("DISPATCH_PLAN", items)}`;
const withOps = (out) => `${out}\n\n${json("PLANNED_OPS", { queenSignedOff: true, ops: [{ op: "append_item", text: "Written by a plan" }, { op: "tick", match: "Old item" }] })}`;
const DEPTS = `REPLY_TO_USER:\nThe departments have it.\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "UI", brief: "Do the UI part" }] })}`;
const WRITE = { name: "Painter", task: "Rewrite ui/view.txt", taskType: "code" };
const SCOUT = { name: "Scout", task: "Read ui/view.txt", taskType: "scout" };
const PROVIDERS = {
  fable: { id: "fable", label: "Queen Fable", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", quotaGroup: "claude", capabilities: ["queen", "plan", "review"], queenOnly: true, defaultPrio: "burn", available: true },
  claude: { id: "claude", label: "Claude Opus", cli: "claude", runner: "claude", model: "claude-opus-5-6", effort: "medium", tier: "flagship", quotaGroup: "claude", capabilities: ["code", "fix", "build", "test", "review", "read_heavy", "summarize"], defaultPrio: "burn", available: true },
  codex: { id: "codex", label: "Codex", cli: "codex", runner: "codex", model: "gpt-6.3-astra", effort: "medium", tier: "flagship", quotaGroup: "codex", capabilities: ["code", "fix", "build", "test", "review", "read_heavy", "summarize"], defaultPrio: "normal", available: true },
};
const kindOf = (p) => (/## Studio job finished/.test(p) ? "queen_review" : /## Now: plan the work/.test(p) ? "plan" : /## Now: review/.test(p) ? "lead_review" : /You are a worker of the/.test(p) ? "dept_worker" : /## (?:New message from the user|Worker results)/.test(p) ? "queen" : "bee");
async function git(cwd, ...args) { const r = await execHiddenAsync("git", args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }); if (!r.ok) throw new Error(`git ${args.join(" ")}: ${r.stderr || r.error}`); }

/** A Studio project with real git, SQLite and orchestrator; `queen(n, prompt)` answers her n-th run. */
async function hive({ queen, departments = true, enabled = true, protocol = "full_tilt", mode = "turbo" }) {
  const dataDir = tmp("data"); const dir = tmp("repo");
  fs.mkdirSync(path.join(dir, "ui")); fs.writeFileSync(path.join(dir, "ui", "view.txt"), "view\n"); fs.writeFileSync(path.join(dir, "check.mjs"), "process.exit(0);\n");
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "demo", scripts: { test: "node check.mjs" } }));
  const planFile = path.join(dir, "planned.md"); const PLAN_TEXT = "# Plan\n\n- [ ] Old item\n"; fs.writeFileSync(planFile, PLAN_TEXT);
  await git(dir, "init", "-q", "-b", "main");
  for (const [k, v] of [["core.autocrlf", "false"], ["commit.gpgsign", "false"], ["user.name", "Test Bee"], ["user.email", "bee@example.invalid"], ["core.hooksPath", path.join(dir, ".no-hooks")]]) await git(dir, "config", k, v);
  await git(dir, "add", "-A"); await git(dir, "commit", "-q", "-m", "initial");
  const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" }); store.setProtocol(protocol);
  const project = store.addProject({ name: "Demo", path: dir, plannedPath: planFile }); store.updateProject(project.id, { studio: { enabled, workspace: "isolated_worktrees" } });
  const thread = store.addThread({ title: "Chat", projectId: project.id }); store.updateThread(thread.id, { permissionMode: mode });
  const log = []; let n = 0; let asked = 0;
  const runners = {
    startRun(o) {
      const kind = kindOf(o.prompt); log.push({ kind, prompt: o.prompt, o });
      const text = kind === "queen" ? queen(++asked, o.prompt) : kind === "plan" ? json("DEPT_DISPATCH", { tasks: [{ name: "Step", task: "Improve UI", taskType: "code" }] }) : kind === "lead_review" ? json("DEPT_REPORT", { status: "done", summary: "UI is finished" }) : "ok";
      if (kind === "dept_worker") fs.writeFileSync(path.join(o.cwd, "ui", "new.txt"), "new\n");
      return { runId: `run_${++n}`, pid: 0, promise: sleep(3).then(() => ({ ok: true, text, steps: [] })) };
    },
    stopRun: async () => ({ ok: true, confirmed: true }), killAll: async () => [], listRuns: () => [],
  };
  const getRouterState = async () => buildRouterState({ providers: PROVIDERS, telemetry: {}, priorities: {}, enabled: {}, order: ["claude", "codex"], protocol, safety: {}, claudeActive: 0 });
  const events = []; const emit = (type, data) => events.push({ type, data }); const worktrees = createWorktreeManager({ dataDir }); let orch = null;
  const services = createStudioServices({ store, dataDir, orchestrator: () => orch, runners, worktrees, emit, getRouterState, getTelemetry: async () => ({ providers: {} }) });
  orch = new Orchestrator({ store, getRouterState, runners, emit, worktrees, studio: services.studio, jobRegistry: { ...services.registry, stopAll: services.stopAll, activeCount: services.activeCount }, launchStaggerMs: 0 });
  orch.launchStaggerMs = 0;
  if (departments) services.studio.createDept({ projectId: project.id, name: "UI", owns: ["ui"] });
  closers.push(async () => { services.close(); await services.stopAll("shutdown"); store.close?.(); });
  return {
    store, orch, studio: services.studio, pid: project.id, tid: thread.id, log, project: () => store.getProject(project.id), say: (t, tid = thread.id, o = {}) => orch.handleMessage(tid, t, o), planTouched: () => fs.readFileSync(planFile, "utf8") !== PLAN_TEXT || fs.existsSync(`${planFile}.bak`),
    ran: (kind) => log.filter((x) => x.kind === kind).length, notes: (tid = thread.id) => store.getMessages(tid).filter((m) => m.role === "system").map((m) => m.text).join("\n"),
    async ready() { const j = await services.studio.jobs(project.id)[0]; await services.studio.whenDone(j.id); const now = services.studio.job(j.id); assert.equal(now.status, "ready", now.reason || ""); return now; },
  };
}

describe("Hive Studio is not bypassed by plain bees (HST-16)", () => {
  test("a finished job waits: a writing plan starts nothing, says why, and Queen Bee is told", async () => {
    const h = await hive({ queen: (n) => (n === 1 ? DEPTS : PLAIN([WRITE])) });
    await h.say("build the view"); const job = await h.ready(); const block = h.studio.queenBlock(h.project());
    assert.match(block, /A finished Studio job waits for Merge or Keep/); assert.match(block, /do NOT use DISPATCH_PLAN as a workaround/); assert.match(h.studio.queenBlock(h.project(), { full: false }), /waits for Merge or Keep/);
    const r = await h.say("now the next part");
    assert.equal(r.dispatched, 0); assert.equal(h.ran("bee"), 0); assert.equal(h.ran("queen"), 2, "no second question: Studio cannot start anyway");
    assert.match(h.log.filter((x) => x.kind === "queen").at(-1).prompt, /waits for Merge or Keep/, "a warm session is told too");
    const note = h.store.getMessages(h.tid).findLast((m) => m.meta?.studioHold); assert.match(note.text, new RegExp(`Hive Studio is paused until you Merge or Keep the finished Studio job \\(${job.id}\\)\\. Plain workers were not started`)); assert.equal(note.meta.studioJobId, job.id);
    assert.equal(h.store.getMessages(h.tid).findLast((m) => m.role === "queen").meta.dispatch.length, 0, "the chat does not claim that bees started");
    const active = h.studio.summary(h.pid).activeJob; assert.deepEqual([active.id, active.status], [job.id, "ready"]);
    await h.studio.acceptJob(job.id, "keep"); assert.doesNotMatch(h.studio.queenBlock(h.project()), /waits for Merge or Keep/);
  });

  test("read-only scouts still run beside a waiting job; a shortcut the user typed is the user's choice", async () => {
    const h = await hive({ queen: (n) => (n === 1 ? DEPTS : n === 2 ? PLAIN([SCOUT]) : "REPLY_TO_USER:\nSeen.") });
    await h.say("build the view"); await h.ready();
    await h.say("look around"); assert.equal(h.ran("bee"), 1); assert.equal(h.log.find((x) => x.kind === "bee").o.readOnly, true); assert.doesNotMatch(h.notes(), /were not started/);
    await h.say("/a fix the typo"); assert.equal(h.ran("bee"), 2, "typed by the user");
  });

  test("no job waits: she is asked once to use the departments, and that answer runs", async () => {
    const h = await hive({ queen: (n) => (n === 1 ? PLAIN([WRITE]) : DEPTS) });
    const r = await h.say("build the view"); assert.ok(r.studioJobId); assert.equal(h.ran("bee"), 0); assert.equal(h.ran("queen"), 2);
    assert.match(h.log.filter((x) => x.kind === "queen")[1].prompt, /was not started[\s\S]*DEPT_DISPATCH/); await h.ready();
    assert.equal(h.store.getMessages(h.tid).filter((m) => m.role === "queen" && /On it/.test(m.text)).length, 0, "the refused draft is not shown");
  });

  test("she insists: refused with a clear note, never a loop", async () => {
    const h = await hive({ queen: () => PLAIN([SCOUT, WRITE]) });
    const r = await h.say("build the view"); assert.equal(r.dispatched, 0); assert.equal(h.ran("queen"), 2); assert.equal(h.ran("bee"), 0); assert.match(h.notes(), /Plain workers were not started/);
  });

  test("a refused plan writes nothing to planned.md: not in her turn, not from an old card, not from a rework", async () => {
    const turn = await hive({ queen: () => withOps(PLAIN([WRITE])) }); await turn.say("build the view"); assert.match(turn.notes(), /Plain workers were not started/); assert.equal(turn.planTouched(), false, "her turn");
    const card = await hive({ mode: "review", queen: () => withOps(PLAIN([WRITE])) }); await card.say("build the view"); assert.equal(card.store.getThread(card.tid).pendingApproval || null, null);
    card.orch.pause(card.tid, { items: [{ ...WRITE, readOnly: false }], plannedOps: { queenSignedOff: true, ops: [{ op: "append_item", text: "Written by a card" }] }, summary: "old card", userText: "x" });
    await card.orch.decide(card.tid, "approve"); assert.equal(card.planTouched(), false, "an old card");
    const again = await hive({ queen: (n) => (n === 1 ? PLAIN([SCOUT]) : withOps(PLAIN([WRITE]))) }); await again.say("look around"); assert.match(again.notes(), /Plain workers were not started/); assert.equal(again.planTouched(), false, "a rework");
    const free = await hive({ departments: false, queen: (n) => (n === 1 ? withOps(PLAIN([WRITE])) : "REPLY_TO_USER:\nDone.") }); await free.say("build the view"); assert.equal(free.planTouched(), true, "a plan that may run still writes it");
  });

  test("an open job still holds the project when its departments were archived meanwhile", async () => {
    const h = await hive({ queen: (n) => (n === 1 ? DEPTS : PLAIN([WRITE])) });
    await h.say("build the view"); const job = await h.ready(); const plan = () => h.studio.plainPlanHold(h.project(), [{ readOnly: false }]);
    for (const d of h.studio.summary(h.pid).departments) h.studio.updateDept(d.id, { archived: true });
    assert.equal(plan().jobId, job.id); assert.equal(h.studio.plainPlanHold(h.project(), [{ readOnly: true }]), null); assert.match(h.studio.queenBlock(h.project()), /waits for Merge or Keep/);
    const r = await h.say("now the next part"); assert.equal(r.dispatched, 0); assert.equal(h.ran("bee"), 0); assert.match(h.notes(), /paused until you Merge or Keep/);
    await h.studio.acceptJob(job.id, "keep"); assert.equal(plan(), null, "decided: a project without departments works as before");
  });

  test("Deep Research never starts a writing worker: no department job, and every plain bee only reads", async () => {
    const dept = await hive({ queen: () => withOps(DEPTS) }); const r = await dept.say("compare the options", dept.tid, { deepResearch: true });
    assert.equal(r.studioJobId, undefined); assert.equal(dept.studio.jobs(dept.pid).length, 0); assert.deepEqual([dept.ran("dept_worker"), dept.ran("bee")], [0, 0]); assert.match(dept.notes(), /Deep Research only reads/); assert.equal(dept.planTouched(), false);
    const bees = await hive({ queen: (n) => (n === 1 ? withOps(PLAIN([WRITE])) : PLAIN([WRITE])) }); await bees.say("compare the options", bees.tid, { deepResearch: true });
    const runs = bees.log.filter((x) => x.kind === "bee"); assert.equal(runs.length, 1, "no writing rework after it either"); assert.equal(runs[0].o.readOnly, true); assert.equal(bees.planTouched(), false);
  });

  test("Request Review: no approval card for a plan that may not run, and an older card is refused after a job became ready", async () => {
    const h = await hive({ mode: "review", queen: () => PLAIN([WRITE]) });
    await h.say("build the view"); assert.equal(h.store.getThread(h.tid).pendingApproval || null, null); assert.match(h.notes(), /Plain workers were not started/);
    h.orch.pause(h.tid, { items: [{ ...WRITE, readOnly: false }], plannedOps: null, summary: "old card", userText: "x" });
    const r = await h.orch.decide(h.tid, "approve"); assert.equal(r.dispatched, 0); assert.equal(h.ran("bee"), 0);
  });

  test("the automatic rework after a review cannot start writing bees either", async () => {
    const h = await hive({ queen: (n) => (n === 1 ? PLAIN([SCOUT]) : PLAIN([WRITE])) });
    await h.say("look around"); assert.equal(h.ran("bee"), 1, "only the scout"); assert.match(h.notes(), /Plain workers were not started/);
  });

  test("Studio off, or on without departments: plain bees work as before", async () => {
    for (const o of [{ enabled: false }, { departments: false }]) {
      const h = await hive({ ...o, queen: (n) => (n === 1 ? PLAIN([WRITE]) : "REPLY_TO_USER:\nDone.") });
      await h.say("build the view"); assert.equal(h.ran("bee"), 1, JSON.stringify(o)); assert.doesNotMatch(h.notes(), /were not started/);
    }
  });
});

describe("the finished job stays in sight (HST-13)", () => {
  const job = { id: "job_1", threadId: "t1", status: "ready", workspace: "isolated_worktrees", pollenDone: 1, pollenTotal: 1, launchesUsed: 1, launchesMax: 24, waxSeal: { status: "passed" } };
  const show = (o) => studioChatCards({ enabled: true, job, threadId: "t1", ...o }).join("");
  test("shown in every idle chat of its project; every other card stays in its own chat", () => {
    for (const threadId of ["t1", "t2"]) {
      const html = show({ threadId }); for (const re of [/Studio job finished/, /data-council-audit="job_1"/, /data-job-seal="job_1"/, /data-job-accept="keep"/, /data-job-accept="merge"/]) assert.match(html, re);
      assert.equal(show({ threadId, threadBusy: true }), "");
    }
    for (const status of ["working", "parked", "merged", "kept", "failed"]) assert.equal(show({ threadId: "t2", job: { ...job, status, snapshotId: "s" } }), "", status);
    assert.equal(show({ threadId: "t2", enabled: false }), "");
  });

  describe("real headless Chrome", { skip: findBrowser() ? false : "no Chrome / Edge found", timeout: 180_000 }, () => {
    let demo; let page; let active = null; let store; let tid;
    const ev = (s) => page.evaluate(s);
    const card = `(() => { const c = [...document.querySelectorAll("#chatList .hs-card")].find((x) => /Studio job finished/.test(x.textContent)); return Boolean(c) && ["[data-council-audit]", "[data-job-seal]", '[data-job-accept="keep"]', '[data-job-accept="merge"]'].every((s) => c.querySelector(s)?.getClientRects().length); })()`;
    before(async () => {
      demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true, runners: { ...realRunners, startRun: () => ({ runId: "fake", pid: null, promise: Promise.resolve({ ok: true, code: 0, text: "REPLY_TO_USER:\nok", steps: [] }) }), stopRun: async () => ({ ok: true }) } } });
      store = demo.app.store;
      for (const w of store.state.workers) if (["working", "queued", "starting"].includes(w.status)) store.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
      store.setStudioSummaryProvider(() => (active ? { enabled: true, workspace: "isolated_worktrees", departments: [], activeJob: active } : null));
      store.state.projects.find((p) => p.id === demo.projectId).studio = { enabled: true };
      tid = store.addThread({ title: "Studio chat", projectId: demo.projectId }).id;
      for (let i = 0; i < 40; i++) store.addMessage(tid, { role: i % 2 ? "queen" : "user", text: `Message ${i} ${"word ".repeat(60)}` });
      store.addMessage(tid, { role: "system", text: "Studio job job_1 is ready.", meta: { studio: true, studioJobId: "job_1" } });
      active = { ...job, threadId: tid };
      page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1360, height: 860 });
      await page.openThread(tid); await page.waitFor(card, 8000);
    });
    after(async () => { await page?.close(); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

    test("compaction and Fresh Start archive the message, the card with all four buttons stays, also after a reload", async () => {
      const r = await (await fetch(`${demo.url}/api/threads/${tid}/compact`, { method: "POST", headers: { "content-type": "application/json", "x-royalswarm-token": demo.app.accessToken }, body: "{}" })).json();
      assert.equal(r.compacted, true); await sleep(500); assert.equal(await ev(card), true, "after compaction");
      store.setMessages(tid, [{ id: "fresh1", role: "system", text: "Fresh start", at: Date.now(), meta: { compacted: true, compactedCount: 5, freshNote: "## Goal\nx" } }], { requireArchive: true });
      assert.equal(store.getMessages(tid).some((m) => m.meta?.studioJobId), false, "the old message is archived");
      demo.app.broadcast("state", {}); await sleep(500); assert.equal(await ev(card), true, "after Fresh Start");
      await page.openThread(tid); await page.waitFor(card, 6000);
      if (process.env.HMD_GUARD_SHOT) await page.screenshot(path.join(process.env.HMD_GUARD_SHOT, "studio_card_after_fresh_start.png"));
      demo.app.orchestrator.markBusy(tid, 1); await page.waitFor(`!${card}`, 3000); demo.app.orchestrator.markBusy(tid, -1); await page.waitFor(card, 3000);
    });

    test("Keep and Merge work on that card: it goes at once and stays gone after a reload", async () => {
      // real jobs and the real answer of the server from here on: the page only gets what Studio really knows
      const { studio } = demo.app.hive; const real = (o) => { active = null; store.setStudioSummaryProvider(studio.summary); return store.studioStore.createJob({ projectId: demo.projectId, threadId: tid, status: "ready", workspace: "isolated_worktrees", spent: { waxSeal: { status: "passed", summary: "ok", checkedAt: Date.now() } }, ...o }).job; };
      const gone = `!/Studio job finished/.test(document.querySelector("#chatList").textContent)`;
      const press = async (sel) => { const r = await ev(`(() => { const b = document.querySelector(${JSON.stringify(sel)}); b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`); await page.click(Math.round(r[0]), Math.round(r[1])); };
      for (const action of ["keep", "merge"]) {
        const j = real(); studio.changed(demo.projectId); await page.openThread(tid); await page.waitFor(`${card} && !!document.querySelector('[data-job-id="${j.id}"][data-job-accept="${action}"]')`, 8000);
        assert.equal(store.getMessages(tid).some((m) => m.meta?.studioJobId === j.id), false, "nothing in the chat itself carries the card");
        await press(`[data-job-id="${j.id}"][data-job-accept="${action}"]`);
        if (action === "merge") { await page.waitFor(`!!document.querySelector("form.modal [data-ok]")`, 4000); await press("form.modal [data-ok]"); }
        await page.waitFor(gone, 3000);
        assert.ok(["kept", "merged"].includes(store.studioStore.getJob(j.id).status)); assert.equal(studio.summary(demo.projectId).activeJob, null);
        await sleep(600); assert.equal(await ev(gone), true, "a late update does not bring it back");
        await page.openThread(tid); await sleep(600); // openThread() reloads the page
         assert.equal(await ev(gone), true, `${action}: after a reload`);
      }
      active = { ...job, threadId: tid }; store.setStudioSummaryProvider(() => (active ? { enabled: true, workspace: "isolated_worktrees", departments: [], activeJob: active } : null));
    });

    test("a new chat of the same project shows it too", async () => {
      const other = store.addThread({ title: "Second chat", projectId: demo.projectId }).id; store.addMessage(other, { role: "user", text: "hello" });
      await page.openThread(other); await page.waitFor(card, 6000);
    });

    test("usage panel: a weekly-only plan has no 5-hour row and no 5-hour marker", async () => {
      await page.waitFor(`document.querySelectorAll("#wkChart .hb-row").length > 0`, 8000);
      const rows = (id) => ev(`[...document.querySelectorAll("${id} [data-pid]")].map((r) => r.dataset.pid).join(",")`);
      const before5 = await rows("#fhChart"); assert.match(before5, /codex|claude/);
      // the page's own way in: /api/providers answers without a 5-hour limit for these seats, then the server says "providers"
      await ev(`(() => { const real = window.fetch; window.__no5h = ["claude", "fable", "codex"]; window.fetch = async (...a) => {
        const r = await real(...a); if (!/\\/api\\/providers/.test(String(a[0]?.url || a[0]))) return r;
        const j = await r.json(); for (const p of j.providers) if (p.usage && (window.__no5h === "all" || window.__no5h.includes(p.id))) Object.assign(p.usage, { fiveHPct: null, fiveHResetsAt: null, fiveHPacePct: null, fiveHAbsent: true });
        return new Response(JSON.stringify(j), { status: r.status, headers: { "content-type": "application/json" } }); }; return true; })()`);
      demo.app.broadcast("providers", { reason: "test" }); await page.waitFor(`!document.querySelector('#fhChart [data-pid="claude"]')`, 8000);
      assert.match(await rows("#wkChart"), /claude/); assert.match(await rows("#wkChart"), /codex/);
      for (const id of ["#fhChart", "#uTrackFh"]) assert.doesNotMatch(await rows(id), /\b(?:claude|fable|codex)\b/, id);
      if (process.env.HMD_GUARD_SHOT) await page.screenshot(path.join(process.env.HMD_GUARD_SHOT, "usage_weekly_only.png"));
      await ev('window.__no5h = "all"; true'); demo.app.broadcast("providers", { reason: "test" }); await page.waitFor(`!document.querySelector("#fhChart [data-pid]")`, 8000);
      assert.match(await ev(`document.querySelector("#fhChart").textContent`), /No active 5-hour limits/);
      if (process.env.HMD_GUARD_SHOT) await page.screenshot(path.join(process.env.HMD_GUARD_SHOT, "usage_none.png"));
    });
  });
});
