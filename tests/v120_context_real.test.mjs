// v1.2.0 System A (CTX-11): real context limits, no double 95%, real usage from every CLI, numeric choices only.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  modelCaps, resolveContext, contextModelKey, modelContextLimit, computeThreadContext, queenSessionCeiling, queenSessionOverCeiling,
  AUTO_COMPACT_PRESETS, fmtTokens, optionLabel,
} from "../server/context_meter.mjs";
import { createStreamParser, usageFromEvent, usageContextTokens, buildClaudeArgs, buildCodexArgs, buildRunInvocation, runLocal, codexRolloutUsage, startRun } from "../server/runners.mjs";
import { normalizeUsage, normalizeContextSettings, StateStore } from "../server/state_store.mjs";
import { sumUsage } from "../server/orchestrator.mjs";
import { probeLocalEndpoint, probeClaudeAutocompact } from "../server/discovery.mjs";

const K = 1000;
const line = (o) => JSON.stringify(o);
const tmp = (t, name) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `v120-${name}-`)); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

describe("one capability table", () => {
  test("Claude: 1M models offer 100K to 1M with 400K preselected, Haiku stops at 200K", () => {
    for (const model of ["claude-opus-5-6", "claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-5-6"]) {
      const c = modelCaps({ providerId: "claude", runner: "claude", model });
      assert.deepEqual([...c.options], [100 * K, 200 * K, 300 * K, 400 * K, 500 * K, 750 * K, 1000 * K], model);
      assert.deepEqual([c.max, c.min, c.defaultTokens, c.knob], [1000 * K, 100 * K, 400 * K, "autocompact"], model);
    }
    const h = modelCaps({ providerId: "claude", runner: "claude", model: "claude-haiku-4-5" });
    assert.deepEqual([[...h.options], h.max, h.defaultTokens], [[100 * K, 200 * K], 200 * K, 200 * K]);
  });

  test("Codex: the four pairs are exact, and 95% is taken once", () => {
    for (const [raw, usable, compact] of [[64_000, 60_800, 54_400], [272_000, 258_400, 231_200], [500_000, 475_000, 425_000], [872_000, 828_400, 741_200]]) {
      const r = resolveContext({ hint: { providerId: "codex", model: "gpt-6.3-astra" }, picked: raw });
      assert.deepEqual([r.configured, r.usable, r.compactAt], [raw, usable, compact], String(raw));
      const seen = resolveContext({ hint: { providerId: "codex", model: "gpt-6.3-astra", reported: { tokens: usable, usable: true } }, picked: raw });
      assert.equal(seen.usable, usable, "a window Codex reported is usable already");
      assert.equal(seen.measured, true);
    }
    const r = resolveContext({ hint: { providerId: "codex", model: "gpt-6.3-astra", reported: { tokens: 258_400, usable: true } } });
    assert.notEqual(r.usable, 245_480, "double 95%");
    assert.deepEqual([...modelCaps({ providerId: "codex", model: "gpt-6.3-astra" }).options], [32, 64, 128, 272, 400, 500, 872].map((n) => n * K));
    for (const m of ["gpt-6.3-astra", "gpt-6-sol", "gpt-6-luna"]) assert.equal(modelCaps({ providerId: "codex", model: m }).defaultTokens, 272 * K, m);
    for (const m of ["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.1-terra"]) assert.equal(modelCaps({ providerId: "codex", model: m }).defaultTokens, 500 * K, m);
  });

  test("Gemini, Ollama, LM Studio and unknown seats", () => {
    const g = modelCaps({ providerId: "gemini", runner: "agy", model: "gemini-4-neon" });
    assert.deepEqual([[...g.options], g.defaultTokens, g.knob], [[100, 200, 300, 400, 500, 750, 960].map((n) => n * K), 960 * K, "rsds"]);
    const o = modelCaps({ providerId: "ollama", runner: "local", localKind: "ollama", model: "llama:7b", localMaxLength: 40_960 });
    assert.deepEqual([[...o.options], o.max, o.defaultTokens, o.knob], [[2048, 4096, 8192, 16_384, 32_768], 40_960, 32_768, "num_ctx"]);
    assert.equal(modelCaps({ providerId: "ollama", localKind: "ollama", localMaxLength: 131_072, localContextLength: 8192 }).defaultTokens, 8192, "the loaded size is the default");
    const l = modelCaps({ providerId: "lmstudio", localKind: "lmstudio", localContextLength: 16_384 });
    assert.deepEqual([[...l.options], l.defaultTokens, l.knob], [[], 16_384, null]);
    assert.deepEqual([...modelCaps({ providerId: "qwen" }).options], []);
  });

  test("option labels are bare numbers", () => {
    for (const hint of [{ providerId: "claude" }, { providerId: "codex" }, { providerId: "gemini" }, { providerId: "ollama", localKind: "ollama", localMaxLength: 131_072 }])
      for (const n of modelCaps(hint).options) assert.match(optionLabel(n), /^\d+(?:\.\d+)?[KM]$/, String(n));
    assert.equal(optionLabel(32_768), "32K"); assert.equal(optionLabel(1_000_000), "1M"); assert.equal(optionLabel(64_000), "64K");
  });

  test("a saved number is clamped when used, and a smaller Codex window is never learned as the maximum", () => {
    const h = { providerId: "claude", model: "claude-haiku-4-5" };
    const r = resolveContext({ hint: h, picked: 750 * K });
    assert.deepEqual([r.configured, r.saved, r.clamped], [200 * K, 750 * K, true]);
    assert.equal(resolveContext({ hint: h, picked: 5 * K }).configured, 100 * K);
    const small = { providerId: "codex", model: "gpt-6.3-astra", reported: { tokens: 60_800, usable: true } };
    assert.equal(modelCaps(small).max, 872 * K);
    assert.equal(resolveContext({ hint: small, picked: 272 * K }).usable, 258_400, "the report of another choice does not count");
    assert.equal(resolveContext({ hint: { ...h, model: "claude-opus-5-6", reported: { tokens: 200 * K } }, picked: 750 * K }).usable, 200 * K, "Claude reports the model's own window");
  });

  test("defaults keep their trigger, a pick compacts at 85%, the old saved value is the fallback", () => {
    const claude = { providerId: "claude", model: "claude-opus-5-6" };
    assert.deepEqual([resolveContext({ hint: claude }).compactAt, resolveContext({ hint: claude, picked: 400 * K }).compactAt], [400 * K, 340 * K]);
    assert.equal(resolveContext({ hint: claude, autoCompactAt: 500 * K }).usable, 500 * K);
    assert.equal(resolveContext({ hint: claude, autoCompactAt: 500 * K, picked: 200 * K }).usable, 200 * K);
    assert.equal(resolveContext({ hint: { providerId: "codex" } }).compactAt, 231_200);
    assert.ok(AUTO_COMPACT_PRESETS.includes("auto"));
    assert.equal(modelContextLimit({ providerId: "codex" }), 258_400);
  });

  test("Queen ceiling: the default results stay, only a pick lifts it", () => {
    assert.deepEqual([queenSessionCeiling(1000 * K), queenSessionCeiling(400 * K), queenSessionCeiling(200 * K), queenSessionCeiling(0)], [160 * K, 160 * K, 130 * K, 160 * K]);
    assert.equal(queenSessionCeiling(750 * K, 750 * K), 637_500);
    assert.equal(queenSessionOverCeiling({ windowTokens: 300 * K, limitTokens: 750 * K, freshTokens: 20 * K, pickedTokens: 750 * K }), false);
    assert.equal(queenSessionOverCeiling({ windowTokens: 300 * K, limitTokens: 400 * K, freshTokens: 20 * K }), true);
  });

  test("one key per runner and model", () => {
    assert.equal(contextModelKey({ providerId: "fable", model: "claude-fable-5-2" }), "claude:claude-fable-5-2");
    assert.equal(contextModelKey({ providerId: "ollama", runner: "local", model: "llama:7b" }), "local:llama:7b");
  });
});

