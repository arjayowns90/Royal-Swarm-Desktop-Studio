import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRoyalSky, LOOK_MAX_AGE_MS, RESULT_TIMEOUT_MS } from "../server/royal_sky.mjs";
import { isLongRequest, readPlan, buildPlanPrompt, planTask } from "../server/royal_sky_planner.mjs";
import { NO_EFFORT } from "../server/runners.mjs";
import { classifyAction } from "../server/royal_sky_safety.mjs";
import * as Safety from "../server/royal_sky_safety.mjs";
import { findBrowser } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { SKY_SHELL_JS, skyDemoOptions } from "../scripts/royal_sky_demo.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import * as D from "../server/royal_sky_dsl.mjs";
import { tempDir } from "./temp_dirs.mjs";
import { workDir } from "./work_dirs.mjs";

test("control names agree with the native point check", () => {
  for (const [name, expected] of JSON.parse(fs.readFileSync(new URL("./fixtures/royal_sky_names.json", import.meta.url)))) {
    const clean = (name) => D.normalizeElements([{ name, role: "Button", rect: [0, 0, 10, 10], password: false }])[0].name;
    const once = clean(name);
    assert.equal(once, expected);
    assert.equal(clean(once), once);
  }
});

const root = workDir("rsds-sky118-");
const button = (name, x = 0, role = "Button") => ({ name, role, rect: [x, 0, x + 40, 20], password: false, enabled: true });
const win = { hwnd: "1", title: "Notes", process: "notepad.exe", rect: [0, 0, 800, 600], elevated: false };
const look = { width: 1000, height: 600, captureId: "a", targetHwnd: "1", windows: [win], elements: [button("Save"), button("More", 60)], focusPassword: false };
function engine(t, options = {}) {
  const dataDir = tempDir("data-", root);
  let time = 1000;
  const sky = createRoyalSky({ dataDir, ...skyDemoOptions(), now: () => time, ...options });
  t.after(() => sky.close());
  sky.settings({ mode: "approve_each" });
  const observe = (extra) => sky.observe({ ...look, ...extra });
  observe();
  const steps = () => sky.snapshot().plan.steps;
  const command = (text, extra) => sky.command({ text, ...extra });
  const approve = (rest = false) => sky.approve({ stepId: steps()[0].id, sig: steps()[0].sig, rest });
  return { sky, dataDir, observe, steps, command, approve, tick: (n) => { time += n; } };
}
const code = (code) => (e) => e.code === code;

test("a locked card cannot approve any other card", async (t) => {
  const e = engine(t);
  await e.command("press enter\nscroll up");
  await assert.rejects(e.approve(true), code("alone"));
  assert.deepEqual(e.steps().map((s) => s.state), ["pending", "pending"]);
});

test("signed controls include both drag ends and allow an empty destination", async (t) => {
  const e = engine(t);
  for (const [text, names] of [["click #1", ["Save"]], ["drag #1 to #2", ["Save", "More"]], ["drag 20 10 300 140", ["Save", null]]]) {
    await e.command(text);
    assert.equal(e.steps()[0].risk, "medium");
    const p = JSON.parse((await e.approve()).ticket.payload);
    assert.deepEqual(p.expect.map((x) => x?.name ?? null), names);
    assert.deepEqual(p.expect[0], { name: "Save", role: "Button", rect: [0, 0, 40, 20] });
  }
});

test("a risky word beyond the signed name still locks the step", async (t) => {
  const e = engine(t);
  e.observe({ elements: [button("a".repeat(72) + " Delete")] });
  await e.command("click #1");
  const [step] = e.steps();
  assert.equal(step.risk, "high");
  assert.equal(step.lock, true);
  assert.ok(step.codes.includes("final"));
  assert.equal(JSON.parse((await e.approve()).ticket.payload).expect[0].name, "a".repeat(60));
});

test("focus Explorer skips the taskbar and selects the folder", async (t) => {
  const e = engine(t);
  const explorer = { ...win, process: "explorer.exe" };
  e.observe({ windows: [{ ...explorer, title: "", desktop: true }, { ...explorer, hwnd: "2", title: "Downloads - File Explorer" }] });
  await e.command("focus Explorer");
  assert.equal(e.steps()[0].window.title, "Downloads - File Explorer");
  assert.equal(e.steps()[0].hint, null);
});

test("a Document in a browser needs its own click", () => {
  for (const process of ["chrome", "notepad", "wordpad", "winword", "onenote"]) {
    const risk = classifyAction({ type: "click" }, { window: { ...win, process: process + ".exe" }, element: button("Page", 0, "Document") });
    assert.equal(risk.codes.includes("unknown_control"), process === "chrome");
    if (process === "chrome") assert.equal(risk.lock, true);
  }
});

test("focus ranks title, program, prefix and substring, front first even on another display", async (t) => {
  const e = engine(t);
  const list = ["My Note", "Note one", "Note two", "Other", "Note"].map((title, i) =>
    ({ ...win, title, hwnd: String(i + 1), process: i === 3 ? "note.exe" : "other.exe", rect: [-800, 0, 0, 600] }));
  for (const [count, expected] of [[5, "Note"], [4, "Other"], [3, "Note one"], [1, "My Note"]]) {
    e.observe({ windows: list.slice(0, count) });
    await e.command("focus Note");
    assert.equal(e.steps()[0].window.title, expected);
    assert.equal(Boolean(e.steps()[0].hint), count > 1);
  }
});

test("typing alone gets more time", async (t) => {
  const e = engine(t);
  await e.command("type hello"); await e.approve(); e.tick(RESULT_TIMEOUT_MS + 200);
  assert.equal(e.steps()[0].state, "running");
  e.tick(1); assert.equal(e.steps()[0].state, "failed");
});

test("badge hover and drag round-trip, quoted typing splits before keys", async (t) => {
  const e = engine(t);
  for (const text of ["hover #2", "drag #1 to #2", 'type #2 "more"']) assert.equal(D.formatAction(D.parseLine(text)), text);
  assert.deepEqual(D.parseLine("hover 1 2"), D.parseLine("move 1 2"));
  assert.equal(D.parseLine("type #4 hello").text, "#4 hello");
  await e.command('hover #2\ndrag #1 to #2\ntype #2 "hello\\tworld"');
  assert.deepEqual(e.steps().map((s) => s.type), ["move", "drag", "click", "type", "press", "type"]);
  e.observe({ elements: [button("More", 120), button("Save", 200)] });
  assert.equal(e.steps()[1].line, "drag 220 10 140 10");
  assert.equal(e.steps()[0].line, "move 140 10");
});

test("strokes are bounded and locked, including workflows, and blocked in generated plans", async (t) => {
  const e = engine(t);
  const line = "stroke 10 10 80 10 300 300";
  for (const s of ["stroke 1 1", "stroke 1 1 2", "stroke 1 1 1000 0", "stroke " + "1 2 ".repeat(65)]) assert.throws(() => D.parseLine(s, look));
  assert.equal(D.parseLine("stroke " + "1 2 ".repeat(64)).points.length, 64);
  assert.equal(D.formatAction(D.parseLine(line)), line);
  assert.match(readPlan(line)[0].error, /workflow/);
  assert.doesNotMatch(buildPlanPrompt({ request: "save" }), /stroke/);
  const { workflow } = e.sky.workflows.save({ name: "Path", steps: line });
  assert.equal(e.sky.workflows.preview({ id: workflow.id }).steps[0].lock, true);
  await e.command(line);
  const ticket = JSON.parse((await e.approve()).ticket.payload);
  assert.ok(ticket.confirmed && ticket.sensitive);
  assert.deepEqual(ticket.action.points[1], [80, 10]);
  e.observe({ elements: [{ ...button("", 60), password: true }] });
  await e.command(line); assert.equal(e.steps()[0].state, "blocked");
  await e.command("stroke 1 1 801 1 2 2"); assert.equal(e.steps()[0].state, "blocked");
});

test("dictation punctuation yields to an exact control name", () => {
  const match = (elements) => D.matchTarget("Click Save.", D.indexBadges(elements), elements);
  assert.equal(match(look.elements).action.n, 1);
  assert.equal(match([button("Save"), button("Save.", 80)]).action.n, 2);
});

test("an unnumbered twin keeps the next twin's badge", () => {
  const elements = [button("Save", 0, "Text"), button("Save", 7)];
  assert.equal(D.matchTarget("click Save", D.indexBadges(elements), elements).action.n, 1);
});

test("only coordinate-like stroke errors are refused locally", async (t) => {
  const requests = [];
  const e = engine(t, { planTask: async ({ request }) => { requests.push(request); return { steps: readPlan("press down") }; } });
  await assert.rejects(e.command("stroke 10,10"), code("invalid_args"));
  assert.equal((await e.command("stroke the brush tool")).kind, "plan");
  assert.deepEqual(requests, ["stroke the brush tool"]);
});

