// v1.2.2 Context Window Meter & Auto-Compact. Zero dependencies, pure + deterministic (unit-tested in Node).
//
// Token counts are a fast char/4 ESTIMATE (no tokenizer): good enough for a usage meter and the auto-compact
// trigger, never used for billing. Fixed buckets (system tools, MCP tool schemas, the base system prompt) are
// conservative constants for what every CLI worker / the Queen carries on top of the thread itself.

/**
 * Auto-compact thresholds offered in the Context popover (Claude Code's own presets). "auto" resolves to the active
 * model's context window (modelContextLimit), falling back to AUTO_COMPACT_DEFAULT.
 */
export const AUTO_COMPACT_PRESETS = Object.freeze(["auto", 1_000_000, 500_000, 400_000, 300_000]);
export const AUTO_COMPACT_DEFAULT = 400_000;
/** v1.2.19: retired presets -> their replacement (a saved 200K threshold loads as 300K). */
export const LEGACY_AUTO_COMPACT = Object.freeze({ 200_000: 300_000 });
/**
 * v1.3.31: fresh (non-resumed) turns no longer cap pasted history to a fixed message count. History is packed newest
 * backward into the thread's Context budget (packHistory / historyBudgetTokens below) - the single source of truth
 * shared by the Queen / Fast Coordinator prompt, the Direct handoff prompt and the Context meter.
 */
/** Tokens always kept free for the model's reply. */
export const REPLY_RESERVE_TOKENS = 16_000;
/** Minimum headroom kept for the prompt frame (system tools + system prompt; a bigger real frame reserves more). */
export const FRAME_RESERVE_MIN_TOKENS = 10_500;
/** One history message may take at most this share of the history budget (a huge paste is middle-clipped). */
export const MAX_MESSAGE_SHARE = 0.25;
/** ...but a message is never clipped below this many tokens just because the budget is small. */
export const MIN_MESSAGE_CAP_TOKENS = 4_000;
/** v1.2.15: a [worker] line in a fresh session's history is clipped to this many chars (the review digest has it). */
export const HISTORY_WORKER_CHARS = 600;

/** Built-in CLI tool definitions (Read / Edit / Bash / Grep ...) carried by every run. */
export const SYSTEM_TOOLS_TOKENS = 8_000;
/** Base Queen Bee system prompt (format contract + delegation rules + provider table). */
export const SYSTEM_PROMPT_TOKENS = 2_800; // v2.10.0: +150 for the app index (APP_INDEX_MAX_BYTES in app_actions.mjs); v1.2.0: +150 for contextTokens and PROJECT_MEMORY
/** Average tool-schema cost of one enabled MCP server. */
export const MCP_TOKENS_PER_SERVER = 1_500;
/** Per-message framing overhead (role markers, separators). */
export const MESSAGE_OVERHEAD_TOKENS = 4;

/** Deterministic fast token estimate: ceil(chars / 4). */
export function estimateTokens(text) { return Math.ceil(String(text || "").length / 4); }

// ==== v1.2.0 (CTX-11): what every model can hold — the only table, read by the server and sent to the web UI ====
/** Claude models that reported a 1M window (claude.exe 2.1.358). */
const CLAUDE_1M_RE = /^claude-(?:(?:opus|sonnet)-5[-.][56]|fable-5[-.]2)(?:$|[-[])/i;
const CODEX_500K_RE = /^gpt-6[.][12]-sol|^gpt-6[.]1-terra/i;
const CLAUDE_OPTIONS = [100_000, 200_000, 300_000, 400_000, 500_000, 750_000, 1_000_000];
const CODEX_OPTIONS = [32_000, 64_000, 128_000, 272_000, 400_000, 500_000, 872_000];
const GEMINI_OPTIONS = [100_000, 200_000, 300_000, 400_000, 500_000, 750_000, 960_000];
/** Codex keeps 5% of the configured window for itself. A window it REPORTS has that taken off already. */
export const CODEX_USABLE_SHARE = 0.95;
/** A picked number is compacted from this share of it on. */
export const PICK_COMPACT_SHARE = 0.85;
/** What an Ollama model starts with while its loaded size is unknown. */
export const OLLAMA_DEFAULT_TOKENS = 32_768;
const whole = (v) => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : 0);
const RUNNER_OF = Object.freeze({ claude: "claude", fable: "claude", codex: "codex", gemini: "agy", gclaude: "agy", ollama: "local", lmstudio: "local", local: "local" });

/** Which CLI runs this seat. Without a seat, the model's own name decides. */
function runnerOf({ providerId = null, runner = null, model = null } = {}) {
  const pid = String(providerId || "").toLowerCase();
  if (runner) return String(runner).toLowerCase();
  if (RUNNER_OF[pid]) return RUNNER_OF[pid];
  if (pid) return pid;
  const m = String(model || "");
  return /^gemini-/i.test(m) ? "agy" : /^claude/i.test(m) ? "claude" : /^gpt-[56]/i.test(m) ? "codex" : "";
}
/** The name one saved number is stored under: "<runner>:<model>". */
export const contextModelKey = (hint = {}) => `${runnerOf(hint || {}) || "unknown"}:${String(hint?.model || hint?.providerId || "default")}`;

/**
 * What the model of `hint` can hold: { configured, usable, max, min, defaultTokens, options, knob, proven }.
 *  configured = the number a CLI is started with by default, usable = what of it a chat can fill
 *  knob = how the number reaches the model: "autocompact" (Claude), "model_context_window" (Codex), "num_ctx" (Ollama), "rsds" (this app
 *  alone keeps it), null = read only
 * hint: { providerId, runner, model, localKind, localContextLength (loaded now), localMaxLength (the model's own), reported: { tokens, usable } }
 */
