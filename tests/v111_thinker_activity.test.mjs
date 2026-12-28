// v1.1.1 (WRK-24, WRK-35, WRK-38): no clock ends a Queen, Lead, council seat or read-only reviewer that still thinks. A run that goes
// in circles, sends only status messages or stays silent does end. Offline: hours are played through, CLIs and models are fakes.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { COUNCIL_META } from "../server/council_presets.mjs";
import { FABLE_TOOL_CAP, Orchestrator, classifyWorkerFailure } from "../server/orchestrator.mjs";
import { createActivityMonitor, createActivityTracker, isThinker, thinkerStallExtensions, THINKER_CHECK_SEC } from "../server/run_watch.mjs";
import * as runners from "../server/runners.mjs";
import { StateStore } from "../server/state_store.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v111-think-")); let seq = 0; const closers = [];
after(() => {
  for (const c of closers) { try { c(); } catch { /* already closed */ } }
  runners.configureSafety({}); runners.resetClaudeGate(); runners.resetLocalGate();
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ }
});
const tmp = (n) => { const d = path.join(root, `${n}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const LOOK = THINKER_CHECK_SEC * 1000;

let id = 0;
/** What Fable really sends: the counter goes on, the thinking text stays empty. */
const tokens = (delta = 50, o = {}) => ({ type: "system", subtype: "thinking_tokens", estimated_tokens: delta, estimated_tokens_delta: delta, uuid: `u${++id}`, ...o });
const redacted = () => ({ type: "assistant", message: { content: [{ type: "thinking", thinking: "", signature: `sig${++id}` }] } });
const read = (file = "a.js", out = "same") => { const i = `t${++id}`; return [{ type: "assistant", message: { content: [{ type: "tool_use", id: i, name: "Read", input: { file_path: file } }] } }, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: i, content: out }] } }]; };
const delta = (type, key, text, index = 0) => ({ type: "stream_event", event: { type: "content_block_delta", index, delta: { type, [key]: text } } });
const prose = (text) => delta("text_delta", "text", text);
const stop = (index = 0) => ({ type: "stream_event", event: { type: "content_block_stop", index } });
const hook = () => ({ type: "system", subtype: "hook_response", output: "ok" });
const feed = (t, ...evs) => { for (const e of evs.flat(3)) t.observe(e); return t; };
const softOf = (...evs) => { const s = feed(createActivityTracker({ thinker: true }), ...evs).snapshot(); return [s.softEvents, s.softRepeats]; };
/** look(...events) = what arrives in 2 minutes, then the check. */
function thinker(o = { thinker: true }, step = LOOK) {
  const t = createActivityTracker(o); const m = createActivityMonitor({ tracker: t, lastTool: () => "Read: a.js" }); let at = 0;
  return { t, m, look: (...evs) => { feed(t, ...evs); return m.check({ elapsedMs: (at += step) }); } };
}

describe("a thinker, looked at every 2 minutes", () => {
  test("Fable thinks for over an hour with hidden text: never ended", () => {
    const h = thinker(); feed(h.t, { type: "system", subtype: "init" }, read());
    for (let i = 0; i < 35; i++) { const c = h.look(tokens(150), i % 5 ? [] : redacted()); assert.equal(c.verdict, "active", c.text); if (i) assert.match(c.text, /thought \(\+150 tokens\)/); }
    assert.match(h.m.total(), /thought \(\+5250 tokens\)/);
  });
  test("three equal reads per look end it after 5 looks, however much it thinks in between", () => {
    const h = thinker(); h.look(read()); const seen = Array.from({ length: 5 }, () => h.look(read(), tokens(), read(), tokens(), read(), prose(`thought ${++id}\n`)));
    assert.deepEqual(seen.map((c) => c.verdict), ["repeating", "repeating", "repeating", "repeating", "stalled"]);
    assert.match(seen[4].error, /^stalled: going in circles for 10m \(15 repeated steps with the same result.*\); last tool: Read: a\.js$/); assert.match(seen[0].text, /1 of 5/);
    for (const c of seen) assert.doesNotMatch(c.text, /next check finds none|file changes|file edits/);
    assert.equal(classifyWorkerFailure({ ok: false, stalled: true, timedOut: true, stallKind: "no_progress", error: seen[4].error }), "timeout");
  });
  test("one or two repeats with new thinking go on; one new read clears the count", () => {
    const h = thinker(); h.look(read()); for (let i = 0; i < 40; i++) assert.equal(h.look(read(), read(), tokens()).verdict, "active");
    const g = thinker(); g.look(read()); const loop = () => g.look(read(), read(), read()).verdict;
    for (let i = 0; i < 4; i++) assert.equal(loop(), "repeating"); assert.equal(g.look(read(), read(), read(), read("b.js", "new")).verdict, "active"); for (let i = 0; i < 4; i++) assert.equal(loop(), "repeating"); assert.equal(loop(), "stalled");
  });
  test("a long answer with some equal lines goes on; the same text over and over does not", () => {
    const h = thinker(); for (let i = 0; i < 40; i++) assert.equal(h.look(prose(`Point ${i} is new.\n---\n| a | b |\n---\n`)).verdict, "active");
    const g = thinker(); g.look(prose("I will check it now.\n")); assert.deepEqual(Array.from({ length: 5 }, () => g.look(prose("I will check it now.\n")).verdict), ["repeating", "repeating", "repeating", "repeating", "stalled"]);
  });
  test("silence is waiting: it never adds to the circles and never ends a run here", () => {
    const h = thinker(); h.look(read()); for (let i = 0; i < 4; i++) { assert.equal(h.look(read(), read(), read()).verdict, "repeating"); for (let k = 0; k < 40; k++) assert.equal(h.look().verdict, "waiting"); }
    assert.equal(h.look(read(), read(), read()).verdict, "stalled", "the four looks before still count");
  });
  test("only pings, hooks and empty pieces: ended after 60 minutes; thinking in between starts over", () => {
    const noise = () => [hook(), { type: "stream_event", event: { type: "ping" } }, { type: "rate_limit_event" }, prose(""), tokens(0), tokens(-5)];
    const h = thinker(); for (let i = 1; i < 30; i++) assert.equal(h.look(noise()).verdict, "waiting"); const end = h.look(noise()); assert.equal(end.verdict, "stalled"); assert.match(end.error, /^stalled: no thinking, reading or answer for 1h, only status messages/);
    const g = thinker(); for (let i = 0; i < 29; i++) g.look(noise()); assert.equal(g.look(tokens()).verdict, "active"); for (let i = 0; i < 29; i++) assert.equal(g.look(noise()).verdict, "waiting"); assert.equal(g.look(noise()).verdict, "stalled");
  });
  test("a status message every few minutes ends at 60 minutes too, wherever it lands between the looks", () => {
    for (const every of [3, 5, 8]) for (let first = 0; first < every; first++) {
      const h = thinker(); h.look(tokens()); let c; let min = 0;
      do { min += 2; const sent = [min - 1, min].filter((m) => m % every === first); c = h.look(sent.map(hook)); } while (c.verdict === "waiting" && min < 200);
      assert.deepEqual([c.verdict, min], ["stalled", 60], `every ${every} minutes from ${first}: ${c.text}`); assert.match(c.error, /^stalled: no thinking, reading or answer for 1h, only status messages/);
    }
  });
  test("work in between starts the 60 minutes over, and looks that come late do not stretch them", () => {
    const h = thinker(); for (let i = 1; i < 30; i++) h.look(i % 3 ? hook() : []); assert.equal(h.look(tokens()).verdict, "active"); for (let i = 1; i < 30; i++) assert.equal(h.look(i % 3 ? hook() : []).verdict, "waiting"); assert.equal(h.look().verdict, "stalled");
    const late = thinker({ thinker: true }, 150_000); for (let i = 1; i < 24; i++) assert.equal(late.look(hook()).verdict, "waiting"); assert.equal(late.look(hook()).verdict, "stalled", "24 x 2.5 minutes");
  });
  test("a run that went silent belongs to the silence watchdog, also after a first status message", () => {
    const h = thinker(); for (let i = 0; i < 60; i++) assert.equal(h.look().verdict, "waiting");
    const g = thinker(); g.look({ type: "system", subtype: "init" }); for (let i = 0; i < 60; i++) { const c = g.look(); assert.equal(c.verdict, "waiting"); assert.match(c.text, /the silence limit decides/); }
    assert.equal(g.look(hook()).verdict, "stalled", "a status message after 2 silent hours is still no work");
  });
  test("Codex: the same reasoning text under new item ids goes in circles; new text and items without text go on", () => {
    let k = 0; const reasoning = (text) => ({ type: "item.completed", item: { id: `r${++k}`, type: "reasoning", text } });
    const h = thinker(); assert.equal(h.look(reasoning("**Checking the plan**\nI will look at it.")).verdict, "active");
    assert.deepEqual(Array.from({ length: 5 }, () => h.look(reasoning("**Checking the plan**\nI will look at it."))).map((c) => c.verdict), ["repeating", "repeating", "repeating", "repeating", "stalled"]);
    const g = thinker(); for (let i = 0; i < 40; i++) assert.equal(g.look(reasoning("")).verdict, "active"); for (let i = 0; i < 40; i++) assert.equal(g.look(reasoning(`**Checking the plan**\nStep ${i}`)).verdict, "active");
  });
  test("a long command the PC is busy with counts as work, but not for ever", () => {
    const h = thinker(); h.t.observe({ type: "assistant", message: { content: [{ type: "tool_use", id: "c", name: "Bash", input: { command: "cargo build" } }] } });
    assert.equal(h.m.needsProbe(), true); let at = 0; const go = () => h.m.check({ elapsedMs: (at += LOOK), busy: true }).verdict; for (let i = 0; i < 6; i++) assert.equal(go(), "active"); assert.equal(h.m.needsProbe(), false); assert.equal(go(), "waiting");
  });
  test("a bee that may edit and only thinks still ends after two looks", () => {
    const h = thinker({}, 600_000); assert.equal(h.look(tokens(), prose("Thinking hard about it.\n"), redacted()).verdict, "quiet"); const end = h.look(tokens(), prose("Still thinking.\n")); assert.equal(end.verdict, "stalled"); assert.match(end.error, /^stalled: no real progress over 20m \(0 file edits/);
    const s = h.t.snapshot(); assert.deepEqual([s.softEvents, s.softRepeats, s.thinkingTokens, s.events], [0, 0, 0, 0]);
  });
  test("more than 20,000 lines of thinking do not make an old read look new", () => {
    const h = thinker(); h.look(read()); h.look(prose(Array.from({ length: 20_500 }, (_, i) => `line ${i}\n`).join(""))); const c = h.look(read(), read(), read()); assert.equal(c.verdict, "repeating", c.text);
  });
});

describe("the signs of thinking", () => {
  test("thinking tokens: each event once, only growth, and a counter without a delta", () => {
    const one = tokens(); assert.deepEqual(softOf(one, one, one), [1, 0]);
    const bare = (n, uuid) => ({ type: "system", subtype: "thinking_tokens", estimated_tokens: n, ...(uuid ? { uuid } : {}) }); const t = feed(createActivityTracker({ thinker: true }), bare(100), bare(100), bare(250), bare(50)); assert.deepEqual([t.snapshot().softEvents, t.snapshot().thinkingTokens], [3, 300]);
  });
  test("a finished message after its own stream is neither new nor a repetition, however it was cut", () => {
    const text = `Short line\n${"a long line without an end ".repeat(12)}\n{"n": 1}`; const pieces = text.match(/[^]{1,7}/g).map(prose); const streamed = softOf(pieces, stop()); assert.ok(streamed[0] >= 4 && streamed[1] === 0);
    assert.deepEqual(softOf(pieces, stop(), { type: "assistant", message: { content: [{ type: "text", text }] } }), streamed);
    const sig = redacted(); assert.deepEqual(softOf(sig, sig, { type: "assistant", message: { content: [{ type: "thinking", thinking: "", signature: "" }] } }), [1, 0]);
  });
  test("thinking, tool input, and answers that are only a number or JSON count", () => {
    for (const evs of [[prose("42"), stop()], [prose("{\"a\":1}"), stop()], [delta("thinking_delta", "thinking", "hm\n")], [delta("input_json_delta", "partial_json", "{\"q\":"), delta("input_json_delta", "partial_json", "7}"), stop()]]) assert.deepEqual(softOf(evs), [1, 0], JSON.stringify(evs));
    const t = createActivityTracker({ thinker: true }); t.observeText("42\n"); t.observeText("43\n"); t.observeText("A sentence.\n"); t.observeText("A sentence.\n"); const s = t.snapshot(); assert.deepEqual([s.softEvents, s.softRepeats, s.newLines, s.repeats, s.progressEvents], [3, 1, 0, 0, 0]);
  });
  test("Codex, older Codex, agy and Grok", () => {
    const item = (type, i, text, ev = "completed") => ({ type: `item.${ev}`, item: { id: i, type, ...(text == null ? {} : { text }) } });
    assert.deepEqual(softOf(item("reasoning", "r1", "", "started"), item("reasoning", "r1", ""), item("reasoning", "r2")), [2, 0], "an item without text counts once");
    assert.deepEqual(softOf(item("reasoning", "r1", "Plan"), item("reasoning", "r2", "Plan"), item("reasoning", "r3", "Plan")), [1, 2], "a new number does not make the same thought new");
    assert.deepEqual(softOf(item("reasoning", "r1", "", "started"), item("reasoning", "r1", "Plan"), item("reasoning", "r2", "", "started"), item("reasoning", "r2", "Plan")), [1, 1], "an item that starts empty is judged by the text it ends with");
    assert.deepEqual(softOf(item("reasoning", "r1", "Plan", "updated"), item("reasoning", "r1", "Plan\nMore"), item("reasoning", "r1", "Plan\nMore")), [2, 0], "updates of one item are no repetition");
    const parts = (i, ...summary) => ({ type: "item.completed", item: { id: i, type: "reasoning", summary: summary.map((text) => ({ text })) } }); assert.deepEqual(softOf(parts("r1", "A", "B"), parts("r2", "A", "B"), parts("r3", ""), parts("r4", " ")), [4, 2]);
    assert.deepEqual(softOf(item("agent_message", "m1", "", "started"), item("agent_message", "m1", "Done."), item("agent_message", "m1", "Done.")), [1, 0]); assert.deepEqual(softOf(item("agent_message", "m1", "Done."), item("agent_message", "m2", "Done.")), [1, 1]);
    assert.deepEqual(softOf({ msg: { type: "agent_reasoning", text: "Looking" } }, { msg: { type: "agent_message", message: "Found it" } }, { msg: { type: "token_count" } }), [2, 0]);
    const agy = (step_type, text_delta, state = "ACTIVE") => ({ event: "step_update", step_update: { step_index: 1, step_type, state, ...(text_delta == null ? {} : { text_delta }) } });
    assert.deepEqual(softOf(agy("thought", "One idea\n"), agy("agent_response", "The ans"), agy("agent_response", "wer", "DONE"), agy("agent_response", null)), [2, 0]);
    assert.deepEqual(softOf({ type: "thought", data: "Hm, " }, { type: "thought", data: "yes\n" }, { type: "text", data: "The answer" }, { type: "end" }), [2, 0]);
  });
  test("a very long line is read quickly", () => {
    const t0 = performance.now(); const [events] = softOf({ type: "assistant", message: { content: [{ type: "text", text: Array.from({ length: 300_000 }, (_, i) => i).join(" ") }] } }); assert.ok(events > 10_000); assert.ok(performance.now() - t0 < 1000);
  });
  test("nothing that was thought is kept as text", () => {
    const t = feed(createActivityTracker({ thinker: true }), delta("thinking_delta", "thinking", "SECRET-THOUGHT\n")); assert.doesNotMatch(JSON.stringify([t.snapshot(), t.diffSince(null)]), /SECRET/);
  });
});

// ---- real child processes and a fake local model
const node = (code, opts = {}) => runners.spawnTracked(process.execPath, ["-e", code], { providerId: "test", ...opts }); const HANG = "setInterval(() => {}, 1000)";
describe("silence", { concurrency: true, timeout: 60_000 }, () => {
  const NOT = "stalled: no output for 0.2s; process activity could not be measured";
  test("not measured once: one more window; twice in a row: the end, with that reason; a thrown probe is the same", async () => {
    for (const probe of [() => null, () => { throw new Error("no CIM"); }]) {
      let probes = 0; const ext = []; const r = await node(HANG, { stallTimeoutMs: 200, maxStallExtensions: 5, checkActivity: async () => { probes++; return probe(); }, onStallExtend: (e) => ext.push(e) }).done;
      assert.deepEqual([r.stallKind, r.error, probes, ext.length, ext[0].unknown], ["silence", NOT, 2, 1, true]);
    }
  });
  test("a measurement in between starts over, and an idle process ends without the note", async () => {
    const answers = [null, true, null, false]; let probes = 0; const r = await node(HANG, { stallTimeoutMs: 200, maxStallExtensions: 9, checkActivity: async () => answers[probes++] }).done; assert.deepEqual([probes, r.error], [4, "stalled: no output for 0.2s"]);
  });
  test("new output starts over", async () => {
    let probes = 0; let extended = 0; const r = await node(`setTimeout(() => console.log("x"), 1000); ${HANG}`, { stallTimeoutMs: 700, maxStallExtensions: 5, checkActivity: async () => { probes++; return null; }, onStallExtend: () => { extended++; } }).done;
    assert.equal(r.error, NOT.replace("0.2s", "0.7s")); assert.deepEqual([probes, extended], [3, 2], "one unknown before the line, two after it");
  });
  test("an unknown window counts as one of the windows", async () => {
    let probes = 0; const r = await node(HANG, { stallTimeoutMs: 200, maxStallExtensions: 1, checkActivity: async () => { probes++; return null; } }).done; assert.deepEqual([probes, r.error], [1, NOT]);
    const none = await node(HANG, { stallTimeoutMs: 200, maxStallExtensions: 0, checkActivity: async () => { probes++; return null; } }).done; assert.deepEqual([probes, none.error], [1, "stalled: no output for 0.2s"]);
  });
  test("a busy but silent council seat gets 60 minutes in total: FAC, HC and QRC", async () => {
    assert.deepEqual([900_000, 1_800_000, 3_600_000, 7_200_000, 0].map(thinkerStallExtensions), [3, 1, 0, 0, 0]);
    for (const kind of ["fac", "hc", "qrc"]) {
      const quiet = COUNCIL_META[kind].quietMs; let windows = 1; const r = await node(HANG, { stallTimeoutMs: 150, maxStallExtensions: thinkerStallExtensions(quiet), checkActivity: async () => true, onStallExtend: () => { windows++; } }).done;
      assert.equal(r.stallKind, "silence"); assert.equal(windows * quiet, 3_600_000, kind);
    }
  });
});

describe("a whole run", { concurrency: false, timeout: 60_000 }, () => {
  function cli(body, opts = {}) {
    runners.configureSafety({ ...runners.DEFAULT_SAFETY, claudeCooldownSec: 0 }); runners.resetClaudeGate();
    const dir = tmp("cli"); fs.writeFileSync(path.join(dir, "fake.mjs"), `process.stdin.resume(); let n = 0; const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n"); const done = () => { say({ type: "result", subtype: "success", result: "OK", session_id: "s" }); process.exit(0); };\n${body}`);
    const win = process.platform === "win32"; const shim = path.join(dir, win ? "cli.cmd" : "cli"); fs.writeFileSync(shim, win ? `@ECHO off\r\nnode "%~dp0\\fake.mjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "fake.mjs")}" "$@"\n`); if (!win) fs.chmodSync(shim, 0o755);
    const checks = []; return runners.startRun({ provider: { id: "claude", label: "Claude", runner: "claude", binPath: shim }, prompt: "x", cwd: dir, readOnly: true, stallTimeoutMs: 20_000, watchTickMs: 10, activityThinker: true, onActivityCheck: (c) => checks.push(c), ...opts }).promise.then((r) => ({ r, checks }));
  }
  const TOKENS = `setInterval(() => say({ type: "system", subtype: "thinking_tokens", estimated_tokens: 50, estimated_tokens_delta: 50, uuid: "u" + (++n) }), 20);`;
  test("a CLI that only sends thinking tokens finishes as a thinker, and is ended as a worker bee", async () => {
    const a = await cli(`${TOKENS} setTimeout(done, 1800);`, { activityCheckMs: 200 }); assert.deepEqual([a.r.ok, a.r.text, a.r.stallKind], [true, "OK", null], a.r.error); assert.ok(a.checks.filter((c) => c.verdict === "active").length >= 4 && !a.checks.some((c) => c.verdict === "repeating"));
    const b = await cli(TOKENS, { activityCheckMs: 200, activityThinker: false }); assert.equal(b.r.stallKind, "no_progress"); assert.match(b.r.error, /^stalled: no real progress/);
  });
  test("output that is no event at all (stderr) cannot hold a slot for ever either", async () => {
    const { r } = await cli(`setInterval(() => process.stderr.write("."), 15);`, { activityCheckMs: 50 }); assert.deepEqual([r.ok, r.timedOut, r.stallKind], [false, true, "no_progress"]); assert.match(r.error, /^stalled: no thinking, reading or answer/);
  });
  test("a slow local Queen is still there after looks 2 to 4; one that repeats herself is not", async () => {
    runners.resetLocalGate(); const provider = { id: "ollama", label: "Ollama", runner: "local", localKind: "ollama", baseUrl: "http://127.0.0.1:1", model: "m" }; const enc = new TextEncoder(); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const model = (wait, line, count) => async () => { await sleep(wait); return { ok: true, status: 200, body: (async function* () { for (let i = 0; i < count; i++) { yield enc.encode(`${JSON.stringify({ message: { content: line } })}\n`); await sleep(10); } })() }; };
    const go = async (fetchImpl, activityThinker) => { const checks = []; const r = await runners.startRun({ provider, prompt: "x", activityCheckMs: 100, watchTickMs: 10, activityThinker, fetchImpl, onActivityCheck: (c) => checks.push(c.verdict) }).promise; return { r, checks }; };
    const slow = await go(model(600, "Here is the plan.\n", 1), true); assert.equal(slow.r.ok, true, slow.r.error); assert.ok(slow.checks.length >= 4 && slow.checks.every((v) => v !== "stalled"), slow.checks.join());
    assert.equal((await go(model(600, "x", 1), false)).r.stallKind, "no_progress", "a local worker bee is judged as before");
    const loop = await go(model(0, "The same line again.\n", 1e6), true); assert.equal(loop.r.stallKind, "no_progress"); assert.match(loop.r.error, /going in circles/); assert.equal(loop.checks.filter((v) => v === "repeating").length, 4);
  });
});

