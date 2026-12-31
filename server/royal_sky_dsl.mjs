// Royal-Sky command language (v1.1.0): one command per line -> one plain action object. Pure, no I/O.
//
// Owns: the line parser, the instant (zero-LLM) commands, the drift guard, the UIA delta and the number badges.
// Does NOT own: risk (royal_sky_safety.mjs), plans and approvals (royal_sky.mjs), the mouse (src-tauri/src/royal_sky.rs).
// Rebuilt after ideas of SkyStrike (MIT, see THIRD_PARTY_LICENSES.md).

import { safeSlice } from "./context_meter.mjs";

export const MAX_TYPE_CHARS = 2000;
export const MAX_WAIT_MS = 30_000;
export const MAX_LINE_CHARS = 4000;
export const NOTCH = 120;
export const MAX_NOTCHES = 30;
export const COORD_SPACES = Object.freeze(["pixels", "norm1000"]);

/** A line that is not a valid command. `code`: "empty" | "unknown_command" | "invalid_args". */
export class DslError extends Error {
  constructor(code, message) { super(message); this.name = "DslError"; this.code = code; }
}
const bad = (verb, why) => new DslError("invalid_args", `"${verb}": ${why}`);

// ==== Keys ====
const KEY_ALIASES = Object.freeze({
  control: "ctrl", ctl: "ctrl", command: "win", cmd: "win", meta: "win", super: "win", windows: "win", option: "alt", opt: "alt", menu: "alt",
  ret: "enter", return: "enter", escape: "esc", bksp: "backspace", delete: "del", forwarddelete: "del", pgup: "pageup", page_up: "pageup", pgdn: "pagedown", page_down: "pagedown",
  lctrl: "ctrl", rctrl: "ctrl", lcontrol: "ctrl", rcontrol: "ctrl", lshift: "shift", rshift: "shift", lalt: "alt", lwin: "win", rwin: "win", // no right Alt: it is AltGr and types other characters
  arrowleft: "left", arrowright: "right", arrowup: "up", arrowdown: "down", spacebar: "space", "=": "equal", "-": "minus", "+": "plus", ins: "insert",
});
export const MODIFIERS = Object.freeze(["ctrl", "alt", "shift", "win"]);
const NAMED_KEYS = Object.freeze(["enter", "esc", "tab", "space", "backspace", "del", "insert", "home", "end", "pageup", "pagedown", "up", "down", "left", "right", "equal", "minus", "plus", "comma", "period", "slash", "backslash", "semicolon", "quote", "backquote", "bracketleft", "bracketright", "printscreen"]);
const RIGHT_ALT = Object.freeze(["ralt", "altgr"]);
const isKey = (k) => /^[a-z0-9]$/.test(k) || /^f(?:[1-9]|1\d|2[0-4])$/.test(k) || NAMED_KEYS.includes(k);