export function modelCaps(hint = {}) {
  const h = hint || {}; const m = String(h.model || ""); const pid = String(h.providerId || "").toLowerCase();
  const loaded = whole(Math.round(Number(h.localContextLength) || 0)); const localMax = whole(Math.round(Number(h.localMaxLength) || 0));
  const caps = (options, defaultTokens, max, knob, { min = options[0] || defaultTokens, proven = true, usable = defaultTokens } = {}) =>
    Object.freeze({ configured: defaultTokens, usable, max, min, defaultTokens, options: Object.freeze(options.filter((n) => n <= max)), knob, proven });
  const runner = runnerOf(h);
  if (pid === "ollama" || h.localKind === "ollama") {
    const max = Math.max(localMax, loaded);
    if (!max) return caps([], AUTO_COMPACT_DEFAULT, AUTO_COMPACT_DEFAULT, null, { proven: false });
    const options = []; for (let n = 2048; n <= max; n *= 2) options.push(n);
    return caps(options, loaded || Math.min(max, OLLAMA_DEFAULT_TOKENS), max, "num_ctx", { min: Math.min(2048, max) });
  }
  if (loaded) return caps([], loaded, loaded, null);
  if (runner === "agy" && (pid === "gemini" || /^gemini-/i.test(m))) return caps(GEMINI_OPTIONS, 960_000, 960_000, "rsds");
  if (runner === "agy" && (pid === "gclaude" || /^claude/i.test(m))) return caps(CLAUDE_OPTIONS, 400_000, 400_000, "rsds", { proven: false });
  if (runner === "claude") {
    const seen = h.reported && h.reported.usable !== true ? whole(h.reported.tokens) : 0; // Claude reports the model's own window, whatever was asked for
    const max = seen || (/haiku/i.test(m) ? 200_000 : !m || CLAUDE_1M_RE.test(m) ? 1_000_000 : 400_000);
    return caps(CLAUDE_OPTIONS, Math.min(400_000, max), max, "autocompact", { min: Math.min(100_000, max), proven: Boolean(seen) || !m || CLAUDE_1M_RE.test(m) || /haiku/i.test(m) });
  }
  if (runner === "codex") {
    const six = !m || /^gpt-6/i.test(m); const def = CODEX_500K_RE.test(m) ? 500_000 : 272_000;
    return caps(CODEX_OPTIONS, def, six ? 872_000 : 272_000, "model_context_window", { proven: six, usable: Math.floor(def * CODEX_USABLE_SHARE) });
  }
  return caps([], AUTO_COMPACT_DEFAULT, AUTO_COMPACT_DEFAULT, null, { proven: false });
}

/**
 * THE resolver of a chat's numbers. picked = the user's saved number for this model (it wins), autoCompactAt = the old setting for all models.
 * -> { caps, saved, configured, usable, compactAt, clamped, measured }; `saved` is never changed, only what is used is kept inside the model's range.
 * A window Codex reported for another choice than the current one does not count.
 */
export function resolveContext({ hint = null, picked = null, autoCompactAt = "auto" } = {}) {
  const caps = modelCaps(hint || {}); const saved = whole(picked) || null; const settable = caps.knob !== null;
  let old = 0;
  if (!saved && autoCompactAt !== "auto" && autoCompactAt != null) { try { old = whole(normalizeAutoCompact(autoCompactAt)); } catch { old = 0; } }
  const configured = settable && saved ? Math.min(caps.max, Math.max(caps.min, saved)) : old ? (caps.proven ? Math.min(caps.max, old) : old) : caps.defaultTokens;
  const codex = caps.knob === "model_context_window"; const rep = whole(hint?.reported?.tokens);
  let usable = codex ? Math.floor(configured * CODEX_USABLE_SHARE) : configured;
  let measured = false;
  if (rep && codex && hint.reported.usable === true) {
    const other = rep !== usable && caps.options.some((n) => Math.floor(n * CODEX_USABLE_SHARE) === rep);
    if (!other) { usable = rep; measured = true; }
  } else if (rep && caps.knob === "autocompact") { usable = Math.min(usable, rep); measured = true; }
  const compactAt = (settable && saved) || codex ? Math.min(usable, Math.floor(configured * PICK_COMPACT_SHARE)) : usable;
  return { caps, saved, configured, usable, compactAt, clamped: Boolean(saved && settable && saved !== configured), measured };
}

/** The window a chat with this model can fill when nobody picked a number. */
export function modelContextLimit(hint = {}) { return resolveContext({ hint: hint || {} }).usable; }

/** The text of one choice: a number and nothing else. Ollama's sizes are powers of two and use 1K = 1,024. */
export const optionLabel = (n) => (n >= 1024 && Number.isInteger(Math.log2(n)) ? (n >= 1_048_576 ? `${n / 1_048_576}M` : `${n / 1024}K`) : fmtTokens(n));

/** Most bytes one prompt may take on a small window: 60% of it at 4 bytes per token, the rest is for tools and the answer. */
export const windowPromptBytes = (usable) => (whole(usable) ? Math.floor(usable * 0.6) * 4 : Infinity);

/**
 * The number ONE run is started with. asked = `contextTokens` of a task: never above the model's maximum or the number the user saved for it.
 * -> { asked, used, usable, knob, sent }; sent = false when this seat has no way to be told.
 */
export function runContext({ hint = null, picked = null, asked = null, autoCompactAt = "auto" } = {}) {
  const base = resolveContext({ hint, picked, autoCompactAt }); const want = whole(asked) || null; const { caps } = base;
  const used = want && caps.knob ? Math.max(caps.min, Math.min(want, base.saved ? base.configured : caps.max)) : base.configured;
  const same = used === base.configured;
  return { asked: want, used, usable: same ? base.usable : resolveContext({ hint: { ...(hint || {}), reported: null }, picked: used }).usable, knob: caps.knob, sent: caps.knob !== null && caps.knob !== "rsds" && (caps.proven || Boolean(want || base.saved)) };
}

/** v1.2.19: short label of the model's window for the Context popover: "400K", "1M · Gemini 4", "32K · local". */
export function modelContextLabel(hint = {}) {
  const n = modelContextLimit(hint || {});
  const local = Number(hint?.localContextLength) > 0;
  const gemini = !local && (String(hint?.providerId || "").toLowerCase() === "gemini" || /^gemini-4/i.test(String(hint?.model || "")));
  return `${fmtTokens(n)}${local ? " · local" : gemini ? " · Gemini 4" : ""}`;
}

/** "auto" / number -> concrete token limit ("auto" = the model's window). Unknown values fall back to the default. */
export function resolveAutoCompact(value, modelHint = null) {
  if (value === "auto" || value == null) return modelHint ? modelContextLimit(modelHint) : AUTO_COMPACT_DEFAULT;
  const n = Number(value);
  if (LEGACY_AUTO_COMPACT[n]) return LEGACY_AUTO_COMPACT[n];
  return AUTO_COMPACT_PRESETS.includes(n) ? n : AUTO_COMPACT_DEFAULT;
}

