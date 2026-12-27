// v2.12.1 (MNU-13): the plain mouse wheel zooms large pictures; Ctrl + wheel over the chat scales the chat only.
// 1. the zoom math; 2. real headless Chrome with real wheel, mouse and key events (temp data folder, offscreen).
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { wheelFactor, nextScale, anchorZoom, clampPan, WHEEL_NOTCH } from "../web/image_zoom.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b} (tolerance ${tol})`);

describe("1. zoom math", () => {
  test("wheelFactor: one notch is one step, up zooms in, small touchpad steps are small, junk is ignored", () => {
    near(wheelFactor({ deltaY: -100 }), WHEEL_NOTCH, 1e-9, "one notch in");
    near(wheelFactor({ deltaY: -100 }) * wheelFactor({ deltaY: 100 }), 1, 1e-9, "in then out is even");
    near(wheelFactor({ deltaY: -3, deltaMode: 1 }), WHEEL_NOTCH, 1e-9, "three lines are one notch");
    near(wheelFactor({ deltaY: -10 }) ** 10, WHEEL_NOTCH, 1e-9, "ten small steps are one notch");
    near(wheelFactor({ deltaY: -99999 }), WHEEL_NOTCH ** 3, 1e-9, "one event never jumps more than three notches");
    for (const e of [null, {}, { deltaY: NaN }, { deltaY: 0 }]) assert.equal(wheelFactor(e), 1);
  });
  test("nextScale: stays in range and lands exactly on 1 when passing it, without sticking there", () => {
    const o = { min: 0.25, max: 8 };
    assert.equal(nextScale(7.9, 1.2, o), 8); assert.equal(nextScale(0.26, 0.5, o), 0.25);
    let s = 1; for (let i = 0; i < 6; i++) s = nextScale(s, 1.2, o); for (let i = 0; i < 6; i++) s = nextScale(s, 1 / 1.2, o);
    assert.equal(s, 1);
    assert.notEqual(nextScale(1, 1.01, o), 1, "a touchpad can leave 100 %");
  });
  test("anchorZoom keeps the point under the cursor in place", () => {
    const from = { scale: 1.4, tx: 30, ty: -12 }; const [px, py] = [140, -75];
    const to = anchorZoom(from, 3.1, px, py);
    near((px - to.tx) / to.scale, (px - from.tx) / from.scale, 1e-9, "x"); near((py - to.ty) / to.scale, (py - from.ty) / from.scale, 1e-9, "y");
  });
  test("clampPan: centred when it fits, edge to edge when it does not", () => {
    assert.deepEqual(clampPan({ scale: 1, tx: 50, ty: -50 }, 400, 300, 800, 600), { scale: 1, tx: 0, ty: 0 });
    assert.deepEqual(clampPan({ scale: 4, tx: 9999, ty: -9999 }, 400, 300, 800, 600), { scale: 4, tx: 400, ty: -300 });
  });
});

function makePng(w, h) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const t = Buffer.concat([Buffer.from(type), data]); const out = Buffer.alloc(t.length + 8); out.writeUInt32BE(data.length, 0); t.copy(out, 4); out.writeUInt32BE(crc(t), t.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 6;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const on = ((x >> 5) + (y >> 5)) % 2; raw.set([on ? 70 : 30 + Math.round((x / w) * 120), on ? 110 : 60, on ? 160 : 60 + Math.round((y / h) * 120), 255], y * (w * 4 + 1) + 1 + x * 4); }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

