// v1.1.7 wave 1: one regression test (or more) for every finding of the QA round, items 1 to 32, 63 and 64.
// Everything runs offline in temporary folders: fake CLIs, fake networks, made-up tokens. No window opens and no real app data is read.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { closeAll, git, has, makeHive, makeRepo, script, until, write } from "./v2120_studio_rig.mjs"; // first: it points the data folder at a temporary one
import { guardSpeedGate, INTEGRATION_TEST_RE } from "../scripts/test_tiers.mjs";
import { createEncryptedBackup } from "../server/backup_sync.mjs";
import { createBrowserStore } from "../server/browser_store.mjs";
import { loadChat } from "../server/chat_import.mjs";
import { branchDiff, diffTrees, uncommittedDiff } from "../server/checkpoints.mjs";
import { computeThreadContext, realUsage } from "../server/context_meter.mjs";
import { HIDDEN_NOTE, maskSecretParts } from "../server/diff_parts.mjs";
import { hasCliSignIn, probeExtraCli, verifyCli } from "../server/discovery.mjs";
import { fixGrammar } from "../server/grammar.mjs";
import { startServer } from "../server/index.mjs";
import { createStreamScrubber, scrubWorkerText } from "../server/keystore.mjs";
import { Orchestrator, buildQueenContext, isAuthFailure } from "../server/orchestrator.mjs";
import { createPasswordVault } from "../server/password_vault.mjs";
import { productionGateOf } from "../server/production_gate.mjs";
import { createAuditLogger, createCommandApprovalStore, createDeviceTokenStore, createPairingManager, createRemoteGatewayServer } from "../server/remote_gateway.mjs";
import { buildRouterState } from "../server/router.mjs";
import { createRoyalSky } from "../server/royal_sky.mjs";
import { planTask } from "../server/royal_sky_planner.mjs";
import * as realRunners from "../server/runners.mjs";
import { SERVICE_TOKEN_STARTS, isSourceCode, secretName, secretText } from "../server/secret_patterns.mjs";
import { StateStore, normalizeQuotaPaused } from "../server/state_store.mjs";
import { MAX_SIG_BYTES, createUpdateInstaller } from "../server/update_installer.mjs";
import { signReleasePayload } from "../server/update_signing.mjs";
import { execHidden as realExec, execHiddenAsync as realExecAsync } from "../server/subprocess.mjs";
import { createUpdateChecker, releaseVersion } from "../server/updater.mjs";
import { WORKFLOW_RUN_MAX_MS, createV2Router } from "../server/v2_routes.mjs";
import { createVoiceService } from "../server/voice.mjs";
import { WorkflowStore, executeWorkflowRun, toSchedulerSchedule, workflowStepMessage } from "../server/workflows.mjs";

