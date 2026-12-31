// Royal-Sky safety (v1.1.0, docs/DESIGN_RULES.md SKY-03 and SKY-04): how risky one action is, whether a person has to
// approve it alone, which links may open, and which heard words are only our own voice. Pure, apart from the name lookup.
//
// The rule behind everything here: what is unknown counts as risky. The native shell repeats the checks that matter
// right before the input (src-tauri/src/royal_sky.rs), so a mistake here is not the last line.
import dns from "node:dns";
import net from "node:net";
import { isPrivateOrLoopbackIp } from "./local_open.mjs";

export const RISKS = Object.freeze(["safe_read", "low", "medium", "high", "critical"]);
export const MODES = Object.freeze(["dry_run", "approve_each"]);
export const DEFAULT_MODE = "dry_run";
/** Actions that only look, wait or talk. They never reach the mouse or keyboard. */
export const SAFE_ACTIONS = Object.freeze(["wait", "zoom", "show_numbers", "done", "ask"]);
export const INPUT_ACTIONS = Object.freeze(["click", "click_badge", "move", "move_badge", "drag", "drag_badge", "stroke", "scroll", "type", "press", "focus", "open_url"]);

// ==== Windows and words that need a person ====
/** Programs people use every day. An action in any other program is always asked one by one. */
export const KNOWN_APPS = Object.freeze(["chrome", "msedge", "firefox", "brave", "vivaldi", "opera", "arc", "zen", "notepad", "explorer", "code", "cursor", "devenv", "winword", "excel", "powerpnt", "onenote", "outlook", "olk", "teams", "ms-teams", "slack", "discord", "spotify", "vlc", "acrobat", "acrord32", "sumatrapdf", "photoshop", "blender", "figma", "obsidian", "notion", "calculatorapp", "mspaint", "snippingtool", "unrealeditor", "godot", "unity", "steam", "steamwebhelper", "photos", "wordpad", "notepad++", "sublime_text", "gimp", "krita", "inkscape", "audacity", "obs64"]);
const SHELL_APPS = Object.freeze(["cmd", "powershell", "powershell_ise", "pwsh", "windowsterminal", "wt", "conhost", "openconsole", "bash", "wsl", "wslhost", "mintty", "putty", "alacritty", "wezterm-gui"]);
const SYSTEM_APPS = Object.freeze(["regedit", "mmc", "taskmgr", "systemsettings", "control", "msconfig", "diskpart", "gpedit", "services", "consent", "credentialuibroker", "logonui", "lockapp", "securityhealthui", "securityhealthsystray", "msiexec", "rundll32", "mshta", "wscript", "cscript"]);
const PASSWORD_APPS = Object.freeze(["1password", "bitwarden", "keepass", "keepassxc", "dashlane", "lastpass", "protonpass", "proton pass", "roboform", "nordpass", "enpass"]);
const MONEY_RE = /\b(?:bank|banking|banque|banco|sparkasse|paypal|checkout|check out|payment|payments|billing|credit card|debit card|wallet|stripe|venmo|cash app|zelle|klarna|coinbase|binance|kraken|brokerage|place order|your order|zahlung|kasse|paiement|pago)\b/i;
const CREDENTIAL_RE = /\b(?:password|passwort|passcode|mot de passe|contraseña|credential|credentials|sign in|log in|login|two-factor|2fa|verification code|one-time code|recovery key|seed phrase|private key|windows security|user account control)\b/i;
const FINAL_RE = /\b(?:pay|buy|purchase|order|checkout|subscribe|donate|send|submit|transfer|withdraw|delete|remove|erase|discard|format|reset|uninstall|install|run|allow|authorize|grant|sign out|log out|publish|post|bezahlen|kaufen|senden|löschen|überweisen|acheter|payer|envoyer|supprimer|comprar|pagar|enviar|eliminar)\b/iu;
const COMMAND_TEXT_RE = /\b(?:remove-item|invoke-expression|iex|invoke-webrequest|start-process|set-executionpolicy|encodedcommand|powershell|pwsh|cmd(?:\.exe)?\s*\/[ck]|reg(?:\.exe)?\s+(?:add|delete|import)|regedit|format\s+[a-z]:|diskpart|bcdedit|vssadmin|schtasks|shutdown|mshta|wscript|cscript|certutil|bitsadmin|wmic|rundll32|msiexec|takeown|icacls|net\s+user|sudo|mkfs)\b|\brm\s+-[a-z]*[rf]|\bdel\s+\/[a-z]|\brd\s+\/s|\b(?:curl|wget|iwr)\b[^\n]*\||\b(?:javascript|vbscript|data|file):/i;
/** Programs where typed text can run as a command: an editor with a terminal, the address bar of the Explorer. */
const COMMAND_APPS = Object.freeze(["code", "cursor", "devenv", "explorer"]);

