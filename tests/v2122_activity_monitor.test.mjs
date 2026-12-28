// v2.12.2 (WRK-24): healthy bees were ended after 30 minutes with "a command or loop hung". A bee now goes on as long as it
// does real work (files, commands, searches, pictures), is looked at every 10 minutes, and ends after two empty checks.
// Offline: raw event samples of each CLI, small fake processes with a fake clock, temporary data folders.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Orchestrator, buildQueenContext, classifyWorkerFailure } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import {
  ACTIVITY_CHECK_SEC, MAX_BUSY_CHECKS, activityCheckMsFor, createActivityMonitor, createActivityTracker, createPollClassifier, deadlineError, hungRunFeedback, runCeilingMs, toolKind,
} from "../server/run_watch.mjs";
import * as runners from "../server/runners.mjs";
import { DEFAULT_SAFETY, StateStore } from "../server/state_store.mjs";
import { beeCheckHtml } from "../web/bees_panel.js";
import { formatWorkerActivityLine } from "../web/worker_activity.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2122-act-"));
after(() => { runners.resetClaudeGate(); runners.resetLocalGate(); try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); } catch { /* a slow antivirus may still hold a file */ } });
let seq = 0;
const tmp = (tag) => { const d = path.join(root, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const MIN = 60_000;

// ---- one finished tool call, as each CLI writes it
let id = 0;
const claude = (name, input, out = "ok", bad = false) => { const i = `t${++id}`; return [{ type: "assistant", message: { content: [{ type: "tool_use", id: i, name, input }] } }, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: i, content: out, ...(bad ? { is_error: true } : {}) }] } }]; };
const agy = (name, parameters, output = "ok", state = "DONE") => { const step_index = ++id; const at = (s, o) => ({ event: "step_update", step_update: { step_index, state: s, step_type: "tool", tool_name: name, tool_info: { name, parameters, ...(o ? { output: o } : {}) } } }); return [at("ACTIVE"), at(state, output)]; };
const codex = (item) => { const i = `item_${++id}`; return [{ type: "item.started", item: { ...item, id: i, aggregated_output: "", status: "in_progress" } }, { type: "item.completed", item: { id: i, status: "completed", ...item } }]; };
const cursor = (key, args, result = { success: {} }) => { const call_id = `c${++id}`; return [{ type: "tool_call", subtype: "started", call_id, tool_call: { [key]: { args } } }, { type: "tool_call", subtype: "completed", call_id, tool_call: { [key]: { args, result } } }]; };
const grok = (toolName, kind, rawInput, rawOutput = "ok", status = "completed") => { const toolCallId = `g${++id}`; return [{ type: "tool_call", toolCallId, title: toolName, kind, toolName, rawInput }, { type: "tool_call_update", toolCallId, status, rawOutput }]; };
const PROSE = [{ type: "assistant", message: { content: [{ type: "text", text: "Still working on it, almost done." }, { type: "thinking", thinking: "hm" }] } }, { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "more words" } } }, { event: "step_update", step_update: { step_index: 9001, state: "ACTIVE", step_type: "agent_response", text_delta: "words" } }, { type: "item.completed", item: { id: "m", type: "agent_message", text: "words" } }, { type: "item.completed", item: { id: "r", type: "reasoning", text: "words" } }];
const feed = (t, ...lists) => { for (const ev of lists.flat()) t.observe(ev); return t; };
const counts = (s) => [s.filesEdited, s.commandsRun, s.webResearch, s.mediaProduced, s.filesRead];