const REPO = path.resolve(import.meta.dirname, "..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsds-v117-w1-"));
const closers = [];
let seq = 0;
const tmp = (tag) => { const d = path.join(root, `${tag}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
after(async () => {
  for (const c of closers) { try { await c(); } catch { /* already closed */ } }
  await closeAll();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
});

// Made-up tokens in the real shapes, put together here so no scanner takes this file for a leak
const FAKE = {
  gitlab: ["glp", "at-", "Zx9kQ2mV7bN4tR8wLp3s"].join(""),
  gitlabWorkspace: ["glw", "t-", "Zx9kQ2mV7bN4tR8wLp3s"].join(""),
  gitlabRunner: ["gljs", "rt-", "Zx9kQ2mV7bN4tR8wLp3s"].join(""),
  gitlabHttp: ["glhc", "at-", "Zx9kQ2mV7bN4tR8wLp3s"].join(""),
  slack: ["xox", "b-", "123456789012-abcdefGHIJKL"].join(""),
  npm: ["np", "m_", "Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0dF3gH6"].join(""),
  huggingFace: ["h", "f_", "Ab3dE6gH9jK2mN5pQ8sT1vW4yZ7bC0dF"].join(""),
};
const SECRETS = { secretName, secretText, isCode: isSourceCode };
const seat = (id, o = {}) => ({ id, label: id, cli: id, runner: id, model: `${id}-m`, effort: "medium", tier: "flagship", quotaGroup: id, capabilities: ["code", "review", "read_heavy", "summarize"], defaultPrio: "burn", available: true, installed: true, ...o });
const routerOf = (providers, order = Object.keys(providers)) => buildRouterState({ providers, order, protocol: "normal", safety: {} });

// ==================================================================================================== step 0
describe("63 + 64: the guard speed budget is timed alone", () => {
  test("63: the budget looks at up to three quiet runs, one good one is enough", () => {
    const from = (...list) => () => list.shift();
    assert.deepEqual(guardSpeedGate({ run: from({ ok: true, ms: 2500 }, { ok: true, ms: 900 }), budgetMs: 2000 }), { ok: true, times: [2500, 900], budgetMs: 2000 });
    assert.equal(guardSpeedGate({ run: () => ({ ok: true, ms: 2001 }), budgetMs: 2000 }).ok, false);
    assert.deepEqual(guardSpeedGate({ run: from({ ok: false, ms: 5 }, { ok: true, ms: 5 }), budgetMs: 2000 }), { ok: false, failed: true, times: [5], budgetMs: 2000 }, "a run that ends with an error is a real one: it is not tried again");
    assert.deepEqual(guardSpeedGate({ run: from({ ok: true, ms: 2500 }, { ok: false, ms: 5 }, { ok: true, ms: 5 }), budgetMs: 2000 }).times, [2500, 5], "also after a slow one"); assert.deepEqual(guardSpeedGate({ run: () => ({ ok: true, ms: 2500 }), budgetMs: 2000 }), { ok: false, times: [2500, 2500, 2500], budgetMs: 2000 });
    assert.equal(guardSpeedGate({ run: () => ({ ok: true, ms: 10 }) }).budgetMs, 2000, "the real budget stays 2,000 ms");
  });
  test("64: a suite on the Studio rig counts as integration", () => {
    assert.match('import { makeHive } from "./v2120_studio_rig.mjs";', INTEGRATION_TEST_RE);
    assert.match("const h = await makeHive({ run });", INTEGRATION_TEST_RE);
    assert.doesNotMatch("const hiveName = 1;", INTEGRATION_TEST_RE);
  });
});

// ==================================================================================================== 1, 2, 11, 12: data safety
describe("1: a vault that cannot be read is never replaced", () => {
  const LOGIN = { url: "https://site.example/", username: "ann", password: "pw-one-1" };
  const unreadable = (e) => e.code === "VAULT_UNREADABLE";

  test("damaged file: reading and saving both refuse, nothing changes, and the repaired file works again at once", async () => {
    const dir = tmp("vault"); const first = createPasswordVault({ dataDir: dir }); await first.upsert(LOGIN);
    const file = first.vaultPath; const good = fs.readFileSync(file);
    const bad = Buffer.concat([good.subarray(0, good.length - 8), Buffer.from("AAAAAAAA")]); fs.writeFileSync(file, bad);
    const vault = createPasswordVault({ dataDir: dir });
    await assert.rejects(vault.listMeta(), unreadable); await assert.rejects(vault.upsert({ ...LOGIN, username: "bob" }), unreadable);
    assert.deepEqual(fs.readFileSync(file), bad, "the file is left as it was");
    fs.writeFileSync(file, good); assert.equal((await vault.listMeta()).total, 1, "the failure is not remembered");
  });
  test("lost key: reading never makes a new one", async () => {
    const dir = tmp("vault"); await createPasswordVault({ dataDir: dir }).upsert(LOGIN);
    const key = path.join(dir, ".vault_local.key"); fs.rmSync(key);
    await assert.rejects(createPasswordVault({ dataDir: dir }).listMeta(), unreadable); assert.equal(fs.existsSync(key), false);
  });
  test("a failed save changes nothing in memory", async () => {
    let fail = false; const dir = tmp("vault");
    const vault = createPasswordVault({ dataDir: dir, renameImpl: (a, b) => { if (fail) throw Object.assign(new Error("disk"), { code: "EIO" }); fs.renameSync(a, b); } });
    await vault.upsert(LOGIN); fail = true; await assert.rejects(vault.upsert({ ...LOGIN, username: "bob" })); fail = false;
    assert.equal((await vault.listMeta()).total, 1); await vault.upsert({ ...LOGIN, username: "cat" }); assert.equal((await createPasswordVault({ dataDir: dir }).listMeta()).total, 2);
  });
  test("only the user starts a new vault, and the old file is kept", async () => {
    const dir = tmp("vault"); const vault = createPasswordVault({ dataDir: dir }); await vault.upsert(LOGIN);
    await assert.rejects(vault.startNewVault(), (e) => e.status === 409, "a readable vault stays");
    fs.writeFileSync(vault.vaultPath, "not a vault"); const again = createPasswordVault({ dataDir: dir }); const r = await again.startNewVault();
    assert.equal((await again.listMeta()).total, 0);
    const kept = fs.readdirSync(dir, { recursive: true }).filter((f) => /\.unreadable\.\d+\.bak$/.test(String(f)));
    assert.equal(kept.length, 1); assert.equal(fs.readFileSync(path.join(dir, String(kept[0])), "utf8"), "not a vault"); assert.match(r.keptAs, /unreadable/);
  });
  test("a backup says that the logins are not in it", async () => {
    const dir = tmp("vault"); fs.writeFileSync(path.join(dir, "browser_vault.bin"), "not a vault"); fs.writeFileSync(path.join(dir, "state.json"), "{}");
    const done = await createEncryptedBackup({ dataDir: dir, outPath: path.join(tmp("out"), "a.hmdbackup"), password: "test-pass-long-1", vaultExport: () => createPasswordVault({ dataDir: dir }).listMeta() });
    assert.match(done.vaultOmitted, /NOT in this backup/);
  });
});

describe("2: a rescan never loads another chat", () => {
  const ID = "c0000000-1111-4222-8333-0000000000a1"; const OTHER = "c0000000-1111-4222-8333-0000000000b2";
  const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  const codex = (id, text) => jsonl([
    { timestamp: "2026-11-02T12:00:00Z", type: "session_meta", payload: { id, originator: "codex_cli_rs", source: "cli", cwd: "C:/work" } },
    { timestamp: "2026-11-02T12:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
    { timestamp: "2026-11-02T12:00:02Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] } },
  ]);
  const at = (home, name) => path.join(home, ".codex", "sessions", "2026", "11", "02", name);
  const put = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  const missing = (e) => e.status === 404;

  test("a log that only mentions the id is not that chat", async () => {
    const home = tmp("home"); put(at(home, `rollout-2026-11-02T12-00-00-${OTHER}.jsonl`), codex(OTHER, `please look at chat ${ID}`)); put(at(home, "rollout-notes.jsonl"), codex(OTHER, `again ${ID}`));
    await assert.rejects(loadChat({ homeDir: home, source: "codex", id: ID }), missing);
  });
  test("a Claude fork that carries its parent's sessionId is not the parent", async () => {
    const home = tmp("home"); const base = { sessionId: ID, entrypoint: "claude-desktop", cwd: home, isSidechain: false };
    put(path.join(home, ".claude", "projects", "slug", `${OTHER}.jsonl`), jsonl([
      { ...base, type: "user", turnOrigin: "human", timestamp: "2026-11-01T10:00:00Z", message: { role: "user", content: "hello" } },
      { ...base, type: "assistant", timestamp: "2026-11-01T10:00:02Z", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } },
    ]));
    await assert.rejects(loadChat({ homeDir: home, source: "claude", id: ID }), missing); assert.equal((await loadChat({ homeDir: home, source: "claude", id: OTHER })).id, OTHER);
  });
  test("a nameless log with exactly this id is found; two of them are refused", async () => {
    const home = tmp("home"); put(at(home, "rollout-renamed.jsonl"), codex(ID, "the real one"));
    assert.equal((await loadChat({ homeDir: home, source: "codex", id: ID })).messages[0].text, "the real one");
    put(at(home, "rollout-copy.jsonl"), codex(ID, "a copy")); await assert.rejects(loadChat({ homeDir: home, source: "codex", id: ID }), missing);
  });
});

describe("11: worker output hides service tokens", () => {
  test("every shape, in one piece and split over two chunks", () => {
    for (const [name, token] of Object.entries(FAKE)) {
      assert.equal(scrubWorkerText(`token ${token} end`).includes(token), false, name);
      for (let cut = 3; cut < token.length; cut += 5) {
        const s = createStreamScrubber(scrubWorkerText); const out = s.push(`token ${token.slice(0, cut)}`) + (s.softFlush?.() ?? "") + s.push(`${token.slice(cut)} end`) + s.flush();
        assert.equal(out.includes(token), false, `${name} cut at ${cut}`); assert.equal(out.includes(token.slice(cut)), false, `${name}: second half, cut at ${cut}`);
      }
    }
  });
  test("every known start of a token is held back until the rest of it is there", () => {
    assert.ok(SERVICE_TOKEN_STARTS.length > 20); for (const start of SERVICE_TOKEN_STARTS.filter((s) => s.startsWith("gl"))) { const token = start + "Zx9kQ2mV7bN4tR8wLp3s"; const s = createStreamScrubber(scrubWorkerText); const out = s.push(`x ${start}`) + (s.softFlush?.() ?? "") + s.push("Zx9kQ2mV7b") + s.push("N4tR8wLp3s end") + s.flush(); assert.equal(out, "x [redacted] end", start); assert.equal(scrubWorkerText(token), "[redacted]", start); }
  });
  test("normal words stay", () => { for (const s of ["npm_config_cache is set", "glpat- is a prefix", "the hf_hub folder", "xoxo to all"]) assert.equal(scrubWorkerText(s), s); });
});

describe("12: the Diffs tab hides what is in a file with a secret", () => {
  test("staged, unstaged, untracked, checkpoint and branch differences", async () => {
    const dir = await makeRepo(); const secret = `TOKEN=${FAKE.gitlab}\n`;
    write(dir, "ui/view.txt", "one\nTWO\nthree\n"); write(dir, "core/calc.txt", `calc\n${FAKE.slack}\n`); write(dir, ".env", secret); write(dir, "notes.md", `key ${FAKE.npm}\n`); write(dir, "plain.md", "plain words\n");
    const clean = (text, what) => { for (const t of Object.values(FAKE)) assert.equal(text.includes(t), false, what); };
    const open = await uncommittedDiff(dir, { secrets: SECRETS }); clean(open.diff, "uncommitted");
    assert.match(open.diff, /\+TWO/); assert.match(open.diff, /plain words/); assert.match(open.diff, /b\/\.env/, "the name stays"); assert.ok(open.diff.includes(HIDDEN_NOTE.name)); assert.ok(open.diff.includes(HIDDEN_NOTE.text));
    const from = await git(dir, "rev-parse", "HEAD"); await git(dir, "checkout", "-q", "-b", "work"); await git(dir, "add", "-A", "-f");
    clean((await uncommittedDiff(dir, { staged: true, secrets: SECRETS })).diff, "staged"); await git(dir, "commit", "-q", "-m", "work");
    clean((await branchDiff(dir, "main", { secrets: SECRETS })).diff, "branch"); const trees = await diffTrees(dir, from, "HEAD", { secrets: SECRETS }); clean(trees.diff, "checkpoint"); assert.match(trees.diff, /\+TWO/);
    assert.ok((await diffTrees(dir, from, "HEAD")).diff.includes(FAKE.slack), "the app's own work still sees the real text");
  });
  test("a renamed secret file and a deleted key stay hidden", () => {
    const part = (a, b, lines) => `diff --git a/${a} b/${b}\n--- a/${a}\n+++ b/${b}\n@@ -1 +1 @@\n${lines}\n`;
    const out = maskSecretParts(part(".env", "env.txt", "-a=hidden-one\n+b=hidden-two") + part("x.md", "x.md", `-${FAKE.gitlab}\n+gone`) + part("y.md", "y.md", "-old\n+new"), SECRETS);
    assert.doesNotMatch(out, /hidden-one|hidden-two/); assert.equal(out.includes(FAKE.gitlab), false); assert.match(out, /\+new/);
  });
  test("a file with an open merge conflict is a part of its own: its secret stays hidden, the files around it stay readable", async () => {
    const dir = await makeRepo(); const both = (a, b) => { write(dir, ".env", `PIN=${a}\n`); write(dir, "core/calc.txt", `${b}\n`); write(dir, "ui/view.txt", `one\n${a}\nthree\n`); }; await git(dir, "add", "-A", "-f");
    both("start", "start"); await git(dir, "add", "-A", "-f"); await git(dir, "commit", "-q", "-m", "base"); await git(dir, "checkout", "-q", "-b", "other"); both("their-words", FAKE.slack); await git(dir, "commit", "-q", "-am", "theirs"); await git(dir, "checkout", "-q", "main"); both("our-words", FAKE.npm); await git(dir, "commit", "-q", "-am", "ours"); await assert.rejects(git(dir, "merge", "other"));
    for (const how of ["--cc", "--combined"]) {
      const text = `${await git(dir, "diff", how === "--cc" ? "--cc" : "-c")}\n`; assert.ok(text.includes(`diff ${how} .env`), text.slice(0, 200)); const out = maskSecretParts(text, SECRETS); const env = out.slice(out.indexOf(`diff ${how} .env`), out.indexOf(`diff ${how} core/calc.txt`));
      assert.ok(env.includes(HIDDEN_NOTE.name)); assert.doesNotMatch(env, /their-words|our-words/); for (const t of Object.values(FAKE)) assert.equal(out.includes(t), false, how); assert.ok(out.includes(HIDDEN_NOTE.text)); assert.match(out.slice(out.indexOf("ui/view.txt")), /our-words[^]*their-words/, "a plain conflict can still be read");
    }
    const git2 = "diff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n@@ -1 +1 @@\n-old\n+new\n"; const mixed = maskSecretParts(`${git2}diff --cc .env\nindex 1,2..0\n--- a/.env\n+++ b/.env\n@@@ -1,1 -1,1 +1,2 @@@\n- a=hidden-one\n -b=hidden-two\n${git2}`, SECRETS); assert.doesNotMatch(mixed, /hidden-one|hidden-two/); assert.equal(mixed.split("+new").length, 3);
  });
  test("a password in quotes counts with every sign in it, a variable and code without quotes do not", () => {
    for (const s of ['password: "!River42"', 'password: "River42()"', "password: '*River42'", 'password: "River{42}"', "password: '&River42;'", 'db_password: "[River42]"']) assert.equal(secretText(s), true, s);
    for (const s of ["password: !River42", "password: River42()", "password: *River42", 'password: "${RIVER_42}"', 'password: "$RIVER42"', 'password: "%RIVER42%"', 'password: "{{ river42 }}"', 'password: "{river42}"']) assert.equal(secretText(s), false, s);
  });
});

// ==================================================================================================== 4 to 10, 21: work, workflows, the gate
const plan = (h, text) => { write(h.dir, "planned.md", text); h.store.getProject(h.pid).plannedPath = path.join(h.dir, "planned.md"); h.orch.readPlanned = () => ({ waves: [{ title: "Wave 1", done: 0, total: 1 }] }); };
describe("4: a Start Work pass is no typed message", () => {
  test("the five branches: stop words, login retries, Studio jobs, app changes and Queen actions", async () => {
    const h = await makeHive({ run: script() }); const seen = { retries: 0, planRun: [], fromUser: [] }; const { orch } = h; const say = "stop everything";
    assert.ok(orch.typedStopOrder({ chatText: say })); assert.equal(orch.typedStopOrder({ chatText: say, planRun: true }), null, "1: never a stop order");
    const retry = orch.retryKeyLogins.bind(orch); orch.retryKeyLogins = () => { seen.retries++; retry(); };
    const actions = orch.runQueenActions.bind(orch); orch.runQueenActions = (t, p, o) => { seen.fromUser.push(o.fromUser); return actions(t, p, o); };
    const studio = orch.dispatchStudio.bind(orch); orch.dispatchStudio = (t, p, o) => { seen.planRun.push(o.planRun); return studio(t, p, o); };
    await orch.handleMessage(h.tid, "wave 1", { planRun: true, chatText: "wave 1" });
    assert.equal(seen.retries, 0, "2: a refused key is not tried again by a wave"); assert.deepEqual(seen.planRun, [true], "3: the Studio job knows it"); assert.deepEqual(seen.fromUser, [false], "5: not the user's own turn"); await h.finish();
    await orch.handleMessage(h.tid, "go on", { chatText: "go on" }); assert.equal(seen.retries, 1); assert.equal(seen.planRun.at(-1), false); assert.equal(seen.fromUser.includes(true), true);
    orch.appActions = { wantsAppChange: () => false }; assert.equal(orch.appTurn(h.tid, { chatText: "x", planRun: true }), null, "4: never an app change"); orch.appActions = null;
  });
  test("a chat pinned to one model still sends the wave to Queen Bee, with { planRun: true }, and only a click retries a key", async () => {
    const h = await makeHive({ run: script({ over: { queen: () => "REPLY_TO_USER:\nDone." } }) }); plan(h, "# Plan\n\n## Wave 1\n- [ ] Repo\n");
    h.store.updateThread(h.tid, { directModel: { providerId: "claude", model: "claude-m", label: "Claude", effort: "medium" } });
    const sent = []; const submit = h.orch.submitMessage.bind(h.orch); h.orch.submitMessage = (t, p) => { sent.push(p.options); return submit(t, p); }; let retries = 0; h.orch.retryKeyLogins = () => { retries++; };
    const r = await h.orch.startPlanRun({ projectId: h.pid, threadId: h.tid, source: "button" }); assert.equal(r.ok, true, JSON.stringify(r)); assert.deepEqual(sent[0], { planRun: true }); assert.equal(retries, 1);
    await until(() => !h.orch.isThreadBusy(h.tid) && h.runners.log.length > 0, "the wave"); assert.equal(h.runners.log[0].kind, "queen"); h.orch.clearPlanRunForThread(h.tid);
  });
  test("a quota pause keeps what kind of run it was", () => {
    assert.deepEqual(normalizeQuotaPaused({ t: { text: "wave", options: { planRun: true, chatText: "x", forceQueen: true } } }).t.options, { planRun: true });
  });
});

/** The v2 router alone, without a socket. */
function api({ store, orchestrator = null, hive = null, dataDir = tmp("v2") }) {
  let last = null; const v2 = createV2Router({ dataDir, store, hive, orchestrator: () => orchestrator, send: (_res, status, json) => { last = { status, json }; }, readBody: async (req) => req.body ?? {} });
  closers.push(() => v2.close());
  const call = async (method, p, body) => { let mine; try { await v2.handle({ method, body }, {}, new URL(`http://127.0.0.1${p}`)); mine = last; } catch (e) { mine = { status: e.status || 500, json: { error: e.message, code: e.code } }; } return mine; };
  return { v2, call };
}
/** A chat store and an orchestrator that only remember what they were told. */
function fakeChat() {
  const threads = []; const notes = []; const submitted = [];
  const store = { state: { threads, projects: [], workers: [], activeProjectId: null }, getProject: () => null, getProtocol: () => "normal", getThread: (id) => threads.find((t) => t.id === id) || null, getMessages: () => [], addThread: (t) => { const x = { id: `th-${threads.length + 1}`, ...t }; threads.push(x); return x; }, addMessage: (tid, m) => { notes.push(m); return { id: "m", ...m }; } };
  const o = { busy: false, queue: [], paused: null, card: null, problem: null, submitted, submitMessage: (tid, p) => { submitted.push(p); return { ok: true }; }, isThreadBusy: () => o.busy, listQueue: () => o.queue, queuePausedBy: () => o.paused, pendingCard: () => o.card, turnProblem: (runId) => (o.problem && runId === submitted[0]?.meta?.workflowRun ? o.problem : null), runQueued: (_t, runId) => o.queue.some((q) => q.workflowRun === runId), keepRunExits: (ids) => { o.kept = ids; } };
  return { store, o, notes, submitted };
}

describe("5 + 8: saved workflows", () => {
  const run = async (trigger, step = {}) => {
    const wf = new WorkflowStore({ dataDir: tmp("wf") }); const w = wf.create({ name: "Nightly", steps: [{ prompt: "stop everything", ...step }] }); const sent = [];
    const r = await executeWorkflowRun({ store: wf, workflowId: w.id, trigger, createThread: () => ({ id: "th" }), submitMessage: (_t, p) => { sent.push(p); return { ok: true }; } }); assert.equal(r.ok, true); return sent[0];
  };
  test("5: a step carries what kind of run it is, and its words are never a stop order", async () => {
    assert.deepEqual((await run("manual")).options, { autonomous: true }); const { options } = await run("schedule"); assert.deepEqual(options, { autonomous: true, scheduled: true });
    assert.equal(Orchestrator.prototype.typedStopOrder.call({}, { ...options, chatText: "stop everything" }), null);
  });
  test("8: every weekday of a schedule runs, and UTC is refused instead of shifted", () => {
    assert.deepEqual(toSchedulerSchedule({ kind: "weekly", time: "09:05", timeHHMM: "09:05", days: [5, 1, 3, 1] }), { kind: "cron", cron: "5 9 * * 1,3,5" });
    assert.deepEqual(toSchedulerSchedule({ kind: "weekly", time: "09:05", timeHHMM: "09:05", days: [2] }), { kind: "weekly", timeHHMM: "09:05", dayOfWeek: 2 });
    assert.throws(() => toSchedulerSchedule({ kind: "daily", time: "09:05", timeHHMM: "09:05", timezone: "UTC" }), /UTC/); assert.throws(() => toSchedulerSchedule({ kind: "weekly", time: "09:05", timeHHMM: "09:05", days: [9] }), /weekday/);
    for (const bad of [{ days: [null] }, { days: [""] }, { days: ["  "] }, { days: [1, null] }, { days: [[]] }, { days: [false] }, { days: [] }, { dayOfWeek: "" }, { dayOfWeek: " " }, { dayOfWeek: [] }]) assert.throws(() => toSchedulerSchedule({ kind: "weekly", timeHHMM: "09:05", ...bad }), /weekday/, JSON.stringify(bad));
    assert.equal(toSchedulerSchedule({ kind: "weekly", timeHHMM: "09:05", dayOfWeek: 0 }).dayOfWeek, 0, "Sunday is still a day"); assert.equal(toSchedulerSchedule({ kind: "weekly", timeHHMM: "09:05", dayOfWeek: "3" }).dayOfWeek, 3);
  });
  test("8: a step's role reaches the prompt; a model of its own is refused, and named when an old workflow has one", async () => {
    assert.match((await run("manual", { role: "Reviewer" })).text, /Your role for this step: Reviewer/); assert.match(workflowStepMessage({ name: "W" }, { title: "A", role: "Tester", prompt: "p" }, 0, 1), /Tester/);
    const dataDir = tmp("wf"); const wf = new WorkflowStore({ dataDir }); assert.throws(() => wf.create({ name: "W", steps: [{ prompt: "p", model: "some-model" }] }), /cannot choose its model/);
    const w = wf.create({ name: "Old", steps: [{ prompt: "p" }] }); wf.workflows[0].steps[0].model = "some-model"; const notes = [];
    await executeWorkflowRun({ store: wf, workflowId: w.id, createThread: () => ({ id: "th" }), submitMessage: () => ({ ok: true }), note: (_t, text) => notes.push(text) }); assert.match(notes[0], /model not applied \(step 1: some-model\)/);
  });
});

describe("7: a workflow run ends the way its chat ended", () => {
  const settled = async (change, { later = 2000 } = {}) => {
    const c = fakeChat(); const x = api({ store: c.store, orchestrator: c.o }); const made = await x.call("POST", "/api/v2/workflows", { name: "W", steps: [{ prompt: "p" }] }); const id = made.json.workflow.id;
    await x.call("POST", `/api/v2/workflows/${id}/run`, {}); const state = async () => (await x.call("GET", `/api/v2/workflows/${id}/runs`)).json.runs[0]; const now = Date.now();
    return change({ ...c, settle: (ms = later) => x.v2.settleRuns(now + ms), state });
  };
  test("done, failed and stopped", async () => {
    await settled(async ({ settle, state }) => { await settle(); assert.equal((await state()).status, "done"); });
    await settled(async ({ o, settle, state }) => { o.problem = { status: "failed", reason: "no seat was free" }; await settle(); const r = await state(); assert.equal(r.status, "failed"); assert.match(r.summary, /no seat was free/); });
    await settled(async ({ o, settle, state }) => { o.problem = { status: "stopped", reason: "stopped by you" }; await settle(); assert.equal((await state()).status, "cancelled"); });
  });
  test("a card or a quota reset is waited for, and that wait is not work time", async () => {
    await settled(async ({ o, settle, state }) => { o.card = "question"; await settle(); assert.equal((await state()).status, "running"); await settle(WORKFLOW_RUN_MAX_MS + 60_000); assert.equal((await state()).status, "running"); o.card = null; await settle(WORKFLOW_RUN_MAX_MS + 61_000); assert.equal((await state()).status, "done"); });
    await settled(async ({ o, settle, state }) => { o.busy = true; await settle(WORKFLOW_RUN_MAX_MS + 60_000); assert.equal((await state()).status, "failed", "real work past the limit still ends"); });
  });
  test("the real orchestrator knows which run a turn belongs to: a typed turn says nothing about it, and no later turn hides a failure", () => {
    const o = { turnExits: new Map() }; const note = (x, run = null) => Orchestrator.prototype.noteTurnExit.call(o, "t", { ...x, turn: { options: run ? { workflowRun: run } : {}, ...x.turn } }); const problem = (run) => Orchestrator.prototype.turnProblem.call(o, run);
    note({ result: { ok: true } }, "r1"); assert.equal(problem("r1"), null); note({ turn: { stopped: true }, result: { ok: false } }); assert.equal(problem("r1"), null, "the user stopped a message of their own"); note({ error: new Error("boom") }, "r1"); assert.deepEqual(problem("r1"), { status: "failed", reason: "boom" });
    for (let i = 0; i < 60; i++) { note({ result: { ok: true } }, "r1"); note({ result: { ok: false, error: "other" } }); note({ error: new Error("later") }, "r1"); } assert.deepEqual(problem("r1"), { status: "failed", reason: "boom" }, "the first failure stays, however many turns follow");
    assert.equal(problem("r2"), null); note({ turn: { stopped: true }, result: { ok: false } }, "r1"); assert.equal(problem("r1").status, "stopped"); note({ error: new Error("boom") }, "r2"); Orchestrator.prototype.keepRunExits.call(o, ["r2"]); assert.equal(problem("r1"), null, "settled runs are forgotten"); assert.equal(problem("r2").status, "failed");
  });
  test("a step tells its run to the chat, and only the run's own trouble settles it", async () => {
    await settled(async ({ o, submitted, settle, state }) => {
      const run = submitted[0].meta?.workflowRun; assert.equal(run, (await state()).id);
      o.paused = "stopped"; o.queue = [{ id: "q", workflowRun: run }]; await settle(); assert.equal((await state()).status, "running", "its next step still waits behind the Stop"); o.queue = [{ id: "q2" }]; await settle(); assert.equal((await state()).status, "done", "what the user typed does not matter to it");
    });
  });
  test("the whole way: a failed step, then a typed message that is stopped: the run failed", async () => {
    let mode = "fail"; const h = await makeHive({ run: script({ over: { queen: () => (mode === "fail" ? { ok: false, text: "", error: "TypeError: boom" } : "REPLY_TO_USER:\nDone.") } }) }); h.store.updateProject(h.pid, { studio: { enabled: false } });
    h.orch.submitMessage(h.tid, { text: "step", options: { autonomous: true }, meta: { workflowRun: "run-1" } }); await until(() => h.runners.log.length && !h.orch.isThreadBusy(h.tid), "the step"); assert.equal(h.orch.turnProblem("run-1")?.status, "failed", JSON.stringify(h.messages().map((m) => m.text)));
    mode = "ok"; h.orch.submitMessage(h.tid, { text: "typed" }); await until(() => h.runners.log.length > 1 && !h.orch.isThreadBusy(h.tid), "the typed message"); assert.equal(h.orch.turnProblem("run-1").status, "failed"); assert.equal(h.orch.turnExits.size, 1);
  });
});

test("6: Keep branch leaves the live planned.md alone; Merge ticks it", async () => {
  await Promise.all([["keep", "[ ]", "refused"], ["merge", "[x]", "applied"]].map(async ([action, box, status]) => {
    const h = await makeHive({ run: script() }); await git(h.dir, "config", "core.excludesFile", path.join(h.dir, ".git", "none")); fs.appendFileSync(path.join(h.dir, ".git", "info", "exclude"), "\nplanned.md\n");
    plan(h, "# Plan\n\n## Wave 1\n- [ ] Build the view\n"); await h.go(); const job = await h.finish();
    h.rows().savePlanTick({ projectId: h.pid, jobId: job.id, items: [{ op: "tick", match: "Build the view" }] }); await h.studio.acceptJob(job.id, action, { confirmUnverified: true, confirmIncomplete: true });
    assert.ok(fs.readFileSync(path.join(h.dir, "planned.md"), "utf8").includes(`- ${box} Build the view`), `${action}: ${fs.readFileSync(path.join(h.dir, "planned.md"), "utf8")}`); assert.deepEqual([...new Set(h.rows().listPlanTicks(job.id).map((t) => t.status))], [status]);
  }));
});

describe("9 + 10: two clicks at the same time on the production gate", () => {
  const CONTRACT = { obligations: [], rules: [], pillars: [{ id: "world", title: "World art", methodId: "sprites", candidates: ["sprites", "meshes", "photos"].map((id) => ({ id, title: id })), observables: [{ id: "real", text: "Real painted art", level: "must" }] }] };
  function project(studio = { checkpointWork: async () => null }) {
    const dataDir = tmp("gate"); const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" }); closers.push(() => store.close?.());
    const p = store.addProject({ name: "Demo", path: tmp("proj") }); const gate = productionGateOf(store); const d = gate.saveDraft({ projectId: p.id, contract: CONTRACT }); gate.approve({ projectId: p.id, revision: d.revision, contractHash: d.contractHash, userInitiated: true });
    const { call } = api({ store, hive: { studio, honeyClimb: {}, everBuzz: {}, council: {} } }); return { gate, id: p.id, post: (u, b) => call("POST", `/api/projects/${p.id}/production-gate/${u}`, b) };
  }
  test("9: the same exception twice is one grant, and one revoke ends it", async () => {
    for (const body of [{ predicateId: "capture_ladder_rung", pillarId: "world" }, { predicateId: "user_continue_unproven", pillarId: "world" }, { predicateId: "user_approved_greybox", paths: ["art/b/**", "art/a/**"] }]) {
      const x = project(); const both = await Promise.all([x.post("grant-exception", body), x.post("grant-exception", body.paths ? { ...body, paths: [...body.paths].reverse() } : body)]);
      assert.deepEqual(both.map((r) => r.status), [200, 200], JSON.stringify(both[0].json)); assert.equal(both[0].json.result.grantId, both[1].json.result.grantId, body.predicateId); assert.equal(x.gate.status(x.id).grants.length, 1);
      assert.equal((await x.post("revoke-exception", { grantId: both[0].json.result.grantId })).status, 200); assert.equal(x.gate.status(x.id).grants.length, 0); assert.equal((await x.post("grant-exception", body)).status, 200, "it can be granted again");
    }
  });
  test("10: a double click on Switch method switches once", async () => {
    const x = project({ checkpointWork: async () => { await sleep(20); return null; } }); const both = await Promise.all([x.post("pivot", { pillarId: "world" }), x.post("pivot", { pillarId: "world" })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]); assert.equal(both.find((r) => r.status === 409).json.code, "ERR_REVISION_MISMATCH"); const p = x.gate.status(x.id).pillars[0]; assert.equal(p.methodId, "meshes"); assert.equal(p.pivots, 1);
  });
});

test("21: an action that names another project does nothing", async () => {
  const did = []; const act = (name) => async (...a) => { did.push(name); return { id: a[0] }; }; const row = { id: "x1", projectId: "p1" };
  const store = { state: { projects: [], threads: [], workers: [] }, getProject: () => null, getProtocol: () => "normal", studioStore: { getJob: () => row, getHillRun: () => row } };
  const hive = { studio: new Proxy({}, { get: (_t, k) => act(`studio.${String(k)}`) }), honeyClimb: { decide: act("climb") }, everBuzz: { stop: act("buzz.stop"), resume: act("buzz.resume") }, council: { get: () => row, decide: act("council") } };
  const { call } = api({ store, hive });
  for (const [url, name] of [["studio/jobs/x1/stop", "studio.stopJob"], ["honey-climb/x1/decision", "climb"], ["ever-buzz/x1/stop", "buzz.stop"], ["ever-buzz/x1/resume", "buzz.resume"], ["council/runs/x1/decision", "council"]]) {
    const wrong = await call("POST", `/api/v2/${url}`, { projectId: "p2" }); assert.deepEqual([wrong.status, wrong.json.code], [409, "project_mismatch"], url); assert.equal((await call("POST", `/api/v2/${url}?projectId=p2`, {})).status, 409, url); assert.equal((await call("POST", `/api/v2/${url}`, { projectId: 5 })).status, 400, url); assert.deepEqual(did, [], url);
    assert.equal((await call("POST", `/api/v2/${url}`, { projectId: "p1" })).status, 200, url); assert.equal((await call("POST", `/api/v2/${url}`)).status, 200, `${url} without a body`); assert.deepEqual(did.splice(0), [name, name], url);
  }
});

// ==================================================================================================== 13, 16 to 19: gateway, logins, updates
test("13: the remote audit log never holds what a client typed", async () => {
  const dir = tmp("gw"); const logPath = path.join(dir, "remote_audit.jsonl"); const devices = createDeviceTokenStore({ dataDir: dir }); const pinManager = createPairingManager({}); const approvalStore = createCommandApprovalStore({});
  const gw = createRemoteGatewayServer({ pinManager, deviceStore: devices, approvalStore, auditLog: createAuditLogger(logPath, {}), stateProvider: { status: () => ({ running: true }), bees: async () => [], diffs: async () => [] }, onStop: async () => ({ ok: false, reason: `no bee, token ${FAKE.gitlab}` }) }); closers.push(() => gw.stop());
  const { port } = await gw.start(); const { pin } = pinManager.issuePin();
  const ask = (method, p, body, headers = {}) => new Promise((resolve, reject) => { const data = body ? JSON.stringify(body) : ""; const r = http.request({ host: "127.0.0.1", port, method, path: p, agent: false, headers: { ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}), ...headers } }, (res) => { let t = ""; res.on("data", (c) => { t += c; }); res.on("end", () => resolve({ status: res.statusCode, text: t })); }); r.on("error", reject); r.end(data); });
  const token = JSON.parse((await ask("POST", "/remote/pair", { pin })).text).token; const auth = { authorization: `Bearer ${token}` }; const id = FAKE.gitlab;
  await ask("GET", `/remote/${id}`); await ask("GET", `/remote/${id}`, null, auth); await ask("POST", `/remote/approve/${id}`, {}, auth); await ask("POST", `/remote/approve/${id}`, { binding: "a".repeat(64) }, auth); await ask("POST", `/remote/deny/${id}`, {}, auth); const stop = await ask("POST", `/remote/stop/${id}`, {}, auth);
  const log = fs.readFileSync(logPath, "utf8"); assert.ok(log.split("\n").length > 3); assert.equal(log.includes(id), false, log); assert.equal(log.includes(token), false); assert.equal(stop.text.includes(id), false, stop.text); assert.match(log, /\[unknown/);
});