const appOf = (w) => String(w?.process ?? "").trim().toLowerCase().split(/[\\/]/).pop().replace(/\.exe$/, "");
const named = (list, app) => Boolean(app) && list.some((p) => app === p || (p.length > 5 && app.startsWith(p)));
export const isPasswordManager = (w) => named(PASSWORD_APPS, appOf(w));

/** A list of findings for the window an action goes to: [{ risk, reason, code }]. */
export function windowRisks(w) {
  if (!w) return [{ risk: "high", code: "unknown_window", reason: "It is not known which window this goes to" }];
  const out = []; const app = appOf(w); const title = String(w.title ?? "");
  if (w.elevated !== false) out.push({ risk: "critical", code: "uipi", reason: "This window runs as administrator, or its rights could not be read. Windows usually blocks input to it" });
  if (named(PASSWORD_APPS, app)) out.push({ risk: "critical", code: "password_manager", reason: "This is a password manager" });
  if (named(SYSTEM_APPS, app)) out.push({ risk: "critical", code: "system_tool", reason: "This is a Windows system tool" });
  if (named(SHELL_APPS, app)) out.push({ risk: "critical", code: "terminal", reason: "This is a command line. What is typed there runs as a program" });
  if (MONEY_RE.test(title) || MONEY_RE.test(String(w.url ?? ""))) out.push({ risk: "critical", code: "payment", reason: "This looks like a banking or payment page" });
  if (CREDENTIAL_RE.test(title)) out.push({ risk: "critical", code: "credentials", reason: "This looks like a sign-in page" });
  if (!out.length && !KNOWN_APPS.includes(app)) out.push({ risk: "high", code: "unknown_app", reason: app ? `"${app}" is not on the list of known programs` : "The program behind this window is not known" });
  return out;
}

