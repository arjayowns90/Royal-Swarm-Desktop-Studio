// v1.1.4 (TEL-02, HST-25): a Claude login that ends. The incident is replayed offline with fake CLIs and made-up sign-in files:
// nothing in here reads a real login, starts a real CLI or touches the network.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { claudeLoginOver, claudeLoginValid, createClaudeLoginWatch, inspectClaudeLogin, parseClaudeLogin } from "../server/claude_oauth_usage.mjs";
import { buildProviders, looksLikeAuthError } from "../server/discovery.mjs";
import { classifyWorkerFailure, isAuthFailure, isRetryableWorkerFailure } from "../server/orchestrator.mjs";
import { createSignInState } from "../server/signin_state.mjs";
import { STUCK_EXCLUDED, excludedKind } from "../server/stuck_loop.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { splitModelGroups } from "../web/model_drag.js";
import { isVisibleModel, loginBadgeHtml, signedOutSeats, signedOutStripHtml, visibleRanks } from "../web/model_login.js";
import { closeAll, git, json, makeHive, script, T, until } from "./v2120_studio_rig.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsds-v114-login-"));
after(async () => { await closeAll(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); });
let seq = 0;
const tmp = () => { const d = path.join(root, `d${++seq}`); fs.mkdirSync(d); return d; };
const DAY = 86_400_000;

/** The exact words of the incident. */
const LOGIN_ERROR = "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs";
const signedOutRun = { ok: false, text: LOGIN_ERROR };
/** Every CLI names its own login command: Claude's words say nothing about Codex. */
const signedOutOf = (_, r) => ({ ok: false, text: isClaude(r) ? LOGIN_ERROR : `Not logged in. Run ${r.provider === "gemini" ? "agy" : r.provider} login` });
const isClaude = (rec) => ["claude", "fable"].includes(rec.provider);
/** The incident's sign-in file: both tokens empty, the end of the login written down. */
const ended = (o = {}) => JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken: "", expiresAt: 0, refreshTokenExpiresAt: 1_790_000_000_000, loginEnded: "time_limit", ...o } });
const good = (o = {}) => JSON.stringify({ claudeAiOauth: { accessToken: "fake-access-SECRET", refreshToken: "fake-refresh-SECRET", expiresAt: Date.now() + 3600e3, refreshTokenExpiresAt: Date.now() + 90 * DAY, ...o } });
/** The department's specialty puts Claude first and Codex second, as in the incident. */
const engineering = (h) => { h.store.updateSettings({ specialtyRouting: true }); h.studio.updateDept(h.ids.UI, { specialty: "engineering" }); };
const texts = (h) => h.messages().map((m) => m.text).join("\n");
const reportOf = (task) => `Findings of ${task}\n\n- line one of ${task}\n- line two of ${task}\n${`${task} detail. `.repeat(120)}\nlast words of ${task}`;

