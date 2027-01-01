// Mechanism: Royal-Sky — no window of its own, secrets black before a picture exists, a person approves every step,
// https links only and no new port (docs/DESIGN_RULES.md SKY-01 … SKY-04). Text checks only; behaviour lives in
// tests/v110_royal_sky.test.mjs and src-tauri/src/royal_sky_tests.rs.
import { blockAfter, matchParen, stripJsComments, stripRustTests, verdict } from "./_scan.mjs";

const RULE = Object.freeze({ window: "royal_sky:no-overlay-window", black: "royal_sky:blackout-before-encode", gate: "royal_sky:dry-run-and-lock", link: "royal_sky:https-only-no-port" });
export const guardMeta = { id: "royal_sky", mechanism: "Royal-Sky", rules: Object.values(RULE) };

const PURE = "src-tauri/src/royal_sky.rs"; const WIN = "src-tauri/src/royal_sky_win.rs"; const PAGE = "web/royal_sky.js"; const CSS = "web/styles.css";
const ENGINE = "server/royal_sky.mjs"; const DSL = "server/royal_sky_dsl.mjs"; const SAFETY = "server/royal_sky_safety.mjs"; const PLANNER = "server/royal_sky_planner.mjs"; const ROUTES = "server/royal_sky_routes.mjs"; const INDEX = "server/index.mjs";
/** Every way to get a second window, a clipped one, or one that is drawn over others. */
const WINDOW_API = /\b(?:CreateWindow(?:Ex)?[AW]?|RegisterClass(?:Ex)?[AW]?|UpdateLayeredWindow(?:Indirect)?|SetLayeredWindowAttributes|SetWindowRgn|SetParent|SetWindowLong(?:Ptr)?[AW]?|DCompositionCreateDevice\w*|WebviewWindowBuilder|WindowBuilder|WebviewBuilder|WS_POPUP|CS_DROPSHADOW)\b/;
/** Every text stands in `src`, in this order. */
const inOrder = (src, ...parts) => { let at = -1; return parts.every((p) => { at = src.indexOf(p, at + 1); return at >= 0; }); };
const stripRustComments = (s) => s.replace(/^\s*\/\/.*$/gm, "").replace(/(?<=[\s;{}),])\/\/[^\n"]*$/gm, "");
const count = (s, re) => (s.match(re) || []).length;

export async function run(ctx) {
  const found = Object.fromEntries(Object.values(RULE).map((r) => [r, []])); const cache = new Map();
  const need = (rule, ok, message) => { if (!ok) found[rule].push(message); };
  /** A source file without comments and Rust tests. A missing or empty one fails every rule: a check of nothing must never pass. */
  const src = (rel) => {
    if (!cache.has(rel)) {
      const raw = ctx.text(rel) || ""; const s = rel.endsWith(".rs") ? stripRustComments(stripRustTests(raw)) : stripJsComments(raw); cache.set(rel, s);
      if (s.trim().length < 200) for (const r of Object.values(RULE)) need(r, false, `${rel}: is missing or empty, so it cannot be checked`);
    }
    return cache.get(rel);
  };
  /** The braces of one function. When it is gone, renamed or a stub, the rule fails here instead of checking "". */
  const body = (rule, rel, head) => {
    const s = src(rel); const at = s.indexOf(head); const close = at < 0 ? -1 : matchParen(s, s.indexOf("(", at)); const b = close < 0 ? "" : blockAfter(s, close);
    need(rule, b.replace(/[\s{};]/g, "").length >= 20, `${rel}: ${head}…) is missing or empty`); return b;
  };
  const pure = src(PURE); const win = src(WIN); const page = src(PAGE); const engine = src(ENGINE); const safety = src(SAFETY); const idx = src(INDEX);

  // ---- SKY-01: marks are drawn by the page; the native half opens, shapes and layers no window
  for (const [rel, s] of [[PURE, pure], [WIN, win]]) need(RULE.window, !WINDOW_API.test(s), `${rel}: ${WINDOW_API.exec(s)?.[0]} — Royal-Sky has no window of its own; draw marks in ${PAGE}`);
  for (const { rel, text } of ctx.list({ under: "src-tauri/src", ext: ".rs" })) need(RULE.window, !/\bUpdateLayeredWindow(?:Indirect)?\b/.test(stripRustComments(text)), `${rel}: a layered window competes with WebView2 for the screen`);
  need(RULE.window, !/window\.open\(|WebviewWindow|requestPictureInPicture|documentPictureInPicture|showPopover\(|\bpopover=/.test(page), `${PAGE}: the reticle, the numbers and the cards live in the panel itself`);
  need(RULE.window, /sky-reticle/.test(page) && /sky-num/.test(page), `${PAGE}: the page draws the reticle and the numbers`);
  const css = stripJsComments(ctx.text(CSS) || ""); const skyCss = css.split("}").filter((r) => /\.sky\b|\.sky-/.test(r)).join("}");
  need(RULE.window, skyCss.length > 500 && !/backdrop-filter|will-change/.test(skyCss), `${CSS}: the cockpit uses no backdrop-filter and no will-change`);
  for (const t of ["SelfHidden", "Guard", "HookThread", "Hook", "Driving", "Held"]) need(RULE.window, new RegExp(`impl Drop for ${t}\\b`).test(win), `${WIN}: ${t} gives back what it took when it is dropped`);
  const heldDrop = blockAfter(win, win.indexOf("impl Drop for Held"));
  need(RULE.window, /fn drop\(&mut self\)\s*\{\s*let _ = self\.let_go\(None\);/.test(heldDrop), `${WIN}: dropping a held button releases it in place`);
  need(RULE.window, /WDA_EXCLUDEFROMCAPTURE/.test(body(RULE.window, WIN, "fn new(windows: &[Win], screen: &Rect)")) && inOrder(body(RULE.window, WIN, "fn grab("), "let hidden = SelfHidden::new(", "hidden.exposed"), `${WIN}: our own window is left out of every picture`);

  need(RULE.window, count(win, /\bWH_MOUSE_LL\b/g) === 1 && inOrder(body(RULE.window, WIN, "pub fn execute("), "Driving::start()", "let _mouse = HookThread::start(WH_MOUSE_LL"), `${WIN}: the mouse is hooked only while a step runs, so no game ever has our hook in its mouse`);
  need(RULE.window, /ready\.send\(Some\(GetCurrentThreadId\(\)\)\)\.is_err\(\) \{\s*return;/.test(body(RULE.window, WIN, "pub fn hook_loop(")) && /Instant::now\(\) >= end \{\s*return;/.test(win.slice(win.indexOf("impl Drop for HookThread"))) && !/\.lock\(\)/.test(body(RULE.window, PURE, "pub(crate) fn shutdown(")), `${WIN}: a hook nobody waits for ends itself, and closing the app never waits without a limit`);

  // ---- SKY-02: black first, then the picture; what could not be checked is black as a whole
  const list = body(RULE.black, WIN, "fn list_windows(");
  need(RULE.black, /os\(unsafe \{ EnumWindows\([^\n]+\)\?;/.test(list) && /if windows\.is_empty\(\)\s*\{\s*return fail\("windows",/.test(list), `${WIN}: Windows must return a complete, nonempty window list before capture`);
  const capture = body(RULE.black, WIN, "pub fn capture(");
  need(RULE.black, inOrder(capture, "see(windows", "grab(monitor", "see(list_windows()", "same_layout(", "blackouts(&after", "own_window", "blackouts(&before", ".chain(own)", "frame.blackout(", "frame.to_rgb(", "encode_png(", "run.is_current()", "KeptFrame {"), `${WIN}: capture() must look, take the picture, look again, black out (also our own window when it could not be left out), and only then encode or keep it, and only when no stop came`);
  need(RULE.black, count(win, /\bencode_png\(/g) === 1 && count(win, /\.to_rgb\(/g) === 1 && count(pure, /\bencode_png\(/g) === 1 && count(win, /\bKeptFrame \{/g) === 1, `${WIN}: exactly one place turns pixels into a picture or keeps them`);
  const black = body(RULE.black, WIN, "fn blackouts(");
  need(RULE.black, /None => whole\("not_checked"\)/.test(black) && /if s\.lost => whole\("not_checked"\)/.test(black) && /is_secret_window\(/.test(black) && /p\.grow\(PASSWORD_MARGIN\)/.test(black), `${WIN}: password managers and windows that could not be read are black as a whole, password fields with a margin`);
  need(RULE.black, body(RULE.black, WIN, "fn scan_window_with(").includes("password_placed(") && /through && is_unseen\(hwnd\)/.test(body(RULE.black, WIN, "fn list_windows(")) && /WS_EX_LAYERED[\s\S]*WS_EX_TRANSPARENT[\s\S]*!shaped/.test(body(RULE.black, WIN, "pub fn covers_fully(")), `${WIN}: a password field without a place blackens its window, click-through layers are checked too, and only a plain window hides what is behind it`);
  need(RULE.black, /copy_from_slice\(&\[0, 0, 0, 255\]\)/.test(body(RULE.black, PURE, "pub fn blackout(&mut self")), `${PURE}: blackout() writes #000000 into the pixels`);
  need(RULE.black, !/std::fs|File::create|\.save\(/.test(pure + win), `${PURE}: a picture of the screen is never written to disk`);
  const drift = body(RULE.black, WIN, "fn check_drift(");
  need(RULE.black, inOrder(drift, "!screen.has(x, y)", 'return fail("off_screen"', "list_windows()", "now.blackout(", "blacked_out", "patch_matches(")
    && drift.indexOf('"off_screen"') < drift.indexOf("list_windows()"), `${WIN}: refuse points outside the picture before scanning windows, and blacked out points before comparing pixels`);
  need(RULE.black, !/\bimage\b/.test(body(RULE.black, PLANNER, "export async function planTask(")) && !/data:image/.test(engine), `${PLANNER}: the picture never leaves the page: the AI gets names of controls only`);

  // ---- SKY-03: Dry-Run after every start and stop, sensitive steps one by one, one signed ticket per step
  need(RULE.gate, /export const DEFAULT_MODE = "dry_run";/.test(safety) && /export const MODES = Object\.freeze\(\["dry_run", "approve_each"\]\);/.test(safety), `${SAFETY}: Dry-Run is the default and there is no mode without approval`);
  need(RULE.gate, /let mode = DEFAULT_MODE;/.test(engine) && !/\bmode\b/.test((/const disk = createSafeJson\(\{[\s\S]*?\n {2}function keep\([^\n]*/.exec(engine) || ["mode"])[0]) && !/keep\([^\n]*\bmode\b|prefs\.mode/.test(engine), `${ENGINE}: the mode is never saved, so every start is Dry-Run`);
  const set = (/\n    settings\(b = \{\}\) \{[\s\S]*?\n    \},/.exec(engine) || [""])[0]; const saves = set.indexOf("keep((was)");
  need(RULE.gate, saves > 0 && set.lastIndexOf("throw err(") < saves && set.indexOf("mode = b.mode") > saves && set.indexOf("waiting = []") > saves && set.indexOf("zoom = null") > saves, `${ENGINE}: settings() checks the whole request, saves, and only then changes the mode, the plan and the queue`);
  need(RULE.gate, /lock: rank\(risk\) >= rank\("high"\)/.test(safety) && inOrder(body(RULE.gate, SAFETY, "decide(action, ctx"), "c.blocked", 'this.mode !== "approve_each"', 'batch && !c.lock ? "run" : "confirm"'), `${SAFETY}: a high or critical step is always asked alone`);
  need(RULE.gate, inOrder(body(RULE.gate, ENGINE, "async approve("), "mustRun()", "due(s)", "sig !== s.sig", '!x.lock && ["low", "medium"].includes(x.risk)', "issue(s)"), `${ENGINE}: approve() checks what the card showed and never takes a locked step along`);
  need(RULE.gate, inOrder(body(RULE.gate, ENGINE, "async next("), "mustRun()", "if (s.lock) throw", "issue(s)"), `${ENGINE}: next() never carries out a locked step`);
  need(RULE.gate, inOrder(body(RULE.gate, ENGINE, "function mustRun("), "if (stopped) throw", 'mode !== "approve_each"', "if (!key) throw"), `${ENGINE}: nothing runs while stopped, in Dry-Run, or without the desktop shell`);
  need(RULE.gate, count(engine, /\bticket\("action"/g) === 1 && body(RULE.gate, ENGINE, "async function issue(").includes('ticket("action"'), `${ENGINE}: exactly one place signs a step`);
  const exec = body(RULE.gate, PURE, "pub fn sky_execute(");
  need(RULE.gate, inOrder(exec, "only_page(", "Run::begin()", "run.check()?", 'take_ticket(&sky, &payload, &sig, "action")?', "ensure_guard(webview.app_handle(), &sky, true)?", "win::execute(&sky, run,"), `${PURE}: sky_execute() needs our page, no stop, a signed ticket and a working double Esc`);
  need(RULE.gate, inOrder(body(RULE.gate, PURE, "fn open_ticket("), "hmac_sha256(", "t.iat > last_stop", "used.insert("), `${PURE}: a ticket is signed, fresh, not older than the last stop, and used once`);
  const run_ = body(RULE.gate, WIN, "pub fn execute(");
  need(RULE.gate, inOrder(run_, "run.check()?", "is_own(h)", "verify_uipi_target(", "is_admin(", "Aim::take(", ".fire("), `${WIN}: execute() checks the window, its rights and the picture before any input`);
  need(RULE.gate, inOrder(body(RULE.gate, WIN, "fn take(sky: &RoyalSky"), "check_drift(", "reach(", "hands_off_keys(", "cursor()", "check_drift(", "aim.check("), `${WIN}: the picture is compared a second time after the window came to the front, and then the mouse has to be still`);
  need(RULE.gate, inOrder(body(RULE.gate, WIN, "fn fire("), "self.check(points)?", "vec![move_to(", "extend_from_slice(then)", "send(self.run, &batch)?") && !/send(?:_always)?\((?:run, )?&\[mouse_input\(/.test(win), `${WIN}: a button or the wheel always goes out in one batch with the move to its place`);
  need(RULE.gate, inOrder(run_, "typed_text(text)?", "for chunk in chunks", "keyboard_ready(h, t, focus.now())?", "send(run, &batch)?"), `${WIN}: typing asks where the keyboard is before every batch`);
  need(RULE.gate, inOrder(body(RULE.gate, WIN, "fn take(sky: &RoyalSky"), "reach(", "probe_targets(", "hands_off_keys("), `${WIN}: confirm controls after uncovering the target and before input`);
  const stroke = run_.split("Action::Stroke { points } => {")[1]?.split("Action::")[0] || "";
  const release = body(RULE.gate, WIN, "fn let_go(");
  need(RULE.gate, release.includes("may_escape(") && release.indexOf("may_escape(") < release.indexOf("VK_ESCAPE"), `${WIN}: check whether Escape is safe before sending it`);
  const scroll = run_.split("Action::Scroll { x, y, dx, dy } => {")[1]?.split("Action::")[0] || "";
  need(RULE.gate, inOrder(scroll, "(abs(*x, *y), true)", "shown_parts(", 'return fail("covered"', "c.1 + c.h() / 2), false)", "take(&[at], look)"), `${WIN}: compare only explicit scroll points and otherwise use a visible centre`);
  need(RULE.gate, count(win, /Held::start\(None\)/g) === 1 && stroke.includes("Held::start(None)"), `${WIN}: a stroke releases without Escape`);
  need(RULE.gate, inOrder(body(RULE.gate, PLANNER, "export function readPlan("), 'r.action.type === "stroke"', "error:", "else if (r.ok)"), `${PLANNER}: a generated stroke must be blocked`);
  const promote = body(RULE.gate, ENGINE, "async queueNext(");
  need(RULE.gate, promote.includes("this.command(") && !/\b(?:approve|issue)\s*\(/.test(promote), `${ENGINE}: waiting requests go back through command without approval`);
  need(RULE.gate, !/\b(?:SetCursorPos|SetPhysicalCursorPos|ClipCursor|mouse_event|keybd_event|PostMessageW|SendMessageW|SendMessageTimeoutW|SendNotifyMessageW)\b|\b(?:Invoke|SetValue|DoDefaultAction|Toggle|SetFocus)\s*\(/.test(win), `${WIN}: no other path may send input or change controls`);
  need(RULE.gate, inOrder(body(RULE.gate, ENGINE, "async command("), 'if (hit?.control === "stop") {', 'if (source === "voice" && ears.isEcho(t)) return', "if (stopped) throw", '(hit.on || source !== "voice")', "if (cannotType(t)) throw err(400,", "if (queue === true)", 'if (source === "voice" && !isRepeatable(t) &&', 'kind: "duplicate"', "waiting.push("), `${ENGINE}: command() keeps its order: stop, echo, stopped, controls, text that cannot be typed, a repeated spoken AI request, the queue`);
  need(RULE.gate, page.includes('if (["approve", "approve-rest"].includes(b.dataset.skyAct) && step()?.lock && e.isTrusted && e.detail === 0) return'), `${PAGE}: a red card is never approved by Enter or Space`);
  need(RULE.gate, /const here = \(\) => [^\n]*!document\.querySelector\("[^"\n]*#modalBack:not\(\[hidden\]\)[^"\n]*"\)/.test(page), `${PAGE}: F8 and Right Ctrl do nothing behind an open dialog`);
  need(RULE.gate, /if \(rest === true && s\.lock\) throw err\(409, [^\n]+, "alone"\)/.test(body(RULE.gate, ENGINE, "async approve(")), `${ENGINE}: a locked step cannot approve the rest`);
  const alive = body(RULE.gate, PURE, "fn check(self)"); need(RULE.gate, alive.includes("STOPPED.load(") && alive.includes("is_current()") && inOrder(body(RULE.gate, PURE, "fn cancel_running("), "LAST_STOP.store(", "STOP_GEN.fetch_add("), `${PURE}: a step belongs to the stop number it began with, so a Resume never brings it back`);
  need(RULE.gate, !/await (?:pause|shell)\(/.test(page) && /const held = async \(mine, p\)/.test(page), `${PAGE}: every wait of a job goes through held(), so a job that was ended does nothing more`);
  need(RULE.gate, inOrder(body(RULE.gate, PAGE, "function saveForm("), "const f = wf.form;", "const { name, steps, editSeq } = f;", "const mySave = f.last = Symbol(", "await api(", "if (wf.form === f) { keepRun(); if (f.last === mySave && f.editSeq === editSeq && sent(f)) wf.form = null; }"), `${PAGE}: only the newest Save closes the form, and only when nothing was typed since, also not away and back`);
  need(RULE.gate, inOrder(body(RULE.gate, PAGE, "function previewRun("), "const run = wf.run;", "wf.run === run && run.ask === ask", "if (open()) { run.steps = r.steps;", "if (open()) oops(e)"), `${PAGE}: a late preview answer never reaches another workflow`);
  need(RULE.gate, inOrder(body(RULE.gate, PAGE, "function startRun("), "const run = wf.run;", "const sent = {", "return work(", 'post("workflows/run", sent)', "if (wf.run === run) wf.run = null;"), `${PAGE}: Start runs the workflow and the values of the click`);
  need(RULE.gate, inOrder(body(RULE.gate, PAGE, "const saveEdit = ("), "const e = editing;", "const line = e.line = typed();", "return work(", "await held(mine, post(", "if (editing === e && e.editSeq === editSeq &&", "editing = null;"), `${PAGE}: an edited step is read before work() draws, and a late answer closes only the edit it came from`);
  need(RULE.gate, inOrder(body(RULE.gate, PAGE, "function countEdit("), "wf.run.ask = null;", "editing.editSeq++;", "wf.form.editSeq++;") && page.includes('root.addEventListener("input", (e) => countEdit(e.target.dataset));'), `${PAGE}: every change in a field is counted, so A, B, A is not "nothing typed", and a preview of older values is dropped`);
  need(RULE.gate, /const waiting = current && \(ready \|\| editing\?\.id === s\.id \|\| /.test(page), `${PAGE}: the field of an edited step stays while it is saved, also for an approved step`);
  need(RULE.gate, !/\.then\([^\n]*\bwf\.(?:form|run)\b/.test(page), `${PAGE}: a .then() that reads wf.form or wf.run gets whatever is open by then; keep the object before the wait`);
  need(RULE.gate, inOrder(body(RULE.gate, ENGINE, "async function issue("), "const still =", "resolveOpenUrl(", "still();", "openUrl(v.url)", "still();"), `${ENGINE}: issue() asks after every wait whether its plan is still the open one`);
  need(RULE.gate, count(win, /\bSendInput\(/g) === 1 && count(win, /\bsend_always\(/g) === 3 && inOrder(body(RULE.gate, WIN, "fn send("), "run.check()?", "send_always("), `${WIN}: input goes out through send() (stops at once) and send_always() (lets go of a button) only`);
  need(RULE.gate, /!\(t\.sensitive && t\.confirmed\)/.test(body(RULE.gate, WIN, "fn keyboard_ready(")), `${WIN}: a password field gets keys only after its own approval`);
  need(RULE.gate, /brandEnv\(process\.env, "SKY_KEY"\) \?\? null; dropBrandEnv\(process\.env, "SKY_KEY"\);/.test(idx) && /sky\?\.emergencyStop\(/.test(idx), `${INDEX}: the signing key leaves the environment at once, and END NOW stops Royal-Sky`);
  need(RULE.gate, !/royal-sky|sky_execute|SKY_KEY/.test(src("server/agent_browser.mjs")) && inOrder(src(ROUTES), "BEE_HEADERS.some(", "!windowToken(req)", "POST[area]("), `${ROUTES}: bees never reach Royal-Sky, and a change needs the token in the header`);

  // ---- SKY-04: https links to public names only, no listener and no connection of its own
  const url = body(RULE.link, SAFETY, "export function validateOpenUrl(");
  need(RULE.link, inOrder(url, "if (!/^https:", 'u.protocol !== "https:"', "u.username || u.password", "u.port", "net.isIP(", "LOCAL_TLDS"), `${SAFETY}: validateOpenUrl() allows only https, without login, port, IP address or local name`);
  need(RULE.link, inOrder(body(RULE.link, SAFETY, "export async function resolveOpenUrl("), "validateOpenUrl(raw)", "lookup(", "isPublicIp("), `${SAFETY}: a public name that points into this PC or network is refused`);
  need(RULE.link, inOrder(body(RULE.link, ENGINE, "async function issue("), "resolveOpenUrl(a.url", "openUrl(v.url)") && count(engine, /\bopenUrl\(/g) === 1, `${ENGINE}: one place opens links, and only the checked one`);
  need(RULE.link, inOrder(body(RULE.link, ENGINE, "async command("), "linkRequest(t)", "!validateOpenUrl(link.url).ok", "unsafe ?", "planTask("), `${ENGINE}: an address that may not open is refused before any AI is asked`);
  for (const rel of [ENGINE, DSL, SAFETY, PLANNER, ROUTES]) need(RULE.link, !/\.listen\(|createServer\(|new WebSocket|\bfetch\(|node:https?"|createConnection\(|net\.connect\(/.test(src(rel)), `${rel}: Royal-Sky opens no port and no connection`);
  need(RULE.link, !/TcpListener|UdpSocket|WebSocket|reqwest|WinHttp|InternetOpen|ShellExecute|Command::new/.test(pure + win), `${PURE}: the native half opens no port, no link and no program`);
  need(RULE.link, /if \(p\.startsWith\("\/api\/royal-sky"\) && await skyRoutes\(req, res, url\)\) return;/.test(idx), `${INDEX}: the routes sit on the existing local server`);
  need(RULE.link, !/royal-sky/.test(src("server/remote_gateway.mjs")), "server/remote_gateway.mjs: a phone cannot reach Royal-Sky");
  return Object.values(RULE).map((r) => verdict(r, found[r]));
}