/** Validate an autoCompactAt setting. Returns the clean value (legacy 200K -> 300K) or throws. */
export function normalizeAutoCompact(value) {
  if (value === "auto") return "auto";
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n === "number" && LEGACY_AUTO_COMPACT[n]) return LEGACY_AUTO_COMPACT[n];
  if (typeof n === "number" && AUTO_COMPACT_PRESETS.includes(n)) return n;
  throw new Error(`autoCompactAt must be one of ${AUTO_COMPACT_PRESETS.join(", ")}`);
}

/** Compact label: 1M, 500K, 42.5K, 900. */
export function fmtTokens(n) {
  const v = Math.max(0, Number(n) || 0);
  if (v >= 1_000_000) return `${+(v / 1_000_000).toFixed(v % 1_000_000 ? 1 : 0)}M`;
  if (v >= 1_000) return `${+(v / 1_000).toFixed(v >= 100_000 || v % 1_000 === 0 ? 0 : 1)}K`;
  return String(Math.round(v));
}

export const presetLabel = (value) => (value === "auto" ? "Auto" : fmtTokens(value));

const enabledOnly = (list) => (Array.isArray(list) ? list.filter((x) => x && x.enabled !== false) : []);

/** Who wrote this reply of the chat itself: { direct, providerId, model }. null = no such reply (the user, a notice, a worker). */
function seatOf(m) {
  const direct = m?.meta?.direct === true;
  if (m?.role !== "queen" && !(direct && ["worker", "direct"].includes(m?.role))) return null;
  return { direct, providerId: m.meta?.providerId || null, model: (direct && m.meta?.model) || null };
}
/** Only what is known on both sides can differ. */
const sameSeat = (a, b) => !a || !b || (a.direct === b.direct && ["providerId", "model"].every((k) => !a[k] || !b[k] || a[k] === b[k]));

const tok = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
/**
 * v1.2.5 / v2.1.7 real usage totals from messages carrying msg.usage (Claude Code / Codex JSON streams).
 * `windowTokens` = the newest measured chat-session turn's real window plus the clipped estimate of messages after it:
 *  - Worker messages (`role === "worker"`) run in separate throwaway sessions and NEVER enter the chat's window, so
 *    they contribute to thread cost/totals only — never `lastTurnTokens` or `windowTokens`.
 *  - Messages from before the newest compaction summary (`at <= compactedAt`) belong to the cleared pre-compaction
 *    session, so their stale window is ignored once compacted.
 *  - Multi-step cumulative totals (`usage.cumulative === true` without `usage.contextTokens`, e.g. Codex multi-tool
 *    `turn.completed`) are never treated as a single-call window (prevents false 963K -> 400K auto-compaction).
 *  - v1.1.1 (CTX-07): a reply with `meta.sessionRotated` ended its CLI session, so its window and every older one are gone.
 *  - v1.1.7: the window belongs to ONE CLI session. A later reply of another seat or model, or a reply that had to start a new session,
 *    ends it, and so does `next` (the seat the next message goes to: { direct, providerId, model }) when it is another one.
 */
export function realUsage(messages, { next = null } = {}) {
  const msgs = Array.isArray(messages) ? messages : [];
  const start = historyStart(msgs);
  const compactedAt = msgs[start]?.meta?.compacted ? (Number(msgs[start].meta.compactedAt) || 0) : 0;
  const rotatedAt = msgs.findLastIndex((m) => m?.meta?.sessionRotated);
  let last = -1; let turns = 0; let inputTokens = 0; let outputTokens = 0; let cacheReadTokens = 0; let cacheWriteTokens = 0; let costUsd = 0; let costKnown = false;
  msgs.forEach((m, i) => {
    const u = m?.usage;
    if (!u || typeof u !== "object") return;
    const sum = tok(u.inputTokens) + tok(u.cacheReadTokens) + tok(u.cacheWriteTokens) + tok(u.outputTokens);
    if (!sum && !Number.isFinite(Number(u.costUsd))) return;
    turns++; inputTokens += tok(u.inputTokens); outputTokens += tok(u.outputTokens); cacheReadTokens += tok(u.cacheReadTokens); cacheWriteTokens += tok(u.cacheWriteTokens);
    if (Number.isFinite(Number(u.costUsd)) && u.costUsd != null) { costUsd += Number(u.costUsd); costKnown = true; }
    // Only chat-session replies (never throwaway Hive worker runs — Direct model replies carry meta.direct: true —
    // never pre-compaction turns, and never un-windowed cumulative sums)
    if (!sum) return;
    if (m?.role === "worker" && !m?.meta?.direct) return;
    if (i < start || i <= rotatedAt) return;
    if (compactedAt > 0 && Number(m?.at) > 0 && Number(m.at) <= compactedAt) return;
    if (u.cumulative && !tok(u.contextTokens)) return;
    last = i;
  });
  if (!turns) return null;
  if (last >= 0) {
    const from = seatOf(msgs[last]);
    if ((next && !sameSeat(from, next)) || msgs.slice(last + 1).some((m) => { const s = seatOf(m); return s && (m.meta?.cliSession?.resumed === false || !sameSeat(from, s)); })) last = -1;
  }
  const lu = last >= 0 ? msgs[last].usage : null;
  // v1.2.13: usage totals of a turn with tool use are summed over all its model calls (several times the real
  // window), so the last call's own window (usage.contextTokens) is used whenever the CLI stream carried it.
  const lastTurnTokens = lu ? (tok(lu.contextTokens) || tok(lu.inputTokens) + tok(lu.cacheReadTokens) + tok(lu.cacheWriteTokens) + tok(lu.outputTokens)) : 0;
  const after = last >= 0 ? msgs.slice(last + 1).reduce((s, m) => s + estimateTokens(queenHistoryLine(m)) + MESSAGE_OVERHEAD_TOKENS, 0) : 0;
  return { turns, lastTurnTokens, windowTokens: last >= 0 ? lastTurnTokens + after : null, ...(tok(lu?.contextWindow) ? { contextWindow: tok(lu.contextWindow), windowIsUsable: lu.windowIsUsable === true } : {}), inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd: costKnown ? Math.round(costUsd * 1e6) / 1e6 : null };
}

/** The saved numbers + the thread's model -> the concrete Context limit in tokens (the meter's limitTokens). */
export const contextLimitTokens = ({ autoCompactAt = "auto", modelHint = null, picked = null } = {}) => resolveContext({ hint: modelHint, picked, autoCompactAt }).usable;