describe("the meter", () => {
  const reply = (usage, extra = {}) => ({ role: "queen", text: "a", at: 5, usage, ...extra });
  test("a measured window beats a bigger estimate, and the five parts never pass it", () => {
    const messages = [{ role: "user", text: "x".repeat(400_000), at: 1 }, reply({ inputTokens: 30_000, outputTokens: 10, contextTokens: 30_010, contextWindow: 1_000_000 })];
    const c = computeThreadContext({ messages, modelHint: { providerId: "claude", model: "claude-opus-5-6" } });
    assert.equal(c.usedTokens, 30_010);
    assert.equal(Object.keys(c.breakdown).length, 5);
    assert.ok(Object.values(c.breakdown).reduce((a, b) => a + b, 0) <= c.usedTokens);
    assert.equal(c.windowMeasured, true);
  });
  test("a trim by the prompt size alone does not compact a live session (A7), but stays reported", () => {
    const messages = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "queen" : "user", text: "y".repeat(9_000), at: i + 1 }));
    messages.push(reply({ inputTokens: 90_000, outputTokens: 10, contextTokens: 90_010 }, { at: 99 }));
    const base = { messages, modelHint: { providerId: "claude", model: "claude-opus-5-6" }, maxPromptBytes: 180 * 1024 };
    const live = computeThreadContext({ ...base, liveSession: true }); const cold = computeThreadContext(base);
    assert.ok(live.byteTrimmed > 0); assert.equal(live.needsCompact, false); assert.equal(cold.needsCompact, true);
    const full = [...messages.slice(0, -1), reply({ inputTokens: 410_000, outputTokens: 1, contextTokens: 410_001 }, { at: 99 })];
    assert.equal(computeThreadContext({ ...base, messages: full, liveSession: true }).needsCompact, true);
  });
  test("choices carry numbers only", () => {
    const c = computeThreadContext({ messages: [{ text: "hi" }], modelHint: { providerId: "codex", model: "gpt-6.3-astra" }, picked: 64_000 });
    assert.deepEqual(c.presets.map((p) => p.label), ["32K", "64K", "128K", "272K", "400K", "500K", "872K"]);
    assert.deepEqual([c.limitTokens, c.configuredTokens, c.compactAtTokens, c.pickedTokens], [60_800, 64_000, 54_400, 64_000]);
  });
});

