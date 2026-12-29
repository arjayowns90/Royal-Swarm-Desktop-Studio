// v1.1.10 Wave 2, lane 2F: saved workflows and scheduled tasks (B-15, B-30, B-31, B-35, B-36, B-64), /batch (B-32) and the stuck-loop
// signature (B-34). A real loopback server with fake CLIs, fake clocks, temporary folders. No window, no real process.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { startServer } from "../server/index.mjs";
import * as realRunners from "../server/runners.mjs";
import { parseBatchCommand } from "../server/batch_planner.mjs";
import { createScheduler } from "../server/scheduler.mjs";
import { failureSignature } from "../server/stuck_loop.mjs";
import { renderWorkflowPrompt, templateVariables, WorkflowStore } from "../server/workflows.mjs";
import { tempDir } from "./temp_dirs.mjs";

const MIN = 60_000;
const until = async (f, ms = 20_000) => { const end = Date.now() + ms; for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) throw new Error("waited too long"); await new Promise((r) => setTimeout(r, 25)); } };

describe("B-15 and B-64: runs of a saved workflow on the real server", { timeout: 100_000 }, () => {
  const TOKEN = "wave-two-tok"; let app; let dir;
  const boot = async () => {
    app = await startServer({
      port: 0, dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json"), homeDir: path.join(dir, "home"), accessToken: TOKEN, startScheduler: false, liveSyncOptions: false, workTimerOptions: false, storageHygiene: false, syncPollMs: 60_000,
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl", "usageCache"].map((k) => [k, path.join(dir, "tel", k)])),
      discover: async () => ({ clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }), hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      runners: { ...realRunners, startRun: () => { throw new Error("no CLI in this test"); } },
    });
    // Every message goes into the chat's queue and stays there, so a run goes on until the test ends it.
    app.orchestrator.submitMessage = (tid, payload) => { const q = app.orchestrator.messageQueues.get(tid) || []; q.push({ id: `q${q.length}`, text: payload.text, prompt: payload.text, meta: {}, options: {}, at: Date.now() }); app.orchestrator.messageQueues.set(tid, q); return { ok: true, queued: true }; };
  };
  before(async () => { dir = tempDir("rsds-w2f-"); await boot(); });
  after(() => app?.close());
  const ask = (method, url, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: app.port, method, path: url, agent: false, headers: { "x-royalswarm-token": TOKEN, "content-type": "application/json" } }, (res) => { let t = ""; res.on("data", (c) => { t += c; }); res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(t || "null") })); });
    r.on("error", reject); r.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const make = async (steps = 1) => {
    const w = await ask("POST", "/api/v2/workflows", { name: `Flow ${steps}`, steps: Array.from({ length: steps }, (_, i) => ({ prompt: `step ${i}` })) });
    assert.ok(w.status < 300, JSON.stringify(w.json));
    const s = await ask("POST", "/api/scheduled", { title: "Task", prompt: "Runs the flow", workflowId: w.json.workflow.id, schedule: { kind: "interval", everyMinutes: 5 } });
    assert.equal(s.status, 201, JSON.stringify(s.json)); return { id: w.json.workflow.id, task: s.json.id };
  };
  const runsOf = async (id) => (await ask("GET", `/api/v2/workflows/${id}/runs`)).json.runs;
  const history = async (task, n) => until(async () => { const t = (await ask("GET", "/api/scheduled")).json.tasks.find((x) => x.id === task); return t.history.length >= n && !t.running && t; });

  test("a second scheduled start is skipped while the first run goes on; the manual button still runs", async () => {
    const f = await make();
    assert.equal((await ask("POST", `/api/scheduled/${f.task}/run`)).status, 202);
    let t = await history(f.task, 1); assert.equal(t.history[0].status, "done"); assert.equal(t.runCount, 1);
    assert.equal((await ask("POST", `/api/scheduled/${f.task}/run`)).status, 202);
    t = await history(f.task, 2); assert.equal(t.history[1].status, "skipped"); assert.match(t.history[1].reason, /still running/); assert.equal(t.runCount, 1); assert.equal(t.enabled, true); assert.ok(t.nextRunAt > Date.now()); assert.equal(t.lastError, null);
    assert.equal((await runsOf(f.id)).length, 1);
    assert.ok((await ask("POST", `/api/v2/workflows/${f.id}/run`, {})).status < 300); assert.equal((await runsOf(f.id)).length, 2, "a click always runs");
  });
  test("two starts in the same moment make one run", async () => {
    const f = await make(); const two = await ask("POST", "/api/scheduled", { title: "Twin", prompt: "x", workflowId: f.id, schedule: { kind: "interval", everyMinutes: 5 } });
    await Promise.all([ask("POST", `/api/scheduled/${f.task}/run`), ask("POST", `/api/scheduled/${two.json.id}/run`)]);
    const [a, b] = [await history(f.task, 1), await history(two.json.id, 1)];
    assert.deepEqual([a.history[0].status, b.history[0].status].sort(), ["done", "skipped"]); assert.equal((await runsOf(f.id)).length, 1);
  });
  for (const steps of [1, 3]) test(`the chat of a ${steps}-step run is deleted: the run is cancelled, nothing waits any more and the next start works`, async () => {
    const f = await make(steps); await ask("POST", `/api/scheduled/${f.task}/run`); await history(f.task, 1);
    const [run] = await runsOf(f.id); assert.equal(run.status, "running"); const tid = run.threadId;
    app.orchestrator.heldQueues.add(tid);
    const del = await ask("DELETE", `/api/threads/${tid}`); assert.equal(del.status, 200, JSON.stringify(del.json));
    const [ended] = await runsOf(f.id); assert.equal(ended.status, "cancelled"); assert.match(ended.summary, /chat was deleted/);
    assert.equal(app.orchestrator.messageQueues.has(tid), false); assert.equal(app.orchestrator.heldQueues.has(tid), false);
    await ask("POST", `/api/scheduled/${f.task}/run`); assert.equal((await history(f.task, 2)).history[1].status, "done"); assert.equal((await runsOf(f.id)).length, 2);
  });
  test("after a restart no run is left open, also when the clock went back in between", async () => {
    const f = await make(); await ask("POST", `/api/scheduled/${f.task}/run`); await history(f.task, 1); await app.close();
    const file = fs.readdirSync(path.join(dir, "state"), { recursive: true }).map((x) => path.join(dir, "state", String(x))).find((x) => /workflow[^\\/]*\.json$/.test(x) && fs.readFileSync(x, "utf8").includes(f.id) && fs.readFileSync(x, "utf8").includes('"running"'));
    assert.ok(file, "the file with the runs"); const later = Date.now() + 30 * 24 * 60 * MIN;
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/"startedAt":\s*\d+/g, `"startedAt": ${later}`));
    await boot(); const [run] = await runsOf(f.id); assert.equal(run.status, "failed"); assert.match(run.summary, /^interrupted/);
    await ask("POST", `/api/scheduled/${f.task}/run`); assert.equal((await history(f.task, 2)).history[1].status, "done");
  });
});