/** v1.1.1 (CTX-07): a Queen session this full is not resumed again... */
export const QUEEN_SESSION_CEILING_TOKENS = 160_000;
/** ...or, on a smaller window, from this share of it on... */
export const QUEEN_SESSION_CEILING_SHARE = 0.65;
/** ...as long as a fresh session would be at least this much smaller. */
export const QUEEN_SESSION_MIN_SHED_TOKENS = 40_000;
/** The size in tokens at which a Queen session is given up. An unknown window counts as a big one. Only a number the user picked lifts it. */
export function queenSessionCeiling(limitTokens, pickedTokens = null) {
  if (whole(pickedTokens)) return Math.floor(whole(pickedTokens) * PICK_COMPACT_SHARE);
  return Number(limitTokens) > 0 ? Math.min(QUEEN_SESSION_CEILING_TOKENS, Math.floor(Number(limitTokens) * QUEEN_SESSION_CEILING_SHARE)) : QUEEN_SESSION_CEILING_TOKENS;
}
/**
 * freshTokens = what the first prompt of a fresh session would take (0 = unknown). A chat that is big by itself is never rotated in a circle.
 * transcriptRead (CTX-08): a raw CLI transcript went into the session, so it is given up at any size.
 */
export function queenSessionOverCeiling({ windowTokens, limitTokens, freshTokens = 0, pickedTokens = null, transcriptRead = false }) {
  if (transcriptRead === true) return true;
  const ceiling = queenSessionCeiling(limitTokens, pickedTokens);
  return windowTokens >= ceiling && (freshTokens <= 0 || windowTokens - freshTokens >= Math.min(QUEEN_SESSION_MIN_SHED_TOKENS, Math.floor(ceiling / 4)));
}

/** History budget = Context limit - max(real prompt frame, FRAME_RESERVE_MIN_TOKENS) - REPLY_RESERVE_TOKENS (>= 0). */
export function historyBudgetTokens(limitTokens, frameTokens = 0) {
  const frame = Math.max(FRAME_RESERVE_MIN_TOKENS, Math.ceil(Number(frameTokens) || 0));
  return Math.max(0, Math.floor(Number(limitTokens) || 0) - frame - REPLY_RESERVE_TOKENS);
}

/** Largest single-message cost (tokens) inside a history budget. */
export const messageCapTokens = (budgetTokens) => Math.min(Math.max(0, Math.floor(budgetTokens)), Math.max(MIN_MESSAGE_CAP_TOKENS, Math.floor(budgetTokens * MAX_MESSAGE_SHARE)));

/**
 * v1.3.35: String#slice that never splits a UTF-16 surrogate pair (an emoji cut in half turns into U+FFFD on the
 * wire). A boundary that falls between a high and a low surrogate moves INWARD (the half pair is dropped), so the
 * result is never longer than the plain slice. Same argument rules as String#slice (negative = from the end).
 */
export function safeSlice(str, start = 0, end = undefined) {
  const t = String(str ?? "");
  const len = t.length;
  const norm = (v, dflt) => {
    if (v === undefined) return dflt;
    const n = Math.trunc(Number(v) || 0);
    return n < 0 ? Math.max(0, len + n) : Math.min(n, len);
  };
  let a = norm(start, 0); let b = norm(end, len);
  if (b <= a) return "";
  const splits = (i) => i > 0 && i < len && /[\uD800-\uDBFF]/.test(t[i - 1]) && /[\uDC00-\uDFFF]/.test(t[i]);
  if (splits(a)) a++;
  if (splits(b)) b--;
  return b > a ? t.slice(a, b) : "";
}

const CLIP_MARK = (n) => `\n…[${n.toLocaleString("en-US")} chars clipped to fit the Context budget]…\n`;
/** Keep the head and tail of `text` so the result is at most `maxChars` long (unchanged when it already fits). */
export function clipMiddle(text, maxChars) {
  const t = String(text || ""); const max = Math.max(0, Math.floor(maxChars));
  if (t.length <= max) return t;
  const mark = CLIP_MARK(t.length - max);
  if (max <= mark.length + 2) return safeSlice(t, 0, max);
  const keep = max - mark.length; const head = Math.ceil(keep * 0.6);
  return `${safeSlice(t, 0, head)}${mark}${safeSlice(t, t.length - (keep - head))}`;
}

const utf8Len = (s) => Buffer.byteLength(s, "utf8");
/** Longest prefix of `t` (surrogate-safe) whose UTF-8 size is <= maxBytes. */
function prefixWithinBytes(t, maxBytes) {
  if (maxBytes <= 0) return "";
  if (utf8Len(t) <= maxBytes) return t;
  let lo = 0; let hi = Math.min(t.length, maxBytes);
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (utf8Len(safeSlice(t, 0, mid)) <= maxBytes) lo = mid; else hi = mid - 1; }
  return safeSlice(t, 0, lo);
}
/** Longest suffix of `t` (surrogate-safe) whose UTF-8 size is <= maxBytes. */
function suffixWithinBytes(t, maxBytes) {
  if (maxBytes <= 0) return "";
  if (utf8Len(t) <= maxBytes) return t;
  let lo = 0; let hi = Math.min(t.length, maxBytes);
  while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (utf8Len(safeSlice(t, t.length - mid)) <= maxBytes) lo = mid; else hi = mid - 1; }
  return lo ? safeSlice(t, t.length - lo) : "";
}

const BYTE_CLIP_MARK = (n) => `\n…[${n.toLocaleString("en-US")} bytes clipped to fit this CLI's prompt size limit]…\n`;
/**
 * v1.3.35: byte-aware clipMiddle. Keeps `headShare` of the budget from the start and the rest from the end, so the
 * UTF-8 size of the result is <= maxBytes (never splitting a character). Unchanged when it already fits.
 */
export function clipMiddleBytes(text, maxBytes, { headShare = 0.6 } = {}) {
  const t = String(text ?? ""); const max = Math.max(0, Math.floor(Number(maxBytes) || 0));
  const total = utf8Len(t);
  if (total <= max) return t;
  const mark = BYTE_CLIP_MARK(total - max);
  const markBytes = utf8Len(mark);
  if (max <= markBytes + 8) return prefixWithinBytes(t, max);
  const keep = max - markBytes;
  const share = Math.min(1, Math.max(0, Number(headShare) || 0));
  const head = prefixWithinBytes(t, Math.floor(keep * share));
  const tail = suffixWithinBytes(t, keep - utf8Len(head));
  return `${head}${mark}${tail}`;
}