test("exact local names include unnumbered duplicates, exclude prefixes and truncated lists", () => {
  const match = (text, elements) => D.matchTarget(text, D.indexBadges(elements), elements);
  assert.equal(match("click Save", [button("Save As")]), null);
  assert.equal(match("right click on the save button", look.elements).action.button, "right");
  assert.equal(match("double click Save", look.elements).action.count, 2);
  assert.equal(match("click Save link", look.elements), null);
  assert.equal(match("click Save", [button("Save"), button("Save", 8)]).action.n, 1);
  assert.match(match("click Save", [button("Save"), button("Save", 80)]).action.question, /#1.*#2/);
  const many = Array.from({ length: 49 }, (_, i) => button(i % 48 ? String(i) : "Save", i * 50));
  assert.equal(match("click Save", many).action.type, "ask");
  assert.equal(match("click Save", Array(512).fill(button("Save"))), null);
});

test("pointing sends no input, fresh names make cards and stale names go to the planner", async (t) => {
  let calls = 0;
  const e = engine(t, { planTask: async () => { calls++; return { steps: readPlan("press down") }; } });
  const at = await e.command("where is Save?");
  assert.equal(at.control, "point"); assert.deepEqual(at.at, { x: 20, y: 10 }); assert.equal(at.state.plan, null);
  await e.command("click Save"); assert.equal(e.steps()[0].badge, 1); assert.equal(calls, 0);
  e.tick(LOOK_MAX_AGE_MS + 1); await e.command("click Save"); assert.equal(calls, 1);
});

test("five requests wait even while idle, retain coordinates and leave no saved words", async (t) => {
  const e = engine(t);
  const queue = { queue: true, coords: "norm1000" };
  for (const [i, text] of ['type "private-abc"', "move 500 500", "scroll down", "undo", "save"].entries()) {
    assert.equal((await e.command(text, queue)).position, i + 1);
  }
  assert.equal(e.sky.snapshot().plan, null);
  await assert.rejects(e.command("undo", queue), code("queue_full"));
  await assert.rejects(e.sky.queueNext({ auto: true }), code("unfinished"));
  const first = await e.sky.queueNext(); assert.equal(first.state.plan.steps[0].content, "private-abc");
  const r = await e.approve(); await assert.rejects(e.sky.queueNext(), code("busy"));
  e.sky.result({ stepId: r.step.id, ok: true });
  await assert.rejects(e.sky.queueNext(), code("look_first"));
  e.observe(); await e.sky.queueNext({ auto: true }); assert.equal(e.steps()[0].line, "move 500 300");
  assert.equal(e.sky.snapshot().queue.length, 3);
  const id = e.sky.snapshot().queue[1].id;
  assert.deepEqual(e.sky.queueRemove({ id }).queue.map((x) => x.text), ["scroll down", "save"]);
  e.sky.settings({ speakBack: false });
  assert.doesNotMatch(JSON.stringify(e.sky.snapshot().log) + fs.readFileSync(path.join(e.dataDir, "royal_sky.json")), /private-abc/);
  assert.deepEqual(e.sky.queueClear().queue, []);
});

test("echo, mode, resume, stop and shutdown cannot leave queued work", async (t) => {
  const e = engine(t); const q = { queue: true };
  e.sky.onSpoken("scroll down");
  assert.equal((await e.command("scroll down", { ...q, source: "voice" })).kind, "echo");
  for (const clear of [() => e.sky.settings({ mode: "dry_run" }), () => e.sky.resume(), () => e.command("stop", q)]) {
    await e.command("undo", q); assert.equal(e.sky.snapshot().queue.length, 1);
    await clear(); assert.equal(e.sky.snapshot().queue.length, 0);
  }
  e.sky.resume(); await e.command("undo", q); e.sky.close(); assert.deepEqual(e.sky.snapshot().queue, []);
});

test("switching mode clears waiting entries but keeps planning in the new mode", async (t) => {
  const pending = Promise.withResolvers();
  let signal;
  const e = engine(t, { planTask: (opts) => { signal = opts.signal; return pending.promise; } });
  const planning = e.command("plan my morning");
  await e.command("undo", { queue: true });
  const state = e.sky.settings({ mode: "dry_run" });
  pending.resolve({ steps: readPlan("press down") });
  const result = await planning;
  assert.equal(signal.aborted, false);
  assert.deepEqual(state.queue, []);
  assert.equal(result.state.plan.steps[0].state, "preview");
});

test("a promotion reserves its place until the planner returns", async (t) => {
  const pending = Promise.withResolvers();
  const e = engine(t, { planTask: () => pending.promise });
  const words = ["plan my morning", "undo", "save", "scroll down", "scroll up"];
  await e.command(words[0], { queue: true });
  const promotion = e.sky.queueNext();
  for (const word of words.slice(1)) await e.command(word, { queue: true });
  const overflow = e.command("redo", { queue: true });
  pending.reject(new Error("unavailable"));
  await Promise.all([assert.rejects(overflow, code("queue_full")), assert.rejects(promotion, /unavailable/)]);
  assert.deepEqual(e.sky.snapshot().queue.map((item) => item.text), words);
});

test("queued failures log only known error codes", async (t) => {
  const e = engine(t);
  for (const code of ["control_changed", "private_text"]) {
    e.observe();
    await e.command("type private_text", { queue: true });
    await e.sky.queueNext();
    const r = await e.approve();
    const { log } = e.sky.result({ stepId: r.step.id, ok: false, error: "private_text", code });
    assert.doesNotMatch(JSON.stringify(log), /private_text/);
    if (code === "control_changed") assert.equal(log[0].code, code);
  }
});

test("a queue entry never cancels planning or slips past an unanswered question", async (t) => {
  let finish;
  const e = engine(t, { planTask: ({ signal }) => new Promise((resolve) => {
    finish = () => { assert.equal(signal.aborted, false); resolve({ steps: readPlan('ask "Which one?"') }); };
  }) });
  const planning = e.command("plan my morning");
  await e.command("undo", { queue: true }); await assert.rejects(e.sky.queueNext(), code("busy"));
  finish(); await planning;
  await assert.rejects(e.sky.queueNext({ auto: true }), code("unfinished"));
  assert.equal(e.sky.snapshot().queue.length, 1);
});

test("only an unchanged window and empty control delta pause a batch", async (t) => {
  for (const [changedPx, role, effect, moved] of [[0, "Button", "no_change"], [null, "Button", "unknown"], [0, "Edit", "unknown"], [0, "Document", "unknown"], [0, "ComboBox", "unknown"], [1, "Button", "changed"], [0, "Button", "changed", true]]) {
    const e = engine(t); const elements = [button("Save", 0, role)];
    e.observe({ elements }); await e.command("click #1\npress down"); const r = await e.approve(true);
    e.sky.result({ stepId: r.step.id, ok: true });
    e.observe({ changedPx, elements: moved ? [...elements, button("Other", 60)] : elements });
    assert.equal(e.steps()[0].effect, effect);
    assert.equal(e.steps()[1].state, effect === "no_change" ? "pending" : "approved");
    e.observe({ changedPx: 1, elements }); assert.equal(e.steps()[0].effect, effect);
  }
});

test("out-of-picture requests stay refused even when a planner is available", async (t) => {
  const e = engine(t, { planTask: () => assert.fail("the planner cannot reinterpret invalid points") });
  for (const text of ["click 1000 3", "hover 0 600", "stroke 1 1 -2 4"]) await assert.rejects(e.command(text), code("invalid_args"));
  await e.command("drag 1 1 900 700", { queue: true });
  await assert.rejects(e.sky.queueNext(), code("invalid_args"));
  assert.equal(e.sky.snapshot().queue[0].text, "drag 1 1 900 700");
});

test("manual promotion takes only one waiting entry, even with simultaneous requests", async (t) => {
  const e = engine(t);
  await e.command("hover #1", { queue: true }); await e.command("undo", { queue: true });
  const first = e.sky.queueNext();
  await assert.rejects(e.sky.queueNext(), code("busy"));
  assert.equal((await first).state.plan.steps[0].type, "move");
  assert.deepEqual(e.sky.snapshot().queue.map((x) => x.text), ["undo"]);
});

test("long plans allow 90 seconds and use medium effort unless disabled", async (t) => {
  const timer = t.mock.method(globalThis, "setTimeout");
  for (const effort of ["low", NO_EFFORT]) {
    const provider = { id: "demo", tier: "fast", enabled: true, available: true, capabilities: ["summarize"], effort };
    let run;
    await planTask({
      request: "save then scroll down", getRouterState: async () => ({ protocol: "normal", order: ["demo"], providers: { demo: provider } }),
      runners: { startRun(opts) { run = opts; return { runId: "demo", promise: Promise.resolve({ ok: true, text: "scroll down" }) }; } },
    });
    assert.equal(run.effort, effort === NO_EFFORT ? NO_EFFORT : "medium");
    assert.equal(timer.mock.calls.at(-1).arguments[1], 90_000);
  }
});

test("long request boundary and multi-step wording", () => {
  for (const s of ["x".repeat(161), "look\nagain", "go THEN stop", "go after that"]) assert.ok(isLongRequest(s));
  for (const s of ["x".repeat(160), "Athens"]) assert.equal(isLongRequest(s), false);
});

// ==== v1.2.1 ====
const HALF = "\ud83d"; // the first half of an emoji
/** An engine whose AI answers only when the test says so. */
function planner(t, options) {
  const requests = []; const finish = [];
  const e = engine(t, { planTask: ({ request, signal }) => { requests.push(request); return new Promise((yes, no) => { finish.push(() => yes({ steps: readPlan("press down") })); signal.addEventListener("abort", () => no(Object.assign(new Error("Stopped."), { status: 499 }))); }); }, ...options });
  return { ...e, requests, finish, waiting: () => e.sky.snapshot().queue.map((x) => x.text), heard: (text, extra) => e.command(text, { source: "voice", queue: true, ...extra }) };
}

test("S1: text that cannot be typed never waits, reaches no AI and leaves other text alone", async (t) => {
  const e = engine(t, { planTask: () => assert.fail("no AI for text that cannot be typed") });
  for (const text of [`say hello ${HALF}`, `type "${HALF}"`, 'type "a\u0007b"', "press down\ntype a\u0001b", "- type a\u0001b", "TYPE a\u0085b"]) for (const extra of [{}, { queue: true }, { queue: true, source: "voice" }]) {
    await assert.rejects(e.command(text, extra), (x) => x.status === 400 && x.code === "invalid_args", JSON.stringify([text, extra]));
  }
  assert.equal(e.sky.snapshot().queue.length, 0); assert.ok(!JSON.stringify(e.sky.snapshot().log).includes("hello"));
  await e.command('type "a\tb\r\nc \u{1F600}"', { queue: true }); await e.command("press down\u0007", { queue: true }); assert.equal(e.sky.snapshot().queue.length, 2, "only a type line is judged by its control characters");
  assert.equal((await e.command("stop")).control, "stop");
});

test("S2: a point left of or above the picture is refused before it is rounded", async (t) => {
  const e = engine(t, { planTask: () => assert.fail("the AI cannot reinterpret a point") });
  for (const text of ["click -0.2 20", "click 1 -0.5", "hover -0.4 -0.4", "drag 1 1 -0.1 5", "stroke 1 1 -0.3 4", "zoom -0.2 5"]) await assert.rejects(e.command(text), code("invalid_args"), text);
  assert.deepEqual([D.toPixels(0, 0), D.toPixels(0.4, 0.4), D.toPixels(0, 0, { coords: "norm1000", width: 10, height: 10 })], Array(3).fill({ x: 0, y: 0 }));
  assert.deepEqual(D.toPixels(999.4, 1, look), { x: 999, y: 1 }); assert.throws(() => D.toPixels(999.6, 1, look), /outside/);
});

test("H2 and new key names: a side belongs to its modifier, and Right Alt is refused here", async (t) => {
  const combo = (text) => D.instantMatch(text)?.action?.combo ?? null;
  for (const [text, want] of [["press right ctrl c", "ctrl+c"], ["Press right control and C.", "ctrl+c"], ["press left shift and delete", "shift+del"], ["press left windows r", "win+r"], ["hit left alt plus f4", "alt+f4"], ["press left alt right", "alt+right"],
    ["press alt right", "alt+right"], ["press shift left", "shift+left"], ["press ctrl shift right", "ctrl+shift+right"], ["press control page down", "ctrl+pagedown"], ["press right", "right"], ["press windows", "win"]]) assert.equal(combo(text), want, text);
  for (const [names, plain] of [[["lctrl", "rctrl", "lcontrol", "rcontrol"], "ctrl"], [["lshift", "rshift"], "shift"], [["lalt"], "alt"], [["lwin", "rwin"], "win"]]) for (const name of names) {
    assert.equal(D.parseLine(`press ${name}+del`).combo, `${plain}+del`);
    assert.deepEqual(classifyAction(D.parseLine(`press ${name}+del`), { window: win }), classifyAction(D.parseLine(`press ${plain}+del`), { window: win }));
  }
  const requests = []; const e = engine(t, { planTask: async ({ request }) => { requests.push(request); return { steps: readPlan("press down") }; } });
  for (const text of ["press right alt", "press right alt e", "Please press Right Alt and E.", "press ralt+e", "press altgr+q", "press alt gr q", "hotkey right alt e", "press ctrl", "press right shift", "press ctrl shift", "press ralt+e\npress altgr"]) await assert.rejects(e.command(text), code("invalid_args"), text);
  await e.command("press right alt", { queue: true }); await assert.rejects(e.sky.queueNext(), code("invalid_args")); assert.deepEqual(requests, []);
  await e.command("press left shift and delete"); assert.equal(e.steps()[0].lock, true);
  for (const text of ["press the blue button", "press the alt button in the menu"]) await e.command(text); assert.equal(requests.length, 2);
});

test("R2: what counts as the same spoken request, and which commands may always be repeated", () => {
  const { voiceKey } = Safety;
  assert.equal(voiceKey("  Write a Note,  please. "), voiceKey("write a note please"));
  for (const [a, b] of [["open C++", "open C"], ["set it to 1.5", "set it to 15"], ["x".repeat(200) + "a", "x".repeat(200) + "b"], ["stop: it", "stopit"]]) assert.notEqual(voiceKey(a), voiceKey(b));
  assert.equal(voiceKey(" ... "), "");
  for (const s of ["scroll down", "undo", "click next", "Please double click Next.", "right click the file", "where is Save?", "press down\npress up", 'type "x"', "open https://example.com/"]) assert.equal(D.isRepeatable(s), true, s);
  for (const s of ["write a note", "press the blue button", "press down\nwrite a note", "go there and click next", ""]) assert.equal(D.isRepeatable(s), false, s);
});

test("R2: a repeated spoken request is dropped while the same one waits or is planned", async (t) => {
  const e = planner(t); const running = e.command("Write a note", { source: "voice" });
  const r = await e.heard("write a note."); assert.deepEqual([r.kind, r.spoken, e.waiting()], ["duplicate", "", []]); assert.ok(!JSON.stringify(r.state).includes("request"));
  assert.equal((await e.heard("make a list")).kind, "queued"); assert.equal((await e.heard("Make a list!")).kind, "duplicate");
  assert.equal((await e.heard("write a note")).kind, "queued", "A, B, A stays three requests"); assert.deepEqual(e.waiting(), ["make a list", "write a note"]);
  e.finish[0](); await running; assert.equal(e.requests.length, 1);
  e.sky.queueClear(); assert.equal((await e.heard("Write a note")).kind, "queued", "the first one is done, so this is a new one");
});

test("R2: a repeat during promotion is dropped, also with a full list", async (t) => {
  const e = planner(t); await e.heard("write a note"); const next = e.sky.queueNext();
  assert.equal((await e.heard("write a note")).kind, "duplicate"); for (const s of ["one", "two", "three", "four"]) await e.heard(`task ${s}`);
  assert.equal((await e.heard("task four")).kind, "duplicate", "asked before the limit"); await assert.rejects(e.heard("task five"), code("queue_full")); e.finish[0](); await next;
});

test("R2: `after` names the request the page is still preparing, and only a short text is believed", async (t) => {
  const e = planner(t);
  assert.equal((await e.heard("write a note", { after: "Write a note" })).kind, "duplicate");
  assert.equal((await e.heard("make a list", { after: "write a note" })).kind, "queued");
  for (const after of [["write a note"], { toString: () => "write a note" }, 5, null, "write a note" + " ".repeat(4000)]) { e.sky.queueClear(); assert.equal((await e.heard("write a note", { after })).kind, "queued"); }
});

test("R2: direct commands, typed text, an idle list and Stop stay as they were", async (t) => {
  const e = planner(t); const running = e.command("write a note"); running.catch(() => {});
  for (const s of ["scroll down", "scroll down", "click next"]) assert.equal((await e.heard(s)).kind, "queued"); assert.equal((await e.heard("click next")).kind, "queued"); e.sky.queueClear();
  for (let i = 0; i < 2; i++) assert.equal((await e.command("write a note", { queue: true })).kind, "queued", "typed text is never dropped"); e.sky.queueClear();
  e.sky.onSpoken("write a note"); assert.equal((await e.heard("write a note")).kind, "echo"); assert.equal((await e.heard("stop")).control, "stop"); await assert.rejects(running, /Stopped/);
  await assert.rejects(e.heard("write a note"), code("stopped"));
});

test("R4: a name is found without its last sign, only when nothing else could be meant", async (t) => {
  const match = (text, elements) => D.matchTarget(text, D.indexBadges(elements), elements); const off = (b) => ({ ...b, enabled: false });
  assert.equal(match("click save as", [button("Save As...")]).action.n, 1); assert.equal(match("click save as...", [button("Save As\u2026")]).action.n, 1); assert.equal(match("double click the name field", [button("Name:", 0, "Edit")]).action.count, 2);
  assert.deepEqual(match("where is Open?", [button("Open\u2026", 60)]).at, { x: 80, y: 10 });
  assert.equal(match("click Save", [button("Save..."), button("Save", 80)]).action.n, 2, "the exact name wins");
  for (const [why, text, elements] of [["a disabled exact name", "click Save", [button("Save..."), off(button("Save", 80))]], ["another kind with the exact name", "click Save button", [button("Save..."), button("Save", 80, "Hyperlink")]],
    ["two of them", "click Save", [button("Save..."), button("Save:", 80)]], ["a disabled second one", "click Save", [button("Save..."), off(button("Save:", 80))]], ["an unnumbered second one", "click Save", [button("Save..."), button("Save:", 80, "Text")]],
    ["a disabled one", "click Save", [off(button("Save..."))]], ["a longer name", "click Save", [button("Save As...")]], ["only one sign goes", "click Save", [button("Save:...")]], ["the wrong kind", "click Save link", [button("Save...")]]]) assert.equal(match(text, elements), null, why);
  const e = engine(t); e.observe({ elements: [button("Delete...")] }); await e.command("click delete"); const [s] = e.steps(); assert.equal(s.lock, true); assert.equal(JSON.parse((await e.approve()).ticket.payload).expect[0].name, "Delete...");
});

test("R3: a value with several lines keeps its blank first line, and every Enter is a locked step of its own", (t) => {
  const e = engine(t); const { workflow } = e.sky.workflows.save({ name: "Note", steps: 'type "{{body}}"' });
  e.sky.workflows.run({ id: workflow.id, values: { body: "\nDear Ann,\nbye" } });
  assert.deepEqual(e.steps().map((s) => [s.line, s.lock]), [["press enter", true], ['type "Dear Ann,"', false], ["press enter", true], ['type "bye"', false]]);
  assert.deepEqual(Object.keys(e.sky.snapshot().workflows[0]), ["id", "name", "lines", "fields"]);
});

test("R6: every page action has a handler, and every handler is used", () => {
  const page = fs.readFileSync(new URL("../web/royal_sky.js", import.meta.url), "utf8"); const at = page.indexOf("const ACT = {"); const table = page.slice(at, page.indexOf("\n  };", at));
  const used = new Set([...page.matchAll(/\bact\("([a-z-]+)"|data-sky-act="([a-z-]+)"/g)].map((m) => m[1] || m[2])); assert.ok(used.size > 25);
  const handles = (id) => new RegExp(`(?:^|[\\s,{])(?:"${id}"|${id})(?=\\s*[:,])`).test(table); for (const id of used) assert.ok(handles(id), `${id} has a handler`);
  for (const [, id] of table.matchAll(/"([a-z]+(?:-[a-z]+)+)":/g)) assert.ok(used.has(id), `${id} is used`);
  for (const id of ["reload", "stop", "talk", "capture", "approve", "run", "resume", "speak", "numbers", "edit", "reject"]) assert.ok(used.has(id) && handles(id), id);
});

describe("cockpit on a synthetic desktop", { skip: !findBrowser(), timeout: 60_000 }, () => {
  let demo; let page;
  const ev = (js) => page.evaluate(js);
  const see = (js) => page.waitFor(js, 6000);
  const state = "window.__hmd.royalSky().state";
  const idle = "!document.querySelector('[data-sky-send]').disabled";
  const action = (id) => ev(`document.querySelector('[data-sky-act="${id}"]').click(), true`);
  const send = (text) => ev(`(() => {
    const i = document.querySelector("[data-sky-input]");
    i.value = ${JSON.stringify(text)};
    i.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    return true;
  })()`);
  const count = 'window.__sky.calls.filter(([cmd]) => cmd === "sky_execute").length';
  const key = async () => {
    for (const type of ["rawKeyDown", "keyUp"]) await page.S("Input.dispatchKeyEvent", { type, code: "F8", key: "F8", windowsVirtualKeyCode: 119 });
  };
  before(async () => {
    demo = await startDemo({ tmpRoot: root, serverOptions: { requireAuth: true, royalSkyOptions: skyDemoOptions() } });
    page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`);
    await page.S("Page.addScriptToEvaluateOnNewDocument", { source: SKY_SHELL_JS });
    await page.openThread(demo.threadId);
    await ev(`document.querySelector('#tabs .tab[data-tab="sky"]').click(), true`);
    await see('document.querySelector(".sky-pill")');
    await action("mode-live");
    await see(`${state}.mode === "approve_each" && ${idle}`);
  });
  after(async () => {
    try { await page?.close(); } finally { await demo?.close(); }
  });

  test("a second Enter during the first picture waits for approval and a fresh picture", async () => {
    await ev("window.__sky.slow.sky_capture = 550, true");
    await send("press down"); await send("press down"); await send("press up");
    await see(`document.querySelector(".sky-waiting")?.innerText.includes("Waiting (1 of 5)")`);
    assert.equal(await ev(idle), false);
    await see(`${idle} && ${state}.plan?.steps[0].line === "press down"`);
    assert.equal(await ev(count), 0);
    await action("approve");
    await see(`${idle} && ${state}.plan?.steps[0].line === "press up"`);
    assert.equal(await ev(`${state}.plan.steps[0].state`), "pending");
    assert.equal(await ev("window.__sky.n"), 3);
    assert.equal(await ev(count), 1);
    assert.equal(await ev(`${state}.queue.length`), 0);
  });

  test("trusted F8 waits for the same card at 50 and 200 ms", async () => {
    // Use a page clock for the two key events so a busy machine cannot change the boundary.
    await ev("window.realTime = Date.now, window.tick = Date.now(), Date.now = () => window.tick, document.activeElement.blur(), true");
    try {
      await send("press left");
      await see(`${idle} && ${state}.plan?.steps[0].line === "press left"`);
      const before = await ev(count);
      await ev("window.tick += 50"); await key();
      assert.equal(await ev(idle), true);
      assert.equal(await ev(count), before);
      await ev("window.tick += 150"); await key();
      await see(`${count} === ${before + 1} && ${idle}`);
    } finally { await ev("Date.now = window.realTime, true"); }
  });

  test("the current card shows all text, exposes direction marks and fits at 130 percent", async () => {
    await page.viewport(Math.round(960 / 1.3), Math.round(720 / 1.3));
    const text = "long".repeat(450) + "\u202e\u200bEND";
    await ev("window.__sky.slow.sky_observe = 350, true");
    await send('type "' + text + '"');
    await see(`${idle} && document.querySelector(".sky-full")`);
    assert.equal(await ev('document.querySelector(".sky-full").textContent'), "long".repeat(450) + "[U+202E][U+200B]END");
    assert.ok(await ev('document.querySelector(".sky-card.on").innerText.includes("1805 characters")'));
    await action("approve"); await send("drag #1 to #2"); await send("hover #3");
    await see(`${state}.queue.length === 2`);
    assert.deepEqual(await ev(`[...document.querySelectorAll(".sky-body,.sky-waiting,.sky-full,.sky-bar")].map(e => e.scrollWidth - e.clientWidth)`), [0, 0, 0, 0]);
    assert.ok(await ev('document.querySelector(".sky-full").offsetHeight <= 160'));
    assert.ok(await ev('document.querySelector(".sky-full").tabIndex === 0 && getComputedStyle(document.querySelector(".sky-full")).scrollbarWidth === "thin"'));
    assert.equal(await ev("document.documentElement.scrollWidth - innerWidth"), 0);
    await action("queue-remove");
    await see(`${state}.queue.length === 1`);
    await action("queue-clear");
    await see(`${state}.queue.length === 0 && ${idle}`);
  });

  test("paths stay in the picture and rejection pauses the next request", async () => {
    await action("numbers");
    await see('document.querySelector(".sky-num[aria-label]")');
    await ev("window.__sky.slow.sky_capture = 450, true");
    await action("capture"); await send("hover #3");
    await send("press right");
    await see(`${state}.queue.length === 2`);
    await see(`${idle} && ${state}.plan.steps[0].type === "move"`);
    await action("reject"); await see(`${idle} && ${state}.plan.steps[0].state === "rejected"`);
    assert.equal(await ev(`${state}.queue.length`), 1);
    await action("queue-next"); await see(`${idle} && ${state}.plan.steps[0].line === "press right"`);
    for (const line of ["drag #1 to #2", "stroke 400 200 450 300 550 300"]) {
      await send(line); await see(`${idle} && document.querySelector(".sky-shot svg.sky-path")`);
      assert.equal(await ev('getComputedStyle(document.querySelector(".sky-path")).pointerEvents'), "none");
      assert.equal(await ev('document.querySelector(".sky-path polyline").points.length'), line.startsWith("drag") ? 2 : 3);
    }
    assert.deepEqual(page.errors, []);
  });

  test("a failed picture pauses promotion until Run next", async () => {
    await action("reject");
    await see(`${idle} && ${state}.plan.steps[0].state === "rejected"`);
    await send("press home");
    await see(`${idle} && ${state}.plan.steps[0].line === "press home"`);
    await ev("window.__sky.fail.sky_capture = { code: 'capture', message: 'Picture unavailable' }, true");
    await action("approve"); await send("press end");
    await see(`${idle} && ${state}.look === null && ${state}.queue.length === 1`);
    await action("capture");
    await see(`${idle} && ${state}.look !== null`);
    assert.equal(await ev(`${state}.queue.length`), 1);
    await action("queue-next");
    await see(`${idle} && ${state}.plan.steps[0].line === "press end"`);
    assert.equal(await ev(`${state}.plan.steps[0].state`), "pending");
    assert.deepEqual(page.errors, []);
  });

  test("Run next resumes automatic promotion after rejection, one approval at a time", async () => {
    await send("press tab");
    await see(`${idle} && ${state}.plan?.steps[0].line === "press tab"`);
    const before = await ev(count);
    await ev("window.__sky.slow.sky_capture = 500, true");
    await action("capture");
    for (const cmd of ["press down", "press left", "press up"]) await send(cmd);
    await see(`${idle} && ${state}.queue.length === 3`);
    await action("reject");
    await see(`${idle} && ${state}.plan.steps[0].state === "rejected"`);
    await action("queue-next");
    for (const [i, cmd] of ["press down", "press left", "press up"].entries()) {
      await see(`${idle} && ${state}.plan.steps[0].line === "${cmd}" && ${state}.plan.steps[0].state === "pending"`);
      assert.equal(await ev(count), before + i);
      assert.equal(await ev(`${state}.queue.length`), 2 - i);
      if (i < 2) await action("approve");
    }
  });

  test("a stale Run next click with an empty queue does nothing", async () => {
    assert.equal(await ev(`${state}.queue.length`), 0);
    const before = await ev("window.__sky.n");
    await ev(`(() => {
      const button = document.createElement("button");
      button.dataset.skyAct = "queue-next";
      document.querySelector(".sky-body").append(button);
      button.click(); button.remove();
      return true;
    })()`);
    assert.equal(await ev(idle), true);
    assert.equal(await ev("window.__sky.n"), before);
    assert.deepEqual(page.errors, []);
  });

  test("a queued where is keeps its mark until Run next", async () => {
    await send("press home");
    await see(`${idle} && ${state}.plan?.steps[0].line === "press home"`);
    await ev("window.__sky.slow.sky_observe = 450, true");
    await action("approve"); await send("where is Save draft?"); await send("press right");
    await see(`${idle} && ${state}.queue.length === 1 && document.querySelector(".sky-reticle")`);
    assert.equal(await ev(`${state}.queue[0].text`), "press right");
    await action("queue-next");
    await see(`${idle} && ${state}.plan.steps[0].line === "press right" && !document.querySelector(".sky-reticle")`);
    assert.deepEqual(page.errors, []);
  });

  test("a busy browser tab without the shell keeps its draft and never queues it", async () => {
    const result = await ev(`(async () => {
      const { createRoyalSky } = await import("./royal_sky.js");
      const root = document.createElement("div");
      const calls = [];
      let finish;
      const first = new Promise((resolve) => { finish = resolve; });
      const tab = createRoyalSky(root, {
        esc: String, toast: () => {},
        api: async (_, body) => { calls.push(body); return calls.length === 1 ? first : {}; },
      });
      const pending = tab.send("press up");
      const input = root.querySelector("[data-sky-input]");
      input.value = "press down";
      await tab.send(input.value);
      finish({}); await pending;
      return [calls.length, input.value];
    })()`);
    assert.deepEqual(result, [1, "press down"]);
  });

  // ==== v1.2.1 ====
  /** A second cockpit in this page with a made-up server and microphone, so every answer comes exactly when a test wants it. */
  const rig = (js) => ev(`(async () => {
    const { createRoyalSky } = await import("./royal_sky.js"); const root = document.createElement("div"); document.body.append(root);
    const wfs = [{ id: "a", name: "Letter <b>", lines: ['type "{{body}}"', 'focus "{{app}}"', 'type "{{app}}"'], fields: ["body", "app"] }, { id: "b", name: "Other", lines: ['type #1 "{{body}}"'], fields: ["body"] }];
    const S = { mode: "approve_each", stopped: null, executor: true, speakBack: false, planning: null, plan: null, queue: [], look: null, badges: [], workflows: wfs, log: [] };
    const posts = []; const toasts = []; const answers = []; let time = 1000;
    const api = async (url, body) => { const p = url.split("/royal-sky/")[1]; if (!p) return { ...S }; posts.push([p, body]); if (p === "observe") return { ...S }; const a = answers.shift(); if (a instanceof Promise) return a; if (a instanceof Error) throw a; return a || { kind: "plan" }; };
    const mic = { on: false, active: () => mic.on, start: (el, done) => { mic.el = el; mic.done = done; mic.from = el.value; mic.on = true; return mic.gate || Promise.resolve(); }, stop: () => {}, speak: () => {}, talkKey: () => "" };
    const shot = { width: 100, height: 100, windows: [], elements: [], image: "data:," }; const shell = async (c) => (/capture|observe/.test(c) ? (rigShot || shot) : null); let rigShot = null;
    const sky = createRoyalSky(root, { api, esc: (s) => String(s).replace(/[&<>"]/g, (c) => "&#" + c.charCodeAt(0) + ";"), toast: (t) => toasts.push(t), voice: mic, shell, now: () => time, confirmBox: async () => true, apiDelete: async () => ({}) });
    const box = root.querySelector("[data-sky-input]"); const rest = (ms = 5) => new Promise((r) => setTimeout(r, ms)); const q = (sel) => root.querySelector(sel); const act = (id, item) => q('[data-sky-act="' + id + '"]' + (item ? '[data-id="' + item + '"]' : "")).click();
    const hear = (words) => { mic.el.value = mic.from + words; mic.el.dispatchEvent(new Event("input", { bubbles: true })); };
    const say = async (words) => { act("talk"); await rest(); hear(words); mic.on = false; mic.done(words.trim()); await rest(); };
    const heard = () => posts.filter(([p]) => p === "command").map(([, b]) => b); const later = () => { let go; const p = new Promise((yes, no) => { go = { yes, no }; }); return Object.assign(p, go); };
    const redraw = async () => { S.stopped = S.stopped ? null : { at: ++time, reason: "user" }; sky.onUpdate(); await rest(10); }; const setShot = (v) => { rigShot = v; };
    sky.show(); await rest(20);
    try { ${js} } finally { sky.hide(); root.remove(); }
  })()`);

  test("R1: every end of a dictation gives the draft back", async () => {
    assert.deepEqual(await rig(`const out = {}; const draft = async (name, fn) => { box.value = "my draft"; await fn(); await rest(); out[name] = box.value; };
      await draft("planned", () => say(" write a note"));
      answers.push({ kind: "echo" }); await draft("echo", () => say(" showing numbers"));
      await draft("nothing heard", async () => { act("talk"); await rest(); hear(" hm"); mic.on = false; mic.done(""); });
      mic.start = ((was) => (el, done) => { was(el, done); hear(" x"); mic.on = false; return Promise.reject(new Error("no microphone")).catch(() => {}); })(mic.start); await draft("never started", async () => { act("talk"); });
      return { out, sent: heard().map((b) => [b.text, b.source]), notices: toasts.length };`),
    { out: { planned: "my draft", echo: "my draft", "nothing heard": "my draft", "never started": "my draft" }, sent: [["write a note", "voice"], ["showing numbers", "voice"]], notices: 1 });
  });

  test("R1 and R2: a repeat during the first picture names that request, is dropped with a notice, and A, B, A stays three", async () => {
    assert.deepEqual(await rig(`const first = later(); setShot(first); box.value = "draft"; await say(" write a note");
      answers.push({ kind: "duplicate" }, { kind: "duplicate" }, { kind: "queued" }, { kind: "queued" }, { kind: "queued" });
      await say(" Write a note"); await say(" write a note"); const kept = box.value; await say(" make a list"); await say(" write a note"); await say(" write a note");
      const early = heard().map((b) => [b.text, b.after ?? null, b.queue === true]); const notices = toasts.length; first.yes(shot); await rest(20); return { early, kept, notices, last: heard().at(-1).after ?? null };`),
    { early: [["Write a note", "write a note", true], ["write a note", "write a note", true], ["make a list", "write a note", true], ["write a note", null, true], ["write a note", null, true]], kept: "draft", notices: 2, last: null });
    // Both out-of-order and in-order failures of B and C never leave a failed request as `after` for the next A
    for (const order of ["bFirst", "cFirst"]) {
      assert.deepEqual(await rig(`const first = later(); setShot(first); await say(" task A");
        const pB = later(), pC = later(); answers.push(pB, pC, { kind: "duplicate" });
        const sB = sky.send("task B", "voice"), sC = sky.send("task C", "voice"); await rest(5);
        if (${JSON.stringify(order)} === "bFirst") { pB.no(new Error("net")); await rest(5); pC.no(new Error("net")); }
        else { pC.no(new Error("net")); await rest(5); pB.no(new Error("net")); }
        await Promise.all([sB, sC]); await say(" task A");
        const got = heard().map((b) => [b.text, b.after ?? null]); first.yes(shot); await rest(20); return got;`),
      [["task B", "task A"], ["task C", "task B"], ["task A", "task A"]]);
    }
  });

  test("R1: speech that failed stays, can be sent again at once and never joins the next dictation", async () => {
    assert.deepEqual(await rig(`box.value = "draft"; answers.push(new Error("The AI is busy")); await say(" write a note"); const failed = box.value;
      await sky.send("write a note"); const again = heard().length; box.value = failed; act("talk"); await rest(); const next = box.value; mic.on = false; mic.done(""); await rest(); return { failed, again, next, end: box.value };`),
    { failed: "draft write a note", again: 2, next: "draft", end: "draft" });
    assert.deepEqual(await rig(`answers.push(new Error("no")); box.value = "typed text"; await sky.send(box.value); const kept = box.value; await sky.send(box.value); return [kept, box.value, heard().length];`), ["typed text", "", 2]);
  });

  test("R1: what the user writes meanwhile stays, and an old dictation cannot change a newer one", async () => {
    assert.deepEqual(await rig(`const slow = later(); answers.push(slow); box.value = "draft"; await say(" write a note"); box.value = "edited"; slow.yes({ kind: "plan" }); await rest(20); const edited = box.value;
      const old = later(); answers.push(old); box.value = "one"; await say(" first task"); act("talk"); await rest(); hear(" second"); const during = box.value; old.yes({ kind: "plan" }); await rest(20); const still = box.value; mic.on = false; mic.done(""); await rest(); return { edited, during, still, end: box.value };`),
    { edited: "edited", during: "one second", still: "one second", end: "one" });
  });

  test("R1: only typed text has the one second rule, and a spoken stop empties the box", async () => {
    assert.deepEqual(await rig(`await sky.send("write a note"); await sky.send("write a note"); const typed = heard().length; await say(" click next"); await say(" click next"); const spoken = heard().length - typed; box.value = "draft"; await say(" stop"); return { typed, spoken, box: box.value, stopped: posts.some(([p]) => p === "stop") };`), { typed: 1, spoken: 2, box: "", stopped: true });
  });

  test("R3: values and unsaved text survive a redraw, and only a field that is just typed has more lines", async () => {
    assert.deepEqual(await rig(`act("wf-open"); act("wf-pick", "a"); const f = (k) => q('[data-sky-value="' + k + '"]'); const kinds = ["body", "app"].map((k) => f(k).tagName); const max = f("body").maxLength;
      f("body").value = "\\nDear Ann,\\r\\nbye"; f("app").value = "Notes"; f("body").focus(); f("body").setSelectionRange(2, 4); await redraw(); await redraw(); const cursor = [document.activeElement === f("body"), f("body").selectionStart, f("body").selectionEnd]; const redrawn = [f("body").value, f("app").value];
      act("wf-open"); const folded = !f("body"); act("wf-open"); const open = [f("body").value, f("app").value]; act("wf-pick", "a"); const picked = f("body").value; act("wf-new"); act("wf-cancel"); const back = f("app").value;
      answers.push({ steps: [] }); act("wf-preview"); await rest(); const sent = posts.at(-1)[1].values; act("wf-pick", "b"); const other = [f("body").tagName, f("body").value]; const markup = root.innerHTML.includes("Dear Ann"); return { kinds, max, cursor, redrawn, folded, open, picked, back, sent, other, markup };`),
    { kinds: ["TEXTAREA", "INPUT"], max: 2000, cursor: [true, 2, 4], redrawn: ["\nDear Ann,\nbye", "Notes"], folded: true, open: ["\nDear Ann,\nbye", "Notes"], picked: "\nDear Ann,\nbye", back: "Notes", sent: { body: "\nDear Ann,\nbye", app: "Notes" }, other: ["TEXTAREA", ""], markup: false });
    assert.deepEqual(await rig(`act("wf-open"); act("wf-edit", "a"); const k = (n) => q('[data-sky-key="' + n + '"]'); k("wf-name").value = "New name"; k("wf-steps").value = "press up"; S.workflows = [...wfs, { id: "c", name: "C", lines: ["undo"], fields: [] }]; sky.onUpdate(); await rest(10); const form = [k("wf-name").value, k("wf-steps").value]; act("wf-cancel"); act("wf-edit", "b"); const fresh = k("wf-name").value;
      const step = { id: "s1", sig: "1", type: "press", line: "press up", state: "pending", risk: "medium", lock: false, reasons: [], codes: [] }; S.plan = { currentId: "s1", steps: [step], title: "x" }; sky.onUpdate(); await rest(10); act("edit"); k("edit").value = "press down"; S.queue = [{ id: "q", text: "later" }]; S.mode = "dry_run"; sky.onUpdate(); await rest(10); return { form, fresh, edit: k("edit").value };`),
    { form: ["New name", "press up"], fresh: "Other", edit: "press down" });
  });

  test("R6: focus stays on the same item or goes nowhere, and every button says what it is for", async () => {
    assert.deepEqual(await rig(`const step = (id) => ({ id, sig: "1", type: "press", line: "press up", state: "pending", risk: "medium", lock: false, reasons: [], codes: [] }); const on = () => { const d = document.activeElement?.dataset; return d?.skyAct ? d.skyAct + ":" + (d.id || "") : "none"; }; const out = [];
      S.mode = "dry_run"; S.plan = { currentId: "s1", steps: [step("s1"), step("s2")], title: "x" }; S.queue = [{ id: "q1", text: "one <i>" }, { id: "q2", text: "two" }]; const show = async () => { sky.onUpdate(); await rest(10); }; await show();
      q('[data-sky-act="queue-remove"][data-id="q2"]').focus(); S.queue = [{ id: "q0", text: "zero" }, ...S.queue]; await show(); out.push(on()); S.queue = S.queue.filter((x) => x.id !== "q2"); await show(); out.push(on());
      q('[data-sky-act="approve"]').focus(); S.plan.title = "y"; await show(); out.push(on()); S.plan = { ...S.plan, currentId: "s2" }; await show(); out.push(on());
      const labels = [q('[data-sky-act="queue-remove"][data-id="q1"]').getAttribute("aria-label")]; const fold = [q('[data-sky-act="wf-open"]').getAttribute("aria-expanded")]; act("wf-open"); fold.push(q('[data-sky-act="wf-open"]').getAttribute("aria-expanded"), q('[data-sky-act="wf-open"]').getAttribute("aria-pressed"));
      for (const a of ["wf-pick", "wf-edit", "wf-delete"]) labels.push(q('[data-sky-act="' + a + '"][data-id="a"]').getAttribute("aria-label")); q('[data-sky-act="wf-edit"][data-id="b"]').focus(); S.workflows = [wfs[1], wfs[0]]; await show(); out.push(on()); return { out, labels, fold };`),
    { out: ["queue-remove:q2", "none", "approve:s1", "none", "wf-edit:b"], labels: ["Remove one <i>", "Use Letter <b>", "Edit Letter <b>", "Delete Letter <b>"], fold: ["false", "true", null] });
  });

  // ==== v1.3.1: a late answer belongs to the form, the preview or the run that asked for it ====
  /** Short names for the workflow part, used by every test below. */
  const FLOW = `const k = (n) => q('[data-sky-key="' + n + '"]'); const form = () => (k("wf-name") ? [k("wf-name").value, k("wf-steps").value] : null); const type = (name, steps) => { k("wf-name").value = name; k("wf-steps").value = steps; };
    const val = (n) => q('[data-sky-value="' + n + '"]'); const shownSteps = () => [...root.querySelectorAll(".sky-prev li")].map((li) => li.textContent); const sentTo = (p) => posts.filter(([x]) => x === p).map(([, b]) => b); const plan = (line) => ({ steps: [{ line, risk: "low" }] });
    act("wf-open");`;

  test("REQ-W1-1: an unchanged workflow form closes after Save", async () => {
    assert.deepEqual(await rig(FLOW + `const reply = later(); answers.push(reply); act("wf-edit", "a"); type("Letter 2", "press up"); act("wf-save"); await rest(); const waiting = form(); reply.yes({ workflow: { id: "a" } }); await rest(10); return { waiting, after: form(), sent: sentTo("workflows"), toasts };`),
      { waiting: ["Letter 2", "press up"], after: null, sent: [{ id: "a", name: "Letter 2", steps: "press up" }], toasts: [] });
  });

  test("REQ-W1-1: what is typed while Save waits stays, with the cursor, and the next Save changes the same workflow", async () => {
    assert.deepEqual(await rig(FLOW + `const reply = later(); answers.push(reply); act("wf-new"); type("Note", "press up"); act("wf-save"); await rest();
      type("Note 2", "press up\\npress down"); k("wf-steps").focus(); k("wf-steps").setSelectionRange(3, 5); reply.yes({ workflow: { id: "n1" } }); await rest(10);
      const kept = form(); const a = document.activeElement; const cursor = [a === k("wf-steps"), a.selectionStart, a.selectionEnd]; await redraw(); await redraw(); const redrawn = form();
      answers.push({ workflow: { id: "n1" } }); act("wf-save"); await rest(10); return { kept, cursor, redrawn, after: form(), sent: sentTo("workflows"), toasts };`),
      { kept: ["Note 2", "press up\npress down"], cursor: [true, 3, 5], redrawn: ["Note 2", "press up\npress down"], after: null, sent: [{ name: "Note", steps: "press up" }, { id: "n1", name: "Note 2", steps: "press up\npress down" }], toasts: [] });
  });

  test("REQ-W1-1: a form that was opened while Save waits stays open, also folded and also after an error", async () => {
    for (const [open, want] of [[`act("wf-new"); type("Mine", "undo");`, ["Mine", "undo"]], [`act("wf-edit", "b"); type("Other 2", "undo");`, ["Other 2", "undo"]], [`act("wf-edit", "a");`, ["Letter <b>", 'type "{{body}}"\nfocus "{{app}}"\ntype "{{app}}"']], [`act("wf-new"); type("Mine", "undo"); act("wf-open");`, ["Mine", "undo"]]])
      for (const fail of [false, true])
        assert.deepEqual(await rig(FLOW + `const reply = later(); answers.push(reply); act("wf-edit", "a"); type("Letter 2", "press up"); act("wf-save"); await rest(); act("wf-cancel"); ${open}
          ${fail ? 'reply.no(new Error("The name is taken"))' : 'reply.yes({ workflow: { id: "a" } })'}; await rest(10); if (!k("wf-name")) act("wf-open"); return [form(), toasts];`), [want, fail ? ["The name is taken"] : []], open);
  });

  test("REQ-W1-1: a second Save waits for the first, so one new workflow never becomes two", async () => {
    assert.deepEqual(await rig(FLOW + `const one = later(); answers.push(one, { workflow: { id: "n1" } }); act("wf-new"); type("Note", "press up"); act("wf-save"); await rest(); type("Renamed", "press up"); act("wf-save"); await rest(); const early = sentTo("workflows").length;
      one.yes({ workflow: { id: "n1" } }); await rest(20); return { early, sent: sentTo("workflows"), after: form(), toasts };`),
      { early: 1, sent: [{ name: "Note", steps: "press up" }, { id: "n1", name: "Renamed", steps: "press up" }], after: null, toasts: [] });
    assert.deepEqual(await rig(FLOW + `const one = later(); answers.push(one); act("wf-new"); type("Note", "press up"); act("wf-save"); act("wf-save"); one.yes({ workflow: { id: "n1" } }); await rest(20); return [sentTo("workflows").length, form(), toasts];`), [1, null, []], "a double click saves once");
    assert.deepEqual(await rig(FLOW + `const one = later(); answers.push(one); act("wf-edit", "a"); type("Note", "press up"); act("wf-save"); await rest(); type("Note 2", "press up"); one.yes({ workflow: { id: "a" } }); await rest(20); const open = form(); type("Note", "press up"); act("wf-save"); await rest(20); return [open, form(), toasts];`), [["Note 2", "press up"], null, []], "typed back to what is saved: Save closes the form");
  });

  test("REQ-W1-2: a late preview never reaches another workflow, a closed one or a newer preview", async () => {
    assert.deepEqual(await rig(FLOW + `const a = later(); const b = later(); answers.push(a, b); act("wf-pick", "a"); act("wf-preview"); act("wf-pick", "b"); act("wf-preview"); await rest();
      a.yes(plan("step of A")); await rest(10); const early = shownSteps(); b.yes(plan("step of B")); await rest(10); return { early, last: shownSteps(), asked: sentTo("workflows/preview").map((x) => x.id), toasts };`),
      { early: [], last: ["step of BLow risk"], asked: ["a", "b"], toasts: [] });
    assert.deepEqual(await rig(FLOW + `const a = later(); const b = later(); answers.push(a, b); act("wf-pick", "a"); act("wf-preview"); act("wf-pick", "b"); act("wf-preview"); await rest();
      b.yes(plan("step of B")); await rest(10); a.yes(plan("step of A")); await rest(10); return [shownSteps(), toasts];`), [["step of BLow risk"], []], "B answered first");
    for (const reply of ['yes(plan("step of A"))', 'no(new Error("A value is missing"))'])
      assert.deepEqual(await rig(FLOW + `const a = later(); answers.push(a); act("wf-pick", "a"); act("wf-preview"); await rest(); act("wf-close"); a.${reply}; await rest(10); const closed = [Boolean(val("body")), toasts.length]; act("wf-pick", "a"); return { closed, again: shownSteps(), toasts };`), { closed: [false, 0], again: [], toasts: [] }, reply);
    assert.deepEqual(await rig(FLOW + `const one = later(); const two = later(); answers.push(one, two); act("wf-pick", "b"); val("body").value = "old"; act("wf-preview"); val("body").value = "new"; act("wf-preview"); await rest();
      two.yes(plan("new")); await rest(10); one.yes(plan("old")); await rest(10); return [shownSteps(), sentTo("workflows/preview").map((x) => x.values.body), toasts];`), [["newLow risk"], ["old", "new"], []], "two previews of one workflow");
    assert.deepEqual(await rig(FLOW + `answers.push(new Error("A value is missing")); act("wf-pick", "b"); act("wf-preview"); await rest(10); return toasts;`), ["A value is missing"], "an error of the open preview is still shown");
  });

  test("REQ-W1-3: Start runs the workflow and the values of the click, whatever is opened meanwhile", async () => {
    const start = `const pic = later(); setShot(pic); act("wf-pick", "b"); val("body").value = "first"; act("wf-run"); await rest();`;
    const sent = [{ id: "b", values: { body: "first" } }];
    assert.deepEqual(await rig(FLOW + start + `act("wf-pick", "a"); val("body").value = "mine"; val("app").value = "Notes"; pic.yes(shot); await rest(20); return { sent: sentTo("workflows/run"), open: val("app") && [val("body").value, val("app").value], toasts };`), { sent, open: ["mine", "Notes"], toasts: [] }, "switched");
    assert.deepEqual(await rig(FLOW + start + `act("wf-close"); pic.yes(shot); await rest(20); return { sent: sentTo("workflows/run"), open: Boolean(val("body")), toasts };`), { sent, open: false, toasts: [] }, "closed");
    assert.deepEqual(await rig(FLOW + start + `val("body").value = "later"; sky.onUpdate(); await rest(10); act("wf-preview"); pic.yes(shot); await rest(20); return { sent: sentTo("workflows/run"), open: Boolean(val("body")), toasts };`), { sent, open: false, toasts: [] }, "the same one, changed and previewed");
    assert.deepEqual(await rig(FLOW + `const reply = later(); answers.push(reply); act("wf-pick", "b"); act("wf-run"); await rest(20); const asked = sentTo("workflows/run").length; act("wf-pick", "a"); val("body").value = "mine"; reply.yes({}); await rest(20); return [asked, val("body")?.value ?? null, toasts];`), [1, "mine", []], "switched while the server starts it");
  });

  test("REQ-W1-4: a late answer to an edited step leaves newer typing and a newer edit alone", async () => {
    const edit = `const step = { id: "s1", sig: "1", type: "press", line: "press up", state: "pending", risk: "medium", lock: false, reasons: [], codes: [] }; S.plan = { currentId: "s1", steps: [step], title: "x" }; sky.onUpdate(); await rest(10); const reply = later(); answers.push(reply); act("edit"); k("edit").value = "press down"; act("edit-save"); await rest();`;
    assert.deepEqual(await rig(FLOW + edit + `reply.yes({ state: { ...S } }); await rest(10); return [Boolean(k("edit")), toasts];`), [false, []], "unchanged: closed");
    assert.deepEqual(await rig(FLOW + edit + `k("edit").value = "press left"; reply.yes({ state: { ...S } }); await rest(10); return [k("edit")?.value ?? null, toasts];`), ["press left", []], "typed meanwhile");
    assert.deepEqual(await rig(FLOW + edit + `act("mode-dry"); await rest(); act("edit-cancel"); act("edit"); k("edit").value = "press left"; reply.yes({ state: { ...S } }); await rest(10); return [k("edit")?.value ?? null, toasts];`), ["press left", []], "opened again after Dry-Run ended the job");
  });

  // ==== v1.3.1, audit round 1: what was typed counts, also when it ends up as the same words again ====
  /** Types like a person: the value and its "input" event. */
  const TYPED = FLOW + `const write = (el, v) => { el.value = v; el.dispatchEvent(new Event("input", { bubbles: true })); };`;

  test("A-B-A: Save A, Save B, back to A: neither answer closes the form, and the next Save sends A again", async () => {
    assert.deepEqual(await rig(TYPED + `const a = later(); const b = later(); answers.push(a, b); act("wf-edit", "b"); write(k("wf-name"), "A"); act("wf-save"); await rest(); write(k("wf-name"), "B"); act("wf-save"); await rest(); write(k("wf-name"), "A");
      a.yes({ workflow: { id: "b" } }); await rest(10); const first = form()?.[0] ?? null; b.yes({ workflow: { id: "b" } }); await rest(10); const second = form()?.[0] ?? null;
      if (k("wf-name")) { act("wf-save"); await rest(10); } return { first, second, after: form(), sent: sentTo("workflows").map((x) => x.name), toasts };`),
      { first: "A", second: "A", after: null, sent: ["A", "B", "A"], toasts: [] });
  });

  test("A-B-A: one Save, typed away and back while it waits, keeps the form open", async () => {
    assert.deepEqual(await rig(TYPED + `const a = later(); answers.push(a); act("wf-edit", "b"); write(k("wf-steps"), "press up"); act("wf-save"); await rest(); write(k("wf-steps"), "press down"); write(k("wf-steps"), "press up");
      a.yes({ workflow: { id: "b" } }); await rest(10); const kept = form(); act("wf-save"); await rest(10); return { kept, after: form(), sent: sentTo("workflows").length, toasts };`),
      { kept: ["Other", "press up"], after: null, sent: 1, toasts: [] });
  });

  const STEP = (state) => `const step = { id: "s1", sig: "1", type: "press", line: "press up", state: "${state}", risk: "medium", lock: false, reasons: [], codes: [] }; S.plan = { currentId: "s1", steps: [step], title: "x" }; sky.onUpdate(); await rest(10); const reply = later(); answers.push(reply); act("edit"); write(k("edit"), "press down");`;
  test("A-B-A: a step that was typed away and back while it is saved stays open", async () => {
    assert.deepEqual(await rig(TYPED + STEP("pending") + `act("edit-save"); await rest(); write(k("edit"), "press left"); write(k("edit"), "press down"); reply.yes({ state: { ...S } }); await rest(10); return [k("edit")?.value ?? null, toasts];`), ["press down", []]);
    assert.deepEqual(await rig(TYPED + STEP("pending") + `act("edit-save"); await rest(); reply.yes({ state: { ...S } }); await rest(10); return [Boolean(k("edit")), toasts];`), [false, []], "nothing typed meanwhile: closed");
  });

  test("an approved step: its edit is sent as typed, and the field stays there while it is saved", async () => {
    assert.deepEqual(await rig(TYPED + STEP("approved") + `k("edit").focus(); act("edit-save"); await rest(); const during = [k("edit")?.value ?? null, document.activeElement === k("edit")]; reply.yes({ state: { ...S } }); await rest(10); return { sent: sentTo("edit"), during, open: Boolean(k("edit")), toasts };`),
      { sent: [{ stepId: "s1", line: "press down" }], during: ["press down", true], open: false, toasts: [] });
    assert.deepEqual(await rig(TYPED + STEP("approved") + `act("edit-save"); await rest(); reply.no(new Error("Unknown key")); await rest(10); return [k("edit")?.value ?? null, toasts];`), ["press down", ["Unknown key"]], "a refused edit keeps the words");
  });

  test("a preview that was asked for with other values is dropped, also after A-B-A and for an error", async () => {
    for (const [typed, left] of [[["new"], "new"], [["new", "old"], "old"]]) for (const end of ['yes(plan("old"))', 'no(new Error("A value is missing"))'])
      assert.deepEqual(await rig(TYPED + `const one = later(); answers.push(one); act("wf-pick", "b"); write(val("body"), "old"); act("wf-preview"); await rest(); for (const v of ${JSON.stringify(typed)}) write(val("body"), v); one.${end}; await rest(10);
        const late = shownSteps(); answers.push(plan("fresh")); act("wf-preview"); await rest(10); return { late, now: shownSteps(), value: val("body").value, toasts };`), { late: [], now: ["freshLow risk"], value: left, toasts: [] }, `${typed} ${end}`);
    assert.deepEqual(await rig(TYPED + `const one = later(); answers.push(one); act("wf-pick", "b"); write(val("body"), "old"); act("wf-preview"); await rest(); write(box, "a command"); one.yes(plan("old")); await rest(10); return shownSteps();`), ["oldLow risk"], "typing somewhere else changes nothing");
  });

  test("REQ-W1-4: deleting one workflow leaves the open form of another alone", async () => {
    assert.deepEqual(await rig(FLOW + `act("wf-delete", "a"); act("wf-edit", "b"); type("Other 2", "undo"); S.workflows = [wfs[1]]; await rest(20); return [form(), toasts];`), [["Other 2", "undo"], []]);
  });

  /** Keys and mouse as a person gives them: the page sees them as trusted. */
  const press = async (k, vk, text) => { await page.S("Input.dispatchKeyEvent", { type: "keyDown", code: k === " " ? "Space" : k, key: k, windowsVirtualKeyCode: vk, text }); await page.S("Input.dispatchKeyEvent", { type: "keyUp", code: k === " " ? "Space" : k, key: k, windowsVirtualKeyCode: vk }); };
  const APPROVE = `document.querySelector('#view-sky [data-sky-act="approve"]')`;
  const settle = () => new Promise((r) => setTimeout(r, 250));

  test("H1: a red card takes a real mouse click only, a safe card also the keyboard", async () => {
    await page.viewport(1440, 900);
    await send("press home"); await see(`${idle} && ${state}.plan?.steps[0].line === "press home"`); if ((await ev(`${state}.plan.steps[0].state`)) !== "pending") assert.fail("the safe card waits");
    let n = await ev(count); await ev(`${APPROVE}.focus(), true`); await press("Enter", 13, "\r"); await see(`${idle} && ${count} === ${n + 1}`);
    await ev("window.approvals = 0, window.realFetch = window.fetch, window.fetch = (u, o) => { if (/royal-sky\\/approve/.test(String(u?.url ?? u))) window.approvals++; return window.realFetch(u, o); }, true");
    try {
      await settle(); await settle(); await settle(); await send("press enter"); await see(`${idle} && document.querySelector(".sky-card.on.hot") && ${APPROVE}`); n = await ev(count);
      for (const [k, vk, text] of [["Enter", 13, "\r"], [" ", 32, " "]]) {
        await ev(`${APPROVE}.focus(), true`); await press(k, vk, text); await settle();
        assert.deepEqual(await ev(`[${count}, window.approvals, ${state}.plan.steps[0].state]`), [n, 0, "pending"], JSON.stringify(k));
      }
      assert.ok(await ev(`/Click this one with the mouse/.test(document.body.innerText)`), "it says why");
      const [x, y] = await ev(`(() => { ${APPROVE}.scrollIntoView({ block: "center" }); const r = ${APPROVE}.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
      for (const type of ["mousePressed", "mouseReleased"]) await page.S("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      await see(`${idle} && ${count} === ${n + 1}`); assert.equal(await ev("window.approvals"), 1);
    } finally { await ev("window.fetch = window.realFetch, true"); }
  });

  test("N3: F8 and Right Ctrl do nothing while a dialog is open over the cockpit", async () => {
    await settle(); await settle(); await settle(); await send("press down"); await see(`${idle} && ${state}.plan?.steps[0].line === "press down" && ${state}.plan.steps[0].state === "pending"`); await settle();
    const n = await ev(count); const f8 = async () => { await ev("document.activeElement.blur(), true"); await key(); await settle(); return ev(count); };
    for (const [id, cls] of [["modalBack", "modal-back"], ["lightbox", "lightbox"], ["", "qs-back"], ["", "modal-overlay"]]) {
      await ev(`(() => { const old = ${id ? `document.getElementById("${id}")` : "null"}; const el = old || Object.assign(document.createElement("div"), { id: "${id}", className: "${cls}" }); if (!old) document.body.append(el); el.hidden = false; window.over = [el, !old]; return true; })()`);
      assert.equal(await f8(), n, id || cls);
      await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", code: "ControlRight", key: "Control", windowsVirtualKeyCode: 17 }); assert.equal(await ev(`document.querySelector("#view-sky .sky-orb").classList.contains("on")`), false); await page.S("Input.dispatchKeyEvent", { type: "keyUp", code: "ControlRight", key: "Control", windowsVirtualKeyCode: 17 });
      await ev("window.over[0].hidden = true, window.over[1] && window.over[0].remove(), true");
    }
    assert.equal(await f8(), n + 1, "and it works again after that"); await see(idle); assert.deepEqual(page.errors, []);
  });
});