const store = (protocol = () => "normal") => { const threads = []; return { state: { threads, projects: [] }, getProject: () => null, getProtocol: protocol, addThread: (t) => { const x = { id: `t${threads.length}`, projectId: null, ...t }; threads.push(x); return x; }, updateThread: (id, p) => Object.assign(threads.find((x) => x.id === id), p), addMessage() {}, setPermission() {} }; };
const rig = (at, o = {}) => { const c = { now: at, ran: [], dir: o.dir || tempDir("rsds-w2f-s-"), events: 0 }; c.open = () => { c.s = createScheduler({ store: store(o.protocol), dataDir: c.dir, clock: () => c.now, staggerMs: 0, emit: () => { c.events++; }, orchestrator: { handleMessage: async () => { c.ran.push(c.now); return { ok: true }; } } }); return c; }; return c.open(); };

describe("B-30: Run now on a one-off task", () => {
  test("before its time: the planned time stays and still comes, once", async () => {
    const start = new Date(2027, 0, 4, 10).getTime(); const c = rig(start); const due = start + 60 * MIN;
    const t = c.s.create({ title: "Once", prompt: "x", schedule: { kind: "once", runAt: new Date(due).toISOString() } });
    await c.s.run(t.id); let now = c.s.list()[0]; assert.equal(now.enabled, true); assert.equal(now.nextRunAt, due); assert.equal(now.runCount, 1);
    c.now = due + 1000; await c.s.tick(); [now] = c.s.list(); assert.equal(c.ran.length, 2); assert.equal(now.enabled, false); assert.equal(now.nextRunAt, null);
    await c.s.run(t.id); assert.equal(c.s.list()[0].enabled, false, "a finished one-off stays off");
  });
  test("due while the app is told to pause: used up, as before", async () => {
    const start = new Date(2027, 0, 4, 10).getTime(); const c = rig(start, { protocol: () => "end_now" });
    c.s.create({ title: "Once", prompt: "x", schedule: { kind: "once", runAt: new Date(start + MIN).toISOString() } });
    c.now = start + 2 * MIN; await c.s.tick(); assert.equal(c.s.list()[0].enabled, false); assert.equal(c.ran.length, 0);
  });
});

