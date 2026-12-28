// v1.1.4: read-only Studio jobs (HST-28), full reports and replaced tasks (HST-26), the read-only shell (WRK-41), honest folder
// cards (HST-29), step checklists that end with their job (HST-27) and honest department counts (BEE-02). Fake CLIs, temp repositories.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildQueenContext, cleanPermissionRequests, parseQueenOutput, partitionPermissionRequests, promisesFolderCard, QUEEN_FORMAT } from "../server/orchestrator.mjs";
import { buildClaudeArgs } from "../server/runners.mjs";
import { studioChecklist } from "../server/step_checklist.mjs";
import { REVIEW_REPORT_CHARS, REVIEW_REPORT_CHARS_INLINE, clipReport, createReportFiles, reportRules, reviewList, shareBudget } from "../server/studio_reports.mjs";
import { activeDepts, beesHtml, busyDepts, deptRowHtml, isDeptActive, isDeptBusy, studioHeadHtml } from "../web/bees_panel.js";
import { jobPhase, pausedJobCardHtml, studioChatCards } from "../web/hill_card.js";
import { productionGateOf } from "../server/production_gate.mjs";
import { macroHtml, studioBarHtml } from "../web/studio_hive_view.js";
import { closeAll, git, has, json, makeHive, script, T, until, write } from "./v2120_studio_rig.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsds-v114-studio-"));
after(async () => { await closeAll(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); });
const texts = (h) => h.messages().map((m) => m.text).join("\n");
const dept = (name = "UI", o = {}) => ({ dept: name, brief: `Audit ${name}`, readOnly: true, ...o });
const audit = (n, o = {}) => T(n, { taskType: "audit", ...o });

