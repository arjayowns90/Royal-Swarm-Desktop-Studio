// v2.12.2 (HST-18, HST-19, WRK-13, WRK-32): a named seat, an honest retry and an order to stop. Fake CLIs, real git and SQLite.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { detectStopOrder } from "../server/chat_protocol.mjs";
import { MESSAGE_QUEUE_MAX } from "../server/orchestrator.mjs";
import { permissionCardHtml } from "../web/render_utils.js";
import { T, closeAll, json, makeHive, script, until } from "./v2120_studio_rig.mjs";

after(closeAll);
const say = (h) => h.messages().filter((m) => m.role === "system").map((m) => m.text).join("\n");
const workers = (h) => h.of("worker").map((r) => r.provider);
const plan = (extra) => ({ UI: [T("A", extra)] });
const ORDER = { order: ["claude", "codex", "gemini"] };
const HOLD = { over: { worker: () => new Promise(() => {}) } };

describe("C) a seat the Lead names", { concurrency: 4 }, () => {
  for (const taskType of ["code", "audit"]) test(`is used for ${taskType}, not the first free seat`, async () => {
    const h = await makeHive({ run: script({ plans: plan({ taskType, provider: "codex" }) }), router: ORDER });
    await h.go(); await h.finish(); assert.deepEqual(workers(h), ["codex"]); assert.equal(h.of("worker")[0].o.readOnly, taskType === "audit");
  });
  test("the named model runs, and a model of another seat blocks the task", async () => {
    const ok = await makeHive({ run: script({ plans: plan({ provider: "codex", model: "codex-m" }) }), router: ORDER });
    await ok.go(); await ok.finish(); assert.equal(ok.of("worker")[0].o.model, "codex-m");
    const no = await makeHive({ run: script({ plans: { UI: [T("A", { provider: "codex", model: "claude-opus-5-6" }), T("B")] } }), router: ORDER });
    await no.go(); await no.finish(); assert.equal(no.of("worker").some((r) => r.task === "A"), false); assert.match(say(no), /"A" is blocked\. The Lead asked for codex with claude-opus-5-6/);
  });
  for (const taskType of ["code", "audit"]) test(`on SAVE (${taskType}): only that task is blocked, with the reason, and nobody steps in`, async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("A", { taskType, provider: "codex" }), T("B")] } }), router: { ...ORDER, priorities: { codex: "save" } } });
    await h.go(); await h.finish();
    assert.deepEqual(h.of("worker").map((r) => [r.task, r.provider]), [["B", "claude"]]); assert.deepEqual(h.tasks().map((t) => t.status), ["blocked", "done"]);
    assert.match(say(h), /"A" is blocked\. The Lead asked for codex, but it is on SAVE\. No other seat took over\./);
  });
  test("out of quota while it works: blocked, not moved", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("A", { provider: "codex" }), T("B")] }, quota: (r) => r.kind === "worker" && r.provider === "codex" }), router: ORDER });
    await h.go(); await h.finish(); assert.equal(h.of("worker").some((r) => r.task === "A" && r.provider !== "codex"), false); assert.match(say(h), /asked for codex, but it is out of quota right now/);
  });
  test("a seat without a read-only mode never gets read-only work; an unknown seat is named", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("A", { taskType: "audit", provider: "gemini" }), T("B", { provider: "nobody" }), T("C")] } }), router: ORDER });
    const st = await h.orch.routerState(); const real = h.orch.routerState.bind(h.orch); assert.ok(st.providers.gemini);
    h.orch.routerState = async (...a) => { const s = await real(...a); s.providers = { ...s.providers, gemini: { ...s.providers.gemini, noReadOnly: true } }; return s; };
    await h.go(); await h.finish(); assert.deepEqual(h.of("worker").map((r) => r.task), ["C"]); assert.match(say(h), /gemini, but it has no read-only mode/); assert.match(say(h), /asked for nobody, but/);
  });
  test("no choice, or \"auto\": the Scout slot and the drag order decide as before", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("A", { provider: "auto" }), T("B", { taskType: "audit" })] } }), router: { order: ["codex", "claude"] } });
    await h.go(); await h.finish(); const by = Object.fromEntries(h.of("worker").map((r) => [r.task, r.provider])); assert.deepEqual(by, { A: "codex", B: "claude" });
  });
  test("the Lead reads the syntax, the free seats and the ones on SAVE", async () => {
    const h = await makeHive({ run: script({}), router: { ...ORDER, priorities: { gemini: "save" } } }); await h.go(); await h.finish();
    const p = h.of("plan")[0].o.prompt; assert.match(p, /"provider": "<optional seat id>", "model": "<optional model id of that seat>"/); assert.match(p, /Free now: "claude" \(/); assert.match(p, /do not name them: [^.]*gemini \(on SAVE\)/); assert.doesNotMatch(/"claude" \([^)]*\)/.exec(p)[0], /fable/i);
  });
  test("a seat named for a picture is answered in the chat", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("Art", { taskType: "image_gen", provider: "codex" }), T("B")] } }), router: ORDER });
    await h.go(); await until(() => /does not count for pictures/.test(say(h)), "the notice"); const j = await h.job(); await h.studio.whenDone(j.id);
    assert.equal(say(h).match(/does not count for pictures/g).length, 1); assert.match(say(h), /not to codex/);
  });
  test("plain Queen bees: a named seat counts for an audit; another seat is shown with its reason", async () => {
    const h = await makeHive({ run: script({}), router: ORDER });
    assert.equal((await h.orch.resolveWorker({ task: "x", taskType: "audit", readOnly: true, provider: "codex" })).providerId, "codex");
    const s = await makeHive({ run: script({}), router: { ...ORDER, priorities: { codex: "save" } } });
    const r = await s.orch.resolveWorker({ task: "x", taskType: "code", provider: "codex" }); assert.equal(r.providerId, "claude"); assert.match(r.seatNote, /codex was asked for \(on SAVE\), so claude took it/);
  });
});

