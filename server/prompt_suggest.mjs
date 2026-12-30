// v1.2.19 Piggyback next-prompt suggestions (zero extra AI calls). Pure + deterministic (unit-tested in Node).
//
// Queen Bee / Direct model prompts get one extra line (SUGGEST_PROMPT_HINT) asking the model to end its reply with a
// hidden <!--hmd-next: ...--> tag. The server strips that tag from the visible reply (extractNextSuggestion) and
// from live streamed text (stripPartialSuggestionTag), and the chat box shows the suggestion as a Tab-to-accept ghost.

export const SUGGEST_PROMPT_HINT = "At the very end of your final reply, optionally add one single hidden line <!--hmd-next: short 3-10 word likely next prompt the user might send--> (omit it if there is no clear next step).";
/** v1.1.1 (CTX-09): asked for when a Queen session is nearly full. The server keeps the note for the next session and never shows it. */
export const HANDOFF_PROMPT_HINT = [
  "This session is nearly full, and a fresh one may take over after this reply. It gets the chat, but nothing else you know.",
  "So end your reply with one hidden note to yourself, before any hmd-next line: <!--hmd-handoff: your note-->",
  "At most 12 short lines: the goal, decisions made and why, causes already ruled out, open next steps.",
  "Never write an HTML comment end inside the note, no secrets and no private reasoning, and do not mention the note to the user.",
].join("\n");
export const SUGGESTION_MAX_CHARS = 120;
export const SUGGESTION_MIN_CHARS = 2;

const TAG_RE = /<!--\s*hmd-next\s*:([\s\S]*?)-->/gi;
const OPENS = ["<!--hmd-next:", "<!--hmd-handoff:"];
const OPEN_RE = /<!--\s*hmd-(?:next|handoff)\s*:/i;
const isOpenPrefix = (tail) => tail.length > 0 && OPENS.some((o) => o.startsWith(tail));
/** Section marks of a Queen reply (wave_planner.mjs): a handoff note never reaches over one of them. */
const SECTION_SRC = "(?:^|\\n)[ \\t#*]*(?:REPLY_TO_USER|DISPATCH_PLAN|PLANNED_OPS|REVIEW_SCORES|PERMISSION_REQUESTS|USER_QUESTIONS|QUICK_LAUNCH|WORKER_ACTIONS|APP_LOOKUP|APP_ACTIONS|PROJECT_MEMORY|DEPT_DISPATCH)\\b";

/** find(from) = the first match at or after `from`, or -1. It remembers the last one, so many tags do not scan a reply again and again. */
function finder(src, re) {
  let hit = -2;
  return (from) => {
    if (hit !== -1 && hit < from) {
      re.lastIndex = from;
      hit = re.exec(src)?.index ?? -1;
    }
    return hit;
  };
}
/**
 * Cut every <!--hmd-handoff: ...--> out of a reply. A note may hold an arrow of its own, so it ends at the first "-->" that has
 * nothing behind it on its line (or only the hmd-next tag). When there is none, or a section of the reply would be lost on the way
 * there, it ends at the first "-->". A note without any end is cut from its start on. last = the body of the last complete note.
 */
function cutHandoffs(src) {
  const open = /<!--\s*hmd-handoff\s*:/gi;
  const lineEnd = finder(src, /-->(?=[ \t]*(?:\r?\n|$|<!--\s*hmd-next\s*:))/gi); const section = finder(src, new RegExp(SECTION_SRC, "g"));
  let rest = ""; let last = null; let pos = 0; let found = false;
  for (;;) {
    open.lastIndex = pos;
    const m = open.exec(src);
    if (!m) return { rest: rest + src.slice(pos), last, found };
    found = true;
    rest += src.slice(pos, m.index);
    const from = m.index + m[0].length;
    const first = src.indexOf("-->", from);
    if (first < 0) return { rest, last, found };
    const clean = lineEnd(first); const mark = section(first);
    const close = clean < 0 || (mark >= 0 && mark < clean) ? first : clean;
    last = src.slice(from, close);
    pos = close + 3;
  }
}
/** The last complete handoff note of a reply, or null. */
export function extractHandoff(text) {
  return cutHandoffs(typeof text === "string" ? text : "").last?.trim() || null;
}