describe("usage from every CLI", () => {
  test("Claude: only the exact model's window is read, never the biggest one", () => {
    const p = createStreamParser("claude", { model: "claude-opus-5-6" });
    p.push(line({ type: "result", result: "OK", usage: { input_tokens: 2, output_tokens: 4 }, modelUsage: { "claude-haiku-4-5": { contextWindow: 200_000, maxOutputTokens: 32_000 }, "claude-opus-5-6": { contextWindow: 1_000_000, maxOutputTokens: 128_000, thinkingTokens: 7 } } }));
    const u = p.finish().usage;
    assert.deepEqual([u.contextWindow, u.maxOutputTokens, u.thinkingTokens, u.windowIsUsable], [1_000_000, 128_000, 7, undefined]);
    const other = createStreamParser("claude", { model: "claude-sonnet-5-6" });
    other.push(line({ type: "result", result: "OK", usage: { input_tokens: 2 }, modelUsage: { "claude-haiku-4-5": { contextWindow: 200_000 } } }));
    assert.equal(other.finish().usage.contextWindow, undefined);
  });
  test("Codex: reasoning is inside the output already, the reported window is usable", () => {
    assert.equal(usageFromEvent({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 50, reasoning_output_tokens: 30 } }).outputTokens, 50);
    const u = usageFromEvent({ msg: { type: "token_count", info: { total_token_usage: { input_tokens: 100, output_tokens: 5 }, last_token_usage: { total_tokens: 60 }, model_context_window: 60_800 } } });
    assert.deepEqual([u.contextTokens, u.contextWindow, u.windowIsUsable], [60, 60_800, true]);
  });
  test("Codex session file: found by its exact id, read from the end, never the newest one", (t) => {
    const home = tmp(t, "codex"); const dir = path.join(home, "sessions", "2026", "12", "30"); fs.mkdirSync(dir, { recursive: true });
    const id = "01a2c569-2bf6-7da1-9f41-4f20d79ae668";
    const count = (win, total) => line({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: total - 5, output_tokens: 5, total_tokens: total }, model_context_window: win } } });
    fs.writeFileSync(path.join(dir, `rollout-2026-12-30T05-25-34-${id}.jsonl`), [count(60_800, 100), line({ pad: "z".repeat(200_000) }), count(60_800, 15_862), line({ type: "event_msg", payload: { type: "task_complete", pad: "z".repeat(70_000) } }), ""].join("\n"));
    fs.writeFileSync(path.join(dir, "rollout-2026-12-30T09-00-00-01a2c569-ffff-7da1-9f41-4f20d79ae668.jsonl"), `${count(828_400, 9)}\n`);
    assert.deepEqual(codexRolloutUsage(id, { codexHome: home }), { contextTokens: 15_862, contextWindow: 60_800, windowIsUsable: true });
    assert.equal(codexRolloutUsage("01a2c569-0000-7da1-9f41-4f20d79ae668", { codexHome: home }), null);
    assert.equal(codexRolloutUsage("../../x", { codexHome: home }), null);
  });
  test("agy: thinking is inside the output, and a step without text still counts", () => {
    const p = createStreamParser("agy");
    const u = { input_tokens: 2379, output_tokens: 85, thinking_tokens: 68, cache_read_tokens: 100, total_tokens: 2564 };
    p.push(line({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", usage: u } }));
    assert.equal(p.finish().usage.contextTokens, 2564);
    p.push(line({ event: "result", result: { status: "SUCCESS", response: "OK", usage: u } }));
    const got = p.finish().usage;
    assert.deepEqual([got.inputTokens, got.cacheReadTokens, got.outputTokens, got.thinkingTokens, got.contextTokens], [2379, 100, 85, 68, 2564]);
  });
  test("Codex: a resumed run that never names its session still gets the window of that session, and keeps its id", async (t) => {
    const home = tmp(t, "resumed"); const id = "01a2c569-2bf6-7da1-9f41-4f20d79ae668"; const dir = path.join(home, "sessions", "2026", "12", "30"); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `rollout-2026-12-30T05-25-34-${id}.jsonl`), `${line({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 15_862 }, model_context_window: 60_800 } } })}\n`);
    const go = (name, last, resume) => {
      const js = path.join(home, `${name}.js`); const lines = [{ type: "item.completed", item: { type: "command_execution", command: "dir" } }, { type: "item.completed", item: { type: "agent_message", text: "Done." } }, last];
      fs.writeFileSync(js, `process.stdin.resume(); for (const l of ${JSON.stringify(lines.map(line))}) console.log(l); process.exit(0);`);
      const win = process.platform === "win32"; const bin = path.join(home, win ? `${name}.cmd` : `${name}.sh`); // the form of an npm shim
      fs.writeFileSync(bin, win ? `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.js" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
      return startRun({ provider: { id: "codex", runner: "codex", model: "gpt-6.3-astra", binPath: bin }, prompt: "go", cwd: home, readOnly: true, resume, accountEnv: { CODEX_HOME: home } }).promise;
    };
    const done = { type: "turn.completed", usage: { input_tokens: 900_000, output_tokens: 50 } };
    const r = await go("resumed", done, id); assert.equal(r.ok, true, r.stderr);
    assert.deepEqual([r.sessionId, r.usage.contextTokens, r.usage.contextWindow, r.usage.windowIsUsable, r.usage.cumulative ?? false, r.usage.usageSource], [id, 15_862, 60_800, true, false, "session_file"]);
    const fresh = await go("fresh", done, null); assert.deepEqual([fresh.sessionId, fresh.usage.cumulative, fresh.usage.contextWindow], [null, true, undefined]);
    const bad = await go("failed", { type: "turn.failed", error: { message: "no such session" } }, id); assert.deepEqual([bad.ok, bad.sessionId], [false, null], "a failed resume keeps no session");
  });
  test("agy: the total of a whole run is no window", () => {
    const p = createStreamParser("agy"); p.push(line({ event: "result", result: { status: "SUCCESS", response: "OK", usage: { input_tokens: 900_000, output_tokens: 85, cache_read_tokens: 100 } } }));
    const u = normalizeUsage(p.finish().usage); assert.deepEqual([u.cumulative, u.contextTokens, u.inputTokens], [true, undefined, 900_000]);
    assert.equal(computeThreadContext({ messages: [{ role: "user", text: "a" }, { role: "queen", text: "OK", usage: u }], modelHint: { providerId: "gemini" } }).usedTokens < 100_000, true);
  });
  test("the window survives saving and adding up, and is never summed", () => {
    const a = normalizeUsage({ inputTokens: 1, outputTokens: 1, contextWindow: 258_400, windowIsUsable: true, maxOutputTokens: 9, thinkingTokens: 3, usageSource: "stream" });
    assert.deepEqual([a.contextWindow, a.windowIsUsable, a.maxOutputTokens, a.thinkingTokens, a.usageSource], [258_400, true, 9, 3, "stream"]);
    const s = sumUsage(a, { ...a, contextWindow: 60_800 });
    assert.deepEqual([s.contextWindow, s.windowIsUsable, s.maxOutputTokens, s.thinkingTokens, s.inputTokens], [60_800, true, 9, 6, 2]);
    assert.equal(sumUsage(a, { inputTokens: 1, contextWindow: 1_000_000 }).windowIsUsable, undefined, "the flag belongs to its own window");
    assert.doesNotMatch(fs.readFileSync(new URL("../server/orchestrator.mjs", import.meta.url), "utf8"), /\baddUsage\b/);
    assert.equal(usageContextTokens({ contextTokens: 5, contextWindow: 9 }), 5);
  });
});

describe("the number reaches the CLI", () => {
  test("Claude: --autocompact in both calls, fresh and resumed, only when this build knows it", () => {
    const run = (o) => buildRunInvocation({ model: "claude-opus-5-6", contextTokens: 200_000, ...o, provider: { runner: "claude", claudeAutocompact: true, ...o.provider } }).args.join(" ");
    assert.match(run({}), /--autocompact 200000/); assert.match(run({ resume: "s1", readOnly: true }), /--autocompact 200000/);
    assert.match(run({ noSubagents: true }), /--autocompact 200000/);
    assert.doesNotMatch(run({ provider: { claudeAutocompact: false } }), /--autocompact/);
    assert.match(buildClaudeArgs({ autocompact: 5_000 }).join(" "), /--autocompact 100000/);
    assert.doesNotMatch(buildClaudeArgs({}).join(" "), /--autocompact/);
  });
  test("Codex: both keys on fresh and resumed runs", () => {
    for (const resume of [null, "abc"]) {
      const s = buildCodexArgs({ model: "gpt-6.3-astra", contextTokens: 272_000, resume }).join(" ");
      assert.match(s, /-c model_context_window=272000 -c model_auto_compact_token_limit=244800/);
    }
    assert.doesNotMatch(buildCodexArgs({}).join(" "), /model_context_window/);
  });
  test("the --help probe is cached per build and fails closed", async (t) => {
    const f = path.join(tmp(t, "probe"), "claude.exe"); fs.writeFileSync(f, "x");
    let n = 0; const execImpl = async () => { n++; return { stdout: "  --autocompact <tokens>  ..." }; };
    assert.equal(await probeClaudeAutocompact(f, { execImpl }), true); assert.equal(await probeClaudeAutocompact(f, { execImpl }), true); assert.equal(n, 1);
    const g = `${f}2`; fs.writeFileSync(g, "x");
    assert.equal(await probeClaudeAutocompact(g, { execImpl: async () => ({ stdout: "--model" }) }), false);
  });
  test("Ollama: num_ctx is sent, the last chunk's counts come back, the maximum is discovered (mock server)", async (t) => {
    const bodies = [];
    const srv = http.createServer((req, res) => {
      let b = ""; req.on("data", (d) => { b += d; }); req.on("end", () => {
        const j = b ? JSON.parse(b) : null; bodies.push([req.url, j]);
        if (req.url === "/api/tags") return res.end(line({ models: [{ name: "demo:7b", size: 5 }, { name: "mini:1b", size: 5 }] }));
        if (req.url === "/api/ps") return res.end(line({ models: [{ name: "demo:7b", context_length: 8192 }] }));
        if (req.url === "/api/show") return res.end(line({ model_info: { "general.architecture": "demo", "demo.context_length": 131_072 } }));
        res.write(`${line({ message: { content: "Hi" } })}\n`);
        return res.end(`${line({ message: { content: "" }, done: true, prompt_eval_count: 70, eval_count: 9 })}\n`);
      });
    });
    await new Promise((r) => { srv.listen(0, "127.0.0.1", r); }); t.after(() => srv.close());
    const baseUrl = `http://127.0.0.1:${srv.address().port}`;
    const r = await runLocal({ baseUrl, model: "demo:7b", prompt: "x", contextTokens: 8192 });
    assert.deepEqual(bodies[0][1].options, { num_ctx: 8192 });
    assert.deepEqual([r.text, r.usage.inputTokens, r.usage.outputTokens, r.usage.contextTokens, r.usage.contextWindow], ["Hi", 70, 9, 79, 8192]);
    await runLocal({ baseUrl, model: "demo:7b", prompt: "x" });
    assert.equal(bodies[1][1].options, undefined);
    const ep = await probeLocalEndpoint({ id: "ollama", kind: "ollama", baseUrl }, { hmdPort: 1 });
    assert.deepEqual([ep.modelContextLengths["demo:7b"], ep.modelMaxContextLengths["demo:7b"], ep.modelContextLengths["mini:1b"]], [8192, 131_072, undefined]);
  });
});

describe("saving", () => {
  test("byModel merges per key, null removes, the key is left out when empty, old values stay", () => {
    const one = normalizeContextSettings({ byModel: { "claude:claude-opus-5-6": 750_000 } });
    assert.deepEqual(one, { autoCompactAt: "auto", byModel: { "claude:claude-opus-5-6": 750_000 } });
    const two = normalizeContextSettings({ byModel: { "codex:gpt-6.3-astra": 64_000 } }, one);
    assert.equal(Object.keys(two.byModel).length, 2);
    assert.deepEqual(normalizeContextSettings({ byModel: { "claude:claude-opus-5-6": null } }, one), { autoCompactAt: "auto" });
    for (const bad of ["400K", 1.5, -1, 0, true]) assert.throws(() => normalizeContextSettings({ byModel: { "claude:x": bad } }), /whole number/, String(bad));
    assert.throws(() => normalizeContextSettings({ byModel: { nokey: 5 } }));
    assert.throws(() => normalizeContextSettings({ byModel: [] }));
  });
  test("one damaged entry is dropped alone when the state loads", (t) => {
    const dir = tmp(t, "load"); const mk = () => new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "board.json") });
    const s = mk(); s.setContextSettings({ autoCompactAt: 500_000, byModel: { "claude:claude-opus-5-6": 750_000 } });
    const f = path.join(dir, "state.json"); const raw = JSON.parse(fs.readFileSync(f, "utf8"));
    raw.settings.context.byModel["codex:x"] = "lots"; fs.writeFileSync(f, JSON.stringify(raw));
    assert.deepEqual(mk().getContextSettings(), { autoCompactAt: 500_000, byModel: { "claude:claude-opus-5-6": 750_000 } });
  });
});
assert.equal(fmtTokens(1_000_000), "1M");
