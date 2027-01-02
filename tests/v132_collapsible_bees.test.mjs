// v1.4.0 (BEE-01): Queued Bees and Active Bees fold like Finished Bees. Open by default, each remembers its own state, a closed band draws no
// row, and closed Active Bees still shows what stalled or failed. The handler and the 1 s tick are the real text of web/app.js.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBeeLiveStatus } from "../web/bee_live_status.js";
import { FAIL_BADGE_MS, beeWarnKey, beesHtml, createBeeGroups } from "../web/bees_panel.js";
import { WORKER_STALL_SEC } from "../web/worker_activity.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const APP = fs.readFileSync(path.join(ROOT, "web/app.js"), "utf8").replace(/\r\n/g, "\n");
const CSS = fs.readFileSync(path.join(ROOT, "web/styles.css"), "utf8");
const NOW = 1_800_000_000_000;
const PROJECTS = [{ id: "p1", name: "Rung Game" }, { id: "p2", name: "Shop Site" }];
const THREADS = [{ id: "t1", projectId: "p1" }, { id: "t2", projectId: "p2" }];
const live = (id, threadId, o = {}) => ({ id, name: `Bee ${id}`, threadId, providerId: "claude", status: "working", startedAt: NOW - 60_000, lastActivityAt: NOW - 1000, ...o });
const wait = (id, threadId, o = {}) => live(id, threadId, { status: "queued", waitReason: "Waiting for a free bee slot", ...o });
const fin = (id, threadId, o = {}) => live(id, threadId, { status: "done", startedAt: NOW - 90_000, endedAt: NOW - 30_000, ...o });
const stalled = (id, threadId) => live(id, threadId, { startedAt: NOW - 7_200_000, lastActivityAt: NOW - 3_600_000 });
const BEES = [live("a", "t1"), live("b", "t2"), wait("w1", "t1"), wait("w2", "t2"), fin("f", "t1")];

function groupsOf({ open = "p1", ...o } = {}) {
  const view = createBeeGroups(); view.follow(open);
  return { view, threadId: "t1", projects: PROJECTS, threads: THREADS, summaries: {}, ...o };
}
function parts(html) {
  const at = ["queen", "queued", "buzzing", "finished"].map((k) => html.indexOf(`data-sec="${k}"`));
  assert.ok(at.every((x, i) => x >= 0 && (!i || x > at[i - 1])), String(at));
  const start = (i) => html.lastIndexOf("<section", at[i]);
  return { html, queued: html.slice(start(1), start(2)), active: html.slice(start(2), start(3)), finished: html.slice(start(3)), strip: html.slice(html.indexOf("data-bz-strip")) };
}
const panel = (workers, { groups, ...o } = {}) => parts(beesHtml(workers, { now: NOW, finishedOpen: false, groups: groupsOf(groups), ...o }));
const head = (html, key) => html.match(new RegExp(`<button type="button" class="bz-sec-h bz-sec-toggle" data-sec-h="${key}"[^]*?</button>`))?.[0] || "";
/** What stands in the section after its heading. */
const body = (part, key) => { const h = head(part, key); return part.slice(part.indexOf(h) + h.length, part.indexOf("</section>")); };
const count = (s, re) => (s.match(re) || []).length;