describe("16 + 17: whose login failed", () => {
  test("16: five errors that are not this CLI's login, in every place an error can stand", () => {
    for (const text of ["MCP server failed to connect:\n\nHTTP 401 Unauthorized", "MCP server failed to connect:\nCaused by:\nHTTP 401 Unauthorized", "Codex CLI:\nNot logged in", 'docs: run "claude auth login" in the example', "Test fixture received HTTP 401 Unauthorized from project API /orders"])
      for (const place of ["stderr", "error", "text"]) assert.equal(isAuthFailure({ ok: false, cli: "claude", [place]: text }), false, `${place}: ${text}`);
  });
  test("16: real ones still count", () => {
    for (const stderr of ["HTTP 401 Unauthorized", "unexpected status 401 Unauthorized: Missing bearer, url: https://api.openai.com/v1/responses", "MCP server failed to connect:\n\nNot logged in. Run claude auth login", "Claude CLI:\nNot logged in", 'Please run "claude auth login" to sign in', "API Error: 401 Unauthorized"])
      assert.equal(isAuthFailure({ ok: false, cli: "claude", stderr }), true, stderr);
  });
  test("17: a failure of the project's own API reaches Queen Bee word for word", () => {
    const line = (text) => buildQueenContext({ resuming: true, routerState: { providers: { claude: { cli: "claude", available: true } } }, messages: [{ role: "queen" }, { role: "system", text }] });
    assert.match(line("Studio job failed: Claude CLI: project API /orders returned HTTP 401 Unauthorized"), /project API \/orders returned HTTP 401/); assert.match(line("Studio job failed: Claude CLI: Not logged in"), /historical failure/);
  });
});

