// v2.15.0 (MNU-14): the clipped-edge check. Pure, without imports: what to measure in a page (measureClips, sent into the page as
// text) and the geometry that says what is cut off (findClips). It starts no browser: the driver is scripts/clip_check.mjs for
// tests, and the built-in Browser through server/live_harness.mjs in the app (BRW-03).

/** More than this many pixels missing is a finding. 1 px is rounding. */
export const CLIP_TOLERANCE_PX = 1;
/** The three layouts every page is measured in. A zoomed page has the CSS size of the window divided by the zoom, as in a real browser. */
export const CLIP_VIEWS = Object.freeze([
  Object.freeze({ id: "100", label: "100% zoom", width: 1440, height: 900, zoom: 1 }),
  Object.freeze({ id: "130", label: "130% zoom", width: 1440, height: 900, zoom: 1.3 }),
  Object.freeze({ id: "narrow", label: "narrow window", width: 900, height: 700, zoom: 1 }),
]);
export const cssSize = (view) => ({ width: Math.round(view.width / view.zoom), height: Math.round(view.height / view.zoom) });

/**
 * Runs INSIDE the page: must not use anything from outside its own body. Reads only.
 * -> { width, height, items: [{ kind: control|text|panel, label, selector, rect, boxes: [{ by, x, y, l, t, r, b }] }], controls }
 * boxes = everything that can cut the item, from the inside out. x / y say on which axis; "cut" = what is outside is lost,
 * "scroll" = it can be scrolled to, so from there on only the part inside the scroll box counts.
 */
export function measureClips(doc = document, { maxItems = 4000 } = {}) {
  const win = doc.defaultView;
  const root = doc.documentElement;
  const W = root.clientWidth; const H = win.innerHeight;
  const CONTROL = "button,a[href],input:not([type=hidden]),select,textarea,summary,[role=button],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[role=option],[role=link],[role=slider]";
  const PANEL = "dialog,section,aside,main,header,footer,nav,form,fieldset,[role=dialog],[role=menu],[role=listbox],[role=tabpanel],.panel,.card,.modal,[data-clip-panel]";
  const styles = new Map();
  const cs = (el) => { let s = styles.get(el); if (!s) { s = win.getComputedStyle(el); styles.set(el, s); } return s; };
  const plain = (r) => ({ l: r.left, t: r.top, r: r.right, b: r.bottom });
  const nameOf = (el) => {
    const parts = [];
    for (let e = el; e && e !== root && parts.length < 5; e = e.parentElement) {
      if (e.id) { parts.unshift(`#${win.CSS.escape(e.id)}`); break; }
      const same = e.parentElement ? [...e.parentElement.children].filter((c) => c.tagName === e.tagName) : [e];
      parts.unshift(`${e.tagName.toLowerCase()}${same.length > 1 ? `:nth-of-type(${same.indexOf(e) + 1})` : ""}`);
    }
    return parts.join(" > ");
  };
  const shown = (el) => (el.checkVisibility ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : cs(el).display !== "none" && cs(el).visibility !== "hidden");
  const holds = (s) => s.transform !== "none" || s.filter !== "none" || s.perspective !== "none" || /paint|layout|strict|content/.test(s.contain);
  /** Everything around `el` that can cut it, inner to outer. An absolute or fixed box skips what does not hold it. */
  const boxesOf = (el, self) => {
    const out = [];
    let pos = cs(el).position;
    for (let e = self ? el : el.parentElement, first = self; e; e = e.parentElement) {
      const s = cs(e);
      if (!first) {
        const holder = holds(s) || (pos === "absolute" && s.position !== "static");
        if ((pos === "fixed" && !holds(s)) || (pos === "absolute" && !holder)) continue;
        pos = s.position;
      }
      first = false;
      if (e === root || e === doc.body) continue; // their overflow belongs to the window
      const mode = (v) => (v === "hidden" || v === "clip" ? "cut" : v === "auto" || v === "scroll" ? "scroll" : null);
      const x = mode(s.overflowX); const y = mode(s.overflowY);
      if (!x && !y) continue;
      const ellipsis = s.textOverflow === "ellipsis" || Boolean(s.webkitLineClamp && s.webkitLineClamp !== "none"); // of this box alone: one around it still cuts
      const r = e.getBoundingClientRect();
      const n = (v) => parseFloat(v) || 0;
      out.push({ by: nameOf(e), x, y, ellipsis, l: r.left + n(s.borderLeftWidth), t: r.top + n(s.borderTopWidth), r: r.right - n(s.borderRightWidth), b: r.bottom - n(s.borderBottomWidth) });
    }
    const rs = cs(root); const bs = doc.body ? cs(doc.body) : rs;
    const locked = (axis) => pos === "fixed" || [rs, bs].some((s) => ["hidden", "clip"].includes(s[axis]));
    // sideways: a page wider than its window cuts its content off, unless the page asks for a sideways scroll itself
    const wide = ["auto", "scroll"].includes(rs.overflowX) || ["auto", "scroll"].includes(bs.overflowX);
    out.push({ by: "window", x: wide && !locked("overflowX") ? "scroll" : "cut", y: locked("overflowY") ? "cut" : "scroll", ellipsis: false, l: 0, t: 0, r: W, b: H });
    return out;
  };
  const items = []; const controls = [];
  const add = (kind, el, rect, self, label) => {
    if (items.length >= maxItems || rect.r - rect.l <= 1 || rect.b - rect.t <= 1) return;
    items.push({ kind, label: String(label || "").replace(/\s+/g, " ").trim().slice(0, 80), selector: nameOf(el), rect, boxes: boxesOf(el, self) });
  };
  for (const el of doc.body ? doc.body.querySelectorAll("*") : []) {
    if (!(el instanceof win.HTMLElement) || el.closest("[data-clip-ok]") || !shown(el)) continue;
    const r = el.getBoundingClientRect();
    const words = el.getAttribute("aria-label") || el.innerText || el.getAttribute("placeholder") || el.getAttribute("title") || el.tagName.toLowerCase();
    if (el.matches(CONTROL)) {
      add("control", el, plain(r), false, words);
      if (controls.length < 200 && r.width > 1 && r.height > 1) controls.push({ n: controls.length + 1, text: String(words).replace(/\s+/g, " ").trim().slice(0, 60), tag: el.tagName.toLowerCase(), selector: nameOf(el), off: el.matches(":disabled") || Boolean(el.closest('[inert],[aria-disabled="true"]')) });
    } else if (el.matches(PANEL)) add("panel", el, plain(r), false, el.getAttribute("aria-label") || el.id || el.tagName.toLowerCase());
    // the text itself, not its box: letters can be cut inside a box that fits
    const own = [...el.childNodes].filter((n) => n.nodeType === 3 && n.nodeValue.trim());
    if (!own.length || el.matches("script,style,noscript,option,textarea")) continue;
    const size = parseFloat(cs(el).fontSize) || 12;
    let box = null;
    for (const n of own) {
      const range = doc.createRange(); range.selectNodeContents(n);
      for (const q of range.getClientRects()) {
        if (q.width <= 0) continue;
        const pad = Math.max(0, (q.height - size) / 2); // a line is higher than its letters
        const p = { l: q.left, t: q.top + pad, r: q.right, b: q.bottom - pad };
        box = box ? { l: Math.min(box.l, p.l), t: Math.min(box.t, p.t), r: Math.max(box.r, p.r), b: Math.max(box.b, p.b) } : p;
      }
    }
    if (box) add("text", el, box, true, own.map((n) => n.nodeValue).join(" "));
  }
  return { width: W, height: H, full: items.length >= maxItems, items, controls };
}
/** The page function as an expression that gives plain JSON. */
export const measureExpression = () => `(${measureClips.toString()})(document)`;