describe("C) a waiting bee says what it waits for", () => {
  test("Normal: the bee in front and its chat are named on the bee and on the department", async () => {
    const h = await makeHive({ run: script({}), protocol: "normal" });
    const other = h.store.addThread({ title: "Planning", projectId: h.pid }); h.store.upsertWorker({ id: "w_front", threadId: other.id, name: "Council", status: "working" }); h.orch.activeWorkers.add("w_front");
    assert.equal(h.orch.waitText({ guard: "protocol_normal", reason: "x" }, "w_me"), 'Normal runs one bee at a time: waiting for "Council" in the chat "Planning" to finish');
    assert.equal(h.orch.waitText({ guard: "other", reason: "its own reason" }), "its own reason");
    await h.go();
    const dept = await until(() => h.studio.summary(h.pid).departments.find((d) => d.waitingFor), "the reason on the department"); assert.match(dept.waitingFor, /"Council" in the chat "Planning"/);
    h.orch.activeWorkers.delete("w_front"); h.store.upsertWorker({ id: "w_front", status: "done" }); h.orch.wakeGuardWaiters(); await h.finish();
    assert.equal(h.studio.summary(h.pid).departments.some((d) => d.waitingFor), false, "gone when it runs");
  });
});

describe("D) a retry is only offered when it can run", { concurrency: 4 }, () => {
  const again = (dept = "UI") => ({ over: { queen_review: () => `REPLY_TO_USER:\nMore is needed.\n\n${json("DEPT_DISPATCH", { departments: [{ dept, brief: "Do the rest" }] })}` } });
  test("Normal: she is told that none can run and why; work she asks for anyway is named in the chat", async () => {
    const h = await makeHive({ run: script(again()), protocol: "normal" }); await h.go(); await h.finish();
    const [review] = h.of("queen_review"); assert.match(review.o.prompt, /No retry can start from this review: automatic retries only run in Full Tilt, and the app is in Normal\. Do not append DEPT_DISPATCH, and never say or promise/); assert.doesNotMatch(review.o.prompt, /append one DEPT_DISPATCH/);
    assert.equal(h.of("plan").length, 1); assert.match(say(h), /asked for more work \(UI\), but it was not started: automatic retries only run in Full Tilt.*Merge or keep this job first/);
  });
  test("Full Tilt: offered once; the second review says it is used up and the drop is named", async () => {
    const h = await makeHive({ run: script(again()) }); await h.go(); await h.finish();
    const [a, b] = h.of("queen_review"); assert.equal(h.of("queen_review").length, 2); assert.match(a.o.prompt, /append one DEPT_DISPATCH section with only the missing work/); assert.match(b.o.prompt, /No retry can start from this review: the one automatic retry of this job is used up/);
    assert.equal(h.of("plan").length, 2); assert.match(say(h), /not started: the one automatic retry of this job is used up/); assert.equal(h.spent().reworkRounds, 1);
  });
  test("the protocol changed during the review: dropped with a notice, not in silence", async () => {
    let h; h = await makeHive({ run: script({ over: { queen_review: (...x) => { h.store.setProtocol("normal"); return again().over.queen_review(...x); } } }) });
    await h.go(); await h.finish(); assert.equal(h.of("plan").length, 1); assert.match(say(h), /not started: automatic retries only run in Full Tilt/);
  });
  test("an unknown department and an unreadable section are named, and no round is used up", async () => {
    const h = await makeHive({ run: script(again("Nowhere")) }); await h.go(); await h.finish(); assert.match(say(h), /department that does not exist \(Nowhere\)/); assert.equal(h.spent().reworkRounds || 0, 0); assert.equal(h.of("queen_review").length, 1);
    const bad = await makeHive({ run: script({ over: { queen_review: () => "REPLY_TO_USER:\nMore.\n\nDEPT_DISPATCH:\n```json\n{\"departments\": [oops\n```" } }) }); await bad.go(); await bad.finish(); assert.match(say(bad), /could not be read/);
  });
  test("a job that needs nothing more says nothing about a retry", async () => { const h = await makeHive({ run: script({}) }); await h.go(); await h.finish(); assert.doesNotMatch(say(h), /not started|asked for more/); });
});