describe("18 + 19: updates", () => {
  test("18: one answer to what a version is, for the check and for the installer", async () => {
    for (const [tag, want] of [["v1.2.3", "1.2.3"], ["1.2.3-beta.1", "1.2.3-beta.1"], ["1.2", null], ["1.2.3.4", null], ["01.2.3", null], ["1.2.3-01", null], ["1.2.3-", null], ["release-1.2.3", null], ["1.2.3 && calc", null], [null, null]]) assert.equal(releaseVersion(tag), want, String(tag));
    const check = createUpdateChecker({ currentVersion: "1.1.6", getSettings: () => ({ check: true, repo: "your-org/app" }), env: {}, fetchImpl: async () => new Response(JSON.stringify({ tag_name: "v9.9.9.9", html_url: "https://github.com/your-org/app/releases/tag/v9", assets: [] }), { status: 200 }) });
    const st = await check.check({ force: true }).catch(() => null) || check.status(); assert.notEqual(st.updateAvailable, true, "an update that cannot be installed is not announced");
  });
  const keys = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } }); const exe = Buffer.alloc(300_000, 7); exe[0] = 0x4d; exe[1] = 0x5a; const sha256 = createHash("sha256").update(exe).digest("hex");
  const install = async (sig, stallMs = 150) => {
    const dir = tmp("upd"); const url = "https://github.com/your-org/app/releases/download/v9.9.9/Royal-Swarm-Desktop-Studio-Setup.exe"; const events = []; const spawned = [];
    const inst = createUpdateInstaller({ getStatus: () => ({ repo: "your-org/app", updateAvailable: true, latest: "9.9.9", assetUrl: url, assetSigUrl: `${url}.sig`, assetSize: 0, assetSha256: sha256 }), emit: (p) => events.push(p), tmpDir: dir, platform: "win32", pids: [111, 222], publicKey: keys.publicKey, stallMs, readyPollMs: 5, readyTimeoutMs: 300, exitFallbackMs: 20, requestExit: () => {},
      env: { ROYALSWARM_APP_EXE: "C:\\Apps\\Royal-Swarm Desktop Studio\\royal-swarm-desktop-studio.exe", LOCALAPPDATA: "C:\\Local" }, fetchImpl: async (u) => (String(u).endsWith(".sig") ? sig() : new Response(exe, { status: 200 })), spawnImpl: (...a) => { spawned.push(a); return { on() {}, unref() {} }; } });
    const t0 = Date.now(); inst.install(); await until(() => ["error", "failed"].includes(inst.progress().stage) || spawned.length, "the installer", 5000);
    return { ms: Date.now() - t0, spawned, why: String(inst.progress().error || events.findLast((e) => e.error)?.error || "") };
  };
  test("19: a signature that stops half way ends in time, and one without an end is never read to the end", async () => {
    const hang = await install(() => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([123])); } }), { status: 200 })); assert.equal(hang.spawned.length, 0); assert.match(hang.why, /signature/); assert.ok(hang.ms < 4000, `${hang.ms} ms`);
    const never = await install(() => new Promise(() => {})); assert.equal(never.spawned.length, 0); assert.match(never.why, /signature/);
    let sent = 0; const endless = await install(() => new Response(new ReadableStream({ pull(c) { sent += 4096; c.enqueue(new Uint8Array(4096)); } }), { status: 200 }), 3000); assert.match(endless.why, /too large/); assert.ok(sent <= MAX_SIG_BYTES + 5 * 4096, `${sent} bytes`);
    const good = await install(() => new Response(JSON.stringify(signReleasePayload({ version: "9.9.9", sha256 }, keys.privateKey)), { status: 200 }), 3000); assert.equal(good.spawned.length, 1, good.why);
  });
});

