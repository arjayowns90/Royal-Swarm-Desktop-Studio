// v1.2.0 (CTX-12): the chosen number reaches the CLI and every bee: parsed, merged, clamped after the seat is known and again after a failover.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Orchestrator, parseQueenOutput, QUEEN_FORMAT } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { StateStore } from "../server/state_store.mjs";
import { planWave, cleanContextTokens } from "../server/wave_planner.mjs";
import { parseQueenDispatch, parseLeadReply } from "../server/studio.mjs";
import { runContext, windowPromptBytes } from "../server/context_meter.mjs";

const CLAUDE = { id: "claude", label: "Claude", runner: "claude", cli: "claude", model: "claude-opus-5-6", tier: "flagship", binPath: "C:/x/claude.exe", available: true, enabled: true, claudeAutocompact: true };
const CODEX = { id: "codex", label: "Codex", runner: "codex", cli: "codex", model: "gpt-6.3-astra", tier: "flagship", binPath: "C:/x/codex.exe", available: true, enabled: true };
const OLLAMA = { id: "ollama", label: "Ollama", runner: "local", localKind: "ollama", tier: "local", model: "demo:7b", modelMaxContextLengths: { "demo:7b": 131_072 }, available: true, enabled: true };
function rig(t, reply = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "v120-disp-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "board.json") });
  const starts = [];
  const runners = { startRun: (o) => { starts.push(o); return { runId: "r", pid: 1, promise: Promise.resolve({ ok: true, text: "done", steps: [], ...reply }) }; }, stopRun: async () => {} };
  const orch = new Orchestrator({ store, runners, getProviders: async () => ({ claude: CLAUDE, codex: CODEX, ollama: OLLAMA }) });
  orch.lastProviders = { claude: CLAUDE, codex: CODEX, ollama: OLLAMA };
  const th = store.addThread({ title: "T" });
  return { store, orch, starts, th, dir, run: (provider, o = {}) => orch.runProvider({ provider, prompt: "x", cwd: dir, effort: "low", readOnly: true, role: "worker", workerId: `w${starts.length}`, threadId: th.id, task: "t", ...o }) };
}

describe("parsing", () => {
  test("only a positive whole JSON number counts, in all three places", () => {
    for (const bad of ["200000", "200K", 1.5, 0, -5, true, null, 2 ** 60, [200000]]) assert.equal(cleanContextTokens(bad), null, String(bad));
    const q = (v) => parseQueenOutput(`REPLY_TO_USER:\nok\n\nDISPATCH_PLAN:\n\`\`\`json\n[{"task":"a","contextTokens":${v}}]\n\`\`\``).dispatch[0].contextTokens;
    assert.equal(q("200000"), 200_000); assert.equal(q('"200K"'), undefined); assert.equal(q('"--x"'), undefined);
    const d = (v) => parseQueenDispatch(`ok\n\nDEPT_DISPATCH:\n\`\`\`json\n{"departments":[{"dept":"a","brief":"b","contextTokens":${v}}]}\n\`\`\``).entries[0].contextTokens;
    assert.equal(d("64000"), 64_000); assert.equal(d('"64000"'), undefined);
    const l = (v) => parseLeadReply(`ok\n\nDEPT_DISPATCH:\n\`\`\`json\n{"tasks":[{"task":"b","contextTokens":${v}}]}\n\`\`\``).tasks[0].contextTokens;
    assert.equal(l("64000"), 64_000); assert.equal(l("1.5"), undefined);
    assert.match(QUEEN_FORMAT, /"contextTokens": 200000/);
  });
  test("merged tasks take the largest number", () => {
    const { planned } = planWave([{ name: "a", task: "edit a", owns: ["src/a.js"], contextTokens: 100_000 }, { name: "b", task: "edit a too", owns: ["src/a.js"], contextTokens: 300_000 }], { parallel: true, worktrees: true });
    assert.equal(planned.length, 1); assert.equal(planned[0].contextTokens, 300_000);
  });
});

describe("clamping", () => {
  const hint = { providerId: "claude", runner: "claude", model: "claude-opus-5-6" };
  test("never above the model or the user's number, never under the CLI's minimum", () => {
    assert.equal(runContext({ hint, asked: 5_000_000 }).used, 1_000_000);
    assert.equal(runContext({ hint, asked: 750_000, picked: 200_000 }).used, 200_000);
    assert.equal(runContext({ hint, asked: 8_000 }).used, 100_000);
    assert.equal(runContext({ hint }).used, 400_000);
    assert.equal(runContext({ hint: { ...hint, model: "claude-haiku-4-5" }, asked: 750_000 }).used, 200_000);
  });
});

