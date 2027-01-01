// v2.12.0 (HST-14): the three lines every Studio bee ends with (docs/WORKFLOW_CONTRACTS.md, section 2).
//   Changed:    written by the server from the real difference, never by the bee
//   Proof:      the bee's own claim, always shown as "worker says"
//   Still open: what the bee left undone or unchecked
// A blocked bee adds BLOCKED: as the final line (wave_planner.mjs extractBlockedQuestion()).
// Pure text in, text out. The full reply must be read here BEFORE anybody flattens or clips it.
import { safeSlice } from "./context_meter.mjs";
import { cleanUntilStable } from "./secret_cleaner.mjs";
import { extractBlockedQuestion, neutralizeControlMarkers } from "./wave_planner.mjs";

export const RETURN_LINES = Object.freeze(["Changed", "Proof", "Still open"]);
export const RETURN_BLOCKED_MARK = "BLOCKED:";
export const RETURN_LINE_MAX_CHARS = 400;
/** Only the end of a reply is the return: a "Proof:" heading in the middle of a long text is prose. */
const TAIL_LINES = 40;
const CHANGED_FILES_SHOWN = 20;
const FILE_NAME_MAX_CHARS = 160;
const LABEL_RE = /^\s*(?:[-*]\s+)?(?:\*\*)?(Changed|Proof|Still open)(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.*)$/i;
const BLOCKED_RE = /^\s*BLOCKED:/i;

/** The same words anywhere in a text, in any dress ("**Proof** :", "still  open:"): only the server may write such a label. */
const LABEL_ANYWHERE_RE = /\b(changed|proof|still[\s_-]+open)\b([\s*_`~]*(?:\(\s*worker\s+says\s*\))?[\s*_`~]*)[:\uFF1A]/gi;
/** Text of a bee in which nothing reads like a line of the server's report any more. The words themselves stay. v1.3.1 (DAT-23): without its hidden signs a split key is whole again, so it is hidden here. `scrub` is the app's own cleaner: it knows the stored keys. */
export const neutralizeReturnLabels = (s, { scrub } = {}) => cleanUntilStable(s, { scrub }).replace(LABEL_ANYWHERE_RE, "$1$2 -");

const flat = (s, max) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > max ? `${safeSlice(t, 0, max - 1)}…` : t; };

/** The instruction a bee gets. */
export const RETURN_INSTRUCTION = [
  "End your answer with a short, honest summary of what you changed, and then these two lines (the server adds the list of changed files itself):",
  "Proof: <the check that really ran and its result, or \"none\">",
  "Still open: <what is not done or not checked, or \"nothing\">",
  "If you cannot continue without an answer, add as the very last line \"BLOCKED: <question>\".",
].join("\n");

/**
 * Raw reply -> { body, proof, stillOpen, blocked }. proof / stillOpen are null when the bee did not give them. The labelled
 * lines leave the body, so nothing is said twice; a bee's own "Changed:" line is dropped, because only the diff counts.
 * Queen control markers are made harmless line by line, before anything is joined into one line. The report labels lose their colon
 * in the whole prose, so a long answer cannot hold a second report with a claimed "Changed:" or "Proof:" in it. `scrub`: see neutralizeReturnLabels().
 */
export function parseWorkerReturn(text, { scrub } = {}) {
  const raw = neutralizeControlMarkers(String(text ?? "").replace(/\r\n?/g, "\n"));
  const lines = raw.trimEnd().split("\n");
  const isBlockedLine = (line, i) => i === lines.length - 1 && BLOCKED_RE.test(line); // only the final line is a question to the Lead
  const from = Math.max(0, lines.length - TAIL_LINES);
  const got = {};
  const body = lines.slice(0, from);
  let label = null;
  for (let i = from; i < lines.length; i++) {
    const line = lines[i];
    const m = LABEL_RE.exec(line);
    if (m) {
      label = m[1].toLowerCase();
      got[label] = [m[2]]; // the last one counts
      continue;
    }
    if (isBlockedLine(line, i)) break;
    if (!line.trim()) label = null; // an empty line ends a label's text
    if (label) got[label].push(line); else body.push(line);
  }
  const value = (k) => { const v = got[k] ? flat(neutralizeReturnLabels(neutralizeControlMarkers(got[k].join("\n")), { scrub }), RETURN_LINE_MAX_CHARS) : ""; return v || null; };
  const asked = extractBlockedQuestion(raw) && extractBlockedQuestion(cleanUntilStable(lines.at(-1), { scrub })); // cleaned first: the question is cut to size
  return { body: neutralizeReturnLabels(body.join("\n"), { scrub }).trim(), proof: value("proof"), stillOpen: value("still open"), blocked: asked };
}

/** The server's list of changed files on one bounded line. A file name is text somebody chose, so it is cleaned as well. */
function changedText(files, scrub) {
  // eslint-disable-next-line no-control-regex
  const names = files.map((f) => flat(neutralizeReturnLabels(neutralizeControlMarkers(String(f ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")), { scrub }), FILE_NAME_MAX_CHARS)).filter(Boolean);
  if (!names.length) return "no files";
  let shown = 1;
  let length = names[0].length;
  while (shown < names.length && shown < CHANGED_FILES_SHOWN && length + 2 + names[shown].length <= RETURN_LINE_MAX_CHARS) length += 2 + names[shown++].length;
  return `${names.slice(0, shown).join(", ")}${names.length > shown ? ` and ${names.length - shown} more` : ""}`;
}

/** The return as the Lead reads it. `files` is the server's own list; `blocked` is always the final line. */
export function returnLines({ files = null, proof = null, stillOpen = null, blocked = null } = {}, { scrub } = {}) {
  const changed = Array.isArray(files) ? changedText(files, scrub) : "not known";
  return [
    `${RETURN_LINES[0]}: ${changed}`, `${RETURN_LINES[1]} (worker says): ${proof || "not given"}`, `${RETURN_LINES[2]}: ${stillOpen || "not given"}`,
    ...(blocked ? [`${RETURN_BLOCKED_MARK} ${flat(neutralizeReturnLabels(blocked, { scrub }), RETURN_LINE_MAX_CHARS)}`] : []),
  ];
}

/** One line for the saved task row: the return lines keep their place, the prose before them gives way. */
export function returnSummary(ret, max) {
  const tail = [ret.proof ? `Proof (worker says): ${flat(ret.proof, 200)}` : "", ret.stillOpen ? `Still open: ${flat(ret.stillOpen, 160)}` : ""].filter(Boolean).join(" ");
  const body = flat(ret.body, tail ? Math.max(80, max - tail.length - 1) : max);
  return flat([body, tail].filter(Boolean).join(" "), max);
}
