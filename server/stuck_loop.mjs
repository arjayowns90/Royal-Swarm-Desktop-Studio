// v2.12.0 (WRK-29): when is a job going round in circles? The pure half of the stuck-loop breaker (docs/WORKFLOW_CONTRACTS.md,
// section 3): clean up an error, build a signature that stays the same for the same failure, decide, and describe the card.
//
// Does NOT own: running anything. studio.mjs records failures and carries out a clicked button, orchestrator.mjs owns the card.
// Nothing in here starts work, and a card never refills a job's launch limit.
import crypto from "node:crypto";
import { cleanUntilStable, combineScrub } from "./secret_cleaner.mjs"; // v1.3.1 (DAT-23)

export const STUCK_TRIGGERS = Object.freeze(["task_exhausted", "same_attempt_twice", "wax_seal_repeat", "blind_review_repeat", "qa_findings", "open_findings"]);
/** Never a stuck loop: each of these has its own handling (quota and sign-in failover, merge retry, WRK-24, WRK-30, HST-12) or was the user's wish. */
export const STUCK_EXCLUDED = Object.freeze(["quota", "auth", "conflict", "timeout", "stall", "blocked_asset", "stopped", "tool_denied"]);
export const STUCK_ACTIONS = Object.freeze(["investigate", "council", "retry", "leave"]);
export const STUCK_TAIL_MAX_CHARS = 1600;
/** One job never opens a wall of cards. */
export const STUCK_CARDS_PER_JOB = 3;
/** The buttons, word for word. The server maps the clicked text back to its action, so nothing else can be sent. */
export const STUCK_LABELS = Object.freeze({ investigate: "Fresh-Eyes Investigator", council: "Ask a Council", retry: "Try a Different Approach", leave: "Leave It" });
/**
 * v1.1.6 (MTH-09): one more button, only on a card whose task failed on nothing but shapes or labels drawn in code (entry.contractFiles).
 * It stands apart from the four, because every other card must never show it.
 */
export const STUCK_ALLOW = "allow_files";
export const STUCK_ALLOW_LABEL = "Allow These Exact Files";
/** The text of one button. */
export const stuckLabel = (action) => (action === STUCK_ALLOW ? STUCK_ALLOW_LABEL : STUCK_LABELS[action]);