describe("what a bee really did", () => {
  test("Grok Build: its events count like every other CLI's, with and without updates", () => {
    const work = () => [grok("search_replace", "edit", { file_path: "a.js" }), grok("run_terminal_cmd", "execute", { command: "npm test" }, "3 passed"), grok("web_search", "fetch", { query: "x" }), grok("read_file", "read", { path: "b.js" })];
    assert.deepEqual(counts(feed(createActivityTracker(), ...work()).snapshot()), [1, 1, 1, 0, 1]);
    const silent = work().map((x) => [x[0]]); // no tool_call_update at all: its next words say that the calls are over
    const t = feed(createActivityTracker(), ...silent); assert.deepEqual(counts(t.snapshot()), [0, 0, 0, 0, 0], "calls may run side by side, so a new one ends none of them");
    t.observe({ type: "text", data: "Done." }); assert.deepEqual(counts(t.snapshot()), [1, 1, 1, 0, 1]);
    const open = feed(createActivityTracker(), [grok("run_terminal_cmd", "execute", { command: "cargo build" })[0]]); assert.equal(open.snapshot().commandOpen, true);
    assert.equal(feed(createActivityTracker(), grok("search_replace", "edit", { file_path: "a.js" }, "denied", "failed"), [{ type: "thought", data: "hm" }, { type: "text", data: "Still on it" }]).snapshot().progressEvents, 0, "a refused edit and words are no work");
    const again = createActivityTracker(); feed(again, grok("read_file", "read", { path: "a.js" }, "same")); const mark = again.snapshot(); feed(again, grok("read_file", "read", { path: "a.js" }, "same")); assert.equal(again.diffSince(mark).madeRealProgress, false, "the same read with the same answer is a repeat");
  });
  test("Grok Build: work clears the polling streak, looking at a running command does not", () => {
    const c = createPollClassifier(); const say = (list) => list.map((ev) => c.classify(ev));
    assert.deepEqual(say(grok("search_replace", "edit", { file_path: "a.js" })), ["progress", "progress"]); assert.match(c.lastTool(), /^search_replace: a\.js/);
    say(grok("BashOutput", "read", { bash_id: "7" }, "line 1")); assert.deepEqual(say(grok("BashOutput", "read", { bash_id: "7" }, "line 1")), [null, "poll"]);
    assert.deepEqual(say(grok("BashOutput", "read", { bash_id: "7" }, "line 2 is new")), [null, "progress"]);
    assert.equal(c.classify({ type: "text", data: "hm" }), null);
  });
  test("Claude, agy, Codex and Cursor: files, commands, web, media and reads are counted", () => {
    const c = feed(createActivityTracker(), claude("Write", { file_path: "C:\\p\\a.js", content: "1" }), claude("Edit", { file_path: "c:/p/a.js", old_string: "1", new_string: "2" }), claude("MultiEdit", { file_path: "b.js", edits: [] }), claude("Bash", { command: "npm test" }, "12 passed"), claude("WebSearch", { query: "x" }), claude("mcp__media__generate_image", { prompt: "bee" }), claude("Read", { file_path: "z.js" }), claude("Grep", { pattern: "q" }, "3 hits"));
    const s = c.snapshot(); assert.deepEqual(counts(s), [2, 1, 1, 1, 2]); assert.deepEqual([s.edits, s.progressEvents], [3, 8]); assert.deepEqual(s.editedPaths, ["c:/p/a.js", "b.js"], "one file under two spellings is one file");
    assert.deepEqual(counts(feed(createActivityTracker(), agy("write_to_file", { TargetFile: "a.gd", CodeContent: "x" }), agy("replace_file_content", { TargetFile: "b.gd" }), agy("run_command", { CommandLine: "godot --headless" }, "ok 1"), agy("search_web", { query: "x" }), agy("read_url_content", { Url: "u" }), agy("generate_image", { Prompt: "p" }), agy("view_file", { AbsolutePath: "c.gd" })).snapshot()), [2, 1, 2, 1, 1]);
    assert.deepEqual(counts(feed(createActivityTracker(), codex({ type: "file_change", changes: [{ path: "a.rs" }, { path: "b.rs" }] }), codex({ type: "command_execution", command: "cargo test", aggregated_output: "ok" }), codex({ type: "web_search", query: "x" }), codex({ type: "mcp_tool_call", tool: "read_file", arguments: { path: "q" }, result: { content: "z" } })).snapshot()), [2, 1, 1, 0, 1]);
    assert.deepEqual(counts(feed(createActivityTracker(), cursor("editToolCall", { path: "a.ts" }), cursor("shellToolCall", { command: "ls" }), cursor("readToolCall", { path: "b.ts" })).snapshot()), [1, 1, 0, 0, 1]);
    const old = feed(createActivityTracker(), [{ msg: { type: "patch_apply_begin", call_id: "1", changes: { "a.py": {} } } }, { msg: { type: "patch_apply_end", call_id: "1", success: true } }, { msg: { type: "exec_command_begin", call_id: "2", command: ["pytest"] } }, { msg: { type: "exec_command_end", call_id: "2", exit_code: 1, aggregated_output: "1 failed" } }]);
    assert.deepEqual(counts(old.snapshot()), [1, 1, 0, 0, 0]);
  });
  test("a picture counts as media, also as a file or through this app's own image command", () => {
    const s = feed(createActivityTracker(), claude("Write", { file_path: "art/fox.svg", content: "<svg/>" }), claude("Bash", { command: "node server/local_image_cli.mjs --prompt fox --output fox.png" })).snapshot();
    assert.deepEqual([s.mediaProduced, s.filesEdited, s.commandsRun], [2, 1, 0]);
  });
  test("tool kinds: planning is no work, waiting is a poll, names of MCP servers do not decide", () => {
    for (const [name, kind] of [["TodoWrite", "none"], ["update_plan", "none"], ["ToolSearch", "none"], ["BashOutput", "poll"], ["command_status", "poll"], ["NotebookEdit", "edit"], ["apply_patch", "edit"], ["PowerShell", "command"], ["WebFetch", "web"], ["mcp__playwright__browser_click", "web"], ["mcp__edit_server__list_items", "read"], ["Glob", "read"], ["Task", "other"]]) assert.equal(toolKind(name), kind, name);
    assert.equal(toolKind("Bash", { command: "sleep 60" }), "poll"); assert.equal(toolKind("Bash", { command: "sleep 5 && npm test" }), "command");
  });
  test("text, thinking and plans are no progress", () => {
    const t = createActivityTracker(); const before = t.snapshot();
    for (let i = 0; i < 50; i++) feed(t, PROSE, claude("TodoWrite", { todos: [i] }, `plan ${i}`));
    const d = t.diffSince(before); assert.deepEqual([d.madeRealProgress, d.progressEvents, d.summary], [false, 0, "nothing new"]);
  });
  test("the same step with the same answer counts once: failing reads, refused edits, repeated tests, polls", () => {
    const t = createActivityTracker(); feed(t, claude("Bash", { command: "npm test" }, "Exit code 1\n3 failing (12ms) pid 4411", true)); const before = t.snapshot();
    for (let i = 0; i < 20; i++) feed(t, claude("Bash", { command: "npm test" }, `Exit code 1\n3 failing (${i}ms) pid ${i}`, true), claude("Read", { file_path: "gone.js" }, "File does not exist", true), claude("Edit", { file_path: "a.js", old_string: "x" }, "String to replace not found", true), claude("BashOutput", { bash_id: "1" }, "<status>running</status>"), claude("Bash", { command: "sleep 30" }, ""));
    const d = t.diffSince(before); assert.equal(d.madeRealProgress, false, d.summary); assert.ok(d.repeats >= 38);
    feed(t, claude("BashOutput", { bash_id: "1" }, "<status>running</status> 14 passed")); assert.equal(t.diffSince(before).advances, 1, "news from a running command is progress");
    feed(t, claude("Bash", { command: "npm test" }, "all passed")); assert.equal(t.diffSince(before).commandsRun, 1);
  });
  test("diffSince names only what is new since that check, in plain words", () => {
    const t = feed(createActivityTracker(), claude("Write", { file_path: "a.js", content: "1" })); const first = t.snapshot();
    feed(t, claude("Write", { file_path: "a.js", content: "2" }), claude("Write", { file_path: "b.js", content: "2" }), claude("Bash", { command: "node a.js" }, "1"), claude("Bash", { command: "node b.js" }, "1"));
    const d = t.diffSince(first); assert.deepEqual([d.filesEdited, d.edits, d.commandsRun, d.madeRealProgress, d.summary], [2, 2, 2, true, "edited 2 files, ran 2 commands"]);
    assert.equal(t.diffSince(t.snapshot()).madeRealProgress, false);
  });
  test("a large file that Claude is still writing is work; a small draft or long prose is not", () => {
    const t = createActivityTracker(); const at = t.snapshot(); const start = (block) => t.observe({ type: "stream_event", event: { type: "content_block_start", content_block: block } }); const more = (delta) => t.observe({ type: "stream_event", event: { type: "content_block_delta", delta } });
    start({ type: "text" }); more({ type: "text_delta", text: "x".repeat(9000) }); assert.equal(t.diffSince(at).madeRealProgress, false);
    start({ type: "tool_use", name: "Write" }); more({ type: "input_json_delta", partial_json: "x".repeat(500) }); assert.equal(t.diffSince(at).madeRealProgress, false);
    more({ type: "input_json_delta", partial_json: "x".repeat(5000) }); const d = t.diffSince(at); assert.deepEqual([d.madeRealProgress, d.summary], [true, "is writing a large file"]);
    assert.equal(t.diffSince(t.snapshot()).madeRealProgress, false, "a draft that stands still is no progress");
  });
  test("new output of a command that still runs counts (agy, Codex)", () => {
    const t = createActivityTracker(); const out = (output) => t.observe({ event: "step_update", step_update: { step_index: 7777, state: "ACTIVE", step_type: "tool", tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "npm run build" }, output } } });
    out("a.js built"); const at = t.snapshot(); out("a.js built"); assert.equal(t.diffSince(at).madeRealProgress, false); out("a.js built\nb.js built"); assert.equal(t.diffSince(at).madeRealProgress, true); assert.equal(at.commandOpen, true);
  });
  test("plain text CLIs: only lines never printed before count", () => {
    const t = createActivityTracker(); t.observeText("Reading a file"); const at = t.snapshot(); for (let i = 0; i < 9; i++) t.observeText("Reading a file"); assert.equal(t.diffSince(at).madeRealProgress, false); t.observeText("Wrote main.rs"); assert.equal(t.diffSince(at).newLines, 1);
  });
});

