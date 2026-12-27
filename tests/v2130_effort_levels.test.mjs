// v2.13.0 (MOD-06): the effort levels each CLI really has, on the real command line, and never a silent downgrade.
// No CLI starts and no quota is used: every check reads the arguments a run would get.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildModelCatalog, canonicalDirectModel, CLI_MODELS, closestEffort, MODEL_EFFORTS, probeCodexEffortFlag, seatModelEntry } from "../server/discovery.mjs";
import { defaultCouncil } from "../server/council_presets.mjs";
import { readCodexModelsCache } from "../server/model_updater.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { buildAgyArgs, buildRunInvocation, NO_EFFORT, sentEffort } from "../server/runners.mjs";
import { StateStore } from "../server/state_store.mjs";

const temps = [];
after(() => { for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ } } });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2130-eff-")); temps.push(d); return d; };
const CLIS = {
  claude: { id: "claude", cli: "claude", runner: "claude", binPath: "x" }, fable: { id: "fable", cli: "claude", runner: "claude", binPath: "x" },
  codex: { id: "codex", cli: "codex", runner: "codex", binPath: "x" }, gemini: { id: "gemini", cli: "agy", runner: "agy", binPath: "x" }, gclaude: { id: "gclaude", cli: "agy", runner: "agy", binPath: "x" },
};
const argsOf = (id, model, effort, o = {}) => buildRunInvocation({ provider: { ...CLIS[id], ...(o.provider || {}) }, fullPrompt: "p", model, effort, readOnly: true, tmpDir: tmp(), ...o.run }).args;
const flag = (a, name = "--effort") => (a.includes(name) ? a[a.indexOf(name) + 1] : null);
const levels = (cli, model) => [...CLI_MODELS[cli].models.find((m) => m.model === model).efforts];
const L4 = ["low", "medium", "high", "xhigh"];

