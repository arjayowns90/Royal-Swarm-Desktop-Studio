// v2.12.2 (GPU-13): while another window is in front, the 3D head, the slideshow and the snow stand still, keep their last picture and
// go on with a fresh one; and nothing keeps a GPU layer that has no visible effect. Fake GPU and window in Node, then one headless browser.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import { createHoneycombHead } from "../web/honeycomb_head.js";
import { createBackgrounds, createSlideHost } from "../web/bg_slideshow.js";
import { createSeasons } from "../web/seasons.js";
import { FRAME_FOCUS_POLL_MS, watchAway } from "../web/window_away.js";
import { applyAppearance } from "../web/customizer.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CSS = fs.readFileSync(path.join(ROOT, "web", "styles.css"), "utf8").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
const flush = () => new Promise((r) => setImmediate(r));

/** A window and its document that send real listener calls. */
function fakeWindow() {
  const make = () => { const on = new Map(); return { on, addEventListener: (n, f) => { if (!on.has(n)) on.set(n, new Set()); on.get(n).add(f); }, removeEventListener: (n, f) => on.get(n)?.delete(f), fire: (n) => { for (const f of [...(on.get(n) || [])]) f({ type: n }); }, count: () => [...on.values()].reduce((a, s) => a + s.size, 0) }; };
  const win = make(); const doc = Object.assign(make(), { hidden: false, focused: true, activeElement: null, hasFocus() { return this.focused; }, defaultView: win });
  return { win, doc, blur: () => { doc.focused = false; win.fire("blur"); }, focus: () => { doc.focused = true; win.fire("focus"); }, hide: (h) => { doc.hidden = h; doc.fire("visibilitychange"); } };
}
/** Put stand-ins on globalThis for one test. */
async function withGlobals(over, fn) {
  const saved = Object.keys(over).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  for (const [k, value] of Object.entries(over)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  try { return await fn(); } finally { for (const [k, d] of saved) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } }
}
function frames() {
  const pending = new Map(); let id = 0;
  return { pending, raf: (f) => { pending.set(++id, f); return id; }, caf: (i) => { pending.delete(i); }, run: (t) => { const list = [...pending.values()]; pending.clear(); for (const f of list) f(t); } };
}
const MOLD = { format: "HMDHC1", edgeLen: 0.01, period: 0.02, count: 3, cells: [0, 1, 2].map((t) => ({ t, x: t * 0.05, y: 0, z: 0, r: 0, nx: 0, ny: 0, nz: 1, d: 0 })) };
function headRig() {
  const w = fakeWindow(); const f = frames(); const log = { draws: 0, listeners: {} };
  const gl = new Proxy({}, { get(_t, p) {
    if (typeof p !== "string") return undefined;
    if (/^[A-Z_0-9]+$/.test(p)) return p.length;
    if (p === "getShaderParameter" || p === "getProgramParameter") return () => true;
    if (p === "drawArraysInstanced") return () => { log.draws++; };
    return p.startsWith("create") || p === "getUniformLocation" ? () => ({}) : () => undefined;
  } });
  const canvas = { width: 100, height: 100, getContext: (k) => (k === "webgl2" ? gl : null), addEventListener: (n, fn) => { log.listeners[n] = fn; }, removeEventListener() {} };
  const run = (fn) => withGlobals({ document: w.doc, window: w.win, requestAnimationFrame: f.raf, cancelAnimationFrame: f.caf }, () => fn({ ...w, f, log, canvas, head: () => createHoneycombHead(canvas, { quality: "low" }) }));
  return run;
}

