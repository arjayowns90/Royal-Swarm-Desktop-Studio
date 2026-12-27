// v2.12.2 (WRK-31, WRK-32, HST-18, HST-19): what the review of the second half asked for. Fake CLIs, real git and SQLite, no window.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectStopOrder } from "../server/chat_protocol.mjs";
import { MESSAGE_QUEUE_MAX, parseQueenOutput } from "../server/orchestrator.mjs";
import { parseLeadReply, parseQueenDispatch } from "../server/studio.mjs";
import { withCodexGitKeys, withSafeGitDirs } from "../server/subprocess.mjs";
import { hideQuotedMarks, showQuotedMarks } from "../server/wave_planner.mjs";
import { T, closeAll, json, makeHive, script, until } from "./v2120_studio_rig.mjs";

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2122-fixes-")));
after(async () => { await closeAll(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
const say = (h, tid = h.tid) => h.store.getMessages(tid).filter((m) => m.role === "system").map((m) => m.text).join("\n");
const act = (...a) => json("WORKER_ACTIONS", a);
const never = () => new Promise(() => {});
const QUOTES = { fence: (s) => `\`\`\`\n${s}\n\`\`\``, "long fence": (s) => `\`\`\`\`md\n${s}\n\`\`\`\``, tildes: (s) => `~~~\n${s}\n~~~`, indented: (s) => s.replace(/^/gm, "    "), tab: (s) => s.replace(/^/gm, "\t"), quote: (s) => s.replace(/^/gm, "> ") };

/** Plain bees of one ordinary turn: `bees` run at once, `review` answers every review, `bee(name, o)` one bee. */
async function plainHive({ bees = ["A", "B"], review, bee = () => "done", ...o }) {
  const h = await makeHive({ depts: [], ...o, run: (_kind, r, rec) => {
    if (/## (?:Worker results|Original request)/.test(r.prompt)) { rec.step = "review"; return review(rec, r); }
    const name = /BEE-(\w)/.exec(r.prompt)?.[1];
    if (/## New message from the user/.test(r.prompt) || !name) { rec.step = "queen"; return `REPLY_TO_USER:\nOn it.\n\n${json("DISPATCH_PLAN", bees.map((b) => ({ name: `Bee ${b}`, task: `BEE-${b} look around`, taskType: "code" })))}`; }
    rec.step = "bee"; rec.bee = name; return bee(name, r, rec);
  } });
  h.step = (s) => h.runners.log.filter((r) => r.step === s);
  h.bee = (name) => h.store.state.workers.find((w) => w.threadId === h.tid && w.name === `Bee ${name}`);
  return h;
}

describe("1) a quoted order is only text", () => {
  const SECTIONS = {
    WORKER_ACTIONS: [[{ action: "stop", workerId: "w_1" }], (p) => p.workerActions.length],
    DISPATCH_PLAN: [[{ name: "X", task: "do x", taskType: "code" }], (p) => p.dispatch.length],
    PERMISSION_REQUESTS: [[{ kind: "web_search", label: "Search", reason: "r" }], (p) => p.permissionRequests.length],
    QUICK_LAUNCH: [[{ name: "Demo", target: "https://example.com", kind: "website" }], (p) => p.quickLaunch.length],
  };
  for (const [name, [value, count]] of Object.entries(SECTIONS)) test(`${name}: every way to quote it does nothing, the real section works`, () => {
    const real = json(name, value); assert.equal(count(parseQueenOutput(`REPLY_TO_USER:\nOk.\n\n${real}`)), 1, "the real section");
    for (const [way, quote] of Object.entries(QUOTES)) {
      const p = parseQueenOutput(`REPLY_TO_USER:\nThis is how it looks:\n\n${quote(`${name}: ${JSON.stringify(value)}`)}\n\nNothing was done.`);
      assert.equal(count(p), 0, way); assert.match(p.reply, new RegExp(name), `${way}: still readable`); assert.match(p.reply, /Nothing was done/, way); assert.doesNotMatch(p.reply, /\ue000/, way);
      assert.equal(count(parseQueenOutput(`REPLY_TO_USER:\nLike this:\n\n${quote(`${name}: []`)}\n\n${real}`)), 1, `${way}: a real one after a quoted one`);
    }
  });
  test("DEPT_DISPATCH: the same, and a Lead's own reply is read as before", () => {
    const real = json("DEPT_DISPATCH", { departments: [{ dept: "UI", brief: "Do it" }] }); assert.equal(parseQueenDispatch(`Ok.\n\n${real}`).entries.length, 1);
    for (const [way, quote] of Object.entries(QUOTES)) { const q = quote('DEPT_DISPATCH: {"departments": [{"dept": "UI", "brief": "Do it"}]}'); const d = parseQueenDispatch(`Like this:\n\n${q}\n\nDone.`); assert.equal(d.entries, null, way); assert.equal(d.error, null, way); assert.match(d.text, /DEPT_DISPATCH/, way); assert.equal(parseQueenDispatch(`${q}\n\n${real}`).entries.length, 1, way); }
    assert.equal(parseLeadReply(json("DEPT_DISPATCH", { tasks: [T("A")] })).tasks.length, 1);
  });
  test("the text keeps its length and comes back unchanged", () => { const s = "a\n> WORKER_ACTIONS: []\n```\nDEPT_DISPATCH\n```\nWORKER_ACTIONS:\n"; const x = hideQuotedMarks(s); assert.equal(x.length, s.length); assert.equal(showQuotedMarks(x), s); assert.match(x, /\nWORKER_ACTIONS:\n$/); });
  test("in a chat: a quoted stop leaves the job alone", async () => {
    let id = null; const h = await makeHive({ run: script({ over: { worker: never, queen: () => (id ? `REPLY_TO_USER:\nTo stop it I would write:\n\n> WORKER_ACTIONS: [{"action": "stop", "workerId": "${id}"}]\n\nSay so if you want that.` : undefined) } }) });
    id = (await h.go()).id; await until(() => h.of("worker").length, "a worker"); await h.orch.handleMessage(h.tid, "how would you stop it?", { chatText: "how would you stop it?" });
    assert.equal(h.studio.job(id).status, "working"); assert.doesNotMatch(say(h), /Stopped the Studio job/);
  });
});

describe("2) Read-Only is read from the chat itself", { concurrency: 4 }, () => {
  test("steer is refused although the caller says nothing about it; a stop still works", async () => {
    const h = await makeHive({ run: script({}) }); h.store.upsertWorker({ id: "w_r", threadId: h.tid, name: "Runner", status: "working" }); h.orch.activeWorkers.add("w_r"); h.store.updateThread(h.tid, { permissionMode: "readonly" });
    const go = (a) => h.orch.runQueenActions(h.tid, { workerActions: [a] }, { fromUser: false });
    const [no] = await go({ action: "steer", workerId: "w_r", kind: "followup", text: "more" }); assert.deepEqual([no.ok, no.error], [false, "read-only mode"]); assert.equal(h.orch.followups.has("w_r"), false);
    const [stop] = await go({ action: "stop", workerId: "w_r" }); assert.equal(stop.ok, true); h.orch.activeWorkers.delete("w_r");
  });
  test("a turbo chat steers, and Deep Research alone also refuses it", async () => {
    const h = await makeHive({ run: script({}) }); h.store.upsertWorker({ id: "w_r", threadId: h.tid, name: "Runner", status: "working" }); h.orch.activeWorkers.add("w_r"); h.store.updateThread(h.tid, { permissionMode: "turbo" });
    const go = (o) => h.orch.runQueenActions(h.tid, { workerActions: [{ action: "steer", workerId: "w_r", kind: "followup", text: "more" }] }, o);
    assert.equal((await go({ readOnly: true }))[0].error, "read-only mode"); assert.equal((await go({}))[0].ok, true); assert.deepEqual(h.orch.followups.get("w_r"), ["more"]); h.orch.activeWorkers.delete("w_r");
  });
  test("a review in a chat that became Read-Only meanwhile cannot steer", async () => {
    let h; h = await plainHive({ review: () => { h.store.updateThread(h.tid, { permissionMode: "readonly" }); return `REPLY_TO_USER:\nA failed.\n\n${act({ action: "steer", workerId: "Bee B", kind: "followup", text: "look twice" })}`; }, bee: (n) => (n === "A" ? { ok: false, error: "exit 1: broken" } : never()) });
    void h.orch.handleMessage(h.tid, "go", { chatText: "go" }); await until(() => /read-only mode/.test(say(h)), "the refusal", 20_000); assert.equal(h.orch.followups.size, 0); await h.orch.stopThread(h.tid);
  });
});

describe("3) a review that did not run", { concurrency: 4 }, () => {
  test("is called that, not a request for more work", async () => {
    const h = await makeHive({ run: script({ over: { queen_review: () => ({ ok: false, text: "", error: "boom" }) } }) }); await h.go(); await h.finish();
    assert.match(say(h), /The Queen review did not run\./); assert.doesNotMatch(say(h), /asked for more work|could not be read/);
  });
  test("only a request that cannot be read uses that text", async () => {
    const h = await makeHive({ run: script({ over: { queen_review: () => "REPLY_TO_USER:\nMore.\n\nDEPT_DISPATCH:\n```json\n{\"departments\": [oops\n```" } }) }); await h.go(); await h.finish();
    assert.match(say(h), /asked for more work, but it could not be read/); assert.doesNotMatch(say(h), /did not run/);
  });
});

describe("4) the limits of a stop order", () => {
  test("somebody is spared, or the words are about the user's own project: Queen Bee sorts it out", () => {
    for (const t of ["stop everything, just keep the docs bee", "stop everything but leave the docs bee running", "stop everything, leave X running", "stop everything, keep X", "stop everything apart from X", "stop everything, apart from X", "stop everything other than X", "stop everything. Don't stop the docs bee", "stop all bees except the docs one", "kill all tasks", "cancel all jobs", "stop every task"]) assert.equal(detectStopOrder(t), null, t);
  });
  test("the plain order still counts, also with more behind it", () => {
    for (const t of ["stop everything", "stop everything!", "stop all bees", "kill all your tasks", "stop all the studio jobs", "cancel all jobs in this chat", "stop everything and keep me posted"]) assert.ok(detectStopOrder(t), t);
    assert.equal(detectStopOrder("stop everything. Then make the header blue").rest, true); assert.equal(detectStopOrder("stop everything").rest, false);
  });
});

describe("5) who stopped it", { concurrency: 4 }, () => {
  test("the review of plain bees stops one: the bee, its result and the chat name Queen Bee, not the user", async () => {
    const h = await plainHive({ review: (rec) => (rec.o.prompt.includes("BEE-B") && !/broken/.test(rec.o.prompt) ? "REPLY_TO_USER:\nFine." : `REPLY_TO_USER:\nB is not needed.\n\n${act({ action: "stop", workerId: "Bee B" })}`), bee: (n) => (n === "A" ? { ok: false, error: "exit 1: broken" } : never()) });
    const turn = h.orch.handleMessage(h.tid, "go", { chatText: "go" }); await until(() => ["stopped", "blocked"].includes(h.bee("B")?.status), "bee B to end", 20_000); await turn;
    assert.match(say(h), /Stopped "Bee B"\./); assert.equal(h.bee("B").stoppedBy, "queen"); assert.equal(h.bee("B").stoppedByUser, undefined);
    await until(() => h.messages().some((m) => m.role === "worker" && m.meta?.stoppedBy === "queen"), "her stop on the result"); assert.equal(h.messages().some((m) => /Stopped by you|You stopped/.test(m.text) || m.meta?.stoppedByUser), false);
  });
  test("a job she stops by herself says so, while it runs and while it is paused; the user's stop stays the user's", async () => {
    for (const [fromUser, re] of [[false, /Stopped by Queen Bee\./], [true, /Stopped by you\./]]) {
      const h = await makeHive({ run: script({ over: { worker: never } }) }); const { id } = await h.go(); await until(() => h.of("worker").length, "a worker");
      const [r] = await h.orch.executeWorkerActions(h.tid, [{ action: "stop", workerId: id }], { fromUser }); assert.equal(r.ok, true); await h.studio.whenDone(id);
      assert.equal(h.studio.job(id).status, "stopped"); assert.match(h.studio.job(id).reason, re); for (const t of h.tasks()) assert.doesNotMatch(t.summary || "", fromUser ? /Queen Bee/ : /by you/);
    }
    const p = await makeHive({ run: script({ over: { worker: never } }) }); const { id } = await p.go(); await until(() => p.of("worker").length, "a worker"); await p.hive.stopAll("shutdown"); await p.studio.whenDone(id);
    assert.match(p.studio.job(id).status, /^(?:parked|paused_on_restart)$/); await p.studio.stopJob(id, "now", { by: "queen" }); assert.equal(p.studio.job(id).status, "stopped"); assert.match(p.studio.job(id).reason, /Stopped by Queen Bee\./);
  });
  test("a waiting bee she cancels", async () => {
    const h = await makeHive({ run: script({}) }); h.store.upsertWorker({ id: "w_q", threadId: h.tid, name: "Waiting", status: "queued" }); h.orch.queuedIds.add("w_q");
    await h.orch.executeWorkerActions(h.tid, [{ action: "stop", workerId: "w_q" }], { fromUser: false }); const w = h.store.getWorker("w_q"); assert.deepEqual([w.stoppedBy, w.stoppedByUser, w.error], ["queen", undefined, "cancelled by Queen Bee"]);
  });
});

describe("6) stop everything, then do X", { concurrency: 4 }, () => {
  test("what starts while the job still ends is not hit", async () => {
    const h = await makeHive({ run: script({ over: { worker: never } }) }); const { id } = await h.go(); await until(() => h.of("worker").length, "a worker"); const real = h.studio.stopJob; const hit = []; const stop = h.orch.stopWorker.bind(h.orch); h.orch.stopWorker = (w, o) => { hit.push(w); return stop(w, o); };
    h.studio.stopJob = async (...a) => { const r = await real(...a); h.store.upsertWorker({ id: "w_new", threadId: h.tid, name: "X", status: "working" }); h.orch.trackQueen(h.tid, "queen_new", true); return r; };
    h.store.upsertWorker({ id: "w_old", threadId: h.tid, name: "Old", status: "working" });
    await h.orch.stopThread(h.tid); assert.equal(h.studio.job(id).status, "stopped"); assert.ok(hit.includes("w_old")); assert.equal(hit.includes("w_new") || hit.includes("queen_new"), false, hit.join()); assert.equal(h.store.getWorker("w_new").status, "working"); h.orch.trackQueen(h.tid, "queen_new", false);
  });
  test("with a full queue the rest of the message is still answered, and what waited stays held", async () => {
    let asked = 0; const h = await makeHive({ run: script({ over: { worker: never, queen: () => (asked++ ? "REPLY_TO_USER:\nHere is what was done." : undefined) } }) }); const { id } = await h.go(); await until(() => h.of("worker").length, "a worker");
    h.orch.messageQueues.set(h.tid, Array.from({ length: MESSAGE_QUEUE_MAX }, (_, i) => h.orch.newQueueItem({ text: `m${i}`, prompt: `m${i}`, meta: {}, options: {} }))); const text = "stop everything. Then tell me what was done";
    const r = h.orch.submitMessage(h.tid, { text, options: { chatText: text } }); assert.equal(r.queued, true); await h.studio.whenDone(id); await until(() => h.messages().some((m) => m.role === "queen" && /Here is what was done/.test(m.text)), "the answer");
    assert.equal(h.studio.job(id).status, "stopped"); assert.match(h.of("queen").at(-1).o.prompt, /Then tell me what was done/); assert.equal(h.orch.messageQueues.get(h.tid).length, MESSAGE_QUEUE_MAX); assert.equal(h.orch.messageQueues.get(h.tid).some((q) => q.text === text), false);
  });
});

describe("7) whose work an action may touch", { concurrency: 4 }, () => {
  test("a real job and a real bee of another chat are refused, by id and by name", async () => {
    const h = await makeHive({ run: script({ over: { worker: never } }) }); const { id } = await h.go(); const w = await until(() => h.store.state.workers.find((x) => x.studioJobId === id && x.status === "working" && x.role !== "queen"), "a running bee"); const other = h.store.addThread({ title: "Other", projectId: h.pid });
    const r = await h.orch.executeWorkerActions(other.id, [{ action: "stop", workerId: id }, { action: "stop", workerId: "studio job" }, { action: "stop", workerId: w.id }, { action: "stop", workerId: w.name }, { action: "steer", workerId: w.id, kind: "followup", text: "x" }]);
    assert.deepEqual(r.map((x) => x.ok), [false, false, false, false, false]); assert.equal(h.studio.job(id).status, "working"); assert.equal(h.store.getWorker(w.id).status, "working"); assert.equal(h.orch.followups.size, 0);
  });
  test("the job whose review speaks is not stopped by that review", async () => {
    let id = null; const h = await makeHive({ run: script({ over: { queen_review: () => `REPLY_TO_USER:\nDone.\n\n${act({ action: "stop", workerId: id })}` } }) }); id = (await h.go()).id;
    const j = await h.finish("ready"); assert.equal(j.id, id); assert.match(say(h), /Could not stop .*already at its final review/); assert.doesNotMatch(say(h), /Stopped the Studio job/);
  });
  test("a turn that was stopped carries out nothing", async () => {
    const h = await makeHive({ run: script({}) }); h.store.upsertWorker({ id: "w_s", threadId: h.tid, name: "S", status: "working" }); const go = (turn) => h.orch.runQueenActions(h.tid, { workerActions: [{ action: "stop", workerId: "w_s" }] }, { turn });
    assert.deepEqual(await go({ stopped: true }), []); assert.equal(h.store.getWorker("w_s").status, "working"); assert.equal((await go({ stopped: false }))[0].ok, true); assert.notEqual(h.store.getWorker("w_s").status, "working");
  });
  const MINE = act({ action: "cancel_queued", queueId: "all" }, { action: "undo_checkpoint", checkpointId: "latest" });
  const guarded = (h) => { const did = []; h.orch.cancelQueuedMessage = (...a) => { did.push(a); return true; }; h.orch.undoCheckpoint = async (...a) => { did.push(a); return { ok: true }; }; h.orch.messageQueues.set(h.tid, [h.orch.newQueueItem({ text: "mine", prompt: "mine", meta: {}, options: {} })]); h.orch.holdQueue?.(h.tid); return did; };
  const refusals = (h) => (say(h).match(/only a message from you can ask for that/g) || []).length;
  test("the review of a Studio job never touches the user's queue or files", async () => {
    const h = await makeHive({ run: script({ over: { queen_review: () => `REPLY_TO_USER:\nDone.\n\n${MINE}` } }) }); await h.go(); const did = guarded(h); await h.finish(); assert.equal(refusals(h), 2); assert.deepEqual(did, []);
  });
  test("neither does the review of plain bees", async () => {
    const h = await plainHive({ bees: ["A"], review: () => `REPLY_TO_USER:\nDone.\n\n${MINE}` }); const did = guarded(h); await h.orch.handleMessage(h.tid, "go", { chatText: "go" }); await until(() => refusals(h) === 2, "both refusals", 20_000); assert.deepEqual(did, []);
  });
  test("nor the early review of a failed bee", async () => {
    const h = await plainHive({ review: () => `REPLY_TO_USER:\nA failed.\n\n${MINE}`, bee: (n) => (n === "A" ? { ok: false, error: "exit 1: broken" } : never()) }); const did = guarded(h); void h.orch.handleMessage(h.tid, "go", { chatText: "go" });
    await until(() => refusals(h) === 2, "both refusals", 20_000); assert.equal(h.messages().some((m) => m.meta?.failureReview), true); assert.deepEqual(did, []); await h.orch.stopThread(h.tid);
  });
  test("a review's new instructions really reach the bee", async () => {
    let free; const wait = new Promise((r) => { free = r; }); const h = await plainHive({ review: (rec) => (/broken/.test(rec.o.prompt) && !/look twice/.test(say(h)) && h.step("review").length === 1 ? `REPLY_TO_USER:\nA failed.\n\n${act({ action: "steer", workerId: "Bee B", kind: "followup", text: "look twice" })}` : "REPLY_TO_USER:\nFine."), bee: (n, o, rec) => (n === "A" ? { ok: false, error: "exit 1: broken" } : h.step("bee").filter((r) => r.bee === "B").indexOf(rec) === 0 ? wait.then(() => "first") : "second") });
    const turn = h.orch.handleMessage(h.tid, "go", { chatText: "go" }); await until(() => /Passed the new instructions on to "Bee B"/.test(say(h)), "the line in the chat", 20_000); free(); await turn;
    await until(() => h.runners.log.some((r) => /look twice/.test(r.o.prompt) && r.step !== "review"), "the run with the note");
  });
});

describe("8) what a waiting bee says", () => {
  test("a heavy task in front, and a bee of the same chat without the chat's name", async () => {
    const h = await makeHive({ run: script({}) }); const other = h.store.addThread({ title: "Planning", projectId: h.pid });
    h.store.upsertWorker({ id: "w_me", threadId: h.tid, name: "Me", status: "queued" }); h.store.upsertWorker({ id: "w_same", threadId: h.tid, name: "Neighbour", status: "working" }); h.store.upsertWorker({ id: "w_far", threadId: other.id, name: "Render", status: "working" });
    h.orch.activeWorkers.add("w_same"); assert.equal(h.orch.waitText({ guard: "protocol_normal" }, "w_me"), 'Normal runs one bee at a time: waiting for "Neighbour" to finish'); h.orch.activeWorkers.delete("w_same");
    h.orch.heavyWorkers.add("w_me"); h.orch.heavyWorkers.add("w_far"); assert.equal(h.orch.waitText({ guard: "singleHeavyTask", reason: "x" }, "w_me"), 'Only one heavy task runs at a time: waiting for "Render" in the chat "Planning" to finish');
    h.orch.heavyWorkers.delete("w_far"); assert.equal(h.orch.waitText({ guard: "singleHeavyTask", reason: "its own reason" }, "w_me"), "its own reason", "never itself"); h.orch.heavyWorkers.clear();
  });
});

describe("9) a named seat", { concurrency: 4 }, () => {
  const ORDER = { order: ["claude", "codex", "gemini"] }; const plan = (extra) => ({ plans: { UI: [T("A", extra), T("B")] } });
  test("a model without a provider blocks its task, with the reason", async () => {
    const h = await makeHive({ run: script(plan({ model: "codex-m" })), router: ORDER }); await h.go(); await h.finish();
    assert.deepEqual(h.of("worker").map((r) => r.task), ["B"]); assert.match(say(h), /"A" is blocked\. The Lead asked for a model with codex-m, but "model" only counts together with "provider"/);
  });
  test("a Lead may name Fable: it runs there and may write; a model of another seat is refused", async () => {
    const h = await makeHive({ run: script(plan({ provider: "fable" })), router: ORDER }); await h.go(); await h.finish(); const a = h.of("worker").filter((r) => r.task === "A"); assert.deepEqual(a.map((r) => [r.provider, r.o.readOnly === true]), [["fable", false]]);
    const no = await makeHive({ run: script(plan({ provider: "fable", model: "claude-m" })), router: ORDER }); await no.go(); await no.finish(); assert.equal(no.of("worker").some((r) => r.task === "A"), false); assert.match(say(no), /that seat only runs Fable/);
  });
  test("after a stall the next try stays on the named seat", async () => {
    let n = 0; const h = await makeHive({ run: script({ ...plan({ provider: "codex" }), worker: (o, rec) => (rec.task === "A" && n++ === 0 ? { ok: false, text: "", stalled: true, error: "stalled: no output for 10m" } : undefined) }), router: ORDER });
    await h.go(); await h.finish(); const a = h.of("worker").filter((r) => r.task === "A").map((r) => r.provider); assert.ok(a.length >= 2, a.join()); assert.deepEqual([...new Set(a)], ["codex"]);
  });
});

describe("10) the folders Git trusts in a Codex run", () => {
  const values = (env) => Array.from({ length: Number(env.GIT_CONFIG_COUNT || 0) }, (_, i) => env[`GIT_CONFIG_VALUE_${i}`]); const slash = (p) => p.replace(/\\/g, "/"); const of = (dir) => values(withSafeGitDirs({}, dir, { platform: "win32" }));
  test("a submodule trusts itself, not the project around it; a subfolder trusts its project's root", () => {
    const top = path.join(root, "top"); const sub = path.join(top, "libs", "mod"); const deep = path.join(top, "src", "deep"); for (const d of [path.join(top, ".git", "modules", "mod"), sub, deep]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(sub, ".git"), "gitdir: ../../.git/modules/mod\n"); assert.deepEqual(of(sub), [slash(sub)]); assert.deepEqual(of(deep), [slash(top)]);
  });
  test("a network folder is written the way Git reads it", (t) => {
    const net = "\\\\server\\share\\repo"; const real = fs.existsSync; t.mock.method(fs, "existsSync", (p) => (String(p).startsWith("\\\\server") ? [net, path.join(net, "src"), path.join(net, ".git")].includes(String(p)) : real(p))); t.mock.method(fs.realpathSync, "native", (p) => p); t.mock.method(fs, "statSync", () => { throw new Error("offline"); });
    assert.deepEqual(of(path.join(net, "src")), ["%(prefix)///server/share/repo"]);
  });
  test("the names Codex may filter out are put back, only ours, before the last argument", () => {
    const env = { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "http.extraheader", GIT_CONFIG_VALUE_0: "private", GIT_CONFIG_KEY_1: "safe.directory", GIT_CONFIG_VALUE_1: "C:/p", GIT_CONFIG_KEY_2: "safe.directory", MY_API_KEY: "private" };
    const a = withCodexGitKeys(["exec", "--json", "-"], env); assert.deepEqual(a, ["exec", "--json", "-c", 'shell_environment_policy.set.GIT_CONFIG_KEY_1="safe.directory"', "-"]); const plain = ["exec", "-"]; assert.equal(withCodexGitKeys(plain, { PATH: "x" }), plain);
  });
});
