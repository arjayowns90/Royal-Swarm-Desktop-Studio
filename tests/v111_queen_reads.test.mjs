// v1.1.1 (CTX-08): Queen Bee reads big files in parts and never loads the raw transcript of a CLI. Claude Code refuses the
// read itself; for every other CLI the run is watched, and a session that swallowed a transcript is not resumed again.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { queenSessionOverCeiling } from "../server/context_meter.mjs";
import { Orchestrator, buildQueenContext } from "../server/orchestrator.mjs";
import { QUEEN_READ_MAX_TOKENS, QUEEN_READ_RULE, TRANSCRIPT_MIN_BYTES, createReadWatch, isTranscriptPath, transcriptRoots } from "../server/queen_reads.mjs";
import { buildRouterState } from "../server/router.mjs";
import { CLAUDE_READONLY_SETTINGS, buildClaudeArgs, buildRunInvocation, claudeRulePath, createStreamParser, queenDenyRules, startRun } from "../server/runners.mjs";
import { StateStore } from "../server/state_store.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsds-v111-reads-"));
after(() => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ } });
let n = 0;
const tmp = () => { const d = path.join(root, `d${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const HOME = path.join(root, "home"); const LOG = path.join(HOME, ".claude", "projects", "p", "abc.jsonl");
const settingsOf = (args) => { assert.equal(args.filter((x) => x === "--settings").length, 1, "exactly one --settings"); return JSON.parse(args[args.indexOf("--settings") + 1]); };

describe("which files are transcripts", () => {
  test("the folders: home, a config folder of its own, CODEX_HOME, each once", () => {
    const own = path.join(root, "acct"); const cx = path.join(root, "cx");
    const base = [path.join(HOME, ".claude", "projects"), path.join(HOME, ".codex", "sessions")];
    assert.deepEqual(transcriptRoots({ homeDir: HOME, codexHome: null }), base);
    assert.deepEqual(transcriptRoots({ homeDir: HOME, configDir: path.join(HOME, ".claude"), codexHome: path.join(HOME, ".codex") }), base, "the same folder is named once");
    assert.deepEqual([...transcriptRoots({ homeDir: HOME, configDir: own, codexHome: cx })].sort(), [...base, path.join(own, "projects"), path.join(cx, "sessions")].sort());
  });
  test("paths and shell commands, whatever the slashes and the case", () => {
    const roots = [path.join(root, "acct", "projects"), ["D:", "Work", "projects"].join("\\")];
    for (const t of [LOG, LOG.replaceAll("\\", "/"), "C:\\U\\X\\.CLAUDE\\Projects\\p\\A.JSONL", "~/.claude-work/projects/p/a.jsonl", "/srv/x/.codex/sessions/2026/12/27/rollout-1.jsonl",
      "bash -lc 'cat ~/.codex/sessions/2026/r.jsonl | head -5'", "Get-Content \"C:\\\\u\\\\x\\\\.claude\\\\projects\\\\p\\\\a.jsonl\"", "rg -n needle ~/.codex/sessions -g *.jsonl",
      path.join(root, "acct", "projects", "q", "b.jsonl"), "cat /d/work/projects/q/b.jsonl"])
      assert.equal(isTranscriptPath(t, { roots }), true, t);
    for (const t of ["", null, undefined, 7, "C:/repo/data/train.jsonl", "C:/repo/projects/a.jsonl", "~/.claude/projects/p/notes.md", "~/.claude/settings.json", "~/.claude/projects/p/a.jsonlx", "ls ~/.claude/projects; cat data/train.jsonl"])
      assert.equal(isTranscriptPath(t, { roots }), false, String(t));
  });
});

describe("the watch on one run", () => {
  const seen = (evs, res = {}) => { const w = createReadWatch({ roots: transcriptRoots({ homeDir: HOME, codexHome: null }) }); for (const ev of evs) w.note(ev); return w.transcript(res); };
  const tool = (name, detail, extra = {}) => ({ type: "tool", name, detail, ...extra });
  test("tools that load a file count, others do not", () => {
    for (const name of ["Read", "read_file", "view_file", "open", "grep_search"]) assert.equal(seen([tool(name, LOG)]), true, name);
    assert.equal(seen([]), false); assert.equal(seen([null, { type: "text", text: LOG }]), false);
    assert.equal(seen([tool("list_dir", LOG)]), false); assert.equal(seen([tool("Read", "C:/repo/a.jsonl")]), false);
    assert.equal(seen([tool("Read", LOG, { sub: true })]), false, "a sub-agent fills its own context");
  });
  test("a shell command counts by what it printed", () => {
    const cat = `cat ${LOG}`;
    assert.equal(seen([tool("shell", cat)]), true, "an unknown size counts");
    assert.equal(seen([tool("shell", cat, { bytes: TRANSCRIPT_MIN_BYTES })]), true);
    assert.equal(seen([tool("shell", cat, { bytes: TRANSCRIPT_MIN_BYTES - 1 })]), false); assert.equal(seen([tool("shell", cat, { bytes: 0 })]), false);
    assert.equal(seen([tool("shell", "cat big.log", { bytes: 900_000 })]), false);
  });
  test("a read the CLI refused never reached her", () => {
    assert.equal(seen([tool("view_file", LOG)], { deniedTools: [{ tool: "view_file", path: LOG }] }), false);
    assert.equal(seen([tool("view_file", LOG)], { deniedTools: [{ tool: "view_file", path: "C:/repo/.git" }] }), true);
  });
  test("a refused read takes back only itself, never the one before or after it", () => {
    const other = LOG.replace("abc", "other"); const no = (p) => ({ tool: "view_file", path: p });
    assert.equal(seen([tool("view_file", LOG), tool("view_file", other)], { deniedTools: [no(other)] }), true); assert.equal(seen([tool("view_file", other), tool("view_file", LOG)], { deniedTools: [no(other)] }), true);
    assert.equal(seen([tool("view_file", LOG), tool("view_file", LOG)], { deniedTools: [no(LOG)] }), true, "the same file: one read of two was refused");
    assert.equal(seen([tool("view_file", LOG), tool("view_file", other)], { deniedTools: [no(other), no(LOG)] }), false);
  });
  test("agy: the refusal is tied to its own call, from the raw events on", () => {
    const step = (step_index, state, file) => JSON.stringify({ event: "step_update", step_update: { step_index, state, step_type: "tool", tool_name: "view_file", tool_info: { parameters: { AbsolutePath: file }, ...(state === "ERROR" ? { error: { message: "permission check failed for read_file: user denied permission" } } : {}) } } });
    const run = (...lines) => { const p = createStreamParser("agy"); const w = createReadWatch({ roots: transcriptRoots({ homeDir: HOME, codexHome: null }) }); for (const l of lines) for (const ev of p.push(l)) w.note(ev); return w.transcript(p.finish()); };
    const other = LOG.replace("abc", "other"); const ok = (i, f) => [step(i, "ACTIVE", f), step(i, "DONE", f)]; const no = (i, f) => [step(i, "ACTIVE", f), step(i, "ERROR", f)];
    assert.equal(run(...ok(1, LOG)), true); assert.equal(run(...no(1, LOG)), false); assert.equal(run(step(1, "ERROR", LOG)), false, "refused at once");
    assert.equal(run(...ok(1, LOG), ...no(2, other)), true); assert.equal(run(...ok(1, LOG), ...no(2, LOG)), true, "the same file"); assert.equal(run(...no(1, LOG), ...ok(2, LOG)), true); assert.equal(run(...no(1, LOG), ...no(2, LOG), ...no(3, other)), false);
  });
  test("Codex says how much a command printed, in bytes", () => {
    const run = (item) => createStreamParser("codex").push(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "cat x", ...item } }))[0];
    assert.equal(run({ aggregated_output: "\u00e4bc" }).bytes, 4); assert.equal(run({ aggregated_output: "" }).bytes, 0); assert.equal("bytes" in run({}), false);
  });
});

describe("a Claude Queen", () => {
  const base = { model: "claude-opus-5-6", effort: "high", mcpConfig: null, disallowMcp: [], emptyMcpConfig: null, homeDir: HOME };
  test("the deny rules have the form Claude Code understands, and no Grep entry", () => {
    const rules = queenDenyRules({ homeDir: HOME, codexHome: null });
    assert.deepEqual(rules, [".claude/projects", ".codex/sessions"].map((d) => `Read(${claudeRulePath(path.join(HOME, d))}/**/*.jsonl)`));
    for (const r of rules) assert.match(r, /^Read\(\/\/?[^\\]+\/\*\*\/\*\.jsonl\)$/);
    if (process.platform === "win32") assert.match(queenDenyRules({ homeDir: "C:\\U\\x", codexHome: null })[0], /^Read\(\/\/c\/U\/x\/\.claude\/projects\/\*\*\/\*\.jsonl\)$/);
  });
  test("only her read-only runs get them, new and resumed, in the one --settings", () => {
    for (const resume of [null, "sess-1"]) {
      const s = settingsOf(buildClaudeArgs({ ...base, readOnly: true, queenReads: true, resume, configDir: path.join(root, "acct") }));
      assert.equal(s.disableAllHooks, true); assert.ok(s.permissions.deny.includes(`Read(${claudeRulePath(path.join(root, "acct", "projects"))}/**/*.jsonl)`)); assert.ok(s.permissions.deny.every((r) => r.startsWith("Read(")));
    }
    assert.deepEqual(settingsOf(buildClaudeArgs({ ...base, readOnly: true })), CLAUDE_READONLY_SETTINGS);
    assert.equal(buildClaudeArgs({ ...base, readOnly: false, queenReads: true }).includes("--settings"), false);
  });
  test("both ways of building the call pass it on", () => {
    const deny = (extra) => settingsOf(buildRunInvocation({ provider: { runner: "claude" }, fullPrompt: "hi", readOnly: true, cwd: root, queenReads: true, ...extra }).args).permissions?.deny?.length > 0;
    assert.equal(deny({}), true); assert.equal(deny({ maxTurns: 3 }), true); assert.equal(deny({ queenReads: false }), false);
  });
  test("the child gets the read limit, unless the user set one", async () => {
    const KEY = "CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS"; const dir = tmp(); const script = path.join(dir, "env.mjs");
    fs.writeFileSync(script, `process.stdin.resume(); process.stdin.on("end", () => { console.log(JSON.stringify({ type: "result", result: String(process.env.${KEY} || "none") })); });`);
    const cmd = path.join(dir, process.platform === "win32" ? "fake.cmd" : "fake.sh"); // the form of an npm shim, which is started without cmd.exe
    fs.writeFileSync(cmd, process.platform === "win32" ? `@"${process.execPath}" "%~dp0\\env.mjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
    const run = async (opts) => (await startRun({ provider: { id: "claude", runner: "claude", binPath: cmd, readOnly: true }, prompt: "x", cwd: dir, readOnly: true, ...opts }).promise).text.trim();
    const saved = process.env[KEY]; delete process.env[KEY];
    try {
      assert.equal(await run({ queenReads: true }), String(QUEEN_READ_MAX_TOKENS)); assert.equal(await run({}), "none");
      process.env[KEY] = "5000"; assert.equal(await run({ queenReads: true }), "5000");
    } finally { if (saved === undefined) delete process.env[KEY]; else process.env[KEY] = saved; }
  });
});