/**
 * v1.3.35 HARD prompt byte cap. `head` = the context frame (rules, skills, board, history), `tail` = what must reach
 * the model intact at the very end (the user's new message / review digest + format instructions). When the whole
 * prompt is over `maxBytes`, the MIDDLE of the frame is clipped first (its opening header and its newest end stay);
 * only a tail that alone cannot fit is middle-clipped itself (keeping its start and its trailing instructions).
 * The UTF-8 size of the result is always <= maxBytes. Infinity / non-finite maxBytes returns the plain join.
 */
export function fitPromptBytes(head, tail, maxBytes, sep = "\n\n") {
  const h = String(head ?? ""); const tl = String(tail ?? ""); const s = String(sep ?? "");
  const joined = `${h}${s}${tl}`;
  if (!Number.isFinite(maxBytes)) return joined;
  const max = Math.max(0, Math.floor(maxBytes));
  if (utf8Len(joined) <= max) return joined;
  const sepBytes = utf8Len(s);
  // the frame keeps at least a small header (protocol + format) when it can; the rest of the budget goes to the tail
  // v2.12.0 (CTX-05): a pinned Fresh Start note at the start of the frame is never cut, however long the new message is
  const pin = Math.min(pinnedBytes(h), Math.floor(max * 0.5));
  const headMin = Math.min(utf8Len(h), Math.max(pin ? pin + 256 : 0, Math.min(4096, Math.floor(max * 0.15))));
  let t2 = tl;
  if (utf8Len(t2) > max - sepBytes - headMin) t2 = clipMiddleBytes(t2, Math.max(0, max - sepBytes - headMin), { headShare: 0.3 });
  const room = Math.max(0, max - sepBytes - utf8Len(t2));
  const h2 = clipMiddleBytes(h, room, { headShare: pin ? Math.max(0.4, (pin + 128) / Math.max(1, room)) : 0.4 });
  const out = `${h2}${s}${t2}`;
  return utf8Len(out) <= max ? out : clipMiddleBytes(out, max, { headShare: 0.2 });
}

// ==== Fresh Start note — pinned in every new prompt, never part of the history (v2.12.0, CTX-05) ====
/** Last line of the pinned section. fitPromptBytes() never cuts the head of a prompt before this line. */
export const FRESH_NOTE_END = "(End of the Fresh Start note.)";
/** v1.2.0 (CTX-13): first and last line of the project notepad (project_memory.mjs). It stands in front of the Fresh Start note. */
export const MEMORY_HEAD = "## Project notepad";
export const MEMORY_END = "(End of the project notepad.)";
const FRESH_NOTE_HEAD = "## Fresh Start note (the user approved it; it replaces the older messages of this chat)";
/** Most bytes the start of a prompt can claim for the pinned note: the 6 KB note plus the few lines above it (project, extra folders). */
const PIN_MAX_BYTES = 24 * 1024;
/** The note this chat goes on from, or "". The newest one wins; a later compaction carries it along in meta.freshNote. */
export function pinnedFreshNote(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) if (typeof list[i]?.meta?.freshNote === "string" && list[i].meta.freshNote.trim()) return list[i].meta.freshNote;
  return "";
}
/** Prompt lines of the pinned note ([] without one). The meter counts exactly these lines. The end line stands only at its end. */
export function freshNoteLines(messages) {
  const note = pinnedFreshNote(messages).replaceAll(FRESH_NOTE_END, "");
  return note ? ["", FRESH_NOTE_HEAD, note, FRESH_NOTE_END] : [];
}
/**
 * Bytes at the start of a prompt head that must survive every cut. The section starts at its own heading and the note cannot hold the
 * end line, so the first end line after the heading is the real one. One in the history or in a rules file counts for nothing.
 * v1.2.0 (CTX-13): the project notepad counts the same way, but only as the first section of the prompt. When both do not fit, the notepad still does.
 */
function pinnedBytes(head) {
  const upTo = (at, end) => (at < 0 ? 0 : utf8Len(head.slice(0, at + end.length)));
  const from = head.indexOf(`\n${FRESH_NOTE_HEAD}\n`);
  const note = upTo(from < 0 ? -1 : head.indexOf(FRESH_NOTE_END, from), FRESH_NOTE_END);
  const mem = head.indexOf(`\n${MEMORY_HEAD}\n`);
  const pad = upTo(mem < 0 || mem !== head.indexOf("\n## ") ? -1 : head.indexOf(`\n${MEMORY_END}`, mem), `\n${MEMORY_END}`);
  return Math.max(0, ...[note, pad].filter((n) => n <= PIN_MAX_BYTES));
}
/** The note itself is pinned above the history, so its message only leaves a pointer there. */
const historyText = (m) => (m?.meta?.freshHandoff === true && m.meta.freshNote ? "Fresh Start: older messages were replaced by the Fresh Start note above." : String(m?.text ?? ""));

const flat = (v, max) => safeSlice(String(v || "").replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim(), 0, max);
/** v1.3.0 (WRK-45): a queued message is saved below a reply it could not know about, so the history says so. */
const earlyTag = (m) => (m?.role === "user" && m.meta?.typedEarly === true ? " [sent before the reply above]" : "");
/** One Queen / Fast Coordinator history line ([worker] output clipped: the review digest carries the full batch). */
export function queenHistoryLine(m) {
  if (m?.meta?.appAction) return `[${m.role}] ${String(m.text ?? "")} (card: ${flat(m.meta.appAction.state, 20)})`; // what became of it
  if (m?.role !== "worker") return `[${m?.role}]${earlyTag(m)} ${historyText(m)}`;
  const t = flat(m.text, HISTORY_WORKER_CHARS + 1);
  return `[worker] ${t.length > HISTORY_WORKER_CHARS ? `${safeSlice(t, 0, HISTORY_WORKER_CHARS)} …[clipped - full output on the worker record]` : t}`;
}
/** One Direct-model handoff history line ("[role · model] text"). */
export const directHistoryLine = (m) => `[${m?.role}${m?.meta?.modelLabel ? ` · ${flat(m.meta.modelLabel, 60)}` : ""}]${earlyTag(m)} ${historyText(m)}`;