// ------------------------------------------------------------------ 1 + 2) the incident
describe("1) the incident: six bees are done, then the Lead's Claude login ends", () => {
  const SIX = ["One", "Two", "Three", "Four", "Five", "Six"];
  const audit = (over = {}, o = {}) => ({ run: script({ to: ["UI"], plans: { UI: SIX.map((n) => T(n, { taskType: "audit" })) }, worker: (_, r) => reportOf(r.task), over, ...o }) });

  test("one failed Claude launch, then a Codex Lead with all six full reports and one Queen review", async () => {
    let first = 0; let queenOnClaude = 0;
    const h = await makeHive(audit({
      lead_review: (_, r) => (isClaude(r) ? (first++, signedOutRun) : undefined),
      queen_review: (_, r) => (isClaude(r) ? (queenOnClaude++, signedOutRun) : undefined),
    }));
    engineering(h);
    await h.go(); const job = await h.finish();
    assert.equal(first, 1, "Claude is asked once, never a second time"); assert.equal(queenOnClaude, 0, "and never again for the Queen's review");
    assert.deepEqual(h.of("lead_review").map((r) => r.provider), ["claude", "codex"]);
    assert.equal(h.of("worker").length, 6, "no bee works twice"); assert.equal(h.of("plan").length, 1);
    const prompt = h.of("lead_review")[1].o.prompt;
    for (const n of SIX) for (const part of [`Findings of ${n}\n`, `line two of ${n}`, `last words of ${n}`]) assert.ok(prompt.includes(part), part.trim());
    assert.doesNotMatch(prompt, /\[Truncated at/);
    assert.equal(h.of("queen_review").length, 1);
    assert.equal(job.launchesUsed, 8, "a plan, six bees and one review: the refused launch is given back");
    assert.match(texts(h), /not signed in, so its work goes to another seat/); assert.doesNotMatch(texts(h), /out of quota/i);
    assert.ok(!h.messages().some((m) => m.role === "queen" && /Failed to authenticate/.test(m.text)), "a login error is never Queen Bee's answer");
    assert.ok(!h.store.getMessages(h.rows().getDepartment(h.ids.UI).threadId).some((m) => m.meta?.lead && /Failed to authenticate/.test(m.text)), "nor the Lead's");
  });

  test("a bee that is signed out does not use up a try, and its work moves on", async () => {
    let n = 0;
    const h = await makeHive({ run: script({ plans: { UI: [T("Write")] }, worker: (_, r) => (r.provider === "claude" ? (n++, { ok: false, error: LOGIN_ERROR }) : undefined) }) });
    await h.go(); await h.finish();
    assert.equal(n, 1); assert.deepEqual(h.tasks().map((t) => [t.status, t.attempt]), [["done", 1]]);
    assert.ok(h.of("worker").at(-1).provider !== "claude");
  });

  test("2) no free Lead seat: the job pauses with every report, and Resume after a restart goes straight to the review", async () => {
    let out = true;
    const h = await makeHive({ ...audit({ lead_review: (_, r) => (out && isClaude(r) ? signedOutRun : undefined) }), router: { enabled: { codex: false, gemini: false } } });
    await h.go(); const job = await h.finish("parked");
    assert.equal(job.signedOutParked, true); assert.match(job.reason, /signed out|not signed in/i); assert.match(job.reason, /6 finished worker reports are kept/); assert.doesNotMatch(job.reason, /quota/i);
    assert.deepEqual(h.tasks().map((t) => t.status), Array(6).fill("done"));
    await h.restart(); out = false; const before = h.runners.log.length;
    h.studio.resumeJob(job.id, { userInitiated: true }); await h.finish();
    const again = h.runners.log.slice(before); assert.deepEqual(again.map((r) => r.kind), ["lead_review", "queen_review"], "no plan and no bee runs again");
    for (const n of SIX) assert.ok(again[0].o.prompt.includes(`last words of ${n}`), n);
  });

  test("stopping that paused job keeps the finished work", async () => {
    const h = await makeHive({ ...audit({ lead_review: () => signedOutRun }), router: { enabled: { codex: false, gemini: false } } });
    await h.go(); const { id } = await h.finish("parked"); await h.studio.stopJob(id, "now");
    assert.equal(h.studio.job(id).status, "stopped"); assert.deepEqual(h.tasks().map((t) => t.status), Array(6).fill("done"));
    const room = h.store.getMessages(h.rows().getDepartment(h.ids.UI).threadId).map((m) => m.text).join("\n"); assert.match(room, /last words of Six/);
  });

  test("only the Queen's review has no seat: the finished reports are posted and the job ends normally", async () => {
    const h = await makeHive(audit({ queen_review: signedOutOf }));
    await h.go(); await h.finish();
    const all = texts(h); assert.match(all, /UI is finished/); assert.match(all, /review did not run/i); assert.ok(!h.messages().some((m) => m.role === "queen" && /Failed to authenticate|Not logged in/.test(m.text)));
  });
});

// ------------------------------------------------------------------ 3) no false alarm, no broken promise
describe("3) what never counts as signed out, and what a failover never does", () => {
  test("isAuthFailure: only a failed run that says it itself", () => {
    for (const r of [signedOutRun, { ok: false, error: LOGIN_ERROR }, { ok: false, stderr: LOGIN_ERROR }]) { assert.equal(isAuthFailure(r), true); assert.equal(classifyWorkerFailure(r), "auth"); assert.equal(isRetryableWorkerFailure(r), true); }
    for (const [why, r] of Object.entries({
      "a good answer that quotes the command": { ok: true, text: "Failed to authenticate? Run `claude auth login`." },
      "a stopped run": { ok: false, stopped: true, text: LOGIN_ERROR }, "a run out of time": { ok: false, timedOut: true, text: LOGIN_ERROR },
      "another error explains it": { ok: false, error: "exit code 1", text: LOGIN_ERROR },
      "half an answer about the topic": { ok: false, text: `I looked at the sign-in page. It tells people to run claude auth login. ${"x".repeat(50)}` },
      "a long answer that begins like it": { ok: false, text: `Failed to authenticate is the message we show. ${"More words. ".repeat(100)}` },
      "GitHub's 401": { ok: false, text: "Failed to authenticate with GitHub: 401 Bad credentials" },
    })) { assert.equal(isAuthFailure(r), false, why); assert.notEqual(classifyWorkerFailure(r), "auth", why); }
    assert.equal(classifyWorkerFailure({ ok: false, error: "429 too many requests" }), "quota", "quota is judged first");
    assert.equal(looksLikeAuthError(LOGIN_ERROR), true); assert.ok(STUCK_EXCLUDED.includes("auth")); assert.equal(excludedKind({ failureKind: "auth" }), "auth");
  });
  test("another service's 401 in the output is not the CLI's own login, except for Copilot, which signs in through GitHub", () => {
    const stderr = "HTTP 401: Unauthorized (https://api.github.com)\nTry authenticating with: gh auth login";
    for (const r of [{ ok: false, stderr }, { ok: false, stderr, cli: "codex" }, { ok: false, error: "exit code 1", stderr: "npm error 401 Unauthorized - GET https://registry.example.invalid/x" }]) { assert.equal(isAuthFailure(r), false); assert.equal(classifyWorkerFailure(r), "error"); }
    assert.equal(isAuthFailure({ ok: false, cli: "copilot", stderr }), true); assert.equal(isAuthFailure({ ok: false, cli: "codex", stderr: `${stderr}\nNot logged in. Run codex login` }), true, "its own line still counts");
    assert.equal(isAuthFailure({ ok: false, text: 'API Error: 401 {"type":"error","error":{"message":"OAuth token has expired."}} · Please run /login' }), true); assert.equal(isAuthFailure({ ok: false, text: "Invalid API key · Please run /login" }), true);
    assert.equal(isAuthFailure({ ok: false, text: "401 is the code the page shows. I looked at the route that sends it." }), false);
  });
  test("(a) Claude's login error counts although stderr holds an unrelated warning", () => {
    const r = { ok: false, cli: "claude", text: LOGIN_ERROR, stderr: "(node:4120) [DEP0190] DeprecationWarning: Passing args to a child process with shell option true" };
    assert.equal(isAuthFailure(r), true); assert.equal(classifyWorkerFailure(r), "auth"); assert.equal(isAuthFailure({ ...r, ok: true }), false); assert.equal(isAuthFailure({ ...r, blocked: true }), false);
    assert.equal(isAuthFailure({ ...r, steps: [{ type: "error", text: "the tool crashed" }] }), false, "the CLI names another error");
  });
  test("(b) a login error that only stands in the CLI's own error events counts", () => {
    for (const [cli, text] of [["codex", "Your access token has expired. Please log in again."], ["codex", '{"error":{"message":"Your access token has expired"}}'], ["codex", "Not logged in. Run `codex login`"], ["agy", "authentication required"], ["claude", LOGIN_ERROR]]) {
      const r = { ok: false, cli, text: "", error: null, stderr: "", steps: [{ type: "text", text: "hm" }, { type: "error", text }] }; assert.equal(isAuthFailure(r), true, `${cli}: ${text}`); assert.equal(classifyWorkerFailure(r), "auth");
    }
    assert.equal(isAuthFailure({ ok: false, cli: "codex", text: "", steps: [{ type: "error", text: "Not logged in" }, { type: "error", text: "stream disconnected" }] }), false, "only the last error event counts");
  });
  test("(c) another CLI's login, an MCP server's 401 and a quoted phrase never sign this CLI out", () => {
    const prose = "Run claude auth login to reconnect Claude. I checked the files first.";
    for (const r of [{ text: prose }, { error: prose }, { stderr: prose }, { steps: [{ type: "error", text: prose }] }, { text: LOGIN_ERROR }, { error: `Failed to authenticate.\n${prose}` },
      { text: '"Failed to authenticate" is what the page shows.' }, { text: "Failed to authenticate is what the page shows." }, { error: 'The page says "Not logged in" after an hour.' }, { stderr: "The docs say `not authenticated` here." },
      { stderr: "ERROR rmcp::transport::worker: 401 Unauthorized" }, { stderr: "mcp_server linear: authentication required" }]) { assert.equal(isAuthFailure({ ok: false, cli: "codex", ...r }), false, JSON.stringify(r)); assert.notEqual(classifyWorkerFailure({ ok: false, cli: "codex", ...r }), "auth"); }
    assert.equal(isAuthFailure({ ok: false, cli: "claude", text: LOGIN_ERROR }), true); assert.equal(isAuthFailure({ ok: false, cli: "copilot", stderr: "mcp server github: 401 Unauthorized" }), false);
  });
  for (const [why, cli, message] of [
    ["quoted login advice", "claude", '"Run claude auth login" is the advice in the README.'],
    ["quoted test expectation", "claude", 'The test expected: "Not logged in" but got nothing.'],
    ["MCP status on the next line", "claude", "MCP server failed to connect:\nHTTP 401 Unauthorized"],
    ["MCP connection failure without a colon", "agy", "MCP server failed to connect\n401 Unauthorized"],
    ["MCP login on the next line", "codex", "MCP server failed to connect:\r\n  Authentication required"],
    ["Codex error in Claude output", "claude", "Codex CLI: Not logged in"],
    ["Claude error in Codex output", "codex", "Claude CLI: Not logged in"],
  ]) test(`isAuthFailure ignores ${why}`, () => {
    for (const output of [{ text: message }, { error: message }, { stderr: message }, { steps: [{ type: "error", text: message }] }]) {
      const run = { ok: false, cli, ...output };
      assert.equal(isAuthFailure(run), false, JSON.stringify(output));
      assert.equal(classifyWorkerFailure(run), "error");
    }
  });
  test("isAuthFailure still counts the CLI's own login beside unrelated errors", () => {
    for (const error of ["MCP server failed to connect:", "Claude CLI: Not logged in"]) {
      const steps = [{ type: "error", text: "Your access token has expired." }];
      assert.equal(isAuthFailure({ ok: false, cli: "codex", error, steps }), true, error);
    }
    for (const stderr of ["Claude CLI: Not logged in", 'Claude CLI: "Not logged in"', 'Run "claude auth login"', "MCP server failed to connect:\nHTTP 401 Unauthorized\nNot logged in. Run claude auth login"]) {
      assert.equal(isAuthFailure({ ok: false, cli: "claude", stderr }), true, stderr);
    }
  });
  test("a Codex run that writes about Claude's login leaves Codex signed in", async () => {
    const h = await makeHive({ run: script() }); const seat = (id) => ({ id, cli: id, label: id });
    assert.equal(h.orch.noteAuthFailure(seat("codex"), { ok: false, text: "Run claude auth login to reconnect Claude. I checked the files first." }), false); assert.equal(h.orch.authOut.size, 0);
    h.orch.noteAuthFailure(seat("codex"), { ok: false, text: "", steps: [{ type: "error", text: "Not logged in" }] }); assert.deepEqual([...h.orch.authOut.keys()], ["codex"]);
  });
  test("a Direct chat asks a signed-out CLI once, keeps the good session and never saves the dead one", async () => {
    const GOOD = "11111111-1111-4111-8111-111111111111"; const DEAD = "22222222-2222-4222-8222-222222222222"; let out = null;
    const h = await makeHive({ run: script({ over: { queen: () => out || { ok: true, text: "Hello.", sessionId: GOOD } } }) }); h.store.updateThread(h.tid, { directModel: { providerId: "claude", model: "claude-opus-5-6", label: "Claude", effort: null } });
    const saved = () => JSON.stringify(h.store.getThread(h.tid).cliSessions || {});
    await h.orch.handleMessage(h.tid, "one"); assert.equal(h.runners.log.length, 1); assert.match(saved(), new RegExp(GOOD));
    out = { ok: false, text: "", error: LOGIN_ERROR, sessionId: DEAD }; await h.orch.handleMessage(h.tid, "two"); assert.equal(h.runners.log.length, 2, "no second launch"); assert.equal(h.runners.log[1].o.resume, GOOD, "it was a resumed session"); assert.match(saved(), new RegExp(GOOD)); assert.doesNotMatch(saved(), new RegExp(DEAD));
    h.orch.clearAuthExclusions(); out = { ok: false, text: LOGIN_ERROR, sessionId: DEAD }; await h.orch.handleMessage(h.tid, "three"); assert.equal(h.runners.log.length, 3); assert.doesNotMatch(saved(), new RegExp(DEAD));
  });
  test("a seat without a CLI has no login: its 401 uses up its tries and the job ends", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("Write")] }, worker: () => ({ ok: false, error: "401 Unauthorized" }) }) }); const real = h.orch.getRouterState;
    h.orch.getRouterState = async () => { const st = await real(); return { ...st, providers: Object.fromEntries(Object.entries(st.providers).map(([id, p]) => [id, { ...p, cli: null }])) }; };
    await h.go(); const { id } = await h.job(); await h.studio.whenDone(id); const [t] = h.tasks(); assert.equal(t.status, "failed"); assert.ok(t.attempt >= 2, `tries: ${t.attempt}`); assert.equal(h.orch.authOut.size, 0); assert.doesNotMatch(texts(h), /not signed in/);
  });
  test("nobody is said to have answered when the second model failed too", async () => {
    const h = await makeHive({ run: script({ over: { queen: (_, r) => (isClaude(r) ? signedOutRun : { ok: false, text: "", error: "the process crashed" }) } }) });
    await h.orch.handleMessage(h.tid, "hello"); assert.ok(h.of("queen").length >= 2); assert.doesNotMatch(texts(h), /another model answered/);
  });
  test("a CLI without a sign-in window of its own is never locked out for good", async () => {
    const h = await makeHive({ run: script() }); const seat = { id: "opencode", cli: "opencode", label: "OpenCode" }; const bad = { ok: false, error: "401 Unauthorized" };
    const out = () => h.orch.withSignedOut({ providers: { opencode: { ...seat, available: true } } }).providers.opencode.available === false;
    h.orch.noteAuthFailure(seat, bad); assert.equal(out(), true, "work under way passes it over");
    await h.orch.handleMessage(h.tid, "try again"); assert.equal(out(), false, "a new message from the user tries it again"); await h.finish();
    h.orch.noteAuthFailure(seat, bad); assert.equal(out(), true); h.orch.authOutUntil.set("opencode", Date.now() - 1); assert.equal(out(), false, "and so does time");
    h.orch.noteAuthFailure({ id: "claude", cli: "claude", label: "Claude" }, bad); h.orch.retryKeyLogins(); assert.equal(h.orch.authOut.has("claude"), true, "a real sign-in is still needed for Claude");
  });
  test("a missing sign-in is only named when that sign-in would help", async () => {
    const h = await makeHive({ run: script() }); const seats = (o = {}) => ({ claude: { id: "claude", cli: "claude", label: "Claude", needsSignIn: true, available: false, ...o }, codex: { id: "codex", cli: "codex", label: "Codex", readOnlyShell: true, available: true } });
    h.orch.lastProviders = seats(); assert.equal(h.orch.authExcludedReason("this task"), null, "nobody ever signed in to it: that is no lost login");
    h.orch.lastProviders = seats({ signedOut: true }); assert.match(h.orch.authExcludedReason("this task"), /Not signed in: Claude\./);
    assert.equal(h.orch.authExcludedReason("this task", { shellOnly: true }), null, "Claude has no read-only shell, so signing in changes nothing"); assert.equal(h.orch.authExcludedReason("this task", { refused: ["claude"] }), null, "it refused this work already");
  });
  test("bees and Leads that write about the command change nothing", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("Docs")] }, worker: () => `Failed to authenticate: the docs now say \`claude auth login\` and explain a 401.`, over: { lead_review: () => json("DEPT_REPORT", { status: "done", summary: "Run `claude auth login` when it says not logged in." }) } }) });
    await h.go(); await h.finish(); assert.equal(h.orch.authOut.size, 0); assert.equal(h.of("lead_review").length, 1); assert.doesNotMatch(texts(h), /signed out/i);
  });
  test("a seat on SAVE is never used as the way out", async () => {
    const h = await makeHive({ run: script({ over: { lead_review: (_, r) => (isClaude(r) ? signedOutRun : undefined) } }), router: { priorities: { codex: "save", gemini: "save" } } });
    await h.go(); await h.finish("parked"); assert.ok(h.runners.log.every((r) => isClaude(r)), "only Claude seats ever ran"); assert.equal(h.of("lead_review").length, 1);
  });
  test("a model chosen by hand is never swapped: not the Queen's, and not a pinned Lead", async () => {
    const q = await makeHive({ run: script({ over: { queen: () => signedOutRun } }) });
    const r = await q.orch.runQueen({ threadId: q.tid, project: q.store.getProject(q.pid), prompt: "hello", manualProvider: "claude" });
    assert.deepEqual(q.runners.log.map((x) => x.provider), ["claude"]); assert.equal(r.ok, false); assert.equal(r.failureKind, "auth"); assert.equal(r.text, "");
    const h = await makeHive({ run: script({ over: { lead_review: (_, x) => (isClaude(x) ? signedOutRun : undefined) } }) });
    h.studio.updateDept(h.ids.UI, { leadSlot: { providerId: "claude", model: "", effort: null } });
    await h.go(); const job = await h.finish("parked"); assert.match(job.reason, /the Lead you pinned for UI, is not signed in/); assert.deepEqual(h.of("lead_review").map((x) => x.provider), ["claude"]); assert.equal(job.signedOutParked, true);
  });
  test("Queen Bee herself moves once to another allowed seat, and no session of the failed run is kept", async () => {
    const h = await makeHive({ run: script({ over: { queen: (_, r) => (isClaude(r) ? { ...signedOutRun, sessionId: "dead-session" } : "REPLY_TO_USER:\nHello from Codex.") } }) });
    await h.orch.handleMessage(h.tid, "hello");
    assert.equal(h.of("queen").length, 2); assert.match(texts(h), /Hello from Codex/); assert.doesNotMatch(JSON.stringify(h.store.getThread(h.tid)), /dead-session/);
  });
  test("a fast turn that moves names the model that really answers", async () => {
    const h = await makeHive({ run: script({ over: { queen: (_, r) => (r.provider === "gemini" ? signedOutOf(_, r) : `REPLY_TO_USER:\nHello from ${r.provider}.`) } }) });
    h.orch.coordinatorSlot = () => ({ providerId: "gemini", model: "", effort: null });
    const r = await h.orch.runQueen({ threadId: h.tid, project: h.store.getProject(h.pid), prompt: "hi", tier: { tier: "fast", reason: "short" } }); const ran = h.of("queen").map((x) => x.provider);
    assert.equal(ran[0], "gemini", "the coordinator slot"); assert.equal(ran.length, 2); assert.equal(r.providerId, ran[1]); assert.equal(h.messages().find((m) => m.meta?.queenFallback).meta.queenFallback.to, ran[1]);
  });
});