describe("B-31: a cron task after the clock went back", () => {
  const cron = { title: "c", prompt: "x", schedule: { kind: "cron", cron: "*/5 * * * *" } };
  for (const restart of [false, true]) test(`from 2030 to 2027 it runs again at once${restart ? ", after a restart too" : ""}`, async () => {
    const c = rig(new Date(2030, 0, 1, 12).getTime()); c.s.create(cron); await c.s.tick();
    c.now = new Date(2027, 0, 1, 12, 1).getTime(); if (restart) c.open();
    await c.s.tick(); assert.equal(c.s.list()[0].nextRunAt, new Date(2027, 0, 1, 12, 5).getTime());
    c.now = new Date(2027, 0, 1, 12, 5, 3).getTime(); await c.s.tick(); assert.equal(c.ran.length, 1);
  });
  test("an hour back: what has run already does not run a second time", async () => {
    const c = rig(new Date(2027, 0, 1, 11, 58).getTime()); c.s.create({ ...cron, schedule: { kind: "cron", cron: "0 * * * *" } });
    c.now = new Date(2027, 0, 1, 12, 0, 5).getTime(); await c.s.tick(); assert.equal(c.ran.length, 1);
    c.now = new Date(2027, 0, 1, 11, 30).getTime(); await c.s.tick();
    assert.equal(c.s.list()[0].nextRunAt, new Date(2027, 0, 1, 13).getTime());
    c.now = new Date(2027, 0, 1, 12, 0, 5).getTime(); await c.s.tick(); assert.equal(c.ran.length, 1);
    c.now = new Date(2027, 0, 1, 13, 0, 5).getTime(); await c.s.tick(); assert.equal(c.ran.length, 2);
  });
  test("a yearly task is left alone and nothing is written on every tick", async () => {
    const c = rig(new Date(2027, 5, 1, 12).getTime()); c.s.create({ ...cron, schedule: { kind: "cron", cron: "0 0 1 1 *" } }); const next = c.s.list()[0].nextRunAt; await c.s.tick();
    c.now -= 24 * 60 * MIN; const before = c.events; for (let i = 0; i < 5; i++) { c.now += 15_000; await c.s.tick(); }
    assert.equal(c.events, before); assert.equal(c.s.list()[0].nextRunAt, next);
  });
});