/** Index of the newest compaction summary (history starts there; older messages are folded into it), else 0. */
export function historyStart(messages) {
  const msgs = Array.isArray(messages) ? messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]?.meta?.compacted) return i;
  return 0;
}

/**
 * v1.3.31 THE history packer (single source of truth for prompts and the meter). Walks from the newest message back
 * to the newest compaction summary, adding each rendered line while it fits `budgetTokens`; stops at the first one
 * that does not, so the kept history is one contiguous, chronological tail. A line above messageCapTokens(budget) is
 * middle-clipped to exactly that size; normal messages are never touched. Pass `costsOnly` to skip building lines.
 * Returns { lines, tokens, included, trimmed (dropped by budget), clipped, firstIndex, startIndex, total }.
 */
/**
 * v1.3.34: hard single-turn stdin prompt byte caps per CLI runner.
 * A model's context window (e.g. 1M tokens) can be much larger than a CLI's single-prompt stdin buffer.
 * v2.4.1 (WRK-17): agy now reads `--input-format stream-json` (one NDJSON user event), which takes 90+ KB prompts
 * whole; the old `--input-format text` scanner cut near ~64 KB and forced a 48 KB cap. agy is no longer the cliff.
 */
export const CLI_PROMPT_MAX_BYTES = Object.freeze({
  agy: 256 * 1024,
  claude: 180 * 1024,
  codex: 180 * 1024,
  qwen: 64 * 1024,
  copilot: 120 * 1024,
  local: 180 * 1024,
  default: 120 * 1024,
});

/** Resolve the single-turn stdin byte cap for a runHint ({ runner, providerId }), or Infinity when unspecified. */
export function cliPromptMaxBytes(runHint = null) {
  if (!runHint || typeof runHint !== "object") return Infinity;
  const r = String(runHint.runner || "").toLowerCase();
  if (r && CLI_PROMPT_MAX_BYTES[r]) return CLI_PROMPT_MAX_BYTES[r];
  const p = String(runHint.providerId || "").toLowerCase();
  if (p === "gemini" || p === "gclaude" || p.startsWith("agy")) return CLI_PROMPT_MAX_BYTES.agy;
  if (p === "claude" || p === "fable") return CLI_PROMPT_MAX_BYTES.claude;
  if (p === "codex") return CLI_PROMPT_MAX_BYTES.codex;
  if (p === "qwen") return CLI_PROMPT_MAX_BYTES.qwen;
  if (p === "copilot") return CLI_PROMPT_MAX_BYTES.copilot;
  if (p === "local" || p === "ollama" || p === "lmstudio") return CLI_PROMPT_MAX_BYTES.local;
  if (p === "cursor" || p === "grok") return 48 * 1024; // the hard cap in server/extra_clis.mjs
  return CLI_PROMPT_MAX_BYTES.default;
}

export function packHistory(messages, { budgetTokens = 0, maxBytes = Infinity, render = queenHistoryLine, costsOnly = false, rendered = null } = {}) {
  const msgs = Array.isArray(messages) ? messages : [];
  const budget = Math.max(0, Math.floor(Number(budgetTokens) || 0));
  const byteCap = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : Infinity;
  const cap = messageCapTokens(budget);
  const start = historyStart(msgs);
  const out = []; let used = 0; let usedBytes = 0; let clipped = 0; let i = msgs.length - 1;
  for (; i >= start; i--) {
    let line = rendered ? rendered[i] : render(msgs[i]);
    let cost = estimateTokens(line);
    if (cost > cap) { clipped++; cost = cap; if (!costsOnly) line = clipMiddle(line, cap * 4); }
    cost += MESSAGE_OVERHEAD_TOKENS;
    if (used + cost > budget) break;
    if (byteCap !== Infinity) {
      let lb = Buffer.byteLength(line, "utf8") + (out.length ? 1 : 0);
      if (lb > byteCap && byteCap >= 256) {
        if (!costsOnly) {
          line = clipMiddle(line, Math.max(64, Math.floor(byteCap * 0.85)));
          while (Buffer.byteLength(line, "utf8") + (out.length ? 1 : 0) > byteCap && line.length > 16) line = safeSlice(line, 0, Math.floor(line.length * 0.85));
        }
        lb = Buffer.byteLength(line, "utf8") + (out.length ? 1 : 0);
        clipped++;
      }
      // costsOnly (the meter) never clips the line, so count it at the size the real prompt clips it to
      if (costsOnly && lb > byteCap) lb = Math.min(lb, Math.max(64, Math.floor(byteCap * 0.85)) + 1);
      if (usedBytes + lb > byteCap) break;
      usedBytes += lb;
    }
    used += cost;
    if (!costsOnly) out.push(line);
  }
  const included = msgs.length - 1 - i;
  return { lines: costsOnly ? null : out.reverse(), tokens: used, bytes: usedBytes, included, trimmed: i - start + 1, clipped, firstIndex: i + 1, startIndex: start, total: msgs.length };
}

/**
 * v2.4.2 (H3): bytes the Queen / Direct prompt frame takes around the history on a fresh turn (rules, skills, system
 * prompt, the new message / review tail + framing). Mirrors buildQueenContext's frameBytes (lines + tailBytes + 2048).
 */
export const FRAME_TAIL_RESERVE_BYTES = 12_000 + 4096 + 2048 + 2400; // v2.10.0: +2400 for live app values (APP_TAIL_MAX_BYTES)
/** Direct handoff prompts carry no Queen system prompt / review tail: the intro line, the new message and framing. */
export const DIRECT_FRAME_RESERVE_BYTES = 2048 + 1024;
export function estimateFrameBytes({ systemPromptTokens = SYSTEM_PROMPT_TOKENS, skillTokens = 0, ruleTokens = 0, historyStyle = "queen" } = {}) {
  if (historyStyle === "direct") return Math.max(0, Math.ceil(Number(ruleTokens) || 0) * 4) + DIRECT_FRAME_RESERVE_BYTES;
  return Math.max(0, Math.ceil((Number(systemPromptTokens) || 0) + (Number(skillTokens) || 0)) * 4) + FRAME_TAIL_RESERVE_BYTES;
}

/** "180 KB" label of a CLI byte cap. */
export const fmtKb = (bytes) => `${Math.round((Number(bytes) || 0) / 1024)} KB`;