describe("launch", () => {
  test("the number goes to the runner, and what was asked and used stands on the bee, never in its usage", async (t) => {
    const r = rig(t, { usage: { inputTokens: 5, outputTokens: 1 } });
    await r.run(CLAUDE, { contextTokens: 200_000, workerId: "wa" });
    assert.equal(r.starts[0].contextTokens, 200_000);
    const w = r.store.getWorker("wa");
    assert.deepEqual([w.contextAsked, w.contextUsed, w.contextKnob], [200_000, 200_000, "autocompact"]);
    assert.ok(!("contextUsed" in w.usage) && !("contextTokens" in w.usage));
    await r.run(CODEX, { contextTokens: 200_000 }); assert.equal(r.starts[1].contextTokens, 200_000);
    await r.run(CODEX); assert.equal(r.starts[2].contextTokens, 272_000);
    await r.run(OLLAMA); assert.equal(r.starts[3].contextTokens, 32_768);
    await r.run({ ...CLAUDE, claudeAutocompact: false }, { workerId: "wb" });
    assert.equal(r.starts[4].contextTokens, undefined); assert.equal(r.store.getWorker("wb").contextKnob, "rsds");
  });
  test("the user's saved number caps every bee on that model, also the seat a failover ends on", async (t) => {
    const r = rig(t); r.store.setContextSettings({ byModel: { "codex:gpt-6.3-astra": 64_000 } });
    const item = { task: "do it", taskType: "code", contextTokens: 500_000, readOnly: true };
    await r.orch.launchWorker(item, { ok: true, provider: CLAUDE, providerId: "claude" }, { workerId: "a", threadId: r.th.id, project: null, manual: false, heavy: false });
    await r.orch.launchWorker(item, { ok: true, provider: CODEX, providerId: "codex" }, { workerId: "b", threadId: r.th.id, project: null, manual: false, heavy: false });
    assert.deepEqual(r.starts.map((s) => s.contextTokens), [500_000, 64_000]);
    await r.orch.runSteered(item, { ok: true, provider: CODEX, providerId: "codex" }, { workerId: "b", threadId: r.th.id, project: null, manual: false, heavy: false, previous: { sessionId: "s1" }, step: { kind: "followup", text: "go on" } });
    assert.deepEqual([r.starts[2].contextTokens, r.starts[2].resume], [64_000, "s1"]);
  });
  test("a small window shortens the prompt, and a task that cannot fit is refused in plain words", async (t) => {
    const r = rig(t);
    assert.ok(r.orch.promptCap({ providerId: "codex", runner: "codex", model: CODEX.model }, 32_000) <= windowPromptBytes(30_400));
    const res = await r.orch.launchWorker({ task: "y".repeat(120_000), taskType: "code", contextTokens: 32_000, readOnly: true }, { ok: true, provider: CODEX, providerId: "codex" }, { workerId: "c", threadId: r.th.id, project: null, manual: false, heavy: false });
    assert.equal(res.blocked, true); assert.match(res.error, /too much for a context of 32,000/); assert.equal(r.starts.length, 0);
  });
});

describe("the chat's own limit", () => {
  test("a pick reaches history, ceiling and handoff hint; without one nothing moves", (t) => {
    const r = rig(t); const run = { providerId: "claude", runner: "claude", model: "claude-opus-5-6" };
    r.store.updateThread(r.th.id, { directModel: { providerId: "claude", model: "claude-opus-5-6", label: "Opus" } });
    assert.deepEqual(r.orch.queenLimit(r.th.id, run), { limitTokens: 400_000, pickedTokens: null });
    r.store.setContextSettings({ byModel: { "claude:claude-opus-5-6": 750_000 } });
    assert.deepEqual(r.orch.queenLimit(r.th.id, run), { limitTokens: 750_000, pickedTokens: 750_000 });
    assert.equal(r.orch.historyLimit(r.th.id, run), 750_000);
  });
  test("a resumed Queen session uses the number of the model it was started with, a fresh one that of the seat", async (t) => {
    const r = rig(t, { sessionId: "sess-0001-aaaa" }); const claude = { ...CLAUDE, capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, quotaGroup: "claude", defaultPrio: "burn" };
    r.store.updateSettings({ taskModels: { queen: { providerId: "claude", model: "", effort: "high" } } }); r.store.setContextSettings({ byModel: { "claude:claude-opus-5-5": 200_000, "claude:claude-opus-5-6": 750_000 } });
    r.orch.getRouterState = async () => buildRouterState({ providers: { claude }, order: ["claude"], protocol: "normal", safety: { ...r.store.getSafety(), apiKeyModeActive: false } });
    const seen = []; const go = () => r.orch.runQueen({ threadId: r.th.id, buildPrompt: async ({ resuming, runHint }) => { seen.push([resuming, runHint.model, r.orch.queenLimit(r.th.id, runHint).pickedTokens]); return "x"; } });
    r.store.setCliSession(r.th.id, "claude", "sess-0000-aaaa", "claude-opus-5-5"); await go(); r.store.clearCliSessions(r.th.id); await go();
    assert.deepEqual(seen, [[true, "claude-opus-5-5", 200_000], [false, "claude-opus-5-6", 750_000]]);
  });
  test("the window a CLI reported is remembered for exactly that choice", async (t) => {
    const r = rig(t, { usage: { inputTokens: 5, outputTokens: 1, contextWindow: 60_800, windowIsUsable: true } });
    await r.run(CODEX, { contextTokens: 64_000 });
    assert.equal(r.orch.contextNumbers({ providerId: "codex" }).measured, false, "272K was not measured by a 64K run");
    r.store.setContextSettings({ byModel: { "codex:gpt-6.3-astra": 64_000 } });
    const n = r.orch.contextNumbers({ providerId: "codex" });
    assert.deepEqual([n.measured, n.usable, n.caps.max], [true, 60_800, 872_000]);
  });
});
