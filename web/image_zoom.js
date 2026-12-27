// v2.12.1 (MNU-13): one zoom + pan engine for every large picture surface: the full-window viewer (#lightbox), the
// Guided Project Creator's picture view (.pw-zoom) and both Sketchpad boards. The Side Preview uses the same wheel math.
//  - plain wheel or Ctrl+wheel over the picture zooms it around the cursor; the event never reaches the page, the pane
//    zoom or the chat behind it
//  - drag pans once the picture is larger than its box (on a drawing surface: middle button or Space + drag)
//  - a % readout with - / + / Fit buttons; a double click goes back to Fit
// Everything is one CSS transform inside an overflow: hidden box (GPU-01: plain DOM, no extra surface, no scrollbar).
import { cssZoom } from "./hold_move.js";

/** Zoom factor of one mouse wheel notch (100 px); a touchpad's small steps scale down smoothly from it. */
export const WHEEL_NOTCH = 1.2;
export const IMAGE_MAX = 8; // 800 % of the picture's own pixels

/** Pure: the zoom factor of one wheel event (> 1 = in, 1 = no vertical movement). */
export function wheelFactor(e) {
  const unit = e?.deltaMode === 1 ? 100 / 3 : e?.deltaMode === 2 ? 400 : 1;
  const d = Math.max(-300, Math.min(300, (Number(e?.deltaY) || 0) * unit));
  return WHEEL_NOTCH ** (-d / 100);
}

/** Pure: next scale inside min..max; it lands exactly on 1 when it passes close by, so Fit is always reachable. */
export function nextScale(cur, factor, { min, max, snap = 1 }) {
  const n = Math.max(min, Math.min(max, cur * factor));
  return Math.abs(n / snap - 1) < 0.04 && Math.abs(cur / snap - 1) >= 0.04 ? snap : n;
}

/** Pure: keep the content point under (px, py) in place while the scale changes. All offsets are from the picture's centre. */
export function anchorZoom({ scale, tx, ty }, next, px, py) {
  const k = next / scale;
  return { scale: next, tx: px - (px - tx) * k, ty: py - (py - ty) * k };
}

/** Pure: a picture never leaves its box: centred on an axis where it fits, edge to edge where it does not. */
export function clampPan({ scale, tx, ty }, w, h, boxW, boxH) {
  const mx = Math.max(0, (w * scale - boxW) / 2); const my = Math.max(0, (h * scale - boxH) / 2);
  return { scale, tx: Math.max(-mx, Math.min(mx, tx)) || 0, ty: Math.max(-my, Math.min(my, ty)) || 0 };
}

/**
 * Space held on a drawing surface = pan. Typing keeps its Space, and so does a control reached with the keyboard; one that
 * was only clicked (a colour, the tool list) does not. Other panes keep their Space.
 */
export function trackSpace(root, { active = () => true, signal } = {}) {
  const win = root.ownerDocument.defaultView;
  let held = false;
  let byKeyboard = false; // asked when the focus arrives: the browser turns :focus-visible on again with the next key press
  const keepsSpace = (el) => Boolean(el.closest?.("input:not([type=range]), textarea, [contenteditable]") || (byKeyboard && el.closest?.("select, button, [role=button]")));
  root.addEventListener("focusin", (e) => { byKeyboard = e.target.matches(":focus-visible"); }, { signal });
  root.addEventListener("pointerdown", () => { byKeyboard = false; }, { capture: true, signal });
  const set = (on) => { held = on; root.classList.toggle("iz-space", on); };
  root.addEventListener("keydown", (e) => {
    if (e.code !== "Space" || e.ctrlKey || e.altKey || e.metaKey || !active() || keepsSpace(e.target)) return;
    e.preventDefault();
    if (!held) set(true);
  }, { signal });
  win.addEventListener("keyup", (e) => { if (held && e.code === "Space") set(false); }, { capture: true, signal });
  win.addEventListener("blur", () => { if (held) set(false); }, { signal });
  return { get held() { return held; } };
}

const viewers = new Set();
/** The full-window picture on top right now (its zoom controls), or null. Keyboard zoom and the Alt lens go to it. */
export function topImageViewer() {
  return [...viewers].reverse().find((v) => v.visible) || null;
}

/**
 * Attach zoom + pan to `el` (an <img> or <canvas> laid out in the middle of `box`).
 *   viewer: true for a full-window picture (registers it for topImageViewer()).
 *   drawing: true when the left button draws on `el`; panning is then middle drag or Space + drag (keys on `keyRoot`).
 * Returns { scale, percent, step(dir), wheelAt(deltaY, x, y), reset(), refresh(), buttons, visible, state, destroy() }.
 */