describe("v1.1.5 Queen handoff and notices", () => {
  const system = (text, meta = {}) => ({ role: "system", text, meta });
  const warm = async ({ secondId = true } = {}) => {
    const resumed = [];
    const h = await makeHive({
      run: (_, o) => ({ text: "REPLY_TO_USER:\nOK.", sessionId: !secondId && resumed.length === 2 ? null : o.resume || "11111111-1111-4111-8111-" + String(resumed.length).padStart(12, "0") }),
      orchOptions: { emit: (type, e) => { if (type === "orchestrator" && e.phase === "queen") resumed.push(e.resumed); } },
    });
    h.store.addMessage(h.tid, system("Old notice", { handoff: true }));
    h.store.updateSettings({ fastCoordinatorEnabled: false });
    await h.orch.handleMessage(h.tid, "go");
    assert.ok(h.store.cliSessionFor(h.tid, "claude"));
    return { h, resumed };
  };
  for (const notice of [system("Release live and Claude signed back in", { handoff: true }), system("**Handoff** Release live")]) {
    test("fresh history once after " + notice.text, async () => {
      const { h, resumed } = await warm();
      h.store.addMessage(h.tid, notice);
      h.store.addMessage(h.tid, system("Another notice"));
      await h.orch.handleMessage(h.tid, "go");
      const next = h.of("queen")[1].o;
      assert.equal(next.resume, undefined);
      assert.equal(h.messages().findLast((m) => m.role === "queen").meta.cliSession.resumed, false);
      assert.ok(next.prompt.split("## Recent thread history")[1]?.includes(notice.text));
      await h.orch.handleMessage(h.tid, "go");
      assert.deepEqual(resumed, [false, false, true]);
      assert.equal(h.of("queen")[2].o.resume, "11111111-1111-4111-8111-000000000002");
      assert.doesNotMatch(h.of("queen")[2].o.prompt, /Release live/);
    });
  }
  test("a fresh run without a replacement session cannot revive the pre-handoff session", async () => {
    const { h, resumed } = await warm({ secondId: false });
    h.store.addMessage(h.tid, system("New release", { handoff: true }));
    await h.orch.handleMessage(h.tid, "go");
    await h.orch.handleMessage(h.tid, "go");
    assert.deepEqual(resumed, [false, false, false]);
  });
  test("a handoff cancels the warm Deep Queen preference for a fast turn", async () => {
    const { h } = await warm();
    h.orch.coordinatorSlot = () => ({ providerId: "codex", model: "", effort: "medium" });
    const fast = () => h.orch.runQueen({ threadId: h.tid, project: { path: h.dir }, prompt: "go", tier: { tier: "fast" } });
    assert.equal((await fast()).queenTier, "deep");
    h.store.addMessage(h.tid, system("Change of plan", { handoff: true }));
    const q = await fast();
    assert.equal(q.queenTier, "fast");
    assert.equal(q.providerId, "codex");
    assert.equal(q.session.resumed, false);
  });
  test("Studio and saved-plan reviews pick up notices after the chat turn", async () => {
    const { h } = await warm();
    const project = { path: h.dir };
    h.store.addMessage(h.tid, system("Studio switched protocol"));
    await h.orch.runStudioReview({ threadId: h.tid, project, tail: "## Studio job finished" });
    assert.match(h.of("queen_review")[0].o.prompt, /Updates since your last turn[^]*Studio switched protocol/);
    h.store.addMessage(h.tid, system("New handoff during approval", { handoff: true }));
    const results = [{ workerId: "worker_test", item: { task: "Look around", taskType: "audit" }, ok: true, text: "Checked." }];
    await h.orch.finish(h.tid, project, results, "go", "Old saved context");
    const review = h.of("queen").at(-1).o.prompt;
    assert.match(review, /Recent thread history[^]*New handoff during approval/);
    assert.doesNotMatch(review, /Old saved context/);
  });
  test("resumed Queen sees just new notices in a bounded delta", async () => {
    const { h, resumed } = await warm();
    h.store.addMessage(h.tid, system("Switched protocol"));
    h.store.addMessage(h.tid, system("Claude signed back in"));
    await h.orch.handleMessage(h.tid, "go");
    const { prompt } = h.of("queen")[1].o;
    assert.deepEqual(resumed, [false, true]);
    assert.match(prompt, /Updates since your last turn[^]*Switched protocol[^]*Claude signed back in/);
    assert.ok(Buffer.byteLength(prompt.split("\n\nStudio routing")[0]) <= 1200);
    assert.doesNotMatch(prompt, /Old notice|Recent thread history/);
    const messages = [...Array.from({ length: 50 }, () => system("界".repeat(1000))), system("Newest notice")];
    const delta = buildQueenContext({ protocol: "normal", resuming: true, messages });
    assert.match(delta, /Newest notice/);
    assert.ok(delta.isWellFormed() && Buffer.byteLength(delta) <= 1200);
    const busy = buildQueenContext({ protocol: "full_tilt", project: { name: "界".repeat(80) }, resuming: true, messages,
      routerState: { providers: Object.fromEntries(Array.from({ length: 8 }, (_, i) => ["provider" + i, { prio: "normal" }])) } });
    assert.match(busy, /Newest notice/);
    assert.ok(busy.isWellFormed() && Buffer.byteLength(busy) <= 1200);
  });
  test("the handoff survives when a newer message fills the packed history", () => {
    const messages = [system("Pinned release note", { handoff: true }), ...Array.from({ length: 3 }, () => ({ role: "user", text: "x".repeat(100000) }))];
    const text = buildQueenContext({ protocol: "normal", messages, maxPromptBytes: 20000 });
    assert.match(text, /Pinned release note/);
  });
  test("Studio keeps project API errors unchanged when Claude and Codex are signed in", () => {
    const failures = [
      "Studio job failed: Blocked: the staging API returns 401 Unauthorized, authentication required. No files were changed.",
      "Studio job failed: Blocked: the Codex bee got 401 Unauthorized from the staging API. No files were changed.",
    ];
    const ready = { available: true, signedIn: true };
    const routerState = { providers: { claude: ready, codex: ready } };
    for (const failure of failures) for (const resuming of [true, false]) for (const data of [{ openQuestions: [failure] }, { messages: [system(failure)] }]) {
      const text = buildQueenContext({ protocol: "normal", routerState, resuming, ...data });
      assert.ok(text.includes(failure), text);
      assert.doesNotMatch(text, /historical failure/);
    }
  });
  test("old Studio login errors reflect the named CLI in cards, updates and packed history", () => {
    const failure = "Studio job failed: Failed to authenticate. Run claude auth login";
    const available = { cli: "claude", available: true, signedIn: true };
    const context = (claude, extra) => buildQueenContext({ protocol: "normal", routerState: { providers: { claude, codex: { cli: "codex", available: false } } }, ...extra });
    for (const resuming of [true, false]) for (const data of [{ openQuestions: [failure] }, { messages: [system(failure, { studioJobId: "job_old" })] }]) {
      const extra = { resuming, ...data };
      const text = context(available, extra);
      assert.match(text, /historical failure — Claude is currently signed in and available/i);
      assert.doesNotMatch(text, /Run claude auth login/);
      for (const off of [{ available: false }, { needsSignIn: true }, { signedIn: false }, { signedOut: true }]) {
        const current = context({ ...available, ...off }, extra);
        assert.doesNotMatch(current, /historical failure/);
        assert.match(current, /Failed to authenticate/);
      }
    }
    const unknown = "Studio job failed: Authentication required";
    assert.doesNotMatch(context(available, { openQuestions: [unknown] }), /historical failure/);
    assert.match(buildQueenContext({ routerState: { providers: { claude: available } }, openQuestions: [unknown] }), /historical failure/);
    assert.doesNotMatch(context(available, { openQuestions: ["Studio job failed: Build error", "Run claude auth login?"] }), /historical failure/);
  });
});

// ------------------------------------------------------------------ 5) read-only jobs
/** Everything Git and the disk know about a project: a read-only job must leave all of it as it was. */
async function stateOf(dir) {
  const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => !f.startsWith(".git") && fs.statSync(path.join(dir, f)).isFile()).sort();
  return {
    head: await git(dir, "rev-parse", "HEAD"), log: await git(dir, "log", "--all", "--format=%H"), index: await git(dir, "ls-files", "-s"), status: await git(dir, "status", "--porcelain=v1", "-uall"),
    branches: await git(dir, "branch", "--list", "--all"), worktrees: (await git(dir, "worktree", "list")).split("\n").length, stash: await git(dir, "stash", "list"),
    files: files.map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8"), fs.statSync(path.join(dir, f)).mtimeMs]),
  };
}
const dirty = async (dir) => { write(dir, "ui/view.txt", "my own open edit\n"); write(dir, "core/calc.txt", "staged edit\n"); await git(dir, "add", "core/calc.txt"); write(dir, "ui/new idea.txt", "not in git yet\n"); };

