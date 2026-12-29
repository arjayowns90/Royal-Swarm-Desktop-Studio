// v1.1.10 Wave 2, lane 2C: Start Work (B-06, B-12, B-37), the one planned.md reader (B-11, B-17, B-38, B-39) and chat words (B-09, B-10).
// Fake runners and temp folders only; no network, no window.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { detectChatStartIntent, detectProtocolChange, detectStopOrder } from "../server/chat_protocol.mjs";
import { parsePlannedDetailed } from "../server/index.mjs";
import { Orchestrator, PLAN_RUN_MAX_ATTEMPTS } from "../server/orchestrator.mjs";
import { planTextOf, planWavesOf, readPlanText, tickedBoxes } from "../server/plan_text.mjs";
import { planTextProblem } from "../server/plan_templates.mjs";
import { addPlannedItem, applyPlannedOps, StateStore, togglePlannedLine } from "../server/state_store.mjs";
import { tempDir } from "./temp_dirs.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const settle = async (ok) => { for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(ok(), "it did not settle"); };

// ============================================================ Start Work
/** A real store and Orchestrator. turn(n) plays the n-th Start Work turn: it may wait, tick boxes, or give a failure. */
function rig(plan, turn = () => ({ ok: true })) {
  const dir = tempDir("rsds-w2c-"); const file = path.join(dir, "planned.md"); fs.writeFileSync(file, plan);
  const store = new StateStore({ dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json") });
  const project = store.addProject({ name: "Demo", path: dir });
  const chat = (title) => store.addThread({ title, projectId: project.id });
  const orch = new Orchestrator({ store, launchStaggerMs: 0, getRouterState: async () => ({ providers: {} }), runners: { startRun() { throw new Error("no CLI in this test"); } },
    readPlanned: () => ({ exists: true, waves: planWavesOf(fs.readFileSync(file, "utf8")) }) });
  const sent = [];
  orch.handleMessageTurn = async (threadId, text, options, t) => { sent.push({ threadId, text }); return turn(sent.length, { threadId, turn: t }); };
  const tick = (n) => { let t = fs.readFileSync(file, "utf8"); for (let i = 0; i < n; i++) t = t.replace("[ ]", "[x]"); fs.writeFileSync(file, t); };
  return { store, orch, project, chat, sent, tick, file, start: (th, more) => orch.startPlanRun({ projectId: project.id, threadId: th?.id ?? null, ...more }), run: () => store.getPlanRun(project.id),
    idle: () => settle(() => !orch.busyThreadIds().length && !store.getPlanRun(project.id)?.active) };
}
const gate = () => { let open; const wait = new Promise((r) => { open = r; }); return { wait, open }; };
const ONE = "## Wave 1\n- [ ] a\n- [ ] b\n";

describe("B-06: one plan run per project", () => {
  test("a second chat is refused while the first works, hears which chat it is, and gets no turn and no new chat", async () => {
    const g = gate(); const r = rig(ONE, () => g.wait); const a = r.chat("Alpha"); const b = r.chat("Beta");
    assert.equal(r.start(a).started, true); await settle(() => r.sent.length === 1);
    const before = r.run(); const chats = r.store.state.threads.length;
    const no = r.start(b);
    assert.deepEqual([no.ok, no.reason, no.threadId, no.threadTitle], [false, "already_running", a.id, "Alpha"]); assert.match(no.message, /already runs in the chat “Alpha”/);
    assert.deepEqual(r.run(), before); assert.equal(r.sent.length, 1); assert.equal(r.store.state.threads.length, chats);
    g.open({ ok: false, error: "over" }); await r.idle();
  });
  test("both starts in the same tick give one turn", async () => {
    const g = gate(); const r = rig(ONE, () => g.wait); const got = [r.start(r.chat("A")), r.start(r.chat("B"))];
    assert.deepEqual(got.map((x) => x.ok), [true, false]); await settle(() => r.sent.length === 1); g.open({ ok: false, error: "over" }); await r.idle(); assert.equal(r.sent.length, 1);
  });
  test("working bees, a waiting queue, a quota wait and the wave's own card keep the run; an idle or deleted chat does not", () => {
    const make = () => { const r = rig(ONE); const a = r.chat("A"); const b = r.chat("B"); r.orch.submitMessage = () => ({ queued: false }); assert.equal(r.start(a).ok, true); return { r, a, b }; };
    const hold = {
      bees: ({ r, a }) => { r.orch.activeWorkerCount = (id) => (id === a.id ? 2 : 0); }, queue: ({ r, a }) => { r.orch.hasQueued = (id) => id === a.id; },
      quota: ({ r, a }) => { r.orch.quotaPaused.set(a.id, { text: "x", options: {}, at: 1 }); }, card: ({ r, a }) => { r.orch.pendingCard = (id) => (id === a.id ? "plan" : null); },
    };
    for (const [name, apply] of Object.entries(hold)) { const x = make(); apply(x); const no = x.r.start(x.b); assert.equal(no.reason, "already_running", name); assert.equal(x.r.run().threadId, x.a.id, name); }
    const quota = make(); hold.quota(quota); assert.match(quota.r.start(quota.b).message, /quota reset/);
    const idle = make(); assert.equal(idle.r.start(idle.b).started, true, "the first chat rests: Start may move"); assert.equal(idle.r.run().threadId, idle.b.id);
    const gone = make(); hold.bees(gone); gone.r.store.getThread = ((f) => (id) => (id === gone.a.id ? null : f.call(gone.r.store, id)))(gone.r.store.getThread); assert.equal(gone.r.start(gone.b).ok, true);
  });
  test("the route answers 409 with the reason, and the timer uses the same entry point", () => {
    const src = fs.readFileSync(path.join(ROOT, "server", "index.mjs"), "utf8");
    assert.match(src, /send\(res, r\.ok \? 200 : r\.reason === "no_project" \? 404 : 409, r\)/);
  });
});

describe("B-12: a second click changes nothing", () => {
  test("during pass 1: the error of pass 1 still ends the run, and the wave is not run again", async () => {
    const g = gate(); const r = rig(ONE, () => g.wait); const a = r.chat("A"); r.start(a); await settle(() => r.sent.length === 1);
    const before = r.run(); const again = r.start(a);
    assert.deepEqual([again.ok, again.started, again.alreadyRunning, again.planRun.attemptsOnWave], [true, false, true, 1]); assert.match(again.message, /already running/); assert.deepEqual(r.run(), before);
    g.open({ ok: false, error: "model crashed" }); await r.idle();
    assert.deepEqual([r.sent.length, r.run().status, r.run().reason], [1, "stopped", "error: model crashed"]);
  });
  test("a click during the last allowed pass does not give the wave three more", async () => {
    let r; r = rig("## Wave 1\n- [ ] a\n- [ ] b\n- [ ] c\n- [ ] d\n- [ ] e\n- [ ] f\n", () => { r.tick(1); r.start(r.a); return { ok: true }; }); r.a = r.chat("A"); r.start(r.a); await r.idle();
    assert.equal(r.sent.length, PLAN_RUN_MAX_ATTEMPTS); assert.equal(r.run().reason, "attempt cap");
  });
  test("armed behind an unrelated turn stays armed, and pass 1 starts when that turn ends", async () => {
    const g = gate(); const r = rig(ONE, (n) => (n === 1 ? g.wait : { ok: false, error: "enough" })); const a = r.chat("A");
    r.orch.submitMessage(a.id, { text: "something else" }); await settle(() => r.sent.length === 1);
    assert.equal(r.start(a).armed, true); const again = r.start(a); assert.deepEqual([again.armed, again.alreadyRunning, r.run().attemptsOnWave], [true, true, 0]);
    g.open({ ok: false, error: "not about the plan" }); await r.idle(); assert.equal(r.sent.length, 2); assert.equal(r.run().reason, "error: enough");
  });
  test("a turn that was stopped before the new Start cannot hold or end the new run", async () => {
    const g = gate(); const r = rig(ONE, (n) => (n === 1 ? g.wait : { ok: false, error: "enough" })); const a = r.chat("A"); r.start(a); await settle(() => r.sent.length === 1);
    r.store.setPlanRun(r.project.id, null); for (const t of r.orch.turns.get(a.id)) t.stopped = true; // the chat's Stop
    await new Promise((x) => setTimeout(x, 3)); assert.equal(r.start(a).armed, true);
    g.open({ ok: false, stopped: true }); await r.idle(); assert.equal(r.sent.length, 2, "the new run did start"); assert.equal(r.run().reason, "error: enough");
  });
});

describe("B-37: attempts are counted per wave, also when two have the same title", () => {
  const TWO = "## Fixes\n- [ ] a\n- [ ] b\n- [ ] c\n\n## Fixes\n- [ ] d\n- [ ] e\n";
  test("the second wave with the title gets its own attempts, and the plan completes", async () => {
    let r; r = rig(TWO, () => { r.tick(1); return { ok: true }; }); r.start(r.chat("A")); await r.idle(); assert.deepEqual([r.sent.length, r.run().status], [5, "completed"]);
  });
  test("a wave put in front does not reset the cap", async () => {
    let r; r = rig("## Big\n- [ ] a\n- [ ] b\n- [ ] c\n- [ ] d\n- [ ] e\n", (n) => { r.tick(1); if (n === 2) fs.writeFileSync(r.file, `## Done before\n- [x] z\n\n${fs.readFileSync(r.file, "utf8")}`); return { ok: true }; });
    r.start(r.chat("A")); await r.idle(); assert.deepEqual([r.sent.length, r.run().reason], [PLAN_RUN_MAX_ATTEMPTS, "attempt cap"]);
  });
  test("a title longer than the saved 300 characters is still the same wave", async () => {
    let r; r = rig(`## ${"long ".repeat(80)}\n- [ ] a\n- [ ] b\n- [ ] c\n- [ ] d\n- [ ] e\n`, () => { r.tick(1); return { ok: true }; }); r.start(r.chat("A")); await r.idle(); assert.equal(r.run().reason, "attempt cap");
  });
});

// ============================================================ planned.md
describe("B-11, B-17, B-38, B-39: one reader for planned.md", () => {
  const plan = (text) => { const f = path.join(tempDir("rsds-w2c-plan-"), "planned.md"); fs.writeFileSync(f, text); return f; }; const read = (f) => fs.readFileSync(f, "utf8");
  const titles = (t) => parsePlannedDetailed(t).map((w) => [w.title, w.done, w.total]);
  test("a byte mark hides no wave, stays in the file, and gives no second heading", () => {
    const text = "\uFEFF## Wave 1\n- [ ] a\n\n## Wave 2\n- [ ] b\n"; assert.deepEqual(titles(text), [["Wave 1", 0, 1], ["Wave 2", 0, 1]]);
    const f = plan(text); addPlannedItem(f, { waveTitle: "Wave 1", text: "c" }); assert.equal(read(f), "\uFEFF## Wave 1\n- [ ] a\n- [ ] c\n\n## Wave 2\n- [ ] b\n");
    togglePlannedLine(f, 1, true, { expectText: "a" }); assert.ok(read(f).startsWith("\uFEFF## Wave 1\n- [x] a\n")); assert.equal(planTextProblem("\uFEFF# Plan\n"), planTextProblem("# Plan\n"));
  });
  test("boxes and headings inside a closed fence are examples; an open fence hides nothing", () => {
    for (const f of ["```", "~~~", "````"]) assert.deepEqual(titles(`## Real\n- [ ] a\n${f}md\n## Example\n- [ ] no\n- [x] no\n${f}\n- [x] b\n`), [["Real", 1, 2]], f);
    assert.deepEqual(titles("## Real\n- [ ] a\n```\n## Next\n- [ ] b\n"), [["Real", 0, 1], ["Next", 0, 1]]);
    assert.deepEqual(titles("## Real\n````\n```\n- [ ] no\n```\n````\n- [ ] a\n"), [["Real", 0, 1]], "a short fence does not close a long one");
    const text = "## Real\n```\n- [ ] ship it\n```\n- [ ] ship it\n"; const f = plan(text); assert.throws(() => togglePlannedLine(f, 2, true)); assert.equal(read(f), text);
    applyPlannedOps(f, { ops: [{ op: "tick", match: "ship it" }], queenSignedOff: true }); assert.equal(read(f), "## Real\n```\n- [ ] ship it\n```\n- [x] ship it\n");
    assert.equal(tickedBoxes("- [x] a\n```\n- [x] b\n```\n1. [x] c\n"), 2);
  });
  test("numbered boxes count and can be ticked", () => {
    const f = plan("## W\n1. [ ] one\n2) [ ] two\n- [ ] three\n"); assert.deepEqual(titles(read(f)), [["W", 0, 3]]);
    togglePlannedLine(f, 1, true); togglePlannedLine(f, 2, true); assert.equal(read(f), "## W\n1. [x] one\n2) [x] two\n- [ ] three\n");
  });
  test("a tick changes one character, whatever line endings the file mixes", () => {
    const text = "## W\r\n- [ ] a\n- [ ] b\r\n\r\ntext\n- [ ] c"; const f = plan(text); togglePlannedLine(f, 2, true); assert.equal(read(f), text.replace("[ ] b", "[x] b"));
    togglePlannedLine(f, 2, false); assert.equal(read(f), text); assert.equal(planTextOf(readPlanText(text)), text);
  });
  test("20,000 fence marks are read in a moment", () => {
    const t0 = performance.now(); readPlanText("```\n~~~~\n".repeat(10_000)); readPlanText(Array.from({ length: 400 }, (_, i) => "`".repeat(403 - i)).join("\n")); assert.ok(performance.now() - t0 < 1500);
  });
  test("Studio counts its ticks with the same reader", () => { assert.match(fs.readFileSync(path.join(ROOT, "server", "studio.mjs"), "utf8"), /tickedBoxes\(/); });
});

// ============================================================ chat words
describe("B-09: a bug report starts nothing", () => {
  const START_NO = [
    "The stop button is broken, the bees keep going", "When I click it, nothing happens and the bees keep going", "Please fix the Proceed button",
    "The log says \"proceed\" and then it crashes", "The app crashes on start now", "Fix the crash on start up again", "The animation doesn't stop, it just keeps going",
    "The Start Work button should say go ahead", "full tilt button is broken", "I hate that it says let's go on the splash", "Explain the run it button",
    "The spinner keeps on spinning, keep going is what the label says", "Why does it keep going", "the export fails when I run the tests", "normal mode is broken",
    "To reproduce, open the panel and click start now", "Steps to reproduce:\n1. open the app\n2. run it\n3. it crashes", "the workers just keep going and never stop",
    "Every time I run the tests it crashes", "the go ahead label is cut off", "The page says 'proceed' twice",
  ];
  const START_YES = [
    "go ahead and run those", "Looks good go ahead", "The plan looks good go ahead", "let the bees keep going", "I want the bees to start working", "come on start the build",
    "you have the go ahead", "got it go ahead", "I said go ahead", "go ahead label them", "the tests passed keep going", "Don't stop, keep going", "Wait, actually go ahead",
    "make sure the bees keep going", "I like it, let's go", "Fix the Proceed button, go ahead", "go ahead switch to normal", "fix the login bug and start working",
    "the bees can start working now", "normal mode is what I want", "after that start the build", "can I get the bees to start working",
  ];
  test("descriptions, labels, quotes and steps are no start", () => { for (const t of START_NO) assert.equal(detectChatStartIntent(t), null, t); });
  test("real orders still start, also without commas (dictation)", () => { for (const t of START_YES) assert.ok(detectChatStartIntent(t), t); });
  test("a button's name does not choose the mode", () => { assert.equal(detectChatStartIntent("kick it off, the full tilt button is broken").protocol, null); });
});
describe("B-10: describing a bug does not switch the protocol", () => {
  const CHANGE_NO = [
    "don't end now", "should we wind down?", "normal mode is broken", "The volume slider is at max, open it and set it to normal", "Make the text bold, then set it back to normal",
    "To reproduce the crash, open the app and press end now", "Write a test that opens the panel and then hit wind down", "When the window is small, the header should go back to normal",
    "The video plays fast then goes back to normal", "Fix the zoom so it gets back to normal", "Find the code for the toggle and turn it on to full tilt",
    "Steps to reproduce:\n1. open the app\n2. press end now", "Steps to reproduce:\n1. open the app\n2. switch to full tilt\n3. it hangs",
    "Open the settings and switch to full tilt, it crashes", "In Chrome, switch to normal mode", "switch to normal mode in Excel", "fix 'switch to full tilt' in chat",
    "The label is red. Set it to normal", "make the font bigger and set it back to normal", "click the menu and hit end now",
  ];
  const CHANGE_YES = {
    "fix the header and switch to full tilt": "full_tilt", "end now": "end_now", "put it in full tilt": "full_tilt", "ok, put it in full tilt": "full_tilt", "set it to normal": "normal",
    "ok set it back to normal please": "normal", "In the meantime, switch to full tilt": "full_tilt", "finish the header and then go back to normal": "normal",
    "open a PR and switch to full tilt": "full_tilt", "fix the header and put the hive in full tilt": "full_tilt", "fix the header and go full tilt": "full_tilt", "press end now": "end_now",
    "Looks good, put it in full tilt": "full_tilt", "Great work on the header, now put it in full tilt": "full_tilt", "fix the header and hit full tilt": "full_tilt",
    "switch to normal": "normal", "reproduce the bug and switch to full tilt": "full_tilt", "fix the login bug, then wind down": "wind_down", "Thanks! Set the protocol to normal": "normal",
  };
  const STOP = {
    "stop all bees": 1, "don't stop all bees": 0, "stop all bees?": 0, "stop everything from shaking": 0, "\"stop all bees\" is the label": 0, "stop everything": 1,
  };
  test("steps, other things, other apps and quotes switch nothing", () => { for (const t of CHANGE_NO) assert.equal(detectProtocolChange(t), null, t); });
  test("orders still switch", () => { for (const [t, p] of Object.entries(CHANGE_YES)) assert.equal(detectProtocolChange(t)?.protocol, p, t); });
  test("the stop order is unchanged", () => { for (const [t, yes] of Object.entries(STOP)) assert.equal(Boolean(detectStopOrder(t)), Boolean(yes), t); });
});