/** Clean + validate one suggestion. Returns the single-line text or null (empty, too short / long, markup, slash). */
export function cleanSuggestion(raw) {
  if (typeof raw !== "string") return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(raw)) return null;
  const s = raw.replace(/\s+/g, " ").trim();
  if (s.length < SUGGESTION_MIN_CHARS || s.length > SUGGESTION_MAX_CHARS) return null;
  if (s.startsWith("/")) return null; // never hijack slash-command routing on Tab + Enter
  if (/[<>]/.test(s) || /javascript:/i.test(s)) return null; // any HTML / script tag or angle bracket is rejected
  return s;
}

/**
 * Remove every <!--hmd-next: ...--> tag (plus any trailing unterminated tag if a stream was truncated) and every handoff note from a reply.
 * Returns { cleanText, suggestion } where suggestion is the LAST complete tag's validated text (or null).
 */
export function extractNextSuggestion(text) {
  const src = typeof text === "string" ? text : String(text ?? "");
  const cut = cutHandoffs(src);
  let last = null; let found = cut.found;
  let stripped = cut.rest.replace(TAG_RE, (_m, body) => { found = true; last = body; return ""; });
  const open = stripped.search(/<!--\s*hmd-next\s*:/i);
  if (open >= 0) { found = true; stripped = stripped.slice(0, open); }
  if (!found) return { cleanText: src, suggestion: null };
  // tidy the gap the tag left behind (trailing blank lines / spaces), never touching the rest of the reply
  const cleanText = stripped.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "");
  return { cleanText, suggestion: cleanSuggestion(last) };
}

/**
 * Text that is safe to show while a reply streams: complete tags removed, and an unfinished trailing tag (or any
 * prefix of "<!--hmd-next:" at the very end, like "<!--h") hidden until it completes. From a handoff note on, nothing is shown:
 * only the finished reply tells where the note really ends.
 */
export function stripPartialSuggestionTag(text) {
  let s = (typeof text === "string" ? text : String(text ?? "")).replace(TAG_RE, "");
  const open = s.search(OPEN_RE);
  if (open >= 0) return s.slice(0, open);
  const lt = s.lastIndexOf("<");
  if (lt >= 0) {
    const tail = s.slice(lt).replace(/\s+/g, "").toLowerCase();
    if (isOpenPrefix(tail)) s = s.slice(0, lt);
  }
  return s;
}

/**
 * Per-run streaming filter: feed raw text chunks, get back only the newly visible part (possibly ""). Keeps the
 * whole raw text so a tag split across chunks never leaks.
 */
export function createSuggestionStreamFilter() {
  // v1.2.26 audit R2: push() used to re-run stripPartialSuggestionTag over the WHOLE accumulated reply on every chunk
  // (O(n^2)): a long streamed reply in small chunks blocked the server event loop for tens of seconds. Now only the
  // unsettled tail (an open tag waiting for "-->" or a trailing "<!--hmd-next:" prefix) is kept and re-scanned.
  // Output is identical: the concatenated pushes always equal stripPartialSuggestionTag(raw).
  let raw = ""; let pending = ""; let closeFrom = -1; let handoff = false;
  return {
    push(chunk) {
      const c = String(chunk ?? "");
      raw += c;
      if (handoff) return ""; // v1.1.1 (CTX-09): the note and all behind it wait for the finished reply
      pending += c;
      let out = "";
      for (;;) {
        const m = closeFrom >= 0 ? { index: 0, 0: "" } : OPEN_RE.exec(pending);
        if (!m) break;
        out += pending.slice(0, m.index);
        if (/handoff/i.test(m[0])) { handoff = true; pending = ""; return out; }
        const from = closeFrom >= 0 ? closeFrom : m.index + m[0].length;
        const close = pending.indexOf("-->", from);
        if (close < 0) { pending = pending.slice(m.index); closeFrom = Math.max(from - m.index, pending.length - 2); return out; }
        pending = pending.slice(close + 3); closeFrom = -1;
      }
      const lt = pending.lastIndexOf("<");
      let keep = pending.length;
      if (lt >= 0) {
        const tail = pending.slice(lt).replace(/\s+/g, "").toLowerCase();
        if (isOpenPrefix(tail)) keep = lt;
      }
      out += pending.slice(0, keep); pending = pending.slice(keep);
      return out;
    },
    get raw() { return raw; },
  };
}
