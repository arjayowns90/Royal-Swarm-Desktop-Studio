// v2.12.2 (WRK-30): a tool call that headless agy refused. Fake CLIs and temporary repositories only.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";

import { classifyWorkerFailure } from "../server/orchestrator.mjs";
import { createStreamParser } from "../server/runners.mjs";
import { agyWorktreeNote, gitFacts } from "../server/tool_denied.mjs";
import { T, closeAll, json, makeHive, script, write } from "./v2120_studio_rig.mjs";

after(closeAll);
const DOT_GIT = "C:/x/wt/.git";
const DENIED = (text = "") => ({ ok: false, text, error: `agy headless permission denied (ReadFile: ${DOT_GIT})`, deniedActions: [{ display_name: "ReadFile" }], deniedTools: [{ tool: "read_file", path: DOT_GIT }] });
const GEMINI_FIRST = { order: ["gemini", "claude", "codex"] };
const seats = (h, kind) => h.of(kind).map((r) => r.provider);

/** The event stream of a refused call, as agy 's headless mode writes it. */
function stream({ before = "", response = "", after: later = "" }) {
  const p = createStreamParser("agy"); const step = (o) => p.push(JSON.stringify({ event: "step_update", step_update: o }));
  if (before) step({ step_index: 1, step_type: "agent_response", text_delta: before });
  step({ step_index: 2, step_type: "tool", state: "ERROR", tool_name: "read_file", tool_info: { parameters: { AbsolutePath: DOT_GIT }, error: { message: "permission check failed for read_file: user denied permission" } } });
  if (later) step({ step_index: 3, step_type: "agent_response", text_delta: later });
  p.push(JSON.stringify({ event: "result", result: { status: "SUCCESS", response, denied_actions: [{ display_name: "ReadFile" }] } })); return p.finish();
}

describe("recognising it", () => {
  test("the refused path is known, and only text after the refusal is an answer", () => {
    const blank = stream({}); assert.equal(blank.isError, true); assert.deepEqual(blank.deniedTools, [{ tool: "read_file", path: DOT_GIT }]); assert.match(blank.error, /ReadFile: C:\/x\/wt\/\.git/);
    const cut = stream({ before: "Let me look.", response: "Let me look." }); assert.equal(cut.isError, true); assert.equal(cut.text, "Let me look."); assert.match(cut.error, /only a partial answer/);
    const whole = stream({ before: "Let me look.", after: "All done.", response: "All done." }); assert.equal(whole.isError, false); assert.equal(whole.error, null);
    assert.equal(classifyWorkerFailure(DENIED()), "tool_denied"); assert.equal(classifyWorkerFailure({ ...DENIED(), stopped: true }), null);
  });
});