/** v1.2.19: an imported CLI chat nobody has answered in Royal-Swarm yet (every message came from the import). */
export function isImportedArchive(thread, messages) {
  const msgs = Array.isArray(messages) ? messages : (Array.isArray(thread?.messages) ? thread.messages : []);
  return Boolean(thread?.importedFrom) && msgs.every((m) => Boolean(m?.meta?.imported));
}

/** Messages without the summaries that replaced older ones: what a Fresh Start can still condense (fresh_start.mjs asks the same). */
export const realMessages = (messages) => messages.filter((m) => m?.meta?.compacted !== true).length;

/** Displayed percentage: one decimal, never above 100 (usedTokens itself stays unclamped for the compact trigger). */
export const clampPct = (used, limit) => Math.min(100, Math.round((Math.max(0, used) / Math.max(1, limit)) * 1000) / 10);

/**
 * Live context-window snapshot for a thread.
 *  thread: { messages?: [{ text }], importedFrom? } (or pass `messages` directly)
 *  skills / rules / mcpServers: Extensions-manager entries (disabled ones are ignored)
 *  picked: the user's number for this model; autoCompactAt: the older setting for all models, used without one
 *  modelHint: what modelCaps() takes, of the model the thread talks to
 *  liveSession: the next turn resumes a CLI session, so a prompt that is only too long for one paste is no reason to compact
 *  memoryText: the project notepad as it goes into a fresh prompt (project_memory.mjs), counted under Messages
 *  historyStyle: "queen" (Queen / Fast Coordinator lines) | "direct" (pinned Direct model handoff lines)
 * v1.3.31: the messages bucket is exactly what packHistory() puts in a fresh prompt (same budget, same lines), so the
 * meter never shows a low % while older messages are silently dropped: `sentMessages` / `trimmedMessages` say how
 * many go out, and any budget trim makes the thread due for auto-compact (older turns are summarised, not lost).
 * v2.4.2 (H3): `maxPromptBytes` = the active CLI's single-turn byte cap (cliPromptMaxBytes(runHint)). History is packed
 * under that cap minus the estimated frame (`frameBytes`), exactly like buildQueenContext(), so `trimmedMessages`,
 * `usedTokens` and `needsCompact` stay honest when a 400 KB thread runs on claude (180 KB) or qwen (64 KB);
 * `byteTrimmed` = how many older messages ONLY the byte cap drops (the widget warns; never hidden behind a green meter).
 */
export function computeThreadContext({ thread = null, messages = null, skills = [], rules = [], mcpServers = [], autoCompactAt = "auto", systemPrompt = null, modelHint = null, historyStyle = "queen", maxPromptBytes = Infinity, frameBytes = null, recapText = "", memoryText = "", picked = null, liveSession = false } = {}) {
  const all = Array.isArray(messages) ? messages : (Array.isArray(thread?.messages) ? thread.messages : []);
  const setting = autoCompactAt === "auto" ? "auto" : (() => { try { return normalizeAutoCompact(autoCompactAt); } catch { return "auto"; } })();
  const next = historyStyle === "direct" ? { direct: true, providerId: modelHint?.providerId || null, model: modelHint?.model || null } : { direct: false };
  // v1.2.5: real CLI token usage (msg.usage) wins over the estimate.
  const real = realUsage(all, { next });
  const hint = { ...(modelHint || {}), ...(!modelHint?.reported && real?.contextWindow ? { reported: { tokens: real.contextWindow, usable: real.windowIsUsable === true } } : {}) };
  const set = resolveContext({ hint, picked, autoCompactAt: setting });
  const limitTokens = set.usable;
  const meta = {
    autoResolvedTokens: resolveContext({ hint }).usable, modelContextLabel: modelContextLabel(modelHint || {}), modelKey: contextModelKey(hint), knob: set.caps.knob,
    direct: historyStyle === "direct", configuredTokens: set.configured, compactAtTokens: set.compactAt, pickedTokens: set.saved, pickClamped: set.clamped, modelMaxTokens: set.caps.max, windowMeasured: set.measured,
    queenCeilingTokens: queenSessionCeiling(limitTokens, set.saved ? set.configured : null),
  };
  const presetsFor = (wouldCompact) => set.caps.options.map((value) => {
    const at = resolveContext({ hint, picked: value });
    return { value, label: optionLabel(value), tokens: at.usable, wouldCompactNow: Boolean(wouldCompact?.(at.usable, at.compactAt)) };
  });
  // v1.2.19: an untouched imported archive is not a live Royal-Swarm session - nothing of it is in any context window yet
  if (isImportedArchive(thread, all)) {
    return {
      importedArchive: true, importedFrom: thread.importedFrom,
      usedTokens: 0, limitTokens, pct: null, autoCompactAt: setting, ...meta,
      breakdown: { messages: 0, systemTools: 0, mcpTools: 0, systemPrompt: 0, skills: 0 },
      messageCount: all.length, realMessageCount: realMessages(all), compactable: false,
      presets: presetsFor(null),
    };
  }
  const skillTokens = enabledOnly(skills).reduce((sum, s) => sum + estimateTokens(`/${s.slug || s.name || ""} ${s.description || ""}`) + 8, 0);
  const ruleTokens = enabledOnly(rules).reduce((sum, r) => sum + (Number.isFinite(r.bytes) ? Math.ceil(r.bytes / 4) : estimateTokens(r.text)), 0);
  const fixed = {
    systemTools: SYSTEM_TOOLS_TOKENS,
    mcpTools: enabledOnly(mcpServers).length * MCP_TOKENS_PER_SERVER,
    systemPrompt: (systemPrompt == null ? SYSTEM_PROMPT_TOKENS : estimateTokens(systemPrompt)) + ruleTokens,
    skills: skillTokens,
  };
  // v2.12.0 (CTX-05): the pinned Fresh Start note is part of every fresh prompt's frame and shows up under Messages
  // v1.1.1 (CTX-09): and so is the recap of a Queen session that was given up (rotation_recap.mjs)
  const noteText = [memoryText, freshNoteLines(all).join("\n"), recapText].filter(Boolean).join("\n");
  const noteTokens = estimateTokens(noteText);
  const frameTokens = Object.values(fixed).reduce((a, b) => a + b, 0) + noteTokens;
  // one render pass, then a cheap cost-only pack per budget (the live limit + every preset)
  const render = historyStyle === "direct" ? directHistoryLine : queenHistoryLine;
  const start = historyStart(all);
  const rendered = all.map((m, i) => (i >= start ? render(m) : ""));
  const promptCap = Number.isFinite(Number(maxPromptBytes)) && Number(maxPromptBytes) > 0 ? Math.floor(Number(maxPromptBytes)) : Infinity;
  const frameB = Number.isFinite(Number(frameBytes)) && frameBytes !== null ? Math.max(0, Math.ceil(Number(frameBytes))) : estimateFrameBytes({ systemPromptTokens: fixed.systemPrompt, skillTokens: fixed.skills, ruleTokens, historyStyle });
  const historyMaxBytes = promptCap === Infinity ? Infinity : Math.max(0, promptCap - frameB - Buffer.byteLength(noteText, "utf8"));
  const packAt = (lim, maxBytes = historyMaxBytes) => packHistory(all, { budgetTokens: historyBudgetTokens(lim, frameTokens), maxBytes, rendered, costsOnly: true });
  const packed = packAt(limitTokens);
  const byteTrimmed = historyMaxBytes === Infinity ? 0 : Math.max(0, packed.trimmed - packAt(limitTokens, Infinity).trimmed);
  let breakdown = { messages: packed.tokens + noteTokens, ...fixed };
  const estimated = frameTokens + packed.tokens;
  const hasRealWindow = real != null && real.windowTokens != null;
  const usedTokens = hasRealWindow ? real.windowTokens : estimated; // v1.2.0: a measured window is the truth, the estimate only fills in without one
  if (estimated > usedTokens) breakdown = Object.fromEntries(Object.entries(breakdown).map(([k, v]) => [k, Math.floor((v * usedTokens) / estimated)]));
  const threadTokens = frameTokens + rendered.reduce((s, line, i) => s + (i >= start ? estimateTokens(line) + MESSAGE_OVERHEAD_TOKENS : 0), 0);
  // due for compaction: the packed prompt already trims older messages, or the chat reached the compact point
  // v1.2.0 (CTX-11): while a session is resumed only the new message is sent, so the one-prompt byte cap alone is no reason
  const wouldCompact = (lim, at) => {
    const warm = liveSession && hasRealWindow && real.windowTokens < at;
    return packAt(lim, warm ? Infinity : historyMaxBytes).trimmed > 0 || usedTokens >= at;
  };
  return {
    usedTokens, limitTokens,
    pct: clampPct(usedTokens, limitTokens),
    autoCompactAt: setting, ...meta,
    breakdown,
    messageCount: all.length, realMessageCount: realMessages(all),
    sentMessages: packed.included, trimmedMessages: packed.trimmed, clippedMessages: packed.clipped,
    byteTrimmed, maxPromptBytes: promptCap === Infinity ? null : promptCap, historyMaxBytes: historyMaxBytes === Infinity ? null : historyMaxBytes, historyBytes: packed.bytes,
    ...(promptCap === Infinity ? {} : { byteCapLabel: fmtKb(promptCap) }),
    historyBudgetTokens: historyBudgetTokens(limitTokens, frameTokens), threadTokens,
    needsCompact: wouldCompact(limitTokens, set.compactAt),
    compactable: all.length > 4,
    sessionOverheadTokens: hasRealWindow ? Math.max(0, real.windowTokens - estimated) : 0, // files read, pictures and tool results inside the CLI session
    ...(memoryText ? { memoryBytes: Buffer.byteLength(memoryText, "utf8") } : {}),
    ...(real ? { source: "real", estimatedTokens: estimated, real } : {}),
    presets: presetsFor(wouldCompact),
  };
}