describe("5) a read-only job in a project with open work", () => {
  for (const workspace of ["isolated_worktrees", "in_place_checkpointed"]) test(`${workspace}: nothing in the project changes, and nobody is asked about files`, async () => {
    const cwds = [];
    const h = await makeHive({ workspace, run: script({ to: [dept("UI"), dept("Core")], plans: { UI: [audit("Look"), T("Think it over")], Core: [audit("Count")] }, worker: (o) => { cwds.push([o.cwd, o.readOnly]); return "Nothing to fix.\nProof: git status"; } }) });
    await dirty(h.dir); const before = await stateOf(h.dir);
    await h.go(); const job = await h.finish("kept");
    assert.deepEqual(await stateOf(h.dir), before); assert.equal(job.readOnlyJob, true); assert.equal(job.reason, "Audit finished. The job changed no files.");
    assert.equal(cwds.length, 3); for (const [cwd, ro] of cwds) { assert.equal(path.resolve(cwd), path.resolve(h.dir)); assert.equal(ro, true, "also a task the Lead did not call read-only"); }
    assert.ok(h.of("plan").every((r) => path.resolve(r.o.cwd) === path.resolve(h.dir))); assert.ok(!h.events.some((e) => /file/i.test(e.type)), "no file card"); assert.equal(h.cards().length, 0);
    const p = h.of("worker")[0].o.prompt; assert.match(p, /Git may be used for looking only/); assert.doesNotMatch(p, /Do not use git/);
    assert.equal(h.of("queen_review").length, 1); const q = h.of("queen_review")[0].o.prompt; assert.match(q, /This was a read-only job/); assert.doesNotMatch(q, /Wax Seal\n|decides with Merge or Keep/);
    assert.throws(() => h.studio.resumeJob(job.id, { userInitiated: true }), /not paused/); await assert.rejects(h.studio.acceptJob(job.id, "keep"), /already kept/);
    assert.equal(jobPhase({ ...job }), "closed"); assert.deepEqual(studioChatCards({ enabled: true, job, threadId: h.tid }), [], "no Merge or Keep card");
  });
  test("a stopped read-only job shows no Merge, Keep or Wax Seal", async () => {
    let go; const gate = new Promise((r) => { go = r; });
    const h = await makeHive({ run: script({ to: [dept()], plans: { UI: [audit("Look")] }, worker: async () => { await gate; return "looked"; } }) });
    const { id } = await h.go(); await until(() => h.of("worker").length, "the bee"); await h.studio.stopJob(id, "now"); go(); const job = await h.finish("stopped");
    assert.equal(jobPhase(job), "closed"); assert.deepEqual(studioChatCards({ enabled: true, job, threadId: h.tid }), []); assert.equal(jobPhase({ ...job, readOnlyJob: undefined }), "review", "a job that wrote something still waits for the user");
    await assert.rejects(h.studio.acceptJob(id, "keep"), /only read files/);
  });
  for (const startWork of [false, true]) test(`planned.md and a read-only job: ${startWork ? "Start Work gets its ticks and nothing else" : "never written"}`, async () => {
    const ops = json("PLANNED_OPS", { queenSignedOff: true, ops: [{ op: "tick", match: "Look around" }, { op: "append_wave", title: "Wave 2", items: ["More work"] }] });
    const h = await makeHive({ run: script({ to: [dept()], plans: { UI: [audit("Look")] }, worker: () => "looked", over: { queen_review: () => `REPLY_TO_USER:\nAll fine.\n\n${ops}` } }) });
    const plan = "# Plan\n\n## Wave 1\n- [ ] Look around\n- [ ] Second\n"; write(h.dir, "planned.md", plan); const file = path.join(h.dir, "planned.md"); h.store.updateProject(h.pid, { plannedPath: file });
    const started = h.studio.start; if (startWork) h.studio.start = (o) => started({ ...o, planRunId: h.tid });
    await h.go(); const job = await h.finish("kept"); const now = fs.readFileSync(file, "utf8");
    assert.equal(/PLANNED_OPS/.test(h.of("queen_review")[0].o.prompt.split("## Studio job finished")[1]), startWork, "she is only asked for ticks when somebody takes them");
    assert.equal(now, startWork ? plan.replace("[ ] Look", "[x] Look") : plan); assert.match(job.reason, startWork ? /ticked in planned\.md/ : /The job changed no files\.$/); if (!startWork) assert.match(texts(h), /planned\.md was not changed/);
  });
  const PLAN = "# Plan\n\n## Wave 1\n- [ ] Look around\n- [x] Second\n";
  const planned = (h) => { const file = path.join(h.dir, "planned.md"); write(h.dir, "planned.md", PLAN); h.store.updateProject(h.pid, { plannedPath: file }); return () => fs.readFileSync(file, "utf8"); };
  const sent = (departments) => `REPLY_TO_USER:\nOn it.\n\n${json("PLANNED_OPS", { queenSignedOff: true, ops: [{ op: "append_wave", title: "Wave 2", items: ["More work"] }] })}\n\n${json("DEPT_DISPATCH", { departments })}`;
  for (const mode of ["turbo", "review"]) test(`planned.md edits that come with the dispatch (${mode}): skipped with one line for a read-only job, written for any other`, async () => {
    const go = async (readOnly) => {
      const h = await makeHive({ run: script({ plans: { UI: [readOnly ? audit("Look") : T("Write")] }, worker: () => (readOnly ? "looked" : undefined), over: { queen: () => sent([dept("UI", { readOnly })]) } }) }); const read = planned(h); if (mode === "review") h.store.updateThread(h.tid, { permissionMode: "review" });
      if (mode === "review") { await h.orch.handleMessage(h.tid, "go"); assert.equal(read(), PLAN, "nothing before the approval"); await h.orch.decide(h.tid, "approve", h.store.getThread(h.tid).pendingApproval.id); } else await h.go();
      if (readOnly) await h.finish("kept"); /* the other job now asks about the file the Queen just wrote */ return { now: read(), lines: h.messages().filter((m) => m.meta?.planSkipped) };
    };
    const [ro, rw] = await Promise.all([go(true), go(false)]);
    assert.equal(ro.now, PLAN); assert.equal(ro.lines.length, 1); assert.match(ro.lines[0].text, /planned\.md were skipped, because this job only reads/); assert.match(rw.now, /Wave 2/); assert.equal(rw.lines.length, 0);
  });
  const startWork = async ({ ops, over = {}, worker = () => "looked", before = null, signed = true }) => {
    const h = await makeHive({ run: script({ to: [dept()], plans: { UI: [audit("Look")] }, worker, over: { queen_review: () => `REPLY_TO_USER:\nAll fine.\n\n${json("PLANNED_OPS", { queenSignedOff: signed, ops })}`, ...over } }) }); const read = planned(h); before?.(h);
    const started = h.studio.start; h.studio.start = (o) => started({ ...o, planRunId: h.tid }); await h.go(); return { job: await h.finish("kept"), now: read(), text: texts(h) };
  };
  test("Start Work, read-only: an untick is never written, an unsigned tick neither", async () => {
    const [mixed, only, loose] = await Promise.all([startWork({ ops: [{ op: "tick", match: "Look around" }, { op: "untick", match: "Second" }] }), startWork({ ops: [{ op: "untick", match: "Second" }] }), startWork({ ops: [{ op: "tick", match: "Look around" }], signed: false })]);
    assert.equal(mixed.now, PLAN.replace("[ ] Look", "[x] Look")); assert.match(mixed.job.reason, /1 finished item was ticked/); for (const r of [only, loose]) { assert.equal(r.now, PLAN); assert.equal(r.job.reason, "Audit finished. The job changed no files."); }
  });
  test("Start Work, read-only: no tick while a check is still open, and none behind a closed production gate", async () => {
    const ops = [{ op: "tick", match: "Look around" }];
    const open = await startWork({ ops, worker: () => ({ ok: false, text: "", error: "exit code 3" }) }); assert.equal(open.now, PLAN); assert.match(open.job.reason, /some checks of UI did not finish\. The job changed no files\. No plan item was ticked/);
    const shut = await startWork({ ops, before: (h) => { productionGateOf(h.store).isOpen = () => false; } }); assert.equal(shut.now, PLAN); assert.equal((shut.text.match(/production gate is still closed/g) || []).length, 1);
  });
  test("work that would write is refused before it starts; the audit around it goes on", async () => {
    const h = await makeHive({ run: script({ to: [dept()], plans: { UI: [audit("Look"), T("Draw", { taskType: "image_gen" }), T("Fix it", { files: ["ui/view.txt"] })] }, worker: () => "looked" }) });
    await h.go(); await h.finish("kept"); assert.deepEqual(h.of("worker").map((r) => r.task), ["Look"]); assert.match(h.of("queen_review")[0].o.prompt, /"Draw" was not started, because this job is read-only[^]*"Fix it" was not started/);
  });
  test("one writing department makes it an ordinary job", async () => {
    const h = await makeHive({ run: script({ to: [dept("UI"), { dept: "Core", brief: "Write" }] , plans: { UI: [audit("Look")] }, worker: (o, r) => (r.dept === "UI" ? "looked" : undefined) }) });
    await h.go(); const job = await h.finish("ready"); assert.equal(job.readOnlyJob, undefined);
  });
  test("a blocked audit ends as failed, names what is done and keeps the reports", async () => {
    const h = await makeHive({ run: script({ to: [dept("UI"), dept("Core")], plans: { UI: [audit("Look")], Core: [audit("Count")] }, worker: () => "a finding", over: { lead_review: (_, r) => json("DEPT_REPORT", r.dept === "UI" ? { status: "done", summary: "UI is clean" } : { status: "blocked", summary: "No access to the logs" }) } }) });
    await h.go(); const job = await h.finish("failed"); assert.match(job.reason, /Audit not finished: Core: No access to the logs\. Finished reports: UI\. The job changed no files\./); assert.match(h.of("queen_review")[0].o.prompt, /UI is clean/);
  });
  test("a paused read-only job stays read-only after a restart", async () => {
    let open; const gate = new Promise((r) => { open = r; }); let n = 0;
    const h = await makeHive({ run: script({ to: [dept()], plans: { UI: [audit("A"), audit("B", { needs: ["A"] })] }, worker: async () => { if (!n++) await gate; return "seen"; } }) });
    await dirty(h.dir); const before = await stateOf(h.dir); const { id } = await h.go(); await until(() => n === 1, "the first bee"); h.store.setProtocol("wind_down"); open(); await h.finish("parked");
    await h.restart(); h.store.setProtocol("full_tilt"); h.studio.resumeJob(id, { userInitiated: true }); await h.finish("kept"); assert.deepEqual(await stateOf(h.dir), before);
  });
});