test("the rule stands in a fresh prompt, once, and not in a resumed one", () => {
  const fresh = buildQueenContext({ protocol: "normal" });
  assert.equal(fresh.split(QUEEN_READ_RULE).length, 2); assert.equal(buildQueenContext({ protocol: "normal", resuming: true }).includes(QUEEN_READ_RULE), false);
  assert.match(QUEEN_READ_RULE, /never pass allow_large/);
});

test("a transcript is reason enough to give a session up", () => {
  assert.equal(queenSessionOverCeiling({ windowTokens: 0, limitTokens: 400_000, transcriptRead: true }), true);
  assert.equal(queenSessionOverCeiling({ windowTokens: 20_000, limitTokens: 400_000 }), false);
});

/** One chat whose Queen runs on the given CLI. */
function hive(runner, reply) {
  const dir = tmp(); const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "s.json"), storage: "json" });
  const th = store.addThread({ title: "t" }); const runs = []; const events = []; const id = runner === "agy" ? "gemini" : runner;
  store.updateSettings({ taskModels: { queen: { providerId: id, model: "", effort: "high" } } });
  const providers = { [id]: { id, label: id, tier: "flagship", runner, binPath: "fake", capabilities: ["queen", "plan", "review", "code"], readOnly: true, quotaGroup: id, defaultPrio: "burn", available: true, model: { claude: "claude-opus-5-6", codex: "gpt-6.3-astra", agy: "gemini-4-neon" }[runner] } };
  const orch = new Orchestrator({
    store, launchStaggerMs: 0, emit: (type, data) => events.push({ type, ...data }),
    getRouterState: async () => buildRouterState({ providers, order: [id], protocol: store.getProtocol(), safety: { ...store.getSafety(), apiKeyModeActive: false } }),
    runners: { startRun: (o) => { runs.push(o); const i = runs.length; return { runId: `r${i}`, pid: null, promise: Promise.resolve({ ok: true, text: `REPLY_TO_USER:\nanswer ${i}`, steps: [], sessionId: `sess-000${i}-aaaa`, ...reply(o, i) }) }; }, stopRun: async () => { throw new Error("a read never ends a run"); } },
  });
  return { store, th, orch, runs, events, session: () => store.cliSessionFor(th.id, runner) };
}
const usage = (contextTokens) => ({ inputTokens: 1000, outputTokens: 10, contextTokens });