describe("the 10-minute check, played through in no time", () => {
  const monitorOf = (t, last = null) => createActivityMonitor({ tracker: t, lastTool: () => last });
  test("a bee that works goes on for three hours, with a note each time", () => {
    const t = createActivityTracker(); const m = monitorOf(t); const work = [(i) => claude("Edit", { file_path: `f${i}.js`, new_string: `${i}` }), (i) => claude("Bash", { command: `node --test t${i}` }, `${i} passed`), (i) => claude("WebFetch", { url: `https://e.invalid/${i}` }, `page ${i}`), (i) => claude("generate_image", { prompt: `${i}` }, `img ${i}`)];
    for (let i = 1; i <= 18; i++) { feed(t, work[i % 4](i)); const c = m.check({ elapsedMs: i * 10 * MIN }); assert.equal(c.verdict, "active", c.text); assert.match(c.text, /^Activity check \([^)]+\): active — .+; continuing\.$/); }
    assert.match(m.total(), /edited 4 files/);
  });
  test("two empty checks in a row end it, with the facts; work in between starts over", () => {
    const t = createActivityTracker(); const m = monitorOf(t, "Read: gone.js");
    const go = (min) => { feed(t, PROSE, claude("Read", { file_path: "gone.js" }, "no such file", true)); return m.check({ elapsedMs: min * MIN }); };
    assert.equal(go(10).verdict, "quiet"); feed(t, claude("Write", { file_path: "a.js", content: "1" })); assert.equal(go(20).verdict, "active"); assert.equal(go(30).verdict, "quiet"); const end = go(40);
    assert.equal(end.verdict, "stalled"); assert.match(end.error, /^stalled: no real progress over 20m \(0 file edits, 0 advancing commands, \d+ repeated steps with the same result\); last tool: Read: gone\.js$/); assert.doesNotMatch(end.error, /hung/);
  });
  test("a silent long command counts while the PC is busy with it, for an hour at most; without a command it never does", () => {
    const t = createActivityTracker(); const m = monitorOf(t); t.observe(claude("Bash", { command: "cargo build" })[0]);
    assert.equal(m.needsProbe(), true); for (let i = 1; i <= MAX_BUSY_CHECKS; i++) assert.equal(m.check({ elapsedMs: i * 10 * MIN, busy: true }).verdict, "active");
    assert.equal(m.needsProbe(), false); assert.equal(m.check({ elapsedMs: 70 * MIN, busy: true }).verdict, "quiet"); assert.equal(m.check({ elapsedMs: 80 * MIN, busy: true }).verdict, "stalled");
    const idle = monitorOf(createActivityTracker()); assert.equal(idle.needsProbe(), false); assert.equal(idle.check({ elapsedMs: 10 * MIN, busy: true }).verdict, "quiet", "a CLI that only talks uses the CPU too");
  });
});