describe("who is judged how", () => {
  const SEATS = { fable: { id: "fable", label: "Fable", cli: "claude", runner: "claude", model: "claude-fable-5-2", quotaGroup: "claude", available: true, binPath: "x" }, claude: { id: "claude", label: "Claude", cli: "claude", runner: "claude", model: "claude-opus-5-6", quotaGroup: "claude", available: true, binPath: "x" } };
  function hive(answers = [], safety = null) {
    const dir = tmp("orch"); const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "b.json") }); if (safety) store.setSafety(safety); closers.push(() => store.close?.()); const calls = [];
    const orch = new Orchestrator({ store, launchStaggerMs: 0, emit: () => {}, getRouterState: async () => ({ providers: SEATS }), runners: { startRun: (o) => { calls.push(o); return { runId: `r${calls.length}`, pid: 1, promise: Promise.resolve(answers[calls.length - 1] || { ok: true, text: "done", steps: [] }) }; }, stopRun: async () => ({ ok: true }), listRuns: () => [] } });
    const seat = async (role, o = {}) => { await orch.runJobSeat({ provider: SEATS.claude, prompt: "Check it", cwd: dir, readOnly: true, role, ...o }); return calls.at(-1); };
    return { orch, calls, seat, dir };
  }
  const limitsOf = (c) => [c.maxRunMs, c.activityCheckMs, c.activityThinker === true, c.maxStallExtensions, c.pollStallMs];
  test("isThinker: a reviewer only when it may not write", () => { assert.deepEqual([["queen"], ["lead"], ["council"], ["reviewer", true], ["reviewer"], ["reviewer", false], ["worker", true], ["direct", true], ["climb", true]].map((a) => isThinker(...a)), [true, true, true, true, false, false, false, false, false]); });
  test("the Proof reviewer (a council seat without limits) ignores the Queen's limit; a Lead does not", async () => {
    const h = hive([], { queenMaxSec: 600 }); assert.deepEqual(limitsOf(await h.seat("council")), [0, 120_000, true, 9, undefined]); assert.deepEqual(limitsOf(await h.seat("lead")), [600_000, 120_000, true, 9, undefined]);
    assert.match(fs.readFileSync(new URL("../server/studio.mjs", import.meta.url), "utf8"), /role: "council", signal, prompt, task: "Review the proof"/);
  });
  test("council seats: 3, 1 and 0 more windows, and polling is no longer than the silence limit", async () => {
    const h = hive(); for (const [kind, ext] of [["fac", 3], ["hc", 1], ["qrc", 0]]) { const ms = COUNCIL_META[kind].quietMs; const c = await h.seat("council", { limits: { stallMs: ms } }); assert.deepEqual(limitsOf(c), [0, 120_000, true, ext, ms], kind); assert.equal(c.stallTimeoutMs, ms); }
    assert.equal((await h.seat("council", { limits: { stallMs: 900_000, maxRunMs: 60_000 } })).maxRunMs, 60_000, "a limit that is asked for still counts");
  });
  test("a seat that may write is judged like a worker bee, whatever its role", async () => {
    const h = hive(); for (const role of ["council", "lead", "reviewer", "climb"]) assert.deepEqual(limitsOf(await h.seat(role, { readOnly: false })).slice(1, 4), [600_000, false, undefined], role);
    assert.deepEqual(limitsOf(await h.seat("reviewer")).slice(1, 3), [120_000, true]);
    await h.orch.runProvider({ provider: SEATS.claude, prompt: "x", cwd: h.dir, role: "direct", readOnly: true, workerId: "d", threadId: null }); assert.deepEqual(limitsOf(h.calls.at(-1)), [0, 0, false, undefined, 0]);
  });
  test("Fable without a limit: 20 tool calls, no minutes in the prompt, and still its last turn", async () => {
    const h = hive([{ ok: false, text: "looking", steps: [], sessionId: "s1", stalled: true, timedOut: true, stallKind: "no_progress", error: "stalled: going in circles for 10m" }, { ok: true, text: "the answer", steps: [], sessionId: "s1" }]);
    const r = await h.orch.runJobSeat({ provider: SEATS.fable, prompt: "Check it", cwd: h.dir, readOnly: true, role: "council", limits: { stallMs: 1_800_000 } });
    assert.equal(h.calls[0].maxTurns, FABLE_TOOL_CAP); assert.match(h.calls[0].prompt, /CALL BUDGET: at most 20 tool calls\. /); assert.doesNotMatch(h.calls[0].prompt, /minutes/);
    assert.deepEqual([h.calls.length, h.calls[1].resume, h.calls[1].noTools, r.text, r.finalTurn], [2, "s1", true, "the answer", true]); assert.deepEqual(h.calls.map((c) => c.maxRunMs), [0, 0]);
  });
});