const SIGNATURE_LINES = 12;
const LOCATION_LINES = 3;
const ERROR_LINE_RE = /(?:error|exception)\b|\b(?:fail(?:ed|ure|s)?|assert\w*|expected|panic|fatal|undefined|not ok|cannot|traceback)\b|✖|✗/i;
/** "app.js:#" in a cleaned line: where it failed. Node's own frames say nothing about the project. */
const LOCATION_RE = /\w[.-]{0,200}\.[a-z]{1,5}(?::#|\(#)/; // v1.1.11: finds the same lines, but a long "a.a.a." costs no more than its length
/** Lines that only count results: they say nothing about which failure it is. */
const NOISE_LINE_RE = /^(?:[#ℹ]\s*)?(?:tests?|pass(?:ed)?|fail(?:ed)?|suites|skipped|todo|cancelled|duration(?:_ms)?)[\s:=]+[#\d.]+\s*(?:ms|s)?$/i;
/** Says only THAT something failed ("exit code 1", "npm ERR! errno 1"), or repeats the command ("> node check.mjs"): no evidence of what failed. */
const EMPTY_LINE_RE = /^(?:>\s.*|(?:npm (?:err!|error) )?(?:error:? )?(?:(?:the )?(?:check|command|process|program|script|test)s? )?(?:(?:failed|ended|exited|exit)(?: with)?(?: (?:an? )?(?:exit )?(?:code|status|error)(?: code)?)?|errno|code)[\s:=]*(?:#|elifecycle)?\.?)$/i;
const oneLine = (s, max = 200) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…` : t; };

/** v1.1.10: the random end of a name in the temp folder: "case-aB3xQz", "tmpk3j9x_2a.py", "tmp.9fKq2LmZ1x". Every other name there stays. */
const tempName = (name) => {
  if (/^tmp(?:[a-z0-9_]{8}(?=\.|$)|\.[A-Za-z0-9]{6,12}\.*$)/.test(name)) return name.replace(/^tmp(?:\.[A-Za-z0-9]+|[a-z0-9_]{8})/, "<tmp>");
  return name.replace(/([-_.])([A-Za-z0-9]{6})(?=\.*$)/, (all, dash, end) => (/\d/.test(end) || /[a-z][A-Z]|[A-Z][a-z]+[A-Z]|[A-Z]{2}[a-z]/.test(end) ? `${dash}<tmp>` : all));
};
/** An error without everything that changes from run to run: colours, times, folders, ids and numbers. */
export function normalizeFailure(text) {
  return String(text ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r\n?/g, "\n")
    .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:Z|[+-]\d\d:?\d\d)?\b/g, "<time>").replace(/\b\d{1,2}:\d\d:\d\d(?:[.,]\d+)?\b/g, "<time>")
    .replace(/\bfile:\/\/\/?/gi, "")
    .replace(/([\\/]te?mp[\\/]+)([\w.@+~-]{1,200})(?![\\/])/gi, (_all, root, name) => root + tempName(name))
    .replace(/\b0x(?![89c][0-9a-f]{7}\b)[0-9a-f]{6,16}\b/gi, "<addr>") // v1.1.10: a place in memory. 0xC0000005 and 0x80070005 are Windows error codes and stay
    .replace(/(?:[A-Za-z]:|\\\\[^\\/\s"'<>|]+)[\\/](?:[^\\/\n"'<>|:*?]+[\\/])*/g, "<dir>/") // C:\folders and \\server\share: the file name stays
    .replace(/(?<![\w.<>)\]])\/(?:[\w.@+~-]+\/)+/g, "<dir>/")
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, "<id>").replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/gi, "<id>")
    .replace(/\d+(?:[.,]\d+)*/g, "#")
    .toLowerCase().split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
}

/**
 * Deterministic signature of a failure: the check's name plus the first error lines and places (or the last lines when none is named).
 * "" = there is nothing to compare, and nothing to compare is never "the same error". A bare "exit code 1" is nothing to compare.
 */
export function failureSignature({ check = "", text = "" } = {}) {
  const lines = [...new Set(normalizeFailure(text).split("\n").filter((l) => l && !NOISE_LINE_RE.test(l) && !EMPTY_LINE_RE.test(l)))];
  if (!lines.length) return "";
  const errors = lines.filter((l) => ERROR_LINE_RE.test(l));
  const places = lines.filter((l) => !errors.includes(l) && LOCATION_RE.test(l) && !l.includes("node:")).slice(0, LOCATION_LINES);
  const key = (errors.length ? [...errors.slice(0, SIGNATURE_LINES), ...places] : lines.slice(-SIGNATURE_LINES)).join("\n");
  return crypto.createHash("sha256").update(`${normalizeFailure(check)}\n${key}`, "utf8").digest("hex").slice(0, 16);
}

/** The end of a failed check's output, without secrets, at most STUCK_TAIL_MAX_CHARS. The error part goes first when both are there. */
export function failureTail(result, { scrub, max = STUCK_TAIL_MAX_CHARS } = {}) {
  const mask = combineScrub(scrub); // never "off"
  // eslint-disable-next-line no-control-regex
  const tidy = (t) => t.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ""); // it can join a split key as well, so it runs inside the cleaner
  // eslint-disable-next-line no-control-regex
  const clean = (s) => cleanUntilStable(String(s ?? "").replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ""), { scrub: mask, tidy }).trim();
  const err = clean(result?.stderr);
  const out = clean(result?.stdout);
  const cut = (s, n) => (s.length > n ? `…${s.slice(-(n - 1))}` : s);
  if (!err || !out) return cut(err || out || clean(result?.error), max);
  const half = Math.floor((max - 1) / 2);
  const a = cut(err, Math.max(half, max - 1 - out.length));
  return `${a}\n${cut(out, max - 1 - a.length)}`;
}

/** What a failed check leaves on the job: { check, signature, tail }. */
export function sealFailureOf(check, result, reason, opts) {
  const tail = failureTail(result, opts) || oneLine(failureTail({ stderr: reason }, opts), 400); // the reason can hold a secret as well
  return { check: oneLine(check, 120), signature: failureSignature({ check, text: [result?.stderr, result?.stdout].filter(Boolean).join("\n") || reason }), tail };
}

/** Which kind of failure was this try? null = one that counts. */
export function excludedKind({ failureKind = null, timedOut = false, stalled = false, conflict = false, stopped = false, blockedAsset = false } = {}) {
  if (stopped) return "stopped";
  if (blockedAsset) return "blocked_asset";
  if (conflict) return "conflict";
  if (timedOut || failureKind === "timeout") return "timeout";
  if (stalled || failureKind === "stall") return "stall";
  return ["quota", "auth", "tool_denied"].includes(failureKind) ? failureKind : null;
}

/**
 * After a failed try: { stop, trigger }. tries: [{ signature, diffHash, excluded }] of this task, oldest first; `last` = no try
 * is left. Try 3 (High effort) is only skipped when tries 1 and 2 had the same error AND made the same change, and there was one.
 */
export function decideTask(tries, { last = false } = {}) {
  const now = tries.at(-1);
  if (!now || now.excluded) return { stop: false, trigger: null };
  if (last) return { stop: true, trigger: "task_exhausted" };
  const before = tries.length === 2 ? tries[0] : null;
  const same = Boolean(before && !before.excluded && now.signature && now.signature === before.signature && now.diffHash && now.diffHash === before.diffHash);
  return same ? { stop: true, trigger: "same_attempt_twice" } : { stop: false, trigger: null };
}

/** Does this failed seal repeat an earlier one: this job's before the rework, or the one of the project's previous job? */
export function sealRepeats(current, earlier) {
  return Boolean(current?.signature && earlier?.signature && current.signature === earlier.signature);
}

const WHY = Object.freeze({
  task_exhausted: (e) => `"${e.title}" failed ${e.tries || 3} times.`,
  same_attempt_twice: (e) => `"${e.title}" failed twice with the same error and the same change, so the third try was skipped.`,
  wax_seal_repeat: (e) => `The check "${e.title}" fails again with the same error${e.previousJob ? " as in the last job" : " after the rework"}.`,
  blind_review_repeat: (e) => `A Blind Review finding is still there after its fix: ${e.title}`,
  qa_findings: (e) => `Check and live test still finds this after its fix: ${e.title}.`,
  open_findings: (e) => `The work is done, but it holds the production gate closed: ${e.title}.`,
});

/** What the extra button would allow, so nobody clicks it blind. The whole list goes to the chat with the card (server/studio.mjs). */
const allowText = (e) => {
  const files = [...new Set((e?.contractFiles || []).map((x) => x.file))];
  if (!files.length) return e?.allowStale && !e.settled ? ` The production contract changed since this card was made, so "${STUCK_ALLOW_LABEL}" is gone.` : "";
  return ` The production contract refused shapes or labels drawn in code in ${files.length === 1 ? files[0] : `${files.length} files (listed above)`}. "${STUCK_ALLOW_LABEL}" makes an exception for ${files.length === 1 ? "that file" : "those files"}${e.trigger === "open_findings" ? "" : " and tries again"}.`;
};

/** The question on the card. Plain words, and never more than the server knows. */
export function stuckQuestion(entry) {
  const why = (WHY[entry?.trigger] || (() => "This work is going round in circles."))({ ...entry, title: oneLine(entry?.title || "A task", 90) });
  return `${why}${entry?.error && !entry.contractFiles?.length ? ` Error: ${oneLine(entry.error, 180).replace(/[.\s]+$/, "")}.` : ""}${entry?.councilBrief ? " A council wrote a new brief. Try a Different Approach uses it." : ""}${allowText(entry)} What should happen now?`;
}
/** The buttons this card offers, in order. The one that makes an exception is always the last: key 1 must never grant anything. An investigator that already looked once, and a council whose brief is there, are not offered again. */
export const stuckActions = (entry) => [...STUCK_ACTIONS.filter((a) => (a !== "investigate" || !entry?.investigated) && (a !== "council" || !entry?.councilBrief)), ...(entry?.contractFiles?.length ? [STUCK_ALLOW] : [])];
/** Clicked button text -> action, or null. */
export const stuckActionOf = (label) => [STUCK_ALLOW, ...STUCK_ACTIONS].find((a) => stuckLabel(a) === label) || null;

/**
 * The Fresh-Eyes prompt: the user's words, the failure and the code (its working folder). Deliberately without any earlier
 * diagnosis, worker summary or report, because those are what led nowhere.
 */
export function investigatorPrompt({ directive = "", entry, tail = "", files = [] }) {
  return [
    "You are a fresh pair of eyes. Several tries at this problem failed. You are read-only: read the code, change nothing, start no agents.",
    "You are not told what the earlier workers thought, on purpose. Find the real cause yourself from the failure and the code.",
    directive,
    `\n## What fails\n${oneLine(entry.title, 400)}`,
    `\n## The raw failure\n${tail || entry.error || "No output was kept."}`,
    files.length ? `\n## Files that were changed so far\n${files.slice(0, 60).map((f) => `- ${f}`).join("\n")}` : "",
    "\n## Answer\nAt most 25 short lines in plain English: the most likely real cause with file:line, the evidence for it, one different approach that should work, and what you could not check.",
  ].filter(Boolean).join("\n");
}
