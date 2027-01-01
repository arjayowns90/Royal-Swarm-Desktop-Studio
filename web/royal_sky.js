// Royal-Sky cockpit (v1.1.0, docs/DESIGN_RULES.md SKY-01 to SKY-04). Loaded by web/app.js the first time the panel is shown.
//
// Owns: the picture with its marks, the command box, the approval cards, workflows and the log.
// Does NOT own: any decision. The server classifies and signs, the desktop shell checks and clicks. This page only passes
// a signed step on, and shows what came back. Every mark is an element of this page: no other window is ever opened.
const RISK = Object.freeze({ safe_read: "Safe", low: "Low risk", medium: "Medium risk", high: "High risk", critical: "Critical" });
const STATE = Object.freeze({ pending: "Waiting for you", preview: "Dry-Run", approved: "Approved", running: "Working", done: "Done", failed: "Did not work", rejected: "Rejected", cancelled: "Not done", blocked: "Blocked" });
const CHIPS = Object.freeze(["Scroll down", "Scroll up", "Show numbers", "Undo", "Next tab", "Zoom in", "Press enter", "Capture screen"]);
const BLACKOUT = Object.freeze({ password_manager: "Password manager or sign-in window", password_field: "Password field", not_checked: "This window could not be checked for password fields", own_window: "The Royal-Swarm window itself" });
/** An older picture is taken again before a command is planned on it. */
const PICTURE_MAX_AGE_MS = 6000;
const ESC_MS = 400;
/** How long the screen gets to settle after a step and after a link, and how often a running wait is looked at. */
const SETTLE_MS = 450; const LINK_MS = 1200; const WAIT_POLL_MS = 250;
/** The whole sentence has to be a stop, the same words as on the server: "cancel order" is a command, not a stop. */
export const STOP_RE = /^(?:stop|cancel|abort|halt|never ?mind|emergency stop)(?: (?:it|that|now|everything))?[.!]*$/i;
/** Thrown inside a job that was ended by a stop, by Dry-Run or by a newer job. It is never shown. */
const GONE = Symbol("ended");
/** Make formatting marks visible before approval, including direction overrides and zero-width spaces. */
export function visibleText(text) {
  return text.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\p{Zs}]/gu,
    (c) => c === " " ? c : "[U+" + c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0") + "]");
}
const pct = (v, of) => `${Math.round((v / of) * 1e4) / 100}%`;
/** "AMD Radeon RX 6950 XT · DirectML / Vulkan / CPU" of the best real card. */
export function gpuText(list) { const a = (list || []).find((x) => !x.software) || (list || [])[0]; return a ? `${a.name} · ${a.backend}` : ""; }
/** Style of a mark over the picture, in percent of the captured screen, so it fits at every size of the panel. */
export function markStyle([l, t, r, b], { width, height }) { const x0 = Math.max(0, l); const y0 = Math.max(0, t); return `left:${pct(x0, width)};top:${pct(y0, height)};width:${pct(Math.min(width, r) - x0, width)};height:${pct(Math.min(height, b) - y0, height)}`; }
/** Enlarges the picture around one part of the screen, inside the same frame and without changing its proportions. */
export function zoomStyle(z, { width, height }) {
  if (!z) return ""; const f = Math.min(16, Math.max(1, Math.min(width / z.w, height / z.h))); const at = (mid) => Math.round(Math.min(0, Math.max(1 - f, 0.5 - mid * f)) * 1e4) / 100; const size = Math.round(f * 1e4) / 100;
  return `width:${size}%;height:${size}%;left:${at((z.x + z.w / 2) / width)}%;top:${at((z.y + z.h / 2) / height)}%`;
}