// ==================================================================================================== 23 to 32
describe("23 + 24: which CLI is ready", () => {
  const node = (code) => (_file, _args, opts, cb) => realExec(process.execPath, ["-e", code], opts, cb);
  test("23: a version printed before the command hung proves nothing; a normal one does", async () => {
    const entry = { cli: "claude", found: true, path: "claude" }; const hang = 'console.log("v1.2.3"); setInterval(() => {}, 1000)';
    const cut = await verifyCli(entry, { timeoutMs: 700, execImpl: node(hang) }); assert.deepEqual([cut.status, cut.available, cut.verified], ["version_check_failed", false, false]);
    const ok = await verifyCli(entry, { timeoutMs: 20_000, execImpl: node('console.log("v1.2.3")') }); assert.deepEqual([ok.status, ok.version], ["ok", "1.2.3"]);
    const odd = await verifyCli(entry, { timeoutMs: 20_000, execImpl: node('console.log("v1.2.3"); process.exitCode = 1') }); assert.deepEqual([odd.available, odd.status], [false, "version_check_failed"], "v1.1.10 (B-59): a version counts only with exit code 0");
    const extra = await probeExtraCli({ cli: "grok", found: true, path: "grok" }, { timeoutMs: 700, execImpl: (_f, _a, o) => realExecAsync(process.execPath, ["-e", hang], o) }); assert.equal(extra.available, false);
  });
  test("24: an empty Copilot record is no login", () => {
    const home = path.join(root, "home"); const config = path.join(home, ".copilot", "config.json"); const signedIn = (raw) => hasCliSignIn("copilot", { env: {}, home, exists: (f) => f === config, readSettings: (f) => (f === config ? raw : null) });
    for (const raw of ['{"logged_in_users":[{}]}', '{"last_logged_in_user":{}}', "{}"]) assert.equal(signedIn(raw), false, raw); assert.equal(signedIn('{"logged_in_users":[{},{"login":"a"}]}'), true);
  });
});

