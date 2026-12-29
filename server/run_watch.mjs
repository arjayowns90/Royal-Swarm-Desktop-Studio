// v2.8.3 (docs/DESIGN_RULES.md WRK-24): the pure parts of the run watchdogs in runners.mjs: awake time, "is this bee only
// polling?", the per-role run ceiling and what a bee is told after a hung run. No process, no timer, no file access.
// v2.12.2: also what a bee really did (createActivityTracker) and the regular check on it (createActivityMonitor).
import crypto from "node:crypto";

/** "2.5s", "12m", "1h 5m": the duration in a watchdog's error text. */
export function formatRunDuration(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 60_000) return `${Math.round(n / 100) / 10}s`;
  const total = Math.round(n / 1000); const h = Math.floor(total / 3600); const m = Math.floor((total % 3600) / 60); const s = total % 60;
  return [h ? `${h}h` : "", m ? `${m}m` : "", s && !h ? `${s}s` : ""].filter(Boolean).join(" ");
}
/** v2.12.2: the limit is a number from Options. It says nothing about a hang, so the text does not claim one. */
export const deadlineError = (ms, soFar = "") => `timed out after ${formatRunDuration(ms)}: reached the time limit set in Options${soFar ? ` (so far: ${soFar})` : ""}`;
export const pollError = (ms) => `stalled: stuck polling a hung command for ${formatRunDuration(ms)}`;

/**
 * Time the PC was really awake. A gap longer than sleepGapMs between two reads means the PC slept: that gap counts for
 * nothing, so a run just below its limit does not end the moment the lid is opened. A clock set back adds nothing.
 */
export function createAwakeClock({ now = Date.now, sleepGapMs = 20_000 } = {}) {
  let last = now(); let awake = 0;
  return { read() { const t = now(); const d = t - last; last = t; if (d > 0 && d <= sleepGapMs) awake += d; return awake; } };
}
/** The gap that means "slept" for a clock read every tick ms: two missed ticks, and never what a busy PC can cause. */
export const sleepGap = (tick) => Math.max(2 * tick, 5000);
/** How often a watchdog looks at the awake clock: often enough for short test limits, at most every 10 s. */
export const watchTick = (limitMs, given = null) => (Number.isFinite(given) && given > 0 ? Math.min(30_000, given) : Math.min(10_000, Math.max(20, Math.floor(limitMs / 20))));

/** The longest a heavy bee may run: the same ceiling the setting itself has (state_store.mjs RUN_CEILING_RANGES). */
export const RUN_CEILING_MAX_SEC = 14_400;
/** Roles that plan, review or answer: they never use workerMaxSec. Queen and Lead use queenMaxSec, a council has no ceiling at all. */
const QUEEN_ROLES = new Set(["queen", "lead", "council"]);
/**
 * v2.12.2: how often a bee's real work is looked at, in awake time. It replaces the old fixed 30-minute end of a bee: a bee
 * that works may go on, a bee that did nothing real in two checks in a row is ended.
 */
export const ACTIVITY_CHECK_SEC = 600;
/**
 * v1.1.1: a run that only reads and thinks (Queen, Lead, council seat, read-only reviewer) is looked at more often and by other
 * rules, because its work is thinking: see createActivityMonitor().
 */
export const THINKER_CHECK_SEC = 120;
/** So many looks that found it going in circles end a thinker: 10 awake minutes. */
export const THINKER_SPIN_CHECKS = 5;
/** So many repeated tool steps in one look outrank new thinking: the same file read again and again is a loop, whatever is thought in between. */
export const THINKER_REPEAT_STEPS = 3;
/** Output that never holds any work (pings, hooks, status lines) ends a thinker after this long, in awake seconds. */
export const THINKER_NO_WORK_SEC = 3600;
/** So many silent looks (10 minutes) after the last status line, that output still counts as going on. After that the run is silent, and the silence watchdog owns it. */
export const THINKER_QUIET_CHECKS = 5;
/** Is this a run whose work is thinking? A reviewer only when it may not write; a worker bee and Direct chat never. */
export const isThinker = (role, readOnly = false) => QUEEN_ROLES.has(role) || (role === "reviewer" && readOnly === true);
/** Milliseconds between two activity checks (0 = none). Direct chat has none: the user watches it and has Stop. */
export const activityCheckMsFor = (role, readOnly = false) => (role === "direct" ? 0 : (isThinker(role, readOnly) ? THINKER_CHECK_SEC : ACTIVITY_CHECK_SEC) * 1000);
/** How often a silent thinker that keeps this PC busy may get another silence window: never more than 60 silent minutes in total. */
export const thinkerStallExtensions = (quietMs) => (quietMs > 0 ? Math.max(0, Math.floor(3_600_000 / quietMs) - 1) : 0);
/** Hard run ceiling in ms (0 = none, the default). Direct chat never has one: the user watches it and has Stop. A council has none either: its activity check and its silence limit end it. */
export function runCeilingMs(role, safety = {}, { heavy = false } = {}) {
  if (role === "direct") return 0;
  if (role === "council") return 0;
  const sec = Number(QUEEN_ROLES.has(role) ? safety?.queenMaxSec : safety?.workerMaxSec) || 0;
  if (sec <= 0) return 0;
  return (heavy && !QUEEN_ROLES.has(role) ? Math.min(sec * 2, RUN_CEILING_MAX_SEC) : sec) * 1000;
}