describe("1) the two headings (REQ-B2)", () => {
  test("without an option both bands are open, as before", () => {
    const p = panel(BEES);
    assert.match(p.queued, /data-id="w1"[^]*data-id="w2"/); assert.match(p.active, /data-id="a"/);
    assert.equal(p.html, panel(BEES, { queuedOpen: true, activeOpen: true }).html);
  });
  for (const [key, label, n, opt] of [["queued", "Queued Bees", 2, "queuedOpen"], ["buzzing", "Active Bees", 2, "activeOpen"]]) {
    test(`${label}: a real button with its state, its count and its focus key`, () => {
      for (const open of [true, false]) {
        const p = panel(BEES, { [opt]: open }); const h = head(p.html, key);
        assert.ok(p.html.includes(`<section class="bz-sec${open ? "" : " closed"}" data-sec="${key}">`), key);
        assert.match(h, new RegExp(`data-sec-h="${key}" data-toggle-band="${key}" data-bz-keep="${key}" aria-expanded="${open}" data-tip="[^"]+"`));
        assert.ok(h.includes(`<span class="bz-caret" aria-hidden="true">${open ? "▾" : "▸"}</span> ${label} <span class="bz-n">(${n})</span>`), h);
      }
    });
    test(`${label}: closed draws nothing under the heading, and leaves the other bands alone`, () => {
      const on = panel(BEES); const p = panel(BEES, { [opt]: false }); const other = key === "queued" ? "active" : "queued"; const mine = key === "queued" ? "queued" : "active";
      assert.equal(body(p[mine], key), ""); assert.notEqual(body(on[mine], key), "");
      assert.equal(p[other], on[other]); assert.equal(p.finished, on.finished);
    });
    test(`${label}: closed and empty shows a zero and no empty-state line`, () => {
      const p = panel([], { [opt]: false }); const mine = key === "queued" ? p.queued : p.active;
      assert.match(head(p.html, key), /\(0\)/); assert.equal(body(mine, key), "");
    });
  }
  test("waiting Studio tasks still count in closed Queued Bees", () => {
    const summaries = { p2: { departments: [{ id: "x", name: "Checkout" }], activeJob: { queuedTasks: [{ id: "k1", deptId: "x", title: "Pay button" }], queuedTotal: 3 } } };
    const p = panel(BEES, { groups: { summaries }, queuedOpen: false });
    assert.match(head(p.html, "queued"), /\(5\)/); assert.doesNotMatch(p.html, /Pay button|more waiting/);
  });
  test("Active Bees never says finished, whatever it shows", () => {
    const bad = [...BEES, stalled("s", "t2"), fin("x", "t1", { status: "failed" })];
    for (const activeOpen of [true, false]) assert.doesNotMatch(head(panel(bad, { activeOpen }).html, "buzzing"), /finished/i);
    assert.doesNotMatch(panel(bad, { activeOpen: false }).active, /finished/i);
  });
  test("every focus key stands once, and there is no emoji", () => {
    const p = panel(BEES, { finishedOpen: true }); const keys = [...p.html.matchAll(/data-bz-keep="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(new Set(keys).size, keys.length); for (const k of ["queued", "buzzing", "finished"]) assert.ok(keys.includes(k), k);
    assert.doesNotMatch(p.html, /\p{Extended_Pictographic}/u);
  });
  test("the short strip keeps the counts of closed bands", () => assert.equal(panel(BEES, { queuedOpen: false, activeOpen: false }).strip, panel(BEES).strip));
  test("new work and another chat never open a closed band", () => {
    const more = [...BEES, live("new", "t1"), wait("neww", "t1")]; const p = panel(more, { groups: { open: "p2" }, queuedOpen: false, activeOpen: false });
    assert.match(head(p.html, "queued"), /aria-expanded="false"[^]*\(3\)/); assert.match(head(p.html, "buzzing"), /aria-expanded="false"[^]*\(3\)/); assert.doesNotMatch(p.html, /data-id="neww?"/);
  });
  test("the panel without projects has no band toggle (REQ-B4)", () => {
    const plain = beesHtml(BEES, { now: NOW }); assert.doesNotMatch(plain, /data-toggle-band|data-sec-warn/);
    assert.equal(beesHtml(BEES, { now: NOW, queuedOpen: false, activeOpen: false }), plain);
  });
});

describe("2) warnings of closed Active Bees (REQ-B3)", () => {
  const warn = (workers, o = {}) => head(panel(workers, { activeOpen: false, ...o }).html, "buzzing");
  test("stalled and freshly failed bees of every project are counted", () => {
    const h = warn([...BEES, stalled("s1", "t1"), stalled("s2", "t2"), fin("x", "t2", { status: "failed" }), fin("y", "t1", { status: "blocked" })]);
    assert.match(h, /class="bz-proj-warn bad" data-sec-warn="failed"[^>]*>2 failed</); assert.match(h, /class="bz-proj-warn" data-sec-warn="stalled"[^>]*>2 stalled</);
    assert.doesNotMatch(h, /data-proj-warn/); assert.ok(h.replace(/<[^>]+>/g, "").endsWith("Active Bees (4) 2 failed 2 stalled"), "a screen reader hears separate words");
  });
  test("a fresh failure shows with nobody working", () => { const h = warn([fin("x", "t1", { status: "failed" })]); assert.match(h, /\(0\)/); assert.match(h, /data-sec-warn="failed"[^>]*>1 failed/); assert.doesNotMatch(h, /stalled/); });
  test("the user's own stop, an old failure and healthy bees raise no warning", () => {
    assert.doesNotMatch(warn([...BEES, fin("m", "t1", { status: "failed", stoppedByUser: true }), fin("o", "t1", { status: "failed", endedAt: NOW - FAIL_BADGE_MS - 1 })]), /data-sec-warn/);
  });
  test("open, the project rows warn and the heading does not", () => {
    const p = panel([...BEES, stalled("s", "t2")]); assert.doesNotMatch(p.html, /data-sec-warn/); assert.match(p.active, /data-proj-warn="stalled"/);
    assert.doesNotMatch(panel([...BEES, stalled("s", "t2")], { queuedOpen: false }).html, /data-sec-warn/);
  });
  test("a warning may wrap in a narrow pane instead of being cut off", () => {
    assert.match(CSS, /\.bz-sec-toggle:has\(> \[data-sec-warn\]\) \{ white-space: normal; \}/);
  });
});

// ------------------------------------------------------------------ the real lines of web/app.js
const between = (from, to) => { const i = APP.indexOf(from); const j = APP.indexOf(to, i); assert.ok(i >= 0 && j > i, from); return APP.slice(i, j); };
const STATE = ["Queued", "Active", "Finished"].map((n) => { const m = APP.match(new RegExp(`^let bees${n}Open = .*$`, "m")); return m ? m[0] : ""; }).join("\n");
function app({ stored = {}, broken = false } = {}) {
  const saved = { ...stored }; let renders = 0;
  const localStorage = { getItem: (k) => saved[k] ?? null, setItem: (k, v) => { if (broken) throw new Error("storage blocked"); saved[k] = v; } };
  const click = between("const band = e.target.closest(\"[data-toggle-band]\")", "const b = e.target.closest(\".bz-card[data-id]\")");
  const api = new Function("localStorage", "renderBees", `${STATE}\nreturn { click(e) { ${click} return "past"; }, get: () => [beesQueuedOpen, beesActiveOpen, beesFinishedOpen] };`)(localStorage, () => { renders++; });
  const on = (attr, value = "") => ({ target: { closest: (sel) => (sel === `[${attr}]` ? { dataset: { toggleBand: value } } : null) } });
  return { saved, get: api.get, renders: () => renders, band: (k) => api.click(on("data-toggle-band", k)), finished: () => api.click(on("data-toggle-finished")), card: () => api.click(on("data-id")) };
}

describe("3) state and clicks in web/app.js (REQ-B1)", () => {
  test("Queued and Active start open, Finished starts closed; only a stored 0 closes", () => {
    assert.deepEqual(app().get(), [true, true, false]);
    assert.deepEqual(app({ stored: { hmd_bees_queued: "0" } }).get(), [false, true, false]); assert.deepEqual(app({ stored: { hmd_bees_active: "0" } }).get(), [true, false, false]);
    assert.deepEqual(app({ stored: { hmd_bees_queued: "1", hmd_bees_active: "junk", hmd_bees_finished: "1" } }).get(), [true, true, true]);
  });
  test("a click flips and saves only its own band, and draws once", () => {
    const a = app(); a.band("queued"); assert.deepEqual(a.get(), [false, true, false]); assert.deepEqual(a.saved, { hmd_bees_queued: "0" }); assert.equal(a.renders(), 1);
    a.band("buzzing"); assert.deepEqual(a.get(), [false, false, false]); assert.deepEqual(a.saved, { hmd_bees_queued: "0", hmd_bees_active: "0" });
    a.band("queued"); assert.deepEqual(a.get(), [true, false, false]); assert.equal(a.saved.hmd_bees_queued, "1"); assert.deepEqual(app({ stored: a.saved }).get(), [true, false, false], "after a restart");
    a.finished(); assert.deepEqual(a.get(), [true, false, true]); assert.equal(a.saved.hmd_bees_finished, "1"); assert.equal(a.renders(), 4);
  });
  test("with blocked storage it still folds for this session", () => { const a = app({ broken: true }); a.band("queued"); a.band("buzzing"); assert.deepEqual(a.get(), [false, false, false]); assert.deepEqual(a.saved, {}); assert.equal(a.renders(), 2); });
  test("an unknown band changes nothing, and other clicks go on", () => { const a = app(); a.band("other"); assert.deepEqual(a.get(), [true, true, false]); assert.deepEqual(a.saved, {}); assert.equal(a.card(), "past"); });
  test("only the click changes them, and the panel gets both", () => {
    for (const n of ["beesQueuedOpen", "beesActiveOpen"]) assert.equal(count(APP, new RegExp(`\\b${n} = `, "g")), 2, n);
    assert.match(APP, /beesHtml\(workers, \{[^\n]*queuedOpen: beesQueuedOpen, activeOpen: beesActiveOpen,/);
  });
});

describe("4) the live tick with closed Active Bees (REQ-B3)", () => {
  test("no row to write to is fine; a new stall and an ending failure change the heading on the next tick", () => {
    const S = { st: { workers: [live("a", "t1", { stallAfterSec: 60 })] } }; let html = ""; let renders = 0;
    const tick = new Function("$$", "WORKER_STALL_SEC", "idleLabel", "isStalled", "S", "beeWarnKey", "beesHtml", "groups", "out",
      `let beesWarned = ""; const liveBees = () => S.st.workers; let at = 0;
       const renderBees = () => { beesWarned = beeWarnKey(liveBees(), at); out(beesHtml(liveBees(), { now: at, activeOpen: false, finishedOpen: false, groups })); };
       ${between("function tickBeeIdle(", "\nfunction beeLive()")}
       return (t) => { at = t; tickBeeIdle(t); };`)(() => [], WORKER_STALL_SEC, () => "", () => false, S, beeWarnKey, beesHtml, groupsOf(), (x) => { html = x; renders++; });
    tick(NOW); assert.equal(renders, 0);
    tick(NOW + 120_000); assert.equal(renders, 1); assert.match(head(html, "buzzing"), /data-sec-warn="stalled"[^>]*>1 stalled/);
    tick(NOW + 121_000); assert.equal(renders, 1, "nothing new, nothing drawn");
    S.st.workers = [fin("x", "t1", { status: "failed", endedAt: NOW + 121_000 })];
    tick(NOW + 122_000); assert.match(head(html, "buzzing"), /\(0\)[^]*data-sec-warn="failed"[^>]*>1 failed/);
    tick(NOW + 121_000 + FAIL_BADGE_MS + 1); assert.equal(renders, 3); assert.doesNotMatch(head(html, "buzzing"), /data-sec-warn/);
  });
  test("live lines of hidden bees are kept and stand there again once the band opens", () => {
    let els = []; const queue = []; const ctl = createBeeLiveStatus({ root: { querySelectorAll: () => els }, raf: (fn) => queue.push(fn) });
    const flush = () => { while (queue.length) queue.shift()(); };
    assert.doesNotThrow(() => { ctl.push({ workerId: "a", role: "worker", activity: { lastActivityText: "Reading app.js" } }); flush(); ctl.apply(["a"]); });
    els = [{ dataset: { bzLive: "a" }, textContent: "Working…" }]; ctl.apply(["a"]); assert.equal(els[0].textContent, "Reading app.js");
  });
});