// ------------------------------------------------------------------ 4) login health
describe("4) an ended login shows as signed out, whatever the usage bars say", () => {
  test("only four facts leave the sign-in file, and never a token", () => {
    const login = parseClaudeLogin(ended()); assert.deepEqual(login, { hasAccess: false, hasRefresh: false, loginEnded: "time_limit", loginExpiresAt: 1_790_000_000_000 }); assert.equal(claudeLoginOver(login), true);
    const fine = parseClaudeLogin(good()); assert.deepEqual(Object.keys(fine), ["hasAccess", "hasRefresh", "loginEnded", "loginExpiresAt"]); assert.doesNotMatch(JSON.stringify(fine), /SECRET/); assert.equal(claudeLoginValid(fine), true);
    assert.doesNotMatch(JSON.stringify(parseClaudeLogin(ended({ loginEnded: "tok-SECRET value/with+chars" }))), /SECRET/, "an unknown code is not passed on");
    for (const bad of ["", "{", "[]", "{}", '{"claudeAiOauth":{}}', '{"claudeAiOauth":"x"}']) { assert.equal(parseClaudeLogin(bad), null); assert.equal(claudeLoginOver(null), false, "no information proves nothing"); }
    assert.equal(claudeLoginOver(parseClaudeLogin(ended({ loginEnded: undefined }))), true, "both tokens empty is enough"); assert.equal(claudeLoginOver(parseClaudeLogin(good({ accessToken: "" }))), false, "a refresh token can still renew it");
  });
  test("only the CLI's own file is read, never a Claude-Data profile and never the real user's under the test runner", () => {
    const home = tmp(); const other = path.join(home, "AppData", "Local", "Claude-Data", "p1"); fs.mkdirSync(other, { recursive: true }); fs.writeFileSync(path.join(other, ".credentials.json"), ended());
    assert.equal(inspectClaudeLogin({ env: {}, home }), null); assert.equal(inspectClaudeLogin(), null); assert.equal(inspectClaudeLogin({ env: {}, home: os.homedir() }), null); assert.equal(inspectClaudeLogin({ file: path.join(os.homedir(), ".claude", ".credentials.json") }), null);
    const cfg = tmp(); fs.writeFileSync(path.join(cfg, ".credentials.json"), ended()); assert.equal(inspectClaudeLogin({ env: { CLAUDE_CONFIG_DIR: cfg }, home }).loginEnded, "time_limit");
  });
  test("under the test runner no path leads to a real login: not the default one, not CLAUDE_CONFIG_DIR, not a Claude-Data profile, not a link", () => {
    const home = tmp(); const cfg = tmp(); const local = tmp(); const mine = tmp(); const link = path.join(tmp(), "link"); const profile = path.join(local, "Claude-Data", "p1");
    for (const d of [path.join(home, ".claude"), cfg, profile, mine]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, ".credentials.json"), ended()); } fs.symlinkSync(cfg, link, "junction");
    const code = `const m = await import(${JSON.stringify(new URL("../server/claude_oauth_usage.mjs", import.meta.url).href)}); const [home, cfg, profile, link, mine] = process.argv.slice(1); const file = (d) => d + "/.credentials.json";
      const all = [{}, { env: {}, home }, { env: { CLAUDE_CONFIG_DIR: cfg }, home: mine }, { env: { CLAUDE_CONFIG_DIR: link }, home: mine }, { file: file(profile) }, { file: file(link) }, { env: { CLAUDE_CONFIG_DIR: mine }, home }];
      console.log(JSON.stringify(all.map((o) => [Boolean(m.inspectClaudeLogin(o)), Boolean(m.createClaudeLoginWatch(o).peek().login)])));`;
    const ask = (extra) => { const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: cfg, LOCALAPPDATA: local, ...extra }; if (!extra.NODE_TEST_CONTEXT) delete env.NODE_TEST_CONTEXT; const r = spawnSync(process.execPath, ["--input-type=module", "-e", code, home, cfg, profile, link, mine], { env, encoding: "utf8", windowsHide: true, timeout: 20_000 }); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
    assert.deepEqual(ask({ NODE_TEST_CONTEXT: "child-v8" }), [...Array(6).fill([false, false]), [true, true]], "only the test's own folder is read"); assert.deepEqual(ask({}), Array(7).fill([true, true]), "the app itself reads each of them");
  });
  test("the default login never takes back the failure of another sign-in: pooled accounts, an API key, a token", () => {
    const now = Date.now(); const watch = { peek: () => ({ login: parseClaudeLogin(good()), changedAt: now + 5000 }), refresh: async () => {} };
    for (const [why, o] of Object.entries({ pooled: { pooled: () => 2 }, key: { apiKeyMode: () => true }, token: { env: { CLAUDE_CODE_OAUTH_TOKEN: "x" } } })) {
      const cleared = []; const failed = new Set(["claude"]); const s = createSignInState({ watch, failed, now: () => now, onCleared: (c) => cleared.push(c), ...o }); s.note("claude"); assert.deepEqual([...s.signedOut()], ["claude"], why); assert.deepEqual(cleared, [], why);
    }
    const s = createSignInState({ watch, failed: new Set(["claude"]), now: () => now }); s.note("claude"); assert.equal(s.signedOut().size, 0, "the default login itself does");
  });
  test("exempt: a token in the environment, an API key, a cloud login, pooled accounts", () => {
    const watch = { peek: () => ({ login: parseClaudeLogin(ended()), changedAt: 1 }), refresh: async () => {} };
    assert.deepEqual([...createSignInState({ watch }).signedOut()], ["claude"]);
    for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]) assert.equal(createSignInState({ watch, env: { [k]: "1" } }).signedOut().size, 0, k);
    assert.equal(createSignInState({ watch, apiKeyMode: () => true }).signedOut().size, 0); assert.equal(createSignInState({ watch, pooled: () => 2 }).signedOut().size, 0);
    for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN"]) assert.match(fs.readFileSync(new URL("../server/runners.mjs", import.meta.url), "utf8"), new RegExp(`SECRET_ENV_NAMES = Object\\.freeze\\(\\[[^\\]]*"${k}"`), k);
  });
  test("a newer good file takes the failure back by itself; an old or still ended one does not", () => {
    const file = path.join(tmp(), "creds.json"); const failed = new Set(); let t = Date.now(); const cleared = [];
    fs.writeFileSync(file, good()); const at = (ms) => fs.utimesSync(file, new Date(ms), new Date(ms)); at(t - 60_000);
    const s = createSignInState({ failed, watch: createClaudeLoginWatch({ env: {}, file }), now: () => t, onCleared: (c) => cleared.push(c) });
    failed.add("claude"); s.note("claude"); assert.deepEqual([...s.signedOut()], ["claude"], "the file is older than the failure"); assert.equal(s.mayForget("claude", { afterSignIn: true }), false, "closing the window proves nothing");
    fs.writeFileSync(file, ended()); at(t + 5000); assert.deepEqual([...s.signedOut()], ["claude"]);
    fs.writeFileSync(file, good()); at(t + 9000); assert.equal(s.signedOut().size, 0); assert.deepEqual(cleared, ["claude"]);
  });

  const clis = Object.fromEntries(["claude", "codex"].map((c) => [c, { found: true, path: `/fake/bin/${c}`, verified: true, status: "ok" }]));
  const scan = async (_s, o = {}) => ({ at: Date.now(), clis, local: {}, providers: buildProviders({ clis, local: {}, env: { CLAUDE_CODE_OAUTH_TOKEN: "x", CODEX_API_KEY: "x" }, home: "/no/home", platform: "linux", exists: () => false, telemetry: o.telemetry, authFailedClis: o.authFailedClis }) });
  async function server(creds, discover = scan) {
    const file = path.join(tmp(), ".credentials.json"); fs.writeFileSync(file, creds);
    const demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true, discover, planPaths: { claudeCredsPath: file }, modelUpdaterOptions: { fetchImpl: async () => { throw new Error("offline"); } } } });
    const call = async (p, body) => (await fetch(demo.url + p, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", "x-royalswarm-token": demo.app.accessToken }, ...(body ? { body: JSON.stringify(body) } : {}) })).json();
    return { demo, file, call, claude: async () => (await call("/api/providers")).providers.filter((p) => p.cli === "claude"), close: async () => { await demo.close(); fs.rmSync(demo.dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } };
  }
  test("server: an ended login with live usage is signed out in every seat; a new login brings it back; nothing leaks", async () => {
    const s = await server(ended());
    try {
      const { providers } = await s.call("/api/providers"); const seats = providers.filter((p) => p.cli === "claude"); assert.ok(seats.length >= 2, "Claude and Fable");
      for (const p of seats) assert.deepEqual([p.needsSignIn, p.signedOut, p.available, p.authExpiresAt], [true, true, false, null], p.id);
      for (const p of providers.filter((x) => x.id === "claude")) assert.ok(p.usage?.weeklyPct != null, "the demo has live usage for it");
      assert.notEqual(providers.find((p) => p.id === "codex").signedOut, true);
      const strip = signedOutStripHtml(providers, (id) => id.toUpperCase()); assert.match(strip, /signed out/); assert.match(strip, /CLAUDE/); assert.match(strip, /FABLE/); assert.equal((strip.match(/data-open-signin="claude"/g) || []).length, 1); assert.ok(!visibleRanks(providers).has("claude"));
      const again = await s.call("/api/setup/recheck", {}); assert.ok(again.providers.filter((p) => p.cli === "claude").every((p) => p.needsSignIn), "a recheck does not clear a login that is over");
      const end = Date.now() + 5 * DAY; fs.writeFileSync(s.file, good({ refreshTokenExpiresAt: end })); fs.utimesSync(s.file, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
      const back = await s.claude(); assert.ok(back.every((p) => p.available && !p.needsSignIn && !p.signedOut && p.authExpiresAt === end), JSON.stringify(back.map((p) => [p.id, p.needsSignIn, p.authExpiresAt])));
      assert.doesNotMatch(JSON.stringify(await s.call("/api/providers")) + JSON.stringify(await s.call("/api/state")), /fake-(?:access|refresh)-SECRET/);
    } finally { await s.close(); }
  });
  test("server: a login that fails while a scan runs is scanned again before anybody sees the answer", async () => {
    let open = null; let hold = false; const told = [];
    const s = await server(good(), async (a, o) => { told.push([...(o?.authFailedClis || [])]); const r = await scan(a, o); if (hold) { hold = false; await new Promise((go) => { open = go; }); } return r; });
    try {
      assert.ok((await s.claude()).every((p) => p.available)); hold = true;
      const wait = s.call("/api/setup/recheck", {}); await until(() => open, "the scan"); const n = told.length;
      s.demo.app.orchestrator.noteAuthFailure({ id: "claude", cli: "claude" }, { ok: false, error: LOGIN_ERROR });
      open(); const r = await wait; assert.deepEqual(told.slice(n)[0], ["claude"], "a second scan knows it"); assert.ok(r.providers.filter((p) => p.cli === "claude").every((p) => p.needsSignIn && !p.available));
    } finally { await s.close(); }
  });
  test("server: Update Models scans by the same rule, and an older scan never replaces a newer one", async () => {
    let hold = null; const told = []; const wait = () => { let open; const until = new Promise((r) => { open = r; }); hold = { until, open }; return hold; };
    const s = await server(good(), async (a, o) => { told.push([...(o?.authFailedClis || [])]); const mine = hold; hold = null; const r = await scan(a, o); if (mine) { mine.began = true; await mine.until; if (mine.lost) { delete r.clis.codex; r.providers = { ...r.providers, codex: { ...r.providers.codex, available: false } }; } } return r; });
    const seat = async (id) => (await s.call("/api/providers")).providers.find((p) => p.id === id);
    try {
      await s.claude(); let h = wait(); let run = s.call("/api/models/refresh", {}); await until(() => h.began, "the model scan"); const n = told.length;
      s.demo.app.orchestrator.noteAuthFailure({ id: "claude", cli: "claude" }, { ok: false, error: LOGIN_ERROR }); h.open(); await run;
      assert.ok(told.slice(n).some((t) => t.join() === "claude"), "scanned again, and told"); assert.ok((await s.claude()).every((p) => p.needsSignIn && !p.available));
      fs.writeFileSync(s.file, good()); fs.utimesSync(s.file, new Date(Date.now() + 5000), new Date(Date.now() + 5000)); assert.ok((await s.claude()).every((p) => p.available), "the new login counts at once");
      h = wait(); h.lost = true; run = s.call("/api/models/refresh", {}); await until(() => h.began, "the slow scan"); await s.call("/api/setup/recheck", {}); assert.equal((await seat("codex")).available, true); h.open(); await run; assert.equal((await seat("codex")).available, true, "the older answer is dropped");
    } finally { await s.close(); }
  });
  test("Model Controls: no \"+0 not installed\" when only signed-out seats are hidden, and one rule for what is shown", () => {
    const app = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n"); const from = app.indexOf("const lost = new Set(signedOutSeats(all)"); const to = app.indexOf('setHtml($("#models"), html);', from); assert.ok(from > 0 && to > from);
    const foot = (all) => new Function("all", "signedOutSeats", "needsSignIn", "needsApiKey", "notInstalled", "esc", "signInName", "longName", `let html = ""; ${app.slice(from, to)} return html;`)(all, signedOutSeats, ...["needsSignIn", "needsApiKey", "notInstalled"].map((k) => splitModelGroups(all)[k]), String, String, String);
    const on = { id: "codex", cli: "codex", available: true }; const lost = ["claude", "fable"].map((id) => ({ id, cli: "claude", needsSignIn: true, signedOut: true, available: false })); const gone = { id: "qwen", cli: "qwen", available: false };
    assert.equal(foot([on, ...lost]), "", "the red strip says it already"); assert.match(foot([on, ...lost, gone]), />\+1 not installed</); assert.match(foot([on, { id: "qwen", cli: "qwen", needsSignIn: true }]), /Sign in: qwen/); assert.doesNotMatch(foot([on, { id: "qwen", cli: "qwen", needsSignIn: true }]), /not installed/);
    const all = [on, ...lost, gone, { id: "aider", available: true, needsApiKey: true }, { id: "gemini", usage: { weeklyPct: 4 } }]; const g = splitModelGroups(all); assert.deepEqual([...g.quota, ...g.unmetered].map((p) => p.id).sort(), all.filter(isVisibleModel).map((p) => p.id).sort()); assert.deepEqual([...visibleRanks(all)], [["codex", 1], ["gemini", 2]]);
  });
  test("the badge: nothing beyond 7 days, amber within 7 days, red with Sign in within 48 hours", () => {
    const now = 1_800_000_000_000; const b = (ms) => loginBadgeHtml({ cli: "claude", authExpiresAt: now + ms }, now);
    assert.equal(b(8 * DAY), ""); assert.equal(b(-1), ""); assert.equal(loginBadgeHtml({ cli: "claude", authExpiresAt: null }, now), "");
    assert.match(b(5 * DAY), /mc-login warn[^>]*data-open-signin="claude"[^]*5d/); assert.match(b(20 * 3600e3), /mc-login bad[^>]*data-open-signin="claude"[^]*20h[^]*Sign in/); assert.match(b(2 * DAY), /mc-login bad/);
  });
});

// ------------------------------------------------------------------ the warning before a job
describe("the login ends inside the job's time limit", () => {
  const soon = () => Date.now() + 20 * 60_000;
  /** No branch, no worktree and no snapshot was made for a job that never started. */
  const untouched = async (h) => { assert.deepEqual(await h.branches(), []); assert.equal((await git(h.dir, "worktree", "list")).split("\n").length, 1); assert.equal(h.spent().integration ?? null, null); assert.equal(h.spent().snapshotId ?? null, null); };
  const card = (h) => until(() => h.cards().find((m) => m.meta.questions.action.kind === "studio_login" && m.meta.questions.status === "pending"), "the login card");
  test("the user is asked first; Start anyway starts it, and it is asked once", async () => {
    const h = await makeHive({ run: script(), orchOptions: { loginEndsAt: soon } });
    await h.go(); const c = await card(h); assert.deepEqual(c.meta.questions.items[0].options, ["Sign in now", "Start anyway"]); assert.match(c.text, /Without an answer, the job starts by itself in 10 minutes\./); assert.equal(h.of("plan").length, 0, "nothing runs before the answer");
    await h.click(c, "Start anyway"); await h.finish(); assert.equal(h.cards().length, 1);
  });
  test("Sign in now opens the window once, and the job starts when it is done", async () => {
    let end = soon(); let opened = 0;
    const h = await makeHive({ run: script(), orchOptions: { loginEndsAt: () => end, openSignIn: async (cli, { onClosed } = {}) => { opened++; assert.equal(cli, "claude"); setTimeout(() => { end = Date.now() + 90 * DAY; onClosed?.(); }, 20); return { ok: true }; } } });
    await h.go(); await h.click(await card(h), "Sign in now"); await h.finish(); assert.equal(opened, 1); assert.match(texts(h), /signed in again/);
  });
  test("the chat never claims what did not happen: a window closed without a sign-in, and a job that ends after its running step", async () => {
    const h = await makeHive({ run: script(), orchOptions: { loginEndsAt: soon, openSignIn: async (_, { onClosed } = {}) => { setTimeout(() => onClosed?.({ cli: "claude", signedIn: false }), 10); return { ok: true }; } } });
    await h.go(); await h.click(await card(h), "Sign in now"); await h.finish(); assert.match(texts(h), /The sign-in did not finish/); assert.doesNotMatch(texts(h), /signed in again/);
    const s = await makeHive({ run: script(), orchOptions: { loginEndsAt: soon } }); const { id } = await s.go(); await card(s); await s.studio.stopJob(id, "after_cycle"); await s.studio.whenDone(id); assert.equal(s.of("plan").length, 0); await untouched(s); assert.doesNotMatch(texts(s), /started anyway|Nobody answered/);
  });
  test("no answer means start anyway; Stop ends the wait", async () => {
    const h = await makeHive({ run: script(), orchOptions: { loginEndsAt: soon, loginAskMs: 40 } }); await h.go(); await h.finish(); assert.match(texts(h), /Nobody answered/);
    const s = await makeHive({ run: script(), orchOptions: { loginEndsAt: soon } }); const { id } = await s.go(); await card(s); await s.studio.stopJob(id, "now"); await s.studio.whenDone(id); assert.equal(s.studio.job(id).status, "stopped"); assert.equal(s.of("plan").length, 0); await untouched(s); assert.ok(s.cards().every((m) => m.meta.questions.status !== "pending"));
  });
  test("WIND DOWN during the question pauses the job with nothing made; Resume makes the copy and goes on", async () => {
    const h = await makeHive({ run: script(), orchOptions: { loginEndsAt: soon } }); const { id } = await h.go(); const c = await card(h); h.store.setProtocol("wind_down"); await h.click(c, "Start anyway"); await h.finish("parked"); await untouched(h); assert.equal(h.of("plan").length, 0);
    h.store.setProtocol("full_tilt"); h.orch.loginEndsAt = () => null; h.studio.resumeJob(id, { userInitiated: true }); await h.finish(); assert.equal((await h.branches()).length > 0, true);
  });
  test("work nobody watches only gets the warning; a login that lasts gets none", async () => {
    const h = await makeHive({ run: script(), orchOptions: { loginEndsAt: soon } }); h.store.updateThread?.(h.tid, { scheduledTaskId: "s1" }); h.store.getThread(h.tid).scheduledTaskId = "s1";
    await h.go(); await h.finish(); assert.equal(h.cards().length, 0); assert.match(texts(h), /login ends[^]*The job goes on/);
    const ok = await makeHive({ run: script(), orchOptions: { loginEndsAt: () => Date.now() + 90 * DAY } }); await ok.go(); await ok.finish(); assert.doesNotMatch(texts(ok), /login ends/);
  });
});