// ==== Links ====
const LOCAL_TLDS = Object.freeze(["localhost", "local", "internal", "intranet", "lan", "home", "corp", "private", "test", "example", "invalid", "arpa", "onion"]);
/** { ok, url } or { ok: false, error }. Only https, only a public DNS name, the normal port, no login inside the link. */
export function validateOpenUrl(raw) {
  const no = (error) => ({ ok: false, error });
  const s = String(raw ?? "").trim();
  if (!s || s.length > 2048) return no("The link is empty or too long");
  if (/[\s\u0000-\u001f\u007f\\"<>]/.test(s)) return no("The link contains characters that are not allowed");
  if (!/^https:\/\//i.test(s)) return no("Only links that start with https:// can be opened");
  let u; try { u = new URL(s); } catch { return no("This is not a valid link"); }
  if (u.protocol !== "https:") return no("Only links that start with https:// can be opened");
  if (u.username || u.password || /^https:\/\/[^/?#]*@/i.test(s)) return no("A link with a login inside cannot be opened");
  if (u.port) return no("A link with its own port cannot be opened");
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (net.isIP(host.replace(/^\[|\]$/g, ""))) return no("Only public web addresses can be opened, not IP addresses");
  const labels = host.split("."); const tld = labels.at(-1);
  if (labels.length < 2 || LOCAL_TLDS.includes(tld) || !/^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(tld) || labels.some((l) => !/^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/.test(l))) return no("Local and internal addresses cannot be opened");
  return { ok: true, url: u.href, host };
}
const isPublicIp = (ip) => !isPrivateOrLoopbackIp(ip) && (net.isIP(ip) !== 6 || /^[23]/.test(ip) || /^::ffff:/i.test(ip));
/** validateOpenUrl() plus the name lookup: a public name that points into this PC or network is refused. This is about the
 * first address only: where that page sends the browser afterwards is up to the browser. */
export async function resolveOpenUrl(raw, { lookup = dns.promises.lookup } = {}) {
  const v = validateOpenUrl(raw); if (!v.ok) return v;
  let list; try { list = await lookup(v.host, { all: true }); } catch { return { ok: false, error: `The address ${v.host} was not found` }; }
  if (!Array.isArray(list) || !list.length || list.some((r) => !isPublicIp(String(r?.address ?? "")))) return { ok: false, error: "This name points to a private or local address" };
  return v;
}

// ==== One action ====
const rank = (r) => RISKS.indexOf(r);
/** Keys that only move around. The same list stands in NAV_KEYS of src-tauri/src/royal_sky.rs; a Rust test compares them. */
const NAV_KEYS = new Set(["up", "down", "left", "right", "pageup", "pagedown", "home", "end", "esc", "tab", "shift+tab", "ctrl+tab", "ctrl+shift+tab", "ctrl+c", "ctrl+a", "ctrl+f", "ctrl+equal", "ctrl+minus", "ctrl+0", "alt+left", "alt+right"]);
const SUBMIT_RE = /(?:^|\+)enter$/i;
/** Opens the terminal inside an editor (VS Code, Cursor, JetBrains). */
const TERMINAL_KEYS_RE = /^(?:ctrl\+(?:shift\+)?(?:`|backquote)|alt\+f12)$/;
/** A key that puts text into a field: a character, also with Shift or AltGr, Enter, or a paste. */
const TYPING_KEYS_RE = /^(?:(?:shift\+|ctrl\+alt\+)?(?:[a-z0-9`]|space|enter|equal|minus|plus|comma|period|slash|backslash|semicolon|quote|backquote|bracketleft|bracketright)|ctrl\+(?:shift\+)?v|shift\+insert)$/;
const DESTRUCTIVE_KEYS = Object.freeze({
  "alt+f4": "Alt+F4 closes the program", "shift+del": "Shift+Delete removes files for good", "win+r": "Win+R opens the Run box", "win+x": "Win+X opens the system menu", win: "The Start menu starts whatever is typed next",
  "ctrl+shift+esc": "This opens the Task Manager", "ctrl+esc": "This opens the Start menu", "ctrl+shift+enter": "This can start a program as administrator", "alt+space": "This opens the window menu", "ctrl+shift+del": "This clears browser data", "ctrl+alt+del": "Windows keeps this shortcut for itself",
});

/**
 * How risky one action is in its place. `ctx`: { window, focusPassword, element, endElement } = the window it goes to,
 * whether a password field has the focus (unknown counts as yes for typing), and the control under the point (of a drag
 * also the one under its end). No control means: nobody knows what is there.
 * Returns { risk, lock, blocked, reasons: [text], codes }. `lock` = a person approves this one alone, always.
 */
export function classifyAction(action, ctx = {}) {
  const found = []; const add = (risk, code, reason) => found.push({ risk, code, reason }); let blocked = null;
  const type = action?.type;
  if (SAFE_ACTIONS.includes(type)) return { risk: "safe_read", lock: false, blocked: null, reasons: [], codes: [] };
  if (!INPUT_ACTIONS.includes(type)) return { risk: "critical", lock: true, blocked: "This action is not known", reasons: [], codes: ["unknown_action"] };
  if (type === "open_url") {
    const v = validateOpenUrl(action.url); if (!v.ok) blocked = v.error;
    add("high", "link", "Opens a web page in your browser"); if (MONEY_RE.test(decodeURISafe(action.url))) add("critical", "payment", "This link looks like a banking or payment page");
  } else {
    if (ctx.window?.own) blocked = "Royal-Sky never clicks or types into Royal-Swarm itself";
    found.push(...windowRisks(ctx.window));
  }
  if (type === "stroke") {
    add("high", "stroke", "Draws a path while holding the mouse button down");
    if (ctx.password || ctx.element?.password) { blocked = "A stroke cannot cross a password field"; add("critical", "password_field", blocked); }
  }
  if (type === "move" || type === "move_badge" || type === "scroll") add("low", "pointer", type !== "scroll" ? "Moves the mouse" : "Scrolls");
  if (type === "focus") add("low", "focus", "Brings a window to the front");
  if (type === "click" || type === "click_badge" || type === "drag" || type === "drag_badge") {
    add("medium", "click", type.startsWith("drag") ? "Drags something with the mouse" : "Clicks");
    if (ctx.element?.password || ctx.endElement?.password) { blocked ||= "Password fields are never clicked"; add("critical", "password_field", "This is a password field"); }
    if (ctx.window?.desktop) add("high", "desktop", "This is the Windows desktop or the taskbar. A click there can start or switch any program");
    const page = type.startsWith("click") && ctx.element?.role === "Document" && !["notepad", "wordpad", "winword", "onenote"].includes(appOf(ctx.window));
    if (!ctx.element || page) add("high", "unknown_control", "It is not known what is at this place");
    if (ctx.element && FINAL_RE.test(ctx.element.riskName ?? ctx.element.name)) add("high", "final", `"${ctx.element.name.slice(0, 60)}" may not be undoable`);
  }
  if (type === "type") {
    add("medium", "typing", "Types text");
    if (ctx.focusPassword !== false) add("critical", "password_field", ctx.focusPassword ? "A password field has the focus" : "It is not known whether a password field has the focus");
    if (COMMAND_TEXT_RE.test(action.text)) add("critical", "command_text", "The text looks like a system command");
    if (COMMAND_APPS.includes(appOf(ctx.window))) add("high", "command_app", "Text can run as a command in this program");
    if (/[\r\n]/.test(action.text)) add("high", "submits", "The text contains Enter and may send something");
  }
  if (type === "press") {
    const c = String(action.combo ?? "").toLowerCase(); const k = c.split("+");
    if (c === "ctrl+alt+del") blocked = DESTRUCTIVE_KEYS[c];
    if (Object.hasOwn(DESTRUCTIVE_KEYS, c)) add("critical", "destructive_shortcut", DESTRUCTIVE_KEYS[c]);
    else if (k.includes("win")) add("high", "system_shortcut", "Shortcuts with the Windows key act on the whole PC");
    else if (k.includes("del") && appOf(ctx.window) === "explorer") add("high", "deletes", "This deletes the selected files");
    else if (k.includes("alt") && k.includes("f4")) add("critical", "destructive_shortcut", DESTRUCTIVE_KEYS["alt+f4"]);
    else if (k.includes("shift") && k.includes("del")) add("critical", "destructive_shortcut", DESTRUCTIVE_KEYS["shift+del"]);
    else add(NAV_KEYS.has(c) ? "low" : "medium", "key", `Presses ${k.join(" + ")}`);
    if (SUBMIT_RE.test(c)) add("high", "submits", "Enter can send, confirm or start something");
    if (TERMINAL_KEYS_RE.test(c)) add("high", "terminal_shortcut", "This shortcut opens a command line in some programs");
    if (TYPING_KEYS_RE.test(c) && COMMAND_APPS.includes(appOf(ctx.window))) add("high", "command_app", "Text can run as a command in this program");
    if (!NAV_KEYS.has(c) && ctx.focusPassword !== false) add("critical", "password_field", ctx.focusPassword ? "A password field has the focus" : "It is not known whether a password field has the focus");
  }
  found.sort((a, b) => rank(b.risk) - rank(a.risk)); const risk = found[0].risk;
  return { risk, lock: rank(risk) >= rank("high"), blocked, reasons: found.map((f) => f.reason), codes: found.map((f) => f.code) };
}
function decodeURISafe(s) { try { return decodeURIComponent(String(s ?? "")).replace(/[-_/.?=&+]+/g, " "); } catch { return String(s ?? ""); } }

/** Decides what happens with one classified action. A lock beats every kind of batch approval. */
export class SafetyGate {
  constructor({ mode = DEFAULT_MODE } = {}) { this.mode = MODES.includes(mode) ? mode : DEFAULT_MODE; }
  /** "run" | "preview" | "confirm" | "block" plus the classification. `batch`: the user approved the safe steps of this plan together. */
  decide(action, ctx, { batch = false } = {}) {
    const c = classifyAction(action, ctx);
    if (c.blocked) return { ...c, decision: "block" };
    if (c.risk === "safe_read") return { ...c, decision: "run" };
    if (this.mode !== "approve_each") return { ...c, decision: "preview" };
    return { ...c, decision: batch && !c.lock ? "run" : "confirm" };
  }
}

// ==== Our own voice ====
const tokens = (s) => String(s ?? "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").match(/[\p{L}\p{N}]+/gu) || [];
export const ECHO_TAIL_MS = 1200;
/** How long a sentence takes to say, the same estimate as web/voice_engines.js. */
export const speechMs = (text) => Math.max(1500, String(text ?? "").length * 75);
/**
 * Is a heard sentence only what the app itself just said? `spoken`: [{ text, at }]. Only while it plays and a short tail
 * after it, and only when the words really match. A stop word is never suppressed: a person must always get through.
 */
export function echoSuppress(heard, spoken, now = Date.now()) {
  const h = tokens(heard); if (!h.length || h.some((t) => ["stop", "cancel", "abort", "halt"].includes(t))) return false;
  return (spoken || []).some(({ text, at }) => {
    if (now < at || now > at + speechMs(text) + ECHO_TAIL_MS) return false;
    const s = tokens(text); if (!s.length) return false;
    if (` ${s.join(" ")} `.includes(` ${h.join(" ")} `)) return true;
    const pool = [...s]; const hit = h.filter((t) => { const i = pool.indexOf(t); if (i < 0) return false; pool.splice(i, 1); return true; }).length;
    return hit / h.length >= 0.75 && hit >= 2;
  });
}
/** A heard request in one form, to tell a repeat from a new one. Only signs at the end of a word go: "C++" and "1.5" stay what they are. */
export const voiceKey = (text) => String(text ?? "").toLowerCase().replace(/[.,!?;:]+(?=\s|$)/g, "").replace(/\s+/g, " ").trim();
/** Remembers the last sentences the app said. voice.mjs reports every one it speaks, Royal-Sky its own confirmations. */
export function createEchoGuard({ now = Date.now, max = 12 } = {}) {
  let list = [];
  return {
    spoke(text) { const t = String(text ?? "").trim(); if (t) list = [...list, { text: t.slice(0, 1200), at: now() }].slice(-max); },
    isEcho: (heard) => echoSuppress(heard, list, now()),
    clear() { list = []; },
  };
}