// ---- real child processes with a fake clock: each printed line moves it on
const PRELUDE = `process.stdin.resume(); let n = 0; const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const call = (name, input, content, bad) => { const id = "t" + (++n); say({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } }); say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: bad === true }] } }); };
const done = () => { say({ type: "result", subtype: "success", result: "OK", session_id: "s" }); process.exit(0); };
`;
function runClaude(body, opts = {}) {
  runners.configureSafety({ ...runners.DEFAULT_SAFETY, claudeCooldownSec: 0 }); runners.resetClaudeGate();
  const dir = tmp("cli"); fs.writeFileSync(path.join(dir, "fake.mjs"), PRELUDE + body); const win = process.platform === "win32"; const shim = path.join(dir, win ? "cli.cmd" : "cli");
  fs.writeFileSync(shim, win ? `@ECHO off\r\nnode "%~dp0\\fake.mjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "fake.mjs")}" "$@"\n`); if (!win) fs.chmodSync(shim, 0o755);
  const checks = [];
  return runners.startRun({ provider: { id: "claude", label: "Claude", runner: "claude", binPath: shim }, prompt: "x", cwd: dir, readOnly: false, stallTimeoutMs: 20_000, watchTickMs: 20, onActivityCheck: (c) => checks.push(c), ...opts }).promise.then((r) => ({ r, checks }));
}