/** "Control + Shift + Return" -> "ctrl+shift+enter": modifiers first in a fixed order, then exactly one key. Throws DslError. */
export function normalizeCombo(raw, verb = "press") {
  const s = String(raw ?? "").trim().replace(/^["'`]+|["'`]+$/g, "").trim().toLowerCase();
  if (!s || s.length > 60) throw bad(verb, "a key is missing");
  const plus = /\+\s*\+$/.test(s) || s === "+";
  const parts = (plus ? s.replace(/\+?\s*\+$/, "") : s).split("+").map((p) => p.trim()).filter(Boolean).map((p) => (Object.hasOwn(KEY_ALIASES, p) ? KEY_ALIASES[p] : p));
  if (plus) parts.push("plus");
  if (parts.some((p) => RIGHT_ALT.includes(p))) throw bad(verb, "Right Alt (AltGr) cannot be pressed. Use Alt or Ctrl");
  const mods = MODIFIERS.filter((m) => parts.includes(m));
  const keys = parts.filter((p) => !MODIFIERS.includes(p));
  if (keys.length > 1) throw bad(verb, "only one key can be pressed together with Ctrl, Alt, Shift or Win");
  if (!keys.length) { if (mods.length === 1 && mods[0] === "win") return "win"; throw bad(verb, "a key is missing"); }
  if (!isKey(keys[0])) throw bad(verb, `unknown key "${keys[0].slice(0, 20)}"`);
  return [...mods, keys[0]].join("+");
}

// ==== Coordinates ====
/** One point in frame pixels. Pixels outside the frame are refused, never moved to its edge. */
export function toPixels(x, y, { coords = "pixels", width, height } = {}) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw bad("point", "x and y must be numbers");
  for (const side of [width, height]) if (side != null && !(Number.isFinite(side) && side > 0)) throw bad("point", "the size of the picture is not known");
  let px = Math.round(x); let py = Math.round(y);
  if (coords === "norm1000") {
    if (!(width > 0 && height > 0)) throw bad("point", "take a picture of the screen first");
    if (x < 0 || y < 0 || x > 1000 || y > 1000) throw bad("point", "a value must be between 0 and 1000");
    px = Math.min(width - 1, Math.round((x * width) / 1000)); py = Math.min(height - 1, Math.round((y * height) / 1000));
  }
  else if (x < 0 || y < 0) throw bad("point", `${x}, ${y} is outside the picture`); // before rounding: -0.2 is not 0
  if (px < 0 || py < 0 || (width > 0 && px >= width) || (height > 0 && py >= height)) throw bad("point", `${px}, ${py} is outside the picture`);
  return { x: px, y: py };
}

// ==== One line ====
const stripMarkup = (s) => s.trim().replace(/\s*\[\/[^\]]*\]$/, "").trim();
const words = (s) => stripMarkup(s).split(/[\s,]+/).filter(Boolean);
function num(verb, token) {
  const t = String(token).replace(/^\(|\)$/g, "");
  if (!/^[+-]?\d{1,6}(?:\.\d{1,6})?$/.test(t)) throw bad(verb, `"${String(token).slice(0, 20)}" is not a number`);
  return Number(t);
}
/** "#12" -> 12, else null. */
const badgeOf = (s) => { const m = /^#(\d{1,3})$/.exec(stripMarkup(s)); return m && Number(m[1]) > 0 ? Number(m[1]) : null; };
/** Control characters that are no key: the shell refuses a text with one of them (typed_text() in royal_sky.rs). Tab and line ends become steps of their own. */
export const UNTYPABLE_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
/** v1.1.11: also half of an emoji (a lone surrogate). It would arrive as another character than the one that was approved. */
const untypable = (text) => UNTYPABLE_RE.test(text) || !String(text).isWellFormed();
/** A whole request that could never be typed as it stands: half of an emoji anywhere, or a forbidden character on a `type` line. */
export const cannotType = (request) => !request.isWellFormed() || request.split("\n").some((line) => UNTYPABLE_RE.test(line) && /^[\s`]*(?:(?:[-*]|\d{1,3}[.)])\s+)?`?type\s/i.test(line));
const ESCAPES = Object.freeze({ n: "\n", t: "\t", '"': '"', "'": "'", "\\": "\\" });
function unquote(s) {
  const t = String(s ?? "").trim();
  const q = t[0];
  if (t.length < 2 || (q !== '"' && q !== "'") || t.at(-1) !== q) return t;
  return t.slice(1, -1).replace(/\\(.)/g, (all, c) => ESCAPES[c] ?? all);
}
function textArg(verb, rest, what) {
  const text = unquote(rest);
  if (!text) throw bad(verb, `${what} is missing`);
  if (text.length > MAX_TYPE_CHARS) throw bad(verb, `the text is longer than ${MAX_TYPE_CHARS} characters`);
  if (untypable(text)) throw bad(verb, "the text contains a character that cannot be typed");
  return text;
}
const clampNotch = (v) => Math.max(-MAX_NOTCHES * NOTCH, Math.min(MAX_NOTCHES * NOTCH, Math.round(v)));

/**
 * One command line -> an action. `opts`: { coords, width, height } of the current picture. Throws DslError.
 * Actions: click {x,y,button,count} | move | drag {x,y,x2,y2} | scroll {dx,dy,x?,y?} | type {text} | press {combo} |
 * open_url {url} | focus {title} | wait {ms} | zoom {x,y,w,h} | show_numbers {on} | click_badge {n,button,count} | done | ask
 */
export function parseLine(line, opts = {}) {
  const s = String(line ?? "").trim();
  if (!s) throw new DslError("empty", "the line is empty");
  if (s.length > MAX_LINE_CHARS) throw new DslError("invalid_args", "the line is too long");
  const m = /^(\S+)\s*([\s\S]*)$/.exec(s);
  const verb = m[1].toLowerCase(); const rest = m[2].trim();
  const at = (x, y) => toPixels(num(verb, x), num(verb, y), opts);
  const click = (button, count) => {
    const n = badgeOf(rest); if (n) return { type: "click_badge", n, button, count };
    const t = words(rest); if (t.length !== 2) throw bad(verb, "it needs x and y, or a number such as #4");
    return { type: "click", ...at(t[0], t[1]), button, count };
  };
  switch (verb) {
    case "click": {
      const t = words(rest); let button = "left"; let count = 1;
      while (t.length > 1 && !/^[#+\-(\d]/.test(t.at(-1))) {
        const w = t.pop().toLowerCase();
        if (["left", "right", "middle"].includes(w)) button = w; else if (w === "double" || w === "x2") count = 2; else throw bad(verb, `unknown word "${w.slice(0, 20)}"`);
      }
      const n = t.length === 1 ? badgeOf(t[0]) : null;
      if (n) return { type: "click_badge", n, button, count };
      if (t.length !== 2) throw bad(verb, "it needs x and y, or a number such as #4");
      return { type: "click", ...at(t[0], t[1]), button, count };
    }
    case "click_badge": case "click_el": { const n = badgeOf(rest) || (/^\d{1,3}$/.test(rest) && Number(rest)) || null; if (!n) throw bad(verb, "it needs a number such as #4"); return { type: "click_badge", n, button: "left", count: 1 }; }
    case "double_click": case "double": return click("left", 2);
    case "right_click": case "right": return click("right", 1);
    case "hover": case "move": { const n = badgeOf(rest); if (n) return { type: "move_badge", n }; const t = words(rest); if (t.length !== 2) throw bad(verb, "it needs x and y"); return { type: "move", ...at(t[0], t[1]) }; }
    case "drag": {
      const pair = /^(#\d{1,3})\s+to\s+(#\d{1,3})$/i.exec(rest);
      if (pair && badgeOf(pair[1]) && badgeOf(pair[2])) return { type: "drag_badge", n: badgeOf(pair[1]), n2: badgeOf(pair[2]) };
      const t = words(rest).filter((w) => w !== "to"); if (t.length !== 4) throw bad(verb, "it needs x and y of the start and of the end");
      const a = at(t[0], t[1]); const b = at(t[2], t[3]); return { type: "drag", ...a, x2: b.x, y2: b.y };
    }
    case "stroke": {
      const t = words(rest);
      if (t.length < 4 || t.length > 128 || t.length % 2) throw bad(verb, "give 2 to 64 pairs of coordinates");
      const points = [];
      for (let i = 0; i < t.length; i += 2) {
        const { x, y } = at(t[i], t[i + 1]);
        points.push([x, y]);
      }
      return { type: "stroke", points };
    }
    case "scroll": {
      const t = words(rest); const dir = { up: [0, 1], down: [0, -1], left: [-1, 0], right: [1, 0] }[String(t[0] || "").toLowerCase()];
      if (dir) { const n = t[1] === undefined ? 3 : num(verb, t[1]); if (t.length > 2 || !(n >= 1)) throw bad(verb, "it needs a direction and a number of steps"); return { type: "scroll", dx: clampNotch(dir[0] * n * NOTCH), dy: clampNotch(dir[1] * n * NOTCH) }; }
      if (t.length === 2) return { type: "scroll", dx: clampNotch(num(verb, t[0])), dy: clampNotch(num(verb, t[1])) };
      if (t.length === 4) return { type: "scroll", ...at(t[0], t[1]), dx: clampNotch(num(verb, t[2])), dy: clampNotch(num(verb, t[3])) };
      throw bad(verb, "it needs a direction, or dx and dy");
    }
    case "type": {
      const target = /^(#\d{1,3})\s+("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/.exec(rest);
      if (target && badgeOf(target[1])) return { type: "type", n: badgeOf(target[1]), text: textArg(verb, target[2], "the text") };
      return { type: "type", text: textArg(verb, rest, "the text") };
    }
    case "press": case "hotkey": return { type: "press", combo: normalizeCombo(rest, verb) };
    case "open_url": { const url = unquote(rest); if (!url) throw bad(verb, "the address is missing"); return { type: "open_url", url }; }
    case "focus": { const title = textArg(verb, rest, "the window title"); if (title.length > 200) throw bad(verb, "the title is too long"); return { type: "focus", title }; }
    case "wait": { if (!/^\d{1,9}$/.test(rest)) throw bad(verb, "it needs milliseconds"); return { type: "wait", ms: Math.min(MAX_WAIT_MS, Number(rest)) }; }
    case "zoom": {
      const t = words(rest); if (t.length !== 2 && t.length !== 4) throw bad(verb, "it needs x and y, and maybe width and height");
      const size = (v, d) => (v === undefined ? d : Math.max(32, Math.min(16384, Math.round(num(verb, v))))); return { type: "zoom", ...at(t[0], t[1]), w: size(t[2], 640), h: size(t[3], 360) };
    }
    case "show_numbers": { const on = !/^(?:off|false|0)$/i.test(rest); return { type: "show_numbers", on }; }
    case "done": return { type: "done", summary: safeSlice(unquote(rest), 0, 500) };
    case "ask": return { type: "ask", question: safeSlice(textArg(verb, rest, "the question"), 0, 500) };
    default: throw new DslError("unknown_command", `unknown command "${verb.slice(0, 30)}"`);
  }
}

// ==== The stream ====
/**
 * Streaming parser: feed(chunk) returns the finished lines as { ok, line, action | error }, end() the last one.
 * Text inside <think>...</think> is dropped, also when the tags are split between two chunks. Code fences and empty
 * lines are skipped, commands inside a fence count.
 */
export class LineParser {
  constructor(opts = {}) { this.opts = { coords: "pixels", ...opts }; this.buffer = ""; this.thinking = false; }
  feed(chunk) {
    this.buffer += String(chunk ?? "");
    const out = []; let nl;
    while ((nl = this.buffer.indexOf("\n")) >= 0) { const line = this.buffer.slice(0, nl); this.buffer = this.buffer.slice(nl + 1); this.#take(line, out); }
    if (this.buffer.length > MAX_LINE_CHARS * 2) { // a line without an end never grows without a limit
      const end = this.buffer.toLowerCase().lastIndexOf("</think>"); const start = this.buffer.toLowerCase().lastIndexOf("<think>");
      if (end > start) { this.thinking = false; this.buffer = this.buffer.slice(end + 8); } else if (start >= 0) this.thinking = true;
      if (this.thinking) this.buffer = this.buffer.slice(-16); else if (this.buffer.length > MAX_LINE_CHARS * 2) { this.buffer = ""; out.push({ ok: false, line: "", error: new DslError("invalid_args", "the line is too long") }); }
    }
    return out;
  }
  end() { const out = []; const line = this.buffer; this.buffer = ""; this.#take(line, out); this.thinking = false; return out; }
  #take(raw, out) {
    let rest = raw; let kept = "";
    while (rest) {
      if (this.thinking) { const e = /<\/think>/i.exec(rest); if (!e) break; this.thinking = false; rest = rest.slice(e.index + e[0].length); continue; }
      const b = /<think>/i.exec(rest); if (!b) { kept += rest; break; }
      kept += rest.slice(0, b.index); this.thinking = true; rest = rest.slice(b.index + b[0].length);
    }
    if (/^(?:```|~~~)/.test(kept.trim())) return;
    const line = kept.trim().replace(/^(?:[-*]\s+|\d{1,3}[.)]\s+)/, "").replace(/^`(.*)`$/, "$1").trim();
    if (!line || line.startsWith("//") || /^#(?!\d)/.test(line)) return;
    try { out.push({ ok: true, line, action: parseLine(line, this.opts) }); } catch (error) { out.push({ ok: false, line: line.slice(0, 200), error }); }
  }
}
/** All commands of one finished text. */
export function parseText(text, opts) { const p = new LineParser(opts); return [...p.feed(text), ...p.end()]; }

/** Enter and Tab inside a text are keys that send or move on, not text. They become steps of their own, so each Enter is
 * asked for alone. The shell refuses a text that still holds one. */
export const MAX_SPLIT_STEPS = 40;
export function splitTyped(a) {
  if (a?.type === "type" && untypable(a.text)) throw bad("type", "the text contains a character that cannot be typed");
  if (a?.type === "type" && a.n) {
    const parts = splitTyped({ type: "type", text: a.text });
    if (parts.length >= MAX_SPLIT_STEPS) throw bad("type", "too many steps with the click");
    return [{ type: "click_badge", n: a.n, count: 1, button: "left" }, ...parts];
  }
  if (a?.type !== "type" || !/[\r\n\t]/.test(a.text)) return [a];
  const out = a.text.replace(/\r\n?/g, "\n").split(/([\n\t])/).filter(Boolean).map((s) => (s === "\n" ? { type: "press", combo: "enter" } : s === "\t" ? { type: "press", combo: "tab" } : { type: "type", text: s }));
  if (out.length > MAX_SPLIT_STEPS) throw bad("type", `the text has too many lines, at most ${MAX_SPLIT_STEPS} parts fit into one step`);
  return out;
}

/** An action as the one line that parses back to it (what the edit box shows). */
export function formatAction(a) {
  const q = (s) => `"${String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
  const extra = (x) => `${x.button && x.button !== "left" ? ` ${x.button}` : ""}${x.count === 2 ? " double" : ""}`;
  switch (a?.type) {
    case "click": return `click ${a.x} ${a.y}${extra(a)}`;
    case "click_badge": return `click #${a.n}${extra(a)}`;
    case "move_badge": return `hover #${a.n}`;
    case "drag_badge": return `drag #${a.n} to #${a.n2}`;
    case "stroke": return `stroke ${a.points.flat().join(" ")}`;
    case "move": return `move ${a.x} ${a.y}`;
    case "drag": return `drag ${a.x} ${a.y} ${a.x2} ${a.y2}`;
    case "scroll": return a.x === undefined ? `scroll ${a.dx} ${a.dy}` : `scroll ${a.x} ${a.y} ${a.dx} ${a.dy}`;
    case "type": return `type ${a.n ? `#${a.n} ` : ""}${q(a.text)}`;
    case "press": return `press ${a.combo}`;
    case "open_url": return `open_url ${a.url}`;
    case "focus": return `focus ${q(a.title)}`;
    case "wait": return `wait ${a.ms}`;
    case "zoom": return `zoom ${a.x} ${a.y} ${a.w} ${a.h}`;
    case "show_numbers": return `show_numbers ${a.on ? "on" : "off"}`;
    case "done": return `done ${q(a.summary)}`;
    case "ask": return `ask ${q(a.question)}`;
    default: return "";
  }
}

// ==== Instant commands: no AI, no picture, well under a millisecond ====
const UNITS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS = { twenty: 20, thirty: 30, forty: 40 };
/** "12", "#12", "twelve", "twenty one", "forty-two" -> number, else null. */
export function parseNumberWord(raw) {
  const s = String(raw ?? "").trim().toLowerCase().replace(/^#\s*|^number\s+/, "");
  if (/^\d{1,3}$/.test(s)) return Number(s);
  const [a, b, more] = s.split(/[\s-]+/); if (more) return null;
  const u = UNITS.indexOf(a); if (u >= 0) return b ? null : u;
  if (!Object.hasOwn(TENS, a)) return null;
  if (!b) return TENS[a];
  const v = UNITS.indexOf(b); return v >= 1 && v <= 9 ? TENS[a] + v : null;
}
const press = (combo, spoken) => ({ kind: "action", action: { type: "press", combo }, spoken });
const control = (name, spoken, extra = {}) => ({ kind: "control", control: name, ...extra, spoken });
const FIXED = new Map(Object.entries({
  undo: () => press("ctrl+z", "Undo"), "undo that": () => press("ctrl+z", "Undo"), redo: () => press("ctrl+y", "Redo"), "redo that": () => press("ctrl+y", "Redo"),
  "next tab": () => press("ctrl+tab", "Next tab"), "prev tab": () => press("ctrl+shift+tab", "Previous tab"), "previous tab": () => press("ctrl+shift+tab", "Previous tab"),
  "new tab": () => press("ctrl+t", "New tab"), "close tab": () => press("ctrl+w", "Close tab"), "reopen tab": () => press("ctrl+shift+t", "Reopen tab"),
  "zoom in": () => press("ctrl+equal", "Zoom in"), "zoom out": () => press("ctrl+minus", "Zoom out"), "zoom reset": () => press("ctrl+0", "Normal size"), "reset zoom": () => press("ctrl+0", "Normal size"),
  "page up": () => press("pageup", "Page up"), "page down": () => press("pagedown", "Page down"), "go back": () => press("alt+left", "Back"), "go forward": () => press("alt+right", "Forward"),
  copy: () => press("ctrl+c", "Copy"), "copy that": () => press("ctrl+c", "Copy"), paste: () => press("ctrl+v", "Paste"), cut: () => press("ctrl+x", "Cut"), "select all": () => press("ctrl+a", "Select all"), save: () => press("ctrl+s", "Save"), find: () => press("ctrl+f", "Find"),
  "show numbers": () => control("show_numbers", "Showing numbers", { on: true }), "show the numbers": () => control("show_numbers", "Showing numbers", { on: true }),
  "hide numbers": () => control("show_numbers", "Numbers hidden", { on: false }), "hide the numbers": () => control("show_numbers", "Numbers hidden", { on: false }),
  "capture screen": () => control("capture", "Taking a picture"), capture: () => control("capture", "Taking a picture"), "take a screenshot": () => control("capture", "Taking a picture"),
  "dry run on": () => control("dry_run", "Dry run on", { on: true }), "dry run": () => control("dry_run", "Dry run on", { on: true }), "dry run off": () => control("dry_run", "Dry run off. I ask before each step", { on: false }),
}));
const STOP_RE = /^(?:stop|cancel|abort|halt|never ?mind|emergency stop)(?: (?:it|that|now|everything))?$/;

const POLITE = "(?:(?:please|hey royal sky,?|royal sky,?|can you|could you) )+";
/** "open" or "go to" and something that looks like an address: a scheme (a single letter is a drive, not a scheme), "//", this PC, or an IP address. */
const LINK_RE = new RegExp(`^(?:${POLITE})?(?:open|go to) ["'\`<]?((?:[a-z][a-z0-9+.-]+:|//|localhost(?=[/\\s]|$)|\\d{1,3}(?:\\.\\d{1,3}){3}(?=[:/\\s]|$)|\\[[0-9a-f:.]+\\])\\S*)(\\s[\\s\\S]*)?$`, "i");
/**
 * "open <address>" -> { url, alone }, else null. The address stays exactly as it was typed, also an unsafe one:
 * whether it may open is decided by royal_sky_safety.mjs. `alone` = false: more words follow, so it is a task around a link.
 */
export function linkRequest(text) {
  const m = LINK_RE.exec(String(text ?? "").trim().replace(/[ \t]+/g, " ").replace(/[.!,;?]+$/, "").replace(/ please$/i, "")); if (!m) return null;
  return { url: m[1].replace(/["'`>.!,;?]+$/, ""), alone: !m[2] };
}

/**
 * A common command -> { kind: "action" | "control", action?, control?, spoken }, or null when an AI has to plan it.
 * A question is never a command. "stop" works in any wording a person shouts.
 */
const plainRequest = (raw) => raw.toLowerCase().replace(/[.!,;]+$/g, "").replace(/\s+/g, " ").replace(new RegExp(`^${POLITE}`), "").replace(/ please$/, "").replace(/dry-run/g, "dry run").trim();
/** "left shift and delete" -> "shift+delete". The side goes to its modifier first, so "right alt" is never Alt and the Right arrow. */
const SIDES_RE = /(?<=^|[ +])(left|right)[ -](ctrl|alt|shift|win)(?=$|[ +])/g;
const spokenKeys = (s) => s.replace(/(?<=^|[ +-])(?:control|ctl|windows|command|cmd|super|meta|option|opt|alt ?(?:gr|graph))(?=$|[ +])/g, (w) => (w === "control" || w === "ctl" ? "ctrl" : w === "option" || w === "opt" ? "alt" : /^alt/.test(w) ? "altgr" : "win"))
  .replace(SIDES_RE, (_, side, mod) => (side === "right" && mod === "alt" ? "ralt" : mod)).replace(/ (?:and|plus) /g, "+").replace(/page (up|down)/, "page$1").replace(/ /g, "+");
/**
 * Why a shortcut can never be pressed: it needs Right Alt (AltGr), or it is a modifier without a key. "" for everything
 * else, also for "press the blue button": only a request made of nothing but key names is judged here.
 */
export function refusedKeys(text) {
  const m = /^(?:press|hit|hotkey) (.+)$/.exec(plainRequest(String(text ?? "").trim())); if (!m) return "";
  const keys = spokenKeys(m[1]).split("+").filter(Boolean).map((k) => (!["menu", "command", "super", "meta"].includes(k) && Object.hasOwn(KEY_ALIASES, k) ? KEY_ALIASES[k] : k));
  if (!keys.every((k) => MODIFIERS.includes(k) || RIGHT_ALT.includes(k) || isKey(k))) return "";
  if (keys.some((k) => RIGHT_ALT.includes(k)) || keys.every((k) => MODIFIERS.includes(k))) try { normalizeCombo(keys.join("+")); } catch (e) { return e.message; }
  return "";
}
export function instantMatch(text) {
  const link = linkRequest(text); if (link?.alone) return { kind: "action", action: { type: "open_url", url: link.url }, spoken: "Please check the link" };
  const raw = String(text ?? "").trim(); if (!raw || raw.length > 200) return null;
  const s = plainRequest(raw);
  if (STOP_RE.test(s)) return control("stop", "Stopped");
  if (raw.endsWith("?")) return null;
  const fixed = FIXED.get(s); if (fixed) return fixed();
  let m = /^scroll (up|down|left|right)(?: (?:by )?([a-z]+(?:[ -][a-z]+)?|\d{1,3})(?: (?:times|steps|notches|lines))?)?$/.exec(s);
  if (m) {
    const n = m[2] === undefined ? 3 : parseNumberWord(m[2]); if (!n) return null;
    const v = Math.min(MAX_NOTCHES, n) * NOTCH; const [dx, dy] = { up: [0, v], down: [0, -v], left: [-v, 0], right: [v, 0] }[m[1]];
    return { kind: "action", action: { type: "scroll", dx, dy }, spoken: `Scrolling ${m[1]}` };
  }
  m = /^(?:go to |switch to )?tab ([1-9])$/.exec(s); if (m) return press(`ctrl+${m[1]}`, `Tab ${m[1]}`);
  m = /^(double |right )?click (?:on )?(.+)$/.exec(s);
  if (m) { const n = parseNumberWord(m[2]); return n ? { kind: "action", action: { type: "click_badge", n, button: m[1] === "right " ? "right" : "left", count: m[1] === "double " ? 2 : 1 }, spoken: `Clicking number ${n}` } : null; }
  m = /^(?:press|hit) (.+)$/.exec(s);
  if (m) { try { const combo = normalizeCombo(spokenKeys(m[1])); return press(combo, `Pressing ${combo.replace(/\+/g, " ")}`); } catch { return null; } }
  return null;
}

/** A direct command: saying it twice can be meant twice. Anything else is a request an AI has to plan. */
export function isRepeatable(text) {
  const t = String(text ?? ""); if (instantMatch(t)) return true;
  const typed = parseText(t); if (typed.length && typed.every((r) => r.ok)) return true;
  return /^(?:(?:double[ -]|right[ -])?click|where is) \S/.test(plainRequest(t.trim()));
}

// ==== Drift guard ====
export const PATCH_W = 240;
export const PATCH_H = 108;
export const PATCH_MAX_CHANGED = 0.003;
/** |dR| + |dG| + |dB| above this is a changed pixel; below it is noise. */
export const PATCH_L1 = 84;
export function patchRect(cx, cy, width, height) {
  const w = Math.min(PATCH_W, width); const h = Math.min(PATCH_H, height);
  return { x: Math.max(0, Math.min(width - w, Math.trunc(cx - w / 2))), y: Math.max(0, Math.min(height - h, Math.trunc(cy - h / 2))), w, h };
}
/**
 * Did the 240 x 108 area around the target stay the same between two 4-byte-per-pixel frames of one size?
 * Fails closed: a missing, short or wrongly sized buffer never matches. The shell runs the same rule before every click.
 */
export function patchMatches(before, now, { width, height, cx, cy } = {}) {
  const fail = { ok: false, changed: null, limit: 0, rect: null };
  if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0) || !Number.isFinite(cx) || !Number.isFinite(cy)) return fail;
  if (cx < 0 || cy < 0 || cx >= width || cy >= height || !before || !now || before.length !== width * height * 4 || now.length !== before.length) return fail;
  const rect = patchRect(cx, cy, width, height); const limit = Math.floor(rect.w * rect.h * PATCH_MAX_CHANGED); let changed = 0;
  for (let y = rect.y; y < rect.y + rect.h; y++) {
    for (let x = rect.x, i = (y * width + x) * 4; x < rect.x + rect.w; x++, i += 4) if (Math.abs(before[i] - now[i]) + Math.abs(before[i + 1] - now[i + 1]) + Math.abs(before[i + 2] - now[i + 2]) > PATCH_L1) changed++;
  }
  return { ok: changed <= limit, changed, limit, rect };
}

// ==== Elements, delta and badges ====
export const MAX_ELEMENTS = 512;
export const MAX_BADGES = 48;
/** Clean elements from the shell: { name, role, rect: [l,t,r,b], enabled, password }. A password field never keeps a name. */
export function normalizeElements(list) {
  const out = [];
  for (const e of Array.isArray(list) ? list.slice(0, MAX_ELEMENTS) : []) {
    const rect = Array.isArray(e?.rect) && e.rect.length === 4 && e.rect.every((v) => Number.isFinite(v) && Math.abs(v) < 1e6) ? e.rect.map(Math.round) : null;
    if (!rect || rect[2] <= rect[0] || rect[3] <= rect[1]) continue;
    const password = e.password !== false; // unknown counts as a password field
    // Keep the longer name only for the risk check. Badges and tickets use the native 60-character name.
    const chars = password ? [] : [...String(e.name ?? "").replace(/\p{Cc}+/gu, " ").trim()];
    const name = password ? "[password field]" : chars.slice(0, 60).join("").trimEnd();
    const riskName = chars.length > 60 ? chars.slice(0, 120).join("").trimEnd() : name;
    out.push({ name, riskName, role: String(e.role ?? "").replace(/[^\w ]/g, "").slice(0, 30) || "Control", rect, enabled: e.enabled !== false, password });
  }
  return out;
}
const centerOf = (e) => [Math.round((e.rect[0] + e.rect[2]) / 2), Math.round((e.rect[1] + e.rect[3]) / 2)];
const lineOf = (e) => `[${e.role}] "${e.name.slice(0, 80)}" @${centerOf(e).join(",")}${e.enabled ? "" : " (disabled)"}`;

/**
 * What changed between two element lists: { full, lines, added, changed, removed }. full = true means "send everything":
 * there was nothing before, or more than 60 percent changed. "+" is new, "~" moved or switched on / off, "-" is gone.
 */
export function computeUiaDelta(prev, curr, { maxItems = 60 } = {}) {
  const a = prev || []; const b = curr || [];
  if (!a.length) return { full: true, lines: b.slice(0, maxItems).map((e) => `+ ${lineOf(e)}`), added: b.length, changed: 0, removed: 0 };
  const key = (e) => `${e.role}\u0000${e.name}`; const same = (x, y) => x.enabled === y.enabled && x.rect.every((v, i) => v === y.rect[i]);
  const left = new Map(); for (const e of a) { const k = key(e); if (!left.has(k)) left.set(k, []); left.get(k).push(e); }
  const rest = []; const changed = []; const added = [];
  for (const e of b) { const l = left.get(key(e)); const i = l ? l.findIndex((x) => same(x, e)) : -1; if (i >= 0) l.splice(i, 1); else rest.push(e); } // exact ones first, so twins never swap
  for (const e of rest) { const l = left.get(key(e)); if (l?.length) { l.shift(); changed.push(e); } else added.push(e); }
  const removed = [...left.values()].flat(); const total = added.length + changed.length + removed.length;
  const lines = [...added.map((e) => `+ ${lineOf(e)}`), ...changed.map((e) => `~ ${lineOf(e)}`), ...removed.map((e) => `- [${e.role}] "${e.name.slice(0, 80)}"`)];
  const shown = lines.length > maxItems ? [...lines.slice(0, maxItems), `(${lines.length - maxItems} more changes)`] : lines;
  return { full: total > Math.max(a.length, b.length) * 0.6, lines: shown, added: added.length, changed: changed.length, removed: removed.length };
}

const CLICKABLE = new Set(["button", "splitbutton", "hyperlink", "checkbox", "radiobutton", "combobox", "edit", "document", "listitem", "menuitem", "tabitem", "treeitem", "slider", "dataitem", "headeritem", "spinner"]);
/**
 * The "show numbers" table: [{ n, name, role, x, y, rect }] in reading order, 1-based. Disabled controls, password
 * fields, nameless ones and controls outside the picture get no number. Two controls at one spot share one number.
 */
export function indexBadges(elements, { width = Infinity, height = Infinity, max = MAX_BADGES } = {}) {
  const fit = (elements || []).filter((e) => e.enabled && !e.password && e.name && CLICKABLE.has(e.role.toLowerCase().replace(/\s/g, "")))
    .map((e) => { const [x, y] = centerOf(e); return { name: e.name, role: e.role, x, y, rect: e.rect }; }).filter((e) => e.x >= 0 && e.y >= 0 && e.x < width && e.y < height);
  fit.sort((p, q) => p.rect[1] - q.rect[1] || p.rect[0] - q.rect[0]);
  const out = [];
  for (const e of fit) { if (out.length >= max) break; if (!out.some((o) => Math.abs(o.x - e.x) < 8 && Math.abs(o.y - e.y) < 8)) out.push({ n: out.length + 1, ...e }); }
  return out;
}

const ROLE_WORDS = new Map([
  ["button", ["button", "splitbutton", "radiobutton"]], ["link", ["hyperlink"]], ["tab", ["tabitem"]],
  ["checkbox", ["checkbox"]], ["box", ["edit", "combobox"]], ["menu", ["menuitem"]], ["field", ["edit"]],
]);

/** An exact name is usable only if the entire control list rules out a second target. */
export function matchTarget(text, badges, elements) {
  if (!elements || elements.length >= MAX_ELEMENTS || /[\r\n]/.test(text)) return null;
  const clean = (s) => s.trim().toLowerCase().replace(/\s+/g, " ");
  const m = /^(?:(?:(double|right) )?click (?:on )?|(where is) )(.+)$/.exec(clean(text));
  if (!m) return null;
  const full = m[2] ? m[3].replace(/\?$/, "").trim() : m[3];
  const candidates = [];
  for (const target of new Set([full, full.replace(/[.!,;]+$/, "").trimEnd()])) {
    const plain = target.replace(/^the /, "");
    candidates.push([target]);
    if (plain !== target) candidates.push([plain]);
    const suffix = /^(.+) (\w+)$/.exec(plain);
    if (suffix && ROLE_WORDS.has(suffix[2])) candidates.push([suffix[1], ROLE_WORDS.get(suffix[2])]);
  }
  for (const [name, roles] of candidates) {
    const hits = [];
    for (const e of elements) {
      if (!e.enabled || e.password || !name || clean(e.name) !== name || (roles && !roles.includes(clean(e.role)))) continue;
      const [x, y] = centerOf(e);
      const badge = badges.find((b) => b.x === x && b.y === y && b.name === e.name && b.role === e.role);
      const near = hits.find((p) => Math.abs(p.x - x) <= 8 && Math.abs(p.y - y) <= 8);
      if (near) { near.n ??= badge?.n; continue; }
      hits.push({ x, y, n: badge?.n });
    }
    if (!hits.length) continue;
    if (hits.length > 1) {
      const choices = hits.map(({ n }) => n ? "#" + n : "an unnumbered control");
      return { kind: "action", action: { type: "ask", question: "Which one? " + choices.join(", ") } };
    }
    const [{ x, y, n }] = hits;
    if (m[2]) return { kind: "control", control: "point", at: { x, y } };
    return n ? { kind: "action", action: { type: "click_badge", n, button: m[1] === "right" ? "right" : "left", count: m[1] === "double" ? 2 : 1 } } : null;
  }
  // No exact name. "Save as..." and "Name:" are also found without their last sign, but only when nothing else could be meant.
  if (elements.some((e) => !e.password && candidates.some(([name]) => name && clean(e.name) === name))) return null;
  const bare = (s) => s.replace(/(?:\.\.\.|\u2026|:)$/, "").trimEnd();
  for (const [name, roles] of candidates) {
    const hits = elements.filter((e) => !e.password && bare(name) && bare(clean(e.name)) === bare(name) && (!roles || roles.includes(clean(e.role))));
    if (!hits.length) continue;
    const e = hits.find((h) => h.enabled); if (!e) return null;
    const [x, y] = centerOf(e); if (hits.some((h) => { const [hx, hy] = centerOf(h); return Math.abs(hx - x) > 8 || Math.abs(hy - y) > 8 || clean(h.name) !== clean(e.name); })) return null;
    if (m[2]) return { kind: "control", control: "point", at: { x, y } };
    const n = badges.find((b) => hits.some((h) => { const [hx, hy] = centerOf(h); return b.x === hx && b.y === hy && b.name === h.name && b.role === h.role; }))?.n;
    return n ? { kind: "action", action: { type: "click_badge", n, button: m[1] === "right" ? "right" : "left", count: m[1] === "double" ? 2 : 1 } } : null;
  }
  return null;
}
