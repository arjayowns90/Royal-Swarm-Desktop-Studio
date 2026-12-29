import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRoyalSky, LOOK_MAX_AGE_MS, RESULT_TIMEOUT_MS } from "../server/royal_sky.mjs";
import { isLongRequest, readPlan, buildPlanPrompt, planTask } from "../server/royal_sky_planner.mjs";
import { NO_EFFORT } from "../server/runners.mjs";
import { classifyAction } from "../server/royal_sky_safety.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { SKY_SHELL_JS, skyDemoOptions } from "../scripts/royal_sky_demo.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import * as D from "../server/royal_sky_dsl.mjs";

test("control names agree with the native point check", () => {
  for (const [name, expected] of JSON.parse(fs.readFileSync(new URL("./fixtures/royal_sky_names.json", import.meta.url)))) {
    const clean = (name) => D.normalizeElements([{ name, role: "Button", rect: [0, 0, 10, 10], password: false }])[0].name;
    const once = clean(name);
    assert.equal(once, expected);
    assert.equal(clean(once), once);
  }
});

const root = fs.mkdtempSync(path.resolve("tests", ".sky118-"));
after(() => rmDirRetry(root));
const button = (name, x = 0, role = "Button") => ({ name, role, rect: [x, 0, x + 40, 20], password: false, enabled: true });
const win = { hwnd: "1", title: "Notes", process: "notepad.exe", rect: [0, 0, 800, 600], elevated: false };
const look = { width: 1000, height: 600, captureId: "a", targetHwnd: "1", windows: [win], elements: [button("Save"), button("More", 60)], focusPassword: false };
function engine(t, options = {}) {
  const dataDir = fs.mkdtempSync(path.join(root, "data-"));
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
});
