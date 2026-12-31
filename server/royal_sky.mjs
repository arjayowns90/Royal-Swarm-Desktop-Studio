// Royal-Sky engine (v1.1.0): from words to approved steps (docs/ROYAL_SKY_PLAN.md, docs/DESIGN_RULES.md SKY-01 to SKY-04).
//
// Owns: the mode, the emergency stop, the one open plan with its cards, the signed tickets, saved workflows, the log.
// Does NOT own: the language (royal_sky_dsl.mjs), risk (royal_sky_safety.mjs), the AI run (royal_sky_planner.mjs), pixels
// and input (src-tauri/src/royal_sky.rs).
// Flow: observe() what is on the screen -> command() makes a plan -> approve() signs ONE step -> the shell does it ->
// result() -> observe() again. No step is signed on an old look at the screen, and every new look classifies again.
import crypto from "node:crypto";
import path from "node:path";
import { safeSlice } from "./context_meter.mjs";
import { cannotType, computeUiaDelta, formatAction, indexBadges, instantMatch, isRepeatable, linkRequest, matchTarget, normalizeElements, parseLine, parseText, refusedKeys, splitTyped } from "./royal_sky_dsl.mjs";
import { createEchoGuard, DEFAULT_MODE, MODES, resolveOpenUrl, SafetyGate, validateOpenUrl, voiceKey } from "./royal_sky_safety.mjs";
import { createSafeJson, isPlainObject, wrongShape } from "./safe_json_store.mjs";
import { writeJsonAtomic } from "./state_store.mjs";
import { silentTts } from "./voice.mjs";

