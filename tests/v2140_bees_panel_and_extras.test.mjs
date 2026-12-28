// v2.14.0 (BEE-01, CTX-06, WRK-36, WRK-37): the Bees panel by project, 8 pictures per Queen turn, readers that wait for readers and
// Astra's web switch. Fake CLIs, real git and SQLite, no window.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CODEX_WEB_NOTE, parseQueenOutput } from "../server/orchestrator.mjs";
import { QUEEN_PICTURE_LIMIT, attachedPicturePaths, createPictureCounter, planQueenPictures, queenPictureNote } from "../server/queen_pictures.mjs";
import { buildCodexArgs, buildRunInvocation, createStreamParser } from "../server/runners.mjs";
import { StateStore, WORKER_HISTORY_MAX } from "../server/state_store.mjs";
import { circularWaits, formatReaderReports, launchOrder, planWave } from "../server/wave_planner.mjs";
import { FAIL_BADGE_MS, FINISHED_PAGE, NO_PROJECT, PINNED_KEY, beeWarnKey, beesHtml, createBeeGroups } from "../web/bees_panel.js";
import { closeAll, json, makeHive } from "./v2120_studio_rig.mjs";

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2140-")));
after(async () => { await closeAll(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

// ------------------------------------------------------------------ 1) Bees panel
const NOW = 1_800_000_000_000;
const PROJECTS = [{ id: "p1", name: "Rung Game" }, { id: "p2", name: "Shop Site" }, { id: "p3", name: "Quiet App" }];
const THREADS = [{ id: "t1", projectId: "p1" }, { id: "t2", projectId: "p2" }, { id: "t3", projectId: "p3" }, { id: "t0", projectId: null }];
const SUMMARIES = { p1: { departments: [{ id: "d1", name: "Art" }, { id: "d2", name: "Sound" }] } };
const live = (id, threadId, o = {}) => ({ id, name: `Bee ${id}`, threadId, providerId: "claude", status: "working", startedAt: NOW - 60_000, lastActivityAt: NOW - 1000, ...o });
const fin = (id, threadId, o = {}) => live(id, threadId, { status: "done", startedAt: NOW - 90_000, endedAt: NOW - 30_000, ...o });
function panel(workers, { open = "p1", threadId = "t1", view = createBeeGroups(), groups = {}, follow = true, ...o } = {}) {
  if (follow) view.follow(open);
  const html = beesHtml(workers, { now: NOW, finishedOpen: false, groups: { view, threadId, projects: PROJECTS, threads: THREADS, summaries: SUMMARIES, ...groups }, ...o });
  const at = ["queen", "queued", "buzzing", "finished"].map((k) => html.indexOf(`data-sec="${k}"`));
  return { html, at, view, queen: html.slice(at[0], at[1]), queued: html.slice(at[1], at[2]), active: html.slice(at[2], at[3]), finished: html.slice(at[3], html.indexOf("data-bz-strip")) };
}
const group = (html, id, attr = "data-bz-proj") => { const i = html.indexOf(`${attr}="${id}"`); if (i < 0) return ""; const j = html.indexOf(`${attr}="`, i + 5); return html.slice(i, j < 0 ? undefined : j); };
const count = (s, re) => (s.match(re) || []).length;

describe("1) Bees panel: four bands", () => {
  const BEES = [live("q1", "t1", { role: "queen" }), live("q2", "t2", { role: "queen", startedAt: NOW - 1000 }), live("a", "t1", { deptId: "d1" }), live("b", "t1", { deptId: "d2" }), live("c", "t1"), live("s", "t2"), live("n", "t0"),
    live("w", "t2", { status: "queued", waitReason: "Waiting for Bee s to finish" }), live("wd", "t1", { status: "queued", deptId: "d2", waitReason: "Waiting for a free bee slot" }), fin("f1", "t1"), fin("f2", "t2")];

  test("the order is Queen Bee, Queued, Active, Finished, and the Queen stays outside the scroller", () => {
    const p = panel(BEES);
    assert.ok(p.at.every((x, i) => x >= 0 && (!i || x > p.at[i - 1])), String(p.at));
    const scroll = p.html.indexOf("data-bz-scroll"); assert.ok(scroll > p.at[0] && scroll < p.at[1]);
    for (const [part, label] of [[p.queen, "Queen Bee"], [p.queued, "Queued Bees"], [p.active, "Active Bees"], [p.finished, "Finished Bees"]]) assert.ok(part.includes(label), label);
    assert.doesNotMatch(p.html, /\p{Extended_Pictographic}/u, "no emoji");
  });
  test("the Queen is the one of the open chat", () => {
    assert.match(panel(BEES).queen, /data-id="q1"/); assert.doesNotMatch(panel(BEES).html, /data-id="q2"/);
    assert.match(panel(BEES, { open: "p2", threadId: "t2" }).queen, /data-id="q2"/);
    assert.match(panel(BEES, { open: "p3", threadId: "t3" }).queen, /standby/);
  });
  test("a waiting bee of a folded project shows with its project, its department and what it waits for", () => {
    const p = panel(BEES);
    assert.match(p.queued, /data-id="w"[^]*Shop Site[^]*Waiting for Bee s to finish/); assert.match(p.queued, /Rung Game \/ Sound[^]*Waiting for a free bee slot/); assert.match(p.queued, /\(2\)/);
  });
  test("tasks of a Studio job that no bee has yet are listed too, from every project", () => {
    const summaries = { ...SUMMARIES, p2: { departments: [{ id: "x", name: "Checkout" }], activeJob: { queuedTasks: [{ id: "k1", deptId: "x", title: "Pay button" }], queuedTotal: 3 } } };
    const p = panel(BEES, { groups: { summaries, studioOn: (id) => id === "p2" } }); assert.match(p.queued, /Pay button[^]*Shop Site \/ Checkout/); assert.match(p.queued, /\+2 more waiting in Shop Site/); assert.match(p.queued, /\(5\)/);
    assert.doesNotMatch(panel(BEES, { groups: { summaries, studioOn: () => false } }).queued, /Pay button/);
  });
  test("Active: Project > Department, direct bees without a heading, No project last", () => {
    const { view } = panel(BEES); view.toggle(NO_PROJECT); const p = panel(BEES, { view, follow: false });
    const one = group(p.active, "p1"); assert.match(one, /3 working/);
    assert.ok(one.indexOf('data-id="c"') < one.indexOf("Art") && one.indexOf("Art") < one.indexOf('data-id="a"') && one.indexOf('data-id="a"') < one.indexOf("Sound") && one.indexOf("Sound") < one.indexOf('data-id="b"'));
    const two = group(p.active, "p2"); assert.match(two, /1 working/); assert.doesNotMatch(two, /data-id="s"/, "folded: no bee is drawn");
    const none = group(p.active, NO_PROJECT); assert.match(none, /No project/); assert.match(none, /data-id="n"/); assert.doesNotMatch(none, /bz-dsub/);
    assert.ok(p.active.indexOf('data-bz-proj="none"') > p.active.indexOf('data-bz-proj="p2"'));
    assert.doesNotMatch(p.active, /finished|data-id="f/i, "no finished row inside a project");
  });
  test("opening a chat opens its project and folds the others, except the pinned ones", () => {
    const kept = {}; const storage = { getItem: (k) => kept[k] ?? null, setItem: (k, v) => { kept[k] = v; }, removeItem: (k) => { delete kept[k]; } };
    const v = createBeeGroups({ storage }); const state = () => ["p1", "p2", "p3"].map((id) => v.isOpen(id));
    v.follow("p1"); assert.deepEqual(state(), [true, false, false]);
    v.toggle("p3"); assert.deepEqual(state(), [true, false, true]); v.follow("p2"); assert.deepEqual(state(), [false, true, false], "a click lasts until the next chat");
    v.togglePin("p1"); assert.deepEqual(state(), [true, true, false]); v.follow("p3"); assert.deepEqual(state(), [true, false, true]);
    const again = createBeeGroups({ storage }); again.follow("p2"); assert.equal(again.isOpen("p1"), true, "a pin survives a restart");
    again.togglePin("p1", ["p1", "p2"]); assert.equal(kept[PINNED_KEY], undefined); assert.equal(again.isOpen("p1"), false);
    assert.doesNotThrow(() => createBeeGroups({ storage: { getItem: () => "{broken" } }).follow(null));
  });
  test("a folded project warns about a stalled and a freshly failed bee, not about old ones or the user's own stop", () => {
    const bees = [...BEES, live("st", "t2", { lastActivityAt: NOW - 3_600_000, startedAt: NOW - 7_200_000 }), fin("bad", "t3", { status: "failed" }), fin("mine", "t1", { status: "failed", stoppedByUser: true }), fin("past", "t1", { status: "failed", endedAt: NOW - FAIL_BADGE_MS - 1 })];
    const p = panel(bees); assert.match(group(p.active, "p2"), /aria-expanded="false"[^]*data-proj-warn="stalled"[^>]*>1 stalled/); assert.match(group(p.active, "p3"), /data-proj-warn="failed"[^>]*>1 failed[^]*0 working/);
    assert.doesNotMatch(group(p.active, "p1"), /data-proj-warn/); assert.equal(beeWarnKey(bees, NOW), "st,bad"); assert.equal(beeWarnKey(BEES, NOW), "");
  });
  test("names from outside are escaped", () => {
    const evil = "<img src=x onerror=1>"; const p = panel([live("a", "t1", { deptId: "d1", name: evil }), live("w", "t1", { status: "queued" })], { groups: { projects: [{ id: "p1", name: evil }], summaries: { p1: { departments: [{ id: "d1", name: evil }] } } } });
    assert.doesNotMatch(p.html, /<img/);
  });
});

describe("1b) Finished Bees: one list for every project", () => {
  const many = Array.from({ length: 350 }, (_, i) => fin(`f${i}`, i % 3 === 0 ? "t1" : i % 3 === 1 ? "t2" : "t0", { endedAt: NOW - i * 1000, ...(i % 6 === 0 ? { deptId: "d1" } : {}) }));
  test("closed: the total of all projects and not one card", () => { const p = panel(many); assert.match(p.finished, /Finished Bees <span class="bz-n">\(350\)/); assert.equal(count(p.html, /bz-card fin/g), 0); });
  test("opened: Project > Department, folded projects draw nothing, an open one a page at a time", () => {
    const p = panel(many, { finishedOpen: true }); const one = group(p.finished, "p1", "data-bz-finproj");
    assert.match(one, /aria-expanded="true"/); assert.match(one, /Rung Game[^]*117/); assert.match(one, /Art <span class="bz-n">\(59\)/); assert.equal(count(one, /bz-card fin/g), FINISHED_PAGE); assert.match(one, /67 remaining/);
    assert.equal(count(p.html, /bz-card fin/g), FINISHED_PAGE); assert.match(group(p.finished, "p2", "data-bz-finproj"), /aria-expanded="false"[^]*117/); assert.match(group(p.finished, NO_PROJECT, "data-bz-finproj"), /No project[^]*116/);
    assert.equal(count(panel(many, { finishedOpen: true, finishedShown: Infinity }).finished, /bz-card fin/g), 117);
  });
  test("the filter looks through every project", () => { const p = panel(many, { finishedOpen: true, finishedFilter: "f349" }); assert.equal(count(p.finished, /bz-card fin/g), 1); assert.match(p.finished, /data-id="f349"/); });
  test("350 finished bees are drawn fast", () => {
    const time = (o) => { panel(many, o); const t = performance.now(); for (let i = 0; i < 10; i++) panel(many, o); return (performance.now() - t) / 10; };
    const closed = time({}); const open = time({ finishedOpen: true }); assert.ok(closed < 50, `closed: ${closed.toFixed(1)} ms`); assert.ok(open < 100, `open: ${open.toFixed(1)} ms`);
  });
  test("bees whose record was dropped still count, also after a restart", () => {
    const dataDir = path.join(root, "store"); const opts = { dataDir, swarmStatePath: path.join(root, "swarm.json"), storage: "sqlite" };
    let s = new StateStore(opts); assert.equal(s.state.droppedBees, 0);
    s.state.workers = Array.from({ length: WORKER_HISTORY_MAX }, (_, i) => ({ id: `o${i}`, role: i < 2 ? "queen" : "worker", status: "done", endedAt: 1000 + i })); s.save();
    for (let i = 0; i < 5; i++) s.upsertWorker({ id: `new${i}`, role: "worker", status: "done", endedAt: NOW + i });
    assert.equal(s.state.workers.length, WORKER_HISTORY_MAX + 2, "v1.1.1: the two Queen runs have places of their own"); assert.equal(s.state.droppedBees, 3, "498 + 5 bees for 500 places"); assert.equal(s.compactSnapshot({}).droppedBees, 3);
    s.close?.(); s = new StateStore(opts); assert.equal(s.state.droppedBees, 3); s.close?.();
    const p = panel(many, { groups: { dropped: 1000 }, finishedOpen: true }); assert.match(p.finished, /Finished Bees <span class="bz-n">\(350 listed · 1,350 all time\)/); assert.match(p.finished, /1000 older bees are only counted\. The newest 350 are listed\./);
    assert.ok(p.finished.indexOf("data-bz-filter") < p.finished.indexOf("data-bz-older") && p.finished.indexOf("data-bz-older") < p.finished.indexOf("data-bz-finproj"), "v1.1.4 (BEE-02): the note stands right under the filter field"); assert.match(p.finished, /placeholder="Filter the 350 listed bees…"/);
  });
});

// ------------------------------------------------------------------ 2) pictures
const shots = (n, dir = "C:/shots") => Array.from({ length: n }, (_, i) => `${dir}/s${String(i).padStart(3, "0")}.png`);
describe("2) Queen Bee opens at most 8 pictures in one turn", { concurrency: 4 }, () => {
  test("100 pictures: 8 to open, 92 for a scout, the user's own on top", () => {
    const mine = shots(12, "C:/att"); const p = planQueenPictures([...mine, ...shots(100)], { attached: mine });
    assert.deepEqual([p.attached.length, p.load.length, p.handOff.length], [12, 8, 92]);
    const note = queenPictureNote(shots(100).join("\n")); assert.match(note, /names 100 pictures/); assert.match(note, /other 92 to read-only scout bees/); assert.equal(queenPictureNote(shots(8).join("\n")), "");
    assert.equal(queenPictureNote(mine.join("\n"), { attached: mine }), "");
  });
  test("the counter: the ninth ends the run once; attached, repeated, sub-agent and merely listed ones do not count", () => {
    const mine = shots(30, "C:\\att"); const c = createPictureCounter({ attached: mine }); const read = (detail, o) => c.note({ type: "tool", name: "Read", detail, ...o });
    assert.ok(!mine.some((x) => read(x.replace(/\\/g, "/").toUpperCase()))); assert.ok(!shots(50, "C:/sub").some((x) => read(x, { sub: true })));
    assert.ok(!c.note({ type: "tool", name: "Bash", detail: "ls C:/shots/a.png" }) && !read("C:/x/code.js") && !c.note({ type: "text", text: "a.png" }));
    const s = shots(9); assert.ok(!s.slice(0, 8).some((x) => read(x)) && !read(s[0]) && !c.over); assert.equal(read(s[8]), true); assert.equal(c.over, true); assert.equal(read("C:/shots/more.png"), false);
  });
  test("a sub-agent's call is marked by the stream parser", () => {
    const line = (o) => JSON.stringify({ type: "assistant", ...o, message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "C:/a.png" } }] } }); const p = createStreamParser("claude");
    assert.equal(p.push(line({})).find((e) => e.type === "tool").sub, undefined); assert.equal(p.push(line({ parent_tool_use_id: "toolu_1" })).find((e) => e.type === "tool").sub, true);
  });
  test("only the newest user message's pictures are free", () => {
    const att = (n) => ({ role: "user", meta: { attachments: [{ url: `/api/attachments/${n}` }] } });
    assert.deepEqual(attachedPicturePaths([att("img_old.png"), { role: "assistant" }, att("img_new.png"), { role: "system" }], "D").map((p) => path.basename(p)), ["img_new.png"]);
    assert.deepEqual(attachedPicturePaths([{ role: "user", meta: { attachments: [{ url: "/api/attachments/../x.png" }] } }], "D"), []);
  });
  const queenHive = (files) => makeHive({ depts: [], run: async (_k, o, rec) => {
    rec.opened = 0;
    for (const f of files(rec, o)) { rec.opened++; o.onEvent({ type: "tool", name: "Read", detail: f }); await new Promise((r) => setTimeout(r, 1)); }
    return { text: "REPLY_TO_USER:\nI looked at them.", sessionId: `ses_${rec.runId}` };
  } });
  test("in a chat: 100 pictures end the run, the chat says so, and a fresh session gets the list of 8", async () => {
    const h = await queenHive((rec) => (rec.runId === "run_1" ? shots(100) : shots(8)));
    await h.orch.handleMessage(h.tid, "look at the folder", { chatText: "look at the folder" });
    const q = h.runners.log; assert.equal(q.length, 2); assert.equal(q[1].o.resume ?? null, null);
    assert.match(q[1].o.prompt, /Picture limit reached/); assert.ok(q[1].o.prompt.includes("s007.png") && !q[1].o.prompt.includes("s009.png"));
    const notes = h.messages().filter((m) => m.meta?.queenPictureLimit); assert.equal(notes.length, 1); assert.match(notes[0].text, /more than 8 pictures/); assert.equal(notes[0].meta.queenPictureLimit.limit, QUEEN_PICTURE_LIMIT);
    assert.ok(h.messages().some((m) => m.role !== "user" && /I looked at them/.test(m.text)), "her answer of the second run arrives");
    assert.equal(h.store.cliSessionFor(h.tid, q[1].o.provider.runner), "ses_run_2");
  });
  test("in a chat: 8 pictures, or 20 the user attached, run through", async () => {
    let att = []; const h = await queenHive(() => [...att, ...shots(8)]);
    const names = Array.from({ length: 20 }, (_, i) => `img_${i}.png`); att = names.map((n) => path.join(h.store.dataDir, "attachments", n));
    h.store.addMessage(h.tid, { role: "user", text: "see these", meta: { attachments: names.map((n) => ({ url: `/api/attachments/${n}`, name: n })) } });
    const r = await h.orch.runQueen({ prompt: "see these", threadId: h.tid }); assert.equal(r.ok, true, r.error); assert.equal(h.runners.log.length, 1); assert.equal(h.runners.log[0].opened, 28); assert.ok(!h.messages().some((m) => m.meta?.queenPictureLimit));
  });
});