const BROWSER = findBrowser();
describe("2. real headless Chrome", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 170_000 }, () => {
  const W = 1500; const H = 950; const FILE = "zoom_0123456789.png"; const CTRL = 2; const SHIFT = 8;
  let demo; let page;
  const ev = (x) => page.evaluate(x);
  const rect = (sel) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, w: r.width, h: r.height, r: r.right, b: r.bottom }; })()`);
  const click = async (sel) => { await page.waitFor(`!!document.querySelector(${JSON.stringify(sel)})`, 5000); const r = await rect(sel); await page.click(Math.round(r.l + r.w / 2), Math.round(r.t + r.h / 2)); await sleep(80); };
  const wheel = async (x, y, deltaY, { modifiers = 0, deltaX = 0, times = 1 } = {}) => {
    await page.hoverAt(Math.round(x), Math.round(y));
    for (let i = 0; i < times; i++) { await page.S("Input.dispatchMouseEvent", { type: "mouseWheel", x: Math.round(x), y: Math.round(y), deltaX, deltaY, modifiers }); await sleep(30); }
    await sleep(60);
  };
  const drag = async (x0, y0, x1, y1, button = "left") => {
    const buttons = { middle: 4, right: 2 }[button] || 1; const send = (type, x, y, extra) => page.S("Input.dispatchMouseEvent", { type, x: Math.round(x), y: Math.round(y), button, clickCount: 1, ...extra });
    await page.hoverAt(Math.round(x0), Math.round(y0)); await send("mousePressed", x0, y0, { buttons });
    for (let i = 1; i <= 6; i++) await send("mouseMoved", x0 + ((x1 - x0) * i) / 6, y0 + ((y1 - y0) * i) / 6, { buttons });
    await send("mouseReleased", x1, y1, { buttons: 0 }); await sleep(80);
  };
  const dbl = async (x, y) => { for (const clickCount of [1, 2]) for (const type of ["mousePressed", "mouseReleased"]) await page.S("Input.dispatchMouseEvent", { type, x: Math.round(x), y: Math.round(y), button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount }); await sleep(100); };
  const key = async (type, k, code, vk, modifiers = 0) => { await page.S("Input.dispatchKeyEvent", { type, key: k, code, windowsVirtualKeyCode: vk, modifiers }); await sleep(40); };
  const spaceDrag = async (...at) => { await key("keyDown", " ", "Space", 32); await drag(...at); await key("keyUp", " ", "Space", 32); };
  /** Presses that are no strokes (Space + drag, middle click and drag, right drag) while the picture is at Fit; `count` = what is drawn. */
  const nothingDrawn = async (count, x, y, what) => {
    const n = await count(); await spaceDrag(x, y, x + 60, y + 20); assert.equal(await count(), n, `${what}: Space + drag`);
    await drag(x, y, x, y, "middle"); await drag(x, y, x + 60, y + 20, "middle"); assert.equal(await count(), n, `${what}: middle button`);
    await drag(x, y, x + 60, y + 20, "right"); assert.equal(await count(), n, `${what}: right button`);
  };
  /** The wheel and the zoom keys in the middle of a stroke change nothing; once the button is up they work again. */
  const steadyStroke = async (sel, x, y, what) => {
    const send = (type, px, buttons) => page.S("Input.dispatchMouseEvent", { type, x: Math.round(px), y: Math.round(y), button: "left", buttons, clickCount: 1 }); const r0 = await rect(sel);
    await page.hoverAt(Math.round(x), Math.round(y)); await send("mousePressed", x, 1); await send("mouseMoved", x + 30, 1);
    for (const modifiers of [0, CTRL]) { await page.S("Input.dispatchMouseEvent", { type: "mouseWheel", x: Math.round(x + 30), y: Math.round(y), deltaX: 0, deltaY: -100, modifiers, buttons: 1 }); await sleep(40); }
    assert.deepEqual(await rect(sel), r0, `${what}: the wheel in the middle of a stroke`);
    await send("mouseMoved", x + 60, 1); await send("mouseReleased", x + 60, 0); await sleep(80);
    await wheel(x, y, -100); near((await rect(sel)).w / r0.w, WHEEL_NOTCH, 0.03, `${what}: after the stroke`); await wheel(x, y, 100); near((await rect(sel)).w, r0.w, 2, `${what}: back`);
  };
  const inkOf = (cv) => ev(`(() => { const c = document.querySelector("${cv}"); const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; const o = [d[0], d[1], d[2]]; let n = 0; for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - o[0]) + Math.abs(d[i + 1] - o[1]) + Math.abs(d[i + 2] - o[2]) > 60) n++; return n; })()`);
  /** Everything that must not move or scale: the other panes, the tab bar, the page zoom, the chat's own zoom and scroll. */
  const around = () => ev(`(() => { const box = (e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width, r.height].map(Math.round).join(","); };
    const out = { tabs: box(document.querySelector("#tabs")), page: [innerWidth, devicePixelRatio, visualViewport.scale, document.body.style.zoom, document.documentElement.style.zoom].join(",") };
    for (const p of document.querySelectorAll("#dock .dpanel")) if (!p.closest("#view-chat") && !p.querySelector("#view-chat") && p.offsetWidth) out[p.dataset.panel] = box(p) + "@" + p.currentCSSZoom;
    return out; })()`);
  const chatZoom = () => ev(`[document.querySelector("#view-chat").dataset.zoomed || "100", document.querySelector("#view-chat").style.zoom].join("|")`);
  const chatScroll = () => ev(`document.querySelector("#chatScroll, .chat-scroll").scrollTop`);
  const LB = `document.getElementById("lightbox")`;
  const pct = (sel) => ev(`parseInt(document.querySelector(${JSON.stringify(sel)}).textContent, 10)`);
  const openViewer = async () => { await click("#chatList img.att-img"); await page.waitFor(`!${LB}.hidden && document.getElementById("lightboxImg").naturalWidth === 1200`, 6000); await sleep(120); };
  const same = async (base, msg) => { assert.deepEqual(await around(), base.around, `${msg}: nothing around it moved`); assert.equal(await chatZoom(), base.zoom, `${msg}: chat zoom unchanged`); };
  const snap = async () => ({ around: await around(), zoom: await chatZoom() });

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } });
    fs.mkdirSync(path.join(demo.dataDir, "attachments"), { recursive: true });
    fs.writeFileSync(path.join(demo.dataDir, "attachments", FILE), makePng(1200, 800));
    const st = demo.app.store;
    for (const w of st.state.workers) if (["working", "queued", "starting"].includes(w.status)) st.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    const tid = st.addThread({ projectId: demo.projectId, title: "Zoom demo" }).id;
    for (let i = 0; i < 14; i++) st.addMessage(tid, { role: i % 2 ? "assistant" : "user", text: `Line ${i}: a normal chat message that takes some room in the list.\n\nAnd a second paragraph.` });
    st.addMessage(tid, { role: "user", text: "here is the screen", meta: { attachments: [{ name: "screen.png", url: `/api/attachments/${FILE}` }] } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: W, height: H });
    await page.openThread(tid);
    await page.waitFor(`(() => { const i = document.querySelector("#chatList img.att-img"); if (i && !i.naturalWidth) i.scrollIntoView(); return !!i?.naturalWidth; })()`, 12000); // it loads once it is on screen
    await sleep(300);
  });
  after(async () => { await page?.close(); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("full-window viewer: plain wheel and Ctrl + wheel zoom around the cursor; nothing behind it scrolls or scales", async () => {
    const base = await snap(); const scroll = await chatScroll();
    await openViewer();
    const r0 = await rect("#lightboxImg"); const p0 = await pct("#lightbox .iz-pct");
    near(p0, (r0.w / 1200) * 100, 1, "the readout is the real size of the picture");
    const [x, y] = [r0.l + r0.w * 0.7, r0.t + r0.h * 0.35];
    await wheel(x, y, -100, { times: 3 });
    const r1 = await rect("#lightboxImg");
    near(r1.w / r0.w, WHEEL_NOTCH ** 3, 0.02, "three notches"); near(await pct("#lightbox .iz-pct"), p0 * WHEEL_NOTCH ** 3, 2, "readout follows");
    near((x - r1.l) / r1.w, 0.7, 0.01, "anchored x"); near((y - r1.t) / r1.h, 0.35, 0.01, "anchored y");
    await wheel(x, y, -100, { modifiers: CTRL, times: 2 });
    near((await rect("#lightboxImg")).w / r0.w, WHEEL_NOTCH ** 5, 0.03, "Ctrl + wheel does the same");
    await wheel(x, y, 100, { times: 30 });
    near((await rect("#lightboxImg")).w / r0.w, 0.25, 0.01, "smallest size");
    await wheel(5, 500, -100, { modifiers: CTRL, times: 2 }); // over the dark backdrop
    await wheel(x, y, -100, { times: 40 });
    near(await pct("#lightbox .iz-pct"), 800, 1, "largest size is 800 %");
    await same(base, "viewer wheel"); assert.equal(await chatScroll(), scroll, "the chat behind did not scroll");
  });

  test("full-window viewer: drag pans without closing, double-click and Fit go back, buttons and keys step, backdrop closes", async () => {
    const zoomed = await rect("#lightboxImg");
    await drag(700, 480, 850, 560);
    const moved = await rect("#lightboxImg");
    near(moved.l - zoomed.l, 150, 3, "pan x"); near(moved.t - zoomed.t, 80, 3, "pan y"); near(moved.w, zoomed.w, 1, "pan keeps the size");
    for (let i = 0; i < 12; i++) await drag(100, 480, 1400, 480);
    assert.ok((await rect("#lightboxImg")).l <= 1, "the picture never leaves the window");
    assert.equal(await ev(`${LB}.hidden`), false, "a drag is not a click on the backdrop");
    await dbl(700, 480);
    const fit = await rect("#lightboxImg"); near(fit.l + fit.w / 2, W / 2, 1, "centred again"); assert.ok(fit.w <= W && fit.h <= H);
    await click("#lightbox [data-iz='1']"); near((await rect("#lightboxImg")).w / fit.w, 1.25, 0.01, "+ button");
    await click("#lightbox .iz-fit"); near((await rect("#lightboxImg")).w, fit.w, 1, "Fit button");
    await key("rawKeyDown", "=", "Equal", 187, CTRL); await key("keyUp", "=", "Equal", 187, CTRL);
    near((await rect("#lightboxImg")).w / fit.w, 1.25, 0.01, "Ctrl + = zooms the open picture"); assert.equal(await chatZoom(), "100|");
    await wheel(700, 480, -100, { times: 2 });
    await click("#lightboxClose"); assert.equal(await ev(`${LB}.hidden`), true);
    await openViewer(); near((await rect("#lightboxImg")).w, fit.w, 1, "opens at Fit every time");
    if (process.env.HMD_ZOOM_SHOT) await page.screenshot(path.join(process.env.HMD_ZOOM_SHOT, "viewer.png"));
    await page.click(6, 480); await sleep(80); assert.equal(await ev(`${LB}.hidden`), true, "a click on the backdrop still closes");
  });

  test("Side Preview while annotating: the wheel zooms the picture around the cursor, points stay exact, the chat keeps its size", async () => {
    await openViewer(); await click("#lightboxAnnotate");
    await page.waitFor(`!!document.querySelector("#sidePreview .sp-draw") && document.querySelector("#sidePreview .sp-img").naturalWidth === 1200`, 6000); await sleep(300);
    assert.deepEqual(await ev(`["zout", "zin"].map((k) => document.querySelector('#sidePreview [data-sp="' + k + '"]').dataset.tip)`), ["Zoom out (mouse wheel)", "Zoom in (mouse wheel)"]);
    const s0 = await snap(); assert.equal(s0.zoom, "100|"); // annotating widens the chat pane on purpose, so compare from here
    const r0 = await rect("#sidePreview .sp-img"); const [x, y] = [r0.l + r0.w * 0.6, r0.t + r0.h * 0.5];
    const drawn = () => ev(`window.__hmd.sidePreview.annotator.getState().strokes.length`); await ev(`document.querySelector("#sidePreview").focus(); true`);
    await nothingDrawn(drawn, x, y, "Side Preview at Fit"); assert.equal(await drawn(), 0);
    await steadyStroke("#sidePreview .sp-img", x, y, "Side Preview"); assert.equal(await drawn(), 1); await ev(`window.__hmd.sidePreview.annotator.undo(); true`); assert.equal(await drawn(), 0);
    await wheel(x, y, -100, { times: 4 }); await wheel(x, y, -100, { modifiers: CTRL, times: 4 });
    const r1 = await rect("#sidePreview .sp-img"); near(r1.w / r0.w, WHEEL_NOTCH ** 8, 0.12, "eight notches, with and without Ctrl");
    near((x - r1.l) / r1.w, 0.6, 0.01, "anchored x"); near((y - r1.t) / r1.h, 0.5, 0.03, "anchored y");
    const cv = await rect("#sidePreview .sp-draw"); for (const k of ["l", "t", "w", "h"]) near(cv[k], r1[k], 1.5, `ink canvas on the picture (${k})`);
    // draw while zoomed: the stroke is stored where the mouse was on the picture
    const body = await rect("#sidePreview .sp-body"); const [ax, ay, bx, by] = [body.l + 90, y - 30, body.l + 240, y + 40];
    await drag(ax, ay, bx, by);
    const strokes = () => ev(`window.__hmd.sidePreview.annotator.getState().strokes`);
    const list = await strokes();
    assert.equal(list.length, 1); const p = list[0].points; const at = (q) => (Array.isArray(q) ? q : [q.x, q.y]); const [f, l] = [at(p[0]), at(p.at(-1))];
      near(f[0], (ax - r1.l) / r1.w, 0.004, "first point x"); near(f[1], (ay - r1.t) / r1.h, 0.004, "first point y"); near(l[0], (bx - r1.l) / r1.w, 0.004, "last point x"); near(l[1], (by - r1.t) / r1.h, 0.004, "last point y");
    // middle drag and Space + drag pan; neither draws
    await drag(x, y, x - 60, y, "middle"); const r2 = await rect("#sidePreview .sp-img"); near(r2.l - r1.l, -60, 3, "middle drag pans");
    await ev(`document.querySelector("#sidePreview").focus(); true`); await key("keyDown", " ", "Space", 32); await drag(x, y, x + 40, y); await key("keyUp", " ", "Space", 32);
    near((await rect("#sidePreview .sp-img")).l - r2.l, 40, 3, "Space + drag pans"); assert.equal((await strokes()).length, 1, "panning never draws");
    await wheel(x, y, 100, { modifiers: SHIFT }); assert.ok((await rect("#sidePreview .sp-img")).l < r2.l + 40, "Shift + wheel pans sideways");
    if (process.env.HMD_ZOOM_SHOT) await page.screenshot(path.join(process.env.HMD_ZOOM_SHOT, "annotate.png"));
    await same(s0, "annotation wheel");
    // the panel's own header, tools and the left sidebar never resize the chat
    const head = await rect("#sidePreview .sp-head"); await wheel(head.l + 60, head.t + head.h / 2, -100, { modifiers: CTRL, times: 4 }); await same(s0, "Ctrl + wheel over the panel header");
    assert.equal(await ev(`Math.round(document.querySelector("#sidePreview .sp-img").getBoundingClientRect().width)`), Math.round(r1.w), "nor the picture");
  });

  test("Ctrl + wheel over the chat scales the chat only: sidebars, tab bar and the open Side Preview keep their size", async () => {
    const side = async () => ({ panel: await rect("#sidePreview"), head: await rect("#sidePreview .sp-head"), img: await rect("#sidePreview .sp-img") });
    const a0 = await around(); const s0 = await side(); const font = () => ev(`(() => { const m = document.querySelector("#chatList .msg, #chatList > *"); return m.currentCSSZoom; })()`);
    assert.equal(await font(), 1);
    const c = await rect("#view-chat .chat-scroll"); const pane = await rect("#view-chat");
    for (const [delta, want] of [[-100, (z) => z > 1.15], [100, (z) => z < 0.9]]) {
      await wheel(c.l + 120, c.t + 200, delta, { modifiers: CTRL, times: delta < 0 ? 5 : 10 });
      const z = await font(); assert.ok(want(z), `the chat text really scaled: ${z}`);
      assert.deepEqual(await around(), a0, `panes around the chat at ${z}`);
      const s = await side(); for (const k of ["l", "t", "w", "h"]) for (const part of ["panel", "head", "img"]) near(s[part][k], s0[part][k], 1.5, `side preview ${part}.${k} at chat zoom ${z}`);
      const chat = await rect("#view-chat .chat-scroll"); near(chat.r, s.panel.l, 2, "the chat ends exactly where the panel starts"); near((await rect("#view-chat")).w, pane.w, 1.5, "chat pane width");
      if (process.env.HMD_ZOOM_SHOT) await page.screenshot(path.join(process.env.HMD_ZOOM_SHOT, `chat_${Math.round(z * 100)}.png`));
      if (delta < 0) { // drawing stays exact while the chat behind is zoomed
        const n = await ev(`window.__hmd.sidePreview.annotator.getState().strokes.length`); const r = await rect("#sidePreview .sp-img"); const b = await rect("#sidePreview .sp-body");
        const [x, y] = [b.l + 120, b.t + b.h * 0.5]; await drag(x, y, x + 80, y + 20);
        const p = await ev(`(() => { const s = window.__hmd.sidePreview.annotator.getState().strokes; const q = s.at(-1).points[0]; return [s.length, ...(Array.isArray(q) ? q : [q.x, q.y])]; })()`);
        assert.equal(p[0], n + 1); near(p[1], (x - r.l) / r.w, 0.004, "x with a zoomed chat"); near(p[2], (y - r.t) / r.h, 0.004, "y with a zoomed chat");
        const g = await rect("#sidePreview .sp-grip"); await drag(g.l + 4, g.t + 300, g.l - 56, g.t + 300); near((await rect("#sidePreview")).l, s0.panel.l - 60, 4, "the panel's edge follows the mouse 1:1");
        const g2 = await rect("#sidePreview .sp-grip"); await drag(g2.l + 4, g2.t + 300, g2.l + 64, g2.t + 300); await sleep(150);
        const back = await side(); s0.img = back.img; near(back.panel.l, s0.panel.l, 4, "and back"); s0.panel = back.panel; s0.head = back.head;
      }
    }
    // Ctrl + wheel over a sidebar zooms that sidebar or nothing, never the chat
    const before = await chatZoom(); const t = await rect('#dock .dpanel[data-panel="threads"]'); await wheel(t.l + t.w / 2, t.t + t.h / 2, -100, { modifiers: CTRL, times: 3 }); assert.equal(await chatZoom(), before, "sidebar wheel");
    await key("rawKeyDown", "0", "Digit0", 48, CTRL); await key("keyUp", "0", "Digit0", 48, CTRL);
    await page.hoverAt(Math.round(c.l + 120), Math.round(c.t + 200)); await key("rawKeyDown", "0", "Digit0", 48, CTRL); await key("keyUp", "0", "Digit0", 48, CTRL);
    assert.equal(await chatZoom(), "100|", "Ctrl + 0 over the chat");
  });

  test("Side Preview without annotating: wheel zooms, drag pans, double-click fits; a transcript still scrolls", async () => {
    await click("#sidePreview [data-sp='annotate']"); await page.waitFor(`!document.querySelector("#sidePreview .sp-draw")`, 4000); await sleep(400); // the panel goes back to its own width
    const base = await snap(); const img = () => rect("#sidePreview .sp-img");
    const b = await rect("#sidePreview .sp-body"); const [x, y] = [b.l + b.w / 2, b.t + b.h / 2];
    if (await ev(`!document.querySelector("#sidePreview .sp-stage").classList.contains("fit")`)) { await click("#sidePreview [data-sp='fit']"); }
    const r0 = await img(); await wheel(x, y, -100, { times: 6 }); const r1 = await img(); near(r1.w / r0.w, WHEEL_NOTCH ** 6, 0.1, "six notches");
    await drag(x, y, x - 50, y); near((await img()).l - r1.l, -50, 3, "drag pans");
    await dbl(x, y); near((await img()).w, r0.w, 2, "double-click fits"); await same(base, "preview wheel");
  });

  test("pop-up Sketchpad and any other full-window picture: one shared engine, Escape and the page behind keep working", async () => {
    const base = await snap(); await ev(`import("/sketchpad.js").then((m) => { m.openSketchpad(() => {}); return true; })`); const CV = ".sketch-view canvas"; await page.waitFor(`!!document.querySelector("${CV}")?.offsetWidth`, 4000);
    const r0 = await rect(CV); const [x, y] = [r0.l + r0.w * 0.3, r0.t + r0.h * 0.6];
    await nothingDrawn(() => inkOf(CV), x, y, "pop-up at Fit");
    await click('.sketchpad .swatches [title="Red"]'); await nothingDrawn(() => inkOf(CV), x, y, "after picking a colour"); assert.equal(await ev(`document.querySelector('.sketchpad .swatches [title="Red"]').getAttribute("aria-pressed")`), "true");
    await ev(`document.querySelector(".sketchpad [data-clear]").focus({ focusVisible: true }); true`); await key("keyDown", " ", "Space", 32); assert.equal(await ev(`document.querySelector(".sketchpad").classList.contains("iz-space")`), false, "a button reached with the keyboard keeps its Space"); await key("keyUp", " ", "Space", 32);
    await steadyStroke(CV, x, y, "pop-up"); assert.ok(await inkOf(CV) > 0, "the pen drew");
    await wheel(x, y, -100, { times: 2 }); await wheel(x, y, -100, { modifiers: CTRL, times: 2 });
    const r1 = await rect(CV); near(r1.w / r0.w, WHEEL_NOTCH ** 4, 0.03, "four notches"); near((x - r1.l) / r1.w, 0.3, 0.01, "anchored"); await same(base, "pop-up Sketchpad");
    await key("rawKeyDown", "0", "Digit0", 48, CTRL); await key("keyUp", "0", "Digit0", 48, CTRL); near((await rect(CV)).w, r0.w, 1, "Ctrl + 0 fits the open board");
    await key("rawKeyDown", "Escape", "Escape", 27); await key("keyUp", "Escape", "Escape", 27); await page.waitFor(`!document.querySelector(".sketch-view")`, 3000);
  });

  test("Sketchpad: the wheel zooms the board, ink lands under the mouse, middle drag pans without drawing", async () => {
    await click('#tabs .tab[data-tab="sketch"]'); await page.waitFor(`!!document.querySelector(".sketch-stage canvas")?.offsetWidth`, 6000); await sleep(200);
    const CV = ".sketch-stage canvas"; const r0 = await rect(CV); const box = await rect(".sketch-stage"); const [x, y] = [box.l + box.w * 0.4, box.t + box.h * 0.4];
    await nothingDrawn(() => inkOf(CV), x, y, "Sketchpad at Fit"); await click('#view-sketch .swatches [title="Red"]'); await nothingDrawn(() => inkOf(CV), x, y, "Sketchpad after picking a colour"); assert.equal(await inkOf(CV), 0);
    await steadyStroke(CV, x, y, "Sketchpad"); assert.ok(await inkOf(CV) > 0); await click("#view-sketch [data-undo]"); assert.equal(await inkOf(CV), 0, "undone");
    await wheel(x, y, -100, { times: 6 });
    const r1 = await rect(CV); near(r1.w / r0.w, WHEEL_NOTCH ** 6, 0.05, "six notches"); near((x - r1.l) / r1.w, (x - r0.l) / r0.w, 0.01, "anchored");
    near(await pct(".sketch-stage .iz-pct"), 100 * WHEEL_NOTCH ** 6, 2, "readout");
    const ink = () => ev(`(() => { const c = document.querySelector("${CV}"); const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; const o = [d[0], d[1], d[2]]; let n = 0, sx = 0, sy = 0; for (let i = 0; i < d.length; i += 4) if (Math.abs(d[i] - o[0]) + Math.abs(d[i + 1] - o[1]) + Math.abs(d[i + 2] - o[2]) > 60) { n++; const p = i / 4; sx += p % c.width; sy += Math.floor(p / c.width); } return { n, x: n ? sx / n / c.width : 0, y: n ? sy / n / c.height : 0 }; })()`);
    const empty = (await ink()).n;
    await drag(x, y, x - 60, y, "middle"); near((await rect(CV)).l - r1.l, -60, 3, "middle drag pans"); assert.equal((await ink()).n, empty, "and draws nothing");
    const r2 = await rect(CV); await drag(x - 40, y, x + 40, y); const k = await ink(); assert.ok(k.n > empty, "the pen drew");
    const f = Math.min(r2.w / 1280, r2.h / 760); assert.equal(empty, 0); // object-fit: contain leaves an even margin around the 1280 x 760 board
    near(k.x, 0.5 + (x - (r2.l + r2.w / 2)) / (1280 * f), 0.01, "ink x"); near(k.y, 0.5 + (y - (r2.t + r2.h / 2)) / (760 * f), 0.01, "ink y");
    if (process.env.HMD_ZOOM_SHOT) await page.screenshot(path.join(process.env.HMD_ZOOM_SHOT, "sketch.png"));
    await click(".sketch-stage .iz-fit"); near((await rect(CV)).w, r0.w, 1, "Fit");
    assert.equal(await chatZoom(), "100|"); assert.deepEqual(page.errors ?? [], [], "no page errors");
  });
});

// Live QA of v2.12.1: opening the annotator narrows the left sidebar to its icon rail and the chat to a slim column.
describe("3. narrow panes beside the Side Preview clip nothing", { skip: BROWSER ? false : "no Chrome / Edge on this machine", timeout: 120_000 }, () => {
  const FILE = "clip_0123456789.png"; const EMPTY = "Message Queen Bee or type /g /o /a /f /n...";
  let demo; let page; let load = 52;
  const ev = (x) => page.evaluate(x);
  const settle = () => ev(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60))))`);
  const shot = async (name) => { if (process.env.HMD_ZOOM_SHOT) await page.screenshot(path.join(process.env.HMD_ZOOM_SHOT, name)); };
  /** How far each visible text of the System Metrics card runs out of a box that cuts it off, in px (the worst side). */
  const metricsClip = () => ev(`(() => { const card = document.querySelector("#metricsWidget"); const out = { width: Math.round(card.getBoundingClientRect().width), texts: [], px: 0, worst: "" };
    const walk = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) { if (!n.data.trim() || !n.parentElement.getClientRects().length) continue;
      const range = document.createRange(); range.selectNodeContents(n); const t = range.getBoundingClientRect(); if (!t.width) continue; out.texts.push(n.data);
      for (let e = n.parentElement; e && e.id !== "dock"; e = e.parentElement) { if (getComputedStyle(e).overflowX === "visible" && e !== card) continue;
        const b = e.getBoundingClientRect(); const px = Math.max(b.left - t.left, t.right - b.right, b.top - t.top, t.bottom - b.bottom); if (px > out.px) { out.px = px; out.worst = n.data + " in " + (e.id || e.className); } } }
    return out; })()`);
  const composer = () => ev(`(() => { const c = document.querySelector("#composer"); return { h: c.offsetHeight, w: c.clientWidth, needs: c.scrollHeight, has: c.clientHeight, wide: c.scrollWidth - c.clientWidth, box: document.querySelector("#composerBox").offsetHeight, zoom: c.currentCSSZoom, empty: !c.value && c.placeholder === ${JSON.stringify(EMPTY)} && !c.classList.contains("has-ghost") }; })()`);
  /** The sidebar `w` px wide, everything else as the annotator sets it (chat takes the rest, right column 136 px). */
  const sidebar = async (w) => { await ev(`window.__hmd.dock.setTemporaryRootSizes(window.__hmd.dock.rootPanels().map((p) => (!p || p.includes("chat") ? null : p.includes("threads") ? ${w} : 136))); true`); await settle(); };
  /** The hint is one line that fades out at its end, so no letter is cut in the middle, focused or not. */
  const fades = (sel) => ev(`(() => { const c = getComputedStyle(document.querySelector(${JSON.stringify(sel)}), "::placeholder"); return c.whiteSpace.startsWith("nowrap") && /^linear-gradient\\(to right, .*calc\\(100% - 24px\\), rgba\\(0, 0, 0, 0\\)\\)$/.test(c.maskImage); })()`);
  const zoomTo = async (want) => {
    for (let i = 0; i < 20; i++) {
      const z = Math.round((await composer()).zoom * 100); if (z === want) break;
      const r = await ev(`(() => { const b = document.querySelector("#view-chat .chat-scroll").getBoundingClientRect(); return { x: Math.round(b.left + 60), y: Math.round(b.top + 60) }; })()`);
      await page.hoverAt(r.x, r.y); await page.S("Input.dispatchMouseEvent", { type: "mouseWheel", x: r.x, y: r.y, deltaX: 0, deltaY: z < want ? -100 : 100, modifiers: 2 }); await sleep(60);
    }
    await settle(); assert.equal(Math.round((await composer()).zoom * 100), want, "chat zoom");
  };

  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true },
      metricsOptions: { intervalMs: 50, cpuReader: () => load, ramReader: () => ({ ramPct: load, ramUsedGb: 116.6, ramTotalGb: 128 }), gpuSampler: { start() {}, stop() {}, latest: () => ({ gpuPct: load, vramPct: load, vramUsedGb: 16.6, vramTotalGb: 32 }) } } });
    fs.mkdirSync(path.join(demo.dataDir, "attachments"), { recursive: true });
    fs.writeFileSync(path.join(demo.dataDir, "attachments", FILE), makePng(640, 360));
    const st = demo.app.store;
    for (const w of st.state.workers) if (["working", "queued", "starting"].includes(w.status)) st.upsertWorker({ id: w.id, status: "done", endedAt: Date.now() });
    const tid = st.addThread({ projectId: demo.projectId, title: "Clip demo" }).id;
    st.addMessage(tid, { role: "user", text: "here is the screen", meta: { attachments: [{ name: "screen.png", url: `/api/attachments/${FILE}` }] } });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await page.openThread(tid);
    if (!(await ev(`!document.querySelector("#metricsWidget").hidden && window.__hmd.dock.hasPanel("metrics")`))) await ev(`document.querySelector("#btnMetrics").click(); true`);
    await page.waitFor(`/^\\d+%$/.test(document.querySelector("#metricsWidget [data-big]").textContent)`, 8000);
    await page.waitFor(`document.querySelector("#chatList img.att-img")?.naturalWidth === 640`, 8000);
    await ev(`document.querySelector("#chatList img.att-img").click(); true`); await page.waitFor(`!document.querySelector("#lightbox").hidden`, 4000);
    await ev(`document.querySelector("#lightboxAnnotate").click(); true`); await page.waitFor(`!!document.querySelector("#sidePreview .sp-draw")`, 6000); await sleep(400);
  });
  after(async () => { await page?.close(); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("System Metrics: 0 px clipped in the icon rail while annotating, and all four values stay readable", async () => {
    await shot("rail_metrics.png");
    for (const value of [52, 7, 100]) {
      load = value; await page.waitFor(`document.querySelector('#metricsWidget [data-sv="ram"]').textContent === "${value}%"`, 4000); await settle();
      const m = await metricsClip(); assert.ok(m.width < 60, `the sidebar really is the icon rail (${m.width} px card)`);
      assert.ok(m.px <= 0.5, `${value} %: ${m.px} px cut off (${m.worst})`);
      assert.deepEqual(m.texts, ["CPU", `${value}%`, "GPU", `${value}%`, "VRAM", `${value}%`, "RAM", `${value}%`]);
    }
  });

  test("System Metrics: 0 px clipped at every sidebar width, with the full card back once there is room", async () => {
    const bad = [];
    for (const [metric, value] of [["ram", 52], ["cpu", 52], ["vram", 100]]) {
      load = value; await page.waitFor(`document.querySelector('#metricsWidget [data-sv="ram"]').textContent === "${value}%"`, 4000);
      await ev(`document.querySelector('#metricsWidget [data-k="${metric}"]').click(); true`);
      for (let w = 52; w <= 300; w += 8) {
        await sidebar(w);
        const m = await metricsClip(); if (m.px > 0.5) bad.push(`${metric} ${value} % at ${w} px: ${m.px.toFixed(1)} px (${m.worst})`);
        if (w >= 240) assert.ok(m.texts.includes("60 Seconds"), `the full card at ${w} px`);
      }
    }
    await sidebar(56);
    assert.deepEqual(bad, []);
  });

  test("empty chat box: the hint is never cut in half at any chat zoom beside the Side Preview, and the box stays one row", async () => {
    const at100 = await composer(); assert.ok(at100.empty, "the empty box shows its hint"); const bad = [];
    for (const zoom of [100, 130, 150, 70]) {
      await zoomTo(zoom); const c = await composer(); assert.ok(c.empty); assert.ok(await fades("#composer"), `the hint fades out at ${zoom} %`); if (zoom === 130) await shot("composer_130.png");
      if (c.needs > c.has || c.wide > 0) bad.push(`${zoom} %: needs ${c.needs} px, has ${c.has} px`);
      assert.equal(c.h, 40, `one row at ${zoom} %`); near(c.box, at100.box, 1, `box height at ${zoom} %`);
    }
    assert.deepEqual(bad, []);
    // typed text still wraps and grows the box; clearing it brings the one row back
    await zoomTo(130);
    const type = (v) => ev(`(() => { const c = document.querySelector("#composer"); c.value = ${JSON.stringify(v)}; c.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
    await type("a long message that has to wrap onto several lines in this narrow column ".repeat(3)); await settle();
    const typed = await composer(); assert.ok(typed.h > 60 && typed.needs <= typed.has, `typed text wraps in full (${typed.h} px, needs ${typed.needs} px)`);
    await type(""); await settle(); const again = await composer(); assert.equal(again.h, 40); assert.ok(again.needs <= again.has);
    await zoomTo(100); assert.deepEqual(page.errors ?? [], [], "no page errors");
  });

  test("the chat box of a split chat pane: its hint is never cut in half at any width", async () => {
    const tid = demo.app.store.addThread({ projectId: demo.projectId, title: "Side chat" }).id; demo.app.store.addMessage(tid, { role: "user", text: "hello" });
    await page.waitFor(`(() => { const id = "chat:${tid}"; const d = window.__hmd.dock; if (!d.hasPanel(id)) d.apply({ kind: "showPanel", panel: id }, { chip: null }); return !!document.querySelector(".cp-form textarea")?.offsetWidth; })()`, 6000);
    const bad = [];
    for (let w = 160; w <= 600; w += 20) {
      const c = await ev(`(() => { const f = document.querySelector(".cp-form"); f.style.width = "${w}px"; const t = f.querySelector("textarea"); return { needs: t.scrollHeight, has: t.clientHeight, form: f.offsetWidth }; })()`);
      assert.equal(c.form, w); if (c.needs > c.has) bad.push(`${w} px: needs ${c.needs} px, has ${c.has} px`);
    }
    assert.deepEqual(bad, []);
    await ev(`document.querySelector(".cp-form").style.width = "260px"; true`); assert.ok(await fades(".cp-form textarea"), "a narrow pane's hint fades out");
    await ev(`document.querySelector(".cp-form").style.width = ""; true`);
  });
});