describe("is this window in front?", () => {
  test("blur, focus and hidden; a click into an embedded frame is not away, leaving from there is", async (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const w = fakeWindow(); const seen = []; const a = watchAway({ ...w, onChange: (s) => seen.push([s.hidden, s.blurred]) });
    assert.equal(a.away, false); w.blur(); assert.equal(a.away, true); w.win.fire("blur"); w.hide(true); w.focus(); assert.equal(a.away, true, "focused but still hidden"); w.hide(false); assert.equal(a.away, false);
    assert.deepEqual(seen, [[false, true], [true, true], [true, false], [false, false]], "one call per real change");
    w.doc.activeElement = { tagName: "IFRAME" }; w.win.fire("blur"); assert.equal(a.away, false, "the focus is in a frame of this window");
    w.doc.focused = false; t.mock.timers.tick(FRAME_FOCUS_POLL_MS); assert.equal(a.away, true, "Alt-Tab out of the frame"); w.doc.focused = true; t.mock.timers.tick(FRAME_FOCUS_POLL_MS); assert.equal(a.away, false);
    a.stop(); assert.equal(w.win.count() + w.doc.count(), 0); w.doc.focused = false; t.mock.timers.tick(FRAME_FOCUS_POLL_MS * 3); assert.equal(a.away, false, "no timer is left");
  });
});

describe("the 3D head", () => {
  test("stops inside the blur event, keeps its picture, and draws a fresh one on focus", () => headRig()(({ head, f, log, blur, focus, hide }) => {
    const h = head(); h.loadMold(MOLD); f.run(1000); assert.equal(log.draws, 3); assert.equal(f.pending.size, 1);
    blur(); assert.equal(f.pending.size, 0, "the frame that was asked for is taken back"); assert.equal(h.isRunning(), false); assert.equal(h.status().reason, "unfocused"); assert.equal(log.draws, 3, "nothing is cleared or drawn again");
    focus(); assert.equal(log.draws, 6, "one fresh picture right away"); assert.equal(f.pending.size, 1, "and the loop goes on"); assert.equal(h.status().reason, "ok");
    blur(); hide(true); focus(); assert.equal(f.pending.size, 0, "focus while hidden: still stopped"); assert.equal(log.draws, 6); assert.equal(h.status().reason, "hidden");
    hide(false); assert.equal(log.draws, 9); assert.equal(f.pending.size, 1);
    h.destroy();
  }));
  test("never leaves an empty canvas behind another window", () => headRig()(({ head, f, log, win, doc, blur, focus, hide }) => {
    const h = head(); blur(); h.loadMold(MOLD); assert.equal(log.draws, 3, "loaded while unfocused: one picture"); assert.equal(f.pending.size, 0);
    h.resize(200, 100, 1); assert.equal(log.draws, 6, "a new size clears the canvas"); h.resize(200, 100, 1); assert.equal(log.draws, 6);
    hide(true); h.resize(300, 100, 1); assert.equal(log.draws, 6, "hidden: nothing to see"); hide(false); assert.equal(log.draws, 9, "visible again behind the other window"); assert.equal(f.pending.size, 0);
    log.listeners.webglcontextlost({}); log.listeners.webglcontextrestored({}); assert.equal(log.draws, 12, "a new GPU context starts empty");
    h.setOccluded(true); h.setOccluded(false); h.setOccluded(false); assert.equal(log.draws, 15); assert.equal(f.pending.size, 0);
    focus(); blur(); h.stop(); focus(); assert.equal(f.pending.size, 0, "a stopped head is not started by focus");
    h.destroy(); assert.equal(win.count() + doc.count(), 0, "no listener is left");
    const early = head(); early.loadMold(MOLD); const n = log.draws; blur(); assert.equal(log.draws, n + 3, "left before the first frame: it is drawn now"); early.destroy();
  }));
});

