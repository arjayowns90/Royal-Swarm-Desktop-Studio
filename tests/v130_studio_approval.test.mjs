// v1.3.0 (HST-32): what the click on a Studio plan card counts for, in Request Review and elsewhere: the files, the departments and the permission
// the card showed, for the start, each bee, a later round, Try Again and Resume. Offline: fake CLIs, real Git, real SQLite.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";

import * as APPROVAL from "../server/studio_approval.mjs";
import { closeAll, has, json, makeHive, script, until, write } from "./v2120_studio_rig.mjs";

after(closeAll);

// ==================================================================================================== Request Review chats
describe("a Studio job the user approved in a Request Review chat", { concurrency: 3 }, () => { // every test has a hive of its own
  const approved = async (o = {}) => {
    const h = await makeHive({ run: script(o) }); h.store.updateThread(h.tid, { permissionMode: "review" });
    await h.orch.handleMessage(h.tid, "go"); const card = h.store.getThread(h.tid).pendingApproval; assert.ok(card, "the plan waits for the click"); assert.equal(h.of("worker").length, 0);
    return { h, yes: () => h.orch.decide(h.tid, "approve", card.id) };
  };
  test("its bees start, and the files are written", async () => {
    const { h, yes } = await approved(); await yes(); const job = await h.finish();
    assert.equal(job.spent?.planApproved ?? h.spent(job.id).planApproved, true); assert.ok(h.of("worker").length >= 1); assert.ok(h.tasks().every((t) => t.status === "done"), JSON.stringify(h.tasks().map((t) => [t.status, t.summary])));
  });
  test("Read-Only, chosen after the click, still stops them", async () => {
    let h = null; const a = await approved({ over: { plan: () => { h.store.updateThread(h.tid, { permissionMode: "readonly" }); } } }); h = a.h; await a.yes(); const job = await h.job(); await h.studio.whenDone(job.id); assert.equal(h.of("worker").length, 0);
  });
  test("a job that nobody approved stays blocked when the chat is switched to Request Review", async () => {
    let h = null; h = await makeHive({ run: script({ over: { plan: () => { h.store.updateThread(h.tid, { permissionMode: "review" }); } } }) }); const job = await h.go(); await h.studio.whenDone(job.id); assert.equal(h.of("worker").length, 0); assert.equal(h.spent(job.id).planApproved, undefined);
  });
});