// ---------------------------------------------------------------- passive polls
/** command_status, BashOutput, TaskOutput, wait, wait_5_seconds, sleep, agy's `schedule` timer … (never waiting for an agent). */
const PASSIVE_TOOL_RE = /^(?:(?:check|get|read|view|poll)_)?(?:command|terminal|process|shell|bash|task|job)_(?:status|output)$|^read_terminal$|^schedule(?:_timer)?$|^(?:wait|sleep)(?:_(?!.*agent).*)?$/;
/** A shell call that only sleeps: "sleep 30", "Start-Sleep -Seconds 30", "timeout /t 30". */
const SLEEP_COMMAND_RE = /^\s*(?:sleep|start-sleep(?:\s+-\w+)?|timeout(?:\s+\/t)?)\s+\d+(?:\.\d+)?[smh]?\s*(?:\/nobreak)?\s*;?\s*$/i;
const snake = (name) => String(name || "").replace(/^functions\./, "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();
/** agy sends some values as a JSON string literal ("\"status\""). Only a whole literal is unwrapped, never the quotes of one argument. */
const plain = (v) => {
  const s = String(v ?? "").trim();
  if (/^"[^]*"$/.test(s)) { try { const j = JSON.parse(s); if (typeof j === "string") return j.trim(); } catch { /* quotes that belong to the command */ } }
  return s;
};
const commandOf = (p) => plain(p?.CommandLine ?? p?.command ?? p?.cmd ?? "");
/** The command inside a shell call: bash -lc "sleep 30", "C:\\Program Files\\...\\pwsh.exe" -Command "...", cmd.exe /c "..." -> its script */
const SHELL_CALL_RE = /^(?:"(?:[^"]*[\\/])?(?:bash|sh|zsh|powershell|pwsh|cmd)(?:\.exe)?"|(?:[^\s"]*[\\/])?(?:bash|sh|zsh|powershell|pwsh|cmd)(?:\.exe)?)(?:\s+-(?:ExecutionPolicy|ep)\s+\w+|\s+-\w+|\s+\/[a-z]\b)+\s+(["']?)([^]*)\1$/i;
const unwrapShell = (cmd) => cmd.replace(SHELL_CALL_RE, "$2");

/** What lastTool may show besides a command: which file a tool worked on. Never contents, messages or other arguments. */
const FILE_KEYS = new Set(["path", "file", "file_path", "absolute_path", "target_file", "directory_path", "search_path", "notebook_path", "search_directory"]);
const SECRET_WORD = "[\\w-]*(?:token(?!s)|secret|passw(?:or)?d|pwd|api[-_]?key|credential)[\\w-]*";
const SECRET_VALUE = "(?:\"[^\"]*\"|'[^']*'|\\S+)";
const SECRET_RES = [
  [/(authorization["']?\s*[:=]\s*)[^"']+/gi, "$1[hidden]"],
  [/(:\/\/)[^\s/@]+@/g, "$1[hidden]@"],
  [new RegExp(`(--?${SECRET_WORD}\\s+)${SECRET_VALUE}`, "gi"), "$1[hidden]"],
  [new RegExp(`(${SECRET_WORD}["']?\\s*[=:]\\s*)${SECRET_VALUE}`, "gi"), "$1[hidden]"],
];
/** The first line of a command (a here-document behind it is file content) without the values of its secrets. */
const safeCommand = (cmd) => SECRET_RES.reduce((t, [re, by]) => t.replace(re, by), cmd.split(/\r?\n/)[0].slice(0, 1000));

// ---- v1.1.1: a loop that only looks and sleeps. Everything not known to be harmless makes it a real command.
const POLL_LOOP_MAX_CHARS = 2000;
/** Commands that change nothing. "timeout" is not here: it may start another program (harmlessCommand looks at that one). */
const HARMLESS = new Set(["sleep", "start-sleep", "grep", "rg", "test", "[", "[[", "cat", "tail", "head", "ls", "wc", "echo", "printf", "break", "continue", "true", "false", ":", "date", "stat", "pgrep", "ps", "tasklist", "test-path", "get-content", "select-string", "exit"]);
const TEXT = "\u0001"; // stands for a quoted text
const MATH = "\u0002"; // stands for a (( ... )) statement
const SEQ_RE = /\$\(\s*seq(?:\s+-?\d+){1,3}\s*\)/g;
const MATH_VALUE_RE = /\$\(\([\w\s$+\-*/%<>=!&|?:,;\u0001]*\)\)/g;
const MATH_STATEMENT_RE = /\(\([\w\s$+\-*/%<>=!&|?:,;\u0001]*\)\)/g;

/** The command with every quoted text replaced by a placeholder, or null when something in it could run or hide a command. */
function withoutQuotes(cmd, powershell) {
  let out = "";
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (c === "'" && cmd[i - 1] === "$") return null; // $'...' has escapes of its own
    if (c === "'" || c === '"') {
      let end = i + 1;
      while (end < cmd.length && cmd[end] !== c) end += c === '"' && !powershell && cmd[end] === "\\" ? 2 : 1;
      if (end >= cmd.length) return null;
      const inside = c === '"' ? cmd.slice(i + 1, end).replace(SEQ_RE, "").replace(MATH_VALUE_RE, "") : "";
      if (/`|\$\(|\$\{(?!\w+\})/.test(inside)) return null;
      out += TEXT; i = end;
    } else if (c === "`" || (c === "\\" && !powershell) || (c === "#" && cmd[i - 1] !== "$")) return null;
    else out += c;
  }
  return out;
}

/** One statement without its control words. seen.sleep is set when it is the one that waits. */
function harmlessCommand(text, seen) {
  const word = /^\S*/.exec(text)[0].toLowerCase();
  if (word === "timeout") {
    if (/^timeout\s+\/t\s+\d+(?:\s+\/nobreak)?$/i.test(text)) return (seen.sleep = true);
    const inner = /^timeout\s+\d+(?:\.\d+)?[smhd]?\s+(\S[^]*)$/i.exec(text);
    return Boolean(inner) && harmlessCommand(inner[1], seen);
  }
  if (word === "sleep" || word === "start-sleep") seen.sleep = true;
  return HARMLESS.has(word);
}

function isShellPollLoop(cmd) {
  const bare = withoutQuotes(cmd, false)?.replace(SEQ_RE, "0").replace(MATH_VALUE_RE, "0").replace(MATH_STATEMENT_RE, MATH)
    .replace(/(?:&|[12])?>\s*\/dev\/null(?![\w./-])|[12]?>&[12](?!\w)/g, " ");
  if (bare == null || /[<>()]|\$\{(?!\w+\})/.test(bare)) return false;
  const parts = bare.split(/&&|\|\||[;\n|&]/).map((s) => s.trim()).filter(Boolean);
  const seen = { sleep: false }; let depth = 0;
  for (const [i, part] of parts.entries()) {
    for (let rest = part; rest;) {
      const word = /^\S+/.exec(rest)[0]; const after = rest.slice(word.length).trim();
      if (word === "for") { depth++; break; } // the rest is only a list of words
      if (word === "while" || word === "until") depth++;
      else if (word === "done" || word === "fi") { if (after) return false; if (word === "done") depth--; }
      else if (word === MATH) { if (after) return false; }
      else if (!/^(?:if|elif|then|else|do|!)$/.test(word) && !/^[A-Za-z_]\w*\+?=/.test(word)) { if (!harmlessCommand(rest, seen)) return false; break; }
      rest = after;
    }
    if (depth <= 0 && i < parts.length - 1) return false; // one loop, nothing behind it
  }
  return depth === 0 && seen.sleep;
}

function isPowerShellPollLoop(cmd) {
  if (/[\u2018-\u201f]/.test(cmd)) return false; // PowerShell takes these as quotes too
  const bare = withoutQuotes(cmd, true)?.replace(/[12*]?>\s*(?:\$null|\/dev\/null)(?![\w./-])|2>&1/gi, " ").replace(/\|\s*out-null\b/gi, " ");
  if (bare == null || /[<>&]/.test(bare)) return false;
  let depth = 0;
  for (let i = 0; i < bare.length; i++) {
    if (bare[i] === "{") depth++;
    else if (bare[i] === "}" && --depth <= 0 && i < bare.length - 1) return false; // one loop, nothing behind it
  }
  if (depth !== 0) return false;
  const seen = { sleep: false };
  const isValue = (s) => !s.replace(/\$[\w:]+|\u0001|\b\d+(?:\.\d+)?\b|-(?:lt|le|gt|ge|eq|ne|and|or|not|match|notmatch|like|notlike|contains)\b|[-+*/%=,\s]/gi, "");
  return bare.split(/[;\n|(){}]/).map((s) => s.trim()).filter(Boolean).every((s) => {
    if (/^(?:while|for|do|if|else)$/i.test(s) || isValue(s)) return true;
    const command = s.replace(/^\$[\w:]+\s*=\s*/, "");
    return !command.startsWith("[") && harmlessCommand(command, seen);
  }) && seen.sleep;
}

/** Is the whole command ONE loop that sleeps and otherwise only looks (grep, test, tail ...)? In doubt it is not. */
export function isPollLoop(cmd) {
  const s = String(cmd ?? "").replace(/\r\n?/g, "\n").trim();
  if (s.length > POLL_LOOP_MAX_CHARS || /[\u0000-\u0008]/.test(s)) return false;
  if (/^(?:for|while|until)\b[^]*\bdone$/.test(s)) return isShellPollLoop(s);
  return /^(?:(?:while|for)\s*\(|do\s*\{)[^]*\}$/i.test(s) && isPowerShellPollLoop(s);
}

export function isPassivePoll(name, params = {}) {
  const n = snake(name);
  if (n === "manage_task") return /^(?:status|list|get|output)$/i.test(plain(params?.Action ?? params?.action)); // agy: "kill" and "send_input" act
  const cmd = unwrapShell(commandOf(params));
  return PASSIVE_TOOL_RE.test(n) || SLEEP_COMMAND_RE.test(cmd) || isPollLoop(cmd);
}

/** What a command printed, without clocks and "running for 90 s" counters: those change while nothing happens. */
function fingerprint(output) {
  if (output == null) return ""; // an ACTIVE step carries no output yet: that is not a look at it
  const text = (typeof output === "string" ? output : JSON.stringify(output))
    .replace(/\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z?/g, "").replace(/\b\d{1,2}:\d\d(?::\d\d)?(?:\.\d+)?\b/g, "")
    .replace(/\b(?:elapsed|duration|uptime|waited|running[ _]for)\w*["']?\s*[:=]?\s*\d+(?:\.\d+)?/gi, "")
    .replace(/\b\d+(?:\.\d+)?\s*(?:milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/gi, "").replace(/\s+/g, " ").trim();
  return text ? crypto.createHash("sha1").update(text).digest("hex") : "";
}

/**
 * Grok Build: { type: "tool_call", toolCallId, kind, toolName, rawInput }, then { type: "tool_call_update", toolCallId, status }.
 * Cursor also says "tool_call", but keeps everything in ev.tool_call. A tool name nobody knows is judged by its kind.
 */
const isGrokTool = (ev) => ev.type === "tool_call_update" || (ev.type === "tool_call" && !ev.tool_call && Boolean(ev.toolCallId || ev.toolName || ev.kind));
const grokTool = (ev) => ({
  id: `grok${ev.toolCallId ?? ""}`, name: String((toolKind(ev.toolName) === "other" && ev.kind !== "other" && ev.kind) || ev.toolName || ev.kind || "tool"),
  params: ev.rawInput && typeof ev.rawInput === "object" ? ev.rawInput : {}, output: ev.rawOutput ?? ev.content ?? "",
  over: /^(?:completed|failed)$/.test(String(ev.status || "")), failed: ev.status === "failed",
});
/** agy: a step in one of these states is not over yet. */
const OPEN_STATE_RE = /^(?:|ACTIVE|PENDING|QUEUED|RUNNING|IN_PROGRESS)$/;

/**
 * Reads parsed CLI events and says what each means for the passive-poll streak: "poll" (a finished look at, or wait for,
 * a running command that brought nothing new), "progress" (another tool, new command output, a finished command, the
 * result) or null (text, thinking, Claude's stream_event deltas and pings, and the start of a look, whose answer may
 * still bring news: they neither count nor clear anything). It works on the raw events, before the parser merges
 * repeated steps for the UI.
 */
export function createPollClassifier() {
  const steps = new Map(); // agy step_index -> { state, out, key: the polled command of a passive step }
  const outputs = new Map(); // polled command -> fingerprints of everything it has printed so far
  const passiveCalls = new Map(); // Claude tool_use id -> polled command
  let lastTool = null;
  const keyOf = (name, p) => `${snake(name)}|${plain(p?.CommandId ?? p?.command_id ?? p?.TaskId ?? p?.bash_id ?? p?.task_id ?? p?.shell_id ?? p?.session_id ?? p?.id) || commandOf(p)}`;
  /** Did the polled command print something it never printed before? The first look is only the starting point. */
  const advanced = (key, output) => {
    const fp = fingerprint(output); const seen = outputs.get(key);
    if (!fp || seen?.has(fp)) return false;
    if (seen) seen.add(fp); else outputs.set(key, new Set([fp]));
    return Boolean(seen);
  };
  const noteTool = (name, params) => {
    const detail = safeCommand(commandOf(params)) || Object.entries(params || {}).find(([k, v]) => typeof v === "string" && v && FILE_KEYS.has(snake(k)))?.[1] || "";
    lastTool = `${name || "tool"}${detail ? `: ${detail}` : ""}`.replace(/\s+/g, " ").slice(0, 300);
  };
  const call = (name, params) => { if (isPassivePoll(name, params)) return "poll"; noteTool(name, params); return "progress"; };

  const agyStep = (su) => {
    const type = String(su.step_type || "");
    if (type !== "tool" && !/command|edit|write|patch/i.test(type)) return null;
    const name = su.tool_name || su.tool_info?.name || type; const params = su.tool_info?.parameters && typeof su.tool_info.parameters === "object" ? su.tool_info.parameters : {};
    const id = String(su.step_index ?? ""); const state = String(su.state || "").toUpperCase(); const output = su.tool_info?.output ?? su.output;
    const old = id ? steps.get(id) : null; const out = fingerprint(output);
    const key = old?.key ?? (isPassivePoll(name, params) ? keyOf(name, params) : undefined); // the end of a step may come without its parameters
    if (id) steps.set(id, { state, out: out || old?.out || "", key });
    if (key) {
      if (advanced(key, output)) return "progress";
      if (OPEN_STATE_RE.test(state)) return old && state === old.state ? "poll" : null; // just asked: its answer may bring news
      return state === old?.state ? null : "poll";
    }
    if (!old) return call(name, params);
    if (state !== old.state || (out && out !== old.out)) return "progress";
    return state === "DONE" ? null : "poll"; // the same command, still running, nothing new
  };
  const claudeBlocks = (ev) => {
    let sig = null;
    for (const b of ev.message.content) {
      if (b?.type === "tool_use") {
        if (call(b.name, b.input || {}) === "progress") sig = "progress"; // a poll counts when its answer is here
        else if (b.id) passiveCalls.set(b.id, keyOf(b.name, b.input));
      } else if (b?.type === "tool_result") {
        const key = passiveCalls.get(b.tool_use_id);
        if (!key || advanced(key, b.content)) sig = "progress"; else sig ||= "poll";
        passiveCalls.delete(b.tool_use_id);
      }
    }
    return sig;
  };
  const codexItem = (ev) => {
    const it = ev.item;
    if (!it.type || /^(?:agent_message|reasoning|todo_list|error)$/.test(it.type)) return null;
    const mcp = it.type === "mcp_tool_call"; const name = mcp ? it.tool : it.type; const over = ev.type === "item.completed";
    // only what the call itself says: the item's own id is new every time
    const params = mcp ? (it.arguments && typeof it.arguments === "object" ? it.arguments : {})
      : { command: it.command || "", path: Array.isArray(it.changes) ? it.changes.map((c) => c?.path).filter(Boolean).join(", ") : "" };
    const news = (key) => (mcp ? [[`${key}|progress`, it.progress], [`${key}|result`, it.result ? { content: it.result.content, structured: it.result.structured_content } : it.error]] : [[key, it.aggregated_output]])
      .map(([k, output]) => advanced(k, output)).includes(true);
    if (isPassivePoll(name, params)) return news(`${it.server || ""}/${keyOf(name, params)}`) ? "progress" : over ? "poll" : null;
    if (ev.type !== "item.updated") return call(name, params);
    return news(`item|${it.id}`) ? "progress" : null;
  };
  const grokStep = (ev) => {
    const t = grokTool(ev);
    if (ev.type === "tool_call") {
      if (call(t.name, t.params) === "progress") return "progress"; // a poll counts when its answer is here
      passiveCalls.set(t.id, keyOf(t.name, t.params));
      if (!t.over) return null;
    }
    const key = passiveCalls.get(t.id);
    if (!key) return t.over || fingerprint(t.output) ? "progress" : null;
    if (t.over) passiveCalls.delete(t.id);
    return advanced(key, t.output) ? "progress" : t.over ? "poll" : null;
  };
  return {
    lastTool: () => lastTool,
    classify(ev) {
      if (!ev || typeof ev !== "object") return null;
      if (ev.type === "stream_event") return null;
      if (isGrokTool(ev)) return grokStep(ev);
      if (ev.type === "result" || ev.event === "result" || ev.type === "turn.completed") return "progress";
      if (ev.event === "step_update" && ev.step_update && typeof ev.step_update === "object") return agyStep(ev.step_update);
      if ((ev.type === "assistant" || ev.type === "user") && Array.isArray(ev.message?.content)) return claudeBlocks(ev);
      if (ev.type === "system" && /^task_(?:started|progress|notification)$/.test(String(ev.subtype || ""))) return "progress"; // a background task or sub-agent moved
      if (/^item\.(?:started|updated|completed)$/.test(String(ev.type || "")) && ev.item && typeof ev.item === "object") return codexItem(ev);
      if (/^(?:exec_command_|patch_apply_|mcp_tool_call_)/.test(String(ev.msg?.type || ""))) return "progress"; // older Codex
      return null;
    },
  };
}

/** What a bee (or the next cycle) is told after a watchdog ended its run: why it ended, never a hang that nobody saw. */
export function hungRunFeedback(res, kept = "") {
  const last = String(res?.lastTool || "").replace(/\s+/g, " ").replace(/`/g, "'").trim().slice(0, 300);
  const why = String(res?.error || "it ran too long").replace(/\s+/g, " ");
  if (res?.stallKind === "deadline") return [
    `The previous attempt was stopped at a time limit, not because of an error: ${why.slice(0, 300)}.`,
    last ? `Its last tool call was: \`${last}\`.` : "",
    "First inspect the changes that attempt already made, keep what is good and go on from there.", kept,
    "Do the most important part first and split long work into shorter commands. If a command or loop never came back, find the cause before you run it again.",
  ].filter(Boolean).join(" ");
  if (res?.stallKind === "no_progress") return [
    `The previous attempt was stopped because it made no real progress: ${why.slice(0, 400)}.`,
    last ? `Its last tool call was: \`${last}\`. Do not repeat it unchanged.` : "",
    "First inspect the changes that attempt already made and keep what is good.", kept,
    "Then take a different, concrete step: edit a file, run a command that ends by itself, or look something up. Do not repeat the same check and do not only describe the work. If you are blocked, say exactly what is missing and end the run.",
  ].filter(Boolean).join(" ");
  return [
    `The previous attempt was stopped because a command or loop hung: ${why.slice(0, 200)}.`,
    last ? `Its last tool call was: \`${last}\`. Never run that again unchanged.` : "Never run the same command again unchanged.",
    "First inspect the changes that attempt already made and keep what is good.", kept,
    "Then find the cause: check the script or command for an infinite loop or a wait that never ends. Cap every loop with a max-iteration or elapsed-time counter that exits non-zero, and split long work into shorter commands.",
  ].filter(Boolean).join(" ");
}

// ---------------------------------------------------------------- what a bee really did (v2.12.2)
const EDIT_TOOL_RE = /^(?:(?:multi|notebook|apply|search)_)?(?:edit|write|patch|replace)$|^(?:write|create|edit|replace|update|delete|move|rename|insert|append|patch|multi_replace|str_replace|search_replace)_(?:\w+_)?(?:files?|content|text|notebook|editor|patch|cell)$|^(?:file_change|str_replace|search_replace|write_to_file|replace_file_content|multi_replace_file_content|delete)$/;
const COMMAND_TOOL_RE = /^(?:bash|shell|sh|power_shell|powershell|pwsh|terminal|exec|execute|command|cmd|command_execution|local_shell_call|run_terminal_cmd)$|^(?:run|exec|execute|shell)_(?:\w+_)?(?:command|cmd|shell|terminal|bash|script|tests?|code)$/;
const WEB_TOOL_RE = /^(?:web|url|google|browser|browse)(?:_|$)|^(?:search|read|view|open|fetch)_(?:the_)?(?:web|url|browser|web_?page|internet)(?:_|$)|^fetch$|_web_search$/;
const MEDIA_TOOL_RE = /^(?:generate|create|make|render|edit|gen|text_to|image_to)_(?:\w+_)?(?:images?|pictures?|videos?|audio|music|speech|sound|voice)$|^(?:image|video|audio|music|speech)_(?:gen|generate|generation|generation_call|edit|create)$|^(?:imagen|nano_banana|text_to_speech)$/;
const READ_TOOL_RE = /^(?:read|view|open|list|find|search|grep|rip_?grep|glob|ls|cat|get|codebase|semantic|file)(?:_|$)|_(?:search|read)$/;
/** Planning and housekeeping tools: a bee can call them forever without doing anything. */
const NO_WORK_RE = /^(?:todo_?\w*|update_plan|update_todos|think|thinking|reason|tool_search|task_boundary|notify_user|exit_plan_mode|enter_plan_mode|report_\w+|sleep|wait)$/;
const MEDIA_FILE_RE = /\.(?:png|jpe?g|webp|gif|bmp|tga|exr|svg|mp4|mov|webm|mkv|wav|mp3|ogg|flac|glb|gltf|fbx)$/i;
/** The local image generator of this app (server/local_image_cli.mjs) is a command, but what it makes is a picture. */
const MEDIA_COMMAND_RE = /(?:ROYALSWARM|HIVEMIND)_IMAGE_CLI|local_image_cli/;
/** A command that was only started in the background: its first answer is no result yet. */
const BACKGROUND_RE = /\b(?:running|started|moved|sent) (?:in|to) (?:the )?background\b|\bbackground (?:command|task) id\b|\brunning as (?:task|command)\b/i;
/** The name a CLI gives such a command: "running in background with ID: bash_1", "Background command ID: 7", "running as task 3". */
const taskIdOf = (said) => { const at = said.search(BACKGROUND_RE); const m = at < 0 ? null : /\bid\s*[:=]?\s*["'`]?([\w-]+)|\bas (?:task|command)\s+["'`#]?([\w-]+)/i.exec(said.slice(at, at + 300)); return m?.[1] || m?.[2] || ""; };
const OVER_RE = /<status>\s*(?:completed|failed|killed)|\bstatus["']?\s*[:=]\s*["']?(?:done|completed|failed|exited|killed|error)\b|\bexit(?:ed)?(?:\s+with)?(?:[ _]code)?\s*[:=]?\s*-?\d+/i;
/** A file of this size that is still being written counts as work in progress; a small edit is over in seconds anyway. */
const DRAFT_MIN_CHARS = 2000;
const SEEN_MAX = 20_000;
/** Streamed text is compared line by line; a longer line in pieces of this size. */
const SOFT_PIECE = 120;

/** "edit" | "command" | "web" | "media" | "read" | "poll" | "none" | "other" for one tool call. MCP names count by their last part. */
export function toolKind(name, params = {}) {
  const n = snake(String(name || "").split("__").pop());
  if (!n || NO_WORK_RE.test(n) && !commandOf(params)) return "none";
  if (isPassivePoll(name, params) || isPassivePoll(n, params)) return "poll";
  if (MEDIA_TOOL_RE.test(n)) return "media";
  if (EDIT_TOOL_RE.test(n)) return "edit";
  if (COMMAND_TOOL_RE.test(n)) return MEDIA_COMMAND_RE.test(commandOf(params)) ? "media" : "command";
  if (WEB_TOOL_RE.test(n)) return "web";
  return READ_TOOL_RE.test(n) ? "read" : "other";
}

const sha = (v) => crypto.createHash("sha1").update(typeof v === "string" ? v : JSON.stringify(v ?? null) || "").digest("hex");
const COUNTS = ["edits", "commandsRun", "advances", "webResearch", "mediaProduced", "filesRead", "otherSteps", "newLines", "repeats", "progressEvents"];
const many = (n, one, more = `${one}s`) => `${n} ${n === 1 ? one : more}`;

/**
 * v2.12.2 (WRK-24): counts what a bee really did, from the raw events of Claude, Codex, agy, Cursor and Grok Build. Only finished work
 * with something new in it counts: a changed file, a command or a search whose answer was not seen before, a picture, new
 * output of a running command. Text, thinking, plans, waiting, a step repeated with the same answer and a refused or failed
 * edit, read or search never count. A CLI without events (plain text) reports lines through observeText(); there a line it
 * never printed before is the only sign there is.
 * v1.1.1: thinker = true is for a run that only reads and thinks. New thinking and answer text then count too, but apart from
 * the work above (softEvents, softRepeats, thinkingTokens), in a set of their own, so a long answer never pushes an old read
 * out of memory. events says that anything at all arrived. Only hashes and counts are kept, never a thought.
 */
export function createActivityTracker({ thinker = false } = {}) {
  const n = Object.fromEntries(COUNTS.map((k) => [k, 0]));
  const seen = new Set();
  const open = new Map(); // call id -> { kind, key, name, params }
  const background = new Map(); // commands that were started and left running: task id (or call id) -> { named, key }
  const files = new Set();
  const editLog = []; // one entry per changed file, so a check can name the files since the last one
  let draft = null; // the tool input Claude is writing right now: { name, chars, id }
  let drafts = 0;
  let auto = 0;
  const fresh = (sig) => { if (seen.has(sig)) return false; if (seen.size >= SEEN_MAX) seen.clear(); seen.add(sig); return true; };
  const hit = (k, by = 1) => { n[k] += by; n.progressEvents++; };
  const softN = { softEvents: 0, softRepeats: 0, thinkingTokens: 0, events: 0 };
  const softSeen = new Set();
  const softFresh = (sig) => { if (softSeen.has(sig)) return false; if (softSeen.size >= SEEN_MAX) softSeen.clear(); softSeen.add(sig); return true; };
  const pathsOf = (params, name) => {
    if (Array.isArray(params?.changes)) return params.changes.map((c) => c?.path).filter((p) => typeof p === "string" && p);
    const p = Object.entries(params || {}).find(([k, v]) => typeof v === "string" && v && FILE_KEYS.has(snake(k)))?.[1];
    return [p ? plain(p) : String(name || "file")];
  };
  /** Digits differ between two equal failures (process ids, ports, line numbers), so they do not make a failure new. */
  const answer = (output, failed) => fingerprint(failed && output != null ? (typeof output === "string" ? output : JSON.stringify(output)).replace(/\d+/g, "#") : output);

  const begin = (id, name, params = {}) => {
    const kind = toolKind(name, params);
    const target = commandOf(params) || plain(params?.CommandId ?? params?.command_id ?? params?.TaskId ?? params?.bash_id ?? params?.task_id ?? params?.shell_id ?? "");
    const call = { kind, name, params, target, key: `${snake(name)}|${kind === "poll" ? target : sha(params)}` };
    open.set(id, call);
    return call;
  };
  /** New output of a command that still runs, or of one that is looked at. The first look is only the starting point. */
  const advance = (call, output) => {
    const fp = fingerprint(output);
    if (!fp) return;
    const first = fresh(`out|${call.key}`);
    if (fresh(`out|${call.key}|${fp}`) && !(first && call.kind === "poll")) hit("advances");
  };
  /** One background command is over. Only that one: the others still run. An id nobody knows can only mean a command that never told its own. */
  const taskOver = (...ids) => {
    const known = ids.map((x) => String(x ?? "")).find((x) => x && background.has(x));
    if (known) { background.delete(known); return; }
    const nameless = [...background].filter(([, b]) => !b.named);
    if (nameless.length === 1) background.delete(nameless[0][0]);
    else if (!ids.some(Boolean) && background.size === 1) background.clear();
  };
  const end = (id, output, failed = false) => {
    const call = open.get(id);
    if (!call) return;
    open.delete(id);
    const { kind, name, params, key } = call;
    const said = output == null ? "" : typeof output === "string" ? output : JSON.stringify(output);
    if (kind === "none") return;
    if (kind === "poll") { advance(call, output); if (OVER_RE.test(said)) taskOver(call.target); return; }
    if (kind === "command" && !failed && (params?.run_in_background === true || BACKGROUND_RE.test(said))) { const task = taskIdOf(said); background.set(task || id, { named: Boolean(task), key }); }
    if (failed && kind !== "command") { if (!fresh(`failed|${key}|${answer(output, failed)}`)) n.repeats++; return; } // a failed command may still have tested something; a refused edit changed nothing, and it never hides the good one after it
    if (!fresh(`done|${key}|${answer(output, failed)}`)) { n.repeats++; return; }
    if (kind === "edit") {
      const paths = pathsOf(params, name);
      for (const p of paths) { const norm = p.replace(/\\/g, "/").toLowerCase(); files.add(norm); editLog.push(norm); }
      if (paths.some((p) => MEDIA_FILE_RE.test(p))) n.mediaProduced++;
      hit("edits", paths.length || 1);
    } else hit({ command: "commandsRun", web: "webResearch", media: "mediaProduced", read: "filesRead", other: "otherSteps" }[kind]);
  };

  const claude = (ev) => {
    for (const b of ev.message.content) {
      if (b?.type === "tool_use") { draft = null; begin(b.id ?? `auto${++auto}`, b.name, b.input || {}); }
      else if (b?.type === "tool_result") end(b.tool_use_id, b.content ?? "", b.is_error === true);
    }
  };
  /** Claude streams the input of a tool call while it writes it: that is the file itself, not talk about it. */
  const stream = (e) => {
    if (e?.type === "content_block_start") draft = e.content_block?.type === "tool_use" && toolKind(e.content_block.name) === "edit" ? { id: ++drafts, chars: 0 } : null;
    else if (e?.type === "content_block_delta" && draft && typeof e.delta?.partial_json === "string") draft.chars += e.delta.partial_json.length;
  };
  const agy = (su) => {
    const type = String(su.step_type || "");
    if (type !== "tool" && !/command|edit|write|patch/i.test(type)) return;
    const id = `agy${su.step_index ?? `auto${++auto}`}`;
    const params = su.tool_info?.parameters && typeof su.tool_info.parameters === "object" ? su.tool_info.parameters : {};
    const state = String(su.state || "").toUpperCase(); const output = su.tool_info?.output ?? su.output;
    if (!open.has(id)) {
      if (seen.has(`over|${id}`)) return; // the end of a step is sometimes sent twice
      begin(id, su.tool_name || su.tool_info?.name || type, params);
    }
    const call = open.get(id);
    if (OPEN_STATE_RE.test(state)) { if (call.kind === "command" || call.kind === "poll") advance(call, output); return; }
    seen.add(`over|${id}`);
    end(id, output ?? su.tool_info?.error, state !== "DONE");
  };
  let codexRun = 0; // a resumed run counts its items from the start again
  const codex = (ev) => {
    const it = ev.item;
    if (!it.type || /^(?:agent_message|reasoning|todo_list|error)$/.test(it.type)) return;
    const mcp = it.type === "mcp_tool_call"; const id = `codex${it.id ?? ""}`;
    const params = mcp ? (it.arguments && typeof it.arguments === "object" ? it.arguments : {})
      : { ...(it.command ? { command: it.command } : {}), ...(Array.isArray(it.changes) ? { changes: it.changes } : {}), ...(it.query ? { query: it.query } : {}) };
    // An edit names its file, not its text, so two real edits of one file look the same: the number of the item tells them apart.
    const edit = it.type === "file_change" && it.id != null; const over = `codexedit|${codexRun}|${it.id}`;
    if (edit && ev.type === "item.completed" && seen.has(over)) return; // the same finished edit, sent twice
    if (!open.has(id) || ev.type === "item.completed") begin(id, mcp ? it.tool : it.type, params);
    const call = open.get(id);
    if (edit) { call.key += `|${codexRun}|${it.id}`; if (ev.type === "item.completed") seen.add(over); }
    if (ev.type === "item.completed") end(id, mcp ? it.result ?? it.error ?? "" : it.aggregated_output ?? "", it.status === "failed" || it.status === "declined" || Boolean(it.error) || Number(it.exit_code) > 0);
    else if (call.kind === "command" || call.kind === "poll") advance(call, it.aggregated_output);
  };
  /** Older Codex: exec_command_begin / _end, patch_apply_begin / _end, mcp_tool_call_begin / _end. */
  const codexLegacy = (m) => {
    const [, what, when] = /^(exec_command|patch_apply|mcp_tool_call)_(begin|end)$/.exec(String(m.type)) || [];
    if (!what) return;
    const id = `old${m.call_id ?? what}`;
    if (when === "begin") begin(id, what === "patch_apply" ? "apply_patch" : what === "exec_command" ? "exec_command" : m.invocation?.tool || "mcp", what === "patch_apply" ? { changes: Object.keys(m.changes || {}).map((path) => ({ path, change: m.changes[path] })) } : what === "exec_command" ? { command: Array.isArray(m.command) ? m.command.join(" ") : m.command || "" } : m.invocation?.arguments || {});
    else end(id, m.aggregated_output ?? m.stdout ?? m.result ?? "", m.success === false || Number(m.exit_code) > 0);
  };
  /** Cursor: { type: "tool_call", subtype: "started" | "completed", call_id, tool_call: { editToolCall: { args, result } } }. */
  const cursor = (ev) => {
    const [name, body] = Object.entries(ev.tool_call || {}).find(([, v]) => v && typeof v === "object") || [];
    if (!name) return;
    const id = `cur${ev.call_id ?? name}`;
    if (!open.has(id)) begin(id, body.name || name.replace(/ToolCall$/, ""), body.args && typeof body.args === "object" ? body.args : {});
    if (ev.subtype === "completed") end(id, body.result ?? "", Boolean(body.result?.error || body.result?.rejected || body.result?.failure));
  };
  /**
   * Grok Build runs several calls side by side, so a new call never ends the ones before it: only their own update does.
   * A Grok that sends no updates at all shows by its next thought, its text or the end that its calls are over.
   */
  const grokOpen = new Set(); let grokUpdates = false;
  const grokDone = (id, output = "", failed = false) => { grokOpen.delete(id); end(id, output, failed); };
  const grokMovedOn = () => { if (!grokUpdates) for (const id of [...grokOpen]) grokDone(id); };
  const grok = (ev) => {
    const t = grokTool(ev);
    if (ev.type === "tool_call") {
      if (!ev.toolCallId) t.id += `auto${++auto}`;
      begin(t.id, t.name, t.params); grokOpen.add(t.id);
    } else grokUpdates = true;
    const call = open.get(t.id);
    if (!call) return;
    if (t.over) grokDone(t.id, t.output, t.failed);
    else if (call.kind === "command" || call.kind === "poll") advance(call, t.output);
  };

  // ---- what a thinker thinks and writes (never called for a bee that works on files)
  /** One line or piece of text. repeats = false: this text may be the second copy of a stream, so an old line in it means nothing. */
  const softPiece = (text, repeats = true) => {
    const t = text.replace(/\s+/g, " ").trim();
    if (!t) return;
    if (softFresh(`text|${sha(t)}`)) softN.softEvents++; else if (repeats) softN.softRepeats++;
  };
  const softBuf = new Map(); // stream -> the text that has no line end yet
  /** Cuts at the same places however the text arrives, so a finished message is recognized after its own stream. */
  const softText = (key, chunk, { flush = false, repeats = true } = {}) => {
    let buf = (softBuf.get(key) || "") + chunk;
    for (;;) {
      const nl = buf.slice(0, SOFT_PIECE).indexOf("\n"); const cut = nl >= 0 ? nl + 1 : buf.length >= SOFT_PIECE ? SOFT_PIECE : 0;
      if (!cut) break;
      softPiece(buf.slice(0, cut), repeats); buf = buf.slice(cut);
    }
    if (flush) { softPiece(buf, repeats); buf = ""; }
    if (buf) softBuf.set(key, buf); else softBuf.delete(key);
  };
  const softWhole = (text, repeats = true) => { if (typeof text === "string" && text) softText("whole", text, { flush: true, repeats }); };
  let lastTokens = null;
  /** Claude hides the thinking text of some models (Fable): then this counter is the only sign of it. */
  const softTokens = (ev) => {
    const total = Number(ev.estimated_tokens); const given = ev.estimated_tokens_delta;
    const by = given != null ? Number(given) : Number.isFinite(total) && total !== lastTokens ? (total > (lastTokens ?? 0) ? total - (lastTokens ?? 0) : total) : 0;
    if (Number.isFinite(total)) lastTokens = total;
    if (!(Number.isFinite(by) && by > 0) || (ev.uuid && !softFresh(`uuid|${ev.uuid}`))) return;
    softN.thinkingTokens += by; softN.softEvents++;
  };
  const softClaude = (ev) => {
    for (const b of ev.message.content) {
      const text = b?.type === "text" ? b.text : b?.type === "thinking" ? b.thinking : null;
      if (text) softWhole(text, false);
      else if (b?.type === "thinking" && typeof b.signature === "string" && b.signature && softFresh(`signature|${sha(b.signature)}`)) softN.softEvents++;
    }
  };
  const softStream = (ev) => {
    const e = ev.event; const key = `stream|${ev.parent_tool_use_id || ""}|${e?.index ?? 0}`;
    if (e?.type === "content_block_start" || e?.type === "content_block_stop") { softText(key, "", { flush: true }); return; }
    const d = e?.type === "content_block_delta" ? e.delta : null;
    const text = { thinking_delta: d?.thinking, text_delta: d?.text, input_json_delta: d?.partial_json }[d?.type];
    if (typeof text === "string" && text) softText(key, text);
  };
  const softCodex = (it, done) => {
    if (it.type !== "reasoning" && it.type !== "agent_message") return;
    const text = typeof it.text === "string" ? it.text : Array.isArray(it.summary) ? it.summary.map((x) => (typeof x === "string" ? x : x?.text || "")).join("\n") : "";
    if (!text.trim()) { // reasoning often shows no text at all: then its number is the only sign, and only its end says that none came
      if (it.type === "reasoning" && done && it.id != null && softFresh(`bare|${codexRun}|${it.id}`)) softN.softEvents++;
      return;
    }
    // the same item comes again when it is updated or done; another item with the same text is a repetition, whatever its number
    softWhole(text, it.id == null || softFresh(`item|${codexRun}|${it.id}`));
  };
  const soft = (ev) => {
    softN.events++;
    if (ev.type === "system" && ev.subtype === "thinking_tokens") softTokens(ev);
    else if (ev.type === "stream_event") softStream(ev);
    else if (ev.type === "assistant" && Array.isArray(ev.message?.content)) softClaude(ev);
    else if (/^item\.(?:started|updated|completed)$/.test(String(ev.type || "")) && ev.item && typeof ev.item === "object") softCodex(ev.item, ev.type === "item.completed");
    else if (ev.msg?.type === "agent_reasoning") softWhole(ev.msg.text);
    else if (ev.msg?.type === "agent_message") softWhole(ev.msg.message);
    else if (ev.event === "step_update" && ev.step_update && typeof ev.step_update === "object") {
      const su = ev.step_update; const type = String(su.step_type || "");
      if (type === "tool" || !/^agent_response$|thought|think|reason/i.test(type)) return;
      const text = typeof su.text_delta === "string" ? su.text_delta : typeof su.text === "string" ? su.text : "";
      softText(`agy|${su.step_index ?? ""}`, text, { flush: !OPEN_STATE_RE.test(String(su.state || "").toUpperCase()) });
    } else if (ev.type === "thought" || ev.type === "text") { if (typeof ev.data === "string") softText(`grok|${ev.type}`, ev.data); }
    else if (ev.type === "tool_call" || ev.type === "end") for (const k of ["grok|thought", "grok|text"]) softText(k, "", { flush: true });
  };

  const snapshot = () => ({
    ...n, ...softN, filesEdited: files.size, editedPaths: [...files], editMark: editLog.length,
    commandOpen: background.size > 0 || [...open.values()].some((c) => c.kind === "command" || c.kind === "media" || (c.kind === "poll" && background.size > 0)),
    draftId: draft?.id || 0, draftChars: draft?.chars || 0,
  });
  return {
    thinker,
    /** Something arrived, whatever it was: the one sign that a thinker which shows no work is not simply silent. */
    noteOutput() { if (thinker) softN.events++; },
    observe(ev) {
      if (!ev || typeof ev !== "object") return;
      if (thinker) soft(ev);
      if (ev.type === "stream_event") stream(ev.event);
      else if ((ev.type === "assistant" || ev.type === "user") && Array.isArray(ev.message?.content)) claude(ev);
      else if (isGrokTool(ev)) grok(ev);
      else if (ev.type === "tool_call") cursor(ev);
      else if (grokOpen.size && (ev.type === "text" || ev.type === "thought" || ev.type === "end")) grokMovedOn();
      else if (ev.type === "system" && ev.subtype === "task_notification") { taskOver(ev.task_id, ev.tool_use_id); if (fresh(`task|${ev.task_id ?? sha(ev)}|${ev.status ?? ""}`)) hit("advances"); }
      else if (ev.event === "step_update" && ev.step_update && typeof ev.step_update === "object") agy(ev.step_update);
      else if (ev.type === "thread.started") codexRun++;
      else if (/^item\.(?:started|updated|completed)$/.test(String(ev.type || "")) && ev.item && typeof ev.item === "object") codex(ev);
      else if (ev.msg?.type) codexLegacy(ev.msg);
    },
    /** One line (or chunk) of a CLI or local model that has no events. */
    observeText(text) {
      if (thinker) {
        softN.events++;
        // a short or purely numeric answer is an answer too; in words, a counter alone makes no new line
        for (const line of String(text ?? "").split(/\r?\n/)) softPiece(line.replace(/[^\p{L}]/gu, "").length < 3 ? line : line.replace(/\d+/g, "#"));
        return;
      }
      for (const line of String(text ?? "").split(/\r?\n/)) {
        const t = line.replace(/\d+/g, "#").replace(/\s+/g, " ").trim();
        if (t.replace(/[^\p{L}]/gu, "").length < 3) continue;
        if (fresh(`line|${sha(t)}`)) hit("newLines"); else n.repeats++;
      }
    },
    /** Real work that no event shows, e.g. a picture this app renders for the bee. */
    noteExternal() { hit("advances"); },
    snapshot,
    diffSince(prev = null) {
      const now = snapshot(); const d = {};
      for (const k of COUNTS) d[k] = now[k] - (prev?.[k] || 0);
      d.editedPaths = [...new Set(editLog.slice(prev?.editMark || 0))];
      d.filesEdited = d.editedPaths.length;
      d.writing = now.draftChars >= DRAFT_MIN_CHARS && (now.draftId !== prev?.draftId || now.draftChars > prev.draftChars);
      d.commandOpen = now.commandOpen;
      d.madeRealProgress = d.progressEvents > 0 || d.writing;
      for (const k of Object.keys(softN)) d[k] = now[k] - (prev?.[k] || 0);
      d.summary = summarize(d);
      return d;
    },
  };
}

/** "edited 3 files, ran 4 commands"; "nothing new" when nothing counted. */
function summarize(d) {
  return [
    d.filesEdited && `edited ${many(d.filesEdited, "file")}`,
    d.writing && "is writing a large file",
    d.commandsRun && `ran ${many(d.commandsRun, "command")}`,
    d.advances && `got new results from running work ${many(d.advances, "time")}`,
    d.mediaProduced && `made ${many(d.mediaProduced, "picture or media file", "pictures or media files")}`,
    d.webResearch && `looked up ${many(d.webResearch, "web page or search", "web pages or searches")}`,
    d.filesRead && `read or searched files ${many(d.filesRead, "time")}`,
    d.otherSteps && `used other tools ${many(d.otherSteps, "time")}`,
    d.newLines && `wrote ${many(d.newLines, "new line")}`,
    d.thinkingTokens && `thought (+${many(d.thinkingTokens, "token")})`,
    d.softEvents && !d.thinkingTokens && `thought or wrote ${many(d.softEvents, "new line")}`,
  ].filter(Boolean).join(", ") || "nothing new";
}

/** This many checks in a row without real work end a run. */
export const STALLED_CHECKS = 2;
/** So often in a row a silent command may pass on "the PC is still busy with it" alone: an hour, like the silence watchdog. */
export const MAX_BUSY_CHECKS = 6;

/**
 * v2.12.2 (WRK-24): the regular look at a bee. check({ elapsedMs, busy }) compares the tracker with the last check and says
 * "active", "quiet" (first check without real work) or "stalled" (the second in a row), each with one plain sentence.
 * busy = the processes of the run use CPU or disk; that only helps while a command is really open. needsProbe() says when
 * that has to be measured at all. Pure: no timer and no process, so a test can play through hours at once.
 * v1.1.1: a thinker (createActivityTracker({ thinker: true })) gets thinkerMonitor() instead.
 */
export function createActivityMonitor({ tracker, lastTool = () => null } = {}) {
  if (tracker.thinker === true) return thinkerMonitor({ tracker, lastTool });
  let prev = tracker.snapshot(); let workedAt = 0; let empty = 0; let busyOnly = 0; let since = prev;
  return {
    needsProbe() { const d = tracker.diffSince(prev); return !d.madeRealProgress && d.commandOpen && busyOnly < MAX_BUSY_CHECKS; },
    total: () => { const d = tracker.diffSince(null); return d.madeRealProgress ? d.summary : ""; },
    check({ elapsedMs, busy = false } = {}) {
      const d = tracker.diffSince(prev); const at = formatRunDuration(elapsedMs);
      const out = (verdict, text, more = {}) => ({ verdict, active: verdict === "active", elapsedMs, summary: d.summary, madeRealProgress: d.madeRealProgress, text, ...more });
      prev = tracker.snapshot();
      if (d.madeRealProgress) {
        workedAt = elapsedMs; empty = 0; busyOnly = 0; since = prev;
        return out("active", `Activity check (${at}): active — ${d.summary}; continuing.`);
      }
      if (busy && d.commandOpen && busyOnly < MAX_BUSY_CHECKS) {
        busyOnly++; empty = 0;
        return out("active", `Activity check (${at}): active — a long command is still working on this PC; continuing.`);
      }
      if (++empty < STALLED_CHECKS) return out("quiet", `Activity check (${at}): no file changes, new command results or searches since the last check; it is stopped if the next check finds none either.`);
      const all = tracker.diffSince(since); const last = lastTool();
      const facts = ["0 file edits", "0 advancing commands", all.repeats && `${many(all.repeats, "repeated step")} with the same result`].filter(Boolean).join(", ");
      const error = `stalled: no real progress over ${formatRunDuration(elapsedMs - workedAt)} (${facts})${last ? `; last tool: ${String(last).slice(0, 160)}` : ""}`;
      return out("stalled", `Activity check (${at}): stopped — ${error.replace(/^stalled: /, "")}.`, { error });
    },
  };
}

/**
 * v1.1.1 (WRK-24): the look at a run that only reads and thinks. The first line that fits decides:
 * 1. new reads, searches or results, or a long command the PC is busy with: "active".
 * 2. new thinking or answer text, with fewer than THINKER_REPEAT_STEPS repeated tool steps in this look: "active".
 * 3. repeated steps or repeated text: "repeating". THINKER_SPIN_CHECKS of these without an active look between them end it.
 * 4. output without any work in it (pings, hooks, status lines): "waiting". An hour since the last active look ends it.
 * 5. nothing at all: "waiting". Between status lines it is part of that hour, so rare ones do not stretch it. A run that has
 *    been silent for more than THINKER_QUIET_CHECKS looks is never ended here, because the silence watchdog owns it.
 */
function thinkerMonitor({ tracker, lastTool }) {
  const NO_WORK_CHECKS = Math.round(THINKER_NO_WORK_SEC / THINKER_CHECK_SEC);
  // idle = looks since the last active one, whatever they saw; quiet = silent looks since the last status line (Infinity: none yet)
  let prev = tracker.snapshot(); let since = prev; let workedAt = 0; let spin = 0; let idle = 0; let quiet = Infinity; let busyOnly = 0;
  const thinksOn = (d) => d.softEvents > 0 && d.repeats < THINKER_REPEAT_STEPS;
  return {
    needsProbe() { const d = tracker.diffSince(prev); return !d.madeRealProgress && !thinksOn(d) && d.commandOpen && busyOnly < MAX_BUSY_CHECKS; },
    total: () => { const d = tracker.diffSince(null); return d.madeRealProgress || d.softEvents > 0 ? d.summary : ""; },
    check({ elapsedMs, busy = false } = {}) {
      const d = tracker.diffSince(prev); const at = formatRunDuration(elapsedMs);
      const out = (verdict, text, more = {}) => ({ verdict, active: verdict === "active", elapsedMs, summary: d.summary, madeRealProgress: d.madeRealProgress, text: `Activity check (${at}): ${text}`, ...more });
      const stop = (why) => {
        const last = lastTool(); const error = `stalled: ${why}${last ? `; last tool: ${String(last).slice(0, 160)}` : ""}`;
        return out("stalled", `stopped — ${error.replace(/^stalled: /, "")}.`, { error });
      };
      const works = () => { workedAt = elapsedMs; spin = 0; idle = 0; quiet = Infinity; since = prev; };
      prev = tracker.snapshot();
      if (d.madeRealProgress || thinksOn(d)) {
        works(); busyOnly = 0;
        return out("active", `active — ${d.summary}; continuing.`);
      }
      if (busy && d.commandOpen && busyOnly < MAX_BUSY_CHECKS) {
        works(); busyOnly++;
        return out("active", "active — a long command is still working on this PC; continuing.");
      }
      idle++;
      if (d.repeats > 0 || d.softRepeats > 0) {
        if (++spin < THINKER_SPIN_CHECKS) return out("repeating", `repeating the same steps or text, with no new reads or results (${spin} of ${THINKER_SPIN_CHECKS} such checks before it is stopped).`);
        const all = tracker.diffSince(since);
        const facts = [all.repeats && `${many(all.repeats, "repeated step")} with the same result`, all.softRepeats && `${many(all.softRepeats, "repeated line")} of text`].filter(Boolean).join(", ");
        return stop(`going in circles for ${formatRunDuration(elapsedMs - workedAt)} (${facts})`);
      }
      quiet = d.events > 0 ? 0 : quiet + 1;
      const overdue = idle >= NO_WORK_CHECKS || elapsedMs - workedAt >= THINKER_NO_WORK_SEC * 1000;
      if (overdue && quiet <= THINKER_QUIET_CHECKS) return stop(`no ${spin ? "new " : ""}thinking, reading or answer for ${formatRunDuration(elapsedMs - workedAt)}, only ${spin ? "repeated steps and " : ""}status messages`);
      if (d.events > 0) return out("waiting", "waiting — only status messages since the last check, no new thinking or reads yet.");
      return out("waiting", "waiting — no output since the last check; the silence limit decides how long that may last.");
    },
  };
}