// ------------------------------------------------------------------ 6a) reports
describe("6) reports, replaced tasks and the read-only shell", () => {
  test("space nobody needs goes to the long reports; a cut one keeps both ends and says so", () => {
    assert.deepEqual(shareBudget([100, 100, 5000, 5000], 6200), [100, 100, 3000, 3000]); assert.deepEqual(shareBudget([10, 20], 1000), [10, 20]);
    const long = `HEAD ${"x".repeat(30_000)} TAIL`; const c = clipReport(long, 5000, { file: "/r/a.md" }); assert.equal(c.clipped, true); assert.ok(c.text.startsWith("HEAD") && c.text.endsWith("TAIL") && c.text.length <= 5000); assert.match(c.text, new RegExp(`\\[Truncated at \\d+/${long.length} chars\\] The whole report: /r/a\\.md`));
    assert.deepEqual(clipReport("a\nb", 100), { text: "a\nb", clipped: false });
    assert.deepEqual([reportRules("claude"), reportRules("codex"), reportRules("agy")], [{ budget: REVIEW_REPORT_CHARS, files: true }, { budget: REVIEW_REPORT_CHARS, files: true }, { budget: REVIEW_REPORT_CHARS_INLINE, files: false }]); assert.deepEqual([REVIEW_REPORT_CHARS, REVIEW_REPORT_CHARS_INLINE], [24_000, 48_000]);
    const saved = []; const list = reviewList([{ taskId: "t1", head: "[done] A", body: "short\nlines", lines: [], known: false }, { taskId: "t2", head: "[done] B", body: "y".repeat(40_000), lines: [], known: false }, { taskId: "t0", head: "[done] Old", body: "z".repeat(9000), lines: [], known: true }], { save: (id, t) => { saved.push([id, t.length]); return `/r/${id}.md`; } });
    assert.deepEqual(saved, [["t2", 40_000]], "only a clipped report gets a file"); assert.match(list, /- \[done\] A\n {2}short\n {2}lines\n/); assert.match(list, /- \[done\] Old \(you already reviewed this\)$/); assert.ok(list.length < REVIEW_REPORT_CHARS + 500);
  });
  test("report files: one folder per job, scrubbed, no way out of it", () => {
    const dataDir = path.join(root, "data"); fs.mkdirSync(dataDir); const f = createReportFiles({ dataDir, scrub: (s) => s.replaceAll("SECRET", "[hidden]") });
    const file = f.save("job_1", "task_1", "a SECRET"); assert.equal(file, path.join(dataDir, "studio_reports", "job_1", "task_1.md")); assert.equal(fs.readFileSync(file, "utf8"), "a [hidden]");
    for (const [job, task] of [["../job_1", "t"], ["job_1", "../../x"], ["job_1", "a/b"], ["", "t"], ["job_1", ".."], ["C:", "t"]]) assert.equal(f.save(job, task, "x"), null, `${job} ${task}`);
    const outside = path.join(root, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "keep.md"), "mine"); fs.symlinkSync(outside, path.join(dataDir, "studio_reports", "job_2"), "junction");
    assert.equal(f.save("job_2", "keep", "x"), null); f.remove("job_2"); assert.equal(fs.readFileSync(path.join(outside, "keep.md"), "utf8"), "mine");
    f.sweep(new Set(["job_1"])); assert.ok(fs.existsSync(file)); f.sweep(new Set()); assert.equal(fs.existsSync(file), false); assert.equal(createReportFiles({}).save("job_1", "t", "x"), null);
  });
  test("a report folder that is itself a link is never handed out, written, swept or cleaned; a data folder behind a link is fine", () => {
    const away = path.join(root, "away"); write(away, "job_1/keep.md", "mine"); const dataDir = path.join(root, "data2"); fs.mkdirSync(dataDir); fs.symlinkSync(away, path.join(dataDir, "studio_reports"), "junction");
    const f = createReportFiles({ dataDir }); assert.equal(f.folder("job_1"), null); assert.equal(f.save("job_1", "keep", "x"), null); assert.equal(f.save("job_9", "t", "x"), null); f.remove("job_1"); f.sweep(new Set()); assert.equal(fs.readFileSync(path.join(away, "job_1", "keep.md"), "utf8"), "mine"); assert.deepEqual(fs.readdirSync(away), ["job_1"]);
    const own = path.join(root, "data3"); fs.mkdirSync(own); const moved = path.join(root, "moved"); fs.symlinkSync(own, moved, "junction"); const g = createReportFiles({ dataDir: moved }); assert.ok(g.folder("job_1"), "it need not exist yet"); assert.ok(g.save("job_1", "t", "x")); assert.ok(fs.existsSync(path.join(own, "studio_reports", "job_1", "t.md"))); g.remove("job_1"); assert.deepEqual(fs.readdirSync(path.join(own, "studio_reports")), []);
  });
  test("a Lead is only spared the reports its own session read; the Lead that takes over gets every one whole", async () => {
    const S = "33333333-3333-4333-8333-333333333333"; const round = (n) => `${json("DEPT_REPORT", { status: "rework", summary: "more" })}\n\n${json("DEPT_DISPATCH", { tasks: [audit(n)] })}`; const first = (r) => r.provider === "codex"; let reviews = 0;
    const h = await makeHive({ run: script({ to: [dept()], plans: { UI: [audit("One")] }, worker: (_, r) => `Words of ${r.task}`, over: {
      plan: () => ({ ok: true, sessionId: S, text: json("DEPT_DISPATCH", { tasks: [audit("One")] }) }),
      lead_review: (_, r) => { if (!first(r)) return undefined; reviews++; return reviews === 3 ? { ok: false, text: "", steps: [{ type: "error", text: "Not logged in. Run codex login" }] } : { ok: true, sessionId: S, text: round(reviews === 1 ? "Two" : "Three") }; } } }) });
    await h.go(); await h.finish("kept"); const got = h.of("lead_review").map((r) => [r.provider, (r.o.prompt.match(/Words of \w+/g) || []).join(), (r.o.prompt.match(/you already reviewed this/g) || []).length]);
    assert.equal(got[0][0], "codex"); assert.equal(got[1][1], "Words of Two"); assert.equal(got[1][2], 1); assert.equal(got[2][2], 2); assert.notEqual(got[3][0], "codex"); assert.equal(got[3][1], "Words of One,Words of Two,Words of Three"); assert.equal(got[3][2], 0);
  });
  test("read-only Claude may open those folders, and still gets no shell", () => {
    const dir = path.join(root, "reports"); fs.mkdirSync(dir, { recursive: true }); const o = { prompt: "x", readOnly: true, model: "claude-opus-5-6", effort: "high", cwd: root };
    const a = buildClaudeArgs({ ...o, readOnlyDirs: [dir, path.join(root, "gone")] }); const i = a.indexOf("--add-dir"); assert.ok(i > 0); assert.equal(a[i + 1], dir); assert.ok(!a.includes(path.join(root, "gone"))); assert.doesNotMatch(a[a.indexOf("--tools") + 1], /Bash|mcp/i); assert.ok(!buildClaudeArgs(o).includes("--add-dir"));
  });
  test("a long report reaches the Lead cut, with the whole text in this job's folder; it goes when the job is over", async () => {
    const big = (n) => `START ${n}\n${"0123456789".repeat(2500)}\nEND ${n}`; let seen = null; let dirs = null;
    const h = await makeHive({ run: script({ to: [dept()], plans: { UI: [audit("Big"), audit("Big two"), audit("Small")] }, worker: (_, r) => (r.task === "Small" ? "tiny\n\nreport" : big(r.task)), over: { lead_review: (o) => {
      const files = [...o.prompt.matchAll(/The whole report: (.+)/g)].map((m) => m[1].trim()); seen = files.map((f) => fs.readFileSync(f, "utf8")); dirs = o.readOnlyDirs; assert.match(o.prompt, /tiny\n\s*\n? *report/); return undefined; } } }) });
    await h.go(); const job = await h.finish("kept"); assert.equal(seen.length, 2); assert.ok(seen[0].includes("START Big") && seen[0].includes("END Big")); const folder = path.join(h.dataDir, "studio_reports", job.id);
    assert.ok(dirs.map((d) => path.resolve(d)).includes(path.resolve(folder))); assert.ok(!dirs.some((d) => path.resolve(d) === path.resolve(h.dataDir))); assert.equal(fs.existsSync(folder), false);
    const p = h.of("lead_review")[0].o.prompt; assert.ok(p.includes("START Big two") && p.includes("END Big two")); assert.ok((p.match(/\[Truncated at \d+\/\d+ chars\]/g) || []).length === 2);
  });
  test("a blocked task is settled only by the finished task that names it", async () => {
    const run = async (named) => {
      const h = await makeHive({ run: script({ to: [dept()], plans: { UI: [audit("Check logs")] }, worker: (_, r) => (r.task === "Check logs" ? { ok: false, text: "", error: "exit code 3" } : "found them"), over: { lead_review: (o) => (/Check logs again/.test(o.prompt) ? undefined
        : `${json("DEPT_REPORT", { status: "rework", summary: "one more" })}\n\n${json("DEPT_DISPATCH", { tasks: [audit("Check logs again", named ? { replaces: ["Check logs"] } : {})] })}`) } }) });
      await h.go(); return (await h.finish("kept")).reason;
    };
    const [yes, no] = await Promise.all([run(true), run(false)]); assert.equal(yes, "Audit finished. The job changed no files."); assert.match(no, /some checks of UI did not finish/);
  });
  test("needsShell goes to the seat with a read-only shell; a named seat without one is refused before it starts", async () => {
    const h = await makeHive({ run: script({ to: [dept()], plans: { UI: [audit("Compare branches", { needsShell: true }), audit("By hand", { needsShell: true, provider: "claude" }), audit("Read only")] }, worker: () => "ok" }) });
    await h.go(); await h.finish("kept"); const by = Object.fromEntries(h.of("worker").map((r) => [r.task, r.provider])); assert.equal(by["Compare branches"], "codex"); assert.equal(by["By hand"], undefined, "never launched, never swapped");
    const t = h.tasks().find((x) => JSON.parse(typeof x.brief === "string" ? x.brief : JSON.stringify(x.brief)).name === "By hand"); assert.equal(t.status, "blocked"); assert.match(t.summary, /no read-only shell/); assert.match(texts(h), /again without a fixed seat/); assert.doesNotMatch(t.summary, /quota/);
    assert.match(h.of("plan")[0].o.prompt, /read-only shell/); 
  });
  test("no seat with a read-only shell: that task is blocked with the reason, the job goes on", async () => {
    const h = await makeHive({ router: { enabled: { codex: false } }, run: script({ to: [dept()], plans: { UI: [audit("Compare", { needsShell: true }), audit("Read")] }, worker: () => "ok" }) });
    await h.go(); await h.finish("kept"); assert.deepEqual(h.of("worker").map((r) => r.task), ["Read"]); assert.ok(h.tasks().some((t) => t.status === "blocked" && /read-only shell/.test(t.summary))); assert.doesNotMatch(texts(h), /fixed seat|Free that seat/, "nobody named a seat"); assert.match(texts(h), /Free a seat that can do it/);
  });
});