describe("Hive Studio", { concurrency: 4 }, () => {
  test("a Lead: named, then another seat, and the job finishes", async () => {
    let first = null; const h = await makeHive({ router: GEMINI_FIRST, run: script({ plans: { UI: [T("Work")] }, over: { lead_review: (o, rec) => (rec.provider === (first ||= rec.provider) ? DENIED() : undefined) } }) });
    await h.go(); await h.finish(); const lead = seats(h, "lead_review"); assert.deepEqual(lead.slice(0, 2), [first, first]); assert.equal(lead.length, 3); assert.notEqual(lead[2], first);
    assert.doesNotMatch(h.of("lead_review")[0].o.prompt, /was refused/); for (const r of h.of("lead_review").slice(1)) assert.match(r.o.prompt, /read_file on C:\/x\/wt\/\.git/);
  });
  test("a Lead refused everywhere: parked with Resume, never failed, and Resume finishes it", async () => {
    let on = true; const h = await makeHive({ router: GEMINI_FIRST, run: script({ plans: { UI: [T("Work")] }, over: { lead_review: () => (on ? DENIED("Half a report") : undefined) } }) });
    await h.go(); const job = await h.finish("parked"); assert.match(job.reason, /refused 3 times/); assert.equal(h.of("lead_review").length, 3); assert.equal(h.of("queen_review").length, 0);
    const notes = h.rows() && h.store.getMessages(h.studio.jobs(h.pid) && h.rows().listDepartments(h.pid)[0].threadId).filter((m) => /Half a report/.test(m.text)); assert.ok(notes.length); for (const m of notes) assert.match(m.text, /^Partial answer, not used/);
    on = false; h.studio.resumeJob(job.id, { userInitiated: true }); await h.finish();
  });
  test("a worker: attempt 2 names the path, a second refusal moves to the next seat", async () => {
    const h = await makeHive({ router: GEMINI_FIRST, run: script({ plans: { UI: [T("Work")] }, worker: (o, rec) => (rec.provider === "gemini" ? DENIED("Half") : undefined) }) });
    await h.go(); await h.finish(); const w = seats(h, "worker"); assert.deepEqual(w.slice(0, 2), ["gemini", "gemini"]); assert.equal(w.length, 3); assert.notEqual(w[2], "gemini");
    assert.match(h.of("worker")[1].o.prompt, /read_file on C:\/x\/wt\/\.git/); assert.deepEqual(h.tasks().map((t) => t.status), ["done"]);
  });
  test("a worker refused everywhere: the job is parked, and Resume runs the task again", async () => {
    let on = true; const h = await makeHive({ router: GEMINI_FIRST, run: script({ plans: { UI: [T("Work")] }, worker: () => (on ? DENIED("Half") : undefined) }) });
    await h.go(); const job = await h.finish("parked"); assert.match(job.reason, /Click Resume/); assert.equal(h.of("worker").length, 3); assert.equal(h.tasks().some((t) => t.status === "done"), false);
    on = false; h.studio.resumeJob(job.id, { userInitiated: true }); await h.finish(); assert.equal(h.of("worker").length, 4);
  });
  test("agy is told about .git, the branch and the status in a worktree, and other seats are not", async () => {
    const h = await makeHive({ router: GEMINI_FIRST, run: script({ plans: { UI: [T("Work")] } }) }); await h.go(); await h.finish(); const p = h.of("worker")[0].o.prompt;
    assert.match(p, /`\.git` is off limits/); assert.match(p, /- Branch: hmd\//); assert.match(p, /- Git status when you started: clean/);
    assert.equal(agyWorktreeNote(h.dir, await gitFacts(h.dir)), "", "a normal project folder needs no note");
    const c = await makeHive({ router: { order: ["codex", "claude"] }, run: script({ plans: { UI: [T("Work")] } }) }); await c.go(); await c.finish(); assert.doesNotMatch(c.of("worker")[0].o.prompt, /off limits: never read/);
  });
});

test("a plain bee: once more with the path named, then the next seat", async () => {
  const bees = []; let asked = false;
  const h = await makeHive({ studio: { enabled: false }, depts: [], router: GEMINI_FIRST, run: async (kind, o, rec) => {
    if (asked && /PLAIN work/.test(o.prompt) && !/DISPATCH_PLAN/.test(o.prompt)) { bees.push({ seat: rec.provider, prompt: o.prompt }); if (rec.provider === "gemini") return DENIED("Half"); write(o.cwd, "ui/x.txt", "x\n"); return "done"; }
    if (asked) return "REPLY_TO_USER:\nDone."; asked = true; return `REPLY_TO_USER:\nOn it.\n\n${json("DISPATCH_PLAN", [{ name: "One", task: "PLAIN work", taskType: "code", provider: "gemini", owns: ["ui"] }])}`; } });
  await h.orch.handleMessage(h.tid, "go"); assert.deepEqual(bees.slice(0, 2).map((b) => b.seat), ["gemini", "gemini"]); assert.equal(bees.length, 3); assert.notEqual(bees[2].seat, "gemini");
  assert.doesNotMatch(bees[0].prompt, /was refused/); for (const b of bees.slice(1)) assert.match(b.prompt, /read_file on C:\/x\/wt\/\.git/);
});