/** One slideshow element with its own running fade and one of the chat inside it. */
function slideEl() {
  const props = new Map(); const anims = [];
  const el = { dataset: {}, offsetWidth: 1, isConnected: true, classList: { add() {}, remove() {} }, style: { setProperty: (k, v) => props.set(k, String(v)), removeProperty: (k) => props.delete(k) }, querySelector: () => null, prepend() {}, setAttribute() {}, getAnimations: () => anims };
  const add = (over = {}) => { const a = { transitionProperty: "opacity", effect: { target: el, pseudoElement: "::before" }, playState: "running", pause() { this.playState = "paused"; }, play() { this.playState = "running"; }, ...over }; anims.push(a); return a; };
  return { el, props, add, shown: () => props.get(el.dataset.bgsA === "in" ? "--bgs-a" : "--bgs-b") };
}
describe("the slideshow", () => {
  const cfg = (over = {}) => ({ folder: "C:\\P", order: "name", intervalSec: 60, ...over });
  test("away: no next picture, half fades are held; back: the rest of the wait, not a new one", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const s = slideEl(); const h = createSlideHost(s.el, { loadList: async () => ["1.png", "2.png", "3.png"] }); await h.setSlideshow(cfg()); assert.equal(h.status().position, 0);
    const fade = s.add(); const other = s.add({ effect: { target: {}, pseudoElement: null } }); const glide = s.add({ transitionProperty: undefined });
    t.mock.timers.tick(50_000); h.suspend(true); assert.equal(s.el.dataset.bgsSuspended, "true"); assert.equal(fade.playState, "paused"); assert.equal(other.playState, "running", "the chat inside is left alone"); assert.equal(glide.playState, "running", "CSS pauses this one");
    t.mock.timers.tick(600_000); await flush(); assert.equal(h.status().position, 0, "no picture change while away");
    h.suspend(false); assert.equal(fade.playState, "running"); assert.equal(s.el.dataset.bgsSuspended, undefined); t.mock.timers.tick(9_000); await flush(); assert.equal(h.status().position, 0); t.mock.timers.tick(1_500); await flush(); await flush(); assert.equal(h.status().position, 1);
    h.clear();
  });
  test("a picture that finishes loading while away waits; the first one does not", async () => {
    const loads = []; class Image { set src(u) { this.url = u; loads.push(this); } }
    await withGlobals({ Image }, async () => {
      const s = slideEl(); const h = createSlideHost(s.el, { loadList: async () => ["1.png", "2.png"] }); h.suspend(true);
      const p = h.setSlideshow(cfg()); await flush(); loads[0].onload(); await p; assert.match(s.shown(), /1\.png/, "never an empty background");
      h.suspend(false); const step = h.next(); h.suspend(true); loads[1].onload(); await step; assert.match(s.shown(), /1\.png/); h.suspend(false); assert.match(s.shown(), /2\.png/); h.clear();
    });
  });
  test("the picture filter exists only while there is a blur", () => {
    const { el } = slideEl(); const h = createSlideHost(el, { loadList: async () => [] });
    h.setImage("/a.png", { blur: 0 }); assert.equal(el.dataset.bgsBlur, undefined); h.setImage("/a.png", { blur: 6 }); assert.equal(el.dataset.bgsBlur, "on"); h.clear(); assert.equal(el.dataset.bgsBlur, undefined);
  });
  test("the window's blur and focus reach the global picture", () => {
    const w = fakeWindow(); const { el: bg } = slideEl(); const doc = Object.assign(w.doc, { body: { dataset: {} }, getElementById: (id) => (id === "appBg" ? bg : null), querySelector: () => null, querySelectorAll: () => [] });
    const s = { bgMode: "image", bgSlideshow: { animation: "pan_lr" } }; const b = createBackgrounds({ api: async () => ({}), getSettings: () => s, doc }); b.apply(s); assert.equal(bg.dataset.bgsAnim, "pan_lr");
    w.blur(); assert.equal(bg.dataset.bgsSuspended, "true"); b.apply(s); assert.equal(bg.dataset.bgsSuspended, "true"); w.focus(); assert.equal(bg.dataset.bgsSuspended, undefined); w.hide(true); assert.equal(bg.dataset.bgsSuspended, "true");
  });
});

test("falling snow: no frame loop while away, one picture after a resize, and it goes on after focus", async () => {
  const w = fakeWindow(); const f = frames(); const any = () => new Proxy(function () {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => 0 : any()), apply: () => any(), set: () => true });
  Object.assign(w.win, { innerWidth: 800, innerHeight: 600, devicePixelRatio: 1 }); const canvas = { style: {}, hidden: true, width: 0, height: 0, getContext: () => any() };
  await withGlobals({ document: w.doc, window: w.win, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, requestAnimationFrame: f.raf, cancelAnimationFrame: f.caf }, () => {
    const s = createSeasons(canvas, { initial: "winter" }); f.run(16); assert.equal(f.pending.size, 1); w.blur(); assert.equal(f.pending.size, 0);
    w.win.innerWidth = 900; w.win.fire("resize"); assert.equal(f.pending.size, 1); f.run(32); assert.equal(f.pending.size, 0, "one picture, no loop"); w.focus(); assert.equal(f.pending.size, 1); f.run(48); assert.equal(f.pending.size, 1);
    s.set("off"); assert.equal(f.pending.size, 0); assert.equal(w.win.count() + w.doc.count(), 0);
  });
});