// ------------------------------------------------------------------ 6b) folder cards
describe("6) folder cards never promise what cannot happen", () => {
  const APPDATA = ["C:", "Users", "someone", "AppData", "Roaming", "HivemindDesktop"].join("\\");
  const answer = (reply, reqs) => `REPLY_TO_USER:\n${reply}\n\nDISPATCH_PLAN:\n[]${reqs ? `\n\n${json("PERMISSION_REQUESTS", reqs)}` : ""}`;
  test("partition keeps the refused ones; the old function answers as before", () => {
    const raw = [{ kind: "folder_access", path: APPDATA, label: "Read it" }, { kind: "folder_access", path: "C:\\logs" }, { kind: "folder_access", path: "logs" }, { kind: "nope" }, { kind: "web_search" }];
    const p = partitionPermissionRequests(raw); assert.deepEqual(p.accepted, cleanPermissionRequests(raw)); assert.deepEqual(p.accepted.map((r) => r.kind), ["folder_access", "web_search"]); assert.deepEqual(p.refused.map((r) => r.path), [APPDATA, "logs"]); assert.match(p.refused[0].reason, /appdata/); assert.match(p.refused[1].reason, /not a full path/);
    assert.deepEqual(parseQueenOutput(answer("x", raw)).refusedPermissions.length, 2); assert.match(QUEEN_FORMAT, /AppData/); assert.match(QUEEN_FORMAT, /Studio departments never get it/);
  });
  test("what counts as a promise", () => {
    for (const s of ["Please click **Allow** on the folder-access card below for `C:\\x`.", "Approve the folder access card and I go on.", "Click the folder card below.", "I can't read it until you click the folder-access card below.", "I can’t open that folder, so press Allow on the folder card below.", "Without clicking the folder card below I cannot go on."]) assert.equal(promisesFolderCard(s), true, s);
    for (const s of ["There is no folder-access card for that folder.", "There is no folder card below.", "You do not need to click the folder card.", "I answered without a folder card, see above.", "The folder card below won't work for AppData.", "I read the folder below.", "Folder access works like this.", ""]) assert.equal(promisesFolderCard(s), false, s);
  });
  const chat = async (reply, reqs, text = "hello", before = null) => { const h = await makeHive({ run: script({ over: { queen: () => answer(reply, reqs) } }) }); before?.(h); await h.orch.handleMessage(h.tid, text); return { h, list: h.messages(), notes: h.messages().filter((m) => m.meta?.permissionRefused), cards: h.messages().filter((m) => m.meta?.permission) }; };
  test("a refused folder gives one plain line after her answer and no card", async () => {
    const { list, notes, cards } = await chat("Click Allow on the folder-access card below.", [{ kind: "folder_access", path: APPDATA }]);
    assert.equal(cards.length, 0); assert.equal(notes.length, 1, "not a second line for the same promise"); assert.equal(notes[0].role, "system"); assert.match(notes[0].text, /no approval card was made/); assert.ok(list.findIndex((m) => m.role === "queen") < list.indexOf(notes[0]));
  });
  test("a promise without a request is corrected; a real or waiting card is not", async () => {
    const none = await chat("Please click Allow on the folder-access card below."); assert.equal(none.notes.length, 1); assert.match(none.notes[0].text, /nothing to click/);
    const logs = process.platform === "win32" ? "C:\\some-logs" : "/srv/some-logs"; const real = await chat("Please click Allow on the folder-access card below.", [{ kind: "folder_access", path: logs }]); assert.deepEqual([real.cards.length, real.notes.length], [1, 0]);
    const granted = await chat("I can't read it until you click the folder card below.", [{ kind: "folder_access", path: logs }], "hello", (h) => h.store.updateThread(h.tid, { allowedFolders: [logs] })); assert.equal(granted.cards.length, 0, "accepted, but that folder is open already"); assert.equal(granted.notes.length, 1); assert.match(granted.notes[0].text, /she can already read .*nothing to click/);
  });
  test("a blocked path the user only mentions gives no line", async () => {
    const dir = path.join(root, "AppData", "x"); fs.mkdirSync(dir, { recursive: true }); const r = await chat("I looked at it.", null, `what is in ${dir}?`); assert.equal(r.notes.length, 0);
  });
});