const oneLine = (s, max = 160) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${safeSlice(t, 0, max - 1)}…` : t;
};
export const COMPACT_MAX_BULLETS = 40;
const BULLET_RE = /^- \[[a-z]+\] /;

/**
 * Condense every message except the latest `keepRecent` into ONE system summary entry
 * ({ role: "system", meta: { compacted: true, compactedCount, compactedAt } }). Pure: returns a new array, or the
 * same array when there is nothing to compact. An earlier summary is folded in (counts add up, bullets carried over),
 * and the bullet list is capped so the summary itself stays small.
 * v2.12.0 (CTX-05): an approved Fresh Start note travels along whole in meta.freshNote, outside the bullets and their cap.
 */
export function compactMessages(messages, { keepRecent = 4, now = Date.now() } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const keep = Math.max(0, Math.floor(Number(keepRecent) || 0));
  if (list.length <= keep) return list;
  const older = list.slice(0, list.length - keep);
  const recent = list.slice(list.length - keep);
  if (older.length === 1 && older[0]?.meta?.compacted) return list; // already compact
  let count = 0; const bullets = []; const roles = {};
  for (const m of older) {
    if (m?.meta?.compacted) {
      count += Number(m.meta.compactedCount) || 0;
      if (m.meta.freshHandoff !== true) for (const line of String(m.text || "").split("\n")) if (BULLET_RE.test(line)) bullets.push(line);
      continue;
    }
    count++;
    const role = String(m?.role || "note").replace(/[^a-z]/gi, "").toLowerCase() || "note";
    roles[role] = (roles[role] || 0) + 1;
    bullets.push(`- [${role}] ${oneLine(m?.text) || "(empty)"}`);
  }
  const shown = bullets.slice(-COMPACT_MAX_BULLETS);
  const freshNote = pinnedFreshNote(older);
  const omitted = bullets.length - shown.length;
  const tally = Object.entries(roles).map(([r, n]) => `${n} ${r}`).join(", ");
  const text = [
    `🗜 Compacted ${count} earlier message${count === 1 ? "" : "s"}${tally ? ` (${tally} this pass)` : ""}. The latest ${recent.length} stay verbatim below.`,
    "",
    ...(freshNote ? ["The Fresh Start note is kept whole and still goes to every new session.", ""] : []),
    ...(omitted > 0 ? [`- [summary] …${omitted} older point${omitted === 1 ? "" : "s"} omitted`] : []),
    ...shown,
  ].join("\n");
  const first = list[0] || {};
  const summary = {
    id: `msg_compact_${Number(now).toString(36)}`,
    threadId: first.threadId ?? null,
    role: "system",
    text,
    meta: { compacted: true, compactedCount: count, compactedAt: now, ...(freshNote ? { freshNote } : {}) },
    at: older[older.length - 1]?.at ?? now,
  };
  return [summary, ...recent];
}