export const ROYAL_SKY_FILE = "royal_sky.json";
export const TICKET_TTL_MS = 20_000;
/** A step is only signed when the screen was looked at this recently. */
export const LOOK_MAX_AGE_MS = 6000;
export const RESULT_TIMEOUT_MS = 45_000;
export const MAX_WORKFLOWS = 100;
export const MAX_WORKFLOW_STEPS = 40;
export const MAX_FIELDS = 20;
const LOG_MAX = 200;
// Native result messages and unknown codes may contain request text.
const QUEUED_FAILURES = new Set([
  "admin", "alone", "blacked_out", "busy", "cancelled", "capture", "control_changed", "control_unknown", "covered",
  "drift", "focus_moved", "front", "guard", "invalid_args", "keys_held", "mouse_moved", "moved", "moving", "no_picture",
  "off_screen", "own", "password_field", "password_focus", "refused", "stopped", "ticket", "timeout", "uipi", "windows",
]);
const BADGE_TYPES = Object.freeze(["click_badge", "move_badge", "drag_badge"]);
const OPEN = Object.freeze(["pending", "preview", "approved", "running", "blocked"]);
const err = (status, message, code) => Object.assign(new Error(message), { status, code });
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v, max) => safeSlice(String(v ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim(), 0, max);
const int = (v) => (Number.isFinite(v) && Math.abs(v) < 1e6 ? Math.round(v) : null);
const rectOf = (r) => (Array.isArray(r) && r.length === 4 && r.every((v) => int(v) !== null) ? r.map(int) : null);

// ==== Tickets ====
/** The shell checks this signature with the same key before it does anything. */
export const signTicket = (key, payload) => crypto.createHmac("sha256", Buffer.from(key, "hex")).update(payload, "utf8").digest("hex");

// ==== Workflows with {{field}} ====
const FIELD_RE = /\{\{([A-Za-z][A-Za-z0-9_]{0,31})\}\}/g;
const TEXT_VERBS = /^(?:type|focus|open_url|ask|done)$/;
/** The limits of parseLine() once more: it only saw the short marks, not the values. */
const FILLED_MAX = Object.freeze({ text: 2000, title: 200, url: 2048, question: 500, summary: 500 });
const MARK = (i) => `\uE000${i}\uE001`;
/** One workflow line with its values -> an action. Values go into the parsed text, so a value can never become a command. */
function bindLine(line, values, opts) {
  if (/[\uE000\uE001]/.test(line)) throw err(400, "This line contains a character that is not allowed");
  const names = []; const verb = line.trim().split(/\s/, 1)[0].toLowerCase(); const asText = TEXT_VERBS.test(verb);
  const valueOf = (name) => {
    if (!Object.hasOwn(values, name) || !String(values[name] ?? "").trim()) throw err(400, `Please fill in "${name}"`, "missing_field");
    const v = String(values[name]); if (v.length > 2000) throw err(400, `"${name}" is too long`);
    if (!v.isWellFormed()) throw err(400, `"${name}" contains characters that are not allowed`); // half of an emoji
    if (/\{\{|\}\}|[\uE000\uE001\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(v) || (/[\n\t]/.test(v) && verb !== "type")) throw err(400, `"${name}" contains characters that are not allowed`);
    if (!asText && !/^#?[\w+.-]{1,40}$/.test(v)) throw err(400, `"${name}" may only hold a number or a key here`);
    return v;
  };
  const marked = line.replace(FIELD_RE, (_, name) => { const v = valueOf(name); if (!asText) return v; names.push(v); return MARK(names.length - 1); });
  if (/\{\{|\}\}/.test(marked)) throw err(400, "A field must look like {{name}}, with letters, digits and _ only", "bad_field");
  const action = parseLine(marked, opts); const fill = (s) => s.replace(/\uE000(\d+)\uE001/g, (_, i) => names[Number(i)]);
  for (const k of ["text", "title", "url", "question", "summary"]) if (typeof action[k] === "string") action[k] = fill(action[k]);
  for (const [k, max] of Object.entries(FILLED_MAX)) if (typeof action[k] === "string" && action[k].length > max) throw err(400, `The ${k} is too long with these values (at most ${max} characters)`, "too_long");
  return action;
}
/** Checks a workflow text and names its fields: { lines, fields }. Throws with the number of the bad line. */
export function compileWorkflow(source) {
  const lines = String(source ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("//") && !/^#(?!\d)/.test(l));
  if (!lines.length || lines.length > MAX_WORKFLOW_STEPS) throw err(400, `A workflow needs 1 to ${MAX_WORKFLOW_STEPS} steps`);
  const fields = [];
  lines.forEach((line, i) => {
    if (line.length > 3000) throw err(400, `Line ${i + 1}: too long`);
    for (const m of line.matchAll(FIELD_RE)) if (!fields.includes(m[1])) fields.push(m[1]);
    if (/^\{\{/.test(line)) throw err(400, `Line ${i + 1}: a line must start with a command, not with a field`);
    try { bindLine(line, Object.fromEntries(fields.map((f) => [f, "1"]))); } catch (e) { throw err(400, `Line ${i + 1}: ${e.message}`, e.code); }
  });
  if (fields.length > MAX_FIELDS) throw err(400, `At most ${MAX_FIELDS} fields`);
  return { lines, fields };
}
/** A saved workflow with its values -> actions. A field without a value stops everything. */
export function bindWorkflow(wf, values = {}, opts = {}) {
  if (!isObj(values)) throw err(400, "values must be an object");
  return wf.lines.map((line, i) => { try { return bindLine(line, values, opts); } catch (e) { throw err(e.status || 400, `Step ${i + 1}: ${e.message}`, e.code); } });
}

// ==== What the shell saw ====
function cleanObservation(o, now) {
  if (!isObj(o)) throw err(400, "an observation is required");
  const width = int(o.width); const height = int(o.height); if (!(width > 0 && height > 0 && width <= 32768 && height <= 32768)) throw err(400, "the picture size is missing");
  const windows = (Array.isArray(o.windows) ? o.windows.slice(0, 80) : []).map((w) => ({
    hwnd: /^\d{1,20}$/.test(String(w?.hwnd ?? "")) ? String(w.hwnd) : "", title: text(w?.title, 200), process: text(w?.process, 80), rect: rectOf(w?.rect), elevated: w?.elevated === false ? false : true, own: w?.own === true, desktop: w?.desktop === true,
  })).filter((w) => w.hwnd && w.rect);
  return {
    captureId: text(o.captureId, 64), width, height, windows, targetHwnd: String(o.targetHwnd ?? ""), elements: normalizeElements(o.elements), focusPassword: o.focusPassword === false ? false : o.focusPassword === true ? true : null,
    redacted: Number.isInteger(o.redacted) ? o.redacted : 0, elementsOk: o.elementsOk !== false, at: now,
  };
}
const inside = (r, x, y) => x >= r[0] && y >= r[1] && x < r[2] && y < r[3];
const area = (r) => (r[2] - r[0]) * (r[3] - r[1]);

/**
 * `signKey`: the per-launch key shared with the shell only; without it (a browser tab, a test) nothing can ever run.
 * `openUrl(href)` opens a checked link. `planTask({ request, window, badges, signal, onStep })` asks the user's AI.
 */
export function createRoyalSky({ dataDir, emit = () => {}, signKey = null, openUrl = async () => ({ ok: false, error: "not available" }), planTask = null, lookup = undefined, echo = null, now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const key = typeof signKey === "string" && /^[0-9a-f]{64}$/.test(signKey) ? signKey : null;
  const file = path.join(dataDir, ROYAL_SKY_FILE); const ears = echo || createEchoGuard({ now });
  let mode = DEFAULT_MODE; let stopped = null; let look = null; let badges = []; let delta = null; let stale = true; let zoom = null; let plan = null; let planning = null; let log = []; let epoch = 0; let timer = null; let seq = 0; let closed = false;
  let waiting = [];
  let promoting = null; // The list whose first entry still owns a place while planning.
  let lastResult = null;
  const fresh = () => !stale && look && now() - look.at <= LOOK_MAX_AGE_MS;
  let saved = { speakBack: true, showNumbers: false, workflows: [] }; // the defaults also count while the file is busy at the start
  let kept = []; // workflows this version cannot read, exactly as they were saved. They are not shown, and written back with every save
  // v1.1.10 (DAT-21): a damaged file is kept in backups/, a busy one is never saved over
  const disk = createSafeJson({
    file, dataDir, what: "The Royal-Sky settings and workflows", now,
    decode(raw) {
      if (!isPlainObject(raw) || (raw.workflows !== undefined && !Array.isArray(raw.workflows))) wrongShape();
      const workflows = []; const unknown = [];
      for (const w of raw.workflows || []) {
        try {
          if (workflows.length >= MAX_WORKFLOWS) throw new Error("over the limit");
          workflows.push({ id: String(w.id).replace(/[^\w-]/g, "").slice(0, 60) || crypto.randomUUID(), name: text(w.name, 80) || "Workflow", ...compileWorkflow(w.lines.join("\n")), createdAt: Number(w.createdAt) || 0 });
        } catch { unknown.push(w); }
      }
      return { saved: { speakBack: raw.speakBack !== false, showNumbers: raw.showNumbers === true, workflows }, unknown };
    },
    adopt: (v) => { saved = v?.saved || { speakBack: true, showNumbers: false, workflows: [] }; kept = v?.unknown || []; },
    write: (next) => writeJsonAtomic(file, { version: 1, ...next, workflows: [...next.workflows, ...kept] }),
  });
  /** Saves first and shows it after that: a change that could not be saved did not happen. */
  function keep(make) { disk.ready(); const next = make(saved); disk.save(next); saved = next; }
  const changed = () => { if (!closed) emit("royal_sky", { at: now() }); };
  const note = (kind, message, extra = {}) => {
    if (plan?.queued && ["approved", "run", "done", "failed", "rejected"].includes(kind)) {
      message = "Queued step";
      if (kind === "failed") {
        extra = QUEUED_FAILURES.has(extra.code) ? { code: extra.code } : {};
        message = extra.code ? "Queued step failed (" + extra.code.replaceAll("_", " ") + ")" : "Queued step failed";
      }
    }
    log = [{ id: ++seq, at: now(), kind, text: text(message, 300), ...extra }, ...log].slice(0, LOG_MAX);
  };
  /** What the log and the spoken text may say about a step: never the typed words, a question, or more of a link than its host. */
  const label = (a) => (a.type === "type" ? `type ${a.text.length} characters` : a.type === "open_url" ? `open ${validateOpenUrl(a.url).host || "a link"}` : a.type === "ask" || a.type === "done" ? a.type : a.type === "click" && a.label ? `click "${a.label}"` : formatAction(a));
  /** v1.1.11: the switch as it is on disk now, so the first words after a locked start are guarded too. fresh() never throws: Stop always answers. */
  const say = (s) => { if (s) { disk.fresh(); if (saved.speakBack) ears.spoke(s); } return s; };

  // ==== Classify ====
  const windowById = (id) => look?.windows.find((w) => w.hwnd === id) || null;
  const targetWindow = () => windowById(look?.targetHwnd);
  const elementAt = (x, y) => (look?.elements || []).filter((e) => inside(e.rect, x, y)).sort((a, b) => area(a.rect) - area(b.rect))[0] || null;
  function contextOf(step) {
    const a = step.action;
    if (a.type === "focus") {
      const q = a.title.toLowerCase();
      const rank = (w) => {
        const title = w.title.toLowerCase(); const app = w.process.toLowerCase().split(/[\\/]/).pop();
        if (title === q) return 1;
        if (w.title && !w.desktop && (app === q || app.replace(/\.exe$/, "") === q)) return 2;
        return title.startsWith(q) ? 3 : title.includes(q) ? 4 : 0;
      };
      const hits = (look?.windows || []).filter((w) => !w.own && rank(w)).sort((a, b) => rank(a) - rank(b));
      return { window: hits[0] || null, element: null, hint: hits.length > 1 ? hits.length + " windows match. Check the chosen window." : null };
    }
    if (a.type === "stroke") {
      const windows = a.points.map(([x, y]) => look?.windows.find((w) => !w.own && inside(w.rect, x, y)));
      const window = windows.every((w) => w === windows[0]) ? windows[0] : null;
      const password = a.points.some(([x, y]) => look?.elements.some((e) => e.password && inside(e.rect, x, y)));
      return { window, password, element: window && window.hwnd === look.targetHwnd ? elementAt(...a.points[0]) : null };
    }
    if (a.x !== undefined) {
      const window = look?.windows.find((w) => !w.own && inside(w.rect, a.x, a.y)) || null; const el = window && window.hwnd === look.targetHwnd ? elementAt(a.x, a.y) : null;
      const endElement = a.type === "drag" && window && window.hwnd === look.targetHwnd ? elementAt(a.x2, a.y2) : null; const end = a.type === "drag" ? look?.windows.find((w) => !w.own && inside(w.rect, a.x2, a.y2)) || null : window;
      return { window: end === window ? window : null, element: el, endElement }; // a drag from one window into another counts as unknown
    }
    return { window: targetWindow(), element: null, focusPassword: look ? look.focusPassword : null };
  }
  /** A "#4" of the list becomes a fixed place. After a new look the same control is searched again by its name and kind. */
  function pin(step) {
    const { badge } = step;
    if (!BADGE_TYPES.includes(badge.type)) return "Unknown number command";
    function find(n, old) {
      if (!old) return badges.find((b) => b.n === n);
      const distance = (b) => Math.hypot(b.x - old.x, b.y - old.y);
      return badges.filter((b) => b.name === old.name && b.role === old.role).sort((a, b) => distance(a) - distance(b))[0];
    }
    const start = find(badge.n, step.pin);
    const end = badge.n2 && find(badge.n2, step.pin2);
    if (!start || (badge.n2 && !end)) {
      if (!look) return "Take a picture of the screen first, so the numbers are known";
      return step.pin ? "The control for this step is not on the screen any more" : `There is no number ${!start ? badge.n : badge.n2} on the screen`;
    }
    step.pin = start; step.pin2 = end;
    const { x, y } = start;
    if (end) step.action = { type: "drag", x, y, x2: end.x, y2: end.y };
    else if (badge.type === "move_badge") step.action = { type: "move", x, y };
    else step.action = { type: "click", x, y, button: badge.button, count: badge.count, label: start.name };
    return "";
  }
  /** What a step really goes to: this window in this place, and this control in this place. */
  const targetOf = (ctx) => JSON.stringify([ctx.window?.hwnd, ctx.window?.rect, ...[ctx.element, ctx.endElement].map((e) => e && [e.name, e.role, e.rect])]);
  function classify(step) {
    if (!["pending", "preview", "approved", "blocked"].includes(step.state)) return;
    if (step.broken) { Object.assign(step, { state: "blocked", risk: "critical", lock: true, reasons: [step.broken], codes: ["invalid"] }); return; }
    let miss = ""; if (step.badge) miss = pin(step);
    const ctx = contextOf(step); const d = new SafetyGate({ mode }).decide(step.action, ctx);
    const why = miss || d.blocked || (look && !ctx.window && d.decision !== "run" && step.action.type !== "open_url" ? noWindow(step.action) : "");
    Object.assign(step, { risk: d.risk, lock: d.lock, reasons: d.reasons, codes: d.codes, window: ctx.window ? { title: ctx.window.title, process: ctx.window.process, hwnd: ctx.window.hwnd, rect: ctx.window.rect } : null, error: why || null });
    step.hint = ctx.hint;
    step.target = step.action.type === "open_url" ? "" : targetOf(ctx);
    step.sig = crypto.createHash("sha256").update(JSON.stringify([formatAction(step.action), d.risk, d.codes, step.window?.hwnd, step.window?.title, step.target, why])).digest("hex").slice(0, 16);
    if (why) step.state = "blocked";
    else if (mode !== "approve_each") step.state = "preview";
    else if (step.state !== "approved" || d.lock || step.approvedTarget !== step.target) { step.state = "pending"; step.batch = false; } // riskier now, or another window, control or place: ask again
  }
  const noWindow = (a) => (a.type === "focus" ? "No open window has this title" : a.type === "stroke" ? "The whole stroke must stay in one window" : a.type === "drag" ? "A drag must start and end in the same window" : "There is no window to control at this place");
  const reclassify = () => { for (const s of plan?.steps || []) classify(s); };
  const current = () => plan?.steps.find((s) => OPEN.includes(s.state)) || null;

  // ==== Plans ====
  function closePlan(state, why) { for (const s of plan?.steps || []) if (OPEN.includes(s.state)) { s.state = state; s.error ||= why || null; } clearTimer(timer); timer = null; }
  const newStep = (a, { line = "", error = null } = {}) => ({ id: crypto.randomUUID(), action: a, badge: BADGE_TYPES.includes(a.type) ? a : null, pin: null, pin2: null, broken: error, state: "pending", batch: false, line: line || formatAction(a), at: 0 });
  /** One command -> its steps: a text with Enter or Tab inside becomes several, a broken line one that says why. */
  function stepsOf(it) {
    if (it.error || !it.action) return [newStep({ type: "done", summary: "" }, it)];
    let parts; try { parts = splitTyped(it.action); } catch (e) { return [newStep({ type: "done", summary: "" }, { line: formatAction(it.action).slice(0, 200), error: e.message })]; }
    return parts.map((a) => newStep(a, { line: parts.length === 1 ? it.line : "" }));
  }
  const PLAN_FROM = Object.freeze({ instant: "a direct command", typed: "typed steps", ai: "the AI", workflow: "a workflow" });
  function newPlan(items, { source, title, by = null, queued = false }) {
    lastResult = null;
    closePlan("cancelled", "Replaced by a newer request");
    plan = { id: crypto.randomUUID(), queued, title: text(title, 200), source, by, at: now(), question: null, summary: null, steps: items.flatMap(stepsOf) };
    reclassify(); const n = plan.steps.length; note("plan", `New plan from ${PLAN_FROM[source] || "a request"}, ${n} step${n === 1 ? "" : "s"}`, { steps: n }); advance(); changed(); return plan; // the words of the request stay out of the log
  }
  /** Steps that only look, wait or talk need nobody. In Dry-Run nothing runs, not even those. */
  function advance() {
    if (plan?.steps[0]?.action.type === "ask" && plan.steps[0].state === "preview") plan.question = plan.steps[0].action.question; // a question is no action: Dry-Run shows it too
    if (mode !== "approve_each" || stopped || timer) return;
    for (let s = current(); s && s.risk === "safe_read" && s.state === "pending"; s = current()) {
      const a = s.action;
      if (a.type === "wait") { s.state = "running"; s.at = now(); const mine = epoch; const planId = plan.id; timer = setTimer(() => { timer = null; if (mine !== epoch || plan?.id !== planId || s.state !== "running") return; s.state = "done"; advance(); changed(); }, a.ms); timer?.unref?.(); return; }
      if (a.type === "show_numbers" && saved.showNumbers !== a.on) { try { keep((was) => ({ ...was, showNumbers: a.on })); } catch { saved = { ...saved, showNumbers: a.on }; note("failed", "This setting could not be saved"); } }
      if (a.type === "zoom") zoom = { x: a.x, y: a.y, w: a.w, h: a.h, n: ++seq }; // the page enlarges this part of its picture
      if (a.type === "ask") { s.state = "done"; plan.question = a.question; closePlan("cancelled", "Waiting for your answer"); return; }
      if (a.type === "done") { s.state = "done"; plan.summary = a.summary || "Done"; closePlan("cancelled"); note("done", "Plan finished"); return; }
      s.state = "done";
    }
  }
  const stepOf = (id) => { const s = plan?.steps.find((x) => x.id === id); if (!s) throw err(404, "This step is not open any more", "gone"); return s; };
  function mustRun() {
    if (stopped) throw err(409, "Royal-Sky is stopped. Click Resume first.", "stopped");
    if (mode !== "approve_each") throw err(409, "Dry-Run is on: nothing is clicked or typed. Switch to Approve Each first.", "dry_run");
    if (!key) throw err(409, "Only the Royal-Swarm desktop window can control other programs.", "no_shell");
  }
  function ticket(kind, body) { const t = now(); const payload = JSON.stringify({ v: 1, kind, nonce: crypto.randomBytes(16).toString("hex"), iat: t, exp: t + TICKET_TTL_MS, ...body }); return { payload, sig: signTicket(key, payload) }; }
  /** Signs the step that is due now. Links are opened here and need no ticket. */
  async function issue(s) {
    const a = s.action; const mine = epoch; const planId = plan.id;
    if (Object.values(a).some((v) => typeof v === "string" && !v.isWellFormed())) throw err(400, "This step contains a character that cannot be typed"); // v1.1.11: what is signed is exactly what was shown
    s.state = "running"; s.at = now();
    /** After every wait: a stop, another mode or a newer plan ends this step for good. */
    const still = () => { if (mine === epoch && plan?.id === planId && s.state === "running") return; throw stopped ? err(409, "Stopped.", "stopped") : err(409, "This plan is not open any more.", "cancelled"); };
    if (a.type === "open_url") {
      const fail = (m) => { s.state = "failed"; s.error = m; closePlan("cancelled", "An earlier step did not work"); note("failed", m); changed(); return { step: view(s), opened: false }; };
      const v = await resolveOpenUrl(a.url, lookup ? { lookup } : {}); still(); if (!v.ok) return fail(v.error);
      let r; try { r = await openUrl(v.url); } catch (e) { r = { ok: false, error: e?.message }; } still(); if (r?.ok === false) return fail(r.error || "The link could not be opened");
      s.state = "done"; stale = true; note("done", `Opened ${v.host}`); advance(); changed(); return { step: view(s), opened: true };
    }
    const { label: _l, ...action } = a;
    const { element, endElement } = contextOf(s);
    s.role = element?.role;
    const targets = a.type === "drag" ? [element, endElement] : ["click", "stroke"].includes(a.type) ? [element] : [];
    const expect = targets.map((e) => e ? { name: e.name, role: e.role, rect: e.rect } : null);
    const t = ticket("action", { stepId: s.id, action, expect, captureId: look.captureId, width: look.width, height: look.height, hwnd: s.window.hwnd, rect: s.window.rect, confirmed: !s.batch, sensitive: s.lock });
    note("run", label(a), { risk: s.risk }); changed(); return { step: view(s), ticket: t };
  }
  /** A step whose answer never came does not block the page for ever. */
  function expire() { const r = current(); if (r?.state === "running" && !timer && now() - r.at > RESULT_TIMEOUT_MS + (r.action.type === "type" ? 40 * r.action.text.length : 0)) { r.state = "failed"; r.error = "The app window did not answer"; closePlan("cancelled", "An earlier step did not work"); note("failed", r.error); } }
  function due(s) {
    expire();
    if (current() !== s) throw err(409, "Another step comes first", "not_next");
    if (stale || !look || now() - look.at > LOOK_MAX_AGE_MS) throw err(409, "Look at the screen again first", "look_first");
  }

  // ==== Emergency stop ====
  function emergencyStop(reason = "user") {
    waiting = []; lastResult = null;
    epoch++; planning?.abort.abort(); planning = null; closePlan("cancelled", "Stopped"); mode = DEFAULT_MODE; ears.clear();
    if (!stopped) { stopped = { at: now(), reason: ["user", "esc", "takeover", "voice", "end_now", "shutdown"].includes(reason) ? reason : "user" }; note("stop", { user: "Stopped by you", esc: "Stopped with Esc twice", takeover: "Stopped: you used the mouse or keyboard", voice: "Stopped by voice", end_now: "Stopped with End Now", shutdown: "Stopped: the app is closing" }[stopped.reason]); }
    changed(); return { ok: true, stopped };
  }

  // ==== View ====
  const view = (s) => ({ id: s.id, content: s.action.text ?? s.action.url ?? null, points: s.action.points?.map((p) => [...p]), effect: s.effect || null, hint: s.hint || null, line: s.broken ? s.line : s.badge && !s.pin ? formatAction(s.badge) : formatAction(s.action) || s.line, type: s.action.type, label: s.action.label || null, badge: s.badge?.n ?? null, state: s.state, risk: s.risk, lock: s.lock, reasons: s.reasons || [], codes: s.codes || [], window: s.window ? { title: s.window.title, process: s.window.process } : null, at: s.action.x === undefined ? null : { x: s.action.x, y: s.action.y, x2: s.action.x2, y2: s.action.y2 }, error: s.error || null, sig: s.sig });
  const snapshot = () => (expire(), disk.fresh(), {
    queue: waiting.map((item) => ({ ...item })),
    mode, stopped, executor: Boolean(key), speakBack: saved.speakBack, silentTts: silentTts(), showNumbers: saved.showNumbers, planning: planning ? { text: planning.text, steps: planning.steps } : null, lookNeeded: stale || !look,
    plan: plan && { id: plan.id, title: plan.title, source: plan.source, by: plan.by, question: plan.question, summary: plan.summary, steps: plan.steps.map(view), currentId: current()?.id || null },
    look: look && { captureId: look.captureId, width: look.width, height: look.height, at: look.at, window: targetWindow() && { title: targetWindow().title, process: targetWindow().process, elevated: targetWindow().elevated }, elements: look.elements.length, elementsOk: look.elementsOk, redacted: look.redacted }, zoom,
    badges: badges.map(({ n, name, role, x, y, rect }) => ({ n, name, role, x, y, rect })), delta, log: log.slice(0, 60), workflows: saved.workflows.map(({ id, name, lines, fields }) => ({ id, name, lines, fields })),
  });
  const coordsOpts = (coords) => ({ coords: coords === "norm1000" ? "norm1000" : "pixels", width: look?.width, height: look?.height });
  const findWf = (id) => { disk.fresh(); const w = saved.workflows.find((x) => x.id === id); if (!w) throw err(404, "This workflow does not exist any more"); return w; };

  return {
    snapshot, emergencyStop,
    /** v1.1.10 (SKY-03): the whole request is checked, then saved, and only then the mode, the plan and the queue change. */
    settings(b = {}) {
      const prefs = {};
      for (const k of ["speakBack", "showNumbers"]) if (b[k] !== undefined) { if (typeof b[k] !== "boolean") throw err(400, `${k} must be true or false`); prefs[k] = b[k]; }
      if (b.zoom !== undefined && b.zoom !== null) throw err(400, "zoom can only be ended here");
      if (b.mode !== undefined) {
        if (!MODES.includes(b.mode)) throw err(400, `mode must be one of: ${MODES.join(", ")}`);
        if (b.mode === "approve_each") { if (stopped) throw err(409, "Royal-Sky is stopped. Click Resume first.", "stopped"); if (!key) throw err(409, "Only the Royal-Swarm desktop window can control other programs.", "no_shell"); }
      }
      if (Object.keys(prefs).length) keep((was) => ({ ...was, ...prefs }));
      if (b.mode !== undefined && b.mode !== mode) { waiting = []; lastResult = null; epoch++; if (plan?.steps.some((s) => s.state === "running")) closePlan("cancelled", "The mode was changed"); mode = b.mode; for (const s of plan?.steps || []) if (s.state === "approved") { s.state = "pending"; s.batch = false; } reclassify(); note("mode", mode === "dry_run" ? "Dry-Run is on" : "Approve Each is on"); advance(); }
      if (b.zoom === null) zoom = null;
      changed(); return snapshot();
    },
    /** `full`: a new picture came with it. Without one only windows and controls are looked at again, the shown picture stays. */
    observe(raw) {
      const next = cleanObservation(raw, now()); const d = computeUiaDelta(look?.targetHwnd === next.targetHwnd ? look.elements : null, next.elements); if (look?.targetHwnd !== next.targetHwnd) zoom = null; look = next; stale = false;
      if (lastResult) {
        const { step, role } = lastResult;
        lastResult = null;
        const uncertain = !Number.isInteger(raw.changedPx) || raw.changedPx < 0 ||
          (step.action.type === "click" && ["Edit", "ComboBox", "Document"].includes(role));
        step.effect = uncertain ? "unknown" : raw.changedPx || d.added || d.changed || d.removed ? "changed" : "no_change";
        if (step.effect === "no_change" && ["click", "drag", "stroke", "type"].includes(step.action.type)) {
          for (const other of plan.steps) if (other.state === "approved") {
            other.state = "pending"; other.batch = false;
          }
        }
      }
      badges = indexBadges(next.elements, next); delta = { full: d.full, added: d.added, changed: d.changed, removed: d.removed, lines: d.lines }; reclassify(); advance(); changed(); return snapshot();
    },
    /** The screen could not be looked at. The last look is of another moment, maybe of another program: it is forgotten. */
    forgetLook() { lastResult = null; look = null; badges = []; delta = null; zoom = null; stale = true; reclassify(); changed(); return snapshot(); },
    queueRemove({ id } = {}) {
      const i = waiting.findIndex((entry) => entry.id === id);
      if (i < 0) throw err(404, "This request is no longer waiting", "gone");
      waiting.splice(i, 1); changed(); return snapshot();
    },
    queueClear() { waiting = []; changed(); return snapshot(); },
    async queueNext({ auto = false } = {}) {
      expire();
      if (!waiting.length) throw err(409, "No requests are waiting", "empty");
      if (!fresh()) throw err(409, "Look at the screen again first", "look_first");
      if (promoting || planning || plan?.steps.some((s) => ["running", "approved"].includes(s.state))) throw err(409, "Finish the current step first", "busy");
      if (auto && (mode !== "approve_each" || !plan?.steps.length || plan.question || !plan.steps.every((s) => s.state === "done"))) {
        throw err(409, "Finish the current plan first", "unfinished");
      }
      const list = waiting;
      const entry = list.shift();
      const { text, coords } = entry;
      promoting = list;
      try { return await this.command({ text, source: "queue", coords }); }
      catch (e) {
        // A refusal leaves the request at the front, unless the list was cleared while planning.
        if (list === waiting) waiting.unshift(entry);
        throw e;
      } finally { promoting = null; changed(); }
    },
    async command({ text: raw, source = "text", coords, queue = false, after } = {}) {
      const t = String(raw ?? "").replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ""); if (!t || t.length > 4000) throw err(400, "Say or type what to do");
      const link = linkRequest(t); const unsafe = link && !validateOpenUrl(link.url).ok; // refused here, whatever else the sentence asks for: no AI ever plans around it
      const hit = unsafe ? { kind: "action", action: { type: "open_url", url: link.url } } : instantMatch(t); const answer = (kind, spoken, extra = {}) => ({ kind, spoken: say(spoken) || "", ...extra, state: snapshot() });
      if (hit?.control === "stop") { emergencyStop(source === "voice" ? "voice" : "user"); return answer("control", hit.spoken, { control: "stop" }); }
      if (source === "voice" && ears.isEcho(t)) return { kind: "echo", spoken: "", state: snapshot() };
      if (stopped) throw err(409, "Royal-Sky is stopped. Click Resume first.", "stopped");
      if (hit?.kind === "control") {
        if (hit.control === "show_numbers") this.settings({ showNumbers: hit.on });
        if (hit.control === "dry_run" && (hit.on || source !== "voice")) this.settings({ mode: hit.on ? "dry_run" : "approve_each" });
        else if (hit.control === "dry_run") return answer("control", "Dry run stays on. Please click Approve Each", { control: "dry_run", on: true }); // a voice from a video could say it too
        return answer("control", hit.spoken, { control: hit.control, on: hit.on });
      }
      if (cannotType(t)) throw err(400, "This contains a character that cannot be typed", "invalid_args");
      if (queue === true) {
        // The same spoken request while it still waits or is being planned is one request. `after`: the one the page is about to send.
        const before = typeof after === "string" && after.length <= 4000 ? after : waiting.at(-1)?.text ?? planning?.request;
        if (source === "voice" && !isRepeatable(t) && voiceKey(t) && voiceKey(t) === voiceKey(before)) return { kind: "duplicate", spoken: "", state: snapshot() };
        if (waiting.length + (promoting === waiting ? 1 : 0) >= 5) throw err(409, "Five requests are already waiting", "queue_full");
        waiting.push({ id: crypto.randomUUID(), text: t, coords: coordsOpts(coords).coords });
        changed(); return { kind: "queued", position: waiting.length, state: snapshot() };
      }
      const queued = source === "queue";
      planning?.abort.abort(); planning = null;
      if (hit) { newPlan([{ action: hit.action }], { queued, source: "instant", title: t }); if (unsafe) return answer("instant", plan.steps[0].error); return answer("instant", mode === "dry_run" ? `Dry run: ${hit.spoken}` : hit.spoken); }
      const typed = parseText(t, coordsOpts(coords)); const good = typed.filter((r) => r.ok);
      if (good.length && good.length === typed.length) { newPlan(good.map((r) => ({ action: r.action, line: r.line })), { queued, source: "typed", title: typed.length > 1 ? `${typed.length} typed steps` : label(good[0].action) }); return answer("typed", mode === "dry_run" ? "Dry run. Here are the steps" : "Please check the steps"); }
      if (good.length && typed.length > 1 && t.includes("\n")) { const b = typed.find((r) => !r.ok); throw err(400, `"${b.line.slice(0, 60)}": ${b.error.message}`); }
      const invalidPoint = typed.find((r) => r.error && (r.error.message.startsWith('"point":') || /^stroke\b[\d\s.,()+-]*$/i.test(r.line)));
      if (invalidPoint) throw err(400, invalidPoint.error.message, "invalid_args");
      const noKeys = typed.map((r) => (r.ok ? "" : refusedKeys(r.line))).find(Boolean) || refusedKeys(t); // answered here: an AI would press other keys instead
      if (noKeys) throw err(400, noKeys, "invalid_args");
      const local = fresh() && look.elementsOk !== false && matchTarget(t, badges, look.elements);
      if (local?.control === "point") return answer("control", "Marked in the picture", { control: "point", at: local.at });
      if (local) {
        newPlan([{ action: local.action }], { queued, source: "instant", title: t });
        return answer("instant", plan.question || "Please check the step");
      }
      if (!planTask) throw err(503, "Free-form tasks need a signed-in AI. Direct commands still work.");
      const mine = { abort: new AbortController(), text: text(t, 200), request: t, steps: 0 }; planning = mine; changed();
      try {
        const r = await planTask({ request: t, window: fresh() ? targetWindow() : null, badges: fresh() ? badges : [], coordsOpts: coordsOpts("pixels"), signal: mine.abort.signal, onStep: (n) => { if (planning === mine) { mine.steps = n; changed(); } } });
        if (planning !== mine) throw err(409, "Stopped.", "stopped");
        planning = null; newPlan(r.steps, { queued, source: "ai", title: t, by: r.by }); return answer("plan", plan.question || (mode === "dry_run" ? "Dry run. Here is the plan" : "Here is the plan. Please check it"));
      } finally { if (planning === mine) { planning = null; changed(); } }
    },
    /** `sig` is what the card showed. When a new look changed the risk or the place, the user has to see that first. */
    async approve({ stepId, sig, rest = false } = {}) {
      mustRun(); const s = stepOf(stepId); due(s); if (s.state !== "pending") throw err(409, s.error || "This step cannot be approved", "not_pending");
      if (sig !== s.sig) throw err(409, "The screen changed. Please check this step again.", "changed");
      if (rest === true && s.lock) throw err(409, "A risky step is approved on its own", "alone");
      s.batch = false; if (rest === true) for (const x of plan.steps) if (x !== s && x.state === "pending" && !x.lock && ["low", "medium"].includes(x.risk)) { x.state = "approved"; x.batch = true; x.approvedTarget = x.target; }
      note("approved", label(s.action), { risk: s.risk }); return issue(s);
    },
    /** The next step of a plan whose safe steps were approved together, or { step: null }. */
    async next() { const s = current(); if (!s || s.state !== "approved" || stopped || mode !== "approve_each") return { step: null }; mustRun(); due(s); if (s.lock) throw err(409, "This step needs its own approval", "locked"); return issue(s); },
    reject({ stepId } = {}) { const s = stepOf(stepId); if (!["pending", "preview", "approved", "blocked"].includes(s.state)) throw err(409, "This step is not open any more", "gone"); s.state = "rejected"; note("rejected", label(s.action)); closePlan("cancelled", "An earlier step was rejected"); changed(); return snapshot(); },
    edit({ stepId, line } = {}) {
      const s = stepOf(stepId); if (!["pending", "preview", "blocked", "approved"].includes(s.state)) throw err(409, "This step cannot be changed any more", "gone");
      let parts; try { parts = splitTyped(parseLine(line, coordsOpts())); } catch (e) { throw err(400, e.message); }
      const { id: _id, ...first } = newStep(parts[0]); Object.assign(s, first, { error: null }); plan.steps.splice(plan.steps.indexOf(s) + 1, 0, ...parts.slice(1).map((a) => newStep(a))); reclassify(); advance(); changed(); return snapshot();
    },
    result({ stepId, ok, error, code } = {}) {
      const s = stepOf(stepId); if (s.state !== "running") return snapshot(); // stopped or answered meanwhile
      if (typeof ok !== "boolean") throw err(400, "ok must be true or false"); stale = true;
      if (ok) { lastResult = { step: s, role: s.role }; s.state = "done"; note("done", label(s.action)); if (!current()) plan.summary ||= "Done"; else advance(); }
      else { s.state = "failed"; s.error = text(error, 300) || "This step did not work"; closePlan("cancelled", "An earlier step did not work"); note("failed", s.error, { code: text(code, 40) }); }
      changed(); return snapshot();
    },
    /** Ends the stop, always in Dry-Run. The shell needs the ticket to clear its own flag, and gets one even when only the
     * shell was stopped: otherwise the two halves could never agree again. */
    resume() { waiting = []; lastResult = null; planning?.abort.abort(); planning = null; if (stopped || mode !== DEFAULT_MODE) { epoch++; closePlan("cancelled", "Stopped"); note("resume", "Ready again, in Dry-Run"); } stopped = null; mode = DEFAULT_MODE; stale = true; reclassify(); changed(); return { state: snapshot(), ticket: key ? ticket("resume", {}) : null }; },
    workflows: {
      save({ id, name, steps } = {}) {
        const n = text(name, 80); if (!n) throw err(400, "Please give the workflow a name"); const c = compileWorkflow(steps); disk.ready(); const was = id ? findWf(id) : null;
        if (saved.workflows.some((w) => w !== was && w.name.toLowerCase() === n.toLowerCase())) throw err(409, "There is already a workflow with this name");
        if (!was && saved.workflows.length >= MAX_WORKFLOWS) throw err(409, `At most ${MAX_WORKFLOWS} workflows`);
        const w = { id: was?.id || crypto.randomUUID(), name: n, ...c, createdAt: was?.createdAt || now() }; keep((all) => ({ ...all, workflows: was ? all.workflows.map((x) => (x === was ? w : x)) : [...all.workflows, w] })); changed(); return { workflow: w };
      },
      remove(id) { disk.ready(); const w = findWf(id); keep((all) => ({ ...all, workflows: all.workflows.filter((x) => x !== w) })); changed(); return { removed: w.id }; },
      preview({ id, values } = {}) { const gate = new SafetyGate(); return { steps: bindWorkflow(findWf(id), values, coordsOpts()).flatMap(splitTyped).map((a) => { const s = { action: a, badge: BADGE_TYPES.includes(a.type) ? a : null, pin: null, pin2: null }; const miss = s.badge ? pin(s) : ""; const d = gate.decide(s.action, contextOf(s)); return { line: formatAction(a), risk: d.risk, lock: d.lock, reasons: d.reasons, error: miss || d.blocked || null }; }) }; },
      run({ id, values } = {}) { if (stopped) throw err(409, "Royal-Sky is stopped. Click Resume first.", "stopped"); const w = findWf(id); const actions = bindWorkflow(w, values, coordsOpts()); planning?.abort.abort(); planning = null; newPlan(actions.map((action) => ({ action })), { source: "workflow", title: w.name }); return { state: snapshot() }; },
    },
    /** For voice.mjs: every sentence the app speaks, so it is never heard as a command. */
    onSpoken: (s) => ears.spoke(s),
    close() { closed = true; emergencyStop("shutdown"); },
  };
}