describe("25: browser data", () => {
  const FILE = "browser_data.json"; const visit = (s, n) => s.recordHistory({ url: `https://site${n}.example/`, title: `S${n}` });
  test("a damaged file is copied to the backups before it is replaced", async () => {
    const dir = tmp("br"); fs.writeFileSync(path.join(dir, FILE), '{"history":[{"url":"https://a.exa'); const s = createBrowserStore({ dataDir: dir, debounceMs: 1 }); visit(s, 1); s.flush();
    const kept = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.includes("corrupt")); assert.equal(kept.length, 1); assert.match(fs.readFileSync(path.join(dir, kept[0]), "utf8"), /a\.exa$/); assert.match(fs.readFileSync(path.join(dir, FILE), "utf8"), /site1/);
  });
  test("a file that cannot be read for a moment keeps everything that was in it", async () => {
    const dir = tmp("br"); const old = createBrowserStore({ dataDir: dir, debounceMs: 1 }); visit(old, 1); old.flush(); let locked = true;
    const s = createBrowserStore({ dataDir: dir, debounceMs: 1, readImpl: (...a) => { if (locked) throw Object.assign(new Error("busy"), { code: "EBUSY" }); return fs.readFileSync(...a); } }); const before = fs.readFileSync(path.join(dir, FILE), "utf8");
    visit(s, 2); try { s.flush(); } catch { /* still locked */ } assert.equal(fs.readFileSync(path.join(dir, FILE), "utf8"), before, "nothing is written over it"); locked = false; visit(s, 3); s.flush(); const now = fs.readFileSync(path.join(dir, FILE), "utf8"); for (const n of [1, 2, 3]) assert.match(now, new RegExp(`site${n}`));
  });
  test("while the file cannot be read a change is refused and never made later, a visit waits, and what was not touched stays as it was saved", async () => {
    const dir = tmp("br"); const old = createBrowserStore({ dataDir: dir, debounceMs: 1 }); const names = Object.entries(old.getSettings().settings).filter(([, v]) => typeof v === "boolean").map(([k]) => k); assert.ok(names.length >= 2, names.join()); const [a, b] = names; const first = old.getSettings().settings;
    old.updateSettings({ settings: { [a]: !first[a] }, siteZoom: { "https://one.example": 1.5 } }); old.setGoogleProfile({ signedIn: true, name: "Bee", email: "bee@example.invalid" }); visit(old, 1); visit(old, 2); const keep = old.addBookmark({ url: "https://keep.example/", title: "Keep" }); old.recordDownload({ id: "d1", name: "one.zip", state: "done" }); old.recordDownload({ id: "d2", name: "two.zip", state: "done" }); old.flush();
    const open = () => { const x = { locked: true }; x.s = createBrowserStore({ dataDir: dir, debounceMs: 1, readImpl: (...p) => { if (x.locked) throw Object.assign(new Error("busy"), { code: "EBUSY" }); return fs.readFileSync(...p); } }); return x; }; const no = (f) => assert.throws(f, (e) => e.status === 409 && e.code === "STORE_UNAVAILABLE"); const bytes = () => fs.readFileSync(path.join(dir, FILE), "utf8"); const disk = () => createBrowserStore({ dataDir: dir, debounceMs: 1 });
    // v1.1.11 (B5): these calls used to be played back after the lock. Now they are refused, and the user makes them again
    const edit = (s) => s.updateSettings({ settings: { [b]: !first[b] }, siteZoom: { "https://two.example": 0.8 } }); const saved = bytes(); let x = open();
    for (const f of [edit, (s) => s.setGoogleProfile({ signedIn: false }), (s) => s.deleteDownloads({ id: "d1" }), (s) => s.deleteHistory({ all: true })]) no(() => f(x.s));
    x.locked = false; x.s.flush(); assert.equal(bytes(), saved, "a refused change is never made later"); edit(x.s); let d = disk(); assert.deepEqual([d.getSettings().settings[a], d.getSettings().settings[b]], [!first[a], !first[b]], "one edit does not reset the others"); assert.equal(Object.keys(d.getSettings().siteZoom).length, 2); assert.equal(d.getGoogleProfile().signedIn, true); assert.equal(d.getBookmarks().bookmarks.length, 1);
    x = open(); x.locked = false; x.s.setGoogleProfile({ signedIn: false }); x.s.deleteDownloads({ id: "d1" }); d = disk(); assert.equal(d.getGoogleProfile().signedIn, false, "a sign-out counts, although the store starts signed out"); assert.deepEqual(d.getDownloads().items.map((i) => i.id), ["d2"]); assert.equal(d.getSettings().settings[a], !first[a]); assert.equal(d.getHistory().total, 2);
    x = open(); visit(x.s, 9); no(() => x.s.deleteHistory({ all: true })); visit(x.s, 5); x.locked = false; x.s.flush(); assert.deepEqual(disk().getHistory().items.map((i) => i.title), ["S5", "S9", "S2", "S1"], "both visits arrive, nothing was deleted");
    x = open(); x.locked = false; x.s.deleteHistory({ all: true }); visit(x.s, 5); x.s.flush(); d = disk(); assert.deepEqual(d.getHistory().items.map((i) => i.url), ["https://site5.example/"], "what was deleted does not come back"); x = open(); x.locked = false; x.s.deleteBookmark(keep.id); assert.equal(disk().getBookmarks().bookmarks.length, 0);
  });
});