describe("B-35: the last run a workflow shows", () => {
  const make = () => { const s = new WorkflowStore({ dataDir: tempDir("rsds-w2f-w-") }); const w = s.create({ name: "W", steps: [{ prompt: "a" }] }); return { s, id: w.id }; };
  test("an older run that ends late does not speak for the newer one", () => {
    const { s, id } = make(); s.beginRun(id, { runId: "r-a", now: 1000 }); s.beginRun(id, { runId: "r-b", now: 2000 }); const [a, b] = [{ id: "r-a" }, { id: "r-b" }];
    s.finishRun(b.id, { status: "done", now: 3000 }); s.finishRun(a.id, { status: "failed", summary: "timed out", now: 9000 });
    assert.equal(s.get(id).lastRunId, b.id); assert.equal(s.get(id).lastStatus, "done"); assert.equal(s.getRun(a.id).status, "failed");
  });
  test("the newer one ends last: it is shown", () => {
    const { s, id } = make(); s.beginRun(id, { runId: "r-a", now: 1000 }); s.beginRun(id, { runId: "r-b", now: 2000 }); const [a, b] = [{ id: "r-a" }, { id: "r-b" }];
    s.finishRun(a.id, { status: "failed", now: 3000 }); s.finishRun(b.id, { status: "done", now: 4000 });
    assert.equal(s.get(id).lastRunId, b.id); assert.equal(s.get(id).lastStatus, "done");
  });
});

test("B-36: a stray {{ swallows no variable behind it", () => {
  const v = { branch: "main", a: "$& $1" };
  assert.equal(renderWorkflowPrompt("Use {{ in Vue, then check {{branch}}", v), "Use {{ in Vue, then check main");
  assert.equal(renderWorkflowPrompt("{{{branch}}} {{ branch }} {{nope}} {{a}} {{x y}} {{", v), "{main} main {{nope}} $& $1 {{x y}} {{");
  assert.equal(renderWorkflowPrompt("{{constructor}} {{__proto__}}", {}), "{{constructor}} {{__proto__}}"); assert.equal(renderWorkflowPrompt(null), "");
  assert.deepEqual(templateVariables("a {{ b {{branch}} {{a}} {{branch}}"), ["branch", "a"]);
  const t = performance.now(); renderWorkflowPrompt("{{ ".repeat(60_000) + "{{" + " ".repeat(60_000), v); assert.ok(performance.now() - t < 2000);
});

test("B-32: '::' inside the task is no separator when a spaced one follows", () => {
  const a = parseBatchCommand("/batch replace std::string with std::string_view :: src/**/*.cpp"); const b = parseBatchCommand("/batch add a header::src/*.js"); const c = parseBatchCommand("/batch add a header :: src/*.js");
  assert.match(JSON.stringify(a), /replace std::string with std::string_view"/); assert.match(JSON.stringify(a), /"src\/\*\*\/\*\.cpp"/);
  for (const x of [b, c]) { assert.match(JSON.stringify(x), /"add a header"/); assert.match(JSON.stringify(x), /"src\/\*\.js"/); }
});

test("B-34: the same failure is the same with another memory address or temp name; another failure stays another", () => {
  const sig = (text) => failureSignature({ check: "pytest", text }); const T = "C:\\Work\\Temp\\";
  const same = [["assert <app.User object at 0x000001F2A3B4C5D0> is None", "assert <app.User object at 0x0000027BFF10E2A0> is None"], ["at 0x7f3a9c", "at 0x7f11b2"],
    [`Error: ENOENT: open '${T}case-aB3xQz'`, `Error: ENOENT: open '${T}case-Kp9mWd'`], ["Error: ENOENT: open '/tmp/case-aB3xQz/out.txt'", "Error: ENOENT: open '/tmp/case-Kp9mWd/out.txt'"], ["Error: no file /tmp/tmpk3j9x_2a", "Error: no file /tmp/tmpq81zz0bc"]];
  for (const [a, b] of same) assert.equal(sig(a), sig(b), a);
  const other = [["exit 0xC0000005", "exit 0xC000001D"], ["error 0x80070005", "error 0x8007000E"], [`Error: open '${T}report.txt'`, `Error: open '${T}result.txt'`], [`Error: open '${T}user-config'`, `Error: open '${T}user-stored'`]];
  for (const [a, b] of other) assert.notEqual(sig(a), sig(b), a);
});