describe("a Queen turn that read a transcript", () => {
  test("Codex: the answer stays, the small session goes, and the chat says why", async () => {
    const h = hive("codex", (o) => { o.onEvent({ type: "tool", name: "shell", detail: `cat ${LOG}`, bytes: 400_000 }); return { usage: usage(30_000) }; });
    await h.orch.handleMessage(h.th.id, "go", { chatText: "go" });
    const said = h.store.getMessages(h.th.id).filter((m) => m.role === "queen").at(-1);
    assert.match(said.text, /answer 1/); assert.deepEqual(said.meta.sessionRotated, { tokens: 30_000, ceiling: 160_000, reason: "transcript" });
    assert.equal(h.session(), null); assert.equal(h.runs[0].queenReads, true);
    assert.ok(h.events.some((e) => e.type === "notice" && e.text === "Queen Bee read a raw CLI transcript, so her next reply starts a new session with this chat's history."));
  });
  test("also when the CLI did not tell the size of its window", async () => {
    const h = hive("codex", (o) => { o.onEvent({ type: "tool", name: "shell", detail: `cat ${LOG}` }); return {}; });
    const q = await h.orch.runQueen({ threadId: h.th.id, prompt: "one" });
    assert.deepEqual([q.sessionRotated.tokens, q.sessionRotated.reason], [0, "transcript"]); assert.equal(h.session(), null);
  });
  test("Gemini: a transcript that was read stays a reason when a later one is refused; a refusal alone is none", async () => {
    const other = LOG.replace("abc", "other"); const read = (o, detail, extra = {}) => o.onEvent({ type: "tool", name: "view_file", detail, ...extra }); const deniedTools = [{ tool: "view_file", path: other }];
    const h = hive("agy", (o) => { read(o, LOG); read(o, other, { denied: true }); return { usage: usage(30_000), deniedTools }; }); assert.equal((await h.orch.runQueen({ threadId: h.th.id, prompt: "one" })).sessionRotated?.reason, "transcript"); assert.equal(h.session(), null);
    const k = hive("agy", (o) => { read(o, other, { denied: true }); return { usage: usage(30_000), deniedTools }; }); assert.equal((await k.orch.runQueen({ threadId: k.th.id, prompt: "one" })).sessionRotated, undefined); assert.equal(k.session(), "sess-0001-aaaa");
  });
  test("a session that was over the ceiling anyway is reported as full", async () => {
    const h = hive("codex", (o) => { o.onEvent({ type: "tool", name: "shell", detail: `cat ${LOG}` }); return { usage: usage(210_000) }; });
    assert.deepEqual((await h.orch.runQueen({ threadId: h.th.id, prompt: "one" })).sessionRotated, { tokens: 210_000, ceiling: 160_000 });
  });
  test("Claude asks and is refused, so her session stays; other files never cost one", async () => {
    const c = hive("claude", (o) => { o.onEvent({ type: "tool", name: "Read", detail: LOG }); return { usage: usage(30_000) }; });
    assert.equal((await c.orch.runQueen({ threadId: c.th.id, prompt: "one" })).sessionRotated, undefined); assert.equal(c.session(), "sess-0001-aaaa"); assert.equal(c.runs[0].queenReads, true);
    const x = hive("codex", (o) => { o.onEvent({ type: "tool", name: "shell", detail: "cat big.log", bytes: 400_000 }); return { usage: usage(30_000) }; });
    assert.equal((await x.orch.runQueen({ threadId: x.th.id, prompt: "one" })).sessionRotated, undefined); assert.equal(x.session(), "sess-0001-aaaa");
  });
});