// ==================================================================================================== what an approval counts for
describe("an approval counts for exactly what the user saw: files, departments and permission (HST-32)", { concurrency: 3 }, () => {
  const DOC = "docs/plan.md"; const WISH = { dept: "UI", brief: "Update the plan", sharedFiles: [DOC] }; const RETRY = "Try a Different Approach";
  const wait = async (o = {}, mode = "review") => { const h = await makeHive({ run: script(o) }); if (mode) h.store.setPermission(h.tid, mode); await h.orch.handleMessage(h.tid, "go"); const plan = () => h.store.getThread(h.tid).pendingApproval; assert.ok(plan(), "the plan waits for the click"); return { h, plan, yes: () => h.orch.decide(h.tid, "approve", plan().id) }; };
  const said = (h, re) => assert.ok(h.messages().some((m) => m.role === "system" && re.test(m.text)), `${re}: ${h.messages().map((m) => m.text).join("\n")}`);
  /** What each bee that ran was allowed to change. */
  const allowed = (h) => h.of("worker").map((r) => /Files you may change: (.*?)\. A change anywhere else/.exec(r.o.prompt)?.[1]);
  const own = (h, name, owns) => h.rows().updateDepartment(h.ids[name], { owns });
  for (const [what, o, mode, change] of [
    ["the folders of a department", {}, "review", (h) => own(h, "UI", ["ui", "assets"])],
    ["the folders, for shared files", { to: [WISH] }, "turbo", (h) => own(h, "UI", ["ui", "assets"])],
    ["the mode of the chat", { to: [WISH] }, "turbo", (h) => h.store.setPermission(h.tid, "review")],
    ["the mode, there and back", {}, "review", (h) => { h.store.setPermission(h.tid, "turbo"); h.store.setPermission(h.tid, "review"); }],
    ["the default mode this chat follows, there and back", { to: [WISH] }, null, (h) => { h.store.setSafety({ defaultPermissionMode: "review" }); h.store.updateSettings({ safety: { defaultPermissionMode: "turbo" } }); }],
    ["a plan saved without what it was for", {}, "review", (h) => { const t = h.store.getThread(h.tid); const { approval, ...studio } = t.pendingApproval.studio; assert.ok(approval); h.store.updateThread(h.tid, { pendingApproval: { ...t.pendingApproval, studio } }); }],
  ]) test(`changed while the card waited (${what}): a new card asks again, and the new click counts`, async () => {
    const { h, plan, yes } = await wait({ ...o, worker: (x) => { if (o.to) { write(x.cwd, DOC, "new\n"); return "done"; } return undefined; } }, mode); const first = plan(); change(h); const r = await yes();
    assert.equal(h.studio.jobs(h.pid).length, 0, `${what}: nothing started`); assert.equal(r.reason, "approval_stale", what); assert.ok(plan() && plan().id !== first.id, `${what}: a new card`); assert.ok(!h.messages().some((m) => m.text === "Plan approved."), what); said(h, /was not started/);
    await yes(); await h.finish(); assert.ok(h.of("worker").length >= 1, `${what}: the new click counts`); assert.equal(h.store.getThread(h.tid).pendingApproval, null);
  });
  test("a file that got an owner meanwhile is refused by name, and no card comes back", async () => {
    const { h, plan, yes } = await wait({ to: [WISH] }, "turbo"); h.rows().updateDepartment(h.ids.Core, { owns: ["core", "docs"] }); await yes(); assert.equal(h.studio.jobs(h.pid).length, 0); assert.equal(plan(), null); said(h, /docs\/plan\.md" belongs to Core/);
  });
  test("nothing changed: one click is enough, and a change of something else does not matter", async () => {
    const { h, yes } = await wait({ to: [WISH], worker: (o) => { write(o.cwd, DOC, "new\n"); return "done"; } }); h.rows().updateDepartment(h.ids.Core, { owns: ["core", "more"] }); h.store.setPermission(h.tid, "review"); h.store.updateSettings({ safety: { maxParallelWorkers: 5 } }); h.store.setSafety({ defaultPermissionMode: "readonly" });
    await yes(); const j = await h.finish(); assert.deepEqual(h.spent(j.id).approval.files, [DOC]); assert.deepEqual(allowed(h), [DOC]);
  });
  test("the start looks itself: a list that is not the one on the card starts nothing", async () => {
    const h = await makeHive({ run: script() }); const project = h.store.getProject(h.pid); const entries = [{ needs: [], ...WISH }]; const start = (approval) => h.studio.start({ threadId: h.tid, project, entries, directiveText: "x", approval }); const good = h.studio.approvalScope(project, h.tid, entries);
    assert.equal(start(undefined).code, "shared_approval_needed"); assert.equal(start(true).code, "approval_stale"); for (const bad of [{ files: [DOC, "docs/b.md"] }, { files: [] }, { depts: [] }, { permission: "turbo" }]) assert.equal(start({ ...good, ...bad }).code, "approval_stale", JSON.stringify(bad)); assert.equal(h.studio.jobs(h.pid).length, 0);
  });
  const stuck = async (o = {}) => {
    let good = false; const a = await wait({ to: [WISH], worker: (x) => { if (!good) return { ok: false, text: "", error: "AssertionError: expected 1 to equal 2" }; write(x.cwd, DOC, "new\n"); return "done"; } }, o.mode || "turbo"); const { h } = a; await a.yes(); const job = await h.job(); await h.studio.whenDone(job.id); await until(() => h.cards().length, "the stuck card", 8000);
    const before = h.of("worker").length; assert.ok(before >= 2); return { ...a, before, job, works: () => { good = true; }, retry: () => h.click(h.cards()[0], RETRY), last: async () => { const id = h.studio.jobs(h.pid)[0].id; await h.studio.whenDone(id); return h.studio.job(id); } };
  };
  test("Try Again on a job for shared files keeps exactly these files, never the folders of the department", async () => {
    const s = await stuck(); const { h } = s; const plans = h.of("plan").length; s.works(); await s.retry(); const j = await s.last(); assert.equal(j.status, "ready", j.reason || "");
    assert.ok(h.of("worker").length > s.before); assert.deepEqual([...new Set(allowed(h))], [DOC]); assert.equal(h.of("plan").length, plans, "no Lead plans other work"); assert.deepEqual(h.spent(j.id).sharedFiles, [DOC]); assert.deepEqual(h.spent(j.id).approval.files, [DOC]); assert.equal(h.store.getThread(h.tid).pendingApproval, null, "the same list, so no new question");
  });
  test("a problem of the whole job, with no task of its own, never becomes work in the department's folders", async () => {
    const s = await stuck(); const { h } = s; const spent = h.spent(s.job.id); const id = Object.keys(spent.stuck)[0]; h.rows().updateJob(s.job.id, { spent: { ...spent, stuck: { [id]: { ...spent.stuck[id], taskId: null, deptId: null } } } }); s.works(); await s.retry(); const j = await s.last(); assert.ok(h.of("worker").length > s.before, j.reason || ""); assert.deepEqual([...new Set(allowed(h))], [DOC]);
  });
  test("Try Again after the permission mode changed asks first; the stuck card stays until the new click", async () => {
    const s = await stuck({ mode: "review" }); const { h, plan } = s; h.store.setPermission(h.tid, "turbo"); h.store.setPermission(h.tid, "review"); s.works(); await assert.rejects(s.retry(), (e) => e.status === 409 && e.code === "approval_needed"); await assert.rejects(s.retry(), (e) => e.status === 409, "one card is enough");
    assert.equal(h.of("worker").length, s.before); assert.match(plan().summary, /docs\/plan\.md/); assert.equal(h.cards()[0].meta.questions.status, "pending"); await h.orch.decide(h.tid, "reject", plan().id); assert.equal(h.cards()[0].meta.questions.status, "pending"); await assert.rejects(s.retry(), (e) => e.code === "approval_needed");
    await s.yes(); await until(() => h.of("worker").length > s.before, "the bee", 8000); const j = await s.last(); assert.equal(j.status, "ready", j.reason || ""); assert.deepEqual([...new Set(allowed(h))], [DOC]); assert.equal(h.cards()[0].meta.questions.status, "answered");
  });
  test("the mode changed while the job ran: the old approval starts no more bees, in both kinds of job", async () => {
    for (const o of [{}, { to: [WISH] }]) {
      let h = null; const flip = () => { h.store.setPermission(h.tid, "turbo"); h.store.setPermission(h.tid, "review"); }; const a = await wait({ ...o, over: { plan: () => { flip(); } } }); h = a.h;
      if (o.to) { const real = h.orch.runWorkers.bind(h.orch); h.orch.runWorkers = (x) => { flip(); return real(x); }; }
      await a.yes(); const job = await h.job(); await h.studio.whenDone(job.id); assert.equal(h.of("worker").length, 0, JSON.stringify(o)); assert.equal(has(h.dir, DOC), false);
    }
  });
  test("a later round of an approved job starts no department the card did not name", async () => {
    let again = false; const { h, yes } = await wait({ over: { queen_review: () => { if (again) return undefined; again = true; return `REPLY_TO_USER:\nMore.\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "Core", brief: "Do Core" }] })}`; } } }); await yes(); await h.finish(); assert.equal(again, true); assert.deepEqual([...new Set(h.of("worker").map((r) => r.dept))], ["UI"]); said(h, /The work for Core was not started\. Your approval of this job does not cover it/);
  });
  const MINE = "docs/a.md"; const THEIRS = "docs/b.md"; const PAIR = [{ dept: "UI", brief: "Update a", sharedFiles: [MINE] }, { dept: "Core", brief: "Update b", sharedFiles: ["docs\\b.md"] }];
  const more = (departments) => `REPLY_TO_USER:\nMore.\n\n${json("DEPT_DISPATCH", { departments })}`; const once = (fn) => { let done = false; return () => { if (done) return undefined; done = true; return fn(); }; };
  test("two departments with files of their own: the approval binds each list to its department, and no later round swaps them", async () => {
    const { h, plan, yes } = await wait({ to: PAIR, worker: (x) => { for (const f of [MINE, THEIRS]) if (x.prompt.includes(`Files you may change: ${f}`)) write(x.cwd, f, "new\n"); return "done"; }, over: { queen_review: once(() => more([{ dept: "UI", brief: "Now b as well", sharedFiles: [THEIRS] }])) } }, "turbo");
    assert.match(plan().summary, /docs\/a\.md \(UI\)/); assert.match(plan().summary, /docs\/b\.md \(Core\)/); await yes(); const j = await h.finish();
    assert.deepEqual(Object.fromEntries(h.spent(j.id).approval.depts.map((d) => [d.id, d.files])), { [h.ids.UI]: [MINE], [h.ids.Core]: [THEIRS] });
    assert.deepEqual(h.of("worker").map((r) => [r.dept, /Files you may change: (.*?)\. A change/.exec(r.o.prompt)?.[1]]).sort(), [["Core", THEIRS], ["UI", MINE]]); said(h, /The work for UI was not started\. These shared files need the user's approval first/);
  });
  test("a later round with its own file again needs no new click", async () => {
    const { h, yes } = await wait({ to: PAIR, worker: (x) => { for (const f of [MINE, THEIRS]) if (x.prompt.includes(`Files you may change: ${f}`)) write(x.cwd, f, `new ${Math.random()}\n`); return "done"; }, over: { queen_review: once(() => more([{ dept: "UI", brief: "Once more", sharedFiles: [MINE] }])) } }, "turbo");
    await yes(); await h.finish(); assert.deepEqual(h.of("worker").map((r) => r.dept).sort(), ["Core", "UI", "UI"]);
  });
  test("Review to Turbo while the job runs: the old approval is over, for a later round and for Resume", async () => {
    let h = null; const a = await wait({ over: { queen_review: once(() => { h.store.setPermission(h.tid, "turbo"); return more([{ dept: "UI", brief: "More UI" }]); }) } }); h = a.h; await a.yes(); await h.finish(); assert.equal(h.of("worker").length, 1); assert.equal(h.of("plan").length, 1, "no Lead is paid for either"); said(h, /The work for UI was not started\. Your approval of this job does not cover it/);
    let k = null; let first = true; const b = await wait({ worker: () => { if (first) { first = false; return new Promise(() => {}); } return undefined; } }); k = b.h; await b.yes(); const job = await k.job(); await until(() => !first, "the bee that hangs", 8000); await k.restart(); k.store.setPermission(k.tid, "turbo");
    await assert.rejects(async () => k.studio.resumeJob(job.id, { userInitiated: true }), (e) => e.code === "approval_needed"); await b.yes(); const j = await k.finish(); assert.ok(k.of("worker").length >= 2, j.reason || "");
  });
  test("Review to Turbo right before a bee: it does not start on the old approval", async () => {
    let h = null; const a = await wait({ over: { plan: () => { h.store.setPermission(h.tid, "turbo"); } } }); h = a.h; await a.yes(); const job = await h.job(); await h.studio.whenDone(job.id); assert.equal(h.of("worker").length, 0);
  });
  test("Turbo to Review while a job without an approval runs: the next round waits for a click", async () => {
    let h = null; h = await makeHive({ run: script({ over: { queen_review: once(() => { h.store.setPermission(h.tid, "review"); return more([{ dept: "Core", brief: "Do Core" }]); }) } }) }); h.store.setPermission(h.tid, "turbo"); await h.go(); const j = await h.finish();
    assert.equal(h.spent(j.id).approval, undefined); assert.deepEqual(h.of("plan").map((r) => r.dept), ["UI"], "the Lead of Core never ran"); assert.deepEqual(h.of("worker").map((r) => r.dept), ["UI"]); said(h, /The work for Core was not started\. This chat is on Request Review now/);
  });
  test("Turbo the whole time: a job without an approval and one for shared files both go on to other departments", async () => {
    for (const to of [["UI"], [WISH]]) {
      const o = { to, worker: (x) => { if (!x.prompt.includes(`Files you may change: ${DOC}`)) return undefined; write(x.cwd, DOC, "new\n"); return "done"; }, over: { queen_review: once(() => more([{ dept: "Core", brief: "Do Core" }])) } }; let h;
      if (to[0] === WISH) { const a = await wait(o, "turbo"); h = a.h; await a.yes(); } else { h = await makeHive({ run: script(o) }); h.store.setPermission(h.tid, "turbo"); await h.go(); }
      await h.finish(); assert.deepEqual(h.of("worker").map((r) => r.dept), ["UI", "Core"]);
    }
  });
  test("the rules alone: files belong to one department, and a changed stamp or folder ends an approval in every mode", () => {
    const { approvalCovers, approvalOutdated, approvalProblem } = APPROVAL; const dept = (id, files, x = {}) => ({ id, work: files.length ? "files" : "own", owns: [id], files, ...x }); const of = (...depts) => ({ v: 1, files: depts.flatMap((d) => d.files), depts, permission: "review/1/own" });
    const ok = of(dept("a", ["docs/a.md", "docs/c.md"]), dept("b", ["docs/b.md"])); const swapped = of(dept("a", ["docs/b.md", "docs/c.md"]), dept("b", ["docs/a.md"]));
    assert.equal(approvalProblem(ok, structuredClone(ok)), null); assert.match(approvalProblem(ok, swapped), /files outside the departments/); assert.equal(approvalCovers(ok, of(dept("a", ["DOCS\\A.md"]))), true); assert.equal(approvalCovers(ok, of(dept("a", ["docs/b.md"]))), false);
    const old = { ...ok, depts: ok.depts.map(({ files, ...d }) => d) }; assert.equal(approvalCovers(old, of(dept("a", ["docs/a.md"]))), false, "an approval that does not say whose file it is covers none");
    const own = of(dept("a", [])); assert.equal(approvalOutdated(own, own), false); assert.equal(approvalOutdated(null, own), false, "no approval, nothing to outdate"); assert.equal(approvalOutdated(own, { ...own, permission: "turbo/2/own" }), true); assert.equal(approvalOutdated(own, of(dept("a", [], { owns: ["a", "x"] }))), true); assert.equal(approvalOutdated(own, of(dept("b", []))), false, "a department it never named"); assert.equal(approvalOutdated(true, own), true, "one that cannot be read");
  });
  test("Resume after the permission mode changed asks first, and goes on with the new click", async () => {
    let h = null; let first = true; const a = await wait({ worker: () => { if (first) { first = false; return new Promise(() => {}); } return undefined; } }); h = a.h; await a.yes(); const job = await h.job(); await until(() => !first, "the bee that hangs", 8000); await h.restart(); assert.match(h.studio.job(job.id).status, /^(?:paused|parked)/); h.store.setPermission(h.tid, "turbo"); h.store.setPermission(h.tid, "review");
    await assert.rejects(async () => h.studio.resumeJob(job.id, { userInitiated: true }), (e) => e.code === "approval_needed"); assert.match(h.studio.job(job.id).status, /^(?:paused|parked)/); await a.yes(); const j = await h.finish(); assert.ok(h.of("worker").length >= 2, j.reason || "");
  });
});
