// v1.1.1 (CTX-07): a Queen session that grew too big is not resumed again. Her next reply starts a fresh one from the
// chat's own history, and the Context meter stops counting the window of the session that is gone. Fake runners only.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeThreadContext, queenSessionCeiling, queenSessionOverCeiling, realUsage } from "../server/context_meter.mjs";
import { Orchestrator, queenActivityMeta } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { startServer } from "../server/index.mjs";
import { StateStore } from "../server/state_store.mjs";
import { realUsageHtml } from "../web/context_widget.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsds-v111-ceiling-"));
after(() => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ } });
let n = 0;
const tmp = () => { const d = path.join(root, `d${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const usage = (contextTokens, extra = {}) => ({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, ...(contextTokens ? { contextTokens } : {}), ...extra });

describe("the ceiling", () => {
  test("160K, or 65% of a smaller window", () => {
    assert.equal(queenSessionCeiling(1_000_000), 160_000); assert.equal(queenSessionCeiling(200_000), 130_000);
    assert.equal(queenSessionCeiling(undefined), 160_000, "an unknown window never means a ceiling of nothing");
  });
  test("only when a fresh session would really be smaller", () => {
    const over = (windowTokens, freshTokens, limitTokens = 400_000) => queenSessionOverCeiling({ windowTokens, limitTokens, freshTokens });
    assert.equal(over(159_999, 0), false); assert.equal(over(160_000, 0), true);
    assert.equal(over(170_000, 131_000), false, "39K less is not worth a new session"); assert.equal(over(170_000, 130_000), true);
    assert.equal(over(70_000, 60_000, 100_000), false); assert.equal(over(82_000, 60_000, 100_000), true, "a small window asks for a quarter of its ceiling");
  });
});

describe("the meter after a rotation", () => {
  const rows = (meta) => [{ role: "user", text: "hi", at: 1 }, { role: "queen", text: "big", at: 2, usage: usage(210_000, { costUsd: 0.5 }), meta }];
  test("the window of the rotated reply and of everything before it is gone, the totals stay", () => {
    assert.equal(realUsage(rows({})).windowTokens, 210_000);
    const gone = realUsage(rows({ sessionRotated: { tokens: 210_000, ceiling: 160_000 } }));
    assert.deepEqual([gone.turns, gone.lastTurnTokens, gone.windowTokens, gone.inputTokens, gone.costUsd], [1, 0, null, 1000, 0.5]);
    const next = realUsage([...rows({ sessionRotated: { tokens: 210_000, ceiling: 160_000 } }), { role: "queen", text: "small", at: 3, usage: usage(30_000) }]);
    assert.deepEqual([next.turns, next.lastTurnTokens, next.windowTokens], [2, 30_000, 30_000]);
  });
  test("what the CLI session holds on top of the chat is told apart, and the five segments stay", () => {
    const ctx = computeThreadContext({ messages: rows({}) });
    assert.equal(ctx.sessionOverheadTokens, 210_000 - ctx.estimatedTokens);
    assert.deepEqual(Object.keys(ctx.breakdown).sort(), ["mcpTools", "messages", "skills", "systemPrompt", "systemTools"]);
    assert.match(realUsageHtml(ctx), /Real usage · last turn 210K[^]* · about \d+K held by the CLI session \(files read, pictures, tool results\)/);
    const small = computeThreadContext({ messages: rows({ sessionRotated: { tokens: 1, ceiling: 1 } }) });
    assert.equal(small.sessionOverheadTokens, 0); assert.doesNotMatch(realUsageHtml(small), /held by the CLI session/);
    assert.doesNotMatch(realUsageHtml({ ...ctx, sessionOverheadTokens: 3_999 }), /held by the CLI session/);
  });
});

describe("clearCliSessions", () => {
  const make = () => { const dir = tmp(); const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "s.json"), storage: "json" }); return { store, th: store.addThread({ title: "t" }) }; };
  const fill = (store, id) => { store.setCliSession(id, "claude", "sess-aaaa-1111", "claude-opus-5-6"); store.updateThread(id, { resumeSessionId: "old-session-1", queenCtxHash: { session: "sess-aaaa-1111" }, studioCtx: { hash: "h", session: "sess-aaaa-1111" } }); };
  test("drops every pointer to the old session, once", () => {
    const { store, th } = make(); fill(store, th.id);
    assert.equal(store.clearCliSessions(th.id), true);
    const t = store.getThread(th.id);
    assert.deepEqual([t.cliSessions, t.cliSessionModels, t.resumeSessionId, "queenCtxHash" in t, "studioCtx" in t], [{}, {}, null, false, false]);
    assert.equal(store.clearCliSessions(th.id), false, "nothing left to clear"); assert.equal(store.clearCliSessions("thr_none"), false);
  });
  test("a failed save puts everything back", () => {
    const { store, th } = make(); fill(store, th.id); const before = structuredClone(store.getThread(th.id));
    const save = store.saveRows; store.saveRows = () => { throw new Error("disk full"); };
    assert.throws(() => store.clearCliSessions(th.id), /disk full/); store.saveRows = save;
    assert.deepEqual(store.getThread(th.id), before);
  });
});

/** One chat with a Claude Queen. reply(i, opts) -> what run number i (from 1) answers. */
function hive(reply) {
  const dir = tmp(); const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "s.json"), storage: "json" });
  const th = store.addThread({ title: "t" }); const runs = []; const events = [];
  store.updateSettings({ taskModels: { queen: { providerId: "claude", model: "", effort: "high" } } });
  const providers = { claude: { id: "claude", label: "Claude", tier: "flagship", runner: "claude", binPath: "fake", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn", available: true, model: "claude-opus-5-6" } };
  const orch = new Orchestrator({
    store, launchStaggerMs: 0, emit: (type, data) => events.push({ type, ...data }),
    getRouterState: async () => buildRouterState({ providers, order: ["claude"], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
    runners: { startRun: (o) => { runs.push(o); const i = runs.length; return { runId: `r${i}`, pid: null, promise: Promise.resolve({ ok: true, text: `REPLY_TO_USER:\nanswer ${i}`, steps: [], sessionId: `sess-000${i}-aaaa`, ...reply(i, o) }) }; }, stopRun: async () => true },
  });
  return { store, th, orch, runs, events, session: () => store.cliSessionFor(th.id, "claude"), rotated: () => events.filter((e) => e.phase === "session_rotated") };
}

describe("a Queen turn", () => {
  test("below the ceiling the session stays warm", async () => {
    const h = hive(() => ({ usage: usage(120_000) }));
    const q = await h.orch.runQueen({ threadId: h.th.id, prompt: "one" });
    assert.equal(q.sessionRotated, undefined); assert.equal(h.session(), "sess-0001-aaaa"); assert.equal(h.rotated().length, 0);
  });

  test("over it: the answer stays, the session goes, and the next turn starts fresh", async () => {
    const h = hive((i) => ({ usage: usage(i === 1 ? 210_000 : 30_000) }));
    await h.orch.handleMessage(h.th.id, "go", { chatText: "go" });
    assert.equal(h.session(), null);
    const said = h.store.getMessages(h.th.id).filter((m) => m.role === "queen").at(-1);
    assert.match(said.text, /answer 1/); assert.deepEqual(said.meta.sessionRotated, { tokens: 210_000, ceiling: 160_000 });
    assert.equal(h.rotated().length, 1); assert.ok(h.events.some((e) => e.type === "notice" && /new session/.test(e.text)));
    assert.equal(h.store.getThread(h.th.id).queenCtxHash, undefined, "the rules count as not sent yet");
    assert.ok((await h.orch.threadContext(h.th.id)).usedTokens < 160_000, "the meter no longer shows the session that is gone");
    await h.orch.handleMessage(h.th.id, "and now", { chatText: "and now" });
    assert.equal(h.runs[1].resume ?? null, null); assert.equal(h.session(), "sess-0002-aaaa"); assert.equal(h.rotated().length, 1);
  });

  test("totals of many model calls are no window, and neither is a failed resume in front of the real run", async () => {
    const h = hive(() => ({ usage: usage(0, { inputTokens: 900_000, cumulative: true }) }));
    assert.equal((await h.orch.runQueen({ threadId: h.th.id, prompt: "one" })).sessionRotated, undefined); assert.equal(h.session(), "sess-0001-aaaa");
    const r = hive((i, o) => (o.resume ? { ok: false, text: "", sessionId: null, error: "No conversation found with session ID", usage: usage(0, { inputTokens: 300_000 }) } : { usage: usage(0, { inputTokens: 20_000 }) }));
    r.store.setCliSession(r.th.id, "claude", "sess-dead-beef", "claude-opus-5-6");
    const q = await r.orch.runQueen({ threadId: r.th.id, prompt: "two" });
    assert.equal(r.runs.length, 2); assert.equal(q.usage.inputTokens, 320_000, "the cost of both runs is kept"); assert.equal(q.sessionRotated, undefined); assert.equal(r.session(), "sess-0002-aaaa");
  });

  test("a chat that is big by itself is not rotated in a circle", async () => {
    const h = hive(() => ({ usage: usage(165_000) }));
    h.orch.threadContext = async () => ({ estimatedTokens: 130_000, usedTokens: 165_000, limitTokens: 400_000 });
    assert.equal((await h.orch.runQueen({ threadId: h.th.id, prompt: "one" })).sessionRotated, undefined); assert.equal(h.session(), "sess-0001-aaaa");
  });

  test("sessions that cannot be cleared are reported and never marked as gone", async () => {
    const h = hive(() => ({ usage: usage(210_000) })); h.store.clearCliSessions = () => { throw new Error("disk full"); };
    const q = await h.orch.runQueen({ threadId: h.th.id, prompt: "one" });
    assert.equal(q.ok, true); assert.equal(q.sessionRotated, undefined); assert.ok(h.events.some((e) => e.type === "error" && /disk full/.test(e.error)));
  });

  test("a run ended for its pictures: its window is gone too, but the size of a live second session is shown", async () => {
    const shots = (o) => { for (let i = 0; i < 20; i++) o.onEvent({ type: "tool", name: "Read", detail: `C:/shots/s${i}.png` }); };
    const twice = hive((_i, o) => { shots(o); return { usage: usage(90_000) }; });
    const q = await twice.orch.runQueen({ threadId: twice.th.id, prompt: "look" });
    assert.equal(twice.session(), null); assert.equal(q.sessionRotated?.tokens, 90_000);
    const once = hive((i, o) => { if (i === 1) shots(o); return i === 1 ? { ok: false, text: "", usage: usage(90_000) } : { usage: usage(25_000) }; });
    const ok = await once.orch.runQueen({ threadId: once.th.id, prompt: "look" });
    assert.equal(once.runs.length, 2); assert.equal(once.session(), "sess-0002-aaaa"); assert.equal(ok.sessionRotated, undefined); assert.equal(ok.usage.contextTokens, 25_000);
  });

  test("the mark travels with the reply", () => {
    assert.deepEqual(queenActivityMeta({ sessionRotated: { tokens: 5, ceiling: 4 } }), { sessionRotated: { tokens: 5, ceiling: 4 } });
    assert.deepEqual(queenActivityMeta({}), {});
  });
});

test("Compact now on a chat with nothing to fold starts a new Queen session instead", async (t) => {
  const dir = tmp(); const TOKEN = "v111-ceiling-token";
  const app = await startServer({
    port: 0, dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json"), homeDir: dir, accessToken: TOKEN, startScheduler: false,
    telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(dir, "none", k)])),
    discover: async () => ({ clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
    hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null }, runners: { startRun: () => { throw new Error("no run expected"); }, stopRun: async () => true, killAll: async () => [] },
  });
  t.after(() => app.close());
  const th = app.store.addThread({ title: "short" }); app.store.addMessage(th.id, { role: "user", text: "hi" }); app.store.setCliSession(th.id, "claude", "sess-aaaa-1111");
  const compact = async () => { const r = await fetch(`${app.url}/api/threads/${th.id}/compact`, { method: "POST", headers: { "x-royalswarm-token": TOKEN, "content-type": "application/json" }, body: "{}" }); assert.equal(r.status, 200); return r.json(); };
  const first = await compact(); assert.deepEqual([first.compacted, first.sessionReset], [false, true]); assert.equal(app.store.cliSessionFor(th.id, "claude"), null); assert.equal(app.store.getMessages(th.id).length, 1);
  const again = await compact(); assert.deepEqual([again.compacted, again.sessionReset], [false, undefined]);

  // the size of the session that is gone leaves the meter at once, and stays away after a reload
  const reply = app.store.addMessage(th.id, { role: "queen", text: "big", usage: usage(210_000) }); app.store.addMessage(th.id, { role: "worker", text: "bee", usage: usage(90_000) }); app.store.setCliSession(th.id, "claude", "sess-bbbb-2222");
  assert.equal((await app.orchestrator.threadContext(th.id)).real.windowTokens > 200_000, true);
  const third = await compact(); assert.equal(third.sessionReset, true); assert.equal(third.real.windowTokens, null); assert.ok(third.usedTokens < 60_000, String(third.usedTokens));
  const marks = () => app.store.getMessages(th.id).map((m) => m.meta?.sessionRotated || null);
  assert.deepEqual(marks(), [null, { tokens: 0, ceiling: 0, reason: "manual" }, null]);
  // a reply that is marked already keeps its own mark, and a mark that cannot be saved does not fail the request
  app.store.updateMessageMeta(th.id, reply.id, { sessionRotated: { tokens: 210_000, ceiling: 160_000 } }); app.store.setCliSession(th.id, "claude", "sess-cccc-3333");
  assert.equal((await compact()).sessionReset, true); assert.deepEqual(marks()[1], { tokens: 210_000, ceiling: 160_000 });
  app.store.addMessage(th.id, { role: "queen", text: "again", usage: usage(50_000) }); app.store.setCliSession(th.id, "claude", "sess-dddd-4444");
  const save = app.store.updateMessageMeta; app.store.updateMessageMeta = () => { throw new Error("disk full"); };
  try { assert.equal((await compact()).sessionReset, true); } finally { app.store.updateMessageMeta = save; }
});
