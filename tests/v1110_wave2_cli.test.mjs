// v1.1.10 Wave 2, lane 2G: command-line tools, sign-in and usage (#8, B-19, B-20, B-28, B-29, B-58, B-59, B-60, B-63). Fake servers, fake
// shims in temporary folders and Node itself as the program. No window, no network, no real CLI.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createAccountStore } from "../server/account_pool.mjs";
import { cliVersionOf, probeExtraCli, verifyCli } from "../server/discovery.mjs";
import { classifyWorkerFailure, isAuthFailure, Orchestrator } from "../server/orchestrator.mjs";
import { createStreamParser, startRun } from "../server/runners.mjs";
import { StateStore } from "../server/state_store.mjs";
import { parseExeShim, resolveDirectCommand } from "../server/subprocess.mjs";
import { readBrowserUsage } from "../server/telemetry.mjs";
import { tempDir } from "./temp_dirs.mjs";

const win = { skip: process.platform !== "win32" };
const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); return file; };

describe("B-19: a local model that fails in the middle of its answer", () => {
  const run = (kind, lines, hang = false) => { let closed = false; const seen = [];
    const fetchImpl = async () => ({ ok: true, status: 200, body: (async function* () { try { yield new TextEncoder().encode(lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n"); if (hang) await new Promise((r) => setTimeout(r, 60_000).unref()); } finally { closed = true; } })() });
    const h = startRun({ provider: { id: "local_x", runner: "local", localKind: kind, baseUrl: "http://127.0.0.1:1", model: "m" }, prompt: "hi", readOnly: true, fetchImpl, onEvent: (e) => seen.push(e) });
    return h.promise.then((r) => ({ ...r, closed, seen })); };
  test("the run fails, says why and keeps the text it had", async () => {
    let r = await run("ollama", [{ error: "llama runner process has terminated: out of memory" }]); assert.equal(r.ok, false); assert.match(r.error, /out of memory/); assert.equal(r.text, "");
    r = await run("ollama", [{ message: { content: "Here is the first ha" }, done: false }, { error: "runner has terminated" }, { message: { content: "late" } }]); assert.equal(r.ok, false); assert.equal(r.text, "Here is the first ha"); assert.equal(r.stopped, false); assert.equal(r.closed, true);
    r = await run("openai", ['data: {"choices":[{"delta":{"content":"Half"}}]}', 'data: {"error":{"message":"context length exceeded"}}']); assert.equal(r.ok, false); assert.equal(r.text, "Half"); assert.match(r.error, /context length exceeded/);
    r = await run("openai", ['data: {"error":{"code":1}}']); assert.equal(r.ok, false); assert.match(r.error, /reported an error/);
  });
  test("a good answer stays good, with odd lines in it too", async () => {
    let r = await run("ollama", ["null", "[]", "7", "{broken", { message: null }, { message: { content: { a: 1 } } }, { message: { content: "Done." }, error: null }]); assert.equal(r.ok, true, r.error); assert.equal(r.text, "Done.");
    r = await run("openai", ["data: null", 'data: {"choices":[]}', 'data: {"choices":[{"delta":{"content":"Yes"}}]}', "data: [DONE]"]); assert.equal(r.ok, true, r.error); assert.equal(r.text, "Yes");
  });
});

describe("B-60: valid JSON in a shape nobody expects", () => {
  const ODD = [null, 7, "x", [], [null], {}, { a: 1 }, true];
  test("no event of any CLI ever throws", () => {
    const shapes = (v) => [{ type: v }, { type: "assistant", message: v }, { type: "assistant", message: { content: v } }, { type: "assistant", message: { content: [v] } }, { type: "assistant", message: { content: [{ type: "text", text: v }, { type: "thinking", thinking: v }, { type: "tool_use", id: v, name: v, input: v }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: v, content: v }] } }, { type: "item.completed", item: v }, ...["agent_message", "reasoning", "command_execution", "file_change", "mcp_tool_call"].map((type) => ({ type: "item.completed", item: { type, id: v, text: v, summary: v, command: v, changes: v, aggregated_output: v } })), { type: "item.completed", item: { type: "file_change", changes: [v] } },
      { msg: v }, { msg: { type: "agent_message", message: v } }, { msg: { type: "token_count", info: v } }, { type: "turn.completed", usage: v }, { type: "turn.failed", error: v }, { type: "error", message: v, error: v }, { type: "result", result: v, usage: v, status: v }, { type: "rate_limit_event", rate_limit_info: v },
      { type: "tool_call", rawInput: v, toolName: v }, { type: "text", data: v }, { type: "stream_event", event: v }, { event: "step_update", step_update: v }, ...["tool", "agent_response", "thought"].map((step_type) => ({ event: "step_update", step_update: { step_type, step_index: v, state: "ERROR", tool_info: v, tool_name: v, text_delta: v } })), { event: "result", result: v }, { event: "result", result: { denied_actions: [v], response: v } }, { event: "error", error: v }, { session_id: v }];
    for (const kind of ["claude", "codex", "agy", "grok"]) for (const v of ODD) for (const ev of shapes(v)) {
      const p = createStreamParser(kind); const text = JSON.stringify(ev);
      assert.doesNotThrow(() => { for (const e of p.push(text)) for (const k of ["text", "detail"]) assert.ok(e[k] == null || typeof e[k] === "string" || e.type === "session", `${kind} ${text} ${k}`); assert.equal(typeof p.finish().text, "string"); }, `${kind} ${text}`);
    }
  });
  test("the good parts around it count, and an error stays an error", () => {
    const p = createStreamParser("claude"); for (const ev of [{ type: "assistant", message: { content: [null, { type: "text", text: "One" }, { type: "tool_use", name: "Bash", input: { command: ["a"], description: "Run it" } }] } }, { type: "result", result: { odd: 1 }, is_error: true }]) p.push(JSON.stringify(ev));
    const r = p.finish(); assert.equal(r.text, "One"); assert.equal(r.isError, true); assert.equal(r.steps.find((s) => s.type === "tool").detail, "Run it");
    const c = createStreamParser("codex"); c.push('{"type":"turn.failed","error":"boom"}'); assert.equal(c.finish().isError, true); assert.equal(c.finish().steps.at(-1).text, "boom");
  });
});

describe("B-20 and B-58: npm shims that need no cmd.exe", () => {
  const SHIM = (rel) => `@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\${rel}"   %*\r\n`; const NODE_SHIM = '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\q\\cli.js" %*\r\n'; const W = { platform: "win32" };
  test("only npm's own form is read; a file that does anything else goes the old way", win, () => {
    const at = "C:\\n\\x.cmd"; const want = "C:\\n\\node_modules\\x\\bin\\x.exe"; const rel = "node_modules\\x\\bin\\x.exe";
    assert.equal(parseExeShim(SHIM(rel), at), want); assert.equal(parseExeShim(`@"%~dp0\\${rel}"   %*`, at), want);
    for (const t of [`SET KEY=1\r\n${SHIM(rel)}`, `${SHIM(rel)}del x`, `"%dp0%\\${rel}" --flag %*`, `"%dp0%\\node.exe" %*`, SHIM(rel) + SHIM(rel), `"C:\\${rel}" %*`, "", null, `"%dp0%\\a.exe" & "%dp0%\\b.exe" %*`]) assert.equal(parseExeShim(t, at), null, String(t));
  });
  test("a real program behind a shim starts directly, with any prompt; a missing one does not", win, async () => {
    const dir = tempDir("rsds-w2g-"); const rel = "node_modules\\x\\bin\\x.exe"; const shim = put(path.join(dir, "x.cmd"), SHIM(rel)); assert.equal(resolveDirectCommand(shim, ["a"], W).viaCmd, true);
    const exe = path.join(dir, rel); fs.mkdirSync(path.dirname(exe), { recursive: true }); fs.copyFileSync(process.execPath, exe); const args = ["-p", 'process.argv.slice(1).join("|")', "line 1\nsay \"hi\" & 100%"];
    assert.deepEqual(resolveDirectCommand(shim, args, W), { file: exe, args, direct: true, viaCmd: false });
    const { execHiddenAsync } = await import("../server/subprocess.mjs"); const r = await execHiddenAsync(shim, args, { timeout: 20_000 }); assert.equal(r.ok, true, r.error); assert.equal(r.stdout.trim(), args[2]);
  });
  test("a home folder with '&' works for Node and exe shims; a shell still refuses it", win, async () => {
    const npm = path.join(tempDir("rsds-w2g-"), "Tom & Jerry", "npm"); put(path.join(npm, "node_modules", "q", "cli.js"), "process.stdin.resume();process.stdin.on('end',()=>console.log('OK ran'));"); const shim = put(path.join(npm, "qwen.cmd"), NODE_SHIM);
    const r = await startRun({ provider: { id: "qwen", cli: "qwen", runner: "qwen", binPath: shim }, prompt: "hi", cwd: npm, readOnly: true }).promise; assert.match(r.text, /OK ran/);
    put(path.join(npm, "bin", "x.exe"), "x"); assert.equal(resolveDirectCommand(put(path.join(npm, "x.cmd"), SHIM("bin\\x.exe")), [], W).direct, true);
    const bat = put(path.join(npm, "tool.cmd"), "@echo off\r\necho hi\r\n"); assert.throws(() => resolveDirectCommand(bat, [], W), /unsafe/); assert.throws(() => resolveDirectCommand(put(path.join(path.dirname(path.dirname(npm)), "t.cmd"), "echo hi"), ["a & b"], W), /unsafe argument/);
  });
});

test("B-59: a CLI is there only when it ends well and names its own version", async () => {
  for (const [text, want] of [["2.1.4 (Claude Code)", "2.1.4"], ["codex-cli 0.98.0", "0.98.0"], ["2025.09.18-7ae6800", "2025.09.18-7ae6800"], ["warning: old config\n1.5.0", "1.5.0"], ["\nNode.js v24.1.0", null], ["Error: x\n    at Module (node:internal/modules/cjs/loader:1.2.3)\nNode.js v24.1.0", null], ["node v24.1.0", null], ["", null], ["nodeagent 1.2.3", "1.2.3"]]) assert.equal(cliVersionOf(text), want, text);
  const say = (err, out, errOut = "") => (_f, _a, _o, cb) => cb(err, out, errOut); const entry = { cli: "qwen", found: true, path: "qwen" }; const crash = Object.assign(new Error("exit 1"), { code: 1 });
  for (const [impl, ok] of [[say(null, "0.5.0"), true], [say(crash, "", "Error: Cannot find module\nNode.js v24.1.0"), false], [say(crash, "0.5.0"), false], [say(null, "Node.js v24.1.0"), false], [say(null, "hello"), false]]) { const r = await verifyCli(entry, { execImpl: impl }); assert.equal(r.available, ok); assert.equal(r.status, ok ? "ok" : "version_check_failed"); assert.equal(r.version, ok ? "0.5.0" : null); }
  const dir = tempDir("rsds-w2g-"); put(path.join(dir, "node_modules", "q", "cli.js"), "require('./missing-dependency');"); const shim = put(path.join(dir, "qwen.cmd"), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\q\\cli.js" %*\r\n');
  if (process.platform === "win32") for (const r of [await verifyCli({ cli: "qwen", found: true, path: shim }), await probeExtraCli({ cli: "cursor", found: true, path: shim })]) assert.deepEqual([r.available, r.status, r.version], [false, "version_check_failed", null]);
});

test("B-28: 429 rests a seat only as an HTTP answer", () => {
  const kind = (r) => classifyWorkerFailure({ ok: false, cli: "codex", ...r }); const exit = "codex exited with code 1";
  for (const t of ["HTTP 429", "429 too many requests", "429 rate limit exceeded", "status code: 429", "API Error: 429 {\"type\":\"error\"}", "unexpected status 429 Too Many Requests: x", "local model HTTP 429", '{"code":429,"message":"x"}', "[429] slow down", "RESOURCE_EXHAUSTED (429)", "429", "Error 429, retrying", "request failed (429)"]) for (const r of [{ error: t }, { error: exit, stderr: `one\n${t}` }]) assert.equal(kind(r), "quota", JSON.stringify(r));
  for (const t of ["TypeError: x\n    at run (C:\\proj\\build.js:429:15)", "warning: indexed 429 files", "src/a.ts(429,3): error TS2322", "error: 429 tests failed", "build.js:429", "took 429 ms", "1.429", "429 files changed", "line 429"]) assert.equal(kind({ error: exit, stderr: t }), "error", t);
});

describe("B-29: an account that only rests is not signed out", () => {
  const rig = ({ rotate = true } = {}) => { const d = tempDir("rsds-w2g-a-"); const pool = createAccountStore({ dataDir: d }); const [a, b] = ["a", "b"].map((x) => pool.add({ provider: "claude", label: x, configDir: path.join(d, x) })); if (rotate) pool.setPolicy("claude", { autoRotate: true, tosAcknowledged: true });
    const asked = []; const orch = new Orchestrator({ store: new StateStore({ dataDir: d, swarmStatePath: path.join(d, "s.json") }), getRouterState: async () => ({}), runners: {}, accountPool: pool, onAuthError: (x) => asked.push(x) }); const fail = (accountId) => orch.noteAuthFailure({ id: "claude", cli: "claude", label: "Claude" }, { ok: false, accountId, text: "Invalid API key · Please run /login" }); return { pool, a, b, orch, asked, fail }; };
  test("one signed out, the other cooling: the seat rests until that one is back", () => {
    const x = rig(); const until = x.pool.noteUsage(x.b.id, { limited: true }).limitedUntil; assert.equal(x.fail(x.a.id), false); assert.equal(x.orch.authOut.has("claude"), false); assert.equal(x.asked.length, 0); assert.equal([...x.orch.quotaCooldowns.values()][0].until, until);
    x.fail(null); assert.equal(x.orch.authOut.has("claude"), false, "a run on the default login does not decide it either");
  });
  test("both signed out, or the user lets no account take over: signed out", () => {
    const x = rig(); x.pool.noteUsage(x.b.id, { limited: true }); x.fail(x.a.id); assert.equal(x.fail(x.b.id), true); assert.equal(x.orch.authOut.has("claude"), true); assert.equal(x.asked.length, 1);
    const y = rig({ rotate: false }); y.pool.noteUsage(y.b.id, { limited: true }); y.fail(y.a.id); assert.equal(y.orch.authOut.has("claude"), true);
  });
});

test("B-63: what the project's own commands print never signs a CLI out; the CLI's own words still do", () => {
  const is = (r) => isAuthFailure({ ok: false, cli: "claude", ...r });
  for (const r of [
    { error: "exit code 1", stderr: "FAIL tests/auth.test.js\n  login > rejects a bad password\n    Expected: 200\n    Received: 401\n    Error: not authenticated\n      at Object.<anonymous> (tests/auth.test.js:12:5)" },
    { error: "Command failed: npm test", stderr: "[app] User is not logged in, redirecting to /signin" }, { error: "exit 1", stderr: "E   AssertionError: authentication required\ntests/test_api.py:33: AssertionError" },
    { error: "Build failed: src/auth.ts(12,3): error TS2322: Type '\"not authenticated\"' is not assignable to type 'Status'." }, { error: "exit 22", stderr: "curl: (22) The requested URL returned error: 401\n{\"error\":\"access token expired\"}" },
    { error: "exit 1", stderr: "- Expected\n+ Received\n- <h1>Welcome</h1>\n+ <h1>Please log in to continue</h1>" }, { error: "exit 1", stderr: "Error response from daemon: unauthorized: authentication required" },
    { error: "exit 1", stderr: "npm ERR! code E401\nnpm ERR! 401 Unauthorized - GET https://registry.npmjs.org/@acme/private - authentication required" }, { error: "exit 128", stderr: "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/your-org/y.git/'" },
    { error: "exit 1", stderr: "[next-auth][warn] OAuth callback requires NEXTAUTH_URL; oauth provider google required in production" }, { error: "tests failed", stderr: "INFO session: token has expired for user 42, asking client to re-authenticate" },
    { text: "Not logged in users were sent to /home because the guard read the wrong cookie. I fixed src/guard.ts." }, { text: "The route returns 401 Unauthorized when the header is missing. ".repeat(20) },
  ]) assert.equal(is(r), false, JSON.stringify(r).slice(0, 200));
  for (const r of [{ text: "Invalid API key · Please run /login" }, { error: "API Error: 401 {\"type\":\"error\",\"error\":{\"type\":\"authentication_error\",\"message\":\"OAuth token has expired. Please obtain a new token or refresh your existing token.\"}}" }, { cli: "codex", error: "Not logged in. Run `codex login`." }, { error: "exit 1", stderr: "Error: Not authenticated. Please run claude login" },
    { stderr: "[ERROR] Not logged in" }, { cli: "qwen", stderr: "[API Error] No auth type is selected" }, { cli: "codex", stderr: "2026-12-01T10:00:00Z ERROR codex_core: Your access token has expired" }, { stderr: "Error: Not logged in\n    at main (C:\\n\\node_modules\\@anthropic-ai\\claude-code\\cli.js:1:2)" }, { cli: "codex", stderr: "[app] ready\nNot logged in. Run codex login" }, { stderr: "[2026-12-01 10:00] not authenticated" }]) assert.equal(is(r), true, JSON.stringify(r));
});

test("#8: each usage window takes its own newest reading, and none from the future", () => {
  const dir = tempDir("rsds-w2g-u-"); const T = 1_790_000_000; const now = T * 1000; let n = 0;
  const file = (o) => put(path.join(dir, `${++n}.json`), JSON.stringify(o)); const g = (weekly_used, weekly_at, five_h_used, five_h_at) => ({ weekly_used, weekly_at, weekly_resets_at: weekly_at + 1000, five_h_used, five_h_at, five_h_resets_at: five_h_at + 500 });
  const a = file({ updated_at: T - 5, google_gemini: g(40, T - 10, 70, T - 900) }); const b = file({ updated_at: T - 5, google_gemini: g(30, T - 800, 20, T - 20) });
  for (const list of [[a, b], [b, a]]) { const { gemini: r } = readBrowserUsage(list, now); assert.deepEqual([r.weeklyPct, r.weeklyAt, r.weeklyResetsAt], [40, (T - 10) * 1000, (T + 990) * 1000]); assert.deepEqual([r.fiveHPct, r.fiveHAt, r.fiveHResetsAt], [20, (T - 20) * 1000, (T + 480) * 1000]); assert.equal(r.at, (T - 10) * 1000); }
  const f = file({ updated_at: T, google_gemini: g(99, T + 1, 25, T) }); const { gemini: r } = readBrowserUsage([f, a], now); assert.deepEqual([r.weeklyPct, r.fiveHPct], [40, 25], "one second ahead is ahead; now is not");
  assert.equal(readBrowserUsage(file({ updated_at: T + 50, google_claude: { weekly_used: 5 } }), now), null); assert.deepEqual([readBrowserUsage(f, now).gemini.weeklyPct, readBrowserUsage(f, now).gemini.weeklyAt], [null, 0]);
  const old = file({ google_claude: { weekly_used: 5 } }); assert.equal(readBrowserUsage(old, now).gclaude.weeklyPct, 5, "a reading without a time is the oldest, not a wrong one");
  const [x, y] = [file({ google_gemini: g(1, T, 1, T) }), file({ google_gemini: g(2, T, 2, T) })]; assert.equal(readBrowserUsage([x, y], now).gemini.weeklyPct, 1, "a tie: the first file");
});