describe("E) stop everything", { concurrency: 4 }, () => {
  test("what is an order and what is not", () => {
    for (const t of ["stop everything", "Stop all bees", "STOP ALL BEES NOW!!", "wait, stop everything", "please stop all of the workers right now", "stop everything. Then tell me what was done", "no stop all bees now", "wait stop everything"]) assert.ok(detectStopOrder(t), t);
    for (const t of ["stop everything from flickering", "should I stop everything?", "why did you stop everything?", "can you make it stop all animations", "don't stop everything", "`stop everything`", "```\nstop everything\n```", "> stop everything", 'the log says "stop everything"', "stop everything but the docs bee", "stop everything when the tests fail", "how do I stop all bees?", "add a button that says stop everything", "no stop everything from flickering", "wait did it stop everything", "stop everything button is broken", "Fix this:\nstop everything\ndoes not work", "stop all tasks that touch CSS", ""]) assert.equal(detectStopOrder(t), null, t);
  });
  const typed = (h, text, o = {}, tid = h.tid) => h.orch.submitMessage(tid, { text, options: { chatText: text, ...o } });
  test("typed while the job runs: the job, its queued tasks and the bees end; another chat goes on", async () => {
    const h = await makeHive({ run: script({ to: ["UI", "Core"], plans: { UI: [T("A"), T("B", { needs: ["A"] })] }, ...HOLD }) });
    const other = h.store.addThread({ title: "Other", projectId: h.pid }); h.store.upsertWorker({ id: "w_other", threadId: other.id, name: "Other bee", status: "working" });
    const { id } = await h.go(); await until(() => h.of("worker").length >= 1, "a worker");
    const r = await typed(h, "stop everything"); assert.equal(r.queued, false); await r.stopping; await h.studio.whenDone(id); await until(() => /Stopped by you/.test(say(h)), "the notice", 10_000);
    assert.equal(h.studio.job(id).status, "stopped"); assert.ok(h.tasks().every((t) => t.status === "cancelled"), JSON.stringify(h.tasks().map((t) => t.status)));
    assert.match(say(h), /Stopped by you\. The Studio job and its waiting tasks ended too/); assert.equal(h.runners.live.size, 0); assert.equal(h.store.getWorker("w_other").status, "working"); assert.equal(h.store.getProtocol(), "full_tilt", "never END NOW");
  });
  test("a full message queue does not refuse the order, and what waits in it stays held", async () => {
    const h = await makeHive({ run: script(HOLD) }); await h.go(); await until(() => h.of("worker").length, "a worker"); const j = await h.job();
    h.orch.messageQueues.set(h.tid, Array.from({ length: MESSAGE_QUEUE_MAX }, (_, i) => h.orch.newQueueItem({ text: `m${i}`, prompt: `m${i}`, meta: {}, options: {} })));
    assert.throws(() => h.orch.submitMessage(h.tid, { text: "one more" }), /queued messages per thread/);
    const r = typed(h, "stop everything"); assert.ok(r.stopping); await r.stopping; await h.studio.whenDone(j.id);
    assert.equal(h.studio.job(j.id).status, "stopped"); assert.equal(h.orch.messageQueues.get(h.tid).length, MESSAGE_QUEUE_MAX); assert.equal(h.orch.isQueueHeld(h.tid), true);
  });
  test("an old card without a target, clicked while Full Tilt already runs, never claims a switch to Normal", async () => {
    const h = await makeHive({ run: script({}) }); h.store.setProtocol("end_now"); h.orch.offerPermissions(h.tid, [{ kind: "switch_protocol", label: "Switch END NOW back so the planned bees can start" }]);
    const card = () => h.messages().find((m) => m.meta?.permission); assert.ok(card()); assert.match(permissionCardHtml(card()), /Switch to Normal/);
    h.store.setProtocol("full_tilt"); await h.orch.respondPermission(h.tid, card().id, "always"); assert.equal(h.store.getProtocol(), "full_tilt"); assert.match(permissionCardHtml(card()), /Switched to Full Tilt/);
  });
  test("a schedule, a plan run, a question and text without typed words stop nothing", async () => {
    const h = await makeHive({ run: script(HOLD) }); const { id } = await h.go(); await until(() => h.of("worker").length, "a worker");
    for (const o of [{ scheduled: true }, { autonomous: true }, { planRun: true }, { chatText: undefined }]) assert.equal(h.orch.typedStopOrder({ chatText: "stop everything", ...o }), null, JSON.stringify(o));
    assert.equal(h.orch.typedStopOrder({ chatText: "stop everything from flickering" }), null); assert.ok(h.orch.typedStopOrder({ chatText: "stop everything" })); assert.equal(h.studio.job(id).status, "working");
  });
  test("nothing runs: it says so and starts nothing", async () => { const h = await makeHive({ run: script({}) }); await h.orch.handleMessage(h.tid, "stop everything", { chatText: "stop everything" }); assert.match(say(h), /Nothing was running in this chat/); assert.equal(h.runners.log.length, 0); });
  test("a stop that fails is never called stopped", async () => {
    const h = await makeHive({ run: script(HOLD) }); await h.go(); await until(() => h.of("worker").length, "a worker"); const real = h.orch.stopWorker.bind(h.orch); h.orch.stopWorker = async () => ({ ok: false, error: "it did not end" });
    const live = h.studio.liveJobOf; h.studio.liveJobOf = () => null; h.store.upsertWorker({ id: "w_stuck", threadId: h.tid, name: "Stuck", status: "working" });
    const r = await h.orch.stopThread(h.tid); assert.equal(r.ok, false); assert.match(say(h), /Not everything stopped\. Still running: .*it did not end/); assert.doesNotMatch(say(h), /Stopped by you/); h.orch.stopWorker = real; h.studio.liveJobOf = live;
  });
  const act = (a) => json("WORKER_ACTIONS", [a]);
  test("her stop of the open job works from an ordinary turn, and she is told its id", async () => {
    let id = null; const h = await makeHive({ run: script({ over: { worker: HOLD.over.worker, queen: () => (id ? `REPLY_TO_USER:\nStopping it.\n\n${act({ action: "stop", workerId: id })}` : undefined) } }) });
    id = (await h.go()).id; await until(() => h.of("worker").length, "a worker"); await h.orch.handleMessage(h.tid, "end that job please", { chatText: "end that job please" }); await h.studio.whenDone(id);
    assert.match(h.of("queen").at(-1).o.prompt, new RegExp(`"action": "stop", "workerId": "${id}"`)); assert.equal(h.studio.job(id).status, "stopped"); assert.match(say(h), /Stopped the Studio job/);
  });
  test("her stop of a queued bee works in an ordinary turn (it was dropped before)", async () => {
    let on = false; const h = await makeHive({ run: script({ over: { queen: () => (on ? `REPLY_TO_USER:\nOk.\n\n${act({ action: "stop", workerId: "w_wait" })}` : undefined) } }) });
    on = true; h.store.upsertWorker({ id: "w_wait", threadId: h.tid, name: "Waiting bee", status: "queued" }); h.orch.queuedIds.add("w_wait");
    await h.orch.handleMessage(h.tid, "drop the waiting one", { chatText: "drop the waiting one" }); const bee = h.store.getWorker("w_wait"); assert.deepEqual([bee.status, bee.stoppedByUser], ["blocked", true], "a cancelled bee never starts"); assert.equal(h.orch.queuedIds.has("w_wait") && !h.orch.cancelledIds.has("w_wait"), false); assert.match(say(h), /Cancelled "Waiting bee" before it started/);
  });
  test("a bee or job of another chat is refused, and outside a user turn queued messages and files are not hers", async () => {
    const h = await makeHive({ run: script({}) }); const other = h.store.addThread({ title: "Other", projectId: h.pid }); h.store.upsertWorker({ id: "w_o", threadId: other.id, name: "O", status: "working" });
    const r = await h.orch.executeWorkerActions(h.tid, [{ action: "stop", workerId: "w_o" }, { action: "stop", workerId: "job_nope" }]); assert.deepEqual(r.map((x) => x.ok), [false, false]); assert.equal(h.store.getWorker("w_o").status, "working");
    const no = await h.orch.executeWorkerActions(h.tid, [{ action: "cancel_queued", queueId: "all" }, { action: "undo_checkpoint", checkpointId: "latest" }], { fromUser: false }); for (const x of no) assert.match(x.error, /only a message from you/);
  });
});