describe("a real run", { concurrency: false, timeout: 60_000 }, () => {
  test("(a) 40 simulated minutes of real work: never ended, a note at every check", async () => {
    // every look at the clock is 4 awake seconds later, so half an hour passes in a few real seconds
    const t = createActivityTracker(); let clock = 0; let i = 0; const checks = [];
    const run = runners.spawnTracked(process.execPath, ["-e", "setInterval(() => console.log('step'), 10)"], { activity: t, activityCheckMs: 10 * MIN, watchTickMs: 5, resultGraceMs: 30, now: () => (clock += 4000),
      onLine: () => { i++; feed(t, claude("Edit", { file_path: `f${i}.js`, new_string: "x" }), claude("Bash", { command: `node f${i}.js` }, `${i} ok`)); }, onActivityCheck: (c) => { checks.push(c); if (c.elapsedMs > 35 * MIN) run.markResult(); } });
    const r = await run.done; assert.deepEqual([r.code, r.stalled, r.stallKind], [0, undefined, null], r.error); assert.equal(checks.length, 4); assert.ok(checks.at(-1).elapsedMs >= 40 * MIN && checks.every((c) => c.active), checks.map((c) => c.text).join("\n"));
    const live = await runClaude(`let i = 0; const h = setInterval(() => { i++; call("Edit", { file_path: "f" + i + ".js", new_string: "x" }, "ok"); call("WebSearch", { query: "q" + i }, "r" + i); call("generate_image", { prompt: "p" + i }, "img" + i); if (i >= 40) { clearInterval(h); done(); } }, 40);`, { activityCheckMs: 300 });
    assert.deepEqual([live.r.ok, live.r.text, live.r.stallKind], [true, "OK", null], live.r.error); assert.ok(live.checks.length >= 3, `${live.checks.length} checks`);
    for (const c of live.checks) { assert.equal(c.active, true, c.text); assert.match(c.text, /edited \d+ files?, made \d+ .+, looked up \d+/); }
  });
  test("(b) prose and the same poll or failing read again and again: ended with the true reason", async () => {
    const { r, checks } = await runClaude(`setInterval(() => { say({ type: "assistant", message: { content: [{ type: "text", text: "Working hard " + n }] } }); call("Read", { file_path: "gone.js" }, "File does not exist", true); call("BashOutput", { bash_id: "1" }, "<status>running</status>"); }, 30);`, { activityCheckMs: 500 });
    assert.deepEqual([r.ok, r.stalled, r.timedOut, r.stallKind, r.stopped, r.killConfirmed], [false, true, true, "no_progress", false, true], r.error);
    assert.match(r.error, /^stalled: no real progress over .+ \(0 file edits, 0 advancing commands/); assert.doesNotMatch(r.error, /hung/); assert.equal(r.lastTool, "Read: gone.js");
    assert.deepEqual(checks.map((c) => c.verdict).slice(-2), ["quiet", "stalled"]); assert.equal(classifyWorkerFailure(r), "timeout"); assert.match(hungRunFeedback(r), /made no real progress/); assert.doesNotMatch(hungRunFeedback(r), /hung/);
  });
  test("(b) a silent command: the busy PC decides, and a result that arrives during the probe wins", async () => {
    let probes = 0; const wait = `say({ type: "assistant", message: { content: [{ type: "tool_use", id: "b", name: "Bash", input: { command: "cargo build" } }] } });`;
    const ok = await runClaude(`${wait} setTimeout(() => { say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "b", content: "built" }] } }); done(); }, 1500);`, { activityCheckMs: 300, checkActivity: async () => { probes++; return true; } });
    assert.equal(ok.r.ok, true, ok.r.error); assert.ok(probes >= 2); assert.ok(ok.checks.some((c) => /long command is still working/.test(c.text)));
    const idle = await runClaude(`${wait} setInterval(() => say({ type: "system", subtype: "heartbeat" }), 30);`, { activityCheckMs: 300, checkActivity: async () => false }); assert.equal(idle.r.stallKind, "no_progress");
    let answer; const late = runClaude(`${wait} setTimeout(done, 900);`, { activityCheckMs: 200, checkActivity: () => new Promise((r) => { answer = r; }) }); const l = await late; answer?.(false); assert.equal(l.r.ok, true, l.r.error);
  });
  test("(c) a limit the user set still ends a run, and says so without a false hang", async () => {
    const { r } = await runClaude(`let i = 0; setInterval(() => { i++; call("Write", { file_path: "f" + i + ".js", content: "x" }, "ok"); }, 30);`, { maxRunMs: 1500, activityCheckMs: 60_000 });
    assert.deepEqual([r.ok, r.timedOut, r.stallKind], [false, true, "deadline"]); assert.match(r.error, /^timed out after 1\.5s: reached the time limit set in Options \(so far: edited \d+ files?\)$/); assert.doesNotMatch(hungRunFeedback(r), /hung|no real progress/);
    assert.equal(deadlineError(30 * MIN), "timed out after 30m: reached the time limit set in Options");
  });
  test("a picture this app renders for the bee keeps it alive; Stop is still a Stop; no monitor, no check", async () => {
    const t = createActivityTracker(); const opts = { activity: t, activityCheckMs: 200, watchTickMs: 20, workerId: "bee-p" }; const checks = [];
    const a = runners.spawnTracked(process.execPath, ["-e", "setTimeout(() => {}, 1200)"], { ...opts, onActivityCheck: (c) => checks.push(c.verdict) }); const ping = setInterval(() => runners.noteRunProgress("bee-p"), 40); const r = await a.done; clearInterval(ping);
    assert.deepEqual([r.code, r.stallKind], [0, null]); assert.ok(checks.length > 2 && checks.every((v) => v === "active"), checks.join());
    const b = runners.spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { ...opts, activityCheckMs: 5000 }); await runners.stopRun(b.runId, { confirm: true }); const s = await b.done; assert.deepEqual([s.stopped, s.stallKind], [true, null]);
    const c = await runners.spawnTracked(process.execPath, ["-e", "setTimeout(() => {}, 500)"], { watchTickMs: 20 }).done; assert.deepEqual([c.code, c.stallKind], [0, null]);
  });
  test("a local model that repeats itself is ended, one that writes something new goes on", async () => {
    runners.resetLocalGate(); const provider = { id: "ollama", label: "Ollama", runner: "local", localKind: "ollama", baseUrl: "http://127.0.0.1:1", model: "m" }; const enc = new TextEncoder(); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const words = "alpha bravo carbon delta ember forest garnet harbor island jungle kettle lantern meadow nectar orchard pepper quartz river saddle timber umbra velvet willow".split(" ");
    const model = (line, n) => async () => ({ ok: true, status: 200, body: (async function* () { for (let i = 0; i < n; i++) { yield enc.encode(`${JSON.stringify({ message: { content: line(i) } })}\n`); await sleep(15); } })() });
    const go = (fetchImpl) => runners.startRun({ provider, prompt: "x", activityCheckMs: 250, watchTickMs: 20, fetchImpl }).promise;
    const loop = await go(model(() => "The same line again.\n", 1e6)); assert.deepEqual([loop.ok, loop.timedOut, loop.stallKind], [false, true, "no_progress"]); assert.equal(runners.localStatus().active, 0);
    const good = await go(model((i) => `${words[i % 23]} ${words[(i * 7) % 23]} ${words[Math.floor(i / 23)]}\n`, 90)); assert.deepEqual([good.ok, good.stallKind], [true, null], good.error);
  });
});