// ------------------------------------------------------------------ 6c) step checklists
describe("6) the step checklist ends with its job", () => {
  const cl = (...s) => ({ live: false, steps: s.map((status, i) => ({ title: `S${i}`, status })) }); const now = (c, status) => studioChecklist(c, status).steps.map((s) => s.status);
  test("finished, failed, stopped, paused and running again", () => {
    const c = cl("done", "in_progress", "pending"); assert.deepEqual(now(c, "ready"), ["done", "done", "pending"]); assert.deepEqual(now(c, "kept"), ["done", "done", "pending"]); assert.deepEqual(now(c, "failed"), ["done", "failed", "pending"]);
    assert.deepEqual(now(c, "stopped"), ["done", "skipped", "pending"]); assert.deepEqual(now(c, "parked"), ["done", "pending", "pending"]); assert.deepEqual(now(cl("done", "pending", "pending"), "working"), ["done", "in_progress", "pending"]);
    assert.equal(studioChecklist(c, "ready").live, false); const done = cl("done", "failed"); assert.equal(studioChecklist(done, "ready"), done, "nothing open, nothing written"); assert.equal(studioChecklist(null, "ready"), null);
    const twice = (...all) => all.reduce((x, s) => studioChecklist(x, s), c).steps.map((s) => s.status); assert.deepEqual(twice("ready", "ready", "merged"), ["done", "done", "pending"], "the same news settles nothing more"); assert.deepEqual(twice("parked", "stopped", "stopped"), ["done", "skipped", "pending"]); assert.deepEqual(twice("parked", "paused_on_restart", "working", "ready", "kept"), ["done", "done", "pending"]);
  });
  const STEPS = [{ title: "Look at it", status: "in_progress" }, { title: "Check it", status: "pending" }, { title: "Report it", status: "pending" }];
  const withSteps = (o = {}) => script({ to: [dept()], plans: { UI: [audit("Look")] }, worker: () => "ok", ...o, over: { queen: () => `REPLY_TO_USER:\nOn it.\n\n${json("STEPS", STEPS)}\n\n${json("DEPT_DISPATCH", { departments: [dept()] })}`, ...o.over } });
  const steps = (h) => { const c = h.messages().find((m) => m.meta?.stepChecklist)?.meta.stepChecklist; assert.equal(c?.live, false, "never live, so a restart does not end a paused job's list"); return c.steps.map((s) => s.status); };
  test("a real job: done at the end; pending while paused, running after Resume, skipped when stopped", async () => {
    const a = await makeHive({ run: withSteps() }); await a.go(); await a.finish("kept"); assert.deepEqual(steps(a), ["done", "pending", "pending"]);
    let open; const gate = new Promise((r) => { open = r; }); let hold = true; let runs = 0;
    const b = await makeHive({ run: withSteps({ worker: async () => { runs++; if (hold) await gate; return "ok"; } }) });
    const { id } = await b.go(); await until(() => runs === 1, "the bee"); assert.deepEqual(steps(b), ["in_progress", "pending", "pending"]); b.store.setProtocol("wind_down"); open(); await b.finish("parked"); assert.deepEqual(steps(b), ["pending", "pending", "pending"]);
    await b.restart(); assert.deepEqual(steps(b), ["pending", "pending", "pending"]); b.store.setProtocol("full_tilt"); b.studio.resumeJob(id, { userInitiated: true }); assert.deepEqual(steps(b), ["in_progress", "pending", "pending"]); await b.finish("kept"); assert.deepEqual(steps(b), ["done", "pending", "pending"]);
  });
  test("a stopped and a failed job", async () => {
    let started = false; const s = await makeHive({ run: withSteps({ worker: () => { started = true; return new Promise(() => {}); } }) }); const { id } = await s.go(); await until(() => started, "the bee"); await s.studio.stopJob(id, "now"); await s.studio.whenDone(id); assert.deepEqual(steps(s), ["skipped", "pending", "pending"]);
    const f = await makeHive({ run: withSteps({ over: { lead_review: () => json("DEPT_REPORT", { status: "blocked", summary: "No" }) } }) }); await f.go(); await f.finish("failed"); assert.deepEqual(steps(f), ["failed", "pending", "pending"]);
  });
});