/**
 * What is cut off, by how many pixels and by what. Something that is completely out of sight is hidden (a closed drawer), not cut.
 * A text that ends in "…" on purpose may be cut at its right edge only.
 */
export function findClips(measured, { tolerance = CLIP_TOLERANCE_PX } = {}) {
  const out = [];
  for (const it of measured?.items || []) {
    const seen = { ...it.rect };
    const lost = { left: 0, top: 0, right: 0, bottom: 0 };
    let by = null;
    let gone = false;
    for (const b of it.boxes || []) {
      const over = { left: b.l - seen.l, right: seen.r - b.r, top: b.t - seen.t, bottom: seen.b - b.b };
      for (const [side, axis] of [["left", "x"], ["right", "x"], ["top", "y"], ["bottom", "y"]]) {
        if (b[axis] !== "cut" || over[side] <= tolerance) continue;
        if (it.kind === "text" && b.ellipsis && side === "right") continue;
        if (over[side] > lost[side]) { lost[side] = over[side]; by = b.by; }
      }
      if (b.x) { seen.l = Math.max(seen.l, b.l); seen.r = Math.min(seen.r, b.r); }
      if (b.y) { seen.t = Math.max(seen.t, b.t); seen.b = Math.min(seen.b, b.b); }
      if (seen.r - seen.l <= tolerance || seen.b - seen.t <= tolerance) { gone = true; break; }
    }
    if (gone || !by) continue;
    const sides = Object.fromEntries(Object.entries(lost).filter(([, v]) => v > 0).map(([k, v]) => [k, Math.round(v * 10) / 10]));
    out.push({ kind: it.kind, label: it.label, selector: it.selector, by, sides, px: Math.max(...Object.values(sides)) });
  }
  return out;
}

/** One line per finding, in plain words. */
export const clipText = (c, view = null) => `${c.kind === "control" ? "Control" : c.kind === "text" ? "Text" : "Panel"} "${c.label || c.selector}" is cut off by ${Object.entries(c.sides).map(([s, px]) => `${px} px at the ${s}`).join(" and ")}${view ? ` (${view.label})` : ""}`;

/** All views of one page: { ok, clips: [{ ...clip, view }], unmeasured }. A view without a measurement is never "fine". */
export function clipReport(byView, { views = CLIP_VIEWS, tolerance } = {}) {
  const clips = views.flatMap((v) => findClips(byView?.[v.id], { tolerance }).map((c) => ({ ...c, view: v.id })));
  const unmeasured = views.filter((v) => !byView?.[v.id]?.items || byView[v.id].full).map((v) => v.id);
  return { ok: !clips.length && !unmeasured.length, clips, unmeasured };
}
