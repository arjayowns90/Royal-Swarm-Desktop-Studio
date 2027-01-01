// v2.12.0: the stuck-loop card (WRK-29) in real Studio jobs. Offline: fake CLIs, real git repositories, a real SQLite database.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";

import { cleanUserQuestions } from "../server/orchestrator.mjs";
import { STUCK_LABELS } from "../server/stuck_loop.mjs";
import { QUOTA, T, closeAll, git, json, makeHive, script, until, write } from "./v2120_studio_rig.mjs";

after(closeAll);
const FAIL = { ok: false, error: "TypeError: cannot read x of undefined\n    at C:/tmp/a1/app.js:12" };

describe("v2.12.0 stuck loop", { concurrency: 4 }, () => {
  const twoTasks = { UI: [T("Bad"), T("Good"), T("After", { needs: ["Bad"] })] };
  const badWorker = (change) => (o, rec) => { if (rec.task === "Bad" && !/clearly different approach/.test(o.prompt)) { if (change) write(o.cwd, "ui/try.txt", change(rec)); return FAIL; } return undefined; };

  test("the same error and the same change twice skip try 3; everything else finishes; one card asks", async () => {
    const h = await makeHive({ run: script({ plans: twoTasks, worker: badWorker(() => "same\n") }) });
    await h.go(); const job = await h.finish();
    assert.equal(h.of("worker").filter((r) => r.task === "Bad").length, 2); assert.deepEqual(h.tasks().map((t) => t.status), ["failed", "done", "skipped"]);
    const [card, ...more] = h.cards(); assert.equal(more.length, 0);
    const q = card.meta.questions; assert.deepEqual(q.items[0].options, Object.values(STUCK_LABELS)); assert.match(q.items[0].question, /"Bad" failed twice with the same error and the same change/);
    assert.deepEqual(Object.keys(q.action).sort(), ["jobId", "kind", "stuckId"]); assert.equal(h.orch.hasPendingQuestions(h.tid), true);
    assert.match(h.of("lead_review")[0].o.prompt, /This task is stuck/);
    assert.equal(JSON.stringify(h.studio.summary(h.pid)).includes("tail"), false, "no raw output in the state"); assert.equal(job.stuck, undefined);
  });
  test("another change, or no change at all, keeps try 3 with High effort; the card comes when the tries are used up", async () => {
    let n = 0;
    for (const change of [() => `${++n}\n`, null]) {
      const h = await makeHive({ run: script({ plans: { UI: [T("Bad", { effort: "medium" }), T("Good")] }, worker: badWorker(change) }) });
      await h.go(); await h.finish(); const runs = h.of("worker").filter((r) => r.task === "Bad"); assert.equal(runs.length, 3); assert.equal(runs[2].o.effort, "high");
      assert.match(h.cards()[0].meta.questions.items[0].question, /failed 3 times/);
    }
  });
  test("Checkpointed: what try 1 left in the folder is not try 2's change, so try 3 with High effort still runs", async () => {
    for (const second of [null, "same\n", "other\n"]) {
      let n = 0; const text = (k) => (k === 1 ? "same\n" : k === 2 ? second : null);
      const h = await makeHive({ workspace: "in_place_checkpointed", run: script({ plans: { UI: [T("Bad", { effort: "medium" }), T("Good")] }, worker: (o, rec) => { if (rec.task !== "Bad") return undefined; const t = text(++n); if (t) write(o.cwd, "ui/try.txt", t); return FAIL; } }) });
      await h.go(); await h.finish(); const runs = h.of("worker").filter((r) => r.task === "Bad"); assert.equal(runs.length, 3, String(second)); assert.equal(runs[2].o.effort, "high"); assert.match(h.cards()[0].meta.questions.items[0].question, /failed 3 times/);
    }
  });
  test("a retry runs only the clicked task and what needs it: another failed task, its followers and other departments stay", async () => {
    const plan = [T("Bad1"), T("Bad2"), T("After1", { needs: ["Bad1"] }), T("Chain1", { needs: ["After1"] }), T("After2", { needs: ["Bad2"] }), T("Both", { needs: ["Bad1", "Bad2"] })];
    const h = await makeHive({ run: script({ to: ["UI", "Core"], plans: { UI: plan, Core: [T("Bad3"), T("After3", { needs: ["Bad3"] }), T("Fine")] }, worker: (o, rec) => (/^Bad/.test(rec.task) && !/clearly different approach/.test(o.prompt) ? { ok: false, error: `Error: ${rec.task} is broken` } : undefined) }) });
    await h.go(); const job = await h.finish(); const from = h.runners.log.length; const state = () => Object.fromEntries(h.tasks().map((t) => [JSON.parse(t.brief).name, t.status])); assert.equal(state().Chain1, "skipped");
    await h.click(h.cards().find((c) => /"Bad1"/.test(c.meta.questions.items[0].question)), STUCK_LABELS.retry); await h.studio.whenDone(job.id);
    const runs = h.runners.log.slice(from); assert.deepEqual(runs.filter((r) => r.kind === "worker").map((r) => r.task), ["Bad1", "After1", "Chain1"]); assert.equal(runs.some((r) => r.dept === "Core"), false);
    assert.deepEqual(state(), { Bad1: "done", Bad2: "failed", After1: "done", Chain1: "done", After2: "skipped", Both: "skipped", Bad3: "failed", After3: "skipped", Fine: "done" });
  });
  test("a check that only ends with exit code 1 is no proof of the same error", async () => {
    let round = 0;
    const h = await makeHive({ run: script({ worker: (o) => { write(o.cwd, "ui/bad.txt", `${++round}\n`); return "done"; }, over: { queen_review: () => `REPLY_TO_USER:\nFix it.\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "UI", brief: "Fix the check" }] })}` } }) });
    write(h.dir, "check.mjs", 'import fs from "node:fs";\nprocess.exit(fs.existsSync("ui/bad.txt") ? 1 : 0);\n'); await git(h.dir, "commit", "-aqm", "a silent check");
    await h.go(); const job = await h.finish(); assert.equal(job.waxSeal.status, "failed"); assert.equal(round, 2); assert.equal(h.spent().sealFailure.signature, ""); assert.equal(h.cards().length, 0);
  });
  test("the one automatic rework of a job stays used after Resume", async () => {
    let n = 0; let h = null;
    h = await makeHive({ run: script({ worker: (o) => { write(o.cwd, "ui/a.txt", `${++n}\n`); if (n === 2) h.store.setProtocol("wind_down"); return "done"; }, over: { queen_review: () => `REPLY_TO_USER:\nOnce more.\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "UI", brief: "Again" }] })}` } }) });
    await h.go(); const job = await h.finish("parked"); assert.equal(n, 2); assert.equal(h.spent().reworkRounds, 1); const plans = h.of("plan").length;
    h.store.setProtocol("full_tilt"); h.studio.resumeJob(job.id, { userInitiated: true }); await h.finish(); assert.equal(h.of("plan").length, plans, "no third round"); assert.equal(n, 2); assert.equal(h.of("queen_review").length, 2);
  });
  test("quota, a hang and the user's stop never open a card", async () => {
    for (const r of [{ ok: false, timedOut: true, error: "timed out" }, { ok: false, stalled: true, error: "stalled" }]) {
      const h = await makeHive({ run: script({ plans: { UI: [T("Bad"), T("Good")] }, worker: (o, rec) => (rec.task === "Bad" ? r : undefined) }) });
      await h.go(); await h.finish(); assert.equal(h.cards().length, 0, r.error);
    }
    const q = await makeHive({ run: script({ quota: (rec) => rec.kind === "worker" }) }); await q.go(); await q.finish("parked"); assert.equal(q.cards().length, 0); assert.ok(QUOTA.error);
    const s = await makeHive({ run: script({ worker: () => new Promise(() => {}) }) }); const j = await s.go(); await until(() => s.runners.live.size && s.of("worker").length, "the bee"); await s.studio.stopJob(j.id); await s.studio.whenDone(j.id); assert.equal(s.cards().length, 0);
  });
  test("Try a Different Approach: only the stuck task and what waited for it run, told what failed, on the same launch limit", async () => {
    const h = await makeHive({ run: script({ plans: twoTasks, worker: badWorker(() => "same\n") }) });
    await h.go(); const before = await h.finish(); const [card] = h.cards(); const from = h.runners.log.length;
    const r = await h.click(card, STUCK_LABELS.retry); assert.equal(r.sent, false); assert.equal(r.replyText, STUCK_LABELS.retry);
    await assert.rejects(h.click(card, STUCK_LABELS.retry), (e) => e.status === 409); // a second click
    await h.studio.whenDone(before.id); const job = h.studio.job(before.id); assert.equal(job.status, "ready", job.reason);
    const runs = h.runners.log.slice(from); assert.deepEqual(runs.filter((x) => x.kind === "worker").map((x) => x.task), ["Bad", "After"]); assert.equal(runs.filter((x) => x.kind === "plan").length, 0);
    assert.match(runs.find((x) => x.task === "Bad").o.prompt, /clearly different approach[\s\S]*TypeError: cannot read x/);
    assert.deepEqual(h.tasks().map((t) => t.status), ["done", "done", "done"]); assert.equal(job.launchesMax, before.launchesMax); assert.ok(job.launchesUsed > before.launchesUsed);
    assert.equal(h.messages().some((m) => m.role === "user" && m.text.includes(STUCK_LABELS.retry)), false, "the click is no chat text"); assert.equal(h.cards().length, 1);
  });
  test("the card runs once, only by its own buttons, and cannot be changed; Leave It and Dismiss start nothing", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("Bad"), T("Good")] }, worker: badWorker(() => "same\n") }) });
    await h.go(); const job = await h.finish(); const [card] = h.cards(); const n = h.runners.log.length; const ask = (o) => h.orch.respondQuestions(h.tid, card.id, o);
    await assert.rejects(ask({ answers: [{ selected: ["rm -rf"] }] }), (e) => e.status === 400); await assert.rejects(ask({ answers: [{ other: "do it" }] }), (e) => e.status === 400);
    await assert.rejects(ask({ answers: [{ selected: [STUCK_LABELS.retry] }], change: true }), (e) => e.status === 409); await assert.rejects(ask({ answers: [{ selected: [STUCK_LABELS.retry], other: "and more" }] }), (e) => e.status === 400);
    await assert.rejects(h.studio.stuckAction(job.id, card.meta.questions.action.stuckId, "retry"), (e) => e.status === 403);
    assert.equal(h.cards()[0].meta.questions.status, "pending");
    const r = await ask({ dismiss: true }); assert.equal(r.action, "leave"); assert.equal(h.orch.hasPendingQuestions(h.tid), false); assert.equal(h.runners.log.length, n);
    await assert.rejects(ask({ answers: [{ selected: [STUCK_LABELS.retry] }], change: true }), (e) => e.status === 409);
    await assert.rejects(h.studio.stuckAction(job.id, card.meta.questions.action.stuckId, "retry", { userInitiated: true }), (e) => e.code === "settled");
    assert.equal(h.orch.latestSettledChoiceCard(h.tid), null, "it never becomes a card that can be changed");
  });
  test("a refused click leaves the card open; two clicks at once run it once; a used-up launch limit is not refilled", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("Bad"), T("Good")] }, worker: badWorker(() => "same\n") }) });
    await h.go(); const job = await h.finish(); const [card] = h.cards();
    h.store.setProtocol("wind_down"); await assert.rejects(h.click(card, STUCK_LABELS.retry), /Normal or Full Tilt/); assert.equal(h.cards()[0].meta.questions.status, "pending"); h.store.setProtocol("full_tilt");
    const row = h.rows().getJob(job.id); h.rows().updateJob(job.id, { spent: { ...row.spent, launches: 24 } });
    await assert.rejects(h.click(card, STUCK_LABELS.retry), /all of its AI launches/); await assert.rejects(h.click(card, STUCK_LABELS.investigate), /all of its AI launches/);
    h.rows().updateJob(job.id, { spent: row.spent });
    const two = await Promise.allSettled([h.click(card, STUCK_LABELS.investigate), h.click(card, STUCK_LABELS.investigate)]); assert.deepEqual(two.map((x) => x.status), ["fulfilled", "rejected"]);
    await until(() => h.cards().length === 2, "the second card"); assert.equal(h.of("investigate").length, 1);
  });
  test("Fresh-Eyes Investigator: read-only, sees the failure and the request but no diagnosis, then the user is asked again without it", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("Bad"), T("Good")] }, worker: badWorker(() => "same\n"), over: { lead_review: () => json("DEPT_REPORT", { status: "done", summary: "LEAD_DIAGNOSIS it is the cache" }) } }) });
    await h.go(); const job = await h.finish(); await h.click(h.cards()[0], STUCK_LABELS.investigate);
    const next = await until(() => h.cards()[1], "the second card"); const { o, provider } = h.of("investigate")[0];
    assert.equal(o.readOnly, true); assert.match(o.prompt, /TypeError: cannot read x/); assert.match(o.prompt, /<<<USER_DIRECTIVE/); assert.doesNotMatch(o.prompt, /LEAD_DIAGNOSIS|is finished/); assert.notEqual(provider, h.of("worker")[0].provider);
    assert.equal(h.studio.job(job.id).launchesUsed, job.launchesUsed + 1); assert.ok(h.messages().some((m) => /real cause is ui\/view\.txt:2/.test(m.text)));
    assert.deepEqual(next.meta.questions.items[0].options, [STUCK_LABELS.council, STUCK_LABELS.retry, STUCK_LABELS.leave]);
    await h.click(next, STUCK_LABELS.retry); await h.studio.whenDone(job.id); assert.match(h.of("worker").at(-1).o.prompt, /investigator found[\s\S]*ui\/view\.txt:2/);
  });
  test("the same Wax Seal failure after the rework: no third round, one card; a Merge or Keep closes it", async () => {
    let round = 0;
    const h = await makeHive({ run: script({ worker: (o) => { write(o.cwd, "ui/bad.txt", `${++round}\n`); return "done"; }, over: { queen_review: () => `REPLY_TO_USER:\nFix it.\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "UI", brief: "Fix the check" }] })}` } }) });
    await h.go(); const job = await h.finish(); assert.equal(round, 2); assert.equal(job.waxSeal.status, "failed");
    const f = h.spent().sealFailure; assert.equal(f.check, "test"); assert.match(f.tail, /AssertionError: expected 1 to equal 2/); assert.match(f.signature, /^[0-9a-f]{16}$/);
    assert.equal(JSON.stringify(h.studio.summary(h.pid)).includes("AssertionError"), false); assert.match(h.cards()[0].meta.questions.items[0].question, /check "test" fails again with the same error after the rework/);
    await h.studio.acceptJob(job.id, "keep"); assert.equal(h.cards()[0].meta.questions.status, "dismissed"); assert.equal(h.orch.hasPendingQuestions(h.tid), false);
  });
  test("the same Wax Seal failure as in the project's previous job stops the automatic rework; another failure does not", async () => {
    const h = await makeHive({ protocol: "normal", run: script({ worker: (o) => { write(o.cwd, "ui/bad.txt", "x\n"); return "done"; } }) });
    await h.go(); const first = await h.finish(); assert.equal(h.cards().length, 0, "once is no loop"); await h.studio.acceptJob(first.id, "keep");
    await h.orch.handleMessage(h.tid, "again"); const j = await until(() => h.studio.jobs(h.pid).find((x) => x.id !== first.id), "the next job"); await h.studio.whenDone(j.id);
    assert.match(h.cards()[0].meta.questions.items[0].question, /same error as in the last job/);
    await h.click(h.cards()[0], STUCK_LABELS.retry); await h.studio.whenDone(j.id); assert.match(h.of("plan").at(-1).o.prompt, /Fix this: test[\s\S]*AssertionError/); assert.equal(h.studio.job(j.id).status, "ready");
  });
  test("a failed job: the retry starts a follow-up job that carries what failed", async () => {
    let fixed = false;
    const h = await makeHive({ run: script({ plans: { UI: [T("Bad")] }, worker: (o) => { if (!fixed) return FAIL; write(o.cwd, "ui/ok.txt", "x\n"); return "done"; }, over: { lead_review: (o) => (fixed ? undefined : json("DEPT_REPORT", { status: "blocked", summary: "It failed" })) } }) });
    await h.go(); const old = await h.finish("failed"); fixed = true; await h.click(h.cards()[0], STUCK_LABELS.retry);
    const job = await until(() => h.studio.jobs(h.pid).find((x) => x.id !== old.id), "the follow-up"); await h.studio.whenDone(job.id); assert.equal(h.studio.job(job.id).status, "ready");
    assert.match(h.of("plan").at(-1).o.prompt, /Bad[\s\S]*clearly different approach[\s\S]*TypeError/); assert.match(h.of("plan").at(-1).o.prompt, /USER_DIRECTIVE[^\n]*\ngo\n/);
  });
});