export function createImageZoom({ box, el, viewer = false, drawing = false, keyRoot = box, min = 0.25, initial = null }) {
  const doc = box.ownerDocument;
  const ac = new AbortController();
  const on = (target, type, fn, opts = {}) => target.addEventListener(type, fn, { ...opts, signal: ac.signal });
  let st = { scale: 1, tx: 0, ty: 0, ...(initial || {}) };
  let drag = null;
  let moved = false;
  let stroke = null; // the pointer that draws right now: the picture must not change size under it
  const space = drawing ? trackSpace(keyRoot, { signal: ac.signal }) : null;

  const bar = doc.createElement("div");
  bar.className = "iz-bar";
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "Zoom");
  bar.innerHTML = `<button type="button" data-iz="-1" aria-label="Zoom out" data-tip="Zoom out (mouse wheel)">−</button><span class="iz-pct" role="status">100%</span><button type="button" data-iz="1" aria-label="Zoom in" data-tip="Zoom in (mouse wheel)">+</button><button type="button" class="iz-fit" data-iz="0" data-tip="${drawing ? "Fit to the board" : "Fit to the window (double-click)"}">Fit</button>`;
  box.append(bar);
  box.classList.add("iz-box");

  /** Screen size over the picture's own pixels (a drawing board counts Fit as 100 %). */
  const fitRatio = () => (!drawing && el.naturalWidth && el.offsetWidth ? el.offsetWidth / el.naturalWidth : 1);
  const maxScale = () => Math.max(4, IMAGE_MAX / fitRatio());
  const canPan = () => el.offsetWidth * st.scale > box.clientWidth + 1 || el.offsetHeight * st.scale > box.clientHeight + 1;
  function apply(next) {
    st = clampPan(next, el.offsetWidth, el.offsetHeight, box.clientWidth, box.clientHeight);
    const still = st.scale === 1 && !st.tx && !st.ty;
    el.style.transform = still ? "" : `translate(${st.tx.toFixed(2)}px, ${st.ty.toFixed(2)}px) scale(${st.scale.toFixed(4)})`;
    bar.querySelector(".iz-pct").textContent = `${Math.round(st.scale * fitRatio() * 100)}%`;
    bar.querySelector(".iz-fit").setAttribute("aria-pressed", String(st.scale === 1));
    box.classList.toggle("iz-pan", canPan());
  }
  function zoomBy(factor, x = null, y = null) {
    if (!el.offsetWidth || stroke !== null) return;
    const next = nextScale(st.scale, factor, { min, max: maxScale() });
    if (next === st.scale) return;
    let px = 0; let py = 0;
    if (x !== null) { // cursor offset from the picture's resting centre, in layout px
      const z = cssZoom(box); const r = el.getBoundingClientRect();
      px = (x - (r.left + r.right) / 2) / z + st.tx; py = (y - (r.top + r.bottom) / 2) / z + st.ty;
    }
    apply(anchorZoom(st, next, px, py));
  }
  const reset = () => apply({ scale: 1, tx: 0, ty: 0 });
  const step = (dir) => { if (dir) zoomBy(dir > 0 ? 1.25 : 0.8); else if (stroke === null) reset(); };

  on(box, "wheel", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (drag || stroke !== null || (drawing && e.buttons & 1)) return; // never while panning or in the middle of a stroke
    if (e.deltaY) zoomBy(wheelFactor(e), e.clientX, e.clientY);
    else if (e.deltaX) apply({ ...st, tx: st.tx - e.deltaX }); // Shift + wheel / a sideways swipe
  }, { passive: false });
  on(bar, "click", (e) => {
    e.stopPropagation(); // never the "click outside closes" of the viewer
    const b = e.target.closest("[data-iz]");
    if (b) step(Number(b.dataset.iz));
  });
  for (const type of ["pointerdown", "dblclick"]) on(bar, type, (e) => e.stopPropagation());
  on(bar, "keydown", (e) => { if (e.key === "Enter" || e.key === " ") e.stopPropagation(); }); // presses the button, does not close

  on(box, "pointerdown", (e) => {
    moved = false;
    if (drag || bar.contains(e.target)) return;
    const pan = e.button === 1 || (e.button === 0 && (drawing ? space.held : e.target === el));
    if (!pan) { if (drawing && e.button === 0 && e.target === el) stroke ??= e.pointerId; return; }
    if (!drawing && !canPan()) return;
    e.preventDefault();
    e.stopPropagation(); // a pan is never also a stroke or a pane drag, not even at Fit, where there is nothing to pan
    if (!canPan()) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, z: cssZoom(box) };
    try { el.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone */ }
  }, { capture: true });
  on(box, "pointermove", (e) => {
    if (e.pointerId !== drag?.id) return;
    const dx = e.clientX - drag.x; const dy = e.clientY - drag.y;
    if (!moved && Math.hypot(dx, dy) < 3) return;
    moved = true;
    box.classList.add("iz-panning");
    apply({ ...st, tx: st.tx + dx / drag.z, ty: st.ty + dy / drag.z });
    drag.x = e.clientX; drag.y = e.clientY;
  });
  const end = (e) => { if (e.pointerId === drag?.id) { drag = null; box.classList.remove("iz-panning"); } };
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) on(box, type, end);
  if (drawing) for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) on(doc.defaultView, type, (e) => { if (e.pointerId === stroke) stroke = null; }, { capture: true });
  // the click that ends a drag is not a click on the backdrop
  on(box, "click", (e) => { if (moved && !bar.contains(e.target)) { moved = false; e.preventDefault(); e.stopImmediatePropagation(); } }, { capture: true });
  on(box, "mousedown", (e) => { if (e.button === 1) e.preventDefault(); }); // no middle-button autoscroll
  on(box, "dragstart", (e) => e.preventDefault()); // no ghost picture while panning
  if (!drawing) on(el, "dblclick", (e) => { e.preventDefault(); reset(); });

  const api = {
    get scale() { return st.scale; },
    get percent() { return Math.round(st.scale * fitRatio() * 100); },
    get state() { return { ...st }; },
    get visible() { return box.isConnected && box.getClientRects().length > 0; },
    buttons: [...bar.querySelectorAll("button")],
    step, reset,
    wheelAt: (deltaY, x, y) => zoomBy(wheelFactor({ deltaY }), x, y),
    /** Call after the picture loaded or its box changed size: keeps the zoom, re-reads the limits. */
    refresh: () => apply(st),
    destroy() { ac.abort(); viewers.delete(api); bar.remove(); el.style.transform = ""; box.classList.remove("iz-box", "iz-pan", "iz-panning"); },
  };
  if (viewer) viewers.add(api);
  apply(st);
  return api;
}