export function createRoyalSky(root, { api, apiDelete, esc, toast, confirmBox, shell = null, voice = null, now = () => Date.now(), pause = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const base = "/api/royal-sky"; let S = null; let shown = false; let shot = null; let gpu = ""; let busy = ""; let editing = null; let heldKey = false; let guardOn = false; let escAt = 0; let seenStop = 0; let aim = null; let loadError = ""; let gen = 0;
  let cardKey = ""; let shownAt = 0; let lastSend = null; let paused = false;
  const wf = { open: false, form: null, run: null }; const html = new Map(); let loading = null; let again = false;
  root.classList.add("sky");
  root.innerHTML = `<div class="sky-bar" data-sky="bar"></div><div class="sky-body"><div class="sky-main"><div data-sky="notice"></div><div data-sky="stage"></div><form class="sky-ask" data-sky-form><button type="button" class="sky-orb" data-sky-act="talk" aria-label="Talk" data-tip="Click, or hold Right Ctrl, and talk"><svg><use href="#i-mic"/></svg></button><textarea rows="1" maxlength="4000" data-sky-input aria-label="Command" placeholder="Say or type a command"></textarea><button type="submit" class="btn primary" data-sky-send>Go</button></form><div class="sky-chips">${CHIPS.map((c) => `<button type="button" class="pill-btn" data-sky-say="${esc(c)}">${esc(c)}</button>`).join("")}</div></div><div class="sky-side"><div data-sky="queue"></div><div data-sky="flows"></div><div data-sky="log"></div></div></div>`;
  const part = (n) => root.querySelector(`[data-sky="${n}"]`); const input = root.querySelector("[data-sky-input]"); const orb = root.querySelector(".sky-orb");
  const step = () => S?.plan?.steps.find((s) => s.id === S.plan.currentId) || null;

  // ==== Drawing ====
  /** Draws one part, only when it really changed, so a click or a text field is never pulled away. */
  function put(name, markup) {
    if (html.get(name) === markup) return; html.set(name, markup); const el = part(name); const a = document.activeElement;
    const is = (k, v) => `[data-${k}="${CSS.escape(v)}"]`; const d = el.contains(a) ? a.dataset : {};
    // The same item or nothing: focus never moves on to the button of another card or row.
    const same = d.skyLive ? is("sky-live", d.skyLive) : d.skyKey ? is("sky-key", d.skyKey) : d.skyAct ? is("sky-act", d.skyAct) + (d.id ? is("id", d.id) : ":not([data-id])") : "";
    const back = same ? [same, a.selectionStart, a.selectionEnd] : null; const live = new Map([...el.querySelectorAll("[data-sky-live]")].map((x) => [x.dataset.skyLive, x.value]));
    el.innerHTML = markup;
    for (const x of el.querySelectorAll("[data-sky-live]")) { const v = live.get(x.dataset.skyLive) ?? (x.dataset.skyValue ? runValue(x.dataset.skyValue) : x.value); if (x.value !== v) x.value = v; }
    if (!back) return; const to = el.querySelector(back[0]); to?.focus({ preventScroll: true }); if (Number.isInteger(back[1])) try { to?.setSelectionRange(back[1], back[2]); } catch { /* not a text field */ }
  }
  /** `item`: the ID of the card or row the button belongs to. `name`: what it is for, when the label alone does not say it. */
  const act = (id, label, { cls = "", on = null, open = null, tip = "", off = false, item = "", name = "" } = {}) => `<button type="button" class="btn sm ${cls}" data-sky-act="${id}"${item ? ` data-id="${esc(item)}"` : ""}${name ? ` aria-label="${esc(name)}"` : ""}${on === null ? "" : ` aria-pressed="${on}"`}${open === null ? "" : ` aria-expanded="${open}"`}${tip ? ` data-tip="${esc(tip)}"` : ""}${off ? " disabled" : ""}>${label}</button>`;
  function barHtml() {
    const live = S.mode === "approve_each"; const can = Boolean(shell && S.executor);
    const status = S.stopped ? "Stopped" : S.planning ? "Planning" : busy === "look" ? "Looking" : busy ? "Working" : STATE[step()?.state] || (live ? "Ready" : "Dry-Run");
    return `<span class="sky-pill" role="status">${status}</span><span class="sky-gpu" data-tip="The graphics card of this PC and what it can use"><i></i>${esc(gpu || (shell ? "Looking for the graphics card" : "Desktop app needed for screen control"))}</span>`
      + `<span class="sky-seg" role="group" aria-label="Mode"><button type="button" data-sky-act="mode-dry" aria-pressed="${!live}" data-tip="Shows every step. Nothing is clicked or typed">Dry-Run</button><button type="button" data-sky-act="mode-live" aria-pressed="${live}"${can && !S.stopped ? "" : " disabled"} data-tip="Asks you before every step">Approve Each</button></span>`
      + act("speak", "Speak Back", { cls: "sky-toggle", on: S.speakBack, tip: "Reads short confirmations aloud" }) + act("numbers", "Show Numbers", { cls: "sky-toggle", on: S.showNumbers, tip: "Puts a number on every button, so you can say: click number 4" })
      + `<span class="sky-gap"></span>${S.stopped ? act("resume", "Resume", { cls: "go" }) : ""}<button type="button" class="sky-stop" data-sky-act="stop" data-tip="Stops everything at once. Pressing Esc twice does the same"><svg><use href="#i-stop"/></svg>Emergency Stop<kbd>Esc x2</kbd></button>`;
  }
  function noticeHtml() {
    const say = (cls, text, extra = "") => `<div class="sky-note ${cls}" role="status"><span>${text}</span>${extra}</div>`;
    if (S.stopped) return say("bad", `<b>Stopped.</b> ${esc({ esc: "You pressed Esc twice.", takeover: "You used the mouse or keyboard while a step was running.", voice: "You said stop.", end_now: "End Now was used." }[S.stopped.reason] || "")} Nothing moves until you click Resume.`);
    if (S.planning) return say("blue", `Planning: ${esc(S.planning.text)}${S.planning.steps ? ` (${S.planning.steps} steps so far)` : ""}`);
    if (S.plan?.question) return say("gold", `<b>Question:</b> ${esc(S.plan.question)}`);
    if (!shell || !S.executor) return say("", "Screen pictures and clicks work in the Royal-Swarm desktop window only. Here every command stays a Dry-Run.");
    return "";
  }
  function stageHtml() {
    const head = `<div class="sky-row"><b>Live preview</b>${S.look?.window ? `<span class="sky-dim sky-cut">${esc(S.look.window.title || S.look.window.process)}</span>` : ""}<span class="sky-gap"></span>${shot && S.zoom ? act("zoom-fit", "Whole picture", { cls: "ghost" }) : ""}${act("capture", busy === "look" ? "Looking" : "Take picture", { off: !shell || Boolean(busy) || Boolean(S.stopped) })}</div>`;
    if (!shot) return `${head}<div class="sky-stage empty"><span>${shell ? "No picture yet. A picture is only taken when you ask for one or send a command. It stays on this PC." : "The preview needs the desktop window."}</span></div>`;
    const size = { width: shot.width, height: shot.height }; const s = step(); const marks = [];
    for (const r of shot.redactions || []) marks.push(`<i class="sky-black" style="${markStyle(r.rect, size)}" data-tip="Blacked out: ${esc(BLACKOUT[r.reason] || "hidden")}"></i>`);
    if (S.showNumbers) for (const b of S.badges) marks.push(`<button type="button" class="sky-num${s?.badge === b.n ? " on" : ""}" style="left:${pct(b.x, size.width)};top:${pct(b.y, size.height)}" data-sky-num="${b.n}" aria-label="${esc(`${b.n} ${b.role} ${b.name}`)}" data-tip="${esc(`${b.role}: ${b.name}`)}">${b.n}</button>`);
    const path = s?.points || (s?.at?.x2 != null ? [[s.at.x, s.at.y], [s.at.x2, s.at.y2]] : null);
    if (path) marks.push(`<svg class="sky-path" viewBox="0 0 ${size.width} ${size.height}" preserveAspectRatio="none" aria-hidden="true"><polyline points="${path.map((p) => p.join(",")).join(" ")}" vector-effect="non-scaling-stroke"/></svg>`);
    if (aim && (s?.at || path)) marks.push(`<i class="sky-reticle end" style="left:${pct(aim.x, size.width)};top:${pct(aim.y, size.height)}"></i>`);
    const at = s?.at || (path && { x: path[0][0], y: path[0][1] }) || aim; if (at) marks.push(`<i class="sky-reticle ${s?.lock ? "hot" : ""}" style="left:${pct(at.x, size.width)};top:${pct(at.y, size.height)}"></i>`);
    if (s?.at?.x2 !== undefined && s?.at?.x2 !== null) marks.push(`<i class="sky-reticle end" style="left:${pct(s.at.x2, size.width)};top:${pct(s.at.y2, size.height)}"></i>`);
    const n = (shot.redactions || []).length; const unchecked = (shot.redactions || []).some((r) => r.reason === "not_checked");
    const facts = [`<span>${size.width} x ${size.height}</span>`, `<span class="${n ? "gold" : ""}" data-tip="Password fields and password managers are painted black before the picture is made">${n ? `${n} area${n === 1 ? "" : "s"} blacked out` : "Nothing to black out"}</span>`,
      `<span class="${drift.cls}" data-tip="Right before a click the area around the target is compared with this picture">${esc(drift.text)}</span>`, `<span>${S.badges.length} numbers</span>`, S.lookNeeded ? `<span class="gold">Picture is out of date</span>` : ""];
    return `${head}<div class="sky-stage"><div class="sky-frame" style="aspect-ratio:${size.width}/${size.height}"><div class="sky-shot" data-sky-shot style="${zoomStyle(S.zoom, size)}"><img alt="Picture of your screen" src="${shot.image}" draggable="false">${marks.join("")}</div></div></div><div class="sky-facts">${facts.join("")}</div>${unchecked ? `<p class="sky-dim">A window that does not answer the password check is blacked out as a whole.</p>` : ""}`;
  }
  const DRIFT_ON = Object.freeze({ text: "Drift guard is on", cls: "blue" }); let drift = DRIFT_ON;
  /** `ready`: the step was approved together with others, and then something interrupted them. */
  function cardHtml(s, current) {
    const ready = s.state === "approved" && !busy; const waiting = current && (ready || editing?.id === s.id || ["pending", "preview", "blocked"].includes(s.state)); const live = S.mode === "approve_each"; const hot = s.lock && !["done", "cancelled", "rejected"].includes(s.state);
    const rest = live && S.plan.steps.filter((x) => x !== s && x.state === "pending" && !x.lock && ["low", "medium"].includes(x.risk)).length;
    const buttons = !waiting ? "" : editing?.id === s.id
      ? `<div class="sky-edit"><input type="text" data-sky-key="edit" data-sky-live="edit/${esc(s.id)}" value="${esc(editing.line)}" maxlength="4000" aria-label="Command of this step">${act("edit-save", "Save", { cls: "primary", item: s.id })}${act("edit-cancel", "Cancel", { cls: "ghost", item: s.id })}</div>`
      : `<div class="sky-row">${ready ? act("run", "Run", { cls: "primary", off: !shell, item: s.id }) : ""}${s.state === "pending" ? act("approve", hot ? "Approve this one" : "Approve<kbd>F8</kbd>", { cls: hot ? "danger" : "primary", off: Boolean(busy) || !shell, item: s.id }) : ""}${s.state === "pending" && !hot && rest ? act("approve-rest", `Approve ${rest + 1} safe steps`, { off: Boolean(busy) || !shell, tip: "Risky steps are still asked one by one", item: s.id }) : ""}${act("edit", "Edit", { off: Boolean(busy), item: s.id })}${act("reject", "Reject", { off: Boolean(busy), item: s.id })}</div>`;
    return `<li class="sky-card ${current ? "on" : ""} ${hot ? "hot" : ""} is-${s.state}"><div class="sky-row"><code class="sky-cut" data-tip="${esc(visibleText(s.line))}">${esc(visibleText(s.label ? `${s.type} "${s.label}"` : s.line))}</code><span class="sky-gap"></span><span class="sky-risk r-${s.risk}">${RISK[s.risk] || ""}</span></div>`
      + (current || s.error ? `<p class="sky-dim">${s.window ? `${esc(s.window.process)}${s.window.title ? ` · ${esc(s.window.title)}` : ""}` : ""}</p>` : "")
      + (current && s.hint ? `<p class="sky-dim">${esc(s.hint)}</p>` : "")
      + (current && s.content != null ? `<span class="sky-dim">${[...s.content].length} characters</span><code class="sky-full" tabindex="0">${esc(visibleText(s.content))}</code>` : "")
      + (s.effect === "changed" || s.effect === "no_change" ? `<span class="sky-effect">${s.effect === "changed" ? "The window changed" : "Nothing changed"}</span>` : "")
      + (current && hot ? `<ul class="sky-why">${s.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : "") + (s.error ? `<p class="sky-err">${esc(s.error)}</p>` : "")
      + `<div class="sky-row"><span class="sky-dim">${STATE[s.state] || ""}</span></div>${buttons}</li>`;
  }
  function waitingHtml() {
    if (!S.queue?.length) return "";
    const off = Boolean(!shell || busy || S.planning || S.plan?.steps.some((s) => ["approved", "running"].includes(s.state)));
    const rows = S.queue.map((item) => `<li><span class="sky-cut">${esc(visibleText(item.text))}</span>${act("queue-remove", "Remove", { cls: "ghost", item: item.id, name: `Remove ${visibleText([...item.text].slice(0, 80).join(""))}` })}</li>`);
    return `<section class="sky-box sky-waiting"><div class="sky-row"><b>Waiting (${rows.length} of 5)</b><span class="sky-gap"></span>${act("queue-next", "Run next", { off })}${act("queue-clear", "Clear", { cls: "ghost" })}</div><ol>${rows.join("")}</ol></section>`;
  }
  function queueHtml() {
    const p = S.plan; const open = p?.currentId;
    return `<section class="sky-box"><div class="sky-row"><b>Approval queue</b><span class="sky-gap"></span>${p?.by ? `<span class="sky-dim">Planned by ${esc(p.by)}</span>` : ""}</div>${p?.steps.length ? `<p class="sky-dim sky-cut">${esc(visibleText(p.title))}</p><ol class="sky-cards">${p.steps.map((s) => cardHtml(s, s.id === open)).join("")}</ol>${p.summary && !open ? `<p class="sky-ok">${esc(p.summary)}</p>` : ""}` : `<p class="sky-dim">Nothing is waiting. Every click and every key press shows up here first.</p>`}</section>`;
  }
  const runValue = (k) => (wf.run && Object.hasOwn(wf.run.values, k) ? wf.run.values[k] : "");
  /** More than one line only for a field that is just typed: everywhere else a line end would be refused. The value is set by put(), never by the markup. */
  function fieldHtml(w, k) {
    const typed = w.lines.filter((l) => l.includes(`{{${k}}}`)).every((l) => /^type\s/i.test(l.trim())); const attrs = `data-sky-key="v-${esc(k)}" data-sky-value="${esc(k)}" data-sky-live="run/${esc(w.id)}/${esc(k)}" maxlength="2000"`;
    return typed ? `<textarea rows="2" ${attrs}></textarea>` : `<input type="text" ${attrs}>`;
  }
  function flowsHtml() {
    const f = wf.form; const r = wf.run; const key = esc(f?.key || f?.id || "new"); // `key` stays the same when a new workflow gets its ID, so the cursor stays too
    const rows = S.workflows.map((w) => `<li class="sky-flow"><div class="sky-row"><b class="sky-cut">${esc(w.name)}</b><span class="sky-dim">${w.lines.length} step${w.lines.length === 1 ? "" : "s"}</span><span class="sky-gap"></span>${act("wf-pick", "Use", { item: w.id, name: `Use ${w.name}` })}${act("wf-edit", "Edit", { cls: "ghost", item: w.id, name: `Edit ${w.name}` })}${act("wf-delete", "Delete", { cls: "ghost", item: w.id, name: `Delete ${w.name}` })}</div>${r?.id === w.id ? `${w.fields.map((k) => `<label class="sky-field"><span>${esc(k)}</span>${fieldHtml(w, k)}</label>`).join("")}<div class="sky-row">${act("wf-run", "Start", { cls: "primary", off: Boolean(S.stopped) })}${act("wf-preview", "Preview")}${act("wf-close", "Close", { cls: "ghost" })}</div>${r.steps ? `<ol class="sky-prev">${r.steps.map((s) => `<li><code class="sky-cut">${esc(s.line)}</code><span class="sky-risk r-${s.risk}">${RISK[s.risk] || ""}</span>${s.error ? `<p class="sky-err">${esc(s.error)}</p>` : ""}</li>`).join("")}</ol>` : ""}` : ""}</li>`).join("");
    return `<section class="sky-box"><div class="sky-row">${act("wf-open", `Workflows (${S.workflows.length})`, { cls: "ghost sky-fold", open: wf.open })}<span class="sky-gap"></span>${wf.open && !f ? act("wf-new", "New") : ""}</div>${!wf.open ? "" : f
      ? `<label class="sky-field"><span>Name</span><input type="text" data-sky-key="wf-name" data-sky-live="form/${key}/name" value="${esc(f.name)}" maxlength="80"></label><label class="sky-field"><span>Steps, one per line. A field looks like {{name}}</span><textarea rows="6" spellcheck="false" data-sky-key="wf-steps" data-sky-live="form/${key}/steps" placeholder='focus "Notepad"&#10;type "Hello {{name}}"&#10;press enter'>${esc(f.steps)}</textarea></label><div class="sky-row">${act("wf-save", "Save", { cls: "primary" })}${act("wf-cancel", "Cancel", { cls: "ghost" })}</div>`
      : rows ? `<ul class="sky-flows">${rows}</ul>` : `<p class="sky-dim">Save steps you use often, and fill in the changing parts each time.</p>`}</section>`;
  }
  const clock = (t) => new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const logHtml = () => `<section class="sky-box"><b>Activity and safety log</b>${S.log.length ? `<ol class="sky-log">${S.log.slice(0, 30).map((l) => `<li class="k-${esc(l.kind)}"><time>${clock(l.at)}</time><span>${esc(l.text)}</span></li>`).join("")}</ol>` : `<p class="sky-dim">Empty. It is kept only until the app closes, and typed text is never written down.</p>`}</section>`;
  function render() {
    if (loadError && !S) { put("notice", `<div class="sky-note bad"><span>${esc(loadError)}</span>${act("reload", "Try again")}</div>`); return; }
    if (!S || !shown) return;
    put("bar", barHtml()); put("notice", noticeHtml()); put("stage", stageHtml()); put("queue", queueHtml() + waitingHtml()); put("flows", flowsHtml()); put("log", logHtml());
    const s = step();
    const key = s?.state === "pending" && !editing ? s.id + "/" + s.sig : "";
    if (key !== cardKey) { cardKey = key; shownAt = now(); }
    root.classList.toggle("is-stopped", Boolean(S.stopped)); const talking = Boolean(voice?.active()); orb.classList.toggle("on", talking); orb.setAttribute("aria-pressed", String(talking)); root.querySelector("[data-sky-send]").disabled = Boolean(busy);
  }

  // ==== Server and shell ====
  /** Ends the job that runs now: whatever it still waits for, it does nothing more. */
  const end = () => { gen++; busy = ""; };
  /** Waits for `p`, and goes on only when the job `mine` has not been ended meanwhile. Stands around every wait of a job. */
  const held = async (mine, p) => { let v; try { v = await p; } catch (e) { throw mine === gen ? e : GONE; } if (mine !== gen) throw GONE; return v; };
  function take(next) {
    if (next.stopped || S?.mode !== next.mode) lastSend = null;
    if (!next.queue?.length) paused = false;
    else if (next.mode === "dry_run" || next.plan?.steps.some((s) => ["failed", "rejected"].includes(s.state))) paused = true;
    S = next; loadError = ""; if (S.stopped && S.stopped.at !== seenStop) { seenStop = S.stopped.at; end(); if (shell) shell("sky_stop").catch(() => {}); }
    if (!step() || editing?.id !== step().id) editing = null;
    syncGuard(); render();
    if (!busy && S.queue?.length) queueMicrotask(maybePromote);
    return S;
  }
  /** The newest state. Several updates at once become one more read, never a queue of them. */
  function load() {
    if (loading) { again = true; return loading; }
    loading = api(base).then(take, (e) => { loadError = e?.message || "Royal-Sky does not answer"; render(); }).finally(() => { loading = null; if (again) { again = false; load(); } }); return loading;
  }
  const oops = (e) => { if (e !== GONE && !["stopped", "cancelled"].includes(e?.data?.code ?? e?.code)) toast(e?.message || String(e || "That did not work"), { error: true, ms: 4200 }); };
  async function post(path, body = {}) { const r = await api(`${base}/${path}`, body); const st = r?.state || (r?.mode ? r : null); if (st) take(st); return r; }
  /** The double-Esc listener of the shell runs exactly while Approve Each is on. */
  function syncGuard() { const want = S.mode === "approve_each"; if (!shell || want === guardOn) return; guardOn = want; shell("sky_guard", { on: want }).catch((e) => { guardOn = false; if (want) { oops(e); post("settings", { mode: "dry_run" }).catch(oops); } }); }
  /** Looks at the screen. `full` takes a new picture; otherwise only windows and controls are read again. When that does not
   * work, the old picture is gone on both sides: nothing is ever planned or approved on a moment that is over. */
  async function look(full, mine) {
    let o; try { try { o = await held(mine, shell(full ? "sky_capture" : "sky_observe")); } catch (e) { if (full || e?.code !== "no_picture") throw e; o = await held(mine, shell("sky_capture")); } }
    catch (e) { if (e !== GONE) { paused = true; shot = null; aim = null; await held(mine, post("forget-look")); } throw e; }
    const { image, redactions, ...rest } = o; if (image) { shot = { image, redactions, width: o.width, height: o.height, at: now() }; aim = null; drift = DRIFT_ON; }
    return held(mine, post("observe", rest));
  }
  /** Runs one job at a time. A stop and Dry-Run always get through. */
  async function work(name, fn) { if (busy) return; end(); busy = name; const mine = gen; render(); try { await fn(mine); } catch (e) { if (mine === gen) { paused = true; oops(e); await load(); } } finally { if (mine === gen) { busy = ""; render(); maybePromote(); } } }

  function maybePromote() {
    if (!shown || busy || paused || !shell || !S?.queue?.length || S.planning || S.stopped || S.mode !== "approve_each") return;
    if (S.plan?.steps.length && !S.plan.question && S.plan.steps.every((s) => s.state === "done")) promote(true);
  }
  function promote(auto) {
    const id = S?.queue?.[0]?.id;
    if (!id || !shell) return;
    return work("queue", async (mine) => {
      await look(true, mine);
      if (id !== S.queue?.[0]?.id || (auto && paused)) return;
      const r = await held(mine, post("queue/next", { auto }));
      if (!auto) paused = false;
      if (r.control === "point") { aim = r.at; paused = true; }
      if (r.spoken && S.speakBack && !S.silentTts) voice?.speak(r.spoken);
    });
  }

  /** The newest dictation: the box before it, and what it wrote there. While it is `open`, its words still come in. */
  let dictation = null;
  /** Gives the draft back, unless a newer dictation runs or the user changed the box meanwhile. */
  const restore = (rec) => { if (!rec || rec !== dictation || input.value !== rec.shown) return; input.value = rec.shown = rec.draft; grow(); };
  /** The command that runs now, and how many requests were sent to wait behind it. */
  let job = null;
  const dropped = (r) => { if (r.kind === "echo") toast("That was Royal-Sky's own voice, so it was left out."); if (r.kind === "duplicate") toast("That request is already waiting, so it was not added again."); };

  const sameAsk = (a, b) => String(a || "").trim().toLowerCase().replace(/\s+/g, " ").replace(/[.,!?;:]+(?=\s|$)/g, "") === String(b || "").trim().toLowerCase().replace(/\s+/g, " ").replace(/[.,!?;:]+(?=\s|$)/g, "");
  async function send(raw, source = "text", rec = null) {
    const text = String(raw || "").replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, ""); if (!text) return; if (STOP_RE.test(text)) { input.value = ""; return stop(source === "voice" ? "voice" : "user"); }
    if (busy && !shell) return; // Keep the draft. A browser tab cannot refresh a waiting request.
    if (source !== "voice" && lastSend?.text === text && now() - lastSend.at < 1000) return; // a double Enter. Words that were spoken twice are judged by the server
    const sent = lastSend = { text, at: now() }; const failed = () => { if (lastSend === sent) lastSend = null; };
    const clear = () => { if (rec) return restore(rec); if (input.value.trim() === text) { input.value = ""; grow(); } };
    if (busy) {
      // A repeat can come before the server knows the first request. Only the direct predecessor counts, so "A, B, A" stays three requests.
      const running = busy === "command" ? job : null;
      const after = running && !running.queued ? (running.pending.at(-1)?.text ?? running.text) : undefined;
      const item = running && !running.queued && !sameAsk(after, text) ? { text } : null;
      const dropItem = () => { if (!item) return; const idx = running.pending.indexOf(item); if (idx >= 0) running.pending.splice(idx, 1); };
      if (item) running.pending.push(item);
      try {
        const r = await post("command", { text, source, queue: true, ...(after === undefined ? {} : { after }) });
        if (running && r.kind === "queued") { running.queued = true; running.pending.length = 0; } else dropItem();
        dropped(r); if (r.kind === "echo") return restore(rec);
        if (r.control === "dry_run" && r.on && S.mode === "dry_run") { end(); render(); }
        clear();
      } catch (e) { dropItem(); failed(); oops(e); }
      return;
    }
    await work("command", async (mine) => {
      aim = null; job = { text, pending: [], queued: false };
      if (shell && !S.stopped && (!shot || S.lookNeeded || now() - shot.at > PICTURE_MAX_AGE_MS)) { try { await look(true, mine); } catch (e) { if (e === GONE) throw e; oops(e); } }
      let r; try { r = await held(mine, post("command", { text, source })); } catch (e) { failed(); throw e; }
      dropped(r); if (r.kind === "echo") return restore(rec); clear();
      if (r.control === "point") aim = r.at;
      if (r.spoken && S.speakBack && !S.silentTts) voice?.speak(r.spoken);
      if (r.control === "capture") { if (!shell) return toast("Pictures need the desktop window."); await look(true, mine); }
    });
  }
  /** One approved step after the other: do it, report it, look again. The server decides whether there is a next one. */
  async function carryOut(r, mine) {
    for (; r?.ticket || r?.opened; r = await nextStep(mine)) {
      if (r.opened) { await held(mine, pause(LINK_MS)); await look(true, mine); continue; }
      let done = { stepId: r.step.id, ok: true }; await held(mine, load());
      try { await held(mine, shell("sky_execute", r.ticket)); drift = { text: "Target area matched", cls: "ok" }; } catch (e) {
        if (e === GONE) throw e; if (e?.code === "stopped") { await load(); if (!S.stopped) await stop("user"); return; } // the shell is stopped and the server does not know: say so, or there is no Resume button
        done = { stepId: r.step.id, ok: false, error: e?.message || String(e), code: e?.code || "" }; if (e?.code === "drift") drift = { text: "Screen changed: nothing was clicked", cls: "bad" };
      }
      const shownDrift = drift; await held(mine, post("result", done)); await held(mine, pause(SETTLE_MS)); await look(true, mine); drift = done.ok ? DRIFT_ON : shownDrift; render();
    }
  }
  /** The next step that was approved together with the last one. A "wait" in between is sat out, and then the screen is looked at again. */
  async function nextStep(mine) {
    let waited = false;
    for (let s = step(); s?.type === "wait" && s.state === "running"; s = step()) { waited = true; await held(mine, pause(WAIT_POLL_MS)); await held(mine, load()); }
    if (step()?.state !== "approved") return null; if (waited) await look(true, mine);
    return held(mine, api(`${base}/next`, {}));
  }
  async function approve(rest = false) {
    const s = step(); if (!s || s.state !== "pending" || !shell) return;
    await work("approve", async (mine) => {
      await look(false, mine); let r;
      try { r = await held(mine, api(`${base}/approve`, { stepId: s.id, sig: s.sig, rest })); } catch (e) { if (e?.data?.code !== "changed") throw e; toast(e.message, { ms: 4200 }); await load(); return; }
      await carryOut(r, mine);
    });
  }
  /** Goes on with steps that were approved together, after something interrupted them. */
  const goOn = () => shell && work("approve", async (mine) => { await look(true, mine); await carryOut(await nextStep(mine), mine); });
  /** Both sides at once: the shell stops input within this moment, the server cancels everything that waits. */
  function stop(reason = "user") { voice?.stop({ cancel: true }); if (shell) shell("sky_stop").catch(() => {}); end(); return api(`${base}/stop`, { reason }).then(load, oops); }
  const talk = () => { if (!voice || S?.stopped) return; if (voice.active()) return voice.stop();
    restore(dictation); const rec = dictation = { draft: input.value, shown: input.value, open: true }; // words that failed or are still being planned never join the next ones
    Promise.resolve(voice.start(input, (text) => { rec.open = false; render(); if (text) send(text, "voice", rec); else restore(rec); }))
      .finally(() => { if (rec.open && !voice.active()) { rec.open = false; restore(rec); } render(); }); render(); };

  // ==== Clicks and keys ====
  const keepRun = () => { if (wf.run) for (const el of root.querySelectorAll("[data-sky-value]")) wf.run.values[el.dataset.skyValue] = el.value; if (wf.form) { const n = root.querySelector('[data-sky-key="wf-name"]'); const s = root.querySelector('[data-sky-key="wf-steps"]'); if (n) wf.form.name = n.value; if (s) wf.form.steps = s.value; } };
  /** Saves the open form. Only the answer to the newest Save closes it, and only when nothing was typed since that click: `editSeq` counts every
   * change, so words that were typed away and back count too. Saves of one form go out one after the other, so a new workflow has its ID before
   * the next save and never becomes two. */
  function saveForm() {
    keepRun(); const f = wf.form; if (!f) return; const { name, steps, editSeq } = f; const mySave = f.last = Symbol("save"); const sent = (x) => x?.name === name && x.steps === steps;
    const save = async () => {
      try {
        if (!sent(f.saved)) { const r = await api(`${base}/workflows`, { id: f.id, name, steps }); f.saved = { name, steps }; if (!f.id && r?.workflow?.id) { f.key = "new"; f.id = r.workflow.id; } } // a double click saves once
        if (wf.form === f) { keepRun(); if (f.last === mySave && f.editSeq === editSeq && sent(f)) wf.form = null; } await load();
      } catch (e) { oops(e); }
    };
    return f.saving = f.saving ? f.saving.then(save) : save();
  }
  /** Shows what the steps would be. An answer, or an error, for a run that was closed or switched, whose values changed, or older than the newest question, is dropped. */
  function previewRun() {
    keepRun(); const run = wf.run; if (!run) return; const ask = run.ask = Symbol("preview"); const open = () => wf.run === run && run.ask === ask;
    return api(`${base}/workflows/preview`, { id: run.id, values: { ...run.values } }).then((r) => { if (open()) { run.steps = r.steps; render(); } }).catch((e) => { if (open()) oops(e); });
  }
  /** Starts what was open at the click, with the values of that moment, whatever is opened while the picture is taken. */
  function startRun() {
    keepRun(); const run = wf.run; if (!run) return; const sent = { id: run.id, values: { ...run.values } };
    return work("workflow", async (mine) => { if (shell && (!shot || S.lookNeeded)) await look(true, mine); await held(mine, post("workflows/run", sent)); if (wf.run === run) wf.run = null; });
  }
  /** Saves the edited step, with the words of the click: work() draws first. The field stays open when it was changed meanwhile, also away and back, or when it is another one by then. */
  const saveEdit = () => {
    const e = editing; if (!e || busy) return; const typed = () => root.querySelector('[data-sky-key="edit"]')?.value ?? e.line; const line = e.line = typed(); const { editSeq } = e;
    return work("edit", async (mine) => { await held(mine, post("edit", { stepId: e.id, line })); if (editing === e && e.editSeq === editSeq && typed() === line) editing = null; });
  };
  /** Every change in a field is counted where it belongs. The words themselves stay in the field until they are needed, so nothing is drawn again while somebody types. */
  function countEdit({ skyKey, skyValue }) {
    if (skyValue !== undefined) { if (wf.run) wf.run.ask = null; } // the preview that is on its way was asked for with other values
    else if (skyKey === "edit") { if (editing) editing.editSeq++; }
    else if (["wf-name", "wf-steps"].includes(skyKey) && wf.form) wf.form.editSeq++;
  }
  const ACT = {
    "queue-next": () => promote(false),
    "queue-remove": (id) => post("queue/remove", { id }).catch(oops),
    "queue-clear": () => post("queue/clear").catch(oops),
    reload: () => load(), stop: () => stop("user"), talk, capture: () => work("look", (mine) => look(true, mine)), approve: () => approve(false), run: goOn, "zoom-fit": () => post("settings", { zoom: null }).catch(oops), "approve-rest": () => approve(true),
    resume: () => work("resume", async (mine) => { const r = await held(mine, post("resume")); if (r.ticket && shell) try { await held(mine, shell("sky_resume", r.ticket)); } catch (e) { if (e === GONE) throw e; oops(e); await stop("user"); } }), // both sides ready, or both stopped
    // Dry-Run never waits for a job that runs.
    "mode-dry": () => { if (S.mode !== "dry_run" || busy === "mode") end(); return post("settings", { mode: "dry_run" }).catch(oops); }, "mode-live": () => work("mode", () => post("settings", { mode: "approve_each" })),
    speak: () => post("settings", { speakBack: !S.speakBack }).catch(oops), numbers: () => post("settings", { showNumbers: !S.showNumbers }).catch(oops),
    edit: () => { const s = step(); if (s) { editing = { id: s.id, line: s.line, editSeq: 0 }; render(); root.querySelector('[data-sky-key="edit"]')?.select(); } }, "edit-cancel": () => { editing = null; render(); },
    "edit-save": saveEdit, reject: () => { const s = step(); if (s) work("reject", () => post("reject", { stepId: s.id })); },
    "wf-open": () => { keepRun(); wf.open = !wf.open; render(); }, "wf-new": () => { keepRun(); wf.form = { name: "", steps: "", editSeq: 0 }; render(); root.querySelector('[data-sky-key="wf-name"]')?.focus(); }, "wf-cancel": () => { wf.form = null; render(); }, "wf-close": () => { wf.run = null; render(); },
    "wf-edit": (id) => { keepRun(); const w = S.workflows.find((x) => x.id === id); if (w) { wf.form = { id, name: w.name, steps: w.lines.join("\n"), editSeq: 0 }; render(); } }, "wf-pick": (id) => { if (wf.run?.id !== id) wf.run = { id, values: {}, steps: null }; render(); },
    "wf-save": saveForm,
    "wf-delete": async (id) => { const w = S.workflows.find((x) => x.id === id); if (w && await confirmBox({ title: "Delete workflow", text: `"${w.name}" will be gone.`, ok: "Delete" })) await apiDelete(`${base}/workflows/${encodeURIComponent(id)}`).then(load, oops); },
    "wf-preview": previewRun, "wf-run": startRun,
  };
  const fill = (text) => { input.value = text; grow(); input.focus(); };
  function grow() { input.style.height = "auto"; input.style.height = `${Math.min(120, input.scrollHeight)}px`; }
  root.addEventListener("click", (e) => {
    const b = e.target.closest("[data-sky-act], [data-sky-say], [data-sky-num], [data-sky-shot]"); if (!b || !S && b.dataset.skyAct !== "reload" && b.dataset.skyAct !== "stop") return;
    if (b.dataset.skySay) return void send(b.dataset.skySay); if (b.dataset.skyNum) return fill(`click #${b.dataset.skyNum}`);
    // A red card takes a mouse click only (SKY-03). Enter and Space arrive as a click without a mouse: detail 0.
    if (["approve", "approve-rest"].includes(b.dataset.skyAct) && step()?.lock && e.isTrusted && e.detail === 0) return void toast("Click this one with the mouse. Risky steps are not approved from the keyboard.", { ms: 4200 });
    if (b.dataset.skyAct) return void ACT[b.dataset.skyAct]?.(b.dataset.id);
    const r = b.getBoundingClientRect(); aim = { x: Math.min(shot.width - 1, Math.max(0, Math.round(((e.clientX - r.left) / r.width) * shot.width))), y: Math.min(shot.height - 1, Math.max(0, Math.round(((e.clientY - r.top) / r.height) * shot.height))) }; render(); fill(`click ${aim.x} ${aim.y}`);
  });
  root.querySelector("[data-sky-form]").addEventListener("submit", (e) => { e.preventDefault(); send(input.value); });
  input.addEventListener("input", (e) => { if (dictation?.open && !e.isTrusted) dictation.shown = input.value; grow(); }); // the dictation writes with events of its own
  root.addEventListener("input", (e) => countEdit(e.target.dataset));
  root.addEventListener("keydown", (e) => {
    if (e.target === input && e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(input.value); }
    if (e.target.dataset?.skyKey === "edit" && e.key === "Enter") { e.preventDefault(); ACT["edit-save"](); }
  });
  const here = () => shown && (root.contains(document.activeElement) || document.activeElement === document.body) && !document.querySelector("dialog[open], .modal-overlay, #modalBack:not([hidden]), #lightbox:not([hidden]), .qs-back:not([hidden])");
  const onKeyDown = (e) => {
    if (!e.isTrusted) return; // a script on the page can never approve or stop
    if (e.key === "Escape" && !e.repeat) { const t = now(); if (t - escAt <= ESC_MS && S && !S.stopped && (here() || S.mode === "approve_each")) { escAt = 0; e.preventDefault(); e.stopPropagation(); stop("esc"); } else escAt = t; return; }
    escAt = 0; if (!here() || !S) return;
    if (e.code === "ControlRight" && !e.repeat && !heldKey && voice && !voice.active() && !S.stopped) { heldKey = true; e.stopPropagation(); talk(); }
    if (e.code === "F8" && !e.repeat && voice?.talkKey() !== "F8") { const s = step(); if (s?.state === "pending" && !s.lock && !busy && cardKey === s.id + "/" + s.sig && now() - shownAt >= 150) { e.preventDefault(); e.stopPropagation(); approve(false); } } // a red card always needs a click
  };
  const release = () => { if (!heldKey) return; heldKey = false; if (voice?.active()) voice.stop(); };
  window.addEventListener("keydown", onKeyDown, true); window.addEventListener("keyup", (e) => { if (e.code === "ControlRight") release(); }, true); window.addEventListener("blur", release);

  return {
    show() { shown = true; load(); if (shell && !gpu) shell("detect_gpu_adapters").then((l) => { gpu = gpuText(l) || "Graphics card not found"; render(); }, () => { gpu = "Graphics card not found"; render(); }); },
    hide() { shown = false; cardKey = ""; release(); },
    onUpdate() { if (shown || guardOn) load(); },
    send, stop, get state() { return S; },
  };
}