test("a Queen's own question can never carry a server action", () => {
  const [q] = cleanUserQuestions([{ question: "Go?", options: ["Yes", "No"], action: { kind: "studio_stuck", jobId: "j", stuckId: "s" } }]);
  assert.equal(q.action, undefined);
});

describe("v1.3.1 (DAT-23): Studio hides the stored keys of the user, also when a hidden sign splits them", () => {
  const OWN = "My-Stored_Value.9981-zzTop"; const split = `${OWN.slice(0, 12)}\u200B${OWN.slice(12)}`; const orchOptions = { scrub: (s) => String(s ?? "").replaceAll(OWN, "[redacted]") };
  const clean = (text, why) => { assert.ok(!text.includes(OWN) && !text.includes(OWN.slice(12)), `${why}: ${text.slice(0, 1500)}`); };
  test("the return of a bee: what the Lead reads and what is saved", async () => {
    const h = await makeHive({ depts: ["UI"], orchOptions, run: script({ worker: (o) => { write(o.cwd, "ui/new.txt", "x\n"); return `Did it with ${split}\nProof: ran ${split}\nStill open: ${split}`; } }) });
    await h.go(); await h.finish();
    const review = h.of("lead_review")[0].o.prompt; assert.match(review, /Proof \(worker says\): ran \[redacted\]/); assert.match(review, /Did it with \[redacted\]/); clean(review, "the Lead's prompt"); clean(JSON.stringify(h.tasks()), "the saved tasks");
  });
  test("a bee that fails: its summary, its tries and the stuck card", async () => {
    const h = await makeHive({ depts: ["UI"], orchOptions, run: script({ worker: () => ({ ok: false, error: `Error: login with ${split} was refused` }) }) });
    await h.go(); const j = await h.job(); await h.studio.whenDone(j.id);
    const saved = JSON.stringify([h.tasks(), h.spent().stuck]); assert.match(saved, /login with \[redacted\] was refused/); clean(saved, "the saved tasks and the stuck card");
  });
  test("a bee that asks a BLOCKED question: its saved summary and return hide split stored keys", async () => {
    const h = await makeHive({ depts: ["UI"], orchOptions, run: script({ worker: () => ({ ok: false, blockedByWorker: true, reason: `Which key replaces ${split}?`, text: `Tried it\nBLOCKED: Which key replaces ${split}?` }) }) });
    await h.go(); const j = await h.job(); await h.studio.whenDone(j.id);
    const saved = JSON.stringify(h.tasks()); assert.match(saved, /Which key replaces \[redacted\]\?/); clean(saved, "the blocked question summary and return");
  });
});