describe("wiring", () => {
  const seat = (sid) => ({ id: sid, label: sid, cli: sid, runner: sid, model: `${sid}-m`, effort: "medium", tier: "flagship", quotaGroup: sid, capabilities: ["queen", "plan", "code", "fix", "test", "review"], defaultPrio: "normal", available: true });
  const state = () => buildRouterState({ providers: { claude: seat("claude"), codex: seat("codex") }, telemetry: {}, priorities: {}, enabled: {}, order: ["claude", "codex"], protocol: "full_tilt", safety: {}, claudeActive: 0 });
  test("worker bees are checked every 10 minutes; Queen, Lead and council every 2; Direct chat never", () => {
    assert.equal(ACTIVITY_CHECK_SEC, 600); for (const r of ["worker", "climb", "buzz", "reviewer"]) assert.deepEqual([activityCheckMsFor(r), runCeilingMs(r, DEFAULT_SAFETY)], [600_000, 0], r);
    for (const r of ["queen", "lead", "council"]) assert.equal(activityCheckMsFor(r), 120_000, r); assert.equal(activityCheckMsFor("reviewer", true), 120_000); assert.equal(activityCheckMsFor("worker", true), 600_000);
    assert.equal(activityCheckMsFor("direct"), 0); assert.equal(runCeilingMs("lead", DEFAULT_SAFETY), 0);
  });
  test("a note reaches the bee's record, its live feed, its card and the Queen, and is no sign of life", async () => {
    const dir = tmp("orch"); const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "b.json") }); store.setProtocol("full_tilt"); const events = []; let live = null; let during = null;
    const orch = new Orchestrator({ store, launchStaggerMs: 0, emit: (type, d) => events.push([type, d]), getRouterState: async () => state(), runners: { startRun: (o) => ({ runId: "r", pid: 1, promise: (async () => { await new Promise((r) => setTimeout(r, 20)); o.onActivityCheck({ active: true, text: "Activity check (10m): active — edited 3 files, ran 2 commands; continuing." }); live = orch.liveBeesSnapshot({ threadId: tid }); during = store.state.workers.find((w) => w.status === "working"); return { ok: true, code: 0, text: "done", steps: [] }; })() }), stopRun: async () => ({ ok: true }) } });
    const tid = store.addThread({ title: "t" }).id; await orch.runWorkers({ threadId: tid, items: [{ name: "A", task: "Do it", taskType: "code" }] });
    assert.match(during.activityCheck.text, /edited 3 files/); assert.match(live[0].activityCheck.text, /edited 3 files/); const ev = events.find(([t, d]) => t === "worker_event" && d.event?.activityCheck)?.[1]; assert.equal(ev.event.type, "status"); assert.equal(ev.activity, undefined);
    assert.match(beeCheckHtml(during), /class="bz-check".+edited 3 files/); assert.equal(beeCheckHtml({ id: "x" }), ""); assert.match(beeCheckHtml({ id: "x", activityCheck: { active: false, text: "<b>nothing new</b>" } }), /bz-check quiet".*&lt;b&gt;/);
    assert.match(formatWorkerActivityLine(live[0]), / · Activity check \(10m\): active/); assert.match(buildQueenContext({ protocol: "full_tilt", routerState: state(), telemetry: {}, liveBees: live, threadId: tid }), /Activity check \(10m\): active — edited 3 files/);
  });
  test("no progress: one more try on the same seat with the true reason, never another model", async () => {
    const dir = tmp("retry"); const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "b.json") }); store.setProtocol("full_tilt"); const calls = []; const bad = { ok: false, code: null, stopped: false, stalled: true, timedOut: true, stallKind: "no_progress", text: "", steps: [], error: "stalled: no real progress over 20m (0 file edits, 0 advancing commands)", lastTool: "Read: gone.js" };
    const orch = new Orchestrator({ store, launchStaggerMs: 0, emit: () => {}, getRouterState: async () => state(), runners: { startRun: (o) => { calls.push(o); return { runId: `r${calls.length}`, pid: 1, promise: Promise.resolve(bad) }; }, stopRun: async () => ({ ok: true }) } });
    const [res] = await orch.runWorkers({ threadId: store.addThread({ title: "t" }).id, items: [{ name: "A", task: "Do it", taskType: "code" }] });
    assert.deepEqual(calls.map((c) => c.provider.id), ["claude", "claude"]); assert.equal(res.ok, false); assert.match(calls[1].prompt, /made no real progress: stalled: no real progress over 20m/); assert.doesNotMatch(calls[1].prompt, /command or loop hung/);
  });
  test("the old 30-minute default is switched off once; a number the user chose stays", () => {
    for (const storage of ["json", "sqlite"]) {
      const open = (d) => new StateStore({ dataDir: d, swarmStatePath: path.join(d, "s.json"), storage }); const old = (sec) => { const d = tmp(storage); const s = open(d); s.state.settings.safety.workerMaxSec = sec; delete s.state.settings.workerLimitV2122; s.save(); s.close?.(); return d; };
      const get = (d) => { const s = open(d); const v = s.getSafety().workerMaxSec; s.close?.(); return v; };
      const d = old(1800); assert.equal(get(d), 0, storage); const s = open(d); s.setSafety({ workerMaxSec: 1800 }); s.save(); s.close?.(); assert.equal(get(d), 1800, "picked again on purpose: it stays");
      for (const own of [600, 3600, 14_400, 0]) assert.equal(get(old(own)), own); assert.equal(get(tmp("new")), 0);
    }
  });
});