// ------------------------------------------------------------------ 3) + 4) hive of plain bees
const isReview = (o) => /## (?:Worker results|Original request)/.test(o.prompt);
/** The Queen sends `plan` once; bee(letter, o, rec) answers for the bee whose task starts with BEE-<letter>. */
async function plainHive({ plan, bee, ...o }) {
  const h = await makeHive({ depts: [], ...o, run: (_k, r, rec) => {
    if (isReview(r)) return "REPLY_TO_USER:\nReviewed.";
    if (/## New message from the user/.test(r.prompt)) { rec.step = "queen"; return `REPLY_TO_USER:\nOn it.\n\n${json("DISPATCH_PLAN", plan)}`; }
    rec.bee = /(?:^|\n)BEE-(\w)/.exec(r.prompt)?.[1]; return bee(rec.bee, r, rec);
  } });
  h.bee = (n) => h.store.state.workers.find((w) => w.threadId === h.tid && w.name === `Bee ${n}`); h.runs = () => h.runners.log.filter((r) => r.bee).map((r) => r.bee); h.run = (n) => h.runners.log.find((r) => r.bee === n);
  h.say = (text = "go", opt = {}) => h.orch.handleMessage(h.tid, text, { chatText: text, ...opt });
  return h;
}
const reader = (n, extra = {}) => ({ name: `Bee ${n}`, task: `BEE-${n} read things`, taskType: "read_heavy", readOnly: true, ...extra });

describe("3) Astra's web search follows the chat's switch", { concurrency: 4 }, () => {
  const values = (args) => args.filter((a) => a.startsWith("web_search="));
  test("the arguments: always exactly one answer, off unless it is on", () => {
    for (const resume of [null, "ses"]) for (const readOnly of [true, false]) for (const [web, want] of [[true, "live"], [false, "disabled"], [undefined, "disabled"], ["yes", "disabled"]]) assert.deepEqual(values(buildCodexArgs({ web, resume, readOnly, cwd: root })), [`web_search="${want}"`]);
    const inv = (web) => buildRunInvocation({ provider: { id: "codex", runner: "codex", binPath: "codex" }, fullPrompt: "x", cwd: root, web }).args; assert.deepEqual(values(inv(true)), ['web_search="live"']); assert.deepEqual(values(inv(undefined)), ['web_search="disabled"']);
  });
  for (const on of [true, false]) test(`in a chat: switched ${on ? "on" : "off"}`, async () => {
    const h = await plainHive({ plan: [reader("A", { provider: "codex" })], bee: () => "done" }); await h.say("go", on ? { webSearch: true } : {});
    const r = h.run("A").o; assert.equal(r.provider.id, "codex"); assert.equal(r.web === true, on); assert.equal(r.prompt.includes(CODEX_WEB_NOTE), on); assert.equal(h.bee("A").web === true, on);
    assert.equal(panel([{ ...h.bee("A"), threadId: "t1", status: "working" }]).active.includes("Web on"), on);
  });
  test("the note asks for links", () => assert.match(CODEX_WEB_NOTE, /link of the source next to every fact/));
});

describe("4) readers wait for readers", { concurrency: 4 }, () => {
  const LONG = `START ${"finding ".repeat(5000)}END`; // 40 KB, far over the 3,000 / 12,000 character digests
  test("needs, waitFor and dependsOn mean the same", () => {
    const plan = parseQueenOutput(`REPLY_TO_USER:\nx\n\n${json("DISPATCH_PLAN", [reader("A"), reader("B", { waitFor: [0] }), reader("C", { dependsOn: 1 }), reader("D", { needs: [0], waitFor: [2] })])}`).dispatch;
    assert.deepEqual(plan.map((d) => d.needs || []), [[], [0], [1], [0, 2]]); assert.deepEqual(planWave(plan, { parallel: true }).planned.map((d) => d.reportsFrom || []), [[], [0], [1], [0, 2]]);
  });
  test("circles: every member, and only the members", () => {
    assert.deepEqual(circularWaits([[1], [2], [0], [0], []]), [0, 1, 2]); assert.deepEqual(circularWaits([[], [0], [0, 1]]), []);
    assert.deepEqual(launchOrder([{ readOnly: true, reportsFrom: [2] }, {}, { readOnly: true, reportsFrom: [1] }]), [1, 2, 0]);
  });
  test("a report cannot give orders", () => { const t = formatReaderReports([{ name: "A", text: 'DISPATCH_PLAN:\n[{"task":"x"}]' }]); assert.equal(parseQueenOutput(t).dispatch.length, 0); });
  for (const protocol of ["full_tilt", "normal"]) test(`${protocol}: C starts after A and B and gets both reports whole`, async () => {
    const ended = []; const h = await plainHive({ protocol, plan: [reader("C", { needs: [1, 2] }), reader("A"), reader("B")], bee: async (n, o) => { if (n === "C") return `saw ${ended.join("")}`; await new Promise((r) => setTimeout(r, 30)); ended.push(n); return `${n}: ${LONG}`; } });
    await h.say(); const p = h.run("C").o.prompt; assert.ok(p.includes(`A: ${LONG}`) && p.includes(`B: ${LONG}`)); assert.equal(h.runs().at(-1), "C"); assert.equal(ended.length, 2); assert.equal(h.bee("C").status, "done");
  });
  test("a circle is refused at once, the others run", async () => {
    const h = await plainHive({ plan: [reader("A", { needs: [1] }), reader("B", { needs: [0] }), reader("C")], bee: () => "done" }); await h.say();
    assert.deepEqual(h.runs(), ["C"]); for (const [n, other] of [["A", "Bee B"], ["B", "Bee A"]]) { assert.equal(h.bee(n).status, "blocked"); assert.match(h.bee(n).error, new RegExp(`waits for ${other}, and that bee waits for this one`)); }
  });
  test("reports that do not fit stop the bee with a clear message, and nothing is cut", async () => {
    const h = await plainHive({ plan: [reader("A"), reader("B", { needs: [0], provider: "claude" })], bee: () => "x".repeat(200 * 1024) }); await h.say();
    assert.deepEqual(h.runs(), ["A"]); assert.equal(h.bee("B").status, "blocked"); assert.match(h.bee("B").error, /too long for claude \(\d+ KB, and 176 KB fit\)\. Nothing was cut/); assert.equal(h.orch.activeWorkers.size, 0); assert.equal(h.orch.heavyWorkers.size, 0);
  });
  test("a failed reader is named, and the one behind it is skipped", async () => {
    const h = await plainHive({ plan: [reader("A"), reader("B", { needs: [0] })], bee: () => ({ ok: false, error: "boom" }) }); await h.say();
    assert.ok(!h.runs().includes("B")); assert.match(h.bee("B").error, /Bee A did not finish cleanly, so the report this bee waits for is missing/);
  });
});

describe("Heading pills on a background picture", () => {
  const css = fs.readFileSync(new URL("../web/styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const split = (sel) => sel.trim().split(/,(?![^(]*\))/).map((s) => s.trim());
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sels: split(m[1]), body: m[2] }));
  const HEADS = [".dh > span:first-child", ".dh > .muted", ".u-key", ".models-sec-head > span", ".models-hidden-txt", ".bz-sec-h", ".bz-empty"];
  test("every small heading shares one pill that hugs its text", () => {
    const pill = rules.find((r) => HEADS.every((h) => r.sels.includes(h)));
    assert.ok(pill, "one shared rule covers all headings");
    assert.match(pill.body, /width: fit-content/); assert.match(pill.body, /max-width: 100%/); assert.match(pill.body, /border-radius: 999px/); assert.match(pill.body, /color: var\(--text-2\)/);
    const solid = pill.body.match(/background: color-mix\(in srgb, var\(--panel\) (\d+)%, transparent\)/); assert.ok(solid && Number(solid[1]) >= 90, "nearly solid background");
    assert.doesNotMatch(pill.body, /backdrop-filter|will-change|animation|filter:/);
  });
  test("Finished Bees is a solid sticky pill, never a full-width bar", () => {
    const own = rules.filter((r) => r.sels.some((s) => /\.bz-sec-(toggle|h)$/.test(s)));
    for (const r of own) assert.doesNotMatch(r.body, /(^|[^-])width: 100%|background: (none|var\(--bg\))|flex: 1|align-self: stretch/, r.sels.join(", "));
    const sticky = own.find((r) => /position: sticky/.test(r.body)); assert.ok(sticky); assert.match(sticky.body, /background: var\(--panel\)/);
    assert.ok(rules.some((r) => r.sels.includes(".bz-sec-toggle:focus-visible") && /outline: 2px solid/.test(r.body)), "visible keyboard focus");
    assert.match(panel([fin("f1", "t1")]).finished, /<button[^>]*class="bz-sec-h bz-sec-toggle"/);
  });
  test("the Imported Chats divider wears the same pill, and nothing else in the sidebar does", () => {
    const LBL = "#threadList li.sidebar-divider .sd-lbl"; const pill = rules.find((r) => HEADS.every((h) => r.sels.includes(h))); assert.ok(pill.sels.includes(LBL)); assert.deepEqual(pill.sels.filter((x) => x.startsWith("#threadList")), [LBL]);
    for (const r of rules.filter((x) => x.sels.includes("#threadList li.sidebar-divider"))) assert.doesNotMatch(r.body, /opacity: \.\d|backdrop-filter|animation/, "the pill is as solid as the others");
    assert.ok(rules.some((r) => r.sels.includes("#threadList li.sidebar-divider::after") && /flex: 1 1 auto/.test(r.body)), "the line fills what the pill leaves");
  });
  test("the divider line of a model group starts after its pill", () => assert.ok(rules.some((r) => r.sels.includes(".models-sec-head::before") && /display: none/.test(r.body))));
});