describe("the old 15-minute Queen limit", () => {
  test("it is switched off once, in JSON and SQLite; a number the user chose stays, and so does 900 picked again", () => {
    for (const storage of ["json", "sqlite"]) {
      const open = (d) => new StateStore({ dataDir: d, swarmStatePath: path.join(d, "s.json"), storage });
      const old = (sec) => { const d = tmp(storage); const s = open(d); s.state.settings.safety.queenMaxSec = sec; delete s.state.settings.queenLimitV111; s.save(); s.close?.(); return d; };
      const get = (d) => { const s = open(d); const v = [s.getSafety().queenMaxSec, s.state.settings.queenLimitV111]; s.close?.(); return v; };
      const d = old(900); assert.deepEqual(get(d), [0, true], storage); assert.deepEqual(get(d), [0, true]); const s = open(d); s.setSafety({ queenMaxSec: 900 }); s.save(); s.close?.(); assert.deepEqual(get(d), [900, true], "picked again on purpose: it stays"); assert.deepEqual(get(d), [900, true]);
      const kept = old(600); assert.deepEqual(get(kept), [600, true]); const k = open(kept); k.setSafety({ queenMaxSec: 900 }); k.save(); k.close?.(); assert.deepEqual(get(kept), [900, true], "the mark was saved with the first start");
      for (const own of [0, 180, 7200]) assert.deepEqual(get(old(own)), [own, true]); assert.deepEqual(get(tmp("new")), [0, true]);
    }
  });
});