describe("no idle GPU layers", () => {
  const rules = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => [m[1].replace(/\s+/g, " ").trim(), m[2]]);
  test("the panel blur sits only behind body.panel-blur, and that is set only above 0", () => {
    const blur = rules.filter(([, b]) => /backdrop-filter:[^;]*--panel-blur/.test(b)).map(([s]) => s); assert.equal(blur.length, 2); for (const s of blur) assert.match(s, /^body\.panel-blur /);
    const cls = new Map(); const b = { dataset: {}, classList: { toggle: (c, on) => cls.set(c, Boolean(on)), add() {}, remove() {} } }; const doc = { documentElement: { style: { setProperty() {}, removeProperty() {} } }, body: b, getElementById: () => null };
    applyAppearance({ panelBlur: 0, panelAlpha: 50 }, doc); assert.equal(cls.get("panel-blur"), false); assert.equal(cls.get("glass"), true, "see-through panels stay"); applyAppearance({ panelBlur: 6 }, doc); assert.equal(cls.get("panel-blur"), true);
  });
  test("chat title, seasons, scrubber and slideshow layers", () => {
    for (const [s, b] of rules) if (/\.chat-head\b/.test(s)) assert.doesNotMatch(b, /backdrop-filter/, s);
    assert.deepEqual(rules.filter(([, b]) => /will-change/.test(b)).map(([s]) => s), [".mcard.mcard-ghost", ".mcard-drop-bar", ".seasons:not([hidden])"]);
    const base = rules.find(([s]) => s === ".bgs-host::before, .bgs-host::after")[1]; assert.doesNotMatch(base, /(?<!, )\bfilter: /);
  });
});

const BROWSER = findBrowser();
describe("the real page", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 90_000 }, () => {
  let demo; let page;
  before(async () => {
    demo = await startDemo({ port: 0, serverOptions: { requireAuth: true } });
    const r = await fetch(`${demo.url}/api/settings`, { method: "POST", headers: { "x-royalswarm-token": demo.app.accessToken, "content-type": "application/json" }, body: JSON.stringify({ aiHeadMode: "2d", appearance: { panelBlur: 0, panelAlpha: 60, season: "off" } }) }); assert.equal(r.status, 200);
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
  });
  after(async () => { await page?.close(); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });
  const style = async () => JSON.parse(await page.evaluate(`JSON.stringify((() => { const g = (s) => getComputedStyle(document.querySelector(s)); return { pane: g('.dock-pane[data-active="chat"]').backdropFilter, title: g(".chat-head .ch-inner").backdropFilter, titleBg: g(".chat-head .ch-inner").backgroundColor, seasons: g("#seasons").willChange, glass: document.body.classList.contains("glass") }; })())`));
  test("panel blur 0 and season off make no layer; the head stands still on blur and moves on after focus", async () => {
    await page.waitFor(`document.querySelector(".hc-head-layer") && document.querySelector(".chat-head .ch-inner") && document.body.classList.contains("glass")`, 15000);
    const s = await style(); assert.deepEqual([s.pane, s.title, s.seasons, s.glass], ["none", "none", "auto", true]); assert.doesNotMatch(s.titleBg, /^rgba\(0, 0, 0, 0\)$|^transparent$/);
    const mark = `document.querySelector(".hc-head-layer").getAttribute("data-hc-away")`; const play = `getComputedStyle(document.querySelector(".hc-head-2d-wrap")).animationPlayState`;
    await page.evaluate(`window.dispatchEvent(new Event("blur"))`); assert.equal(await page.evaluate(mark), "1"); assert.match(await page.evaluate(play), /^paused/);
    await page.evaluate(`window.dispatchEvent(new Event("focus"))`); assert.equal(await page.evaluate(mark), null); assert.match(await page.evaluate(play), /^running/);
    if (process.env.HMD_SHOT) await page.screenshot(process.env.HMD_SHOT);
  });
});