test("26: the empty MCP folder of a process goes when it ends", () => {
  const url = JSON.stringify(new URL("../server/runners.mjs", import.meta.url).href); const temp = tmp("mcp"); const other = path.join(temp, "hmd-mcp-other"); fs.mkdirSync(other);
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${url}); const f = m.emptyMcpConfigPath(); const fs = await import("node:fs"); process.stdout.write(String(fs.existsSync(f)));`], { encoding: "utf8", windowsHide: true, timeout: 30_000, env: { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp } });
  assert.equal(r.stdout, "true", r.stderr); assert.deepEqual(fs.readdirSync(temp), ["hmd-mcp-other"], "its own folder only");
});

describe("27 + 32: which seat reads", () => {
  const runners = (log) => ({ ...realRunners, startRun: (o) => { log.push(o.provider.id); return { runId: "r", promise: Promise.resolve({ ok: true, text: 'press enter\ndone "ok"', steps: [] }) }; }, stopRun: async () => ({ ok: true }) });
  const SKY = { request: "press enter", window: null, badges: [], coordsOpts: { imageW: 1000, imageH: 800 } };
  const grok = seat("grok", { noReadOnly: true }); const claude = seat("claude"); const local = seat("local", { tier: "local", runner: "ollama", cli: null });
  test("27: a seat without a read-only mode is skipped", async () => {
    for (const list of [{ grok, claude }, { grok }]) {
      const log = []; const state = routerOf(list); const g = await fixGrammar({ text: "helo wrld", routerState: state, runners: runners(log) }); const p = await planTask({ ...SKY, getRouterState: async () => state, runners: runners(log) }).catch((e) => e);
      if (list.claude) assert.deepEqual(log, ["claude", "claude"]); else { assert.deepEqual(log, []); assert.equal(g.status, 503); assert.equal(p.status, 503); }
    }
  });
  test("32: a busy graphics card sends the Royal Sky planner on to the next seat, any other limit does not", async () => {
    const state = routerOf({ local, claude }, ["local", "claude"]); const guard = (name) => async ({ isLocal }) => (isLocal || name === "minFreeRamGb" ? { ok: false, guard: name, reason: `limit ${name}` } : { ok: true });
    for (const name of ["maxGpuPct", "maxVramPct"]) { const log = []; const r = await planTask({ ...SKY, getRouterState: async () => state, runners: runners(log), checkHardware: guard(name) }); assert.deepEqual(log, ["claude"], name); assert.ok(r.steps.length); }
    await assert.rejects(planTask({ ...SKY, getRouterState: async () => state, runners: runners([]), checkHardware: guard("minFreeRamGb") }), /minFreeRamGb/); await assert.rejects(planTask({ ...SKY, getRouterState: async () => routerOf({ local }), runners: runners([]), checkHardware: guard("maxGpuPct") }), /maxGpuPct/);
  });
});

describe("28: a direct session belongs to one model", () => {
  test("another model on the same CLI starts fresh, the same one goes on", () => {
    const dataDir = tmp("direct"); const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json") }); closers.push(() => store.close?.()); const t = store.addThread({ title: "C" }); const resume = (o) => Orchestrator.prototype.directResumeId.call({ store }, t.id, "claude", o);
    store.setCliSession(t.id, "direct:claude", "sess-1234", "opus"); store.addMessage(t.id, { role: "worker", text: "hi", meta: { direct: true, directSession: "direct:claude", providerId: "claude", model: "opus" } });
    assert.equal(resume({ providerId: "claude", model: "opus" }), "sess-1234"); assert.equal(resume({ providerId: "claude", model: "sonnet" }), null); assert.equal(resume({ providerId: "fable", model: "opus" }), null);
  });
  test("the meter drops the window of a session the next message does not go to", () => {
    const usage = { inputTokens: 90_000, outputTokens: 10, contextTokens: 90_000 }; const msgs = [{ role: "user", text: "a" }, { role: "worker", text: "b", usage, meta: { direct: true, providerId: "claude", model: "opus" } }]; const next = (model) => realUsage(msgs, { next: { direct: true, providerId: "claude", model } });
    assert.ok(next("opus").windowTokens >= 90_000); assert.equal(next("sonnet").windowTokens, null); assert.equal(realUsage(msgs, { next: { direct: false } }).windowTokens, null); assert.equal(realUsage([...msgs, { role: "worker", text: "c", meta: { direct: true, providerId: "claude", model: "opus", cliSession: { resumed: false } } }]).windowTokens, null);
    const meter = (model) => computeThreadContext({ messages: msgs, historyStyle: "direct", modelHint: { providerId: "claude", model } }).usedTokens; assert.ok(meter("opus") >= 90_000); assert.ok(meter("sonnet") < 90_000);
  });
});

describe("29 + 30: voice", () => {
  const keystore = { getKey: async () => null, status: () => ({}) };
  test("29: a notice on the way is not the answer", async () => {
    const list = []; let busy = false; const add = (m) => { const x = { id: `m${list.length}`, ...m }; list.push(x); return x; }; const store = { state: { settings: { voice: {} }, projects: [] }, getThread: () => ({ id: "t" }), getMessages: () => list, addMessage: (_t, m) => add(m), getProtocol: () => "normal" };
    const ask = async (turn) => { const voice = createVoiceService({ store, keystore, endNow: async () => ({}), pollMs: 5, orchestrator: { isThreadBusy: () => busy, handleMessage: async () => { busy = true; add({ role: "system", text: "Claude is at its limit, trying Codex." }); await sleep(40); turn(); busy = false; } } }); return voice.runTool({ name: "send_to_queen", arguments: { instruction: "hello" }, threadId: "t", wait: true }); };
    assert.match((await ask(() => add({ role: "queen", text: "All done." }))).result, /All done/); const lost = await ask(() => add({ role: "system", text: "No seat is free." })); assert.match(lost.result, /No seat is free/); assert.equal(lost.ok, false);
  });
  test("30: a dictation nobody finishes is dropped on its own, and closing the app drops the rest", async () => {
    const dropped = []; let t = 1_000_000; const voice = createVoiceService({ store: { state: { settings: { voice: {} } } }, keystore, orchestrator: {}, endNow: async () => ({}), now: () => t, sttSweepMs: 10, models: { engineSetup: (id) => ({ id }), readyMap: () => ({}) }, sherpa: { streamPush: async () => ({ partial: "he" }), streamDrop: (id) => { dropped.push(id); } } }); closers.push(() => voice.close());
    const pcm = Buffer.alloc(320).toString("base64"); await voice.stt({ engine: "zipformer", session: "session-one", pcm }); await sleep(40); assert.deepEqual(dropped, []); t += 60 * 60_000; await until(() => dropped.length, "the sweep", 3000); assert.deepEqual(dropped, ["session-one"]);
    await voice.stt({ engine: "zipformer", session: "session-two", pcm }); voice.close(); assert.deepEqual(dropped, ["session-one", "session-two"]);
  });
});

test("31: a plan step that shows the numbers is still in force after a restart", async () => {
  const dir = tmp("sky"); const boot = () => createRoyalSky({ dataDir: dir, signKey: Buffer.alloc(32, 7).toString("hex"), openUrl: async () => ({ ok: true }), setTimer: () => 1, clearTimer: () => {} }); const a = boot();
  a.settings({ mode: "approve_each" }); await a.command({ text: "show_numbers on" }); assert.equal(a.snapshot().showNumbers, true); assert.equal(boot().snapshot().showNumbers, true); await a.command({ text: "show_numbers off" }); assert.equal(boot().snapshot().showNumbers, false);
});

// ==================================================================================================== 14, 15, 20, 22 (and the vault and Diffs routes): the real server
describe("the real server", () => {
  const TOKEN = "wave-one-tok"; let app; let project; const runs = [];
  before(async () => {
    const dir = tmp("srv");
    app = await startServer({
      port: 0, dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json"), homeDir: path.join(dir, "home"), accessToken: TOKEN, startScheduler: false, liveSyncOptions: false, workTimerOptions: false, storageHygiene: false, syncPollMs: 60_000,
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl", "usageCache"].map((k) => [k, path.join(dir, "tel", k)])), guardOptions: { launchStaggerMs: 0 },
      discover: async () => ({ clis: {}, local: {}, providers: { fable: { id: "fable", available: true, tier: "flagship", defaultPrio: "burn", queenOnly: true, capabilities: ["queen", "review"] } } }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }), hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      runners: { ...realRunners, startRun: (o) => { runs.push(o); return { runId: `r${runs.length}`, pid: null, promise: Promise.resolve({ ok: true, code: 0, text: "REPLY_TO_USER:\nok", steps: [] }) }; } },
    }); closers.push(() => app.close()); project = app.store.addProject({ name: "Demo", path: await makeRepo() }); app.store.setActiveProject(project.id);
  });
  /** One request; hold: the last part of the body is only sent once it resolves. */
  const ask = (method, url, body, { hold = null, headers = {} } = {}) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)); const r = http.request({ host: "127.0.0.1", port: app.port, method, path: url, agent: false, headers: { "x-royalswarm-token": TOKEN, "content-type": "application/json", ...headers } }, (res) => { const parts = []; res.on("data", (c) => parts.push(c)); res.on("end", () => { const text = Buffer.concat(parts).toString("utf8"); let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ } resolve({ status: res.statusCode, json, text }); }); });
    r.on("error", reject); if (!hold) { r.end(data || undefined); return; } r.write(data.subarray(0, 5)); hold.then(() => r.end(data.subarray(5)), reject);
  });
  const chat = () => app.store.addThread({ projectId: project.id, title: "C" }); const typed = (id) => app.store.getMessages(id).filter((m) => m.role === "user").length;
  const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  test("14: Stop or END NOW while a message is being prepared ends that send", async () => {
    for (const [what, act] of [["stop", (id) => ask("POST", `/api/threads/${id}/stop`, {})], ["end now", async () => { app.store.setProtocol("end_now"); }]]) {
      app.store.setProtocol("normal"); const t = chat(); const before = runs.length; const seen = new Promise((r) => { app.server.once("request", () => setTimeout(r, 40)); }); // the server has the request, its body is still on the way
      const sent = ask("POST", `/api/threads/${t.id}/message`, { text: "please do it" }, { hold: seen.then(() => act(t.id)) }); const r = await sent; assert.deepEqual([r.status, r.json.code], [409, "send_stopped"], what); assert.equal(typed(t.id), 0, what); assert.equal(runs.length, before, what);
    }
    app.store.setProtocol("normal"); const t = chat(); assert.equal((await ask("POST", `/api/threads/${t.id}/message`, { text: "hello" })).status, 202, "the next message goes out"); await until(() => !app.orchestrator.isThreadBusy(t.id), "the answer");
  });
  test("15: a refused picture leaves no copy of an imported chat", async () => {
    const t = app.store.importThread({ title: "Old", importedFrom: "claude", importedKey: "claude:k", messages: [{ role: "user", text: "a" }, { role: "assistant", text: "b" }] }).thread; const count = app.store.state.threads.length;
    const bad = await ask("POST", `/api/threads/${t.id}/message`, { text: "look", attachments: [{ name: "x.png", dataUrl: "data:image/png;base64,AAAA" }] }); assert.equal(bad.status, 415, bad.text); assert.equal(app.store.state.threads.length, count);
    const good = await ask("POST", `/api/threads/${t.id}/message`, { text: "look", attachments: [{ name: "x.png", dataUrl: PNG }] }); assert.equal(good.status, 202, good.text); assert.equal(app.store.state.threads.length, count + 1); await until(() => !app.orchestrator.isThreadBusy(good.json.threadId), "the answer");
  });
  test("15: every step that prepares a message and can fail takes the copied chat and the pictures back", () => {
    const src = fs.readFileSync(path.join(REPO, "server", "index.mjs"), "utf8"); const from = src.indexOf("const undoSend = () => {"); const part = src.slice(from, src.indexOf("orchestrator.submitMessage(tid, payload)", from)); assert.ok(from > 0 && part.length > 500);
    for (const call of ["store.forkImportedToNative(tid)", "await browseForAgent(intent.url, tid)", "await fetchYoutubeContext("]) { const line = part.split("\n").find((l) => l.includes(call)); assert.match(line, /^\s*try \{ .* catch \(e\) \{ undoSend\(\); throw e; \}$/, call); }
  });
  test("20: a body that is too big gets its 413, with and without a declared size", async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 32); for (const headers of [{ "content-length": big.length }, { "transfer-encoding": "chunked" }]) { const r = await ask("POST", "/api/threads", big, { headers }); assert.equal(r.status, 413, JSON.stringify(headers)); assert.match(r.json.error, /too large/); } assert.equal((await ask("GET", "/api/state")).status, 200, "the server goes on");
  });
  test("22: blank and null messages are refused with a clear 400, a picture alone is a message", async () => {
    const t = chat(); const url = `/api/threads/${t.id}/message`; for (const body of [Buffer.from("null"), [], "text", {}, { text: "" }, { text: "  \n\t " }, { text: null }, { text: 5 }]) { const r = await ask("POST", url, body); assert.equal(r.status, 400, JSON.stringify(body)); assert.match(r.json.error, /required/); } assert.equal(typed(t.id), 0);
    const r = await ask("POST", url, { text: " ", attachments: [{ name: "x.png", dataUrl: PNG }] }); assert.equal(r.status, 202, r.text); assert.match(app.store.getMessages(t.id).find((m) => m.role === "user").text, /attached/); await until(() => !app.orchestrator.isThreadBusy(t.id), "the answer");
  });
  test("12: the Diffs routes hide a secret", async () => {
    write(project.path, ".env", `TOKEN=${FAKE.gitlab}\n`); write(project.path, "core/calc.txt", `${FAKE.slack}\n`); assert.ok(has(project.path, ".env"));
    for (const url of ["/api/git/diff", `/api/projects/${project.id}/diff?mode=uncommitted`, `/api/projects/${project.id}/diff?mode=uncommitted&path=.env`]) { const r = await ask("GET", url); assert.equal(r.status, 200, `${url}: ${r.text}`); assert.match(r.text, url.endsWith(".env") ? /b\/\.env/ : /calc\.txt/, url); for (const x of Object.values(FAKE)) assert.equal(r.text.includes(x), false, url); }
  });
  test("1: a new vault needs the user's own click", async () => {
    assert.equal((await ask("POST", "/api/browser-data/vault/start-new", {})).status, 400); assert.equal((await ask("POST", "/api/browser-data/vault/start-new", { confirm: true })).status, 409, "a readable vault stays");
  });
});