// ------------------------------------------------------------------ 6d) counts and cards
describe("6) counts say who is really working", () => {
  const d = (id, status, o = {}) => ({ id, name: id, status, ...o }); const all = [d("a", "working"), d("b", "blocked"), d("c", "failed"), d("d", "paused"), d("e", "done"), d("f", "idle", { activeWorkerCount: 1 }), d("g", "climb"), d("h", "idle")];
  test("blocked, failed and paused departments are not active, but blocked ones stay in front", () => {
    assert.deepEqual(busyDepts(all).map((x) => x.id), ["a", "f", "g"]); assert.equal(isDeptBusy(all[1]), false); assert.equal(isDeptActive(all[1]), true); assert.ok(activeDepts(all).some((x) => x.id === "b")); assert.match(studioHeadHtml({ departments: all }), /Studio · 3 active · 1 blocked · 1 failed · 1 paused</);
    assert.match(beesHtml([], { now: 1, studio: { enabled: true, departments: [all[1]] } }), /<b>0<\/b> Active/);
  });
  test("the Hive View footer names paused and failed rooms separately", () => {
    const footer = macroHtml({ departments: [d("p", "paused"), d("f", "failed")] }).split("<footer")[1];
    assert.doesNotMatch(footer, /2 idle/);
    assert.match(footer, /2 Departments \(0 active · 1 paused · 1 failed · 0 idle\)/);
  });
  test("the Hive View footer counts busy rooms, names blocked ones, and the Idle filter never holds one", () => {
    assert.match(macroHtml({ departments: all }), /8 Departments \(3 active · 1 blocked · 1 paused · 1 failed · 2 idle\)/); assert.match(macroHtml({ departments: [all[0], all[7]] }), /2 Departments \(1 active · 1 idle\)/);
    const more = [...all, d("i", "idle")]; assert.match(studioBarHtml({ sub: "hive", enabled: true, departments: more }), /Active \(4\)[^]*Idle \(5\)/); assert.doesNotMatch(macroHtml({ departments: more, filter: "idle" }), /data-room="b"/); assert.match(macroHtml({ departments: more, filter: "active" }), /data-room="b"/);
  });
  test("an open department says what is true", () => {
    const line = (x) => /bz-dept-task">([^<]*)</.exec(deptRowHtml(x, { openDepts: [x.id] }))[1]; assert.deepEqual(all.map(line), ["Working…", "Blocked — needs attention.", "Last job failed", "Paused", "Finished", "Working…", "Working…", "Nothing running in this department."]); assert.equal(line(d("x", "blocked", { currentTask: "old task" })), "Blocked — needs attention."); assert.equal(line(d("x", "working", { currentTask: "Draw it" })), "Draw it");
  });
  test("a job that waits for a login can be stopped without losing its reports", () => {
    const html = pausedJobCardHtml({ job: { id: "j", status: "parked", reason: "Claude is not signed in.", signedOutParked: true } }); assert.match(html, />Stop and keep reports</); assert.match(html, />Resume</); assert.match(pausedJobCardHtml({ job: { id: "j", status: "parked" } }), />Stop job now</);
  });
});