describe("the real levels of each model", () => {
  test("Opus and Fable up to Max, Neon up to Extra, Astra up to Ultra", () => {
    assert.deepEqual([...MODEL_EFFORTS], [...L4, "max", "ultra"]);
    for (const m of ["claude-opus-5-6", "claude-fable-5-2", "claude-sonnet-5-6"]) assert.deepEqual(levels("claude", m), [...L4, "max"], m);
    assert.deepEqual(levels("claude", "claude-haiku-4-5"), []); assert.deepEqual(levels("agy", "gemini-4-neon"), L4); assert.deepEqual(levels("codex", "gpt-6.3-astra"), [...L4, "max", "ultra"]);
  });
  test('"persistent" and Ultracode are nowhere: not in the lists, the Codex cache or a thread', () => {
    assert.doesNotMatch(JSON.stringify(CLI_MODELS), /persistent|ultracode/i);
    assert.throws(() => canonicalDirectModel({ providerId: "codex", model: "gpt-6.3-astra", effort: "persistent" }, buildModelCatalog({ codex: { ...CLIS.codex, available: true } })), /effort must be one of/);
    const f = path.join(tmp(), "models_cache.json"); fs.writeFileSync(f, JSON.stringify({ models: [{ slug: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", priority: 1, visibility: "list", supported_reasoning_levels: [...MODEL_EFFORTS, "persistent"].map((effort) => ({ effort })) }] }));
    assert.deepEqual([...readCodexModelsCache(f).models[0].efforts], [...MODEL_EFFORTS]);
  });
  test("the councils' default levels exist for their models: Max for three, Extra for Neon, Ultra never a default", () => {
    for (const p of Object.values(defaultCouncil().presets)) for (const s of p.seats) { assert.ok(seatModelEntry(CLIS[s.provider], s.model).efforts.includes(s.effort), `${s.id} ${s.effort}`); assert.notEqual(s.effort, "ultra"); }
    assert.deepEqual(defaultCouncil().presets.qrc.seats.map((s) => [s.id, s.effort]), [["astra", "max"], ["fable", "max"], ["opus", "max"], ["neon", "xhigh"]]);
    for (const c of Object.values(CLI_MODELS)) for (const m of c.models) assert.ok(!["max", "ultra"].includes(m.defaultEffort), `${m.model} starts at ${m.defaultEffort}`);
  });
});

describe("the command line", () => {
  test("every level of every Claude, Codex and Antigravity model arrives as it was chosen", () => {
    let n = 0;
    for (const [cli, ids] of [["claude", ["claude", "fable"]], ["codex", ["codex"]], ["agy", ["gemini", "gclaude"]]]) for (const m of CLI_MODELS[cli].models) for (const e of m.efforts) {
      const id = ids.find((x) => x === m.providerId) || ids[0]; assert.equal(flag(argsOf(id, m.model, e)), e, `${m.model} ${e}`); assert.equal(sentEffort(CLIS[id], m.model, e), e, `${m.model} ${e}`); n++;
    }
    assert.ok(n > 40, `${n} pairs`);
  });
  test("QRC: --effort max for Astra, Fable and Opus, --effort xhigh for Neon", () => {
    for (const s of defaultCouncil().presets.qrc.seats) { const a = argsOf(s.provider, s.model, s.effort); assert.equal(flag(a), s.id === "neon" ? "xhigh" : "max", s.id); assert.ok(!a.some((x) => /ultracode/i.test(x))); }
    assert.equal(flag(buildAgyArgs({ prompt: "p", model: "gemini-4-neon", effort: "xhigh" }), "--model"), "gemini-4-neon-xhigh");
  });
  test("Codex gets --effort, new and resumed; a build without it gets the old setting with the same level", () => {
    for (const resume of [null, "thread-1"]) {
      const a = argsOf("codex", "gpt-6.3-astra", "ultra", { run: { resume } }); assert.equal(flag(a), "ultra"); assert.ok(!a.join(" ").includes("model_reasoning_effort"));
      const old = argsOf("codex", "gpt-6.3-astra", "max", { run: { resume }, provider: { codexEffortFlag: false } }); assert.equal(flag(old), null); assert.ok(old.includes('model_reasoning_effort="max"'));
      assert.equal(flag(argsOf("codex", "gpt-6.3-astra", "max", { run: { resume }, provider: { codexEffortFlag: null } })), "max", "not known is not old");
    }
  });
  test("the check for the Codex flag reads the help once; a failed check stays unknown", async () => {
    let n = 0; const help = (text) => async () => { n++; return { stdout: text, code: 0, ok: true }; };
    const file = (name) => { const f = path.join(tmp(), name); fs.writeFileSync(f, "x"); return f; };
    const a = file("codex-a"); assert.equal(await probeCodexEffortFlag(a, { execImpl: help("Usage\n      --json\n      --effort <LEVEL>") }), true); await probeCodexEffortFlag(a, { execImpl: help("") }); assert.equal(n, 1);
    assert.equal(await probeCodexEffortFlag(file("codex-b"), { execImpl: help("Usage: codex exec resume [OPTIONS]\n  --json") }), false);
    assert.equal(await probeCodexEffortFlag(file("codex-c"), { execImpl: async () => { throw new Error("timeout"); } }), null);
  });
  test("a model without levels gets no flag", () => {
    assert.equal(flag(argsOf("claude", "claude-haiku-4-5", "max")), null); assert.equal(flag(argsOf("claude", "claude-opus-5-6", NO_EFFORT)), null); assert.equal(sentEffort(CLIS.claude, "claude-haiku-4-5", "max"), null);
  });
});

describe("a level the model lacks", () => {
  test("the nearest real level is taken, never the default in place of a higher wish", () => {
    assert.equal(closestEffort(L4, "max"), "xhigh"); assert.equal(closestEffort(L4, "ultra"), "xhigh"); assert.equal(closestEffort([...L4, "max"], "ultra"), "max"); assert.equal(closestEffort(["low", "medium", "high"], "max"), "high"); assert.equal(closestEffort([...L4, "max"], "max"), "max");
  });
  test("the bee card shows the level that ran, and the one that was asked for when they differ", async () => {
    const dir = tmp(); const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "b.json") }); const calls = [];
    const orch = new Orchestrator({ store, launchStaggerMs: 0, emit: () => {}, getRouterState: async () => ({ providers: {} }), runners: { startRun: (o) => { calls.push(o); return { runId: `r${calls.length}`, pid: 1, promise: Promise.resolve({ ok: true, text: "x", steps: [] }) }; }, stopRun: async () => ({ ok: true }), listRuns: () => [] } });
    const go = (id, model, effort) => orch.runJobSeat({ provider: CLIS[id], model, prompt: "x", cwd: dir, readOnly: true, role: "council", effort });
    await go("codex", "gpt-6.3-astra", "max"); await go("gemini", "gemini-4-neon", "max");
    const [astra, neon] = store.state.workers.slice(-2); assert.equal(calls[0].effort, "max"); assert.equal(astra.effort, "max"); assert.equal(astra.effortAsked, undefined); assert.equal(neon.effort, "xhigh"); assert.equal(neon.effortAsked, "max"); store.close?.();
  });
  test("settings keep Max and Ultra through a restart", () => {
    const dir = tmp(); const boot = () => new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "b.json") }); const s = boot(); const c = defaultCouncil(); c.presets.hc.seats[0].effort = "ultra"; c.presets.hc.seats[2].effort = "max";
    s.updateSettings({ council: c }); s.saveNow?.(); s.flush?.(); s.close?.(); const again = boot(); assert.deepEqual(again.state.settings.council.presets.hc.seats.map((x) => x.effort), ["ultra", "high", "max", "high"]); again.close?.();
  });
});
