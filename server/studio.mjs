// v2.6.0 Hive Studio: Queen (tier 1) -> persistent Department Leads (tier 2) -> workers (tier 3).
//
//  - The Queen hands briefs to departments (DEPT_DISPATCH). Each department's Lead, a hidden persistent thread, plans
//    its Pollen Queue, workers work through it (Isolated + Full Tilt: independent tasks at the same time, else one by
//    one), and the Lead reviews and reports back (DEPT_REPORT).
//  - The user's own words travel word for word with their SHA-256. A prompt that would carry a clipped copy is not sent.
//  - Isolated workspace: every worker gets its own hmd/* worktree off the job's integration branch. The user's checkout
//    is only touched by an explicit Merge. Checkpointed workspace: no worktrees, one writer at a time, and a file
//    snapshot before the first writer of every task (no snapshot = no launch).
//  - A department only ever changes files it effectively owns. Shared files go through one arbitrated grant at a time.
//  - Nothing here resumes, arms or merges by itself: those are the user's clicks.
//
// The orchestrator is injected as a getter, so this module never imports it.
//
// Does NOT own: starting processes (orchestrator.mjs), saved rows (studio_store.mjs), path rules (studio_ownership.mjs), the gate's verdict.
// Data flow: Queen reply -> start -> departments -> tasks -> bees -> audit -> integration branch -> Wax Seal -> Queen review -> Merge or Keep.
// Partners: cycle_engine.mjs (limits), hill_climb.mjs (climb engines), git_worktrees.mjs, production_gate.mjs, proof_capture.mjs.
// Rules: HST-01 to HST-11 (tiers, words, writing, limits), HST-14 (files to leave alone), HST-15 (Blind Review), HST-17 (files not in Git), WRK-29 (stuck loop), WRK-30 (denied tool), MTH-02 to MTH-08 (gate and proof), HIL-01 to HIL-03, PST-01, WRK-11.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CYCLE_CEILINGS, createQuotaGate, createStudioBudget, heldError, raiseStudioBudget, reserveAttempt, studioLaunchLimit, studioMinuteLimit } from "./cycle_engine.mjs";
import { createClimbArmory, createGitWorkspace, providerFamily, runEverBuzz, runHoneyClimb, validateClimbSpec, validateEverBuzzSpec } from "./hill_climb.mjs";
import { runCheckCommand, runTrackedCommand } from "./hill_verify.mjs";
import { BLIND_MAX_FIX_ROUNDS, blindPrompt, blindReviewCap, blindStatus, blindText, buildPacket, independentSeat, parseBlindReply, survivingFindings, withPacket } from "./blind_review.mjs";
import { git } from "./checkpoints.mjs";
import { LEAD_NO_POPUP_RULE, NO_POPUP_RULES } from "./headless_rules.mjs";
import { jsonEnd } from "./json_scan.mjs";
import { EXPORT_DIR, OBLIGATION_ID_RE, SERVER_CONTRACT_FILES, isServerContractFile } from "./methods.mjs";
import { LIMIT_KEY, MAX_DRAWN_FILES, TEXT_DETECTORS, decodeText, describeHits, isAssetFile } from "./method_checks.mjs";
import { writeFileAtomic } from "./atomic_file.mjs";
import { resolveDesignRulesForTask } from "./design_rules.mjs";
import { scanOwnedFiles } from "./scoped_snapshots.mjs";
import { execHiddenAsync } from "./subprocess.mjs";
import { askDeleted, checklistAnswer, syncDeleted } from "./checklist_sync.mjs";
import { PLACE_CODE } from "./git_worktrees.mjs";
import { createWorktreeKeeper } from "./worktree_keeper.mjs";
import { productionGateOf } from "./production_gate.mjs";
import { hashFiles } from "./proof_capture.mjs";
import { savedServiceTier, seatModels } from "./discovery.mjs";
import { hungRunFeedback } from "./run_watch.mjs";
import { isScoutItem, isToollessQueenRunner, pickedSeatBlock, pickForTask, pickLead, seatOnSave, withRoutingPrefs, workerSeatBlock } from "./router.mjs";
import { effectiveSpecialty, normalizeSpecialty, specialtyChoices } from "./specialties.mjs";
import { applyPlannedOps, normalizeProjectStudio } from "./state_store.mjs";
import { APPROVAL_VERSION, approvalCovers, approvalOutdated, approvalProblem } from "./studio_approval.mjs"; // v1.3.0 (HST-32)
import { coveredByGrant, detectGameEngine, effectiveAuditChanges, fencedChanges, insideGitFolder, normalizeDeptPath, ownedInside, resolveOwner, scanRepoForSuggestions, settleFence, toProjectRel } from "./studio_ownership.mjs";
import { deniedFeedback, deniedWhat, partialText } from "./tool_denied.mjs";
import { FILES_CODE, checkView, coversFiles, isSourceCode, missingFilesNote, secretName, secretText } from "./uncommitted_files.mjs";
import { DIFF_CONFIG, DIFF_FLAGS, diffLines, skippedNote } from "./diff_parts.mjs";
import { readableChange } from "./council_evidence.mjs";
import { COUNCIL_BRIEF_MAX } from "./council_stages.mjs";
import { STUDIO_ADDONS, STUDIO_ICON_PALETTE, STUDIO_PRESETS, buildDepartmentsFromPreset, createCustomDepartment, normalizeEngine, sharedPathsFor } from "./studio_presets.mjs";
import { STUCK_ACTIONS, STUCK_ALLOW, STUCK_ALLOW_LABEL, STUCK_CARDS_PER_JOB, decideTask, excludedKind, failureSignature, failureTail, investigatorPrompt, sealFailureOf, sealRepeats, stuckQuestion } from "./stuck_loop.mjs";
import { combineScrub } from "./secret_cleaner.mjs"; // v1.3.1 (DAT-23)
import { fixBrief } from "./parallel_qa.mjs";
import { RETURN_INSTRUCTION, neutralizeReturnLabels, parseWorkerReturn, returnLines, returnSummary } from "./worker_return.mjs";
import { cleanContextTokens, cleanOwns, hideQuotedMarks, normalizeOwnedPath, pathsOverlap } from "./wave_planner.mjs";
import { isObj } from "./shared_utils.mjs";
import { REVIEW_REPORT_CHARS, REVIEW_REPORT_CHARS_INLINE, clipReport, createReportFiles, fitNotes, fitReports, reportLines, reportRules, reviewList, shareBudget, withoutPaths } from "./studio_reports.mjs";
import { studioChecklist } from "./step_checklist.mjs";
import { tickedBoxes } from "./plan_text.mjs"; // v1.1.10

// ==== Limits and states — the fixed numbers, and which status means what ====
export const STUDIO_MAX_TIER = 3;
export const STUDIO_MAX_ATTEMPTS = 3;
/** v2.8.3 (WRK-24): attempts of a task once one of them hung (polling or past the run ceiling): one corrective retry. */
export const STUDIO_TIMEOUT_ATTEMPTS = 2;
/** Extra tries after a merge conflict with a sibling's work. They are not the worker's fault, so they are not logic attempts. */
export const STUDIO_CONFLICT_RETRIES = 2;
/** Launches one job may get back because a provider turned them away for quota. Beyond it they count like any other launch. */
export const STUDIO_MAX_QUOTA_REFUNDS = 48;
/** Extra planning rounds a Lead may ask for, and extra dispatch rounds the Queen's own review may ask for. */
const LEAD_REWORK_ROUNDS = 2;
const QUEEN_REWORK_ROUNDS = 1;
const MAX_TASKS_PER_PLAN = 8;
/** The first n entries of every list of an object: what a card shows. The full count goes beside it. */
const firstOf = (lists, n) => Object.fromEntries(Object.entries(lists).map(([k, v]) => [k, v.slice(0, n)]));
/** v1.1.6 (HST-33): shared-file requests of one Lead answer, and the paths of one request. What goes beyond is named, never lost in silence. */
const MAX_SHARED_REQUESTS = 8;
const MAX_REQUEST_PATHS = 40;
const MAX_MEMORY_CHARS = 1000;
/** The newest notes Queen Bee reads in her review; the older ones are counted. */
const REVIEW_NOTES = 30;
/** Of a prompt with a byte limit, the review of a job takes at most this share: the rest is her own rules and the chat. */
const REVIEW_SHARE = 0.6;
/** Of what the fixed parts of the review leave free, the notes get this share, and more when the reports do not need theirs. */
const REVIEW_NOTES_SHARE = 0.3;
/** Waiting tasks named in the summary (the total is always sent, HST-06 keeps /api/state slim). */
const QUEUE_VIEW_MAX = 40;
const MAX_OUTSIDE_FILES = 200;
/** Start of every refusal that keeps an Isolated job out of the project folder (server/orchestrator.mjs). The job is parked on it. */
export const STUDIO_ISOLATION_LOST = "Isolated workspace unavailable";
const MAX_MEMORY_PER_REPORT = 5;
const MAX_FENCED = 20;
const SUMMARY_CHARS = 600;
const LEAD_STATE_TTL_MS = 30_000;
const EVIDENCE_DIFF_CHARS = 120_000;

/** Job statuses. "ready" waits for the user's Merge / Keep. */
const RUNNING_JOB = Object.freeze(["planning", "working", "reviewing"]);
const PAUSED_JOB = Object.freeze(["parked", "paused_on_restart"]);
const GIT_FOLDER_WHY = "a .git folder belongs to Git, and nobody may change files in it";
const CONTRACT_WHY = "only Royal-Swarm writes the production contract (methods.json, assets.json, PRODUCTION_METHODS.md and baseline.json)";
const CLOSED_JOB = Object.freeze(["merged", "kept", "cancelled", "orphaned"]);
/** One of these keeps a second job, and the next Start Work wave, from starting. */
const HOLDING_JOB = Object.freeze([...RUNNING_JOB, ...PAUSED_JOB, "ready"]);
const OPEN_TASK = Object.freeze(["queued", "working", "paused_on_restart"]);
/** v2.9.0 (HST-12): "blocked_asset" = a picture task without a free generator, and the tasks that need it. Only they wait. */
const LOST_TASK = Object.freeze(["failed", "blocked", "blocked_asset", "skipped", "cancelled"]);
/** v1.1.6 (HST-32): how the summary of a routed file request starts when the bee changed nothing. Such a request is settled, never retried. */
const NO_CHANGE = "No file was changed";
/** What a Lead may plan. Everything else becomes one of these, so no invented type ever reaches the router. */
export const LEAD_TASK_TYPES = Object.freeze(["code", "test", "docs", "audit", "image_gen"]);
const TASK_TYPE_ALIASES = Object.freeze({ tests: "test", doc: "docs", documentation: "docs", read: "audit", scout: "audit", review: "audit", image: "image_gen", images: "image_gen", art: "image_gen" });
export const leadTaskType = (v) => {
  const t = typeof v === "string" ? v.trim().toLowerCase() : "";
  return LEAD_TASK_TYPES.includes(t) ? t : Object.hasOwn(TASK_TYPE_ALIASES, t) ? TASK_TYPE_ALIASES[t] : "code";
};

/** v2.9.0 (MTH-04): what a Lead is told when its job may only do part of the work. */
const GATE_MODE_TEXT = Object.freeze({
  read_only: "\n- The production gate is closed and this job is READ-ONLY: plan research and audits only. No task of this job can write.",
  repair: "\n- Open findings hold the production gate closed and this is a REPAIR job: it settles these findings and does nothing else. The server refuses a change in any other file.",
  proof: "\n- The production gate is closed and this is a PROOF job: build only the smallest real example of the hardest case. The server limits the bee starts and the new asset files.",
});

const oneLine = (s, max = 200) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > max ? `${t.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "")}…` : t; };
const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const sha256 = (s) => crypto.createHash("sha256").update(String(s), "utf8").digest("hex");
const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString("hex")}`;

// ==== The user's words — carried unchanged, with their hash (HST-03) ====

/** The user's own words, byte for byte, with their hash. Goes into every Lead and worker prompt. */
export function directiveBlock(directive) {
  if (!directive?.text) return "";
  return `The user's request, word for word (it outranks every brief below):\n<<<USER_DIRECTIVE ${directive.id} sha256=${directive.sha256}\n${directive.text}\nUSER_DIRECTIVE>>>`;
}

/** Is the complete, unchanged directive in this final prompt (after any clipping)? */
export function verifyDirective(prompt, directive) {
  if (!directive?.text) return { ok: false, reason: "directive_missing" };
  const head = `<<<USER_DIRECTIVE ${directive.id} sha256=${directive.sha256}\n`;
  const text = String(prompt ?? "");
  const at = text.indexOf(head);
  if (at < 0) return { ok: false, reason: "directive_missing" };
  const from = at + head.length;
  // Cut by the saved length, not by searching for the end mark: the user's own text may contain that mark.
  const body = text.slice(from, from + directive.text.length);
  if (sha256(body) !== directive.sha256 || !text.startsWith("\nUSER_DIRECTIVE>>>", from + directive.text.length)) return { ok: false, reason: "directive_clipped" };
  return { ok: true, reason: null };
}

/** Retry #2 (the third attempt) thinks harder: medium -> high. Every other effort stays what it was. */
export function effortForAttempt(base, attempt) {
  if (attempt < STUDIO_MAX_ATTEMPTS) return base || null;
  return !base || base === "medium" ? "high" : base;
}

// ==== Replies and plans — read the markers, then decide what waits for what (HST-02, HST-09) ====

/**
 * Take every `MARKER:` + JSON section out of a reply. Only a marker at the start of a line counts, and only whitespace
 * or a code fence may stand between it and its JSON. -> { text (without those sections), values, error }
 */
export function takeMarker(reply, marker, { find = (s) => s } = {}) { // find: the text to look in, same length as the reply (hideQuotedMarks)
  let text = String(reply ?? "");
  const values = [];
  let error = null;
  const re = new RegExp(`^[ \\t]*(?:#+[ \\t]*)?(?:\\*\\*)?${marker}(?:\\*\\*)?[ \\t]*:?(?:\\*\\*)?[ \\t]*(?:\\r?\\n)*(?:[ \\t]*\`\`\`[a-z]*[ \\t]*\\r?\\n)?\\s*(?=[[{])`, "m");
  for (let guard = 0; guard < 20; guard++) {
    const m = re.exec(find(text));
    if (!m) break;
    const start = m.index + m[0].length;
    const end = jsonEnd(text, start);
    if (end < 0) {
      error = `${marker}: the JSON is incomplete`;
      text = text.slice(0, m.index);
      break;
    }
    try { values.push(JSON.parse(text.slice(start, end))); } catch (e) { error = `${marker}: ${oneLine(e.message, 120)}`; }
    text = text.slice(0, m.index) + text.slice(end).replace(/^\s*```[ \t]*(?:\r?\n|$)/, "\n");
  }
  return { text: text.trim(), values, error };
}

const strings = (v, max = 40) => (Array.isArray(v) ? v : typeof v === "string" ? [v] : []).filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()).slice(0, max);

/** Queen reply -> { text, entries: [{ dept, brief, needs }], error }. entries is null when nothing was dispatched. A quoted section is only text. */
export function parseQueenDispatch(reply) {
  const r = takeMarker(reply, "DEPT_DISPATCH", { find: hideQuotedMarks });
  if (!r.values.length) return { text: r.text, entries: null, error: r.error };
  const entries = r.values.flatMap((v) => (Array.isArray(v) ? v : Array.isArray(v?.departments) ? v.departments : [v]))
    .filter((e) => isObj(e) && typeof (e.dept ?? e.deptId ?? e.department) === "string" && String(e.brief ?? e.task ?? "").trim())
    .map((e) => ({
      dept: String(e.dept ?? e.deptId ?? e.department).trim(), brief: String(e.brief ?? e.task).trim(), needs: strings(e.needs),
      // v2.9.0 (MTH-04): only a wish. The server decides what a closed production gate lets through, and it enforces the limits.
      ...(typeof e.proof === "string" && OBLIGATION_ID_RE.test(e.proof) ? { proof: e.proof } : {}), ...(typeof e.method === "string" && OBLIGATION_ID_RE.test(e.method) ? { method: e.method } : {}), ...(e.readOnly === true ? { readOnly: true } : {}), ...(e.repair === true ? { repair: true } : {}),
      ...(cleanContextTokens(e.contextTokens) ? { contextTokens: e.contextTokens } : {}), // v1.2.0 (CTX-12)
      ...(strings(e.sharedFiles).length ? { sharedFiles: strings(e.sharedFiles, Infinity) } : {}), // v1.3.0: only a wish. checkShared() looks at it and the user approves it
    }));
  return { text: r.text, entries: entries.length ? entries : null, error: entries.length ? r.error : r.error || "DEPT_DISPATCH: no department with a brief" };
}

/** v2.12.2 (HST-18): the seat and model a Lead names for one task. Words that name nobody ("auto", "any") are no choice. */
function namedSeat(t) {
  const word = (v) => { const s = typeof v === "string" ? oneLine(v, 120) : ""; return /^(?:auto|any|default|none|null|-)?$/i.test(s) ? null : s; };
  const model = word(t.model);
  return { provider: word(t.provider), ...(model ? { model } : {}) };
}

/** Lead reply -> { text, tasks, report, sharedRequests, climbs, errors, dropped }. dropped (HST-33): one plain sentence for everything over a limit. */
export function parseLeadReply(reply) {
  const errors = [];
  const dropped = [];
  /** The first `max` of a list; the rest is named. */
  const atMost = (list, max, what, name = (x) => x) => {
    if (list.length > max) dropped.push(`only the first ${max} ${what} count, so these were left out: ${oneLine(list.slice(max).map(name).join(", "), 600)}`);
    return list.slice(0, max);
  };
  const all = (v) => strings(v, Infinity);
  const take = (text, marker) => {
    const r = takeMarker(text, marker);
    if (r.error) errors.push(r.error);
    return r;
  };
  const d = take(reply, "DEPT_DISPATCH");
  const s = take(d.text, "SHARED_FILE_REQUEST");
  const c = take(s.text, "DEPT_PROPOSE_CLIMB");
  const p = take(c.text, "DEPT_REPORT");
  const planned = d.values.flatMap((v) => (Array.isArray(v) ? v : Array.isArray(v?.tasks) ? v.tasks : [v])).filter((t) => isObj(t) && String(t.task ?? t.brief ?? "").trim());
  const titleOf = (t) => oneLine(t.name || (t.task ?? t.brief), 60);
  const tasks = atMost(planned, MAX_TASKS_PER_PLAN, "tasks of one plan", titleOf)
    .map((t) => {
      for (const [field, max] of [["owns", 40], ["needs", 20], ["files", 40], ["leaveAlone", 40], ["replaces", 10]]) atMost(all(t[field]), max, `entries in "${field}" of the task "${titleOf(t)}"`);
      return t;
    })
    .map((t) => ({
      task: String(t.task ?? t.brief).trim(), name: oneLine(t.name, 60) || null, taskType: leadTaskType(t.taskType),
      owns: strings(t.owns), needs: strings(t.needs, 20), files: strings(t.files), leaveAlone: strings(t.leaveAlone), readOnly: t.readOnly === true, effort: ["low", "medium", "high"].includes(t.effort) ? t.effort : null,
      ...(t.needsShell === true ? { needsShell: true } : {}), ...(strings(t.replaces, 10).length ? { replaces: strings(t.replaces, 10) } : {}), // v1.1.4 (WRK-41, HST-26)
      ...namedSeat(t), ...(cleanContextTokens(t.contextTokens) ? { contextTokens: t.contextTokens } : {}), // v1.2.0 (CTX-12)
      ...(typeof t.produces === "string" && OBLIGATION_ID_RE.test(t.produces.trim()) ? { produces: t.produces.trim() } : {}), // v2.9.0: the contract obligation this task delivers
    }));
  const asked = s.values.flat();
  const usable = asked.filter((r) => isObj(r) && strings(r.paths).length && String(r.task ?? "").trim());
  if (usable.length < asked.length) dropped.push(`${asked.length - usable.length} shared file request(s) named no path or no change, so nothing was started for them`);
  const sharedRequests = atMost(usable, MAX_SHARED_REQUESTS, "shared file requests of one answer", (r) => `${oneLine(r.task, 60)} (${oneLine(all(r.paths).join(", "), 120)})`)
    .map((r) => ({ paths: atMost(all(r.paths), MAX_REQUEST_PATHS, "paths of one shared file request"), task: String(r.task).trim(), reason: oneLine(r.reason, 300) }));
  const raw = p.values.find(isObj) || null;
  const memoryText = (m) => {
    const t = String(m.text).trim();
    if (t.length > MAX_MEMORY_CHARS) dropped.push(`a memory entry is longer than ${MAX_MEMORY_CHARS} characters, so its end was left out: ${oneLine(t, 80)}`);
    return t.slice(0, MAX_MEMORY_CHARS);
  };
  const memory = (Array.isArray(raw?.memory) ? raw.memory : []).filter((m) => isObj(m) && String(m.text ?? "").trim());
  const summary = clipReport(String(raw?.summary ?? "").trim(), REVIEW_REPORT_CHARS_INLINE);
  if (summary.clipped) dropped.push(`the summary of the report is longer than ${REVIEW_REPORT_CHARS_INLINE} characters, so its middle was left out`);
  const report = raw && {
    status: ["done", "rework", "blocked"].includes(raw.status) ? raw.status : "done",
    summary: summary.text,
    memory: atMost(memory, MAX_MEMORY_PER_REPORT, "memory entries of one report", (m) => oneLine(m.text, 80))
      .map((m) => ({ kind: ["rule", "decision", "note"].includes(m.kind) ? m.kind : "note", text: memoryText(m), paths: atMost(all(m.paths), 10, "paths of one memory entry") })),
  };
  return { text: p.text, tasks, report, sharedRequests, climbs: c.values.filter(isObj).slice(0, 1), errors, dropped };
}

/**
 * v2.7.2: who waits for whom, for tasks and for departments. `needs` and `after` hold one list of indices per item. Every
 * need counts first; list order (`after`) is only added where it does not contradict one. A need that would close a circle is
 * left out and reported, so the result can always be worked through: nobody has to guess who starts when all wait.
 * -> { on: [Set of indices], circular: [[item, need]] }
 */
export function waitGraph(needs, after) {
  const on = needs.map(() => new Set());
  const circular = [];
  const reaches = (from, to) => { const seen = new Set(); const stack = [from]; while (stack.length) { const x = stack.pop(); if (x === to) return true; if (!seen.has(x)) { seen.add(x); stack.push(...on[x]); } } return false; };
  const add = (i, j) => { if (reaches(j, i)) return false; on[i].add(j); return true; };
  needs.forEach((list, i) => list.filter((j) => j < i).forEach((j) => add(i, j))); // these alone can never close a circle
  needs.forEach((list, i) => list.filter((j) => j > i).forEach((j) => { if (!add(i, j)) circular.push([i, j]); }));
  after.forEach((list, i) => list.forEach((j) => add(i, j)));
  return { on, circular };
}

/**
 * v2.7.2: what each task of one department waits for. tasks: [{ id, name, needs, files, owns, readOnly }] in the Lead's order.
 * -> per task { needs: ids that must be DONE, after: ids that only have to be over, unknown: names nobody has, circular: names
 * it cannot wait for because they wait for it }.
 *  - `needs` names another task (the nearest earlier one of that name, else a later one).
 *  - Two tasks whose `files` / `owns` hints overlap keep the Lead's order, unless `needs` says otherwise (waitGraph()).
 *  - A read-only task without `needs` looks at finished work: it waits for the writing tasks listed before it.
 *  - Unknown names, and plans from before v2.7.2 (no `needs` list), fall back to strict list order: never a guess.
 */
export function taskWaits(tasks) {
  const key = (s) => oneLine(s, 60).toLowerCase();
  const hint = (p) => {
    const cut = String(p).trim().replace(/\\/g, "/").replace(/^(?:\.\/+)+/, "").replace(/(?:^|\/)[^/]*[*?].*$/, "");
    return cut && cut !== "." ? normalizeOwnedPath(cut) : "*";
  };
  const files = tasks.map((t) => [...(t.files || []), ...(t.owns || [])].map(hint).filter(Boolean));
  const clash = (a, b) => files[a].some((x) => files[b].some((y) => x === "*" || y === "*" || pathsOverlap(x, y)));
  const want = tasks.map((t, i) => {
    const earlier = tasks.slice(0, i).map((_, j) => j);
    if (!Array.isArray(t.needs)) return { needs: [], after: earlier, unknown: [] };
    const needs = new Set();
    const unknown = [];
    for (const n of t.needs) {
      const k = key(n);
      const same = (j) => key(tasks[j].name) === k;
      const hit = earlier.findLast(same) ?? tasks.findIndex((_, j) => j > i && same(j));
      if (hit >= 0) needs.add(hit); else if (k !== key(t.name)) unknown.push(n);
    }
    return { needs: [...needs], after: earlier.filter((j) => unknown.length || clash(i, j) || (t.readOnly && !t.needs.length && !tasks[j].readOnly)), unknown };
  });
  const { on, circular } = waitGraph(want.map((w) => w.needs), want.map((w) => w.after));
  const ids = (i, list) => list.filter((j) => on[i].has(j)).map((j) => tasks[j].id);
  return want.map((w, i) => ({ needs: ids(i, w.needs), after: ids(i, w.after), unknown: w.unknown, circular: circular.filter(([x]) => x === i).map(([, j]) => tasks[j].name) }));
}

// ==== Queen prompt — what she is told about the departments ====

export const studioOn = (project) => project?.studio?.enabled === true;
export const isInPlace = (project) => studioOn(project) && project.studio.workspace === "in_place_checkpointed";

/** v1.3.0 (HST-32): so many exact files one dispatch may ask for outside every department. */
export const MAX_SHARED_FILES = 20;
const LOCKED_NAMES = SERVER_CONTRACT_FILES.map((f) => f.slice(f.lastIndexOf("/") + 1)).join(", ");

/** One line for a warm Queen session that already saw the full block. */
export function studioRoutingIndex(departments, sharedPaths = []) {
  const list = departments.map((d) => `${d.id}=${oneLine(d.name, 40)}[${d.owns.join(",") || "no folders"}]`).join("; ");
  return `Studio routing (DEPT_DISPATCH ids): ${list}${sharedPaths.length ? `; Queen-only: ${sharedPaths.join(",")}` : ""}; exact files no department owns: "sharedFiles" (the user approves them); never ${EXPORT_DIR}/{${LOCKED_NAMES}}`;
}

export function studioQueenBlock(departments, sharedPaths = []) {
  return [
    "## Hive Studio: this project has permanent departments",
    "Each department has its own Lead with its own folders and memory. All work that changes files goes to a department: a DISPATCH_PLAN with writing workers is not started in this project (read-only scouts are). Work outside every folder below goes to the department closest to it. A department can only change its own folders, and nobody, you included, can grant write access to another one's: when a change touches the folders of several departments, write one brief for each owning department, with the exact part it has to do. Give the outcome and the constraints; the Lead plans the steps and the workers. Questions and small talk need no dispatch.",
    ...departments.map((d) => `- ${d.id} | ${oneLine(d.name, 60)} | folders: ${d.owns.join(", ") || "none yet"}${d.scope ? ` | ${oneLine(d.scope, 200)}` : ""}`),
    sharedPaths.length ? `Shared paths no department owns: ${sharedPaths.join(", ")}` : "",
    `To change exact files that no department owns (for example documents in ${EXPORT_DIR}), send an entry of its own with "sharedFiles": up to ${MAX_SHARED_FILES} exact paths, no folders and no wildcards. It runs as a separate task that writes only these files, and it starts after the user approved the list. While the production gate is closed, such a task may only change .md and .txt documents in ${EXPORT_DIR}.`,
    `Locked for everybody: ${LOCKED_NAMES} in ${EXPORT_DIR}. Royal-Swarm writes these four itself from the approved contract, so never ask anybody to edit them.`,
    "Append this section to dispatch (use `needs` only when a department must wait for another one):",
    "DEPT_DISPATCH:",
    "```json",
    '{"departments": [{"dept": "<department id>", "brief": "<outcome, constraints, how to check it>", "needs": ["<department id>"], "readOnly": false, "contextTokens": 200000}]}',
    "```",
    '"contextTokens" is optional: a whole number, only when the Lead needs a smaller or bigger context than its model\'s default.',
    'Set "readOnly": true when a department only reads, checks or audits. When every department is read-only, the job changes no file and makes no commit, no branch and no copy, and there is nothing to Merge or Keep. Never use it for work that has to change a file.',
  ].filter(Boolean).join("\n");
}

/** v2.12.1 (HST-16): what Queen Bee is told while an open job keeps every new one from starting. "" without one. */
export function studioHoldNote(hold, { threadId = null } = {}) {
  if (!hold?.jobId) return "";
  const [state, ask] = hold.status === "ready" ? ["A finished Studio job waits for Merge or Keep", "tell the user to Merge or Keep it first"]
    : PAUSED_JOB.includes(hold.status) ? ["A paused Studio job is still open", "tell the user to Resume or stop it first"]
    : ["A Studio job is already running", "new work that changes files waits until it is finished"];
  const stop = threadId && hold.threadId === threadId && hold.status !== "ready" ? ` Only when the user asks to stop it: WORKER_ACTIONS [{"action": "stop", "workerId": "${hold.jobId}"}] ends the job and its waiting tasks.` : "";
  return `## Open Studio job (${hold.jobId}): ${state} - do NOT use DISPATCH_PLAN as a workaround; ${ask}.${stop}`;
}

// ==== Wax Seal checks — which project checks may run, and leftover merge marks ====
// ------------------------------------------------------------------------------------------------ Wax Seal checks

const NPM_DEFAULT_TEST = /no test specified/i;
/** `node a b c` without anything a shell would have to interpret. */
const PLAIN_NODE_SCRIPT = /^node(?:\.exe)?((?:\s+[^\s|&;<>$%"'`^()!]+)+)\s*$/;

function npmCli() {
  const dirs = [path.dirname(process.execPath), ...String(process.env.PATH || process.env.Path || "").split(path.delimiter)];
  for (const d of dirs) { const f = d && path.join(d, "node_modules", "npm", "bin", "npm-cli.js"); if (f && fs.existsSync(f)) return f; }
  return null;
}

/** The project's own checks: [{ label, command }] plus the ones that cannot run here, with the reason. Pure file reads. */
export function detectSealChecks(cwd) {
  const checks = [];
  const skipped = [];
  let pkg = null;
  try { pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8")); } catch { pkg = null; }
  const scripts = isObj(pkg?.scripts) ? pkg.scripts : {};
  const has = (n) => typeof scripts[n] === "string" && scripts[n].trim() && !NPM_DEFAULT_TEST.test(scripts[n]);
  const names = [["guards", "check:guards"], ["typecheck"], ["test:fast", "test"]].map((g) => g.find(has)).filter(Boolean);
  const needsModules = Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies }).length > 0 && !fs.existsSync(path.join(cwd, "node_modules"));
  for (const name of names) {
    if (needsModules) { skipped.push(`${name}: node_modules is not installed here`); continue; }
    const plain = PLAIN_NODE_SCRIPT.exec(scripts[name]);
    const cli = plain ? null : npmCli();
    if (plain)
      checks.push({ label: name, command: { cmd: process.execPath, args: plain[1].trim().split(/\s+/), timeoutSec: 600 } });
    else if (cli)
      checks.push({ label: name, command: { cmd: process.execPath, args: [cli, "run", "--silent", name], timeoutSec: 600 } });
    else skipped.push(`${name}: npm was not found`);
  }
  if (fs.existsSync(path.join(cwd, "Cargo.toml")))
    checks.push({ label: "cargo check", command: { cmd: "cargo", args: ["check", "--quiet"], timeoutSec: 600 } });
  if (fs.existsSync(path.join(cwd, "go.mod")))
    checks.push({ label: "go test", command: { cmd: "go", args: ["test", "./..."], timeoutSec: 600 } });
  return { checks, skipped };
}

/** v2.9.0: the project's own checks plus the ones the user approved with the production contract, each command once. */
export function sealChecksFor(cwd, approved = []) {
  const found = detectSealChecks(cwd);
  const key = (c) => JSON.stringify([c.command.cmd, c.command.args || []]);
  const own = new Set(approved.map(key));
  return { checks: [...approved, ...found.checks.filter((c) => !own.has(key(c)))], skipped: found.skipped };
}

/** Files that still hold an unresolved merge conflict. */
export function findConflictMarkers(cwd, files) {
  const bad = [];
  for (const f of files) {
    try {
      const abs = path.join(cwd, f);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || st.size > 2_000_000) continue;
      const text = fs.readFileSync(abs, "utf8");
      if (/^<{7} .*$/m.test(text) && /^>{7} .*$/m.test(text) && /^={7}\r?$/m.test(text)) bad.push(f);
    } catch { /* deleted or unreadable: nothing to scan */ }
  }
  return bad;
}

/** A started CLI process as the job registry tracks it: it knows when the process ended and how to stop it. */
const jobRun = (orch, h) => ({ runId: h.runId, done: h.promise.then(() => {}, () => {}), stop: () => orch.runners.stopRun(h.runId, { confirm: true }) });

/** FIFO mutex. */
function mutex() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn);
    // The next one in line runs even when this one failed. The caller still gets the error through the returned promise.
    tail = run.catch(() => {});
    return run;
  };
}

// ==== Studio service — one instance per server; everything below shares its live jobs and locks ====

/**
 * deps: { store (StateStore), orchestrator: () => Orchestrator, registry (createJobRegistry), worktrees, snapshots
 * (createScopedSnapshots), emit(type, data), getRouterState, getCachedRouterState?, queenProviderId?, runCheck?, now? }
 */
export function createStudio({
  store, orchestrator, registry, worktrees = null, snapshots = null, emit = () => {}, getRouterState = async () => ({ providers: {} }),
  queenProviderId = () => "fable", runCheck = runCheckCommand, now = Date.now, climbSummary = () => null, buzzSummary = () => null, proposeClimb = null,
  fileChecks = null, // v2.12.2 (HST-17): createFileChecks() of server/uncommitted_files.mjs; null = nobody can be asked
  prover = () => null, // v2.9.0: createProofService() of server/proof_capture.mjs; null = no pictures are taken
  dataDir = null, // v1.1.4 (HST-26): long worker reports are saved below it; null = they are only shortened
  keeper = createWorktreeKeeper({ worktrees, now }), // v1.3.0 (WRK-44): puts a folder away and makes it again
}) {
  const scrub = combineScrub((s) => orch().scrub(s)); // v1.3.1 (DAT-23): it knows the stored keys too
  const reportFiles = createReportFiles({ dataDir, scrub });
  const live = new Map(); // jobId -> running context
  const locks = new Map(); // key -> mutex
  const lockFor = (key) => {
    if (!locks.has(key)) locks.set(key, mutex());
    return locks.get(key);
  };
  const orch = () => orchestrator();
  const gate = () => productionGateOf(store); // v2.9.0 (MTH-04): a project without a production contract passes everywhere
  const rows = () => store.studioStore || null;
  const needRows = () => rows() || (() => {
    throw httpError(409, "Hive Studio needs the SQLite database. This profile still runs in JSON mode.");
  })();
  const needProject = (id) => store.getProject(id) || (() => { throw httpError(404, "unknown project"); })();
  /** Store answers { ok: false, error } become HTTP errors with a readable message. */
  const must = (r) => {
    if (r?.ok) return r;
    const code = String(r?.error || "failed");
    throw httpError(code === "not_found" ? 404 : /busy|needs_destination|conflict/.test(code) ? 409 : 400, r?.message || `Studio: ${code.replace(/_/g, " ")}`, { code, details: r?.errors || r?.entries || null });
  };
  const settingsOf = (project) => normalizeProjectStudio(project?.studio);
  const sharedOf = (project) => settingsOf(project).sharedPaths || [];
  const ownership = (project) => ({ departments: rows()?.listDepartments(project.id) || [], sharedPaths: sharedOf(project) });
  const memoryOn = (project, dept) => settingsOf(project).memoryEnabled !== false && dept?.memoryMode !== "off";

  // ==== What the UI sees — short views of jobs, queues and departments ====
  let leadState = null;
  let leadStateAt = 0;
  let leadStateBusy = false;
  function refreshLeadState() {
    if (leadStateBusy || now() - leadStateAt < LEAD_STATE_TTL_MS) return;
    leadStateBusy = true;
    Promise.resolve().then(getRouterState).then((st) => {
      const first = !leadState;
      leadState = st;
      leadStateAt = now();
      if (first) for (const p of store.state?.projects || []) if (studioOn(p)) changed(p.id);
    }, () => { leadStateAt = now(); }).finally(() => { leadStateBusy = false; });
  }
  function suggestionFor(dept) {
    refreshLeadState();
    if (!leadState) return null;
    const p = pickLead(withRoutingPrefs(leadState, store.state?.settings), { explain: true, dept, queenProviderId: queenProviderId() });
    return {
      ok: p.ok, providerId: p.providerId, model: p.model, effort: p.effort, label: p.label, reason: p.reason, pinned: Boolean(p.pinned),
      suggestedProviderId: p.suggestedProviderId, suggestedModel: p.suggestedModel, suggestedEffort: p.suggestedEffort,
      suggestedLabel: p.suggestedLabel, suggestedReason: p.suggestedReason, skippedNote: p.skippedNote, poolWarning: p.poolWarning,
    };
  }

  const readBrief = (t) => {
    try {
      const b = JSON.parse(t.brief);
      return isObj(b) ? b : { task: String(t.brief) };
    } catch {
      return { task: String(t.brief) };
    }
  };
  const taskView = (t) => {
    const b = readBrief(t);
    return { id: t.id, jobId: t.jobId, deptId: t.deptId, parentId: t.parentId, tier: t.tier, status: t.status, attempt: t.attempt || 0, brief: b.task, name: b.name || null, workerId: t.workerId || null, workerName: (t.workerId && store.getWorker?.(t.workerId)?.name) || b.name || null, verdict: t.verdict || null, summary: t.summary || waitsOf(t.status === "working" ? { id: t.jobId } : null).tasks.get(t.id) || null };
  };
  const workerTasks = (jobId, deptId = null) => rows().listTasks(jobId).filter((t) => t.tier === STUDIO_MAX_TIER && (!deptId || t.deptId === deptId));

  /**
   * v1.1.6 (HST-30): what of a job is not finished, from its saved rows alone, so a restart, a Resume and an older job get the same answer.
   * depts = departments whose newest Lead task is not done. lost = tasks that did not finish under a Lead that is done. waiting = pictures
   * without a free generator, and what needs them. Settled: a task a finished one replaced, and a file request that changed nothing.
   * A new round of Queen Bee starts a new Lead task, and what an older round lost counts as handed on. Except a stuck task: no Lead may plan
   * it again (enqueue() refuses it), so it stays open until the user's click has finished it.
   */
  function openWork(job) {
    const all = rows().listTasks(job.id);
    const newest = new Map(all.filter((t) => t.tier === 2).map((t) => [t.deptId, t])); // rows come in the order they were made
    const deptOfLead = new Map(all.filter((t) => t.tier === 2).map((t) => [t.id, t.deptId]));
    const settled = new Set(all.filter((t) => t.status === "done").flatMap((t) => readBrief(t).replaces || [])); // HST-26
    const stuck = new Set(Object.values(job.spent?.stuck || {}).map((e) => e.taskId).filter(Boolean));
    const nothingToDo = (t, b) => t.status === "blocked" && Boolean(b.requestedBy) && String(t.summary || "").startsWith(NO_CHANGE);
    const out = { depts: [], lost: [], waiting: [] };
    for (const [deptId, leadTask] of newest) {
      const dept = oneLine(rows().getDepartment(deptId)?.name || deptId, 60);
      const done = leadTask.status === "done";
      if (!done) out.depts.push({ dept, status: leadTask.status });
      for (const t of all) {
        if (settled.has(t.id) || (t.parentId !== leadTask.id && !(stuck.has(t.id) && deptOfLead.get(t.parentId) === deptId))) continue;
        const b = readBrief(t);
        const row = { dept, name: oneLine(b.name || b.task, 80), status: t.status };
        if (t.status === "blocked_asset") out.waiting.push(row);
        else if (done && ["failed", "blocked", "skipped"].includes(t.status) && !nothingToDo(t, b)) out.lost.push(row);
      }
    }
    return out;
  }
  const isOpen = (open) => open.depts.length + open.lost.length > 0;
  /** The same in one line for the chat, the seal and the Queen. "" = nothing is open. What only waits for a picture is told apart from it: waitText(). */
  const some = (list, say, max = 6) => (list.length ? [`${list.slice(0, max).map(say).join(", ")}${list.length > max ? ` and ${list.length - max} more` : ""}`] : []);
  const openText = (open) => [...some(open.depts, (d) => `${d.dept} (${d.status.replace(/_/g, " ")})`), ...some(open.lost, (t) => `"${t.name}" in ${t.dept} (${t.status})`)].join("; ");
  const waitText = (open) => some(open.waiting, (t) => `"${t.name}" in ${t.dept}`).join("");

  /** The job the UI shows: the open one, else the last one the user has not closed yet. */
  function currentJob(projectId) {
    const jobs = rows()?.listJobs(projectId) || [];
    return jobs.find((j) => HOLDING_JOB.includes(j.status)) || (jobs[0] && !CLOSED_JOB.includes(jobs[0].status) ? jobs[0] : null);
  }

  function jobView(job) {
    const s = job.spent || {};
    const tasks = workerTasks(job.id);
    const open = ["ready", "stopped", "failed"].includes(job.status) && !s.readOnlyJob ? openWork(job) : null; // HST-30
    return {
      id: job.id, status: job.status, reason: job.reason || null, threadId: job.threadId, workspace: job.workspace, launchesUsed: s.launches || 0, launchesMax: studioLaunchLimit(0, job.limits?.maxLaunches),
      waxSeal: s.waxSeal || { status: "idle", summary: null, checkedAt: null }, pollenTotal: tasks.length, pollenDone: tasks.filter((t) => t.status === "done").length,
      snapshotId: s.snapshotId || null, integrationRef: job.integrationRef || null, integrationHead: s.integrationHead || null, outsideChanges: (s.outsideChanges || []).slice(0, 20), outsideCount: (s.outsideChanges || []).length, councilRunId: job.council?.runId || null, startedAt: s.startedAt || null,
      stopAfterCycle: Boolean(registry.get(job.id)?.stopAfterCycle), ...(s.readOnlyJob ? { readOnlyJob: true } : {}), ...(s.signedOutParked && job.status === "parked" ? { signedOutParked: true } : {}),
      ...(open && isOpen(open) ? { incomplete: { ...firstOf({ depts: open.depts, tasks: open.lost }, 20), count: open.depts.length + open.lost.length } } : {}),
      ...(s.proofSeal ? { proofSeal: s.proofSeal } : {}), ...(s.gate ? { gate: s.gate } : {}),
      ...(s.fencedChanges?.length ? { fencedChanges: s.fencedChanges.slice(0, MAX_FENCED), fencedCount: s.fencedChanges.length } : {}),
      ...(s.blindReview?.status ? { blindReview: { status: s.blindReview.status, summary: s.blindReview.summary || null, reviews: s.blindReview.reviews || 0, findings: (s.blindReview.findings || []).slice(0, 5).map((f) => ({ severity: f.severity, file: f.file, problem: oneLine(f.problem, 200), confirmed: f.confirmed })), findingsCount: (s.blindReview.findings || []).length, binaryCount: (s.blindReview.binaries || []).length } } : {}),
      ...(tasks.some((t) => t.status === "blocked_asset") ? { blockedAssets: tasks.filter((t) => t.status === "blocked_asset").slice(0, 20).map((t) => ({ taskId: t.id, resetsAt: s.blockedAssets?.[t.id]?.resetsAt || null, estimated: s.blockedAssets?.[t.id]?.estimated === true })) } : {}),
    };
  }

  /** Tasks no bee has picked up yet, and departments that have not started. Claimed tasks already show as bees. Short titles only. */
  function queueView(job, tasks) {
    const list = live.has(job.id) && RUNNING_JOB.includes(job.status) ? tasks.filter((t) => t.status === "queued" && !t.claimToken) : [];
    return { queuedTotal: list.length, queuedTasks: list.slice(0, QUEUE_VIEW_MAX).map((t) => {
      const b = readBrief(t);
      return { id: t.id, deptId: t.deptId, kind: t.tier === STUDIO_MAX_TIER ? "task" : "department", name: b.name || null, title: oneLine(b.task, 160) };
    }) };
  }

  const LEAD_PHASE = { planning: "planning", working: "working", reviewing: "reviewing" };
  function deptStatusOf(dept, job, tasks, climb) {
    if (climb?.deptId === dept.id && ["running", "waiting"].includes(climb.status)) return "climb";
    const phase = live.get(job?.id)?.depts.get(dept.id)?.status;
    if (phase) return LEAD_PHASE[phase] || phase;
    if (!job || !tasks.length) return "idle";
    const lead = tasks.find((t) => t.tier === 2);
    if (["done", "failed", "blocked"].includes(lead?.status)) return lead.status;
    if (PAUSED_JOB.includes(job.status) && lead && OPEN_TASK.includes(lead.status)) return "paused"; // v1.1.4 (BEE-02)
    return tasks.some((t) => t.status === "working") ? "working" : "idle";
  }

  /** v2.12.2 (HST-18): what the job's bees that may not start yet wait for: task id / department id -> the reason. Never a silent gap. */
  function waitsOf(job) {
    const out = { tasks: new Map(), depts: new Map() };
    if (!job || !live.has(job.id)) return out;
    for (const w of store.state?.workers || []) {
      if (w?.studioJobId !== job.id || w.status !== "queued" || !w.waitReason) continue;
      if (w.studioTaskId) out.tasks.set(w.studioTaskId, w.waitReason);
      if (w.deptId && !out.depts.has(w.deptId)) out.depts.set(w.deptId, w.waitReason);
    }
    return out;
  }

  /** Contract shape of state.studioSummary[projectId]. Never holds memory text. */
  function summary(projectId) {
    const project = store.getProject(projectId);
    if (!project) return null;
    const cfg = settingsOf(project);
    const s = rows();
    const base = { enabled: cfg.enabled, workspace: cfg.workspace, departments: [], activeJob: null };
    if (!s) return base;
    const job = currentJob(projectId);
    const climb = climbSummary(projectId); const everBuzz = buzzSummary(projectId);
    const all = job ? s.listTasks(job.id) : [];
    const waits = waitsOf(job);
    const counts = new Map(s.getStudioSummary(projectId).departments.map((d) => [d.id, d.memoryCount]));
    const working = new Map();
    for (const w of store.state?.workers || [])
      if (w?.deptId && w.status === "working") working.set(w.deptId, (working.get(w.deptId) || 0) + 1);
    base.departments = s.listDepartments(projectId, { includeArchived: true }).map((d) => {
      const mine = all.filter((t) => t.deptId === d.id);
      const jobs = mine.filter((t) => t.tier === STUDIO_MAX_TIER);
      const st = live.get(job?.id)?.depts.get(d.id);
      const cur = jobs.find((t) => t.status === "working");
      return {
        id: d.id, name: d.name, icon: d.icon, scope: d.scope, owns: d.owns, pinned: d.pinned, sort: d.sort, archivedAt: d.archivedAt,
        memoryMode: d.memoryMode, climbMode: d.climbMode, specialty: d.specialty, effectiveSpecialty: effectiveSpecialty(d), leadSlot: d.modelPin, status: deptStatusOf(d, job, mine, climb),
        activeWorkerCount: working.get(d.id) || 0, doneTaskCount: jobs.filter((t) => t.status === "done").length, totalTaskCount: jobs.length,
        launchesUsed: st?.launches ?? job?.spent?.byDept?.[d.id] ?? 0, memoryCount: counts.get(d.id) || 0,
        currentTask: cur ? oneLine(readBrief(cur).task, 160) : null, waitingFor: waits.depts.get(d.id) || null, startedAt: st?.startedAt || null,
        leadSuggestion: cfg.enabled && !d.archived ? suggestionFor(d) : null,
      };
    });
    if (job || climb || everBuzz)
      base.activeJob = { ...(job ? { ...jobView(job), ...queueView(job, all) } : { id: null, status: null, workspace: cfg.workspace, launchesUsed: 0, launchesMax: CYCLE_CEILINGS.STUDIO_MAX_LAUNCHES, waxSeal: { status: "idle", summary: null, checkedAt: null }, pollenTotal: 0, pollenDone: 0, snapshotId: null, integrationRef: null, integrationHead: null, outsideChanges: [], outsideCount: 0, councilRunId: null }), climb: climb || null, everBuzz: everBuzz || null };
    return base;
  }

  const dirty = new Set();
  let dirtyTimer = null;
  function flush() { clearTimeout(dirtyTimer); dirtyTimer = null; const ids = [...dirty]; dirty.clear(); for (const id of ids) { try { emit("studio_update", { projectId: id, summary: summary(id) }); } catch { /* listener or closed database */ } } }
  function changed(projectId) { dirty.add(projectId); if (!dirtyTimer) { dirtyTimer = setTimeout(flush, 80); dirtyTimer.unref?.(); } }
  function pollenChanged(ctx, deptId) {
    emit("pollen_update", { projectId: ctx.projectId, jobId: ctx.id, deptId, tasks: workerTasks(ctx.id, deptId).map(taskView) });
    changed(ctx.projectId);
  }

  const say = (threadId, text, meta = {}) => {
    try {
      return store.addMessage(threadId, { role: "system", text, meta: { studio: true, ...meta } });
    } catch {
      return null;
    }
  };

  // ==== Saving a job — every step is written down, so a restart can park it honestly ====
  function save(ctx, patch = {}) {
    const spent = { ...(rows().getJob(ctx.id)?.spent || {}), launches: ctx.budget.used, quotaRefunds: ctx.quotaRefunds, byDept: ctx.byDept(), activeMs: ctx.activeMs + (now() - ctx.since), startedAt: ctx.startedAt, ...(patch.spent || {}) };
    rows().updateJob(ctx.id, { ...patch, spent });
    changed(ctx.projectId);
  }

  const stoppedText = (by) => (by === "queen" ? "Stopped by Queen Bee." : "Stopped by you.");
  /** The registry wrote a stop / park: persist it at once, so an app that dies right now still knows. */
  function onJobChange(view) {
    if (view.kind !== "studio") return;
    const ctx = live.get(view.id);
    if (!ctx) return;
    if (["stopped", "parked"].includes(view.status) && !ctx.closed) {
      ctx.closed = true;
      ctx.turn.stopped = true;
      ctx.fileAsk?.abort();
      const reason = { end_now: "Stopped by END NOW.", update_hold: "Paused for the update. Click Resume to continue.", shutdown: "Royal-Swarm was closed. Click Resume to continue.", deadline: "Stopped: the time limit was reached.", user_stop: stoppedText(ctx.stoppedBy) }[view.reason] || view.reason || null;
      save(ctx, { status: view.status, reason, spent: owesLeftCheck(ctx, view.status) });
      for (const [taskId, token] of ctx.claims)
        rows().releaseTask(taskId, token, { status: view.status === "parked" ? "paused_on_restart" : "cancelled" });
      ctx.claims.clear();
      drainQueued(ctx);
      orch().wakeGuardWaiters?.();
    } else if (view.stopAfterCycle) {
      ctx.fileAsk?.abort();
      drainQueued(ctx);
    }
    changed(ctx.projectId);
  }

  /** Bees that still wait for a slot never start: "after the running step" means the ones that run, not the whole queue. */
  function drainQueued(ctx) {
    for (const id of ctx.queued) { try { orch().cancelWorker?.(id); } catch { /* it already started or finished */ } }
  }

  /** Pause the job after the running seats: nothing new starts, and nobody keeps waiting for a slot (the first reason stays). */
  function parkJob(ctx, why) { ctx.park ||= why; drainQueued(ctx); }

  const halted = (ctx) => ctx.turn.stopped || registry.get(ctx.id)?.status !== "running" || store.getProtocol() === "end_now";
  /** Also true once the user asked to stop after the running step, and under WIND DOWN: running seats finish, then it parks. */
  const noMore = (ctx) => {
    if (halted(ctx) || registry.get(ctx.id)?.stopAfterCycle === true) return true;
    if (store.getProtocol() === "wind_down") ctx.park ||= "WIND DOWN is on, so no new bee is started";
    return Boolean(ctx.park);
  };

  // ---- v1.3.0 (HST-32): an approval is the scope the user saw, never a yes for everything that comes later (studio_approval.mjs)
  const approvalOf = (job) => (job?.spent?.planApproved === true && job.spent.approval ? job.spent.approval : null);
  /**
   * works: [[department id, "own" | "files", files]]: does it work in its own folders, or only in exactly these files outside of them? Each department
   * keeps its own list (depts[].files); `files` is all of them together, for the card.
   */
  function scopeOf(threadId, works) {
    const depts = new Map();
    for (const [id, work, files] of works) {
      const d = depts.get(`${id} ${work}`) || { id, name: rows().getDepartment(id)?.name || null, work, owns: [...(rows().getDepartment(id)?.owns || [])], files: [] };
      if (work === "files") d.files = [...new Set([...d.files, ...(files || [])])];
      depts.set(`${id} ${work}`, d);
    }
    return { v: APPROVAL_VERSION, files: [...new Set([...depts.values()].flatMap((d) => d.files))], depts: [...depts.values()], permission: store.permissionStamp(threadId) };
  }
  const workOf = (e) => (e?.sharedFiles?.length ? "files" : "own");
  /** What these entries of a dispatch would do right now. */
  function approvalScope(project, threadId, entries) {
    const { byDept } = checkShared(project, entries);
    return scopeOf(threadId, resolveEntries(project.id, entries).entries.map((e) => [e.deptId, workOf(e), byDept?.get(e.deptId)]));
  }
  const leadsOf = (jobId) => rows().listTasks(jobId).filter((t) => t.tier === 2);
  /** What a job that goes on would do right now. more: a department that only joins now, as in scopeOf(). */
  function jobScope(job, more = []) {
    const works = leadsOf(job.id).map((t) => { const b = readBrief(t); return [t.deptId, workOf(b), b.sharedFiles]; });
    return scopeOf(job.threadId, [...works, ...more].filter(([id]) => rows().getDepartment(id)));
  }
  /** The scope of a saved plan as it is now: of its entries, or of the job it wants to go on with. */
  function planScope(project, threadId, { entries, again = null }) {
    const job = again ? rows()?.getJob(again.jobId) : null;
    return job && [...PAUSED_JOB, "ready"].includes(job.status) ? jobScope(job, again.more || []) : approvalScope(project, threadId, entries);
  }
  const planProblem = (project, threadId, studio) => approvalProblem(studio.approval, planScope(project, threadId, studio));
  /** Files outside the departments and Request Review always need a click. So does work with an approval that is outdated, in every mode: Turbo does not renew it. */
  const needsApproval = (threadId, scope, approval = null) => scope.depts.some((d) => d.work === "files") || orch().mode?.(threadId) === "review" || approvalOutdated(approval, scope);
  /** May this work of a running job start? Looked at for each later round and right before each bee, so a mode that changed meanwhile counts at once. */
  function stillApproved(ctx, deptId, work, files = []) {
    const scope = scopeOf(ctx.threadId, [[deptId, work, files]]);
    return approvalCovers(ctx.approval, scope) || !needsApproval(ctx.threadId, scope, ctx.approval);
  }
  /** The files outside the departments that the user approved for this department, and for no other. */
  const approvedFor = (ctx, deptId) => ctx.approval?.depts?.find((d) => d.id === deptId && d.work === "files")?.files || [];
  /** The exact files a piece of stuck work was approved for, or null when it was the department's own work. Another try never gets more. */
  function approvedFilesOf(job, deptId, task) {
    const b = task ? readBrief(task) : null;
    if (b) return b.sharedFiles?.length ? b.sharedFiles : b.docs === true && b.sharedGrants?.length ? b.sharedGrants : null;
    const all = leadsOf(job.id); const mine = all.filter((t) => t.deptId === deptId); const look = mine.map((t) => readBrief(t).sharedFiles || []);
    return look.length && look.every((f) => f.length) ? [...new Set(look.flat())] : null;
  }
  /** Work that starts again is no longer what the user approved: a new plan card asks, and nothing has started. Always throws. */
  function askAgain(job, { entries, scope, stuckId = null, action = "retry", more = [], extra = "" }) {
    const chat = store.getThread(job.threadId);
    if (!chat) throw httpError(409, "This work needs your approval again, and its chat is gone. Ask for it in a new chat.");
    if (chat.pendingApproval) throw httpError(409, "This needs your approval, and a plan card in the chat already waits for your answer. Decide on that one first.", { code: "approval_needed" });
    orch().askStudio(job.threadId, { studio: { entries, directiveText: rows().getDirective(job.directiveId)?.text || "", messageId: null, approval: scope, again: { jobId: job.id, stuckId, action, more } }, extra });
    throw httpError(409, "Your earlier approval does not cover this any more, so a new plan card in the chat asks for it. Nothing has started yet.", { code: "approval_needed" });
  }

  function newContext(job, { project, directive }) {
    return {
      id: job.id, projectId: job.projectId, threadId: job.threadId, project, directive, isolated: job.workspace !== "in_place_checkpointed",
      turn: { id: job.id, stopped: false, studio: true }, budget: createStudioBudget({ stored: job.limits?.maxLaunches, used: Math.max(0, Math.trunc(Number(job.spent?.launches) || 0)) }),
      quotaRefunds: Math.max(0, Math.trunc(Number(job.spent?.quotaRefunds) || 0)), quotaOut: false, signedOut: false,
      approval: approvalOf(job), // v1.3.0 (HST-32): what the user clicked Approve for. Only stillApproved() says whether it counts now
      readOnlyJob: job.spent?.readOnlyJob === true, // HST-28: decided once, when the job started
      reviewed: new Map(), // HST-26: leadSeat() -> the tasks that very session has already reviewed in this run of the job
      // departments that finished before a restart are not in ctx.depts any more, but their launches still count
      byDept() {
        return { ...(job.spent?.byDept || {}), ...Object.fromEntries([...this.depts].map(([k, v]) => [k, v.launches])) };
      },
      depts: new Map(), claims: new Map(), queued: new Set(), activeMs: job.spent?.activeMs || 0, since: now(), startedAt: job.spent?.startedAt || now(),
      repair: job.spent?.gate?.mode === "repair" ? job.spent.gate.files || [] : null, gateMode: job.spent?.gate?.mode || null, proof: job.spent?.gate?.pillarId || null, integration: job.spent?.integration || null, snapshotId: job.spent?.snapshotId || null, reports: job.spent?.reports || {}, makers: new Set(job.spent?.makers || []), blockedAssets: { ...(job.spent?.blockedAssets || {}) }, outside: new Set(job.spent?.outsideChanges || []), fenced: new Set(job.spent?.fencedChanges || []), stuck: { ...(job.spent?.stuck || {}) }, approach: { ...(job.spent?.approach || {}) }, fileChoice: job.spent?.fileChoice || null, fileAsk: null, cancelled: false, denied: new Set(), saidSeat: new Set(), notes: (job.spent?.told || []).filter((x) => !x.queen).map((x) => x.note), told: (job.spent?.told || []).map((x) => ({ ...x })), methodBlocks: new Map(), park: null, closed: false,
    };
  }
  function setDept(ctx, deptId, patch) {
    const cur = ctx.depts.get(deptId) || { status: "planning", startedAt: now(), launches: rows().getJob(ctx.id)?.spent?.byDept?.[deptId] || 0 };
    ctx.depts.set(deptId, { ...cur, ...patch });
    changed(ctx.projectId);
  }

  /** Count one real launch and hand its process to the job registry, which can then stop it. */
  function launchHook(ctx, deptId, reservation) {
    return (handle) => {
      reservation.charge();
      if (deptId) setDept(ctx, deptId, { launches: (ctx.depts.get(deptId)?.launches || 0) + 1 });
      registry.trackRun(ctx.id, jobRun(orch(), handle));
      save(ctx);
    };
  }

  /** The provider turned this launch away for quota: give it back, a bounded number of times per job. */
  function refundQuota(ctx, deptId, reservation) {
    if (ctx.quotaRefunds >= STUDIO_MAX_QUOTA_REFUNDS || !reservation.refund()) return;
    ctx.quotaRefunds++;
    setDept(ctx, deptId, { launches: Math.max(0, (ctx.depts.get(deptId)?.launches || 0) - 1) });
    save(ctx);
  }

  const deptCount = (jobId) => new Set(rows().listTasks(jobId).filter((t) => t.tier === 2).map((t) => t.deptId)).size;
  /** Launches and minutes follow the departments the job really dispatched, also after the Queen's rework round. They only ever go up. */
  function fitLimits(ctx) {
    const n = deptCount(ctx.id);
    const limits = rows().getJob(ctx.id)?.limits || {};
    const maxLaunches = raiseStudioBudget(ctx.budget, n);
    const maxMinutes = studioMinuteLimit(n, limits.maxMinutes);
    if (registry.get(ctx.id)) registry.raiseMinutes(ctx.id, maxMinutes);
    if (limits.maxLaunches !== maxLaunches || limits.maxMinutes !== maxMinutes)
      rows().updateJob(ctx.id, { limits: { ...limits, maxLaunches, maxMinutes } });
  }

  // ---- Pollen Queue: the only way a task comes to life ----
  /** The only way to add a task. A worker (tier 3) can never create work below itself. */
  function enqueueTask({ jobId, deptId, parentId = null, brief }) {
    const parent = parentId ? rows().getTask(parentId) : null;
    if (parentId && !parent) throw httpError(404, "unknown parent task");
    const tier = parent ? parent.tier + 1 : 2; // the Queen herself is tier 1
    if (tier > STUDIO_MAX_TIER) throw httpError(400, `Studio has three tiers (Queen, Lead, worker): a tier-${tier} task is not allowed`);
    return must(rows().addTask({ jobId, deptId, parentId, tier, brief: JSON.stringify(brief), status: "queued" })).task;
  }

  // ==== Workspace — where a bee may write, and what it really changed (HST-04, HST-07) ====
  const unionOwns = (projectId) => [...new Set((rows()?.listDepartments(projectId) || []).flatMap((d) => d.owns))];

  /** Copy the given folders before a writer starts. A refusal is final: without a snapshot nothing is launched. */
  async function takeSnapshot(project, { owns = null, jobId = null, runId = null, attempt = null } = {}) {
    const folders = owns?.length ? owns : unionOwns(project.id);
    if (!snapshots) return { ok: false, message: "file snapshots are not available" };
    if (!folders.length)
      return { ok: false, message: "no department owns a folder yet, so there is nothing to snapshot. Give a department its folders first" };
    let r;
    try {
      r = await snapshots.createSnapshot({ projectPath: project.path, owns: folders, jobId, runId, attempt });
    } catch (e) {
      r = { ok: false, message: String(e?.message || e) };
    }
    if (!r.ok) return { ok: false, message: withoutPaths(r.message || r.error || "the snapshot failed", project.path) };
    rows()?.addSnapshot({ id: r.snapshotId, projectId: project.id, jobId, runId, attempt, owns: folders, manifestPath: r.manifestRelPath || r.manifestPath });
    return { ok: true, snapshotId: r.snapshotId, owns: folders };
  }

  /** The card for files that are not in Git, and the wait for the user's click. Stop, END NOW and "after this step" end the wait. */
  async function askFiles(ctx, total) {
    if (!fileChecks) throw httpError(409, `${total} file(s) of this project are not saved in Git, so an isolated copy would not have them. Commit them and try again.`, { code: FILES_CODE });
    ctx.fileAsk = new AbortController();
    try {
      if (noMore(ctx)) return { choice: "stopped" };
      return await fileChecks.ask({ projectId: ctx.projectId, projectPath: ctx.project.path, threadId: ctx.threadId, kind: "studio", total, busy: () => orch().writersInProject(ctx.project) > 0, signal: ctx.fileAsk.signal });
    } finally { ctx.fileAsk = null; }
  }
  /**
   * HST-17: an Isolated job starts from a clean project, or with the user's answer to exactly this list of files. The answer is saved on
   * the job. true = go on; false = the job was cancelled, paused or stopped meanwhile. "folder" turns the job into a Checkpointed one.
   */
  async function settleFiles(ctx) {
    for (;;) {
      const list = await worktrees.checkFiles(ctx.project.path, { scan: false });
      if (!list || coversFiles(ctx.fileChoice, list)) return true;
      const a = await askFiles(ctx, list.total);
      if (halted(ctx)) return false;
      if (a.choice === "folder") {
        setConfigNow(ctx.projectId, { workspace: "in_place_checkpointed" });
        ctx.project = needProject(ctx.projectId);
        ctx.isolated = false;
        save(ctx, { workspace: "in_place_checkpointed" });
        return true;
      }
      if (a.choice === "cancel") ctx.cancelled = true;
      if (a.choice === "timeout") parkJob(ctx, "Files of this project are not saved in Git yet, and the card about them was not answered");
      if (!["save", "without"].includes(a.choice)) return false;
      ctx.fileChoice = a;
      save(ctx, { spent: { fileChoice: a } });
    }
  }
  /** For every brief of an Isolated job: what the user left out of its copy. */
  const missingNote = (ctx) => (ctx.isolated ? missingFilesNote(ctx.fileChoice?.missing) : "");

  /** HST-28: the folder this job's Leads and read-only bees look at. A read-only job reads the project itself: it has no copy. */
  const workRoot = (ctx) => (ctx.isolated && !ctx.readOnlyJob ? ctx.integration.cwd : ctx.project.path);

  /** WRK-44: the folder of a job's own branch. One that was put away is made again first. null = the job has no branch, or it is gone. */
  async function folderOf(jobId) {
    const job = needJob(jobId);
    const project = store.getProject(job.projectId);
    const it = job.spent?.integration;
    if (!it || !project) return null;
    const at = await keeper.open(project.path, it);
    if (at && (at.path !== it.path || at.cwd !== it.cwd)) rows().updateJob(jobId, { spent: { ...(rows().getJob(jobId)?.spent || {}), integration: at } });
    return at;
  }
  /** The same before the user's click goes on with a job that waits. */
  const wake = async (jobId) => { if (!live.has(jobId) && [...PAUSED_JOB, "ready"].includes(rows()?.getJob(jobId)?.status)) await folderOf(jobId); };
  /** WRK-44: a job is over: its branch stays, its folder goes. Nobody waits for it. */
  function putJobAway(job) {
    const project = store.getProject(job.projectId); const it = job.spent?.integration;
    if (project && it) void keeper.putAway(project.path, it.ownerId);
  }
  /** The copies of its bees that hold work the job did not take over. */
  async function putBeesAway(job) {
    const project = store.getProject(job.projectId);
    if (!project || job.workspace === "in_place_checkpointed" || !worktrees?.list) return;
    const bees = (store.state.workers || []).filter((w) => w.studioJobId === job.id).map((w) => w.id);
    const l = await worktrees.list(project.path).catch(() => null);
    for (const w of l?.worktrees || []) if (bees.some((id) => w.workerId === id || w.workerId.startsWith(`${id}_r`))) void keeper.putAway(project.path, w.workerId);
  }

  async function prepareWorkspace(ctx) {
    if (ctx.readOnlyJob) return; // HST-28: no save, no snapshot, no branch and no worktree for work that writes nothing
    if (!ctx.isolated) {
      if (ctx.snapshotId) return;
      const snap = await takeSnapshot(ctx.project, { jobId: ctx.id });
      if (!snap.ok) throw httpError(409, `Nothing was started: ${snap.message}.`);
      ctx.snapshotId = snap.snapshotId;
      save(ctx, { spent: { snapshotId: snap.snapshotId } });
      return;
    }
    const owner = `studio_${ctx.id}`;
    if (ctx.integration) {
      const at = await folderOf(ctx.id); // WRK-44: it may have been put away while the job waited
      if (!at) throw httpError(409, "The job's branch is gone, so it cannot be resumed.");
      ctx.integration = at;
      worktrees.hold?.(owner);
      // v2.9.1: the contract may have a new revision since the job stopped (a method switch). Its start commit is never moved.
      try { await lockFor(`merge:${ctx.id}`)(() => worktrees.syncSeed(ctx.project.path, owner, { baseCommit: ctx.integration.baseCommit })); } catch (e) { throw httpError(409, `The job's branch could not get the current production contract, so nothing was started: ${oneLine(e?.message || e, 200)}`); }
      return;
    }
    let wt = null;
    while (orch().worktreesAllowed(ctx.project)) {
      if (!(await settleFiles(ctx))) return;
      if (!ctx.isolated) return prepareWorkspace(ctx);
      try {
        wt = await worktrees.create(ctx.project.path, owner, { fileChoice: ctx.fileChoice });
      } catch (e) {
        if (e?.code === FILES_CODE) continue; // a file appeared since the answer: the new list is asked about
        if (e?.code === PLACE_CODE) throw e; // WRK-44: it says what to change, and nothing goes anywhere else
      }
      break;
    }
    if (!wt)
      throw httpError(409, "This project cannot use isolated worktrees (it needs a git repository with a commit, and git worktrees switched on). Choose the Checkpointed workspace in Studio Setup.");
    worktrees.hold?.(owner);
    ctx.integration = { ownerId: owner, path: wt.path, cwd: wt.cwd, branch: wt.branch, baseCommit: wt.baseCommit, base: wt.base };
    save(ctx, { integrationRef: wt.branch, spent: { integration: ctx.integration } });
  }

  /** What one finished writer changed: rejected files, files to keep, notes. In-place violations are put back. */
  async function auditWorker(ctx, dept, wt, snapshotId, grants, brief = {}) {
    let changedFiles;
    let outside = [];
    let unread = []; // MTH-10: files that could not be compared count as changed, and the readable ones still count
    if (wt) {
      await worktrees.commitSnapshot(ctx.project.path, wt.ownerId, `Studio ${dept.name}: ${ctx.id}`);
      changedFiles = (await worktrees.diffStat(ctx.project.path, wt.ownerId, { baseRef: ctx.integration.branch })).files;
    } else {
      const cmp = await snapshots.compareSnapshot({ snapshotId });
      if (!cmp.ok && !cmp.changedInOwns)
        return { ok: false, files: [], violations: [], error: withoutPaths(cmp.message || cmp.error || "the changes could not be compared", ctx.project.path) };
      unread = (cmp.errors || []).map((x) => x.relPath);
      changedFiles = cmp.changedInOwns.map((c) => ({ path: c.relPath, afterHash: c.afterHash ?? null, status: c.status }));
      outside = cmp.outsideChanges.map((c) => c.relPath);
    }
    const inGit = changedFiles.map((c) => c.path || c); // as Git names them; everything about owners goes by the names in the project folder
    const added = changedFiles.filter((c) => c.status === "A" || c.status === "added").map((c) => c.path);
    if (wt) changedFiles = changedFiles.map((c) => toProjectRel(wt, c));
    // The bee's own report is never asked: the changed files themselves decide whether it stayed inside its folders.
    const audit = effectiveAuditChanges(changedFiles, dept.id, jobOwnership(ctx, dept, grants));
    const violations = audit.violations.filter((v) => !coveredByGrant(v, grants)); // HST-32
    const before = await textsBefore(ctx, wt, [...inGit, ...unread]);
    // HST-14: Isolated, a fenced file fails the try. In the project folder itself it is only named: the user may have edited it.
    const fenced = fencedChanges([...changedFiles, ...outside], brief);
    if (!wt && violations.length) {
      const bad = changedFiles.filter((c) => violations.some((v) => v.path === c.path));
      await snapshots.restoreSelectedFiles({ snapshotId, selectedPaths: bad.map((c) => c.path), expectedHashes: Object.fromEntries(bad.map((c) => [c.path, c.afterHash])) });
    }
    return { ok: violations.length === 0 && !(wt && fenced.length), fenced, files: [...inGit, ...unread], added, violations, outside, before };
  }

  /** Git names files from the top of the repository, the contract from the project folder. Files outside the project fall away. */
  const inProjectOf = (wt, list) => (wt ? list.map((f) => toProjectRel(wt, f)).filter((f) => f && !f.startsWith("..")) : list);
  /**
   * MTH-09: how the files in which the contract finds something looked when the job began, so an old finding is not blamed on this bee.
   * Map of project path -> text. A file that did not exist, or cannot be read, is not in it, and then everything in it counts as new.
   */
  async function textsBefore(ctx, wt, changedFiles, { fromHead = null } = {}) {
    const out = new Map();
    const blob = async (name, cwd) => { const r = await git(["show", name], { cwd, runProc: (f, a, o) => execHiddenAsync(f, a, { ...o, encoding: "latin1" }) }); return r.ok ? decodeText(Buffer.from(r.stdout, "latin1")) : null; }; // the bytes as they are: UTF-16 would not survive as UTF-8
    const g = gate();
    if (!changedFiles.length || !g.hasContract(ctx.projectId)) return out;
    const root = wt ? wt.cwd : ctx.project.path;
    let copies = null;
    const found = g.checkFiles(ctx.projectId, root, inProjectOf(wt, changedFiles)) || { hits: [], dropped: [] };
    const wanted = new Set([...found.hits.filter((h) => TEXT_DETECTORS.includes(h.detector)).map((h) => h.file), ...found.dropped].map((f) => f.toLowerCase())); // dropped: a finding there is only not listed
    for (const file of changedFiles) {
      const rel = inProjectOf(wt, [file])[0];
      if (!rel || isAssetFile(rel) || !wanted.has(rel.toLowerCase())) continue;
      try {
        let text = null;
        if (wt) {
          text = await blob(`${ctx.integration.baseCommit}:${file}`, ctx.integration.path);
        } else if (fromHead?.has(rel.toLowerCase())) {
          text = await blob(`HEAD:./${rel}`, ctx.project.path);
        } else {
          // the first copy this job made of that place, also after a Resume: a later one may already hold what an earlier bee of this job left there
          const low = rel.toLowerCase();
          copies ||= rows().listSnapshots(ctx.projectId).filter((s) => s.jobId === ctx.id).reverse();
          const first = copies.find((s) => (s.owns || []).some((o) => low === o.toLowerCase() || low.startsWith(`${o.toLowerCase()}/`)));
          const copy = first ? snapshots.savedCopyPath({ snapshotId: first.id, relPath: rel }) : null;
          if (copy) text = decodeText(await fs.promises.readFile(copy));
        }
        if (typeof text === "string") out.set(rel, text);
      } catch { /* not readable: everything in it counts as new */ }
    }
    return out;
  }

  function noteOutside(ctx, dept, outside) {
    if (!outside?.length) return;
    for (const f of outside) if (ctx.outside.size < MAX_OUTSIDE_FILES) ctx.outside.add(f);
    save(ctx, { spent: { outsideChanges: [...ctx.outside] } });
    ctx.notes.push(`${dept.name}: ${outside.length} file(s) outside the department folders changed during the run (possibly by the user): ${outside.slice(0, 5).join(", ")}`);
  }

  /** HST-14, Checkpointed: name the files a task was told to leave alone. A warning only: nothing is put back, nothing fails. */
  function noteFenced(ctx, dept, fenced) {
    if (ctx.isolated || !fenced?.length) return;
    for (const f of fenced) if (ctx.fenced.size < MAX_OUTSIDE_FILES) ctx.fenced.add(f);
    save(ctx, { spent: { fencedChanges: [...ctx.fenced] } });
    ctx.notes.push(`${dept.name}: ${fenced.length} file(s) a task was told to leave alone changed during the run (possibly by the user, so they were not put back): ${fenced.slice(0, 5).join(", ")}`);
  }

  /**
   * Checkpointed: a run that ended without success may still have edited files. Foreign edits are put back at once; what stays
   * is named for the next bee, who works on top of it. "" = nothing was left behind.
   */
  async function checkLeftovers(ctx, dept, snapshotId, grants, brief) {
    let a;
    try {
      a = await auditWorker(ctx, dept, null, snapshotId, grants, brief);
    } catch (e) {
      a = { files: [], violations: [], error: String(e?.message || e) };
    }
    noteOutside(ctx, dept, a.outside);
    noteFenced(ctx, dept, a.fenced);
    if (a.error)
      return `An earlier bee stopped partway, and its changes could not be compared (${oneLine(withoutPaths(a.error, ctx.project.path), 160)}). Check the files of this task before you go on.`;
    const left = a.files.filter((f) => !a.violations.some((v) => v.path === f));
    return left.length ? `An earlier bee stopped partway and left changes in: ${left.slice(0, 20).join(", ")}${left.length > 20 ? ` and ${left.length - 20} more` : ""}. Look at them first, keep what is right and finish the task.` : "";
  }

  /**
   * MTH-09, Checkpointed: a bee that failed, was stopped or was cut off leaves its edits in the project folder, and the next job would take
   * them for old. So before a job ends, every file its bees changed is checked against the first copy of this job, and what is found becomes an
   * open debt. Not after every single try: a debt closes the gate, and the bee's own next try could not start to repair it. A paused job
   * waits: Resume goes on with the same first copy, and Stop comes through here (endPaused()).
   */
  /**
   * MTH-11: a job that ends without success owes a look at the files it left. The mark is written together with the final status, so the app may
   * die at any moment after it: boot() and the next start look again, and until then nothing that writes may start (admit()).
   */
  const owesLeftCheck = (ctx, status) => (["stopped", "failed"].includes(status) && !ctx.isolated && !ctx.readOnlyJob && gate().hasContract(ctx.projectId) ? { pendingLeftDebt: true } : {});
  /** The findings are saved, or there is nothing to look at: the only place that takes the mark away. */
  function clearLeftCheck(jobId) {
    const spent = rows()?.getJob(jobId)?.spent;
    if (spent?.pendingLeftDebt) rows().updateJob(jobId, { spent: { ...spent, pendingLeftDebt: false } });
  }
  const leftChecks = new Map(); // jobId -> the look that is running now
  /** Look again at what ended jobs left. Never waited for: the mark keeps every writer out until it is done. */
  function retryLeftChecks(projectId) {
    const project = store.getProject(projectId);
    for (const job of (project && rows()?.jobsWithUncheckedFiles?.(projectId)) || []) {
      if (live.has(job.id) || leftChecks.has(job.id)) continue; // the job itself is about to do it
      leftChecks.set(job.id, noteLeftDebt(newContext(job, { project, directive: null })).catch(() => {}).finally(() => { leftChecks.delete(job.id); changed(projectId); }));
    }
  }
  /**
   * MTH-10: what the contract finds in files that changed outside this job's folders while it ran. The user may have made them, so they are
   * compared with the last commit, count as unclear, and are never put back.
   */
  async function outsideFindings(ctx, list) {
    if (!list.length) return [];
    const before = await textsBefore(ctx, null, list, { fromHead: new Set(list.map((f) => f.toLowerCase())) });
    return (gate().checkFiles(ctx.projectId, ctx.project.path, list, { readBefore: (rel) => before.get(rel) })?.hits || []).map((h) => (h.key === LIMIT_KEY ? h : { ...h, tier: "flag", outside: true }));
  }
  /**
   * MTH-10: the first copy of these folders is damaged or gone. What the last commit does not hold is checked against it; without Git every
   * file there is, and all of it counts as new. -> { files, fromHead: does the commit say how they were before? }
   */
  async function ownsWithoutCopy(project, owns) {
    const at = await git(["rev-parse", "--show-prefix"], { cwd: project.path });
    const r = at.ok ? await git(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...owns], { cwd: project.path, env: { GIT_LITERAL_PATHSPECS: "1" } }) : at;
    if (r.ok) return { fromHead: true, files: r.stdout.split("\0").filter(Boolean).map((l) => l.slice(3)).filter((f) => f.startsWith(at.stdout.trim())).map((f) => f.slice(at.stdout.trim().length)) };
    const scan = await scanOwnedFiles(project.path, owns, { maxBytes: Infinity, maxFiles: Infinity });
    return { fromHead: false, files: [...(scan.files || []), ...(scan.errors || [])].map((f) => f.relPath) };
  }
  async function noteLeftDebt(ctx) {
    const g = gate();
    if (ctx.isolated || ctx.readOnlyJob || !g.hasContract(ctx.projectId)) return clearLeftCheck(ctx.id);
    try {
      if (!fs.existsSync(ctx.project.path)) throw new Error("the project folder is not available");
      const files = new Set(); const seen = []; const lost = new Set(); const away = new Set();
      for (const s of rows().listSnapshots(ctx.projectId).filter((x) => x.jobId === ctx.id && x.runId).reverse()) { // oldest first; one copy per place is enough
        if ((s.owns || []).every((o) => seen.includes(o))) continue;
        seen.push(...(s.owns || []));
        const cmp = await snapshots.compareSnapshot({ snapshotId: s.id });
        for (const c of cmp.changedInOwns || []) files.add(c.relPath);
        for (const c of cmp.outsideChanges || []) away.add(c.relPath);
        for (const x of cmp.errors || []) files.add(x.relPath); // MTH-10: the check itself names what it cannot read; everything else still counts
        if (!cmp.ok && !cmp.changedInOwns) for (const o of s.owns || []) lost.add(o);
      }
      const outside = new Set(ctx.outside); // files outside the folders of this job's bees: its own, or the user's
      for (const f of away) outside.add(f);
      const now = lost.size ? await ownsWithoutCopy(ctx.project, [...lost]) : { files: [], fromHead: false };
      for (const f of now.files) files.add(f);
      const left = [...files];
      const mine = (f) => files.has(f) || seen.some((o) => f.toLowerCase() === o.toLowerCase() || f.toLowerCase().startsWith(`${o.toLowerCase()}/`));
      const strange = await outsideFindings(ctx, [...outside].filter((f) => !mine(f)));
      if (!left.length && !strange.length) return clearLeftCheck(ctx.id);
      const before = await textsBefore(ctx, null, left, { fromHead: now.fromHead ? new Set(now.files.map((f) => f.toLowerCase())) : null });
      const r = g.checkFiles(ctx.projectId, ctx.project.path, left, { readBefore: (rel) => before.get(rel) });
      if (!r) return clearLeftCheck(ctx.id);
      g.noteDebt(ctx.projectId, r.hits, { checked: left, jobId: ctx.id });
      if (strange.length) g.noteDebt(ctx.projectId, strange, { jobId: ctx.id });
      clearLeftCheck(ctx.id); // only now: the findings are saved
      noteDrawn(ctx, [...r.hits, ...strange]);
      if (strange.length) ctx.notes.push(`Outside the folders of this job, perhaps made by the user, so nothing was put back. The gate stays closed until it is settled: ${describeHits(strange)}`);
      if (r.hits.length) ctx.notes.push(`Open production debt in the project folder, the gate stays closed until it is settled: ${describeHits(r.hits)}`);
      changed(ctx.projectId);
    } catch (e) {
      const why = `The files this job left in the project folder could not be checked against the production contract (${oneLine(withoutPaths(e?.message || e, ctx.project.path), 200)}). Look at them before you go on.`;
      ctx.notes.push(why);
      try { save(ctx, { spent: { pendingLeftDebt: true } }); } catch { /* the mark of the final status is still there */ }
      say(ctx.threadId, why, { studioJobId: ctx.id });
    }
  }

  /** v1.1.7 (MTH-09), Checkpointed: finished work is already in the folder, so its drawn shapes fail no try. They get one card of their own when the job is over. */
  function noteDrawn(ctx, hits) {
    const drawn = drawnOnly(ctx, hits.filter((h) => h.key !== LIMIT_KEY && drawnOnly(ctx, [h])));
    const all = Object.entries(rows().getJob(ctx.id)?.spent?.stuck || {});
    const kept = all.filter(([, x]) => x.trigger !== "open_findings" || x.offered || x.settled); // an earlier look of this same run is replaced
    if (kept.length !== all.length) { ctx.stuck = Object.fromEntries(kept); save(ctx, { spent: { stuck: ctx.stuck } }); }
    const key = (list) => [...new Set(list.map((x) => `${x.ruleId}|${x.file}`))].sort().join("\n");
    if (!drawn || kept.some(([, x]) => x.trigger === "open_findings" && !x.settled && key(x.contractFiles || []) === key(drawn.files))) return;
    noteStuck(ctx, { trigger: "open_findings", deptId: resolveOwner(drawn.files[0].file, ownership(ctx.project)).deptId || null, title: `drawn in code: ${[...new Set(drawn.files.map((x) => x.file))].slice(0, 3).join(", ")}`, file: drawn.files[0].file, drawn });
  }

  /** Merge a finished worker into the job's branch. What a read-only bee left in that folder is committed first, or git would refuse. */
  async function integrateWorker(ctx, wt) {
    await lockFor(`merge:${ctx.id}`)(() => worktrees.commitSnapshot(ctx.project.path, ctx.integration.ownerId, "Studio integration", { refuseLarge: true }));
    return lockFor(`merge:${ctx.id}`)(() => worktrees.integrate({ fromBranch: wt.branch, intoBranch: ctx.integration.branch, root: ctx.project.path }));
  }

  // ---- Production gate: may this task start, and does its result keep the agreed method (MTH-04) ----
  /** v1.1.7 (MTH-04): the files of open findings this department may repair: its own ones, and those that belong to no department. */
  const repairFor = (project, deptId, files) => { const own = ownership(project); return files.filter((f) => { const o = resolveOwner(f, own); return normalizeDeptPath(f).ok && (o.deptId ? o.deptId === deptId : ["shared", "unowned"].includes(o.reason)); }); };
  /** Who owns what while this task runs: in a repair job its department owns nothing but the files this very task was given (grants). */
  const jobOwnership = (ctx, dept, grants) => { const own = ownership(ctx.project); return ctx.repair ? { ...own, departments: own.departments.map((d) => (d.id === dept.id ? { ...d, owns: grants } : d)) } : own; };
  /** Of the files this repair job was given: the ones whose findings are still open. What is settled is not edited again. */
  const openRepair = (projectId, files) => { const open = new Set(gate().repairFiles(projectId, Infinity).map((f) => f.toLowerCase())); return files.filter((f) => open.has(f.toLowerCase())); };
  const inRepair = (ctx, file) => ctx.repair.some((f) => f.toLowerCase() === String(file).toLowerCase());
  /** What a repair job is about, for its Lead and its bees: the findings that are still open in its files. */
  const repairText = (ctx) => { const open = [...new Map((gate().debtRows(ctx.projectId)?.rows || []).filter(({ row }) => row.key === LIMIT_KEY || inRepair(ctx, row.file)).map(({ row }) => [row.key, row])).values()]; const may = openRepair(ctx.projectId, ctx.repair); if (!may.length) return "Every finding this job had to settle is settled, so no file may change any more."; return `Only these files may change: ${may.join(", ")}.${open.length ? ` Settle every one of these findings: ${describeHits(open, MAX_DRAWN_FILES)}.` : ""} Take the forbidden thing out and use the real one instead. Nothing drawn in code may stand in for a real picture.`; };
  /** Look at the files with open findings again before the gate is asked: what the user fixed by hand must not hold anything back. */
  function rescan(projectId, root) {
    try { if (fs.existsSync(root) && !gate().isOpen(projectId)) gate().refreshDebt(projectId, root); } catch { /* the gate itself answers */ }
  }
  /** The same after the user allowed something. An open Isolated job keeps its findings in its own branch, so that is where they are looked for. */
  function lookAgain(projectId) {
    const open = (rows()?.listJobs(projectId) || []).find((j) => HOLDING_JOB.includes(j.status)); const project = store.getProject(projectId);
    const cwd = open?.spent?.integration?.cwd;
    if (project) rescan(projectId, cwd || project.path);
    if (cwd && !fs.existsSync(cwd)) void folderOf(open.id).then((at) => { if (at) { rescan(projectId, at.cwd); changed(projectId); } }).catch(() => {}); // WRK-44: put away, so it is looked at when it is back
    changed(projectId);
  }
  /** v1.1.7: what the newest finished job could not deliver because the contract refused shapes or labels drawn in code. Only cards that are still open count. */
  function refusedDrawings(projectId) {
    const job = (rows()?.listJobs(projectId) || [])[0];
    if (!["ready", "failed"].includes(job?.status)) return [];
    return Object.values(job.spent?.stuck || {}).filter((e) => !e.settled).flatMap((e) => e.contractFiles || []);
  }
  /**
   * An Isolated repair fixes the files in its own branch. When the job is decided or over, the findings come back and the project folder
   * itself is looked at: merged work settles them, a branch that was only kept does not.
   */
  function settleRepair(jobId) {
    const job = rows()?.getJob(jobId); const project = job && store.getProject(job.projectId);
    if (!project || !job.spent?.repairDebt || job.workspace === "in_place_checkpointed") return;
    try { gate().reopenDebt(job.projectId, job.spent.repairDebt, project.path); changed(job.projectId); } catch { /* the next start looks again */ }
  }
  /** Why a repair task has no file to change. mine: the files of the job that belong to its department. */
  function nothingToRepair(ctx, mine) {
    if (!mine.length) return `This job only repairs ${ctx.repair.slice(0, 5).join(", ")}, and this department owns none of these files.`;
    const a = gate().admit({ projectId: ctx.projectId, kind: "studio_task", paths: mine, repair: mine });
    const open = (gate().debtRows(ctx.projectId)?.rows || []).some(({ row }) => mine.some((f) => f.toLowerCase() === String(row.file).toLowerCase()));
    return open && !a.ok ? a.reason : `The findings in ${mine.slice(0, 5).join(", ")} are settled already, and this job changes nothing else.`; // open: something else closed the gate meanwhile
  }
  /** MTH-04: may this one task start now? A task that cannot write always may. A proof task takes one start of the server's budget. */
  function admitTask(ctx, dept, brief, readOnly) {
    if (readOnly) return { ok: true, mode: "read_only" };
    const a = gate().admit({ projectId: ctx.projectId, kind: "studio_task", paths: brief.sharedGrants?.length ? brief.sharedGrants : dept.owns, proof: ctx.proof ? { pillarId: ctx.proof } : null, repair: ctx.repair, docs: brief.docs === true ? approvedFor(ctx, dept.id) : null });
    if (!a.ok || a.mode !== "proof") return a;
    const room = gate().reserveProofLaunch(ctx.projectId, a.pillarId);
    return room.ok ? { ...a, refund: room.refund } : { ok: false, code: room.code, reason: room.reason };
  }

  /**
   * MTH-05: look at a worker's files before they are taken over. Isolated: a clear stand-in is refused (the worker tries again).
   * Checkpointed work is already in the folder, so everything found becomes a visible debt that keeps the gate closed.
   * -> { reject: reason | null, settle(): remember debts, new assets and a delivery once the work is really in }
   */
  function checkMethods(ctx, dept, task, brief, wt, audit) {
    const g = gate();
    ctx.methodBlocks.delete(task.id);
    if (!audit.files.length || !g.hasContract(ctx.projectId)) return { reject: null, settle() {} };
    const root = wt ? wt.cwd : ctx.project.path;
    const files = inProjectOf(wt, audit.files);
    const added = inProjectOf(wt, audit.added || []);
    const room = ctx.proof ? g.noteProofAssets(ctx.projectId, ctx.proof, added, { record: false }) : { ok: true };
    const r = g.checkFiles(ctx.projectId, root, files, { readBefore: (rel) => audit.before?.get(rel) }) || { hits: [], blocks: [], flags: [] }; // MTH-09
    if (wt && !room.ok) return { reject: room.reason, settle() {} };
    if (wt && r.blocks.length) ctx.methodBlocks.set(task.id, r.blocks);
    if (wt && r.blocks.length) return { reject: `Not taken over, the production contract does not allow this: ${describeHits(r.blocks)}`, settle() {} };
    const over = room.ok ? [] : [{ key: `MTH-04|${ctx.proof}|assets`, ruleId: "MTH-04", pillarId: ctx.proof, tier: "block", file: added.find(isAssetFile) || added[0], files: added.filter(isAssetFile), line: null, detail: room.reason }];
    const hits = [...r.hits, ...over];
    return {
      reject: null,
      settle() {
        g.noteDebt(ctx.projectId, hits, { checked: files, jobId: ctx.id });
        if (r.inherited?.length) ctx.notes.push(`${dept.name}: already there before this job, so not counted as new: ${describeHits(r.inherited)}`);
        if (ctx.proof && room.ok) g.noteProofAssets(ctx.projectId, ctx.proof, added);
        if (brief.produces) g.noteDelivery(ctx.projectId, brief.produces, { files, taskId: task.id });
        if (hits.length)
          ctx.notes.push(`${dept.name}: open production debt, the gate stays closed until it is settled: ${describeHits(hits)}`);
      },
    };
  }

  // ==== Workers — one task from claim to integration, with bounded retries ====
  const NOT_NOW = /\b(?:not signed in|protocol|wind_down|end_now|update restart|quota|cap|rate[- ]?limit|exhausted|save|no eligible)\b/i;

  const fullTilt = () => store.getProtocol() === "full_tilt";
  /** May this job's tasks and departments overlap in time? Each writer then has its own worktree; everything else is serial. */
  const parallelJob = (ctx) => (ctx.isolated || ctx.readOnlyJob) && fullTilt();
  /** HST-25: the seat was turned away (no quota, or signed out). Nobody's failed attempt: the work moves on, and the launch is given back. */
  const seatGone = (r, cli = r?.cli) => r?.failureKind === "quota" || (r?.failureKind === "auth" && Boolean(cli)); // a local server's 401 has no login to go back to: an ordinary failed try
  /** Say it in the chat once per seat and job; Queen Bee's notes get it too. */
  function noteSeatGone(ctx, dept, r, who = "") {
    if (r.failureKind === "quota") { ctx.notes.push(`${r.providerId} ran out of quota, so its work moved to another seat`); return; }
    const p = orch().lastProviders?.[r.providerId];
    const key = `auth:${p?.cli || r.providerId}`;
    if (ctx.saidSeat.has(key)) return;
    ctx.saidSeat.add(key);
    const text = `${dept.name}${who}: ${p?.label || r.providerId} is not signed in, so its work goes to another seat.`;
    ctx.notes.push(text);
    say(ctx.threadId, `${text} Finished reports are kept. You can sign in at the top of Model Controls.`, { studioJobId: ctx.id });
  }
  const lockIf = (on, key) => (on ? lockFor(key) : (fn) => fn());
  /** A scout type (audit) never writes: the orchestrator gives it no worktree, so it must look at the job's branch. */
  const isReadOnly = (brief) => brief.readOnly === true || isScoutItem({ taskType: brief.taskType });

  function workerPrompt(ctx, dept, brief, { attempt, feedback }) {
    const inPlace = !ctx.isolated || ctx.readOnlyJob;
    const reads = isReadOnly(brief);
    const extra = orch().projectExtraFolders?.(ctx.project) || [];
    return [
      `You are a worker of the "${dept.name}" department. Do exactly this task and nothing else. Do not start other agents or sub-agents.`,
      `Files you may change: ${(isReadOnly(brief) ? "" : [...(brief.sharedGrants?.length ? brief.sharedGrants : dept.owns)].join(", ")) || "none (read-only task)"}. A change anywhere else is rejected.`,
      brief.leaveAlone?.length && !isReadOnly(brief) ? `Leave these alone, even inside your folders: ${brief.leaveAlone.join(", ")}. ${inPlace ? "Do not touch them." : "A change there fails the task."}` : "",
      extra.length ? `Read-only reference folders (never write there): ${extra.join(", ")}` : "",
      inPlace && !reads ? "You work in the project folder itself. Other people may be editing it: leave files you did not need to change alone. Do not use git." : "",
      reads ? `You only read${inPlace ? ", in the project folder itself" : ""}. Git may be used for looking only (status, log, diff, show, blame). Never run a git command that changes a file, the index, a branch or the history.` : "",
      gate().roleCard(ctx.projectId, dept.name) && `\n${gate().roleCard(ctx.projectId, dept.name)}`,
      ctx.repair && !reads ? `\n## Repair of open findings\n${repairText(ctx)}` : "",
      missingNote(ctx) && `\n${missingNote(ctx)}`,
      `\n## Task\n${brief.task}`,
      `\n${NO_POPUP_RULES}`,
      feedback ? `\n## ${attempt > 1 ? `Attempt ${attempt}: what went wrong before` : "Once more: what happened before"}\n${feedback}` : "",
      `\n${RETURN_INSTRUCTION}`,
    ].filter(Boolean).join("\n");
  }

  /**
   * One Pollen Queue task: claim, launch, audit, integrate; up to three attempts. A seat without quota and a merge conflict
   * with a sibling are nobody's failed attempt: the task moves to the next seat, or is redone on top of the merged work.
   */
  async function runTask(ctx, task) {
    const dept = rows().getDepartment(task.deptId);
    if (!dept) return finishTask(ctx, task, null, { status: "blocked", summary: "This department no longer exists." });
    const brief = readBrief(task);
    if (ctx.gateMode === "read_only" || ctx.readOnlyJob) brief.readOnly = true; // MTH-04, HST-28: enforced here, whatever the Lead planned
    if (ctx.gateMode === "docs" && brief.docs !== true) brief.readOnly = true; // v1.3.0: this job may only write the documents the user approved
    if (ctx.repair && !isReadOnly(brief)) {
      const mine = repairFor(ctx.project, dept.id, ctx.repair);
      brief.sharedGrants = openRepair(ctx.projectId, mine); // MTH-04: nothing but the files of the open findings
      if (!brief.sharedGrants.length) return finishTask(ctx, task, null, { status: "blocked", summary: oneLine(`Not started: ${nothingToRepair(ctx, mine)}`, SUMMARY_CHARS) });
    }
    const grants = brief.sharedGrants || [];
    const mayGo = () => (brief.docs === true ? stillApproved(ctx, dept.id, "files", grants) : stillApproved(ctx, dept.id, "own"));
    if (brief.docs === true && !mayGo()) return finishTask(ctx, task, null, { status: "blocked", summary: "Not started: your approval of these files does not count any more, because the permission mode or the departments changed. Try it again to approve them anew." });
    if (grants.some((g) => isServerContractFile(g, ctx.project.path))) return finishTask(ctx, task, null, { status: "blocked", summary: `Not started: ${CONTRACT_WHY}.` }); // MTH-02: also a task saved by an older version
    if (grants.some(insideGitFolder)) return finishTask(ctx, task, null, { status: "blocked", summary: `Not started: ${GIT_FOLDER_WHY}.` }); // v1.1.10: a task saved by an older version
    const readOnly = isReadOnly(brief);
    const image = brief.taskType === "image_gen"; // HST-12: a picture goes to a real generator, so a named seat never decides it
    if (ctx.readOnlyJob && image) return finishTask(ctx, task, null, { status: "blocked", summary: "Not started: this job is read-only, and a picture would write a file." });
    if (image && (brief.provider || brief.model) && !ctx.saidSeat.has(task.id)) {
      ctx.saidSeat.add(task.id);
      const why = `the picture "${oneLine(brief.name || brief.task, 60)}" goes to a free picture generator, not to ${[brief.provider, brief.model].filter(Boolean).join(" ")}: a named seat does not count for pictures`;
      ctx.notes.push(`${dept.name}: ${why}`);
      say(ctx.threadId, `${dept.name}: ${why}.`, { studioJobId: ctx.id });
    }
    // Always in this order: department, shared files, project folder. Two tasks that took them the other way round could wait forever.
    return lockIf(!parallelJob(ctx), `dept:${dept.id}`)(() => lockIf(grants.length > 0, `shared:${ctx.projectId}`)(() => lockIf(!ctx.isolated && !readOnly, `write:${ctx.projectId}`)(async () => {
      if (ctx.repair && !readOnly) { // the task before this one may have settled some of these files while this one waited for its turn
        const left = openRepair(ctx.projectId, grants);
        if (!left.length) return finishTask(ctx, task, null, { status: "blocked", summary: oneLine(`Not started: ${nothingToRepair(ctx, grants)}`, SUMMARY_CHARS) });
        grants.splice(0, grants.length, ...left);
      }
      if (!readOnly && !dept.owns.length && !grants.length)
        return finishTask(ctx, task, null, { status: "blocked", summary: "This department owns no folders yet, so it cannot write files." });
      if (!readOnly && ctx.isolated && settleFence({ files: brief.files, leaveAlone: brief.leaveAlone, owns: grants.length ? grants : dept.owns }).closed) // HST-14: every try would fail, so none is paid for
        return finishTask(ctx, task, null, { status: "blocked", summary: oneLine(`Not started: "leaveAlone" covers every folder this task may write (${brief.leaveAlone.join(", ")}). Name the files it has to change in "files", or make the fence smaller.`, SUMMARY_CHARS) });
      let wt = null;
      let feedback = ctx.approach[task.id] || ""; // WRK-29: "Try a Different Approach" tells the bee what failed before
      let last = "";
      const tries = []; // WRK-29: one entry per failed attempt
      const attempts = []; // v2.14.0: what each of them said and which bee it was, for a stuck-bug council
      const denials = new Map(); // WRK-30: seat -> how often it was refused a tool for this task
      /** WRK-30: every try or seat is used up. The task stays open for Resume when the whole job ends without a result. */
      const endDenied = (giveBack, why, workerId, patch = {}) => {
        ctx.denied.add(task.id);
        giveBack({ status: "blocked", summary: oneLine(why, SUMMARY_CHARS), ...patch });
        ctx.notes.push(`${dept.name}: ${oneLine(why, 300)}`);
        return { task, ok: false, status: "blocked", summary: why, workerId };
      };
      let conflicts = 0;
      let redo = false;
      let maxAttempts = STUDIO_MAX_ATTEMPTS;
      let filesBefore = null; // WRK-29, Checkpointed: how the files stood right before the current try; null = not known
      let snapshotId = null; // Checkpointed: the files before this task's FIRST bee, so a later bee never hides what an earlier one changed
      try {
        for (let n = 1; n <= maxAttempts;) {
          if (noMore(ctx)) return { task, ok: false, halted: true };
          ctx.methodBlocks.delete(task.id); // MTH-09: only what the last try was refused for counts
          const pass = admitTask(ctx, dept, brief, readOnly);
          if (!pass.ok) {
            ctx.notes.push(`${dept.name}: a task was not started. ${pass.reason}`);
            return finishTask(ctx, task, null, { status: "blocked", summary: oneLine(pass.reason, SUMMARY_CHARS) });
          }
          const room = reserveAttempt({ jobBudget: ctx.budget, estimatedCalls: 1 });
          if (!room.ok) pass.refund?.();
          if (!room.ok)
            return finishTask(ctx, task, null, { status: "blocked", summary: `The job reached its limit of ${ctx.budget.maxLaunches} AI launches.` });
          const workerId = `w_${newId(ctx.id.slice(-6))}`;
          const claim = rows().claimTask(task.id, workerId);
          if (!claim.ok) {
            pass.refund?.();
            room.reservation.release();
            return { task, ok: false, status: "skipped", summary: claim.error };
          }
          ctx.claims.set(task.id, claim.claimToken);
          ctx.queued.add(workerId);
          const attempt = claim.task.attempt;
          // Only the holder of the claim may hand the task back. A Stop takes the claim away, so a late answer cannot overwrite its status.
          const giveBack = (patch) => {
            if (ctx.claims.get(task.id) === claim.claimToken) {
              ctx.claims.delete(task.id);
              rows().releaseTask(task.id, claim.claimToken, patch);
              pollenChanged(ctx, dept.id);
            }
          };
          pollenChanged(ctx, dept.id);
          let r = null;
          let conflict = false;
          let launched = false;
          const onHandle = launchHook(ctx, dept.id, room.reservation);
          /** MTH-09: how many bees that may write really started in this job. A Lead, a read-only bee and a seat that was turned away never count. */
          const countWriter = (n) => { if (!readOnly) save(ctx, { spent: { writers: Math.max(0, (rows().getJob(ctx.id)?.spent?.writers || 0) + n) } }); };
          try {
            if (snapshotId && n <= 2) filesBefore = await changedSince(snapshotId);
            if (!ctx.isolated && !readOnly && !snapshotId) {
              const snap = await takeSnapshot(ctx.project, { owns: [...new Set([...dept.owns, ...grants])], jobId: ctx.id, runId: workerId, attempt });
              if (!snap.ok) {
                giveBack({ status: "blocked", summary: snap.message });
                return { task, ok: false, status: "blocked", summary: `Not started: ${snap.message}` };
              }
              snapshotId = snap.snapshotId;
              filesBefore = new Map();
            }
            if (wt) { // a retry starts from what the job looks like now, never on top of a rejected attempt
              const mine = await worktrees.commitSnapshot(ctx.project.path, wt.ownerId, `Studio attempt ${attempt} (set aside)`);
              const head = await lockFor(`merge:${ctx.id}`)(() => worktrees.commitSnapshot(ctx.project.path, ctx.integration.ownerId, "Studio integration", { refuseLarge: true }));
              await worktrees.resetTo({ worktreePath: wt.path, commitSha: head.head, expectedBranch: wt.branch });
              if (redo) feedback += `\nYour earlier version is kept as commit ${mine.head}: look at it with "git show ${mine.head}".`;
            }
            redo = false;
            if (noMore(ctx)) {
              giveBack({ status: halted(ctx) ? "paused_on_restart" : "queued", attempt: attempt - 1 });
              return { task, ok: false, halted: true };
            }
            const item = {
              task: workerPrompt(ctx, dept, brief, { attempt: n, feedback }), name: brief.name || `${oneLine(dept.name, 24)} bee`, taskType: brief.taskType || "code",
              ...(image ? { provider: null } : { provider: brief.provider || null, ...(brief.provider || brief.model ? { seatChoice: "lead" } : {}), ...(brief.model ? { model: brief.model } : {}) }), effort: effortForAttempt(brief.effort, n), readOnly, deptId: dept.id, specialty: effectiveSpecialty(dept), ...(grants.length ? { sharedGrants: grants } : {}),
              ...(readOnly && brief.needsShell ? { needsShell: true } : {}), // WRK-41
              ...(cleanContextTokens(brief.contextTokens) ? { contextTokens: brief.contextTokens } : {}), // CTX-12
              ...(ctx.isolated && !ctx.readOnlyJob ? (readOnly ? { reviewCwd: ctx.integration.cwd } : { worktree: true }) : {}),
              studio: { workerId, jobId: ctx.id, taskId: task.id, deptId: dept.id, attempt: n, title: oneLine(brief.task, 400), files: brief.files || [], refusedSeats: [...denials].filter(([, c]) => c >= 2).map(([id]) => id), directive: ctx.directive, snapshotId, ...(ctx.proof ? { proof: ctx.proof } : {}), ...(ctx.repair ? { repair: ctx.repair } : {}), ...(brief.docs === true ? { docs: approvedFor(ctx, dept.id) } : {}), paths: grants.length ? grants : dept.owns, onHandle: (h) => {
                if (!launched) countWriter(1);
                launched = true;
                onHandle(h);
              } },
            };
            const res = await orch().runWorkers({ threadId: ctx.threadId, items: [item], project: ctx.project, turn: ctx.turn, approved: mayGo, ...(ctx.isolated && !readOnly ? { baseRef: ctx.integration.branch, reuseWorktree: wt } : {}) });
            r = res[0] || { ok: false, error: "the worker did not start" };
            // A seat without quota or without a sign-in did no work, so its launch is given back, a limited number of times per job (HST-10).
            if (seatGone(r)) refundQuota(ctx, dept.id, room.reservation);
            if (seatGone(r) && launched) countWriter(-1);
          } catch (e) {
            r = { ok: false, error: String(e?.message || e) };
          } finally {
            room.reservation.release();
            ctx.queued.delete(workerId);
            if (!launched || seatGone(r)) pass.refund?.();
          }
          if (r.worktree) wt = { ...r.worktree };
          if (launched && !readOnly && r.providerId) { // v2.13.0: the exact models too, for a code check by a council
            const model = store.getWorker?.(workerId)?.model || "";
            const builders = rows().getJob(ctx.id)?.spent?.builders || [];
            if (!builders.some((b) => b.provider === r.providerId && b.model === model)) save(ctx, { spent: { builders: [...builders, { provider: r.providerId, model }] } });
          }
          if (launched && !readOnly && r.providerId && !ctx.makers.has(providerFamily(r.providerId))) {
            ctx.makers.add(providerFamily(r.providerId));
            save(ctx, { spent: { makers: [...ctx.makers] } });
          } // whoever built it never reviews its proof
          const said = r.failureKind === "auth" ? "" : String(r.text || "").trim(); // HST-25: a login error is nobody's answer
          if (said || r.usage) {
            try {
              store.addMessage(dept.threadId, { role: "worker", text: said && r.failureKind === "tool_denied" ? partialText(said) : said || r.error || "No answer.", meta: { studio: true, jobId: ctx.id, workerId, providerId: r.providerId || null, model: store.getWorker?.(workerId)?.model || null }, usage: r.usage });
            } catch { /* the thread was removed meanwhile */ }
          }
          if (r.blocked && r.userStopped && !halted(ctx) && noMore(ctx)) { // it never started: the job is pausing, so the task waits for Resume
            giveBack({ status: "paused_on_restart", attempt: attempt - 1 });
            return { task, ok: false, halted: true };
          }
          if (halted(ctx) || r.stopped || r.userStopped) {
            giveBack({ status: registry.get(ctx.id)?.status === "parked" ? "paused_on_restart" : "cancelled", summary: "Stopped." });
            return { task, ok: false, halted: halted(ctx), status: "cancelled", summary: stoppedText(r.stoppedBy || ctx.stoppedBy), workerId };
          }
          if (r.blocked && !r.blockedByWorker) {
            const why = r.reason || r.error || "not started";
            if (r.blockedAsset)
              return waitForAsset(ctx, dept, task, giveBack, { why, attempt, resetsAt: r.resetsAt || null, estimated: r.resetEstimated === true, workerId });
            if (r.gateBlocked) {
              giveBack({ status: "blocked", summary: oneLine(why, SUMMARY_CHARS), attempt: attempt - 1 });
              ctx.notes.push(`${dept.name}: a task was not started. ${why}`);
              return { task, ok: false, status: "blocked", summary: why, workerId };
            }
            if (r.toolDenied) return endDenied(giveBack, r.seatBlocked ? `${why} The refused call: ${last}` : `A tool call was refused and no other seat is free: ${last}`, workerId, { attempt: attempt - 1 });
            if (r.seatBlocked) { // HST-18: the Lead's own choice cannot run. Only this task ends, and the user reads why
              giveBack({ status: "blocked", summary: oneLine(why, SUMMARY_CHARS), attempt: attempt - 1 });
              ctx.notes.push(`${dept.name}: "${oneLine(brief.name || brief.task, 60)}" was not done. ${why}`);
              say(ctx.threadId, `${dept.name}: "${oneLine(brief.name || brief.task, 60)}" is blocked. ${why} ${!image && (brief.provider || brief.model) ? "Free that seat in Model Controls, or ask Queen Bee for this task again without a fixed seat." : "Free a seat that can do it in Model Controls, then ask Queen Bee for this task again."}`, { studioJobId: ctx.id, seatBlocked: true });
              return { task, ok: false, status: "blocked", summary: why, workerId };
            }
            if (r.quotaExhausted) ctx.quotaOut = true;
            if (r.signedOut) ctx.signedOut = true;
            if ((r.quotaExhausted || r.signedOut || NOT_NOW.test(why) || why.startsWith(STUDIO_ISOLATION_LOST)) && !r.directiveBlocked) {
              parkJob(ctx, why);
              giveBack({ status: "paused_on_restart", summary: why, attempt: attempt - 1 });
              return { task, ok: false, halted: true };
            }
            giveBack({ status: "blocked", summary: why });
            return { task, ok: false, status: "blocked", summary: why, workerId };
          }
          const leftovers = snapshotId && !r.ok ? await checkLeftovers(ctx, dept, snapshotId, grants, brief) : "";
          if (r.blockedByWorker) {
            const ret = parseWorkerReturn(said, { scrub });
            const reason = neutralizeReturnLabels(ret.blocked || r.reason, { scrub });
            giveBack({ status: "blocked", summary: `Question: ${reason}` });
            return { task, ok: false, status: "blocked", summary: "The worker needs an answer.", ret: { ...ret, blocked: reason }, workerId };
          }
          last = oneLine(neutralizeReturnLabels(r.error || said, { scrub }) || "the worker failed", SUMMARY_CHARS); // no return follows a failed try, so its prose must not look like one
          let raw = r.error || said || last;
          if (seatGone(r)) { // the next seat takes over at once; when none is left the launch above answers quotaExhausted or signedOut
            if (!brief.provider || image) noteSeatGone(ctx, dept, r);
            if (leftovers) feedback = leftovers;
            giveBack({ status: "queued", summary: last, attempt: attempt - 1 });
            continue;
          }
          if (r.ok) {
            try {
              const audit = readOnly || (!wt && ctx.isolated) ? { ok: true, files: [], violations: [], outside: [], fenced: [] } : await auditWorker(ctx, dept, wt, snapshotId, grants, brief);
              noteOutside(ctx, dept, audit.outside);
              noteFenced(ctx, dept, audit.fenced);
              store.upsertWorker?.({ id: workerId, files: audit.files.slice(0, 50), attempt: n });
              if (!audit.ok) {
                last = audit.error || [
                  audit.violations.length ? `Changed files this department does not own: ${audit.violations.slice(0, 8).map((v) => `${v.path} (${v.deptId ? `owned by ${rows().getDepartment(v.deptId)?.name || v.deptId}` : v.reason})`).join(", ")}` : "",
                  audit.fenced?.length ? `Changed files this task was told to leave alone: ${audit.fenced.slice(0, 8).join(", ")}` : "",
                ].filter(Boolean).join(". ");
                raw = last;
              } else if (brief.requestedBy && !readOnly && !audit.files.length) { // HST-32: asking again would only pay for the same answer (Isolated: an empty copy is already gone here)
                const clean = !tries.length; // after a rejected try, "nothing changed" is a failure and never settles the request
                const summary = oneLine(`${clean ? `${NO_CHANGE}: it may already have been right.` : `Not done: a try was rejected (${oneLine(attempts.at(-1)?.error || "no reason was kept", 160)}), and the next one changed nothing.`} The bee said: ${oneLine(neutralizeReturnLabels(said, { scrub }), 300) || "nothing"}`, SUMMARY_CHARS);
                giveBack({ status: "blocked", summary });
                tellLead(ctx, dept, `the file request "${oneLine(brief.name || brief.task, 60)}" changed no file`, brief.requestedBy);
                return { task, ok: false, status: "blocked", summary, ret: parseWorkerReturn(said, { scrub }), workerId };
              } else {
                const methods = checkMethods(ctx, dept, task, brief, wt, audit);
                if (methods.reject) throw new Error(methods.reject);
                const merged = wt ? await integrateWorker(ctx, wt) : null;
                methods.settle();
                if (merged?.commit) save(ctx, { spent: { integrationHead: merged.commit } });
                const ret = parseWorkerReturn(said, { scrub }); // HST-14: read from the whole reply, before anything is flattened or clipped
                giveBack({ status: "done", summary: returnSummary(ret, SUMMARY_CHARS), verdict: null, snapshotId, ...(merged ? { baseCommit: merged.before || null, headCommit: merged.commit || null } : {}) });
                return { task, ok: true, status: "done", summary: ret.body, ret, files: readOnly ? [] : audit.files, workerId };
              }
            } catch (e) {
              conflict = Boolean(e?.conflicts?.length);
              last = conflict ? `Conflicts with work that was integrated meanwhile: ${e.conflicts.slice(0, 8).join(", ")}` : oneLine(e?.message || e, SUMMARY_CHARS);
              raw = last;
            }
          }
          if (r.failureKind === "tool_denied") {
            denials.set(r.providerId, (denials.get(r.providerId) || 0) + 1);
            if (n >= maxAttempts) return endDenied(giveBack, `Not finished after ${n} attempts: ${last}`, workerId);
          }
          if (r.timedOut) maxAttempts = STUDIO_TIMEOUT_ATTEMPTS;
          const refused = ctx.methodBlocks.get(task.id) || null; // the card shows a few of them, the next bee needs all
          feedback = [r.timedOut ? hungRunFeedback(r) : r.failureKind === "tool_denied" ? deniedFeedback(r) : refused ? `Not taken over, the production contract does not allow this. Fix every one of these: ${describeHits(refused, MAX_DRAWN_FILES)}` : last, leftovers].filter(Boolean).join("\n");
          if (conflict && conflicts < STUDIO_CONFLICT_RETRIES) { // not a failed attempt: redo it on top of the sibling's work
            conflicts++;
            redo = true;
            feedback = `${last}. Your folder now holds the current state with that work in it. Do your task again on top of it and keep the other change.`;
            giveBack({ status: "queued", summary: last, attempt: attempt - 1 });
            continue;
          }
          redo = conflict || Boolean(r.timedOut && r.diffStat?.empty !== true); // the retry is told where the set-aside work is
          const excluded = excludedKind({ failureKind: r.failureKind, timedOut: r.timedOut, stalled: r.stalled, conflict });
          tries.push({ excluded, signature: excluded ? "" : failureSignature({ text: raw }), diffHash: excluded || n > 2 ? null : await attemptDiffHash(ctx, wt, readOnly ? null : snapshotId, filesBefore) });
          attempts.push({ n, workerId, error: failureTail({ stderr: raw }, { scrub, max: 600 }) });
          const stuck = decideTask(tries, { last: n >= maxAttempts });
          const again = n < maxAttempts && !stuck.stop;
          giveBack({ status: again ? "queued" : "failed", summary: last });
          if (stuck.stop)
            noteStuck(ctx, { trigger: stuck.trigger, taskId: task.id, deptId: dept.id, title: brief.name || oneLine(brief.task, 90), error: last, tail: failureTail({ stderr: raw }, { scrub }), tries: n, attempts, drawn: drawnOnly(ctx, refused) });
          if (!again)
            return { task, ok: false, status: "failed", summary: `Failed after ${n} attempts: ${last}${stuck.stop ? ` This task is stuck${ctx.readOnlyJob ? "" : ", so the user is asked how to go on"}. Do not plan it again.` : ""}`, workerId };
          n++;
        }
        return { task, ok: false, status: "failed", summary: last };
      } finally { await dropWorktree(ctx, wt); } // merged or empty ones go, unmerged edits always stay
    })));
  }

  // ---- Stuck loop (WRK-29): what a failed try leaves behind. The card itself comes when the job is over ----
  /** Checkpointed: every file that differs from the task's snapshot right now, path -> its hash (null = deleted). null = not completely known. */
  async function changedSince(snapshotId) {
    try {
      const cmp = await snapshots.compareSnapshot({ snapshotId });
      if (!cmp.ok || cmp.changedInOwns.some((c) => c.status !== "deleted" && !c.afterHash)) return null;
      return new Map(cmp.changedInOwns.map((c) => [c.relPath, { before: c.beforeHash ?? null, after: c.afterHash ?? null }]));
    } catch { return null; }
  }
  /**
   * What one failed try changed itself, as a hash; null = nothing, or not completely known, which never counts as "the same change".
   * An Isolated try starts from a clean branch. In the project folder the earlier tries are still there, so only what moved between
   * the state right before this try (filesBefore) and now belongs to it.
   */
  async function attemptDiffHash(ctx, wt, snapshotId, filesBefore = null) {
    try {
      if (wt) {
        const d = await worktrees.diff(ctx.project.path, wt.ownerId, { baseRef: ctx.integration.branch });
        return d.diff && !d.truncated ? sha256(d.diff) : null;
      }
      const files = snapshotId && filesBefore ? await changedSince(snapshotId) : null;
      if (!files) return null;
      const own = [];
      for (const f of new Set([...filesBefore.keys(), ...files.keys()])) {
        const original = (files.get(f) || filesBefore.get(f)).before; // a file that is on one list only stands at its original on the other side
        const from = filesBefore.has(f) ? filesBefore.get(f).after : original;
        const to = files.has(f) ? files.get(f).after : original;
        if (from !== to) own.push([f, from, to]);
      }
      return own.length ? sha256(JSON.stringify(own.sort((a, b) => (a[0] < b[0] ? -1 : 1)))) : null;
    } catch { return null; }
  }
  /** MTH-09: the refused files, when the contract refused nothing but shapes and labels drawn in code. Else null: no button can help there. */
  const drawnOnly = (ctx, blocks) => (blocks?.length ? gate().drawnFiles(ctx.projectId, blocks) : null);
  /** Remember one stuck piece of work on the job. The raw output stays in the saved row and never reaches /api/state. */
  function noteStuck(ctx, { trigger, taskId = null, deptId = null, title, error = "", tail = "", tries = 0, file = null, previousJob = false, attempts = [], drawn = null }) {
    const id = newId("stk");
    ctx.stuck = { ...(rows().getJob(ctx.id)?.spent?.stuck || {}) }; // a click may have changed an older entry meanwhile
    ctx.stuck[id] = { id, trigger, taskId, deptId, title: oneLine(title, 160), error: oneLine(failureTail({ stderr: error }, { scrub }), 300), tail, tries, at: now(), offered: false, investigated: false, settled: null, ...(file ? { file } : {}), ...(previousJob ? { previousJob: true } : {}), ...(attempts.length ? { attempts } : {}), ...(drawn ? { contractFiles: drawn.files, contractRevision: drawn.revision } : {}) };
    save(ctx, { spent: { stuck: ctx.stuck } });
    ctx.notes.push(`Stuck: ${oneLine(title, 120)}. ${ctx.readOnlyJob ? "Do" : "The user is asked how to go on, so do"} not send the same work out again`);
  }

  /** v2.9.0 (HST-12): no picture generator is free. This one task waits (no attempt is used); the job and every unrelated task go on. */
  function waitForAsset(ctx, dept, task, giveBack, { why, attempt, resetsAt, estimated, workerId }) {
    const summary = oneLine(`${why}.${resetsAt ? ` The generator is back ${estimated ? "at about" : "at"} ${new Date(resetsAt).toISOString()}.` : ""} No paid service was used.`, SUMMARY_CHARS);
    giveBack({ status: "blocked_asset", summary, attempt: attempt - 1 });
    ctx.blockedAssets[task.id] = { resetsAt, estimated, reason: oneLine(why, 300), at: now() };
    save(ctx, { spent: { blockedAssets: ctx.blockedAssets } });
    ctx.notes.push(`${dept.name}: a picture waits for a generator${resetsAt ? ` (${estimated ? "about " : ""}${new Date(resetsAt).toISOString()})` : ""}. Nothing drawn in code may stand in for it`);
    return { task, ok: false, status: "blocked_asset", summary, workerId };
  }

  function finishTask(ctx, task, token, patch) {
    rows().updateTask(task.id, patch);
    pollenChanged(ctx, task.deptId);
    return { task, ok: patch.status === "done", status: patch.status, summary: patch.summary };
  }
  /** Remove a worker's worktree once its work is in the job's branch. Unintegrated edits are always kept. */
  async function dropWorktree(ctx, wt) {
    if (!wt) return;
    try {
      await lockFor(`merge:${ctx.id}`)(() => worktrees.removeSafe(ctx.project.path, wt.ownerId, { baseRef: ctx.integration.branch }));
    } catch { /* kept: nothing is lost */ }
  }

  // ==== Leads — plan, start the bees, judge the results, report back ====
  function leadFrame(ctx, dept, brief) {
    const others = ownership(ctx.project).departments.filter((d) => d.id !== dept.id);
    const mem = memoryOn(ctx.project, dept) ? rows().listActiveMemory(dept.id) : [];
    return [
      `You are the Lead of the "${dept.name}" department. You are read-only: you plan and review, your workers edit. Never start agents or sub-agents yourself.`,
      dept.scope ? `Scope: ${dept.scope}` : "",
      `Folders you own: ${dept.owns.join(", ") || "none yet (your workers can only read)"}`,
      others.length ? `Other departments (never plan work in their folders): ${others.map((d) => `${d.name} [${d.owns.join(", ") || "none"}]`).join("; ")}` : "",
      gate().roleCard(ctx.projectId, dept.name) && `\n${gate().roleCard(ctx.projectId, dept.name)}${GATE_MODE_TEXT[ctx.gateMode] || ""}`,
      ctx.repair ? `- ${repairText(ctx)}` : "",
      mem.length ? `\n## Department memory\n${mem.map((m) => `- (${m.kind}) ${m.text}`).join("\n")}` : "",
      `\n${NO_POPUP_RULES}`,
      ctx.readOnlyJob ? `\n${READ_ONLY_JOB}` : "",
      `\n## Brief from Queen Bee\n${brief}`,
    ].filter(Boolean).join("\n");
  }
  const READ_ONLY_JOB = "This whole job is read-only: no task can change a file, and nothing is committed or merged. Plan only tasks that read, check and report. A picture task, a task with files to change and a SHARED_FILE_REQUEST are not started.";
  /** v2.12.2 (HST-18): the seats a Lead may name right now, with their models, and the ones that would only block a task. */
  async function seatGuide() {
    let st;
    try { st = await orch().routerState(); } catch { return ""; }
    const out = new Set(orch().quotaExcluded?.() || []);
    const free = [];
    const shut = [];
    for (const p of (st.order || Object.keys(st.providers)).map((id) => st.providers[id])) {
      const why = workerSeatBlock(p, st) || (out.has(p.id) ? "out of quota" : null);
      if (why === "not configured" || why === "unavailable") continue;
      if (why) shut.push(`${p.id} (${why})`);
      else free.push(`"${p.id}" (${seatModels(p).slice(0, 6).join(", ") || "its own model"}${p.noReadOnly === true ? "; never for read-only tasks" : p.readOnlyShell === true ? "; has a read-only shell" : ""})`);
    }
    const shells = Object.values(st.providers).filter((p) => p?.readOnlyShell === true && !workerSeatBlock(p, st) && !out.has(p.id)).map((p) => p.id); // WRK-41
    return `Leave "provider" and "model" out and the best free seat is picked; that is right for almost every task. When the brief or the work really needs one seat, name it: "provider": "<seat id>" and, if it matters, "model": "<model id>" (a model only together with its provider). It is honored exactly, for read-only tasks too: when that seat cannot take the task, the task is blocked and no other seat steps in. Free now: ${free.join("; ") || "none"}.${shut.length ? ` Not free, so do not name them: ${shut.join(", ")}.` : ""} Pictures ("image_gen") ignore both. An "audit" task is always read-only, whatever "readOnly" says, and a read-only bee can only open and search files. When a read-only task has to run commands (git log, a test run that writes nothing), add "needsShell": true: it then only goes to a seat with a read-only shell (${shells.length ? `free now: ${shells.join(", ")}` : "none is free now, so do not plan such a task"}).`;
  }
  const leadPlan = (ctx, seats = "") => [
    "\n## Now: plan the work", `Read the code you need, then list 1 to ${MAX_TASKS_PER_PLAN} tasks. ${parallelJob(ctx) ? ctx.readOnlyJob ? "Independent tasks run at the same time. They all read the project folder itself." : "Independent tasks run at the same time, each worker in its own git worktree, and are merged as they finish." : "They run one after another in this order, so a later task sees the earlier ones."} Write each task so a worker who sees nothing else can do it, and give each one its own short name.`,
    'A task that builds on another one lists that task in "needs" by name: it starts only after it is done and then sees its result. In "files" list the files or folders a task will change: tasks that share one run one after the other. Split the work so that most tasks need neither. A read-only task without "needs" waits for the writing tasks listed before it.',
    'Use "leaveAlone" only for files inside your own folders that a task might touch by mistake. Never list a path there that the task has to change.',
    'Only a task that really gains from Fable 5.2 (story or creative writing, game design systems, dense documents) may add "provider": "fable". Never use it for routine code, builds or bulk reads.',
    '"contextTokens" is optional: a whole number, only for a task that needs a smaller or bigger context than its model\'s default.',
    seats,
    LEAD_NO_POPUP_RULE,
    "DEPT_DISPATCH:", "```json", '{"tasks": [{"name": "<short, unique>", "task": "<complete instructions and how to check them>", "taskType": "code|test|docs|audit|image_gen", "effort": "low|medium|high", "readOnly": false, "needsShell": false, "provider": "<optional seat id>", "model": "<optional model id of that seat>", "needs": ["<task name>"], "files": ["<file or folder>"], "leaveAlone": ["<file or folder this task must not touch>"], "contextTokens": 200000, "produces": "<optional: the obligation id of the production contract this task delivers>"}]}', "```",
    'Final pictures and textures are "image_gen" tasks: they go to a real picture generator, never to code that draws shapes. When no generator is free, only that task and the tasks that need it wait.',
    "When a file outside your folders must change (a shared path, an unowned file or a file of another department), ask for it separately. The department that owns it makes the edit; nobody can grant your workers write access there. So write the exact change, complete enough for somebody who sees nothing else, and never ask for permission:",
    "SHARED_FILE_REQUEST:", "```json", '{"paths": ["<file>"], "task": "<exact change, ready to carry out>", "reason": "<why>"}', "```",
  ].filter(Boolean).join("\n");
  const LEAD_REVIEW = (climb) => [
    "\n## Now: review", "Check the results against the brief and the user's request. Look at the files, not only at the summaries. Then report honestly; say what was not checked.",
    "DEPT_REPORT:", "```json", '{"status": "done|rework|blocked", "summary": "<what changed, what was verified, what is open>", "memory": [{"kind": "rule|decision|note", "text": "<lasting fact worth knowing next time>"}]}', "```",
    'With "rework" also append a DEPT_DISPATCH section in the planning format with only the missing tasks. A task that does the work of one that failed or was blocked names it: "replaces": ["<name of that task>"]. The old task then counts as settled once the new one is done.',
    climb ? 'If a measurable goal is left that is worth repeated tries, you may append DEPT_PROPOSE_CLIMB: followed by a JSON climb spec (goal, kind, owns, verifier, limits). It only becomes a proposal: the user decides.' : "",
  ].filter(Boolean).join("\n");

  /** Which Lead read something: the department, its seat and that seat's own session. null = no session, so nobody remembers it. */
  const leadSeat = (dept, providerId, session) => (session ? `${dept.id}|${providerId}|${session}` : null);
  /** One Lead turn on the department's hidden thread. A seat that is out of quota or signed out hands the same turn to the next free seat. */
  async function lead(ctx, dept, leadTask, brief, tail) {
    let said = false;
    let denied = ""; // v2.12.2 (WRK-30): what the next try is told about the refused tool call
    const denials = new Map(); // seat -> how often it was refused a tool this turn
    const refusedSeats = () => [...denials].filter(([, n]) => n >= 2).map(([id]) => id);
    for (;;) {
      const st = await orch().routerState();
      const out = orch().quotaExcluded?.() || []; // read again every time: a seat whose rest is over may lead again
      const pick = pickLead(st, { explain: true, dept, queenProviderId: queenProviderId(), exclude: out, refused: refusedSeats() });
      const pin = st.providers?.[dept.modelPin?.providerId] || null;
      if (pin?.needsSignIn === true && pin.enabled !== false && !pick.pinned) { // HST-25: a Lead chosen by hand is never swapped because of a login
        ctx.signedOut = true;
        parkJob(ctx, `${pin.label || pin.id}, the Lead you pinned for ${oneLine(dept.name, 40)}, is not signed in. Sign in again, or take the pin off in Studio Setup`);
        return { ok: false, halted: true };
      }
      if (!pick.ok) {
        const work = `the ${oneLine(dept.name, 40)} Lead's work`;
        const signedOut = orch().authExcludedReason?.(work, { refused: refusedSeats() }) || null; // HST-25: said as it is, never as "out of quota"
        const spentOut = out.length ? orch().quotaExhaustedReason?.(work) || `Quota exhausted: ${pick.reason}` : null;
        const why = [signedOut, spentOut].filter(Boolean).join(". ") || (denied ? `${dept.name} Lead: a tool call was refused and no other seat is free` : pick.reason);
        if (out.length) ctx.quotaOut = true;
        if (signedOut) ctx.signedOut = true;
        parkJob(ctx, `${why}${pick.suggestedLabel ? ` (you can pin ${pick.suggestedLabel}: ${pick.suggestedReason})` : ""}`);
        return { ok: false, halted: true };
      }
      if (noMore(ctx)) return { ok: false, halted: true };
      const room = reserveAttempt({ jobBudget: ctx.budget, estimatedCalls: 1 });
      if (!room.ok) return { ok: false, error: `The job reached its limit of ${ctx.budget.maxLaunches} AI launches.` };
      if (pick.skippedNote) ctx.notes.push(`${dept.name} Lead: ${pick.skippedNote}`);
      if (!said) {
        said = true;
        try {
          store.addMessage(dept.threadId, { role: "user", text: tail.saved || tail.message, meta: { studio: true, jobId: ctx.id } });
        } catch { /* history only */ }
      }
      const workerId = `lead_${newId(ctx.id.slice(-6))}`;
      const ids = [workerId, `${workerId}_2`]; // _2: a session that could not be resumed starts once more
      for (const id of ids) ctx.queued.add(id); // so Stop also reaches a Lead that still waits for a free slot
      try {
        const r = await orch().runLead({
          threadId: dept.threadId, project: ctx.project, pick, cwd: workRoot(ctx), turn: ctx.turn, memoryOn: memoryOn(ctx.project, dept), sessionKey: ctx.id, workerId, contextTokens: cleanContextTokens(readBrief(leadTask).contextTokens),
          directive: ctx.directive, onHandle: launchHook(ctx, dept.id, room.reservation), readOnlyDirs: [...(orch().projectExtraFolders?.(ctx.project) || []), ...(typeof tail.message === "function" && reportRules(pick.provider?.runner).files ? [reportFiles.folder(ctx.id)].filter(Boolean) : [])], // HST-26: this job's reports, nothing else of the app's data
          record: { name: `${oneLine(dept.name, 30)} Lead`, deptId: dept.id, studioJobId: ctx.id, studioTaskId: leadTask.id, taskType: "lead", routingReason: oneLine(pick.reason, 300) }, task: tail.title,
          buildPrompt: ({ resuming, session = null }) => [resuming ? `You are still the Lead of "${dept.name}" (read-only).` : leadFrame(ctx, dept, brief), directiveBlock(ctx.directive), missingNote(ctx), typeof tail.message === "function" ? tail.message({ resuming, runner: pick.provider?.runner, seat: leadSeat(dept, pick.providerId, session) }) : tail.message, denied, tail.format].filter(Boolean).join("\n\n"),
        });
        if (seatGone(r, pick.provider?.cli)) { // before its text is read: half an answer is not a plan or a report, and a login error is neither
          refundQuota(ctx, dept.id, room.reservation);
          if (halted(ctx)) return { ok: false, halted: true };
          noteSeatGone(ctx, dept, { ...r, providerId: pick.providerId }, " Lead");
          continue;
        }
        // v2.8.3 (WRK-24): half an answer never enters the history; the line that replaces it keeps the reason and the usage
        const said = r.failureKind === "tool_denied" ? partialText(r.text) : r.stalled || r.timedOut ? `The Lead did not finish (${oneLine(r.error || "stalled", 300)}). The partial answer was not kept.` : r.text;
        if (r.text) {
          try {
            store.addMessage(dept.threadId, { role: "worker", text: said, meta: { studio: true, lead: true, jobId: ctx.id, providerId: pick.providerId, model: pick.model, ...(r.serviceTier ? { serviceTier: r.serviceTier } : {}) }, usage: r.usage });
          } catch { /* history only */ }
        }
        if (halted(ctx) || (r.stopped && noMore(ctx))) return { ok: false, halted: true };
        if (r.held || (r.blocked && !r.directiveBlocked && NOT_NOW.test(String(r.error || "")))) {
          parkJob(ctx, r.error || "nothing new starts right now");
          return { ok: false, halted: true };
        }
        if (r.failureKind === "tool_denied") { // WRK-30: named, then another seat, then a pause. Its text is never read as a plan or a report
          denials.set(pick.providerId, (denials.get(pick.providerId) || 0) + 1);
          denied = deniedFeedback(r);
          ctx.notes.push(`${dept.name} Lead: ${pick.providerId} was refused a tool call (${deniedWhat(r)})`);
          if ([...denials.values()].reduce((a, b) => a + b, 0) < STUDIO_MAX_ATTEMPTS) continue;
          parkJob(ctx, `${dept.name} Lead: a tool call was refused ${STUDIO_MAX_ATTEMPTS} times (${deniedWhat(r)})`);
          return { ok: false, halted: true };
        }
        // v2.8.3 (WRK-24): half an answer is not a plan or a report
        if (r.stalled || r.timedOut) return { ok: false, error: r.error || "the Lead stalled" };
        if (!r.ok && !r.text) return { ok: false, error: r.error || "the Lead did not answer" };
        const answer = parseLeadReply(r.text);
        for (const x of answer.dropped) tellLead(ctx, dept, x); // HST-33
        // HST-25: the text of a failed run counts only when it really holds a plan, a report or a request. Anything else is an error message
        if (!r.ok && !answer.tasks.length && !answer.report && !answer.sharedRequests.length) return { ok: false, error: r.error || oneLine(r.text, 300) };
        return { ok: true, ...answer, seat: leadSeat(dept, pick.providerId, r.sessionId) };
      } finally {
        room.reservation.release();
        for (const id of ids) ctx.queued.delete(id);
      }
    }
  }

  /**
   * v1.1.6 (HST-33): something a Lead asked for that does not happen as asked. Queen Bee reads it in the notes, the Lead in its next round. It
   * is saved with the job until both have read it, so a pause and a restart in between lose nothing.
   */
  function tellLead(ctx, dept, text, deptId = dept.id) {
    const note = `${dept.name}: ${text}`;
    ctx.notes.push(note);
    ctx.told.push({ deptId, text, note, lead: false, queen: false });
    save(ctx, { spent: { told: ctx.told } });
  }
  /** These notices were really read, by the Lead or by Queen Bee (who = "lead" | "queen"). What both have read is forgotten. */
  function toldRead(ctx, list, who) {
    if (!list.length) return;
    for (const x of list) x[who] = true;
    ctx.told = ctx.told.filter((x) => !x.lead || !x.queen);
    save(ctx, { spent: { told: ctx.told } });
  }

  /**
   * Queue the file changes nobody in this department owns. A path of another department goes to that department: its own bee makes the edit.
   * HST-32: a path with a wildcard, one outside the project, and a folder two departments fight over are refused by name.
   */
  function arbitrateShared(ctx, dept, leadTask, requests) {
    const made = [];
    if (ctx.readOnlyJob && requests.length) { ctx.notes.push(`${dept.name}: a request to change shared files was not started, because this job is read-only`); return made; } // HST-28
    if (ctx.gateMode === "docs" && requests.length) { ctx.notes.push(`${dept.name}: a request to change shared files was not started, because this job may only change the documents the user approved`); return made; }
    const own = ownership(ctx.project);
    let n = rows().listTasks(ctx.id).filter((t) => t.parentId === leadTask.id && readBrief(t).requestedBy).length;
    for (const req of requests) {
      const byOwner = new Map();
      for (const p of req.paths) {
        const clean = normalizeDeptPath(p);
        if (isServerContractFile(p, ctx.project.path) || (clean.ok && isServerContractFile(clean.path, ctx.project.path))) { // MTH-02
          tellLead(ctx, dept, `the request for "${oneLine(p, 80)}" was not started: ${CONTRACT_WHY}`);
          continue;
        }
        if (insideGitFolder(p)) { // v1.1.10
          tellLead(ctx, dept, `the request for "${oneLine(p, 80)}" was not started: ${GIT_FOLDER_WHY}`);
          continue;
        }
        const o = clean.ok ? resolveOwner(clean.path, own) : null;
        if (!o || o.reason === "invalid_path") {
          tellLead(ctx, dept, `the request for "${oneLine(p, 80)}" was not started: ${clean.message || "it is not a path inside the project"}`);
          continue;
        }
        if (o.reason === "conflict") {
          tellLead(ctx, dept, `the request for "${oneLine(p, 80)}" was not started: more than one department owns ${o.matchedPath}. The user has to settle that in Studio Setup`);
          continue;
        }
        const key = o.deptId || "";
        byOwner.set(key, [...(byOwner.get(key) || []), clean.path]);
      }
      for (const [owner, paths] of byOwner) {
        const target = owner || dept.id;
        const closed = [...new Set(paths.flatMap((p) => ownedInside(p, own)).filter((x) => !x.deptIds.includes(target) || x.deptIds.length > 1).map((x) => x.path))];
        const brief = { task: `${req.task}\n\nMake this edit yourself now, in these files or folders only: ${paths.join(", ")}${closed.length ? `\nOff limits, because other departments own them: ${closed.join(", ")}` : ""}${req.reason ? `\nWhy: ${req.reason}` : ""}\nThe ${oneLine(dept.name, 40)} department asked for it and cannot write there. Nobody can grant write access to another department, so do not answer with a permission or a plan. If the files are already right, change nothing and say so.`, name: `${oneLine(dept.name, 20)} request ${++n}`, taskType: "code", ...(owner ? {} : { sharedGrants: paths }), requestedBy: dept.id, needs: [], files: paths };
        made.push(enqueueTask({ jobId: ctx.id, deptId: target, parentId: leadTask.id, brief }));
        pollenChanged(ctx, target);
      }
    }
    return made;
  }

  /**
   * Work through one department's Pollen Queue. Isolated + Full Tilt: every task whose waits are over starts at once (the
   * orchestrator's slot pool and hardware guards decide when each bee really runs). Otherwise one task at a time. It never
   * returns while one of its tasks still runs, so nothing is left behind when the job pauses.
   */
  async function runTasks(ctx, dept, mine) {
    const running = new Map();
    const results = [];
    let stop = false;
    const start = (t) => running.set(t.id, runTask(ctx, t).catch((e) => {
      const why = oneLine(e?.message || e, SUMMARY_CHARS);
      const token = ctx.claims.get(t.id);
      if (token) {
        ctx.claims.delete(t.id);
        rows().releaseTask(t.id, token, { status: "failed", summary: why });
      } else rows().updateTask(t.id, { status: "failed", summary: why });
      return { task: t, ok: false, status: "failed", summary: why };
    }).then((r) => {
      running.delete(t.id);
      if (r.halted) {
        stop = true;
        return;
      }
      results.push(r);
      if (rows().getTask(t.id)?.status === "queued")
        rows().updateTask(t.id, { status: "failed" }); // never loop on one task
    }));
    for (;;) {
      if (ctx.park) drainQueued(ctx); // no seat left, or the settings changed: the waiting bees would only be turned away one by one
      if (!stop && !noMore(ctx)) {
        const tasks = mine();
        const status = new Map(tasks.map((t) => [t.id, t.status]));
        const briefs = tasks.map(readBrief);
        const waits = taskWaits(tasks.map((t, i) => ({ id: t.id, name: briefs[i].name, needs: briefs[i].needs, files: briefs[i].files, owns: briefs[i].owns, readOnly: isReadOnly(briefs[i]) })));
        const over = (id) => !running.has(id) && !OPEN_TASK.includes(status.get(id));
        const open = tasks.map((t, i) => ({ t, w: waits[i] })).filter(({ t }) => t.status === "queued" && !running.has(t.id));
        const lost = open.filter(({ w }) => w.needs.some((id) => over(id) && LOST_TASK.includes(status.get(id))));
        if (lost.length) { // their own dependents are found in the next pass
          for (const { t, w } of lost) {
            const asset = w.needs.every((id) => !LOST_TASK.includes(status.get(id)) || status.get(id) === "blocked_asset");
            results.push(finishTask(ctx, t, null, asset ? { status: "blocked_asset", summary: "Waits for a picture task it needs: no generator is free yet." } : { status: "skipped", summary: "Skipped: a task it needs did not finish." }));
          }
          continue;
        }
        // Asked again on every pass: the user may change the bee limit or the protocol while the department works.
        const cap = parallelJob(ctx) ? Math.max(1, orch().maxWorkers()) : 1;
        for (const { t, w } of open) {
          if (running.size >= cap) break;
          if (!w.needs.every((id) => over(id) && status.get(id) === "done") || !w.after.every(over)) continue;
          if (w.unknown.length)
            ctx.notes.push(`${dept.name}: a task needs "${oneLine(w.unknown.join(", "), 80)}", which is not in the plan, so it ran in list order`);
          if (w.circular.length)
            ctx.notes.push(`${dept.name}: a task and "${oneLine(w.circular.join(", "), 80)}" need each other, so it ran first`);
          start(t);
        } // waitGraph() leaves no circle, so something can always start
      }
      if (!running.size) return { results, halted: stop };
      await Promise.race(running.values());
    }
  }

  /** HST-26: what the bee of a saved task answered, whole and with its line breaks, from the chat of the department that ran it (also after a restart). A file request runs in the department that owns the file. */
  function savedReply(dept, task) {
    if (!task.workerId) return "";
    const m = (store.getMessages((rows().getDepartment(task.deptId) || dept).threadId) || []).findLast((x) => x?.role === "worker" && x.meta?.lead !== true && x.meta?.jobId === task.jobId && x.meta?.workerId === task.workerId);
    return m ? String(m.text || "") : "";
  }
  /** HST-26: the results of a department for its Lead: the text for the prompt, made for the seat that reads it, and a short one for the chat. */
  function reviewMessage(ctx, dept, tasks, results) {
    const items = tasks.map((t) => {
      const b = readBrief(t);
      const r = results.find((x) => x.task.id === t.id);
      const reply = parseWorkerReturn(savedReply(dept, t), { scrub });
      const ret = r?.ret || (reply.body || reply.proof || reply.stillOpen ? reply : null);
      const why = String(r?.summary || t.summary || "").trim();
      const files = r?.files || (t.status === "done" && !isReadOnly(b) && t.workerId ? store.getWorker?.(t.workerId)?.files : null) || null;
      const body = t.status === "done" ? ret?.body || why : [why, reply.body && !why.includes(reply.body) ? reply.body : ""].filter(Boolean).join("\n");
      return { taskId: t.id, head: `[${t.status}] ${b.name ? `${oneLine(b.name, 60)}: ` : ""}${oneLine(b.task, 200)}`, body: body || "no summary", lines: ret && t.status === "done" ? returnLines({ ...ret, files }, { scrub }) : r?.ret ? returnLines({ ...r.ret, files: r.files || null }, { scrub }) : [], short: oneLine(why || ret?.body || "no summary", 300) };
    });
    const shown = ctx.told.filter((x) => x.deptId === dept.id && !x.lead); // HST-33
    const told = [...new Set(shown.map((x) => x.text))];
    const intro = `${told.length ? `Not carried out as you asked:\n${told.map((x) => `- ${x}`).join("\n")}\n\n` : ""}Results of your workers:\n`;
    return {
      told: shown,
      saved: `${intro}${items.map((x) => `- ${x.head}\n  ${x.short}`).join("\n")}`,
      message: ({ resuming, runner, seat = null }) => {
        const { budget, files } = reportRules(runner);
        // Only the very session that read a report is spared it. Another seat (also one that led here before), a new session, a Resume or Memory off gets everything.
        const read = resuming === true && seat ? ctx.reviewed.get(seat) : null;
        return intro + reviewList(items.map((x) => ({ ...x, known: Boolean(read?.has(x.taskId)) })), { budget, save: files ? (id, text) => reportFiles.save(ctx.id, id, text) : null });
      },
    };
  }

  async function runDepartment(ctx, entry) {
    const dept = rows().getDepartment(entry.deptId);
    const leadTask = entry.leadTask;
    const fail = (status, text) => {
      rows().updateTask(leadTask.id, { status, summary: oneLine(text, SUMMARY_CHARS) });
      setDept(ctx, dept.id, { status });
      ctx.reports[dept.id] = { status, summary: text };
      save(ctx, { spent: { reports: ctx.reports } });
      return { deptId: dept.id, ok: status === "done", status, summary: text };
    }; // "done": the Lead found nothing to change, so departments behind it go on
    const pause = () => {
      if (OPEN_TASK.includes(rows().getTask(leadTask.id)?.status))
        rows().updateTask(leadTask.id, { status: "paused_on_restart" });
      return { deptId: dept.id, ok: false, halted: true };
    };
    setDept(ctx, dept.id, { status: "planning", startedAt: ctx.depts.get(dept.id)?.startedAt || now() });
    rows().updateTask(leadTask.id, { status: "working" });
    const mine = () => rows().listTasks(ctx.id).filter((t) => t.parentId === leadTask.id);
    const enqueue = (tasks) => {
      const stuckNames = new Set(Object.values(ctx.stuck).filter((e) => e.deptId === dept.id && e.taskId && !e.settled).map((e) => e.title.toLowerCase()));
      for (const t of tasks) {
        if (stuckNames.has(oneLine(t.name || oneLine(t.task, 90), 160).toLowerCase())) { // WRK-29: only the user's click starts it again
          ctx.notes.push(`${dept.name}: "${oneLine(t.name || t.task, 60)}" is stuck and was not planned again`);
          continue;
        }
        if (ctx.readOnlyJob) { // HST-28: work that would write is refused here, before anybody starts it; the rest can only read
          if (t.taskType === "image_gen" || (!isReadOnly(t) && (t.files.length || t.produces))) {
            const why = `${dept.name}: "${oneLine(t.name || t.task, 60)}" was not started, because this job is read-only and the task would change files`;
            ctx.notes.push(why);
            say(ctx.threadId, `${why}. Ask Queen Bee for it as normal work if you want it done.`, { studioJobId: ctx.id });
            continue;
          }
          t.readOnly = true;
        }
        // HST-26: only a task of this very Lead that did not finish can be replaced. Its id is saved, so a second task of that name changes nothing.
        const wanted = new Set((t.replaces || []).map((n) => oneLine(n, 60).toLowerCase()));
        const replaces = wanted.size ? mine().filter((x) => LOST_TASK.includes(x.status) && wanted.has(oneLine(readBrief(x).name, 60).toLowerCase())).map((x) => x.id) : [];
        // HST-14: a Lead that contradicts itself must not burn every try, so its lists are settled before the task is saved
        const fence = settleFence({ files: t.files, leaveAlone: t.leaveAlone, owns: dept.owns });
        if (fence.dropped.length) ctx.notes.push(`${dept.name}: a task had to change and to leave alone the same path, so it may change it: ${fence.dropped.slice(0, 5).join(", ")}`);
        if (fence.closed && !isReadOnly(t)) ctx.notes.push(`${dept.name}: "${oneLine(t.name || t.task, 60)}" may write nothing, because "leaveAlone" covers all of its folders${ctx.isolated ? ", so it is not started" : ""}`);
        if (fence.invalid.length) ctx.notes.push(`${dept.name}: "leaveAlone" held paths that cannot be compared, so they were left out: ${oneLine(fence.invalid.join(", "), 120)}`);
        enqueueTask({ jobId: ctx.id, deptId: dept.id, parentId: leadTask.id, brief: { ...t, leaveAlone: fence.leaveAlone, ...(t.replaces ? { replaces } : {}) } });
      }
      pollenChanged(ctx, dept.id);
    };
    if (!mine().length && entry.sharedFiles?.length) { // v1.3.0: a task of its own, because a grant takes the place of the department's folders
      enqueueTask({ jobId: ctx.id, deptId: dept.id, parentId: leadTask.id, brief: { task: `${entry.brief}\n\nThe user approved changes to exactly these files, and to nothing else: ${entry.sharedFiles.join(", ")}.`, name: "Approved shared files", taskType: "code", sharedGrants: [...entry.sharedFiles], docs: true, needs: [], files: [...entry.sharedFiles] } });
      pollenChanged(ctx, dept.id);
    } else if (!mine().length) {
      const plan = await lead(ctx, dept, leadTask, entry.brief, { title: `Plan: ${oneLine(entry.brief, 120)}`, message: "Plan this brief.", format: leadPlan(ctx, await seatGuide()) });
      if (plan.halted) return pause();
      if (!plan.ok) return fail("failed", plan.error);
      if (!plan.tasks.length && !plan.sharedRequests.length)
        return fail(plan.report?.status === "done" ? "done" : "blocked", plan.report?.summary || plan.text || plan.errors[0] || "The Lead planned no work.");
      enqueue(plan.tasks);
      arbitrateShared(ctx, dept, leadTask, plan.sharedRequests);
    }
    for (let round = 0; ; round++) {
      setDept(ctx, dept.id, { status: "working" });
      const { results, halted: stopped } = await runTasks(ctx, dept, mine);
      if (stopped || noMore(ctx)) return pause();
      setDept(ctx, dept.id, { status: "reviewing" });
      const shown = mine();
      const climbOk = climbAllowed(ctx.project, dept) && !ctx.readOnlyJob;
      const results4lead = reviewMessage(ctx, dept, shown, results);
      const rep = await lead(ctx, dept, leadTask, entry.brief, { title: "Review the results", ...results4lead, format: LEAD_REVIEW(climbOk) });
      if (rep.halted) return pause();
      if (!rep.ok) return fail("failed", rep.error);
      toldRead(ctx, results4lead.told, "lead");
      if (rep.seat) ctx.reviewed.set(rep.seat, new Set(shown.map((t) => t.id)));
      const report = rep.report || { status: "blocked", summary: rep.text || rep.errors[0] || "The Lead gave no report.", memory: [] };
      if (memoryOn(ctx.project, dept))
        for (const m of report.memory)
          rows().addMemory({ deptId: dept.id, kind: m.kind, text: m.text, paths: m.paths, source: `job:${ctx.id}` });
      if (climbOk && rep.climbs.length && proposeClimb) {
        try {
          await proposeClimb({ projectId: ctx.projectId, threadId: ctx.threadId, deptId: dept.id, jobId: ctx.id, spec: rep.climbs[0], fileChoice: ctx.fileChoice });
        } catch (e) {
          ctx.notes.push(`${dept.name}: the climb proposal was not usable (${oneLine(e?.message || e, 200)})`);
        }
      }
      const before = mine().length;
      if (round < LEAD_REWORK_ROUNDS) {
        if (report.status === "rework") enqueue(rep.tasks);
        arbitrateShared(ctx, dept, leadTask, rep.sharedRequests);
      } else if (rep.sharedRequests.length || (report.status === "rework" && rep.tasks.length))
        ctx.notes.push(`${dept.name}: the Lead asked for more work, but its ${LEAD_REWORK_ROUNDS} extra rounds are used up, so it was not started`);
      if (mine().length > before) continue;
      const all = mine();
      const settledBy = new Set(all.filter((t) => t.status === "done").flatMap((t) => readBrief(t).replaces || [])); // HST-26
      const failed = all.some((t) => ["failed", "blocked", "blocked_asset", "skipped"].includes(t.status) && !settledBy.has(t.id));
      const status = report.status === "done" ? "done" : "blocked"; // "rework" without any new task cannot go on by itself
      rows().updateTask(leadTask.id, { status, summary: oneLine(report.summary, SUMMARY_CHARS) });
      setDept(ctx, dept.id, { status });
      ctx.reports[dept.id] = { status, summary: report.summary, openTasks: failed };
      save(ctx, { spent: { reports: ctx.reports } });
      return { deptId: dept.id, ok: status === "done", status, summary: report.summary };
    }
  }

  /**
   * Run every department of one dispatch. Full Tilt: all independent ones at once (their bees share the orchestrator's slot
   * pool), overlapping or dependent ones in order. Normal: one department at a time.
   */
  async function runDepartments(ctx, entries) {
    const index = new Map(entries.map((e, i) => [e.deptId, i]));
    const owns = entries.map((e) => cleanOwns(rows().getDepartment(e.deptId)?.owns || []));
    const overlaps = owns.map((mine, i) => owns.flatMap((theirs, j) => (j < i && mine.some((a) => theirs.some((b) => pathsOverlap(a, b))) ? [j] : [])));
    const { on, circular } = waitGraph(entries.map((e, i) => e.needs.map((d) => index.get(d)).filter((j) => Number.isInteger(j) && j !== i)), overlaps);
    if (circular.length) ctx.notes.push("Some departments need each other, so one of them started first");
    const state = entries.map(() => "pending");
    const running = new Map();
    const out = [];
    /** Everything behind a failed department is skipped before anything starts, however the list is sorted, also while the job pauses. */
    const skipLost = () => {
      // Repeats until nothing changes: a skipped department also takes the ones behind it along.
      for (let i; (i = state.findIndex((s, k) => s === "pending" && [...on[k]].some((d) => state[d] === "failed"))) >= 0;) {
        state[i] = "failed";
        const why = "Skipped: a department this work depends on did not finish.";
        rows().updateTask(entries[i].leadTask.id, { status: "skipped", summary: why });
        ctx.reports[entries[i].deptId] = { status: "blocked", summary: why };
        setDept(ctx, entries[i].deptId, { status: "blocked" });
        save(ctx, { spent: { reports: ctx.reports } });
        out.push({ deptId: entries[i].deptId, ok: false, status: "blocked", summary: why });
      }
    };
    for (;;) {
      // Read again on every pass, so switching between Normal and Full Tilt counts from the next department on.
      const cap = fullTilt() ? entries.length : 1;
      if (!halted(ctx)) skipLost();
      if (!noMore(ctx)) {
        for (let i = 0; i < entries.length && running.size < cap; i++) {
          if (state[i] !== "pending" || ![...on[i]].every((d) => state[d] === "done")) continue;
          state[i] = "running";
          running.set(i, runDepartment(ctx, entries[i]).catch((e) => {
            const why = oneLine(e?.message || e, SUMMARY_CHARS);
            ctx.reports[entries[i].deptId] = { status: "failed", summary: why };
            rows().updateTask(entries[i].leadTask.id, { status: "failed", summary: why });
            setDept(ctx, entries[i].deptId, { status: "failed" });
            return { deptId: entries[i].deptId, ok: false, status: "failed", summary: String(e?.message || e) };
          })
            .then((r) => {
              state[i] = r.ok ? "done" : r.halted ? "halted" : "failed";
              running.delete(i);
              out.push(r);
            }));
        }
      }
      if (!running.size) return out;
      await Promise.race(running.values());
    }
  }

  // ==== Wax Seal and proof — run the project's own checks, then take the picture ====
  async function changedInJob(ctx) {
    if (ctx.readOnlyJob) return { root: ctx.project.path, files: [], from: null }; // HST-28: it cannot have changed any
    if (ctx.isolated) {
      const { head } = await worktrees.commitSnapshot(ctx.project.path, ctx.integration.ownerId, "Studio integration", { refuseLarge: true });
      if (head) noteHead(ctx.id, head);
      const from = await worktrees.diffBase(ctx.project.path, ctx.integration.ownerId, ctx.integration.baseCommit); // without the production files the server itself put there
      const r = await git(["diff", "--name-only", "-z", "--no-renames", from, "HEAD", "--"], { cwd: ctx.integration.path });
      if (!r.ok) throw new Error("the job branch could not be compared");
      return { root: ctx.integration.path, files: r.stdout.split("\0").filter(Boolean), from };
    }
    const cmp = await snapshots.compareSnapshot({ snapshotId: ctx.snapshotId });
    if (!cmp.ok) throw new Error(cmp.message || cmp.error || "the changes could not be compared");
    return { root: ctx.project.path, files: cmp.changedInOwns.filter((c) => c.status !== "deleted").map((c) => c.relPath) };
  }

  /** The commit a job's branch stands on. A council verdict is bound to it, so later work shows that verdict as outdated. */
  function noteHead(jobId, head) {
    const spent = rows().getJob(jobId)?.spent || {};
    if (head && spent.integrationHead !== head) rows().updateJob(jobId, { spent: { ...spent, integrationHead: head } });
    return head || null;
  }
  /** The same, read from git right now. null for a Checkpointed job or a branch that is gone. */
  async function integrationHead(jobId) {
    const job = needJob(jobId);
    const it = job.spent?.integration;
    const project = store.getProject(job.projectId);
    if (!it || !project) return null;
    const r = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${it.branch}^{commit}`], { cwd: project.path }); // WRK-44: also while its folder is put away
    return r.ok ? noteHead(jobId, r.stdout.trim()) : null;
  }

  /**
   * 🍯 Wax Seal: no unresolved conflicts, then the project's own checks. A check that did not run is always named, and when
   * none ran at all the answer is "unverified": nothing was proven, so it is never shown as passed.
   */
  async function runWaxSeal(ctx, { signal = null, track = null } = {}) {
    let failure; // WRK-29: undefined = this run says nothing about the last failure
    const set = (waxSeal) => {
      const spent = { ...(rows().getJob(ctx.id)?.spent || {}), waxSeal, ...(failure === undefined ? {} : { sealFailure: failure }) };
      rows().updateJob(ctx.id, { spent });
      changed(ctx.projectId);
      return waxSeal;
    };
    set({ status: "running", summary: null, checkedAt: null });
    const done = (status, text, skipped = []) => set({ status, summary: oneLine(text, 400), checkedAt: now(), ...(skipped.length ? { skipped: skipped.slice(0, 10).map((s) => oneLine(s, 160)) } : {}) });
    try {
      const { root, files } = await changedInJob(ctx);
      const conflicts = findConflictMarkers(root, files);
      failure = null;
      if (conflicts.length) return done("failed", `Unresolved conflict markers in ${conflicts.slice(0, 5).join(", ")}`);
      const cwd = ctx.isolated ? ctx.integration.cwd : ctx.project.path;
      const { checks, skipped } = sealChecksFor(cwd, gate().approvedChecks(ctx.projectId));
      const passed = [];
      const optional = [];
      for (const c of checks) {
        if (signal?.aborted) { failure = undefined; return done("idle", "Stopped before all checks ran."); }
        const r = await runCheck(c.command, { cwd, signal, runCmd: (cmd, o) => runTrackedCommand(cmd, { ...o, ...(track ? { onRun: track } : {}) }) });
        if (signal?.aborted) { failure = undefined; return done("idle", "Stopped before all checks ran."); }
        if (!r.ok && /not found|not installed/i.test(String(r.reason)) && !r.result) {
          (c.mandatory === false ? optional : skipped).push(`${c.label}: ${oneLine(r.reason, 80)}`);
          continue;
        }
        if (!r.ok && !excludedKind({ ...r.result, stopped: r.result?.aborted === true || r.result?.stopped === true })) failure = { ...sealFailureOf(c.label, r.result, r.reason, { scrub }), at: now() }; // the real output, not only "exit code 1"
        if (!r.ok) return done("failed", `${c.label} failed: ${oneLine(failureTail({ stderr: r.reason }, { scrub }), 200)}`);
        passed.push(c.label);
      }
      const mandatory = skipped.length;
      skipped.push(...optional); // v2.9.0 (MTH-08): a required check that did not run is never "passed"
      if (!passed.length)
        return done("unverified", `No project check ran, so nothing proves this work builds${skipped.length ? ` · not run: ${skipped.join("; ")}` : " · this project has no check Royal-Swarm knows"}`, skipped);
      const ran = `${passed.join(", ")} passed`;
      return done(mandatory ? "unverified" : "passed", skipped.length ? `${ran} · not run: ${skipped.join("; ")}` : ran, skipped);
    } catch (e) {
      failure ??= null; // no check failed here, so the failure of an earlier seal must not be read as this one's
      return done("failed", `The check could not run: ${oneLine(withoutPaths(e?.message || e, ctx.project.path), 200)}`);
    }
  }

  /** What the work of a job is right now: its commit, or a hash over the changed files of a Checkpointed one. */
  async function workHash(ctx) {
    if (ctx.isolated) {
      await changedInJob(ctx);
      return integrationHead(ctx.id);
    }
    const cmp = await snapshots.compareSnapshot({ snapshotId: ctx.snapshotId });
    if (!cmp.ok) throw new Error(cmp.message || cmp.error || "the changes could not be compared");
    return hashFiles(ctx.project.path, cmp.changedInOwns.map((c) => c.relPath));
  }
  /**
   * v2.9.0 (MTH-06, MTH-07): between the Wax Seal and the Queen's review the server takes the proof of a proof job itself, and a
   * reviewer who built none of it looks at it. Every other job, and a project without a contract, skips this (null).
   */
  async function captureProof(ctx, { signal = null, track = null } = {}) {
    const p = prover();
    const g = gate();
    if (!p || !ctx.proof || !g.hasContract(ctx.projectId)) return null;
    const spentNow = () => rows().getJob(ctx.id)?.spent || {};
    if (spentNow().waxSeal?.status === "failed") {
      ctx.notes.push("No proof was taken, because the Wax Seal failed.");
      return null;
    }
    rows().updateJob(ctx.id, { spent: { ...spentNow(), proofSeal: { status: "running", summary: "Taking and reviewing the proof…", checkedAt: null, pillars: [], exceptions: [], debt: 0 } } });
    changed(ctx.projectId);
    try {
      const { seats, makers } = proofSeats(await getRouterState());
      const ask = async ({ seat, prompt, files }) => p.withFolder(ctx.projectId, files, async (dir) => {
        const room = reserveAttempt({ jobBudget: ctx.budget, estimatedCalls: 1 });
        if (!room.ok) throw new Error(`the job reached its limit of ${ctx.budget.maxLaunches} AI launches`);
        try {
          const r = await orch().runJobSeat({
            provider: seat.provider, readOnly: true, cwd: dir, projectId: ctx.projectId, threadId: ctx.threadId, role: "council", signal, prompt, task: "Review the proof", record: { name: "Proof reviewer", studioJobId: ctx.id, taskType: "review" },
            onHandle: (h) => {
              room.reservation.charge();
              rows().updateJob(ctx.id, { spent: { ...spentNow(), launches: ctx.budget.used } });
              if (track) track(jobRun(orch(), h));
            },
          });
          store.recordDetachedUsage({ projectId: ctx.projectId, threadId: ctx.threadId, workerId: r.workerId, provider: seat.id, model: seat.provider.model, taskType: "review", durationMs: r.durationMs, usage: r.usage });
          if (!r.ok) throw new Error(r.error || "no answer");
          return r.text;
        } finally { room.reservation.release(); }
      });
      const r = await p.prove({ projectId: ctx.projectId, pillarId: ctx.proof, cwd: ctx.isolated ? ctx.integration.cwd : ctx.project.path, integrationHash: () => workHash(ctx), seats, workerMakers: [...ctx.makers], makersConnected: makers, ask, signal, onRun: track });
      if (r.skipped) ctx.notes.push(`No proof was taken: ${r.reason}`);
      ctx.notes.push(...(r.notes || []));
      return r;
    } catch (e) {
      ctx.notes.push(`The proof could not be taken: ${oneLine(withoutPaths(e?.message || e, ctx.project.path), 200)}`);
      return null;
    }
  }

  /**
   * v2.9.0 (MTH-08): the second seal. The Wax Seal says that the work builds; this one says whether the hard parts are proven and
   * their real assets exist. A project without a production contract has no such seal (null). It never opens or closes a gate.
   */
  function runProofSeal(ctx) {
    const g = gate();
    if (!g.hasContract(ctx.projectId)) return null;
    const set = (proofSeal) => {
      rows().updateJob(ctx.id, { spent: { ...(rows().getJob(ctx.id)?.spent || {}), proofSeal } });
      changed(ctx.projectId);
      return proofSeal;
    };
    try {
      const root = ctx.isolated ? ctx.integration.cwd : ctx.project.path;
      g.refreshDebt(ctx.projectId, root);
      const st = g.status(ctx.projectId);
      const owed = g.obligations(ctx.projectId, root).filter((o) => o.required && o.state !== "final");
      const debt = [...new Map(st.pillars.flatMap((p) => p.debt).map((d) => [d.key, d])).values()];
      const locked = st.pillars.filter((p) => !p.open);
      const verdict = !st.approved ? ["unverified", "The production contract is not approved yet"] : st.stale ? ["unverified", "The exported contract was edited and is not approved"]
        : debt.some((d) => d.tier === "block") ? ["failed", `Open production debt: ${describeHits(debt)}`] : owed.length ? ["missing_asset", `Final assets are missing: ${owed.slice(0, 5).map((o) => `${o.id} (${o.reason || o.state})`).join(", ")}`]
          : locked.length && locked.every((p) => p.awaitingApproval) ? ["awaiting_approval", `The proof passed and waits for your approval: ${locked.slice(0, 5).map((p) => p.title).join(", ")}`] : locked.length && locked.every((p) => p.state === "open_proven") ? ["unverified", `Open production findings: ${describeHits(debt)}`] : locked.length ? ["unverified", `Not proven yet: ${locked.slice(0, 5).map((p) => `${p.title}${p.message ? ` (${p.message})` : ""}`).join("; ")}`]
            : st.pillars.some((p) => p.state === "open_accepted_unproven") ? ["accepted_unproven", "You accepted this work without proof"] : ["proven", "Every hard part is proven and its assets are real"];
      // HST-30: the gate only knows the hard parts. A job with unfinished work is never called proven, whatever the gate says.
      // The same question as job.incomplete and acceptJob(): a picture that only waits for a generator is named, but leaves nothing incomplete.
      const open = openWork(rows().getJob(ctx.id));
      const incomplete = isOpen(open) && ["proven", "accepted_unproven"].includes(verdict[0]);
      const [status, text] = incomplete ? ["unverified", `Not complete: ${openText(open)}`] : verdict;
      const waits = waitText(open);
      return set({ status, summary: `${oneLine(text, 400)}${waits ? ` · Still waiting for a picture generator: ${oneLine(waits, 200)}` : ""}`, ...(incomplete ? { incomplete: true } : {}), checkedAt: now(), revision: st.revision, pillars: st.pillars.slice(0, 40).map((p) => ({ id: p.id, title: oneLine(p.title, 80), state: p.state, verdict: p.verdict || "UNVERIFIED" })), exceptions: g.exceptionLines(ctx.projectId).slice(0, 20), debt: debt.length });
    } catch (e) {
      return set({ status: "unverified", summary: `The proof could not be checked: ${oneLine(withoutPaths(e?.message || e, ctx.project.path), 200)}`, checkedAt: now(), pillars: [], exceptions: [], debt: 0 });
    }
  }
  const proofText = (p) => (p ? `${p.status}: ${p.summary}${p.pillars?.length ? `\nParts: ${p.pillars.map((x) => `${x.title}: ${x.verdict} (${x.state})`).join("; ")}` : ""}\nExceptions in force: ${p.exceptions?.length ? p.exceptions.join("; ") : "none"}` : "");

  // ==== Blind Review Lite — one look from another AI maker, with nobody's opinion in it (HST-15) ====
  /**
   * Off by default, Isolated only, after a good Wax Seal and the proof. The number of reviews is saved on the job before each one
   * starts, so neither Resume nor a restart gives any back. Every way out that is not a complete review is "not reviewed".
   */
  async function runBlindReview(ctx, seal, { signal = null } = {}) {
    if (!ctx.isolated || settingsOf(store.getProject(ctx.projectId)).blindReview !== true) return null;
    const saved = () => rows().getJob(ctx.id)?.spent?.blindReview || {};
    const set = (patch) => {
      const next = { reviews: 0, fixRounds: 0, ...saved(), ...patch };
      save(ctx, { spent: { blindReview: next } });
      return next;
    };
    const not = (why, extra = {}) => set({ status: "not_reviewed", summary: oneLine(why, 300), findings: [], binaries: [], checkedAt: now(), ...extra });
    if (seal.status === "failed") return not("The Wax Seal failed, so there was nothing to review yet.");
    if (noMore(ctx)) return not("The job is stopping or pausing.");
    const proto = store.getProtocol();
    if (!["normal", "full_tilt"].includes(proto)) return not("No new AI run starts in this mode.");
    try {
      const { from } = await changedInJob(ctx); // everything is committed now, so the diff and the commit belong together
      const commit = await integrationHead(ctx.id);
      const had = saved();
      const survived = (findings) => {
        for (const f of survivingFindings(had.fixing, findings).slice(0, STUCK_CARDS_PER_JOB))
          noteStuck(ctx, { trigger: "blind_review_repeat", title: f.problem, tail: `${f.file ? `${f.file}: ` : ""}${f.problem}`, deptId: f.file ? resolveOwner(toProjectRel(ctx.integration, f.file), ownership(ctx.project)).deptId || null : null, file: f.file, tries: 2 });
      };
      if (commit && had.commit === commit && ["passed", "findings", "partly_reviewed"].includes(had.status)) { // the same work was already reviewed: after a Resume, or a fix round that changed nothing
        if (!had.fixing?.length) return had;
        survived(had.findings);
        return set({ fixing: [] });
      }
      const cap = blindReviewCap(proto);
      if ((had.reviews || 0) >= cap) return not(`This version was not reviewed: ${had.reviews} of ${cap} reviews of this job are used.`, { commit });
      const d = await git([...DIFF_CONFIG, "diff", ...DIFF_FLAGS, "--no-renames", from, "HEAD", "--"], { cwd: ctx.integration.path });
      if (!d.ok) return not("The changes could not be read.", { commit });
      const packet = buildPacket({ directive: directiveBlock(ctx.directive), diff: d.stdout, checks: { status: seal.status, summary: seal.summary } });
      if (!packet.textFiles) return not(packet.withheld.length ? "Only files that can hold passwords or keys, or that cannot be read, were changed. They are never sent to a reviewer." : packet.binaries.length ? "Only binary files changed. They cannot be reviewed here." : "No file was changed.", { commit, binaries: packet.binaries.slice(0, 100) });
      const out = orch().quotaExcluded?.() || [];
      const seat = independentSeat(proofSeats(await getRouterState()).seats.filter((s) => !out.includes(s.id)), ctx.makers, providerFamily);
      if (!seat) return not("No free reviewer from another AI maker.", { commit, binaries: packet.binaries.slice(0, 100) });
      const room = reserveAttempt({ jobBudget: ctx.budget, estimatedCalls: 1 });
      if (!room.ok) return not(`The job reached its limit of ${ctx.budget.maxLaunches} AI launches.`, { commit });
      let r = null;
      try {
        r = await withPacket(packet, (dir) => orch().runJobSeat({
          provider: seat.provider, readOnly: true, cwd: dir, projectId: ctx.projectId, threadId: ctx.threadId, role: "reviewer", signal, turn: ctx.turn, prompt: blindPrompt(packet), task: "Blind Review", record: { name: "Blind reviewer", studioJobId: ctx.id, taskType: "review" },
          onHandle: (h) => {
            room.reservation.charge();
            set({ status: "not_reviewed", summary: "The review did not finish.", findings: [], commit, reviews: (saved().reviews || 0) + 1 });
            registry.trackRun(ctx.id, jobRun(orch(), h));
          },
        }));
      } finally { room.reservation.release(); }
      store.recordDetachedUsage({ projectId: ctx.projectId, threadId: ctx.threadId, workerId: r.workerId, provider: seat.id, model: seat.provider.model, taskType: "review", durationMs: r.durationMs, usage: r.usage });
      const binaries = packet.binaries.slice(0, 100);
      if (!r.ok) return not(`The reviewer did not finish: ${oneLine(r.error || "no answer", 200)}`, { commit, binaries });
      const answer = parseBlindReply(r.text, packet);
      if (!answer.ok) return not(`The review is not usable: ${answer.error}.`, { commit, binaries });
      const status = blindStatus({ reviewed: true, partly: packet.partly, findings: answer.findings });
      const n = answer.findings.length;
      const who = seat.provider.label || seat.id;
      const text = `${who} ${n ? `found ${n} problem${n === 1 ? "" : "s"}` : "found no problem"}${packet.partly ? ` in the part it could see. ${packet.cut ? "The change is too long to be reviewed completely" : `${packet.withheld.length} file${packet.withheld.length === 1 ? "" : "s"} that can hold passwords or keys ${packet.withheld.length === 1 ? "was" : "were"} not sent`}` : ""}.`;
      const res = set({ status, summary: oneLine(text, 300), findings: answer.findings, binaries, commit, seat: seat.id, checkedAt: now(), fixing: [] });
      survived(answer.findings);
      return res;
    } catch (e) { return not(`The review could not run: ${oneLine(e?.message || e, 200)}`); }
  }

  // ==== Queen review — evidence in, sign-off or one more round out (MTH-07) ====
  /** The job a council should audit: the one on this branch (targetHash), else the job the UI shows. */
  function auditTarget(projectId, targetHash = null) {
    const jobs = rows()?.listJobs(projectId) || [];
    return (targetHash && jobs.find((j) => j.integrationRef === targetHash || j.spent?.integrationHead === targetHash)) || currentJob(projectId);
  }
  /** v2.13.0 (HST-21): the models that wrote this job's code: [{ provider, model }]. They sit out when it is checked. */
  function jobBuilders(jobId) {
    const job = needJob(jobId);
    const found = [...(job.spent?.builders || [])];
    for (const t of rows().listTasks(jobId)) { // jobs from before v2.13.0 did not note them
      const w = t.workerId ? store.getWorker?.(t.workerId) : null;
      if (w?.providerId && !w.readOnly) found.push({ provider: w.providerId, model: w.model || "" });
    }
    if (!found.length) // the worker records are gone: only the makers are known, so every model of a maker sits out
      for (const m of job.spent?.makers || []) found.push(...({ anthropic: ["opus", "fable", "sonnet", "haiku"], openai: ["codex"], google: ["gemini"] }[m] || [m]).map((model) => ({ provider: m, model })));
    return [...new Map(found.map((b) => [`${b.provider}|${b.model}`, b])).values()];
  }
  /** The changes of a checkpointed job, file by file against the copies that were saved first. */
  async function savedCopyDiff(snapshotId, root) {
    let shown = false;
    const c = await snapshots.compareSnapshot({ snapshotId });
    if (!c.ok) throw httpError(409, "The changed files of this job could not be read, so there is no frozen change to check.");
    const parts = [];
    for (const x of c.changedInOwns) {
      const old = snapshots.savedCopyPath({ snapshotId, relPath: x.relPath });
      const file = path.join(root, x.relPath);
      if (x.link) { parts.push(`FILE ${x.relPath} (${x.status})\nThis is now a link to another place. It was not opened.\n`); shown = true; continue; } // v1.1.10 (B-25)
      if (x.wasLink) { // the link is gone; a file in its place is shown as a new one below
        parts.push(`FILE ${x.relPath} (${x.status})\nThis was a link to another place. The link is gone${x.status === "deleted" ? "" : ", and a file is in its place"}.\n`); shown = true;
        if (x.status === "deleted") continue;
      }
      const none = "/dev/null"; // Git itself knows this name, on Windows too
      if (old !== null && !fs.existsSync(old)) throw httpError(409, `The saved copy of ${x.relPath} is gone, so its change cannot be shown as it was. Nothing was started.`);
      if (secretName(x.relPath)) { parts.push(skippedNote({ file: x.relPath, why: "name" })); continue; }
      const r = await git(["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--", old || none, fs.existsSync(file) ? file : none], { cwd: root });
      if (!r.ok && r.code !== 1) throw httpError(409, `The change of ${x.relPath} could not be read. Nothing was started.`); // 1 = the two differ
      if (secretText(diffLines(r.stdout), { code: isSourceCode(x.relPath) })) { parts.push(skippedNote({ file: x.relPath, why: "text" })); continue; }
      const at = r.stdout.search(/^@@ /m); // only what stands above the first change is Git's own; below it, "-- x" and "++ x" are lines of the file
      const head = (at < 0 ? r.stdout : r.stdout.slice(0, at)).replace(/^(?:diff --git|index|---|\+\+\+) .*\r?\n/gm, "");
      parts.push(`FILE ${x.relPath} (${x.status})\n${head}${at < 0 ? "" : r.stdout.slice(at)}`);
      if (at >= 0) shown = true;
    }
    return { text: parts.join("\n"), shown };
  }
  /**
   * Frozen evidence for a council audit of one job: { text, cwd, changes }. Reads only. whole (v2.13.0, WRK-35) = a code check:
   * the change is never shortened, and one that cannot be read is an error instead of a sentence inside the evidence. commit: the one the
   * caller resolved; the change is then read from exactly that commit, not from the folder. shown = a reader can see at least one change.
   */
  async function jobEvidence(jobId, { whole = false, commit = null } = {}) {
    const job = needJob(jobId);
    const project = needProject(job.projectId);
    const it = await folderOf(jobId).catch((e) => { if (whole) throw e; return null; }) || job.spent?.integration || null;
    const names = new Map(rows().listDepartments(job.projectId, { includeArchived: true }).map((d) => [d.id, d.name]));
    let changes = ""; let shown = true;
    if (it && fs.existsSync(it.path)) {
      const from = await worktrees.diffBase(project.path, it.ownerId, it.baseCommit).catch(() => it.baseCommit);
      const r = await git([...DIFF_CONFIG, "diff", ...DIFF_FLAGS, "--stat", "--patch", from, ...(commit ? [commit] : []), "--"], { cwd: it.path });
      if (!r.ok && whole) throw httpError(409, "The change of this job could not be read from Git. Nothing was started.");
      try { ({ text: changes, shown } = r.ok ? readableChange(r.stdout) : { text: "The diff could not be read.", shown: false }); } catch (e) { if (whole) throw e; changes = "The diff could not be read."; }
    } else if (whole && !it && job.spent?.snapshotId) ({ text: changes, shown } = await savedCopyDiff(job.spent.snapshotId, project.path));
    else if (!it && job.spent?.snapshotId) {
      const c = await snapshots.compareSnapshot({ snapshotId: job.spent.snapshotId });
      changes = c.ok ? c.changedInOwns.map((x) => `${x.status || "changed"} ${x.relPath}`).join("\n") : "The changed files could not be listed.";
    }
    if (!whole && changes.length > EVIDENCE_DIFF_CHARS)
      changes = `${changes.slice(0, EVIDENCE_DIFF_CHARS)}\n[${changes.length - EVIDENCE_DIFF_CHARS} more characters are not shown: read the files in the working folder]`;
    const directive = rows().getDirective(job.directiveId);
    const seal = job.spent?.waxSeal;
    const text = [
      directive ? directiveBlock(directive) : "", `Job status: ${job.status}. 🍯 Wax Seal: ${seal ? `${seal.status} (${seal.summary || "no details"})` : "not run"}`,
      job.spent?.proofSeal ? `Production proof: ${proofText(job.spent.proofSeal)}` : null,
      "Department reports (claims, not proof):", ...Object.entries(job.spent?.reports || {}).map(([id, r], i, all) => `- ${names.get(id) || id}: ${r.status}. ${clipReport(r.summary, shareBudget(all.map(([, x]) => String(x.summary || "").length), REVIEW_REPORT_CHARS)[i]).text}`), "", "Changes of the job:", changes || "none",
    ].filter((x) => x !== null).join("\n");
    return { text, cwd: it && fs.existsSync(it.cwd) ? it.cwd : project.path, changes, shown };
  }

  /** Did Start Work send this job? */
  const ownsPlan = (ctx) => Boolean(rows().getJob(ctx.id)?.planRunId);
  const splitOps = (plannedOps) => {
    const ops = Array.isArray(plannedOps?.ops) ? plannedOps.ops : [];
    return { ticks: ops.filter((o) => ["tick", "untick"].includes(o?.op)), other: ops.filter((o) => !["tick", "untick"].includes(o?.op)), signed: plannedOps?.queenSignedOff === true };
  };
  const GATE_SHUT = "The plan items were not ticked: the production gate is still closed, so nothing counts as proven yet.";
  /** Remember ticks until the work is accepted. Everything else in PLANNED_OPS may be written at once. */
  function deferTicks(ctx, plannedOps) {
    const { ticks, other, signed } = splitOps(plannedOps);
    if (ctx.readOnlyJob) { // HST-28: it writes nothing. Only Start Work, which goes by planned.md, gets its signed ticks (never an untick), and only at a good end
      const done = signed ? ticks.filter((o) => o.op === "tick") : [];
      if (ownsPlan(ctx)) {
        if (done.length && !gate().isOpen(ctx.projectId)) say(ctx.threadId, GATE_SHUT, { studioJobId: ctx.id }); // MTH-08
        else ctx.planTicks = [...(ctx.planTicks || []), ...done];
      } else if (ticks.length || other.length) say(ctx.threadId, "planned.md was not changed, because this job only read files. Tick finished items in the Plan panel, or ask Queen Bee to.", { studioJobId: ctx.id });
      return;
    }
    if (ticks.length && !gate().isOpen(ctx.projectId)) say(ctx.threadId, GATE_SHUT, { studioJobId: ctx.id }); // MTH-08
    else if (ticks.length && signed)
      rows().savePlanTick({ projectId: ctx.projectId, jobId: ctx.id, items: ticks, status: "pending" });
    if (other.length) orch().applyOps(ctx.project, { queenSignedOff: signed, ops: other }, ctx.threadId);
  }

  /**
   * v2.12.2 (HST-19): may this job start one more round of work by itself? Asked BEFORE the review, so Queen Bee is only offered
   * what can really run, and again after it (the user may have changed the protocol meanwhile). -> { ok, why, instead }
   */
  function reworkVerdict(ctx, { sealStuck = false, blind = null } = {}) {
    const instead = `${ctx.isolated ? "Merge or keep" : "Accept"} this job first, then ask for the missing work in a new message`;
    const no = (why, other = instead) => ({ ok: false, why, instead: other });
    if (ctx.readOnlyJob) { // HST-28: there is nothing to merge or keep first
      const next = "Ask for the missing checks in a new message";
      if (reworksOf(ctx) >= QUEEN_REWORK_ROUNDS) return no("the one automatic retry of this job is used up", next);
      if (store.getProtocol() !== "full_tilt") return no("automatic retries only run in Full Tilt", next);
      return noMore(ctx) ? no(ctx.park || "this job is stopping", next) : { ok: true, why: "", instead: "" };
    }
    if (sealStuck) return no("the same project check failed twice in a row", "Choose how to go on in the card about the stuck check");
    if ((blind?.findings || []).some((x) => x.confirmed) && (blind.fixRounds || 0) >= BLIND_MAX_FIX_ROUNDS) return no("the one fix round after a Blind Review is used up");
    if (reworksOf(ctx) >= QUEEN_REWORK_ROUNDS) return no("the one automatic retry of this job is used up");
    const proto = store.getProtocol();
    if (proto !== "full_tilt") return no(`automatic retries only run in Full Tilt, and the app is in ${({ normal: "Normal", wind_down: "Wind Down", end_now: "End Now" })[proto] || proto}`);
    if (noMore(ctx)) return no(ctx.park || "this job is stopping");
    return { ok: true, why: "", instead: "" };
  }
  /** On the saved job, so Resume never gives a round back. */
  const reworksOf = (ctx) => Math.max(0, Math.trunc(Number(rows().getJob(ctx.id)?.spent?.reworkRounds) || 0));

  async function queenReview(ctx, seal, blind = null, retry = { ok: false, why: "this job cannot retry", instead: "" }) {
    const proof = rows().getJob(ctx.id)?.spent?.proofSeal || null;
    const names = new Map(rows().listDepartments(ctx.projectId, { includeArchived: true }).map((d) => [d.id, d.name]));
    const list = Object.entries(ctx.reports).map(([id, r]) => ({ name: names.get(id) || id, status: r.status, head: `### ${names.get(id) || id} (${id}): ${r.status}`, body: String(r.summary || ""), end: r.openTasks ? "\n(some of its tasks failed or are blocked)" : "" }));
    const left = ctx.readOnlyJob ? null : openWork(rows().getJob(ctx.id)); // HST-30
    const open = left ? openText(left) : ""; const waits = left ? waitText(left) : "";
    let inPrompt = new Set(); // HST-33: the notes in the prompt that was really sent; the others are told next time
    const notes = [...new Set(ctx.notes)];
    const build = (reports, noted) => [
      "## Studio job finished: review it for the user", directiveBlock(ctx.directive), `\n## Department reports\n${reports || "none"}`, ctx.readOnlyJob ? "" : `\n## 🍯 Wax Seal\n${seal.status}: ${seal.summary || "no details"}`,
      proof ? `\n## Production proof\n${proofText(proof)}\nThe Wax Seal only says that the work builds. Never call a part finished or proven that is not proven here, and name the exceptions in force.` : "",
      missingNote(ctx) && `\n${missingNote(ctx)}`,
      blind ? `\n## Blind Review (another AI maker, without knowing the reports above)\n${blindText(blind)}\nOnly "passed" counts as passed. Check each finding yourself. A confirmed one that breaks the user's request is missing work.` : "",
      open ? `\n## Not finished\n${open}\nSay this plainly, and never tick a plan item that belongs to it.` : "",
      waits ? `\n## Waiting for a picture generator\n${waits}\nNothing failed there: these pictures are made as soon as a generator is free.` : "",
      noted,
      ctx.readOnlyJob ? "\nThis was a read-only job: it changed no file, made no commit and no branch, and ran no project check. There is nothing to merge, keep or accept, so never offer that. Tell the user in plain words what was found, how sure it is and what was not looked at. Never claim more than the reports show."
        : `\nThe work is ${ctx.isolated ? `on branch ${ctx.integration.branch}, not merged yet: the user decides with Merge or Keep` : "in the project folder; the user accepts it or puts files back from the snapshot"}. Tell the user in plain words what was done, what was checked and what is still open. Never claim more than the reports and the Wax Seal show.`,
      !ctx.readOnlyJob ? "If planned.md items are now finished, append PLANNED_OPS (ticks are written when the user accepts the work)."
        : ownsPlan(ctx) ? "If planned.md items are now finished, append PLANNED_OPS with ticks only. Nothing else is written." : "",
      retry.ok ? "If something required is missing, append one DEPT_DISPATCH section with only the missing work. It starts the one automatic retry of this job; there is no second one."
          : `No retry can start from this review: ${retry.why}. Do not append DEPT_DISPATCH, and never say or promise that missing work goes on by itself. Name what is missing and what the user can do: ${retry.instead}.`,
      "If you need an answer of the user first, send USER_QUESTIONS and no DEPT_DISPATCH. The user gets the question card when this job is closed, and nothing starts while a question is open.",
    ].filter(Boolean).join("\n");
    /**
     * HST-33: the instructions, the user's words and the seals are fixed and come first. The notes and the reports share what this CLI has room
     * for after them, counted in bytes, so the whole tail stays inside its share and nothing cuts it later. Every cut is told.
     */
    const tail = ({ maxBytes = Infinity } = {}) => {
      const size = (s) => Buffer.byteLength(s, "utf8");
      const room = Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes * REVIEW_SHARE) - size(build("", "")) - 2) : Infinity; // 2: the line ends around the notes
      const spare = room - (list.length ? size(fitReports(list)) : 0);
      const noted = fitNotes(notes, { room: Math.max(Math.floor(room * REVIEW_NOTES_SHARE), spare) || 0, most: REVIEW_NOTES, onShown: (l) => { inPrompt = new Set(l); } });
      return build(list.length ? fitReports(list, { room: Math.max(0, room - size(noted)) }) || reportLines(list, 24) : "", noted); // a name and a status per department is always said
    };
    const q = await orch().runStudioReview({ threadId: ctx.threadId, project: ctx.project, turn: ctx.turn, tail, onHandle: (h) => registry.trackRun(ctx.id, jobRun(orch(), h)) });
    if (halted(ctx)) return { halted: true };
    if (!q.text || q.failureKind === "auth") return { ok: false, error: q.error || "the review did not run" };
    const told = ctx.told.filter((x) => !x.queen && inPrompt.has(x.note));
    toldRead(ctx, told, "queen");
    const d = parseQueenDispatch(q.text);
    const parsed = orch().parseQueen(d.text);
    deferTicks(ctx, parsed.plannedOps);
    store.addMessage(ctx.threadId, { role: "queen", text: orch().shownReply(parsed, d.text), meta: { providerId: q.providerId, review: true, studio: true, studioJobId: ctx.id, dispatch: [], ...(q.sessionRotated ? { sessionRotated: q.sessionRotated } : {}), ...(q.rotationHandoff ? { rotationHandoff: q.rotationHandoff } : {}) }, usage: q.usage });
    orch().noteRefusedPermissions?.(ctx.threadId, { ...parsed, permissionRequests: [] }); // v1.1.4 (HST-29): this review posts no cards
    await orch().runQueenActions?.(ctx.threadId, parsed, { turn: ctx.turn, fromUser: false, ownJob: ctx.id });
    if (halted(ctx)) return { halted: true };
    return { ok: true, entries: d.entries, questions: parsed.userQuestions || [], error: d.entries ? null : d.error || null };
  }

  // ==== Job lifecycle — start, run, stop, resume, seal, Merge or Keep ====
  /** Match Queen entries to departments (id, else exact name). Two entries for one department become one brief. */
  function resolveEntries(projectId, entries) {
    const depts = rows().listDepartments(projectId);
    const find = (key) => depts.find((d) => d.id === key) || depts.find((d) => d.name.toLowerCase() === String(key).toLowerCase()) || null;
    const byDept = new Map();
    const shared = new Map();
    const unknown = [];
    for (const e of entries) {
      const d = find(e.dept);
      if (!d) {
        unknown.push(e.dept);
        continue;
      }
      if (e.sharedFiles?.length) { // v1.3.0: never mixed with the department's own work
        shared.set(d.id, { deptId: d.id, brief: shared.has(d.id) ? `${shared.get(d.id).brief}\n\n${e.brief}` : e.brief, needs: [...new Set([...(shared.get(d.id)?.needs || []), ...e.needs.map((n) => find(n)?.id).filter((n) => n && n !== d.id)])], readOnly: false, sharedFiles: [...new Set([...(shared.get(d.id)?.sharedFiles || []), ...e.sharedFiles])], ...(e.contextTokens ? { contextTokens: e.contextTokens } : {}) });
        continue;
      }
      const cur = byDept.get(d.id) || { deptId: d.id, brief: "", needs: [], ...(e.proof ? { proof: e.proof } : {}), ...(e.method ? { method: e.method } : {}), readOnly: true };
      if ((cur.proof || null) !== (e.proof || null))
        delete cur.proof; // two briefs for one department: only a shared wish counts
      cur.readOnly = cur.readOnly && e.readOnly === true;
      cur.repair = cur.repair !== false && e.repair === true;
      cur.brief = cur.brief ? `${cur.brief}\n\n${e.brief}` : e.brief;
      if (e.contextTokens) cur.contextTokens = Math.max(cur.contextTokens || 0, e.contextTokens);
      cur.needs = [...new Set([...cur.needs, ...e.needs.map((n) => find(n)?.id).filter((n) => n && n !== d.id)])];
      byDept.set(d.id, cur);
    }
    return { entries: [...byDept.values(), ...shared.values()], unknown };
  }
  /**
   * v1.3.0 (HST-32, MTH-02): the exact files outside every department that a dispatch asks for, looked at before the user sees them and again at the start.
   * -> { ok, files: [path], byDept: Map(department id -> its paths), message }. files is empty when nothing was asked for. Nothing is granted here.
   */
  function checkShared(project, entries) {
    if (!rows() || !entries.some((e) => e?.sharedFiles?.length)) return { ok: true, files: [], message: null };
    const list = resolveEntries(project.id, entries).entries;
    const wishes = list.filter((e) => e.sharedFiles?.length);
    const key = (f) => String(f).replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
    const files = [...new Map(wishes.flatMap((e) => e.sharedFiles).map((f) => [key(f), f])).values()];
    const no = (message) => ({ ok: false, files: [], message });
    if (!files.length) return { ok: true, files: [], message: null };
    if (files.length > MAX_SHARED_FILES) return no(`"sharedFiles" may name at most ${MAX_SHARED_FILES} files, and this names ${files.length}.`);
    for (const e of wishes) if (list.some((x) => x !== e && x.deptId === e.deptId)) return no(`${rows().getDepartment(e.deptId)?.name || e.deptId} was asked for its own work and for shared files at once. The shared files need a job of their own.`);
    const own = ownership(project);
    const out = new Map();
    for (const f of files) {
      const shown = oneLine(f, 120);
      const clean = normalizeDeptPath(f);
      if (isServerContractFile(f, project.path)) return no(`"${shown}" cannot be changed: ${CONTRACT_WHY}.`);
      if (/[*?]/.test(f) || !clean.ok || /[\\/]$/.test(f)) return no(`"${shown}" is not the exact path of one file inside the project.`);
      if (insideGitFolder(f)) return no(`"${shown}" cannot be changed: ${GIT_FOLDER_WHY}.`);
      let folder = false;
      try { folder = fs.statSync(path.join(project.path, clean.path)).isDirectory(); } catch { /* a new file */ }
      if (folder) return no(`"${shown}" is a folder. Name each file.`);
      const o = resolveOwner(clean.path, own);
      if (o.deptId) return no(`"${shown}" belongs to ${rows().getDepartment(o.deptId)?.name || "another department"}. Give that department its own brief instead.`);
      if (o.reason === "conflict" || o.reason === "invalid_path") return no(`"${shown}" cannot be changed: ${o.reason === "conflict" ? "more than one department owns its folder" : "it is not a path inside the project"}.`);
      out.set(key(f), clean.path);
    }
    return { ok: true, files: [...out.values()], byDept: new Map(wishes.map((e) => [e.deptId, [...new Set(e.sharedFiles.map((f) => out.get(key(f))))]])), message: null };
  }
  function ensureThread(project, deptId) {
    const d = rows().getDepartment(deptId);
    if (d.threadId && store.getThread(d.threadId)) return d.threadId;
    const t = store.addThread({ projectId: project.id, title: `${d.name} Lead`, kind: "dept", deptId });
    rows().updateDepartment(deptId, { threadId: t.id });
    return t.id;
  }
  /** MTH-04: why this brief may not be handed out: it asks for a method that already failed, or the gate is closed for it. null = it may. */
  function refusedEntry(projectId, e, { mode = null, pillarId = null, repair = null } = {}) {
    const st = gate().status(projectId);
    if (!st) return null;
    const failed = st.pillars.find((p) => (!pillarId || p.id === pillarId) && p.rejectedMethods.includes(e.method || (pillarId ? p.methodId : null)));
    if (failed)
      return `The method "${oneLine(e.method || failed.methodId, 60)}" already failed for "${oneLine(failed.title, 80)}". It is not tried again; approve a contract with another method.`;
    if (mode === "read_only" || (repair && e.readOnly === true)) return null; // its tasks cannot write
    const a = gate().admit({ projectId, kind: "studio_brief", paths: repair ? repairFor(needProject(projectId), e.deptId, repair) : rows().getDepartment(e.deptId)?.owns || [], proof: pillarId ? { pillarId } : null, repair });
    return a.ok ? null : a.reason;
  }
  const allowEntries = (ctx, entries) => entries.filter((e) => {
    if (e.sharedFiles?.length) { // v1.3.0: the user approved a list for this department. A later round may use it again, never make it longer or take another one's
      const c = checkShared(ctx.project, [{ dept: e.deptId, brief: e.brief, needs: [], sharedFiles: e.sharedFiles }]);
      const no = entries.some((x) => x !== e && x.deptId === e.deptId) ? "Shared files need a round of their own." : !c.ok ? c.message : !stillApproved(ctx, e.deptId, "files", c.files) ? "These shared files need the user's approval first, so they have to be asked for in the chat." : null;
      if (no) sayDropped(ctx, `The work for ${rows().getDepartment(e.deptId)?.name || e.deptId} was not started. ${no}`); else e.sharedFiles = c.files;
      return !no;
    }
    if (!stillApproved(ctx, e.deptId, "own")) { // the card did not name this department, the approval is outdated, or nobody was asked before the chat went to Request Review
      sayDropped(ctx, `The work for ${rows().getDepartment(e.deptId)?.name || e.deptId} was not started. ${ctx.approval ? "Your approval of this job does not cover it" : "This chat is on Request Review now, and this job started without your approval"}, so it has to be asked for in the chat.`);
      return false;
    }
    const repair = ctx.repair && openRepair(ctx.projectId, ctx.repair);
    const mine = repair && e.readOnly !== true ? repairFor(ctx.project, e.deptId, ctx.repair) : null;
    const why = mine && !openRepair(ctx.projectId, mine).length ? nothingToRepair(ctx, mine) : refusedEntry(ctx.projectId, e, { mode: ctx.gateMode, pillarId: ctx.proof, repair });
    if (why) sayDropped(ctx, `The work for ${rows().getDepartment(e.deptId)?.name || e.deptId} was not started. ${why}`);
    return !why;
  });
  /** v2.12.2 (HST-19): work Queen Bee asked for that does not start is always named in the chat, never only in her own notes. */
  function sayDropped(ctx, text) {
    ctx.notes.push(text);
    say(ctx.threadId, text, { studioJobId: ctx.id, deptDropped: true });
  }
  const sayUnknown = (ctx, unknown) => { if (unknown.length) sayDropped(ctx, `Queen Bee named ${unknown.length === 1 ? "a department that does not exist" : "departments that do not exist"} (${oneLine(unknown.join(", "), 120)}), so that part was not started. Ask her again with the right department, or add it in Studio Setup.`); };
  const addLeadTasks = (ctx, entries) => queueLeadTasks(ctx, allowEntries(ctx, entries));
  const queueLeadTasks = (ctx, entries) => entries.map((e) => { ensureThread(ctx.project, e.deptId); return { ...e, leadTask: enqueueTask({ jobId: ctx.id, deptId: e.deptId, brief: { task: e.brief, needs: e.needs, ...(e.sharedFiles?.length ? { sharedFiles: e.sharedFiles } : {}), ...(e.contextTokens ? { contextTokens: e.contextTokens } : {}) } }) }; });

  /**
   * A second job, and the next Start Work wave, wait for this one. dispatch (v2.9.0, MTH-04): the caller wants to start automatic
   * work, so a closed production gate holds it too. { waveZero: true } = the proof wave, whose job is limited when it starts.
   */
  function holdFor(projectId, { dispatch = false, waveZero = false } = {}) {
    const j = (rows()?.listJobs(projectId) || []).find((x) => HOLDING_JOB.includes(x.status));
    if (j) return { jobId: j.id, status: j.status, live: live.has(j.id), threadId: j.threadId || null };
    const a = dispatch ? gate().admit({ projectId, kind: "plan_wave", discovery: waveZero }) : null;
    return a && !a.ok ? { jobId: null, status: "gate_locked", live: false, code: a.code, reason: a.reason } : null;
  }

  /**
   * v2.12.1 (HST-16): may Queen Bee's plain bees (DISPATCH_PLAN) start here? null = yes. Else { jobId, message }: the plan writes, and
   * a Studio job is open (also when its departments were archived meanwhile) or the project has departments. jobId = the open job
   * the user has to decide about first; without one she can use DEPT_DISPATCH.
   */
  function plainPlanHold(project, items) {
    if (!studioOn(project) || !rows() || !(items || []).some((i) => i?.readOnly !== true)) return null;
    const hold = holdFor(project.id);
    if (!hold && !rows().listDepartments(project.id).length) return null;
    if (!hold) return { jobId: null, message: "Plain workers were not started: Hive Studio is on, so work that changes files goes through your departments. Ask again, name the department, or switch Hive Studio off for this project." };
    const why = hold.status === "ready" ? `Hive Studio is paused until you Merge or Keep the finished Studio job (${hold.jobId}).`
      : PAUSED_JOB.includes(hold.status) ? `A paused Studio job (${hold.jobId}) is still open. Resume or stop it first.` : `A Studio job (${hold.jobId}) is still running.`;
    return { jobId: hold.jobId, message: `${why} Plain workers were not started so they cannot collide with it.` };
  }

  /** How a new job may run: { ok, gate: null | { mode, pillarId } } or { ok: false, message }. Labels only ask; the limits are the server's. */
  function admitJob(projectId, list) {
    const writers = list.filter((e) => e.readOnly !== true);
    if (writers.length && writers.every((e) => e.sharedFiles?.length)) { // v1.3.0: nothing but the files the user approved
      const docs = writers.flatMap((e) => e.sharedFiles);
      const a = gate().admit({ projectId, kind: "studio_job", paths: docs, docs });
      return a.ok ? { ok: true, gate: a.mode === "docs" ? { mode: "docs", pillarId: null } : null } : { ok: false, code: a.code, message: `${a.reason} ${a.code === "gate_locked" ? `Until then "sharedFiles" may only name .md and .txt documents in ${EXPORT_DIR}.` : ""}`.trim() };
    }
    const pillars = new Set(list.map((e) => e.proof || null));
    const pillarId = pillars.size === 1 ? [...pillars][0] : null;
    const readOnly = list.every((e) => e.readOnly === true);
    const a = gate().admit({ projectId, kind: "studio_job", items: readOnly ? list.map(() => ({ readOnly: true })) : null, paths: list.flatMap((e) => { const o = rows().getDepartment(e.deptId)?.owns || []; return o.length ? o : [""]; }), proof: pillarId ? { pillarId } : null });
    const files = a.ok || readOnly ? [] : gate().repairFiles(projectId);
    if (!a.ok && files.length && list.every((e) => e.repair === true || e.readOnly === true)) { // v1.1.7: exactly the files of the open findings, and only the departments they belong to
      const project = needProject(projectId);
      const none = list.find((e) => e.readOnly !== true && !repairFor(project, e.deptId, files).length);
      if (none) return { ok: false, code: a.code, message: `${rows().getDepartment(none.deptId)?.name || none.deptId} owns none of the files to repair (${files.slice(0, 5).join(", ")}). ${a.reason}` };
      const mine = files.filter((f) => list.some((e) => e.readOnly !== true && repairFor(project, e.deptId, [f]).length));
      const why = list.map((e) => refusedEntry(projectId, e, { mode: "repair", repair: mine })).find(Boolean);
      return why ? { ok: false, code: "method_rejected", message: why } : { ok: true, gate: { mode: "repair", pillarId: null, files: mine } };
    }
    if (!a.ok)
      return { ok: false, code: a.code, message: `${a.reason} ${a.code === "gate_locked" ? `Ask for research (read-only)${files.length ? ", for the repair of these files" : ""} or for the proof job of one part.` : "Only research (read-only) can start."}` };
    const mode = { mode: a.mode, pillarId: a.pillarId || null };
    const limited = ["read_only", "proof", "exception"].includes(a.mode);
    const why = list.map((e) => refusedEntry(projectId, e, mode)).find(Boolean);
    return why ? { ok: false, code: "method_rejected", message: why } : { ok: true, gate: limited ? mode : null };
  }

  /** HST-28: does a job of these departments only read? Every department was asked to, or the production gate allows nothing else. */
  const readsOnly = (list, mode) => list.length > 0 && (list.every((e) => e.readOnly === true) || mode?.mode === "read_only");
  /** The same answer before the job exists, for what is written on the way to its start (planned.md). */
  function onlyReads(project, entries) {
    const asked = Array.isArray(entries) ? entries : [];
    const list = rows() ? resolveEntries(project.id, asked).entries : [];
    if (!list.length) return readsOnly(asked, null);
    const pass = admitJob(project.id, list);
    return readsOnly(list, pass.ok ? pass.gate : null);
  }

  /** Start a job from a Queen DEPT_DISPATCH. Returns { ok, jobId } or { ok: false, message }; the work goes on in the background. */
  function start({ threadId, project, entries, directiveText, messageId = null, planRunId = null, allowedFiles = null, approval = null }) {
    if (!studioOn(project)) return { ok: false, message: "Hive Studio is off for this project." };
    if (!rows()) return { ok: false, message: "Hive Studio needs the SQLite database." };
    const proto = store.getProtocol();
    if (!["normal", "full_tilt"].includes(proto) || orch().updateHold)
      return { ok: false, message: orch().updateHold ? "An update is waiting, so no Studio job was started." : `Studio jobs need Normal or Full Tilt (now ${proto}).` };
    const hold = holdFor(project.id);
    if (hold) return { ok: false, message: hold.status === "ready" ? "The last Studio job is finished and waits for your Merge or Keep. Decide that first." : hold.status.startsWith("pa") ? "A paused Studio job is still open. Resume or stop it first." : "A Studio job is already running in this project." };
    const { entries: list, unknown } = resolveEntries(project.id, entries);
    if (!list.length) return { ok: false, message: `No such department: ${unknown.join(", ") || "none named"}.` };
    const shared = checkShared(project, entries);
    if (!shared.ok) return { ok: false, code: "shared_files_refused", message: shared.message };
    const stale = approval ? approvalProblem(approval, approvalScope(project, threadId, entries)) : null; // whoever calls, the start looks itself
    if (stale) return { ok: false, code: "approval_stale", message: `${stale} It needs your approval again.` };
    if (shared.files.length && !approval) return { ok: false, code: "shared_approval_needed", message: "Changing files outside the departments needs your approval first." };
    retryLeftChecks(project.id);
    rescan(project.id, project.path);
    const pass = admitJob(project.id, list);
    if (!pass.ok) return { ok: false, code: pass.code, message: pass.message };
    const readOnlyJob = readsOnly(list, pass.gate); // HST-28: saved with the job and never changed again
    const id = newId("job");
    const at = now();
    const dir = must(rows().addDirective({ projectId: project.id, jobId: id, messageId, text: directiveText })).directive;
    const job = must(rows().createJob({ id, projectId: project.id, threadId, status: "planning", workspace: isInPlace(project) ? "in_place_checkpointed" : "isolated_worktrees", directiveId: dir.id, planRunId, limits: { maxLaunches: studioLaunchLimit(list.length), maxMinutes: studioMinuteLimit(list.length) }, spent: { launches: 0, startedAt: at, activeMs: 0, ...(pass.gate ? { gate: pass.gate } : {}), ...(pass.gate?.mode === "repair" ? { repairDebt: gate().debtRows(project.id) } : {}), ...(readOnlyJob ? { readOnlyJob: true } : {}), ...(shared.files.length ? { sharedFiles: shared.files } : {}), ...(approval ? { planApproved: true, approval } : {}), ...(allowedFiles ? { allowedFiles } : {}) } })).job;
    const ctx = newContext(job, { project, directive: dir });
    sayUnknown(ctx, unknown);
    if (ctx.repair) say(threadId, `This job only repairs what holds the production gate closed, in exactly these files: ${ctx.repair.join(", ")}. Everything else waits until the gate is open again.`, { studioJobId: id });
    registry.register({ id, kind: "studio", label: `Studio: ${oneLine(directiveText, 80)}`, maxMinutes: job.limits.maxMinutes });
    live.set(id, ctx);
    launch(ctx, () => addLeadTasks(ctx, list));
    return { ok: true, jobId: id, departments: list.map((e) => rows().getDepartment(e.deptId).name), done: ctx.done };
  }

  function launch(ctx, makeEntries) {
    ctx.done = runJob(ctx, makeEntries).catch((e) => {
      closeJob(ctx, "failed", `Studio job failed: ${oneLine(withoutPaths(e?.message || e, ctx.project.path), 300)}`);
    }).finally(async () => {
      if (["stopped", "failed"].includes(rows()?.getJob(ctx.id)?.status)) await noteLeftDebt(ctx); // MTH-09
      live.delete(ctx.id);
      changed(ctx.projectId);
      const job = rows()?.getJob(ctx.id);
      if (["stopped", "failed"].includes(job?.status)) {
        releaseBranch(job);
        cancelOpenTasks(ctx.id);
        settleRepair(ctx.id);
      } // the automatic clean-up only ever removes the branch when it is empty
      settleStudioSteps(ctx.id);
      dropReports(ctx.id);
      settlePlanRun(ctx.id);
      offerStuckCards(ctx.id);
      if (job && !PAUSED_JOB.includes(job.status)) void putBeesAway(job); // WRK-44
      if (["stopped", "failed"].includes(job?.status)) putJobAway(job);
    });
    registry.bindLifecycle(ctx.id, ctx.done);
  }

  /** v1.1.4 (HST-27): the steps Queen Bee listed when she started this job follow what became of it, so none of them spins for ever. */
  function settleStudioSteps(jobId) {
    try {
      const job = rows()?.getJob(jobId);
      const messageId = job && rows().getDirective(job.directiveId)?.messageId;
      const cl = messageId && (store.getMessages(job.threadId) || []).find((m) => m.id === messageId)?.meta?.stepChecklist;
      const next = cl ? studioChecklist(cl, job.status, { incomplete: !job.spent?.readOnlyJob && isOpen(openWork(job)) }) : cl;
      if (next !== cl) store.updateMessageMeta(job.threadId, messageId, { stepChecklist: next });
    } catch { /* the message or the chat is gone, or the app is closing */ }
  }
  /** HST-26: the saved long reports of a job are only needed while it can still go on. The answers stay in the department's chat. */
  function dropReports(jobId) {
    const job = rows()?.getJob(jobId);
    if (!job || !HOLDING_JOB.includes(job.status)) reportFiles.remove(jobId);
    dropIdleGrants(job); // MTH-09
  }

  /** Tell Start Work how the job ended: an open job holds it, a stopped or failed one ends it, never a silent repeat. */
  function settlePlanRun(jobId) {
    const job = rows()?.getJob(jobId);
    if (!job) return;
    if (["stopped", "failed"].includes(job.status))
      orch().stopPlanRunFor?.(job.threadId, `the Studio job ${job.status === "failed" ? "failed" : "was stopped"}`);
    else orch().planTurnExit?.(job.threadId, { result: { ok: true } });
  }

  // ==== Stuck loop — notice it, offer one card, carry out one click (WRK-29) ====
  /** The seal failure to compare with: this job's before its rework, else the one the project's previous job ended with. */
  function earlierSealFailure(ctx) {
    const jobs = rows().listJobs(ctx.projectId);
    const mine = jobs.find((j) => j.id === ctx.id)?.spent?.sealFailure;
    if (mine) return { ...mine, previousJob: false };
    const at = (j) => j.spent?.startedAt || 0;
    const prev = jobs.filter((j) => j.id !== ctx.id && at(j) <= ctx.startedAt).sort((a, b) => at(b) - at(a))[0];
    return prev?.spent?.sealFailure ? { ...prev.spent.sealFailure, previousJob: true } : null;
  }
  function noteRepeatedSeal(ctx, before) {
    const cur = rows().getJob(ctx.id)?.spent?.sealFailure;
    if (!sealRepeats(cur, before)) return false;
    if (!Object.values(ctx.stuck).some((e) => e.trigger === "wax_seal_repeat" && !e.settled))
      noteStuck(ctx, { trigger: "wax_seal_repeat", title: cur.check, error: cur.tail.trim().split("\n").at(-1), tail: cur.tail, tries: 2, previousJob: before.previousJob });
    return true;
  }
  const stuckOf = (job) => job?.spent?.stuck || {};
  /** Change one saved entry. The job is not running here, so nothing else writes this row. */
  function patchStuck(jobId, stuckId, patch) {
    const spent = rows().getJob(jobId)?.spent || {};
    const e = stuckOf({ spent })[stuckId];
    if (e) rows().updateJob(jobId, { spent: { ...spent, stuck: { ...spent.stuck, [stuckId]: { ...e, ...patch } } } });
  }
  /** The job is over: one card per stuck piece of work, a few at most. A paused or stopped job asks later or never. */
  function offerStuckCards(jobId) {
    const job = rows()?.getJob(jobId);
    if (!job || !["ready", "failed"].includes(job.status)) return;
    const all = Object.values(stuckOf(job)).sort((a, b) => a.at - b.at);
    const open = all.filter((e) => !e.settled && !e.offered);
    if (!open.length) return;
    // A proof that two fixes did not improve already has its own card with the way out (web/pivot_card.js). Never two for one problem.
    const pillar = job.spent?.gate?.pillarId;
    if (pillar && gate().status(job.projectId)?.pillars.some((p) => p.id === pillar && p.verdict === "METHOD_FAILURE_PIVOT")) return;
    for (const e of open.slice(0, Math.max(0, STUCK_CARDS_PER_JOB - all.filter((x) => x.offered).length))) {
      // MTH-09: more than one file is listed above the card, and only when the card really comes
      const intro = filesOf(e).length > 1 ? `The production contract refused shapes or labels drawn in code in these files:\n${fileList(e)}` : "";
      if (orch().offerStudioAction?.({ threadId: job.threadId, jobId, entry: e, intro })) patchStuck(jobId, e.id, { offered: true });
    }
  }
  const filesOf = (e) => [...new Set((e.contractFiles || []).map((x) => x.file))];
  const fileList = (e) => filesOf(e).map((f) => `- ${f}`).join("\n");
  /** The job was merged, kept or ended: its cards have nothing left to do. */
  function settleStuck(jobId) {
    const job = rows()?.getJob(jobId);
    investigating.get(jobId)?.abort();
    for (const e of Object.values(stuckOf(job))) if (!e.settled) patchStuck(jobId, e.id, { settled: "closed" });
    if (job) orch().settleStudioActions?.(job.threadId, jobId);
  }
  /** What the next try is told: the failure, the user's wish for another way, and what an investigator found. */
  const approachText = (e) => (e.trigger === "qa_findings" ? [e.councilBrief] : e.allowed ? [ // MTH-09
    `Earlier tries at this were refused, because the production contract does not allow shapes or labels drawn in code. The user has now allowed them in exactly these files:\n${fileList(e)}`,
    "Do the task again. Everywhere else the contract still counts, and nothing drawn in code may stand in for a real picture.",
  ] : [
    `Earlier tries at this failed${e.tries ? ` (${e.tries} times)` : ""}. The user asked for a clearly different approach.`,
    `The failure:\n${e.tail || e.error || "no output was kept"}`,
    "Do not repeat the change that failed. Find out why it failed first, then solve it in another way, and say in your summary what you do differently.",
    e.findings ? `What an independent investigator found (a lead, not proof):\n${e.findings}` : "",
    e.councilBrief ? `The new brief of a council, which the user chose to use:\n${e.councilBrief}` : "",
  ]).filter(Boolean).join("\n\n");
  /** Which department should fix something that no single task owns? The owner of a named file, else the one that did most here. */
  function deptForStuck(job, e) {
    const alive = new Map(rows().listDepartments(job.projectId).map((d) => [d.id, d]));
    if (alive.has(e.deptId)) return e.deptId;
    const own = ownership(needProject(job.projectId));
    const named = [e.file, ...(String(e.tail || "").match(/[\w.@~-]+(?:[\\/][\w.@~-]+)+/g) || [])].filter(Boolean);
    for (const f of named) for (const d of own.departments) for (const o of d.owns)
      if (f.replace(/\\/g, "/").toLowerCase().includes(`${o.toLowerCase().replace(/\/$/, "")}/`)) return d.id;
    const count = new Map();
    for (const t of workerTasks(job.id)) if (alive.has(t.deptId)) count.set(t.deptId, (count.get(t.deptId) || 0) + (t.status === "done" ? 2 : 1));
    return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  }

  const investigating = new Map(); // jobId -> AbortController
  /**
   * One button of a stuck card. Only ever called from the user's click, once per card (orchestrator.mjs holds the card). A refusal is an
   * error with a reason, and then nothing has happened, so the card can stay. The job's launch limit is never refilled.
   */
  async function stuckAction(jobId, stuckId, action, { userInitiated = false, threadId = null, approval = null } = {}) {
    if (userInitiated !== true) throw httpError(403, "only the user can answer this card");
    if (action !== STUCK_ALLOW && !STUCK_ACTIONS.includes(action)) throw httpError(400, "unknown action");
    if (rows()?.getJob(jobId) && !["leave", "council"].includes(action)) await wake(jobId);
    const job = needJob(jobId);
    const e = stuckOf(job)[stuckId];
    if (!e) throw httpError(404, "unknown stuck task");
    if (e.settled || (threadId && threadId !== job.threadId)) throw httpError(409, "This was already answered.", { code: "settled" }); // also the copy of a card in a forked chat
    if (action === "leave") {
      patchStuck(jobId, stuckId, { settled: "leave" });
      changed(job.projectId);
      return { ok: true, action };
    }
    if (live.has(jobId) || sealing.has(jobId) || investigating.has(jobId)) throw httpError(409, "This job is still working. Try again when it is done.");
    if (!["ready", "failed"].includes(job.status)) throw httpError(409, `This job is already ${job.status.replace(/_/g, " ")}.`);
    if (!["normal", "full_tilt"].includes(store.getProtocol()) || orch().updateHold)
      throw httpError(409, orch().updateHold ? "An update is waiting. Try again after the restart." : "Switch to Normal or Full Tilt first.");
    if (action === STUCK_ALLOW) try { return allowFiles(job, e, approval); } catch (err) {
      if (err?.code === "ERR_REVISION_MISMATCH") dropStaleAllow(job, e);
      await err?.pending; throw err;
    }
    if (action === "investigate") return investigate(job, e);
    if (action === "council") { // v2.14.0: opens the start card in the chat. The stuck card stays open, and nothing has started
      if (e.councilBrief) throw httpError(409, "A council already wrote a brief for this.");
      return { ok: true, action, council: { projectId: job.projectId, threadId: job.threadId, stage: "stuck_bug", source: "stuck", jobId, stuckId, topic: `Why does this keep failing, and what should the next try do differently? ${oneLine(e.title, 200)}` } };
    }
    try { return { ok: true, action, jobId: tryAgain(job, stuckId, { approval }) }; } catch (err) { await err?.pending; throw err; }
  }
  /**
   * Start the stuck work once more: a finished job goes on, a failed one gets a new job. Throws before anything has started. -> the job's id
   * allowedFiles (MTH-09): the note about a new exception, which the new job holds from its first row on.
   * approval (HST-32): the user's click on a new plan card. Without one the job's own approval counts, as long as it covers this very work.
   */
  function tryAgain(job, stuckId, { allowedFiles = null, approval = null, action = "retry" } = {}) {
    const jobId = job.id;
    if (job.status === "ready") {
      resumeJob(jobId, { userInitiated: true, stuckId, approval, action });
      return jobId;
    }
    const e = stuckOf(rows().getJob(jobId))[stuckId];
    const project = needProject(job.projectId);
    const deptId = deptForStuck(job, e);
    if (!deptId) throw httpError(409, "No department fits this work any more.");
    const task = e.taskId ? rows().getTask(e.taskId) : null;
    const mode = job.spent?.gate || null;
    rescan(project.id, project.path);
    const repair = !mode?.pillarId && gate().repairFiles(project.id).length > 0; // MTH-04: the gate is closed by findings alone, so this can only be their repair
    const files = approvedFilesOf(job, deptId, task);
    const entries = [{ dept: deptId, brief: `${task ? readBrief(task).task : `Fix this: ${e.title}`}\n\n${approachText(e)}`, needs: [], ...(files ? { sharedFiles: [...files] } : { ...(mode?.mode === "proof" ? { proof: mode.pillarId } : {}), ...(mode?.mode === "read_only" || job.spent?.readOnlyJob ? { readOnly: true } : {}), ...(repair ? { repair: true } : {}) }) }];
    const scope = approvalScope(project, job.threadId, entries);
    if (!approval && needsApproval(job.threadId, scope, approvalOf(job)) && !holdFor(project.id) && checkShared(project, entries).ok) {
      if (!approvalCovers(approvalOf(job), scope)) askAgain(job, { entries: entries.map((x) => ({ ...x, dept: rows().getDepartment(deptId).name })), scope, stuckId, action, extra: allowText(action, e) });
      approval = scope; // the same list, or a part of it
    }
    const r = start({ threadId: job.threadId, project, directiveText: rows().getDirective(job.directiveId)?.text || e.title, allowedFiles, approval, entries });
    if (!r.ok) throw httpError(409, r.message, { code: r.code });
    patchStuck(jobId, stuckId, { settled: "retry" });
    return r.jobId;
  }
  const allowText = (action, e) => (action === STUCK_ALLOW && e?.contractFiles?.length ? `This also allows shapes and labels drawn in code in exactly these files:\n${fileList(e)}` : "");
  const GRANT_STUCK = "The exception for shapes and labels drawn in code could not be taken back and still counts. Take it back in the list of exceptions; Royal-Swarm also tries again at its next start.";
  const saveAllowed = (jobId, list) => { const spent = rows().getJob(jobId)?.spent || {}; rows().updateJob(jobId, { spent: { ...spent, allowedFiles: list.length ? list : null } }); };
  /**
   * MTH-09: the job that got an exception by that button has ended, and no bee that may write ever started in it: the exception goes too. A
   * paused job keeps it. The note on the job is only cleared once the exception is really gone (failed: true = it was not), so the end of the
   * job, the user's Merge or Keep and the next start of the app all try again.
   * allowedFiles: [{ ids, writers: the bees that had started before, failed }]
   */
  function dropIdleGrants(job) {
    const list = job?.spent?.allowedFiles;
    if (!list?.length || [...RUNNING_JOB, ...PAUSED_JOB].includes(job.status)) return;
    const keep = []; let news = false;
    for (const a of list) {
      if (!a.failed && (job.spent.writers || 0) > a.writers) { news = true; continue; } // it was used
      const left = gate().takeBack(a.ids);
      if (left.length) keep.push({ ...a, ids: left, failed: true });
      if (left.length && a.failed) continue; // said before, and still true
      news = true;
      say(job.threadId, left.length ? GRANT_STUCK : "No bee that could use it started, so the exception for shapes and labels drawn in code was taken back.", { studioJobId: job.id });
    }
    if (news) saveAllowed(job.id, keep);
  }
  /**
   * MTH-09, "Allow These Exact Files": the exception and the retry belong together. The files come from the saved job, never from the
   * request. When the retry cannot start, the exception is taken back at once, so none is left behind for work that never ran.
   */
  function allowFiles(job, e, approval = null) {
    if (e.trigger === "open_findings") return allowFound(job, e);
    if (!e.contractFiles?.length) throw httpError(400, "This card has no files to allow.");
    dropIdleGrants(job); // what an earlier click left behind and could not take back
    const earlier = rows().getJob(job.id).spent?.allowedFiles || [];
    // The exception and the note that finds it again are one step in the database, before anything starts: whatever happens next, it is never forgotten.
    const ids = store.methodStore.transaction(() => {
      const made = gate().allowDrawnFiles({ projectId: job.projectId, blocks: e.contractFiles, revision: e.contractRevision, reason: `${STUCK_ALLOW_LABEL}: ${oneLine(e.title, 200)}`, userInitiated: true }).map((g) => g.id);
      saveAllowed(job.id, [...earlier, { ids: made, writers: job.spent?.writers || 0 }]);
      patchStuck(job.id, e.id, { allowed: made });
      return made;
    });
    let jobId;
    try {
      jobId = tryAgain(job, e.id, { allowedFiles: [{ ids, writers: 0 }], approval, action: STUCK_ALLOW });
    } catch (err) {
      const left = gate().takeBack(ids);
      saveAllowed(job.id, [...earlier, ...(left.length ? [{ ids: left, writers: 0, failed: true }] : [])]);
      patchStuck(job.id, e.id, { allowed: left.length ? left : null });
      if (left.length) err.message = `${err.message} ${GRANT_STUCK}`;
      throw err;
    }
    if (jobId !== job.id) saveAllowed(job.id, earlier); // the new job holds the note now. It can still end before its first bee: dropIdleGrants()
    say(job.threadId, `You allowed shapes and labels drawn in code in exactly these files:\n${fileList(e)}\nThe exception ends when the production contract changes, and you can take it back in the list of exceptions. It proves nothing and does not open a locked proof gate. If such a finding was the only thing that held back a part you already approved, that part counts as open again. The task is tried again now.`, { studioJobId: job.id });
    return { ok: true, action: STUCK_ALLOW, jobId };
  }

  /** v1.1.7: the contract changed after the card was made, so its files can never be allowed again. The card loses that one button for good, also after a reload. */
  function dropStaleAllow(job, e) {
    patchStuck(job.id, e.id, { contractFiles: null, allowStale: true });
    orch().refreshStudioAction?.({ threadId: job.threadId, jobId: job.id, entry: stuckOf(rows().getJob(job.id))[e.id] });
    changed(job.projectId);
  }

  /** v1.1.7, Checkpointed: the work is done and stays; only its findings are open. The exception settles them, and no bee has to run again. */
  function allowFound(job, e) {
    if (!e.contractFiles?.length) throw httpError(400, "This card has no files to allow.");
    const project = needProject(job.projectId);
    store.methodStore.transaction(() => {
      const made = gate().allowDrawnFiles({ projectId: job.projectId, blocks: e.contractFiles, revision: e.contractRevision, reason: `${STUCK_ALLOW_LABEL}: ${oneLine(e.title, 200)}`, userInitiated: true }).map((g) => g.id);
      patchStuck(job.id, e.id, { allowed: made, settled: "allow" });
    });
    runProofSeal(newContext(rows().getJob(job.id), { project, directive: null })); // looks at every open finding again
    say(job.threadId, `You allowed shapes and labels drawn in code in exactly these files:\n${fileList(e)}\nThe exception ends when the production contract changes, and you can take it back in the list of exceptions. It proves nothing. ${gate().isOpen(job.projectId) ? "The production gate is open again." : "The production gate is still closed for another reason."}`, { studioJobId: job.id });
    changed(job.projectId);
    return { ok: true, action: STUCK_ALLOW, jobId: job.id };
  }

  // ---- v2.14.0 / v2.15.0: what a council reads from a job, and the two things it may leave behind ----
  /** The failed tries of one stuck piece of work, with their errors and last tools, for a stuck-bug council. */
  async function stuckEvidence(projectId, jobId, stuckId) {
    const job = needJob(jobId);
    const e = stuckOf(job)[stuckId];
    if (job.projectId !== projectId || !e) throw httpError(404, "unknown stuck task");
    if (e.settled) throw httpError(409, "This was already answered.", { code: "settled" });
    if (live.has(jobId)) throw httpError(409, "This job is still working. Try again when it is done.");
    const project = needProject(projectId);
    const it = await folderOf(jobId).catch(() => null);
    const directive = rows().getDirective(job.directiveId);
    const task = e.taskId ? rows().getTask(e.taskId) : null;
    const files = await changedInJob(newContext(rows().getJob(jobId), { project, directive: null })).then((c) => c.files, () => []);
    const bees = (store.state.workers || []).filter((w) => w.studioJobId === jobId && w.role === "worker" && (e.taskId ? w.studioTaskId === e.taskId : w.deptId === e.deptId)).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0)).slice(-4);
    const toolsOf = (w) => (w?.steps || []).filter((s) => s?.type === "tool").slice(-8).map((s) => `  - ${oneLine(s.name || "tool", 60)}${s.detail ? `: ${oneLine(s.detail, 200)}` : ""}`);
    const tries = e.attempts?.length ? e.attempts : bees.map((w, i) => ({ n: i + 1, workerId: w.id, error: oneLine(w.error || "", 600) }));
    const text = [
      directive ? directiveBlock(directive) : "", `STUCK TASK: ${e.title}`, task ? `ITS BRIEF\n${readBrief(task).task}` : "", `WHY IT STOPPED: ${stuckQuestion(e)}`,
      `THE FAILED TRIES (${e.tries || tries.length})\n${tries.map((t) => { const w = (store.state.workers || []).find((x) => x.id === t.workerId); return `Try ${t.n}${w ? ` by ${w.model || w.providerId}` : ""}\nError: ${t.error || "none kept"}\nLast tools:\n${toolsOf(w).join("\n") || "  (none kept)"}`; }).join("\n\n") || "none kept"}`,
      `THE LAST RAW FAILURE\n${e.tail || e.error || "No output was kept."}`, e.findings ? `AN EARLIER INVESTIGATOR SAID (a lead, not proof)\n${e.findings}` : "",
      files.length ? `FILES CHANGED SO FAR\n${files.slice(0, 80).map((f) => `- ${f}`).join("\n")}` : "",
    ].filter(Boolean).join("\n\n");
    return { text: scrub(text), cwd: it && fs.existsSync(it.cwd) ? it.cwd : project.path };
  }
  /** The council's brief goes on the stuck card. Starting with it is the user's next click. */
  function saveStuckBrief(jobId, stuckId, brief) {
    const job = rows()?.getJob(jobId);
    const e = stuckOf(job)[stuckId];
    if (!e || e.settled) return false;
    if (String(brief).length > COUNCIL_BRIEF_MAX) { // never shortened behind the user's back: half a brief can say the opposite
      say(job.threadId, `The council's brief for "${oneLine(e.title, 120)}" is not on the stuck card: it has ${String(brief).length} characters, and the card takes ${COUNCIL_BRIEF_MAX}. It is complete in the council run, where you can copy it.`, { studioJobId: jobId });
      return false;
    }
    patchStuck(jobId, stuckId, { councilBrief: String(brief) });
    orch().refreshStudioAction?.({ threadId: job.threadId, jobId, entry: stuckOf(rows().getJob(jobId))[stuckId] });
    changed(job.projectId);
    return true;
  }
  /** HST-23: the commit a finished job stands on, and where it started. Its own branch folder, never the user's. */
  async function frozenSource(jobId) {
    const job = needJob(jobId);
    if (live.has(jobId)) throw httpError(409, "This job is still working. Try again when it is done.");
    const it = await folderOf(jobId);
    if (!it) throw httpError(409, "This job has no commit of its own that could be frozen. Keep and commit its changes first, or use Check code.");
    const { from } = await changedInJob(newContext(needJob(jobId), { project: needProject(job.projectId), directive: null }));
    return { cwd: fs.existsSync(it.cwd) ? it.cwd : it.path, base: from, canFix: job.status === "ready" };
  }
  function addFindings(jobId, { findings, hash, offered }) {
    const id = newId("stk");
    const spent = rows().getJob(jobId)?.spent || {};
    const title = findings.length === 1 ? findings[0].title : `${findings.length} confirmed problems, first: ${findings[0].title}`;
    rows().updateJob(jobId, { spent: { ...spent, stuck: { ...spent.stuck, [id]: { id, trigger: "qa_findings", taskId: null, deptId: null, title: oneLine(title, 160), error: "", tail: "", tries: 0, at: now(), offered, investigated: true, settled: null, councilBrief: fixBrief(findings, hash), file: findings.find((f) => f.file)?.file || null } } } });
    return id;
  }
  /** One fix pass for confirmed problems: a normal resumed job with all its limits, in the job's own branch. */
  async function fixFindings(jobId, { findings, hash, userInitiated = false, signal = null }) {
    if (userInitiated !== true) throw httpError(403, "only the user can start a fix pass");
    const stopped = { ok: false, reason: "you stopped it" };
    if (signal?.aborted) return stopped;
    await wake(jobId);
    const id = addFindings(jobId, { findings, hash, offered: true });
    try { resumeJob(jobId, { userInitiated: true, stuckId: id, ask: false }); } catch (err) { patchStuck(jobId, id, { settled: "closed" }); await err?.pending; throw err; }
    const done = Promise.resolve(live.get(jobId)?.done).catch(() => {});
    let stop; const ended = new Promise((r) => { stop = () => r(true); });
    signal?.addEventListener("abort", stop, { once: true });
    const cut = await Promise.race([done.then(() => false), ended]);
    signal?.removeEventListener("abort", stop);
    if (cut) { // a cancelled check leaves no bee behind that goes on editing
      await stopJob(jobId, "now").catch(() => {});
      await done;
      return stopped;
    }
    const job = rows().getJob(jobId);
    return job.status === "ready" ? { ok: true } : { ok: false, reason: job.reason || `the job is ${job.status.replace(/_/g, " ")}` };
  }
  /** What the fix pass left over asks with a stuck card, so a second pass is the user's click. */
  function offerFindings(jobId, { findings, hash }) {
    addFindings(jobId, { findings, hash, offered: false });
    offerStuckCards(jobId);
  }

  /** The Fresh-Eyes Investigator: one read-only run on the finished job's files, paid from what is left of that job's launches. */
  async function investigate(job, e) {
    if (e.investigated) throw httpError(409, "An investigator already looked at this.");
    const ac = new AbortController();
    investigating.set(job.id, ac); // before the first wait, so a second click cannot start a second one
    let room = null;
    let seat = null;
    try {
      const out = orch().quotaExcluded?.() || [];
      const seats = proofSeats(await getRouterState()).seats.filter((s) => !out.includes(s.id));
      seat = independentSeat(seats, job.spent?.makers || [], providerFamily) || seats[0] || null;
      if (!seat) throw httpError(409, "No free AI seat can investigate right now.");
      room = reserveAttempt({ jobBudget: createStudioBudget({ stored: job.limits?.maxLaunches, used: Math.max(0, Math.trunc(Number(job.spent?.launches) || 0)) }), estimatedCalls: 1 });
      if (!room.ok) throw httpError(409, "This job used all of its AI launches.");
    } catch (err) {
      investigating.delete(job.id);
      throw err;
    }
    patchStuck(job.id, e.id, { investigated: true });
    const project = needProject(job.projectId);
    const run = (async () => {
      let text = "";
      try {
        const it = await folderOf(job.id).catch(() => null);
        const files = await changedInJob(newContext(rows().getJob(job.id), { project, directive: null })).then((c) => c.files, () => []);
        const directive = rows().getDirective(job.directiveId);
        const r = await orch().runJobSeat({
          provider: seat.provider, readOnly: true, cwd: it && fs.existsSync(it.cwd) ? it.cwd : project.path, projectId: job.projectId, threadId: job.threadId, role: "reviewer", signal: ac.signal,
          prompt: investigatorPrompt({ directive: directive ? directiveBlock(directive) : "", entry: e, tail: e.tail, files }), task: `Investigate: ${oneLine(e.title, 120)}`, record: { name: "Fresh-Eyes Investigator", studioJobId: job.id, taskType: "review" },
          onHandle: () => {
            const spent = rows().getJob(job.id)?.spent || {};
            room.reservation.charge();
            rows().updateJob(job.id, { spent: { ...spent, launches: (spent.launches || 0) + 1 } });
            changed(job.projectId);
          },
        });
        store.recordDetachedUsage({ projectId: job.projectId, threadId: job.threadId, workerId: r.workerId, provider: seat.id, model: seat.provider.model, taskType: "review", durationMs: r.durationMs, usage: r.usage });
        text = r.ok && String(r.text || "").trim() ? String(r.text).trim().slice(0, 6000) : "";
        if (!ac.signal.aborted) say(job.threadId, text ? `Fresh-Eyes Investigator on "${oneLine(e.title, 120)}":\n\n${text}` : `The investigator did not finish: ${oneLine(r.error || "no answer", 200)}`, { studioJobId: job.id });
      } catch (err) {
        if (!ac.signal.aborted) say(job.threadId, `The investigator did not finish: ${oneLine(err?.message || err, 200)}`, { studioJobId: job.id });
      } finally {
        room.reservation.release();
        investigating.delete(job.id);
        const cur = stuckOf(rows()?.getJob(job.id))[e.id];
        if (cur && !cur.settled) { // the work itself is still open, so the user is asked again, now without this button
          patchStuck(job.id, e.id, { findings: text.slice(0, 3000) });
          orch().offerStudioAction?.({ threadId: job.threadId, jobId: job.id, entry: { ...cur, investigated: true } });
        }
        changed(job.projectId);
      }
    })();
    return { ok: true, action: "investigate", done: run };
  }

  /**
   * Put one stuck task back in the queue, with its Lead and with what was skipped only because it needs this task, directly or through
   * another one. A sibling that was skipped for another reason stays as it is.
   */
  function requeueStuck(jobId, taskId) {
    const all = rows().listTasks(jobId);
    const task = all.find((t) => t.id === taskId);
    if (!task) return;
    const again = new Set([task.id]);
    const siblings = all.filter((t) => t.parentId === task.parentId);
    const waits = new Map(taskWaits(siblings.map((t) => { const b = readBrief(t); return { id: t.id, name: b.name, needs: b.needs, files: b.files, owns: b.owns, readOnly: isReadOnly(b) }; })).map((w, i) => [siblings[i].id, w.needs]));
    const ready = (id) => again.has(id) || siblings.some((t) => t.id === id && t.status === "done");
    for (let more = true; more;) {
      more = false;
      for (const t of siblings) if (t.status === "skipped" && !again.has(t.id) && waits.get(t.id).some((id) => again.has(id)) && waits.get(t.id).every(ready)) { again.add(t.id); more = true; }
    }
    const leads = all.filter((t) => t.tier === 2);
    const open = new Set(leads.filter((t) => t.id === task.parentId).map((t) => t.deptId));
    const finished = (deptId) => open.has(deptId) || leads.some((t) => t.deptId === deptId && t.status === "done");
    for (let more = true; more;) {
      more = false;
      for (const t of leads) if (t.status === "skipped" && !open.has(t.deptId) && (readBrief(t).needs || []).some((d) => open.has(d)) && (readBrief(t).needs || []).every(finished)) { open.add(t.deptId); again.add(t.id); more = true; }
    }
    if (task.parentId) again.add(task.parentId);
    for (const id of again) rows().updateTask(id, { status: "queued" });
  }

  /** Write the final status once, unless a stop or park already did. */
  function closeJob(ctx, status, reason, { notice = true } = {}) {
    if (!ctx.closed) {
      ctx.closed = true;
      save(ctx, { status, reason: reason || null, spent: { ...owesLeftCheck(ctx, status), quotaParked: status === "parked" && ctx.quotaOut, signedOutParked: status === "parked" && ctx.signedOut } });
      registry.finish(ctx.id, ["ready", "kept"].includes(status) ? "done" : status, { outcome: status === "kept" ? "done" : status, reason: reason || null });
      settleStudioSteps(ctx.id);
      if (reason && notice) say(ctx.threadId, reason, { studioJobId: ctx.id });
    }
    changed(ctx.projectId);
  }

  /** WRK-30: did this job get anywhere besides the tasks that were refused a tool? A finished task, another department's result, or a changed file. */
  async function anythingFinished(ctx, denied) {
    const all = rows().listTasks(ctx.id);
    const held = new Set(all.filter((t) => denied.includes(t.id)).map((t) => t.deptId));
    return all.some((t) => t.tier === 3 && t.status === "done") || Object.entries(ctx.reports).some(([id, r]) => r.status === "done" && !held.has(id)) || (await changedInJob(ctx)).files.length > 0;
  }

  /** HST-28: the commit Royal-Swarm made of the user's own files before this job, because the user chose "save". "" = none. */
  const savedFirst = (ctx) => (ctx.fileChoice?.commit ? ` Before the job started, Royal-Swarm saved your own files in commit ${String(ctx.fileChoice.commit).slice(0, 10)}, as you chose.` : "");
  const deptName = (id) => rows().getDepartment(id)?.name || id;
  const reportText = (ctx) => Object.entries(ctx.reports).filter(([, r]) => r.summary).map(([id, r]) => `### ${deptName(id)}: ${r.status}\n${clipReport(r.summary, REVIEW_REPORT_CHARS).text}${r.openTasks ? "\n(some of its tasks failed or are blocked)" : ""}`).join("\n\n");
  /** How many bees of this job have finished: their reports survive a pause. */
  const keptText = (ctx) => { const n = workerTasks(ctx.id).filter((t) => t.status === "done").length; return n ? ` ${n} finished worker report${n === 1 ? " is" : "s are"} kept.` : ""; };
  const parkedText = (ctx, where = "") => `Studio job paused${where}: ${oneLine(ctx.park, 400)}.${keptText(ctx)} Click Resume when it can go on${ctx.signedOut ? ", or stop the job and keep the reports" : ""}.`;

  /** HST-28: the end of a read-only job. Good = every department is done. Nothing waits for Merge or Keep, because nothing was changed. */
  function closeReadOnly(ctx) {
    const all = Object.entries(ctx.reports);
    const bad = all.filter(([, r]) => r.status !== "done");
    if (all.length && !bad.length) {
      const open = all.filter(([, r]) => r.openTasks).map(([id]) => deptName(id));
      let ticked = 0;
      if (ctx.planTicks?.length && !open.length) try { ticked = orch().applyOps(ctx.project, { queenSignedOff: true, ops: ctx.planTicks }, ctx.threadId)?.applied?.length || 0; } catch { /* the items stay open: Start Work asks about them again */ }
      const end = ticked ? `The job changed no files of the project. For Start Work, ${ticked} finished item${ticked === 1 ? " was" : "s were"} ticked in planned.md.` : `The job changed no files.${ctx.planTicks?.length && open.length ? " No plan item was ticked, because those checks are still open." : ""}`;
      closeJob(ctx, "kept", open.length ? `Audit finished, but some checks of ${open.join(", ")} did not finish. ${end}` : `Audit finished. ${end}`);
      settleStuck(ctx.id);
      return;
    }
    const good = all.filter(([, r]) => r.status === "done").map(([id]) => deptName(id));
    closeJob(ctx, "failed", `Audit not finished: ${bad.length ? bad.map(([id, r]) => `${deptName(id)}: ${oneLine(r.summary, 200)}`).join(" · ") : "no department finished its work"}.${good.length ? ` Finished reports: ${good.join(", ")}.` : ""} The job changed no files.`);
  }

  /**
   * HST-25: the Claude login ends before this job's time is up. The user is asked once, before anything starts: sign in now, or start
   * anyway. Nobody is asked about work that started without them (Start Work, a schedule): the warning stands in the chat, the job goes on,
   * and another seat takes over if it comes to that. No answer counts as "start anyway".
   */
  async function warnLogin(ctx) {
    const until = () => { const end = orch().loginEndsAt?.() || null; return end && end < now() + Math.max(0, (rows().getJob(ctx.id)?.limits?.maxMinutes || 0) * 60_000 - ctx.activeMs) ? end : null; };
    try {
      const end = until();
      if (!end || noMore(ctx)) return;
      const seats = Object.values((await orch().routerState()).providers || {}).filter((p) => p?.cli === "claude" && p.available !== false && p.enabled !== false && p.needsSignIn !== true && p.prio !== "save");
      if (!seats.length) return;
      const text = `The Claude login ends ${end <= now() ? "now" : `on ${new Date(end).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}`}, before the time limit of this Studio job.`;
      const job = rows().getJob(ctx.id);
      if (job.planRunId || store.getThread(ctx.threadId)?.scheduledTaskId || !orch().askStudioLogin) {
        say(ctx.threadId, `${text} The job goes on. If the login ends while it runs, other seats take over its work.`, { studioJobId: ctx.id, loginEnds: end });
        return;
      }
      ctx.fileAsk = new AbortController(); // a Stop ends this wait the same way
      const wait = Math.max(1, Math.round((orch().loginAskMs || 0) / 60_000));
      const answer = await orch().askStudioLogin({ threadId: ctx.threadId, jobId: ctx.id, question: `${text} Sign in again first? Without an answer, the job starts by itself in ${wait} minute${wait === 1 ? "" : "s"}.`, signal: ctx.fileAsk.signal });
      if (halted(ctx) || answer === "stopped" || noMore(ctx)) return; // nothing starts now, so nothing is claimed
      if (answer === "signed_in" && !until()) say(ctx.threadId, "Claude is signed in again. The Studio job starts now.", { studioJobId: ctx.id });
      else if (answer !== "start") say(ctx.threadId, `${answer === "signed_in" ? "The login still ends too early" : answer === "failed" ? "The sign-in did not finish" : "Nobody answered"}, so the Studio job started anyway. If the login ends, other seats take over.`, { studioJobId: ctx.id });
    } catch { /* only a warning: it never keeps a job from starting */ } finally { ctx.fileAsk = null; }
  }

  /** v1.1.6 (HST-31): what Queen Bee asked in her review, as a card, once the job is really closed. A stopped or paused job asks nothing. */
  function offerReviewQuestions(ctx, questions) {
    if (questions?.length && ["ready", "kept", "failed"].includes(rows()?.getJob(ctx.id)?.status)) orch().offerQuestions?.(ctx.threadId, questions);
  }

  async function runJob(ctx, makeEntries) {
    await Promise.resolve(); // the caller gets its job id before anything else happens
    await warnLogin(ctx);
    if (!noMore(ctx)) await prepareWorkspace(ctx); // a Stop or WIND DOWN during the question: no snapshot, branch or worktree for a job that does not start
    if (ctx.cancelled) {
      closeJob(ctx, "stopped", "Studio job not started: you cancelled it, because this project has files that are not saved in Git yet. Nothing was changed.");
      return;
    }
    let entries = makeEntries();
    fitLimits(ctx);
    const signal = registry.signal(ctx.id);
    for (;;) {
      if (!halted(ctx)) save(ctx, { status: "working" });
      if (entries.length && !noMore(ctx)) await runDepartments(ctx, entries);
      if (halted(ctx)) {
        closeJob(ctx, "stopped", "Studio job stopped.");
        return;
      }
      noMore(ctx); // WIND DOWN may have come on while the last seat finished: no seal and no Queen review then
      if (!ctx.park && !registry.get(ctx.id)?.stopAfterCycle) await noteLeftDebt(ctx); // before the seals, so both and Queen Bee know it
      if (ctx.park) {
        closeJob(ctx, "parked", parkedText(ctx));
        return;
      }
      if (registry.get(ctx.id)?.stopAfterCycle) {
        closeJob(ctx, "stopped", "Studio job stopped after the running step, as you asked.");
        return;
      }
      const denied = [...ctx.denied].filter((id) => rows().getTask(id)?.status === "blocked");
      if (denied.length && !(await anythingFinished(ctx, denied))) { // WRK-30: a refused tool call never ends a job, whatever its Lead says. Resume tries the same tasks again
        const why = oneLine(rows().getTask(denied[0]).summary, 300);
        for (const id of denied) requeueStuck(ctx.id, id);
        closeJob(ctx, "parked", `Studio job paused: ${why}. Nothing is finished yet. Click Resume to try again.`);
        return;
      }
      save(ctx, { status: "reviewing" });
      const sealBefore = earlierSealFailure(ctx);
      // HST-28: a read-only job has nothing to build, to prove or to review file by file
      const seal = ctx.readOnlyJob ? { status: "idle", summary: null } : await runWaxSeal(ctx, { signal, track: (h) => registry.trackRun(ctx.id, h) });
      if (ctx.proof && !ctx.readOnlyJob && !noMore(ctx)) await captureProof(ctx, { signal, track: (h) => registry.trackRun(ctx.id, h) });
      const proof = ctx.readOnlyJob ? null : runProofSeal(ctx);
      if (halted(ctx)) {
        closeJob(ctx, "stopped", "Studio job stopped.");
        return;
      }
      if (noMore(ctx) && ctx.park) {
        closeJob(ctx, "parked", `Studio job paused before the Queen's review: ${oneLine(ctx.park, 300)}. Click Resume when it can go on.`);
        return;
      }
      const sealStuck = seal.status === "failed" && noteRepeatedSeal(ctx, sealBefore);
      const blind = ctx.readOnlyJob ? null : await runBlindReview(ctx, seal, { signal });
      if (halted(ctx)) {
        closeJob(ctx, "stopped", "Studio job stopped.");
        return;
      }
      if (noMore(ctx) && ctx.park) {
        closeJob(ctx, "parked", `Studio job paused before the Queen's review: ${oneLine(ctx.park, 300)}. Click Resume when it can go on.`);
        return;
      }
      const rv = await queenReview(ctx, seal, blind, reworkVerdict(ctx, { sealStuck, blind }));
      if (rv.halted) {
        closeJob(ctx, "stopped", "Studio job stopped.");
        return;
      }
      if (!rv.ok) {
        ctx.notes.push(`Queen review unavailable: ${rv.error}`);
        const list = reportText(ctx); // HST-25: the work is done and paid for, so the user reads it even without her
        if (list) say(ctx.threadId, `Queen Bee's review did not run (${oneLine(rv.error, 300)}). These are the department reports as they came in. Nobody checked them:\n\n${list}`, { studioJobId: ctx.id, unreviewedReports: true });
      }
      // WRK-29 / HST-15: a repeated seal failure and a used-up fix round wait for the user instead of another automatic round
      const toFix = (blind?.findings || []).filter((f) => f.confirmed);
      if (rv.ok && rv.error) sayDropped(ctx, `Queen Bee asked for more work, but it could not be read (${oneLine(rv.error, 160)}), so nothing more was started. Ask her again for what is missing.`);
      const retry = rv.entries ? reworkVerdict(ctx, { sealStuck, blind }) : null;
      if (retry && !retry.ok)
        sayDropped(ctx, `Queen Bee asked for more work (${oneLine(rv.entries.map((e) => e.dept).join(", "), 120)}), but it was not started: ${retry.why}. ${retry.instead}.`);
      // HST-31: a question comes before more work. The round is not spent, and the user reads what waits for the answer
      const held = Boolean(retry?.ok && rv.questions?.length);
      if (held) sayDropped(ctx, `Queen Bee asked you a question, so the extra work she wants from ${oneLine(rv.entries.map((e) => deptName(e.dept)).join(", "), 120)} was not started. Answer the question, ${ctx.readOnlyJob ? "" : "then Merge or Keep this job, "}then ask for the rest.`);
      let next = [];
      if (retry?.ok && !held) {
        const found = resolveEntries(ctx.projectId, rv.entries);
        sayUnknown(ctx, found.unknown);
        next = allowEntries(ctx, found.entries); // all refused = no round is used and no second review is paid for
      }
      if (next.length) {
        save(ctx, { spent: { reworkRounds: reworksOf(ctx) + 1, ...(toFix.length ? { blindReview: { ...blind, fixRounds: (blind.fixRounds || 0) + 1, fixing: toFix } } : {}) } });
        entries = queueLeadTasks(ctx, next);
        fitLimits(ctx);
        continue;
      }
      if (ctx.readOnlyJob) {
        closeReadOnly(ctx);
        offerReviewQuestions(ctx, rv.questions);
        return;
      }
      if (!Object.values(ctx.reports).some((r) => r.status === "done") && !(await changedInJob(ctx)).files.length) {
        const saved = savedFirst(ctx);
        // HST-33: every department is named, not only the first one
        closeJob(ctx, "failed", `Studio job failed: ${oneLine(Object.entries(ctx.reports).map(([id, r], i, all) => (all.length > 1 ? `${deptName(id)}: ${oneLine(r.summary, 200) || r.status}` : oneLine(r.summary, 300))).join(" · ") || "no department finished its work", 40_000)}. ${saved ? `The job itself changed no files.${saved}` : "No files were changed."}`);
        offerReviewQuestions(ctx, rv.questions);
        return;
      }
      const how = ctx.isolated ? "Merge it into your branch or keep it on its own branch." : "Keep the changes, or put single files back from the snapshot.";
      const open = openWork(rows().getJob(ctx.id)); // HST-30
      closeJob(ctx, "ready", `Studio job finished${isOpen(open) ? `, but not complete: ${openText(open)}` : ""}. Wax Seal: ${seal.status}${seal.summary ? ` (${seal.summary})` : ""}. ${proof ? `Production proof: ${proof.status.replace(/_/g, " ")} (${proof.summary}). ` : ""}${blind ? `Blind Review: ${blind.status.replace(/_/g, " ")} (${blind.summary}) ` : ""}${rv.ok ? "" : "The Queen review did not run. "}${how}${savedFirst(ctx)}`);
      offerReviewQuestions(ctx, rv.questions);
      return;
    }
  }

  const needJob = (jobId) => needRows().getJob(jobId) || (() => { throw httpError(404, "unknown Studio job"); })();

  /** by: "queen" = her own stop outside a turn of the user (WRK-32), so the job never says "Stopped by you". */
  async function stopJob(jobId, mode = "now", { by = "user" } = {}) {
    const job = needJob(jobId);
    if (!["now", "after_cycle"].includes(mode)) throw httpError(400, "mode must be now or after_cycle");
    if (live.has(jobId)) {
      live.get(jobId).stoppedBy = by;
      const r = await registry.stopJob(jobId, mode);
      if (!r.ok) throw httpError(500, r.error || "the job could not be stopped");
    } else if (PAUSED_JOB.includes(job.status)) {
      await endPaused(job, stoppedText(by));
    }
    return jobView(needJob(jobId));
  }
  /** A job that is over has no waiting or working tasks. */
  const cancelOpenTasks = (jobId) => {
    for (const t of rows()?.listTasks(jobId) || [])
      if (OPEN_TASK.includes(t.status)) rows().updateTask(t.id, { status: "cancelled" });
  };
  const releaseBranch = (job) => { if (job.spent?.integration) worktrees?.release?.(job.spent.integration.ownerId); };

  /** End a job that is paused, so no running context cleans up after it. */
  function endPaused(job, reason) {
    const project = store.getProject(job.projectId);
    const ctx = project ? newContext(job, { project, directive: null }) : null;
    rows().updateJob(job.id, { status: "stopped", reason, spent: { ...(rows().getJob(job.id)?.spent || {}), ...(ctx ? owesLeftCheck(ctx, "stopped") : {}) } });
    settleStudioSteps(job.id);
    dropReports(job.id);
    settleStuck(job.id);
    cancelOpenTasks(job.id);
    releaseBranch(job);
    settleRepair(job.id);
    changed(job.projectId);
    settlePlanRun(job.id);
    putJobAway(job);
    void putBeesAway(job);
    return project ? noteLeftDebt(newContext(job, { project, directive: null })) : Promise.resolve(); // MTH-09
  }

  /**
   * v1.1.7 (MTH-04): the files this job may repair when it goes on, or null for an ordinary Resume. A paused repair job keeps those of its
   * files that still have an open finding; [] = none is left, so what goes on may only read. A finished job whose stuck work is tried again becomes one when open findings alone hold the gate closed.
   */
  function repairOnResume(job, project, stuck, fixDept) {
    const mode = job.spent?.gate || null;
    if (stuck ? mode?.pillarId || job.spent?.readOnlyJob : mode?.mode !== "repair") return null;
    rescan(job.projectId, job.spent?.integration?.cwd || project.path);
    if (!stuck) return openRepair(job.projectId, mode.files || []);
    const files = repairFor(project, stuck.taskId ? rows().getTask(stuck.taskId)?.deptId : fixDept, gate().repairFiles(job.projectId));
    return files.length ? files : null;
  }

  /** Only ever called from the user's click on Resume. approval, action: as in tryAgain(). */
  function resumeJob(jobId, { userInitiated = false, stuckId = null, approval = null, action = "retry", ask = true } = {}) {
    if (userInitiated !== true) throw httpError(403, "only the user can resume a Studio job");
    const job = needJob(jobId);
    orch().retryKeyLogins?.(); // HST-25
    const stuck = stuckId && job.status === "ready" ? stuckOf(job)[stuckId] || null : null; // WRK-29: "Try a Different Approach": only the stuck work goes on
    const pictures = job.status === "ready" && !stuckId ? rows().listTasks(jobId).filter((t) => t.status === "blocked_asset") : []; // v2.9.0: a finished job whose pictures still wait may go on with just those
    if ((!PAUSED_JOB.includes(job.status) && !pictures.length && !stuck) || live.has(jobId))
      throw httpError(409, "This job is not paused.");
    const project = needProject(job.projectId);
    const fixDept = stuck && !stuck.taskId ? deptForStuck(job, stuck) : null;
    if (stuck && !stuck.taskId && !fixDept) throw httpError(409, "No department fits this work any more.");
    if (stuck && (job.spent?.launches || 0) >= studioLaunchLimit(0, job.limits?.maxLaunches)) throw httpError(409, "This job used all of its AI launches. Merge or keep its work, and ask for the rest in a new job.");
    if (!studioOn(project)) throw httpError(409, "Switch Hive Studio on first.");
    if (!["normal", "full_tilt"].includes(store.getProtocol()) || orch().updateHold)
      throw httpError(409, orch().updateHold ? "An update is waiting. Resume after the restart." : "Switch to Normal or Full Tilt first.");
    const mode = job.spent?.gate || null;
    const repair = repairOnResume(job, project, stuck, fixDept);
    const docs = mode?.mode === "docs" ? job.spent.sharedFiles || [] : null;
    const pass = gate().admit({ projectId: job.projectId, kind: "studio_resume", repair, docs, items: mode?.mode === "read_only" || job.spent?.readOnlyJob === true || repair?.length === 0 ? [{ readOnly: true }] : null, paths: docs || repair || rows().listTasks(jobId).filter((t) => t.tier === 2).flatMap((t) => rows().getDepartment(t.deptId)?.owns || [""]), proof: mode?.pillarId ? { pillarId: mode.pillarId } : null });
    if (!pass.ok) throw httpError(409, `${pass.reason} This job stays as it is.`, { code: pass.code }); // MTH-04
    const copies = job.spent?.readOnlyJob !== true; // HST-28: a read-only job works in no copy, so neither setting matters to it
    if (copies && (job.workspace === "in_place_checkpointed") !== isInPlace(project))
      throw httpError(409, "The project's workspace mode changed since this job was paused. Switch it back or stop the job.");
    if (copies && job.workspace !== "in_place_checkpointed" && !orch().worktreesAllowed(project)) throw httpError(409, "Git worktrees are switched off, and this job only works in its own isolated copy. Switch them back on in Settings › Safety, or stop the job.");
    // HST-32: what goes on must still be what the user approved. Looked at last, so a card is only made for work that could start
    const fixFiles = fixDept ? approvedFilesOf(job, fixDept, null) : null;
    const more = fixDept ? [[fixDept, fixFiles ? "files" : "own", fixFiles || []]] : [];
    const scope = jobScope(job, more);
    if (scope.files.length) { const c = checkShared(project, scope.depts.filter((d) => d.files.length).map((d) => ({ dept: d.id, brief: "", needs: [], sharedFiles: d.files }))); if (!c.ok) throw httpError(409, c.message); }
    const stale = approval ? approvalProblem(approval, scope) : null;
    if (stale) throw httpError(409, `${stale} It needs your approval again.`, { code: "approval_stale" });
    if (!approval && needsApproval(job.threadId, scope, approvalOf(job)) && !approvalCovers(approvalOf(job), scope)) {
      if (!ask) throw httpError(409, "This needs your approval again, because the permission mode, the departments or the files changed. Ask for it in the chat.", { code: "approval_needed" });
      askAgain(job, { scope, stuckId, action, more, extra: [stuck ? `Only this goes on: ${oneLine(stuck.title, 200)}` : "", allowText(action, stuck)].filter(Boolean).join("\n"), entries: leadsOf(jobId).filter((t) => rows().getDepartment(t.deptId)).map((t) => { const b = readBrief(t); return { dept: rows().getDepartment(t.deptId).name, brief: b.task, needs: [], ...(b.sharedFiles?.length ? { sharedFiles: b.sharedFiles } : {}) }; }) });
    }
    const spent = approval ? { ...job.spent, planApproved: true, approval } : job.spent;
    const minutes = studioMinuteLimit(deptCount(jobId), job.limits?.maxMinutes); // a job from before v2.7.2 gets the scaled limit
    if (registry.get(jobId)) registry.unregister(jobId);
    registry.restore([{ id: jobId, kind: "studio", label: "Studio", startedAt: now() - (job.spent?.activeMs || 0), maxMinutes: minutes, status: "parked" }]);
    const r = registry.resumeJob(jobId, { userInitiated: true, source: "user" });
    if (!r.ok && (pictures.length || stuck)) {
      registry.unregister(jobId);
      throw httpError(409, `This job already used its whole time limit. Its finished work is safe: merge or keep it, and ask for ${stuck ? "the rest" : "the missing pictures"} in a new job.`);
    }
    if (!r.ok) {
      const pending = endPaused(job, "Stopped: the time limit was reached.").catch(() => {}); // MTH-12: whoever answers the click waits for it, so the answer never comes before the findings are saved
      throw httpError(409, "This job already used its whole time limit, so it was stopped.", { pending });
    }
    rows().requeuePausedTasks(jobId);
    for (const t of pictures) {
      rows().updateTask(t.id, { status: "queued" });
      if (t.parentId) rows().updateTask(t.parentId, { status: "queued" });
    }
    if (stuck?.taskId) requeueStuck(jobId, stuck.taskId);
    investigating.get(jobId)?.abort();
    if (job.spent?.quotaParked)
      orch().clearQuotaCooldowns?.(); // every seat was out: the user's click means "try them again"
    rows().updateJob(jobId, { status: "working", reason: null, ...(approval ? { spent } : {}), ...(pictures.length ? { spent: { ...spent, blockedAssets: {} } } : {}), ...(stuck ? { spent: { ...spent, ...(repair ? { gate: { mode: "repair", pillarId: null, files: repair }, repairDebt: gate().debtRows(job.projectId) } : mode?.mode === "repair" ? { gate: null } : {}), stuck: { ...job.spent.stuck, [stuck.id]: { ...stuck, settled: "retry" } }, ...(stuck.taskId ? { approach: { ...(job.spent.approach || {}), [stuck.taskId]: approachText(stuck) } } : {}) } } : {}) });
    settleStudioSteps(jobId);
    const ctx = newContext(rows().getJob(jobId), { project, directive: rows().getDirective(job.directiveId) });
    live.set(jobId, ctx);
    launch(ctx, () => [...rows().listTasks(jobId).filter((t) => t.tier === 2 && OPEN_TASK.includes(t.status)).map((t) => {
      const b = readBrief(t);
      ensureThread(project, t.deptId);
      return { deptId: t.deptId, brief: b.task, needs: b.needs || [], ...(b.sharedFiles?.length ? { sharedFiles: b.sharedFiles } : {}), leadTask: t };
    }), ...(fixDept ? addLeadTasks(ctx, [{ deptId: fixDept, brief: `Fix this: ${stuck.title}\n\n${approachText(stuck)}`, needs: [], ...(fixFiles ? { sharedFiles: fixFiles } : {}) }]) : [])]);
    return jobView(rows().getJob(jobId));
  }

  /** The user pressed Run Wax Seal on a finished job. */
  async function sealJob(jobId) {
    const job = needJob(jobId);
    if (live.has(jobId)) throw httpError(409, "The job is still running. It is sealed at the end.");
    if (CLOSED_JOB.includes(job.status) || PAUSED_JOB.includes(job.status))
      throw httpError(409, `This job is ${job.status.replace(/_/g, " ")}.`);
    if (job.spent?.readOnlyJob === true) throw httpError(409, "This job only read files, so there is nothing to seal."); // HST-28
    const project = needProject(job.projectId);
    if (sealing.has(jobId)) throw httpError(409, "The Wax Seal is already checking this job.");
    const ac = new AbortController();
    sealing.set(jobId, ac);
    try {
      if (job.spent?.integration && !(await folderOf(jobId))) throw httpError(409, "The job's branch is gone, so it cannot be checked.");
      const ctx = newContext(needJob(jobId), { project, directive: null });
      const seal = await runWaxSeal(ctx, { signal: ac.signal });
      if (!ac.signal.aborted) await captureProof(ctx, { signal: ac.signal });
      runProofSeal(ctx);
      return seal;
    } finally {
      sealing.delete(jobId);
    }
  }
  const sealing = new Map();
  /** Before a method is given up: nothing may be working, and what the open job made is committed on its own branch, so nothing is lost. */
  async function checkpointWork(projectId) {
    needProject(projectId);
    const job = rows() ? currentJob(projectId) : null;
    if ([...live.values()].some((c) => c.projectId === projectId) || (job && sealing.has(job.id)))
      throw httpError(409, "A Studio job of this project is still running. Stop it first.", { code: "job_running", ...(job ? { jobId: job.id } : {}) });
    const it = job?.spent?.integration;
    if (!it || CLOSED_JOB.includes(job.status) || !(await integrationHead(job.id)))
      return { jobId: job?.id || null, branch: null, commit: null };
    await worktrees.commitSnapshot(needProject(projectId).path, it.ownerId, "Studio: saved before the method was changed", { refuseLarge: true });
    return { jobId: job.id, branch: it.branch, commit: await integrationHead(job.id) };
  }

  /** Write the ticks into the planned.md of one folder. Returns false when that folder has none. */
  function writeTicks(dir, ticks) {
    const file = path.join(dir, "planned.md");
    if (!fs.existsSync(file)) return false;
    const bak = `${file}.bak`;
    const hadBak = fs.existsSync(bak);
    applyPlannedOps(file, { queenSignedOff: true, ops: ticks.flatMap((t) => t.items || []) });
    if (!hadBak) fs.rmSync(bak, { force: true });
    return true;
  }

  /**
   * The user's Merge or Keep. planned.md ticks travel with the work: in the merge itself, or on the branch that is kept. The live planned.md is
   * only ticked when the work really is in the checkout (a merge, or a job without its own branch); a kept branch ends the other ticks as refused.
   * recheck: the caller's last word right before the work is taken over; when it throws, nothing was.
   */
  async function acceptJob(jobId, action, { confirmUnverified = false, confirmQualityUnproven = false, confirmIncomplete = false, fileChoice = null, recheck = null } = {}) {
    if (!["merge", "keep"].includes(action)) throw httpError(400, "action must be merge or keep");
    return lockFor(`accept:${jobId}`)(async () => {
      const job = needJob(jobId);
      if (live.has(jobId) || !["ready", "stopped", "failed"].includes(job.status))
        throw httpError(409, live.has(jobId) ? "The job is still running." : `This job is already ${job.status.replace(/_/g, " ")}.`);
      if (job.spent?.readOnlyJob === true) throw httpError(409, "This job only read files, so there is nothing to merge or keep."); // HST-28
      const project = needProject(job.projectId);
      const it = job.spent?.integration || null;
      const merge = action === "merge" && Boolean(it);
      const seal = job.spent?.waxSeal?.status;
      if (merge && seal === "unverified" && confirmUnverified !== true)
        throw httpError(409, "The 🍯 Wax Seal is unverified: no project check ran, so nothing proves this work builds. Confirm the merge, or keep the branch.", { code: "seal_unverified" });
      if (merge && seal !== "passed" && seal !== "unverified")
        throw httpError(409, "The 🍯 Wax Seal has not passed, so this job cannot be merged. Run the Wax Seal again, or keep the branch.");
      // v2.9.0 (MTH-08): taking over working code is one decision, calling it proven another. The gate is never changed here.
      const gateOpen = gate().isOpen(job.projectId);
      const qualityUnproven = !gateOpen || ["missing_asset", "failed"].includes(job.spent?.proofSeal?.status);
      if (merge && qualityUnproven && confirmQualityUnproven !== true) throw httpError(409, "The production gate is closed: the hard parts of this work are not proven yet. You can still merge the code that works; the gate stays closed. Confirm that, or keep the branch.", { code: "quality_unproven" });
      const open = openWork(job); // HST-30: part of the work is a choice of its own. Keep is always possible
      if (merge && isOpen(open) && confirmIncomplete !== true) throw httpError(409, `This job is not complete: ${openText(open)}. Confirm that you want to merge the finished part, or keep the branch.`, { code: "job_incomplete", openWork: open });
      const ownFiles = merge ? gate().ownFiles(job.projectId, project.path) : [];
      // HST-17: the user's answer about files that are not in Git, carried out before anything else of this merge
      const files = merge && isObj(fileChoice) ? await worktrees.chooseFiles(project.path, { choice: fileChoice.choice, paths: fileChoice.paths, fingerprint: fileChoice.fingerprint, ownFiles, message: "Save project files before a Royal-Swarm merge" }) : null;
      if (!merge && recheck) await recheck();
      // While the gate is closed, a merge brings the code over but ticks nothing: unproven work must not look finished (MTH-08).
      const pending = rows().listPlanTicks(jobId).filter((t) => t.status === "pending");
      if (!gateOpen) for (const t of pending) rows().savePlanTick({ ...t, status: "refused" });
      const ticks = gateOpen ? pending : [];
      const mark = (status) => { for (const t of ticks) rows().savePlanTick({ ...t, status }); };
      const at = ticks.length ? await folderOf(jobId) : null; // WRK-44: the ticks are written into the job's own copy, so a parked one comes back first
      const onBranch = at && (await git(["ls-files", "--error-unmatch", "--", "planned.md"], { cwd: at.cwd })).ok;
      if (ticks.length && onBranch && writeTicks(at.cwd, ticks)) {
        noteHead(jobId, (await worktrees.commitSnapshot(project.path, it.ownerId, "Studio: update planned.md", { refuseLarge: true })).head);
        mark("on_branch");
      }
      let merged = null;
      if (merge) merged = await worktrees.merge(project.path, it.ownerId, { message: `Studio job ${jobId}`, ownFiles, fileChoice: files, ...(recheck ? { recheck } : {}) });
      if (ticks.length && !onBranch && (!it || merge)) {
        orch().applyOps(project, { queenSignedOff: true, ops: ticks.flatMap((t) => t.items || []) }, job.threadId);
        mark("applied");
      }
      if (merge) {
        for (const t of rows().listPlanTicks(jobId))
          if (t.status === "on_branch") rows().savePlanTick({ ...t, status: "applied" });
      } else if (it) {
        for (const t of rows().listPlanTicks(jobId))
          if (t.status === "pending") rows().savePlanTick({ ...t, status: "refused" });
      }
      rows().updateJob(jobId, { status: merge ? "merged" : "kept", reason: null });
      settleRepair(jobId);
      dropReports(jobId);
      settleStuck(jobId);
      if (it) {
        worktrees.release?.(it.ownerId);
        if (merge) {
          try { await worktrees.removeSafe(project.path, it.ownerId); } catch { /* the merged branch stays listed */ }
        } else putJobAway(job);
      }
      say(job.threadId, merge ? `Studio job merged into ${merged?.into || "your branch"}.` : it ? `Studio job kept on branch ${it.branch}. It is not in your checkout yet.` : "Studio changes accepted.", { studioJobId: jobId });
      changed(job.projectId);
      if (it && !merge) orch().stopPlanRunFor?.(job.threadId, "the Studio work was kept on its own branch");
      else orch().planTurnExit?.(job.threadId, { result: { ok: true } });
      return { job: jobView(rows().getJob(jobId)), merged, ...(qualityUnproven ? { qualityUnproven: true } : {}) };
    });
  }

  /** MTH-15: what leaves the project with this Merge or Keep: { files, cwd }, or null. An Isolated job that is only kept deletes nothing. What cannot be read throws. */
  async function deletedArt(job, action) {
    const project = store.getProject(job.projectId);
    if (!project || live.has(job.id) || !["ready", "stopped", "failed"].includes(job.status) || job.spent?.readOnlyJob === true) return null;
    const it = job.spent?.integration || null;
    if (it) return action === "merge" ? worktrees.deletedFiles(project.path, it.ownerId).then(({ files, cwd }) => ({ files, cwd: cwd || project.path })) : null;
    if (!job.spent?.snapshotId) return null;
    const cmp = await snapshots.compareSnapshot({ snapshotId: job.spent.snapshotId });
    if (cmp?.ok !== true) throw new Error(cmp?.message || "the saved state of this job could not be compared completely");
    return { files: (cmp.changedInOwns || []).filter((c) => c.status === "deleted").map((c) => c.relPath).filter((f) => gate().isGone(path.join(project.path, f))), cwd: project.path };
  }
  /**
   * The user's Merge or Keep, with the question about deleted checklist pictures in front (MTH-15). acceptJob() decides and merges exactly as before, and
   * looks again right before it takes the work over; the checklist is changed after it, only on "update", and a failure there leaves the merge as it is.
   */
  async function acceptWithChecklist(jobId, action, { checklist = null, ...opts } = {}) {
    const job = needJob(jobId); const project = store.getProject(job.projectId); const isolated = Boolean(job.spent?.integration);
    const { seen, recheck } = await askDeleted({ gate: gate(), projectId: job.projectId, action: isolated ? "merge" : "accept", look: () => deletedArt(needJob(jobId), action) });
    const choice = checklistAnswer(seen, checklist);
    const done = await acceptJob(jobId, action, { ...opts, recheck: (now = null) => recheck(now && { files: now.files, cwd: now.cwd || project.path }) });
    if (choice !== "update") return done;
    const { projectId } = needJob(jobId);
    const result = syncDeleted({ gate: gate(), projectId, projectDir: needProject(projectId).path, seen });
    if (result.warning) say(needJob(jobId).threadId, result.warning, { studioJobId: jobId });
    changed(projectId);
    return { ...done, checklist: result };
  }

  // ==== Setup — presets, departments and their memory ====
  const deptView = (d) => {
    const { modelPin, archived, ...rest } = d;
    return { ...rest, leadSlot: modelPin, archived, effectiveSpecialty: effectiveSpecialty(d) };
  };
  const needDept = (id) => needRows().getDepartment(id) || (() => { throw httpError(404, "unknown department"); })();
  const FIELDS = ["name", "icon", "scope", "owns", "specialty", "memoryMode", "climbMode", "pinned", "sort", "archived"];
  /** v1.4.0 (MOD-07): the Lead the user pinned, or null. A wrong Lightning wish is a 400; the other fields stay as they came. */
  function normalizeLeadSlot(slot) {
    if (slot === null) return null;
    if (!isObj(slot)) throw httpError(400, "leadSlot must be null or { providerId, model, effort }");
    const { serviceTier, ...rest } = slot;
    return { ...rest, ...savedServiceTier(serviceTier, rest.providerId, { strict: true, where: "leadSlot.serviceTier" }) };
  }
  function deptPatch(input) {
    const out = {};
    for (const k of FIELDS) if (input[k] !== undefined) out[k] = input[k];
    if (input.leadSlot !== undefined) out.modelPin = normalizeLeadSlot(input.leadSlot);
    if (out.specialty !== undefined) {
      try { out.specialty = normalizeSpecialty(out.specialty); } catch (e) { throw httpError(400, e.message); }
    }
    return out;
  }

  async function setConfig({ projectId, patch, midJobAction = null }) {
    const project = needProject(projectId);
    if (!isObj(patch)) throw httpError(400, "patch must be an object");
    const next = normalizeProjectStudio(patch, { prev: project.studio, strict: true });
    if (next.enabled) needRows();
    const cur = settingsOf(project);
    const hold = holdFor(projectId);
    const structural = next.enabled !== cur.enabled || next.workspace !== cur.workspace;
    if (structural && hold?.live) {
      if (midJobAction !== "park" && midJobAction !== "finish")
        throw httpError(409, "A Studio job is running. Choose whether it should finish first or be paused.", { code: "job_running", jobId: hold.jobId });
      // Either way the running step ends first, so the change is applied afterwards and the click answers at once.
      const ctx = live.get(hold.jobId);
      if (midJobAction === "park") parkJob(ctx, "Studio settings were changed");
      void ctx.done.finally(() => {
        try { setConfigNow(projectId, patch); } catch { /* the project was removed meanwhile */ }
      });
      return { studio: cur, pending: true };
    }
    return { studio: setConfigNow(projectId, patch) };
  }
  function setConfigNow(projectId, patch) {
    const p = store.updateProject(projectId, { studio: patch });
    changed(projectId);
    return p.studio;
  }

  function createDept(input) {
    const project = needProject(input.projectId);
    const patch = deptPatch(input); // first: an unknown specialty is a 400
    const clean = createCustomDepartment(input);
    const d = must(needRows().createDepartment({ projectId: project.id, ...deptPatch({ ...clean, ...patch, leadSlot: input.leadSlot }) }, { sharedPaths: sharedOf(project) })).department;
    ensureThread(project, d.id);
    changed(project.id);
    return deptView(rows().getDepartment(d.id));
  }
  function updateDept(id, input) {
    const d = needDept(id);
    const { archived, ...patch } = deptPatch(input);
    if (archived === true && inUse(d))
      throw httpError(409, "This department is working right now. Stop the job first.");
    if (Object.keys(patch).length)
      must(rows().updateDepartment(id, patch, { sharedPaths: sharedOf(store.getProject(d.projectId)) }));
    if (archived !== undefined) must(rows().archiveDepartment(id, archived === true));
    changed(d.projectId);
    return deptView(needDept(id));
  }
  const openIn = (d) => [...live.values()].some((c) => c.projectId === d.projectId && ["planning", "working", "reviewing"].includes(c.depts.get(d.id)?.status));
  /** v1.1.10: a job that is still being set up has no task for its departments yet, so it holds them all. */
  const inUse = (d) => openIn(d) || [...live.values()].some((c) => c.projectId === d.projectId && rows().getJob(c.id)?.status === "planning");

  function applyPreset({ projectId, presetId, selectedKeys = null, repoScan = null, engine = null }) {
    const project = needProject(projectId);
    needRows();
    const found = detectGameEngine(project.path); // v2.9.0: the project's own files win; `engine` helps a brand new, still empty project
    const engineIs = found.engine !== "generic" ? found.engine : normalizeEngine(engine);
    const built = buildDepartmentsFromPreset(presetId, { selectedKeys, repoScan, engine: engineIs, engineRoot: found.root });
    const list = Array.isArray(built) ? built : built.departments;
    const sharedPaths = [...new Set([...sharedOf(project), ...sharedPathsFor(presetId, { engine: engineIs, root: found.root, repoScan })])];
    const have = new Set(rows().listDepartments(projectId, { includeArchived: true }).map((d) => d.name.toLowerCase()));
    const made = [];
    const skipped = [];
    for (const d of list) {
      if (have.has(d.name.toLowerCase())) {
        skipped.push({ name: d.name, reason: "a department with this name already exists" });
        continue;
      }
      const r = rows().createDepartment({ projectId, name: d.name, icon: d.icon, scope: d.scope, owns: d.owns || [], specialty: d.specialty || null }, { sharedPaths });
      if (!r.ok) {
        skipped.push({ name: d.name, reason: String(r.error).replace(/_/g, " ") });
        continue;
      }
      ensureThread(project, r.department.id);
      made.push(deptView(rows().getDepartment(r.department.id)));
    }
    const studio = setConfigNow(projectId, { presetId, sharedPaths });
    return { departments: made, skipped, studio };
  }

  function suggestFromRepo(projectId) {
    const project = needProject(projectId);
    const r = scanRepoForSuggestions(project.path);
    if (!r.ok) throw httpError(400, r.error || "the project folder could not be read");
    const warnings = [r.truncated ? "The project is very large, so only part of it was scanned." : "", r.leftoverCount ? `${r.leftoverCount} source file(s) are not covered by a suggestion.` : ""].filter(Boolean);
    return { suggestions: r.suggestions, coveragePct: r.coveragePct, scaffoldOnly: r.scaffoldOnly, sharedPaths: r.sharedPaths || [], warnings, kind: r.kind, leftovers: r.leftovers };
  }

  function detail(id) {
    const d = needDept(id);
    const job = currentJob(d.projectId);
    const workers = (store.state?.workers || []).filter((w) => w?.deptId === id).slice(-30);
    const leadMessages = (d.threadId ? store.getMessages(d.threadId) : []).slice(-40).map((m) => ({ id: m.id, role: m.role, text: String(m.text || "").slice(0, 8000), at: m.at, lead: m.meta?.lead === true }));
    return { department: deptView(d), memory: rows().listActiveMemory(id), pollenQueue: job ? workerTasks(job.id, id).map(taskView) : [], workers, leadMessages, leadSuggestion: suggestionFor(d) };
  }

  function memoryAction(id, { action, kind = "note", text = "", paths = [], memoryId = null }) {
    const d = needDept(id);
    if (memoryId && ![...rows().listActiveMemory(id), ...rows().listArchivedMemory(id)].some((m) => m.id === memoryId))
      throw httpError(404, "unknown memory entry");
    if (action === "add") must(rows().addMemory({ deptId: id, kind, text, paths: strings(paths, 20), source: "user" }));
    else if (action === "pin") {
      if (!memoryId) throw httpError(400, "memoryId is required");
      must(rows().pinMemory(memoryId, !rows().listActiveMemory(id).find((m) => m.id === memoryId)?.pinned));
    } else if (action === "supersede") {
      if (!memoryId) throw httpError(400, "memoryId is required");
      must(rows().supersedeMemory(memoryId, { kind, text, paths: strings(paths, 20), source: "user" }));
    } else if (action === "clear") { must(rows().clearMemory(id)); }
    else throw httpError(400, "action must be add, pin, supersede or clear");
    changed(d.projectId);
    return rows().listActiveMemory(id);
  }

  function split(id, { newName, newIcon, newScope, moveOwns = [], moveMemoryIds = [] }) {
    const d = needDept(id);
    if (inUse(d)) throw httpError(409, "This department is working right now. Stop the job first.");
    const r = must(rows().splitDepartment(id, { name: newName, icon: newIcon, scope: newScope, paths: strings(moveOwns, 200), memoryIds: strings(moveMemoryIds, 500) }, { sharedPaths: sharedOf(store.getProject(d.projectId)) }));
    ensureThread(store.getProject(d.projectId), r.department.id);
    changed(d.projectId);
    return { parent: deptView(r.parent), child: deptView(rows().getDepartment(r.department.id)) };
  }
  function merge(id, targetDeptId) {
    const d = needDept(id);
    const target = needDept(targetDeptId);
    if (inUse(d) || inUse(target)) throw httpError(409, "This department is working right now. Stop the job first.");
    const r = must(rows().mergeDepartments(id, targetDeptId));
    changed(d.projectId);
    return { target: deptView(r.department) };
  }
  function remove(id, { mergeIntoDeptId = null, discardMemory = false } = {}) {
    const d = needDept(id);
    if (inUse(d)) throw httpError(409, "This department is working right now. Stop the job first.");
    must(rows().deleteDepartment(id, { mergeIntoDeptId, discardMemory: discardMemory === true }));
    changed(d.projectId);
    return {};
  }

  // ---- Snapshots: show and put back single files (HST-07) ----
  const needSnapshot = (id) => { const s = needRows().getSnapshot(id); if (!s) throw httpError(404, "unknown snapshot"); if (!s.undoAvailable) throw httpError(409, "The saved copies of this run are no longer on this PC."); return s; };
  async function snapshotDiff(id) {
    needSnapshot(id);
    const r = await snapshots.compareSnapshot({ snapshotId: id });
    if (!r.ok) throw httpError(409, r.message || r.error || "the files could not be compared");
    return r;
  }
  async function snapshotRestore(id, { selectedPaths = [], expectedHashes = {} } = {}) {
    const s = needSnapshot(id);
    if (!Array.isArray(selectedPaths) || !isObj(expectedHashes))
      throw httpError(400, "selectedPaths and expectedHashes are required");
    if ([...live.values()].some((c) => c.projectId === s.projectId))
      throw httpError(409, "The job is still running. Put files back once it has stopped.");
    return lockFor(`write:${s.projectId}`)(async () => {
      if (!selectedPaths.length)
        return snapshots.restoreSelectedFiles({ snapshotId: id, selectedPaths, expectedHashes });
      const free = orch().claimProjectWrite?.(store.getProject(s.projectId), `restore_${id}`);
      if (free === null) throw httpError(409, "A bee is editing this project right now. Put files back once it has finished.");
      try {
        return await snapshots.restoreSelectedFiles({ snapshotId: id, selectedPaths, expectedHashes });
      } finally {
        free?.();
        changed(s.projectId);
      }
    });
  }

  // ---- Queen prompt hook: the block the orchestrator puts in front of her message ----
  /** Text for the Queen's prompt; "" whenever Studio is off, so her prompt stays byte-identical. */
  /** v2.9.0 (MTH-04): what the Queen may still start while the production gate is closed. "" for an open gate or a legacy project. */
  function gateNote(projectId) {
    let st = null;
    try {
      st = gate().status(projectId);
    } catch {
      return "## Production gate: it could not be read, so no automatic work starts. Tell the user.";
    }
    if (!st || st.open) return "";
    const why = gate().admit({ projectId, kind: "studio_job" });
    const files = gate().repairFiles(projectId);
    return [
      `## Production gate: CLOSED. ${why.ok ? "" : why.reason}`,
      ...st.pillars.filter((p) => !p.open).slice(0, 12).map((p) => `- ${p.id} | ${oneLine(p.title, 80)} | ${p.verdict || "UNVERIFIED"}${p.message ? ` | ${oneLine(p.message, 160)}` : ""} | proof starts used ${p.proof.launches} of ${p.proof.maxLaunches}${p.proof.raisedByUser ? " (raised by you)" : ""}${p.rejectedMethods.length ? ` | failed methods: ${p.rejectedMethods.join(", ")}` : ""}`),
      !why.ok && why.code !== "gate_locked" ? 'The server only starts research now (add "readOnly": true to every department entry). Everything else, proof work too, is refused, whatever it is called.' : 'The server only starts two kinds of department work now: research (add "readOnly": true to every department entry) or the proof of ONE part (add "proof": "<part id>" to every department entry). Everything else is refused, whatever it is called.',
      ...(files.length ? [`One more kind may start: the repair of the open findings (add "repair": true to every department entry). It may only change exactly these files, and only by the department that owns them: ${files.join(", ")}.`] : []),
      ...(why.ok || why.code === "gate_locked" ? [`Documents may go on, too: an entry with "sharedFiles" that names only .md and .txt files in ${EXPORT_DIR} (never ${LOCKED_NAMES}), as a job of its own. The user approves the list first.`] : []),
    ].join("\n");
  }
  function queenBlock(project, { full = true, threadId = null } = {}) {
    if (!studioOn(project) || !rows()) return "";
    const depts = rows().listDepartments(project.id);
    if (!depts.length) return studioHoldNote(holdFor(project.id), { threadId }); // archived departments: an open job still holds the project
    return [full ? studioQueenBlock(depts, sharedOf(project)) : studioRoutingIndex(depts, sharedOf(project)), studioHoldNote(holdFor(project.id), { threadId }), gateNote(project.id)].filter(Boolean).join("\n\n");
  }

  return {
    /** HST-17 "Work in the project folder instead": the project's own Checkpointed switch, as in Studio Setup. */
    useProjectFolder: (projectId) => setConfigNow(projectId, { workspace: "in_place_checkpointed" }),
    enabled: studioOn, isInPlace, summary, changed, flush, onJobChange, start, stopJob, resumeJob, sealJob, acceptJob, acceptWithChecklist, stuckAction, holdFor, plainPlanHold, onlyReads, checkShared, approvalScope: (project, threadId, entries, again = null) => planScope(project, threadId, { entries, again }), planProblem, wake, enqueueTask, takeSnapshot, queenBlock,
    queenBlockHash: (project) => sha256(queenBlock(project)).slice(0, 16), parseQueenDispatch,
    /** The studio job a chat Stop on this thread must stop too. */
    liveJobOf: (threadId) => [...live.values()].find((c) => c.threadId === threadId)?.id || null,
    whenDone: (jobId) => live.get(jobId)?.done || Promise.resolve(),
    jobs: (projectId) => needRows().listJobs(projectId).slice(0, 50).map(jobView), job: (id) => jobView(needJob(id)),
    auditTarget, jobEvidence, jobBuilders, integrationHead, checkpointWork, stuckEvidence, saveStuckBrief, frozenSource, fixFindings, offerFindings,
    lookAgain, refusedDrawings,
    /** MTH-11: the looks at leftover files that boot() or a start began. */
    leftChecksDone: () => Promise.all([...leftChecks.values()]).then(() => {}),
    linkCouncil: (jobId, runId) => {
      rows()?.updateJob(jobId, { council: { runId } });
      const j = rows()?.getJob(jobId);
      if (j) changed(j.projectId);
    },
    setConfig, applyPreset, suggestFromRepo, presets: () => ({ presets: STUDIO_PRESETS, addons: STUDIO_ADDONS, icons: STUDIO_ICON_PALETTE, specialties: specialtyChoices() }), settings: (projectId) => settingsOf(needProject(projectId)),
    departments: (projectId, o) => {
      needProject(projectId);
      return needRows().listDepartments(projectId, o).map(deptView);
    }, createDept, updateDept, detail, memoryAction, split, merge, remove,
    reorder: (projectId, ids) => {
      needProject(projectId);
      must(needRows().reorderDepartments(projectId, strings(ids, 1000)));
      changed(projectId);
    },
    snapshotDiff, snapshotRestore, ownership, needDept, climbAllowed, wake,
    /** WRK-44: why the folder of this job may not be put away right now, or null. */
    folderInUse: (ownerId) => { const id = ownerId.startsWith("studio_") ? ownerId.slice(7) : null; return id && (live.has(id) ? "its Studio job is running" : sealing.has(id) ? "its Wax Seal is running" : investigating.has(id) ? "an investigator is reading it" : null); },
    /** Boot: the kept branches of unfinished jobs must survive the automatic clean-up of empty worktrees. */
    boot() {
      const open = new Set();
      for (const p of store.state?.projects || []) for (const j of rows()?.listJobs(p.id) || []) {
        if (HOLDING_JOB.includes(j.status)) open.add(j.id);
        if (PAUSED_JOB.includes(j.status)) settleStudioSteps(j.id); // the restart paused it, not closeJob()
        try { dropIdleGrants(j); } catch { /* MTH-09: the next start tries again */ }
        if (HOLDING_JOB.includes(j.status) && j.spent?.integration) worktrees?.hold?.(j.spent.integration.ownerId);
        if (j.spent?.waxSeal?.status === "running")
          rows().updateJob(j.id, { spent: { ...j.spent, waxSeal: { status: "idle", summary: "Royal-Swarm was closed before all checks ran.", checkedAt: null } } });
      }
      if (rows()) for (const p of store.state?.projects || []) { try { retryLeftChecks(p.id); } catch { /* the mark stays, and the next start asks again */ } }
      if (rows()) reportFiles.sweep(open);
    },
    /** End Now, an update or a shutdown also ends the checks the user started by hand. */
    stopSeals() { for (const ac of [...sealing.values(), ...investigating.values()]) ac.abort(); },
    close() {
      clearTimeout(dirtyTimer);
      dirtyTimer = null;
    },
  };
}

/** May this department (or, without one, this project) use Honey Climb? */
export function climbAllowed(project, dept = null) {
  if (!studioOn(project)) return false;
  if (dept?.climbMode === "on") return true;
  return dept?.climbMode !== "off" && project.studio.honeyClimbEnabled === true;
}

// ==== Honey Climb and Ever-Buzz — shared seats and hold reasons (HIL-01, PST-01) ====

/** CycleError codes -> HTTP status. Everything the user can fix is a 409 with the engine's own words. */
const cycleStatus = (e) => (e?.status ? e : httpError(/NOT_FOUND/.test(e?.code || "") ? 404 : e?.code ? 409 : 400, e?.message || String(e), { code: e?.code }));
const FINAL_RUN = ["done", "failed", "stopped", "cancelled"];
/** <dataDir>/honey-climb-captures/<runId>/first-render.png */
export const CAPTURE_DIR = "honey-climb-captures";
const CAPTURE_FILE = "first-render.png";
const CAPTURE_KEEP_MS = 14 * 86_400_000;
const MAX_CAPTURE_BYTES = 64 * 1024 * 1024;
const RUN_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Why the app refuses to start another seat of a climb or marathon right now, or null (PST-01: that is a pause, not a failure). */
/** v2.9.0 (MTH-04): a climb and a marathon scale work by themselves, so a closed production gate stops them too. */
const gateRefusal = (store, projectId, kind, paths) => {
  const a = productionGateOf(store).admit({ projectId, kind, paths: paths?.length ? paths : [""] });
  return a.ok ? null : a;
};
const needOpenGate = (store, projectId, kind, paths) => {
  const no = gateRefusal(store, projectId, kind, paths);
  if (no) throw httpError(409, no.reason, { code: no.code });
};
const holdReason = (store, orch, gated = null) => (store.getProtocol() === "wind_down" ? "wind_down" : orch().updateHold ? "update_hold" : gated && gateRefusal(store, ...gated) ? "production_gate" : null);
/** A seat that was refused before it started never counts as an attempt or a cycle. */
const orHeld = (r) => {
  if (r?.held && r.holdReason === "seat_save") throw heldError("seat_save", r.error);
  if (r?.held) throw heldError(/wind_down/.test(r.error || "") ? "wind_down" : "update_hold", r.error);
  return r;
};

/** v1.1.11 (WRK-42): a climb or marathon keeps its seats for hours. Is one of them on SAVE by now? Asked without waiting. */
const saveHold = (store, seats) => (seats.some((s) => s && seatOnSave(store.state?.priorities, s, s.model)) ? "seat_save" : null);
/** The same question on a fresh router state, right before a run and before anything is written for it. Never swaps the seat: Resume picks new ones. */
const needFreeSeat = async (store, orch, seat) => {
  const state = await Promise.resolve().then(() => orch().routerState()).catch(() => null);
  const why = pickedSeatBlock(store.state?.priorities, state, seat, seat.model);
  if (why) throw heldError("seat_save", `${seat.label || seat.id} may not run now: ${why}`);
};

/** Why a paused climb or marathon cannot go on yet (cycle_engine.mjs quota reasons). */
const QUOTA_TEXT = Object.freeze({
  five_hour_ceiling: "The 5-hour quota is at this run's ceiling. Try again after it resets.",
  telemetry_unavailable: "There is no fresh quota reading, so nothing is started. Try again in a moment.",
  five_hour_delta_cap: "This run has already used its whole 5-hour quota share. Stop it and start a new one.",
  weekly_delta_cap: "This run has already used its whole weekly quota share. Stop it and start a new one.",
});

/** Seats a climb or marathon may use: worker, plus a critic from another maker. */
/** Reviewers for a proof, one per maker, best first, and how many makers could review at all. The same kind of seat as a climb's critic. */
export function proofSeats(state) {
  const able = Object.fromEntries(Object.entries(state?.providers || {}).filter(([, p]) => !p.queenOnly && p.available !== false && p.enabled !== false && (p.capabilities || []).includes("review") && !isToollessQueenRunner(p)).map(([id, p]) => [id, { ...p, agyPlanMode: false }]));
  const makers = new Set(Object.keys(able).map(providerFamily));
  const seats = [];
  for (const left = { ...able }; Object.keys(left).length;) {
    const c = pickLead({ ...state, providers: left }, { explain: false });
    if (!c.ok) break;
    seats.push({ id: c.provider.id, provider: c.provider });
    for (const id of Object.keys(left)) if (providerFamily(id) === providerFamily(c.provider.id)) delete left[id];
  }
  return { seats, makers: makers.size };
}

function pickSeats(state, { critic = false } = {}) {
  const w = pickForTask("code", state);
  if (!w.ok) throw httpError(409, `No worker seat is free: ${w.reason}`);
  if (!critic) return { worker: w.provider, critic: null };
  // A climb's picture critic keeps its own rule: another maker's native seat, never Fable and never headless agy (plan mode
  // only reads inside the project folder, and the pictures live outside it).
  const rest = { ...state, providers: Object.fromEntries(Object.entries(state.providers).filter(([id, p]) => !p.queenOnly && providerFamily(id) !== providerFamily(w.provider.id)).map(([id, p]) => [id, { ...p, agyPlanMode: false }])) };
  const c = pickLead(rest, { explain: false });
  if (!c.ok) throw httpError(409, "A picture climb needs a second maker's model as the critic, and none is free.");
  return { worker: w.provider, critic: c.provider };
}

/** What the climb engine is told about a bee's run. After a hang the advice is only useful whole, so it is never clipped. */
export function climbWorkerResult(r) {
  const summary = oneLine(r.text || r.error, 500);
  return r.ok ? { ok: true, summary } : { ok: false, summary, error: r.timedOut ? hungRunFeedback(r) : oneLine(r.error || "the worker failed", 500) };
}

// ==== Honey Climb — measure, keep only a strict gain, wait for the user's Arm click ====
/**
 * 🍯 Honey Climb service. A proposal is only a card: the climb starts from the user's own Arm click (HIL-01), always in
 * a worktree of its own.
 */
export function createHoneyClimbService({ store, orchestrator, registry, worktrees, studio, emit = () => {}, getUsage, dataDir, now = Date.now, runClimb = runHoneyClimb, keeper = createWorktreeKeeper({ worktrees, now }) }) {
  const armory = createClimbArmory({ now });
  const orch = () => orchestrator();
  const rows = () => store.studioStore;
  const need = (id) => rows()?.getHillRun(id) || (() => { throw httpError(404, "unknown climb"); })();
  const isMine = (r) => r && r.kind !== "ever_buzz";
  const running = new Map(); // runId -> promise
  const clocks = new Map(); // runId -> { base, since }: the time this climb really ran, kept across a pause
  const resuming = new Set();

  // The first render must be on screen before the user can judge it, and the engine puts the folder back right after it
  // was made. So it is copied away while it still exists: one PNG per climb, under a name only the server ever chooses.
  const captureBase = () => path.join(dataDir, CAPTURE_DIR);
  function saveCapture(runId, e) {
    const png = Buffer.isBuffer(e.picture) ? e.picture : Array.isArray(e.frames) ? e.frames.find(Buffer.isBuffer) : null;
    if (!png || !RUN_DIR_RE.test(runId)) return;
    try { writeFileAtomic(path.join(captureBase(), runId, CAPTURE_FILE), png); patchSpent(runId, { capture: { attempt: e.attempt || null, at: now() } }); }
    catch { patchSpent(runId, { capture: null }); } // no preview: the card says so and "Looks right" stays off
  }
  /** Path of the saved picture, or null. Built only from the stored run id; a link or a missing file counts as none. */
  function captureFile(run) {
    if (!run?.spent?.capture || !RUN_DIR_RE.test(run.id)) return null;
    const file = path.join(captureBase(), run.id, CAPTURE_FILE);
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > MAX_CAPTURE_BYTES) return null;
      return fs.realpathSync.native(file) === path.join(fs.realpathSync.native(captureBase()), run.id, CAPTURE_FILE) ? file : null;
    } catch { return null; }
  }
  function capture(runId) {
    const run = need(runId);
    const f = isMine(run) ? captureFile(run) : null;
    return f ? fs.readFileSync(f) : null;
  }
  /** Pictures of climbs that ended two weeks ago. An open, paused or unknown climb keeps its picture. */
  function pruneCaptures() {
    let names = [];
    try { names = fs.readdirSync(captureBase()); } catch { return; }
    for (const id of names) {
      const run = RUN_DIR_RE.test(id) ? rows()?.getHillRun(id) : null;
      if (!run || !FINAL_RUN.includes(run.status) || !(now() - run.updatedAt > CAPTURE_KEEP_MS)) continue;
      try {
        const dir = path.join(captureBase(), id);
        if (fs.lstatSync(dir).isDirectory()) fs.rmSync(dir, { recursive: true, force: true });
      } catch { /* next start */ }
    }
  }

  function view(run) {
    if (!run) return null;
    const s = run.spent || {};
    const st = s.state || {};
    const spec = run.spec || {};
    const v = spec.verifier || {};
    const waiting = registry.get(run.id)?.status === "waiting";
    return {
      runId: run.id, kind: spec.kind || run.kind, status: waiting ? "waiting" : run.status, reason: run.reason || null, deptId: run.deptId || null, threadId: run.threadId || null, goal: spec.title || spec.goal || "",
      attempt: st.attempt || 0, maxAttempts: spec.limits?.attempts ?? null, plateau: st.stale || 0, maxPlateau: spec.limits?.plateau ?? null, baseline: run.baseline ?? null, best: run.best ?? null,
      unit: v.unit || "", direction: v.direction || null, target: v.target ?? null, guardsOk: s.guardsOk ?? null, history: (st.history || []).slice(-8), awaitingArm: run.status === "awaiting_arm", pendingGate: waiting,
      stopAfterCycle: Boolean(registry.get(run.id)?.stopAfterCycle), setAside: s.setAside || null, launchesUsed: st.budget?.used || 0, launchesMax: spec.limits?.maxLaunches ?? null,
      previewUrl: waiting && captureFile(run) ? `/api/v2/honey-climb/${encodeURIComponent(run.id)}/capture?v=${s.capture.at}` : null,
      branch: s.worktree?.branch || null, proposal: run.status === "awaiting_arm" ? { spec, revisionHash: s.revisionHash } : null,
    };
  }
  function push(id) { const r = rows()?.getHillRun(id); if (!r) return; emit("honey_climb_update", { projectId: r.projectId, run: view(r) }); studio.changed(r.projectId); }
  const patchSpent = (id, spent, rest = {}) => rows().updateHillRun(id, { ...rest, spent: { ...(need(id).spent || {}), ...spent } });

  /** fileChoice (HST-17): the answer the job or run that proposes it already has. Another list of open files refuses the proposal. */
  async function propose({ projectId, threadId = null, deptId = null, jobId = null, spec, fileChoice = null }) {
    const project = store.getProject(projectId);
    if (!project) throw httpError(404, "unknown project");
    const dept = deptId ? studio.needDept(deptId) : null;
    if (!climbAllowed(project, dept)) throw httpError(409, "Honey Climb is switched off for this department.");
    if (!orch().worktreesAllowed(project))
      throw httpError(409, "Honey Climb needs isolated worktrees, because a rejected attempt puts the whole folder back.");
    if (dept) {
      const bad = effectiveAuditChanges((Array.isArray(spec?.owns) ? spec.owns : []).map((p) => ({ path: String(p).replace(/\/\*\*$/, "") })), dept.id, studio.ownership(project)).violations;
      if (bad.length)
        throw httpError(400, `The climb names files ${dept.name} does not own: ${bad.slice(0, 5).map((v) => v.path).join(", ")}`);
    }
    const id = newId("hill");
    const owner = `climb_${id}`;
    const wt = await worktrees.create(project.path, owner, { fileChoice });
    if (!wt) throw httpError(409, "The climb's worktree could not be created.");
    const drop = () => worktrees.removeSafe(project.path, owner).catch(() => {});
    const p = armory.propose(spec, { workspaceRevision: await createGitWorkspace({ root: wt.path, isolated: true }).checkpoint(), proposedBy: deptId || "queen", cwd: wt.cwd });
    if (!p.ok) {
      await drop();
      throw httpError(400, `The climb proposal is not valid: ${p.errors.slice(0, 4).join("; ")}`, { errors: p.errors });
    }
    worktrees.hold?.(owner);
    rows().createHillRun({ id, projectId, threadId, deptId, jobId, kind: "honey_climb", spec: p.spec, status: "awaiting_arm", spent: { proposalId: p.proposalId, revisionHash: p.revisionHash, worktree: { ownerId: owner, path: wt.path, cwd: wt.cwd, branch: wt.branch, ...(wt.missingFiles ? { missingFiles: wt.missingFiles } : {}) } } });
    push(id);
    return view(need(id));
  }

  /** HIL-01: the user's own click, on exactly this spec and workspace. A changed spec comes back for a new confirmation. */
  async function arm({ runId, spec = null, revisionHash, handsOffConsent, namedFiles }) {
    const run = need(runId);
    if (!isMine(run) || run.status !== "awaiting_arm") throw httpError(409, "This climb is not waiting to be armed.");
    needOpenGate(store, run.projectId, "honey_climb", (spec || run.spec).owns);
    if (!["normal", "full_tilt"].includes(store.getProtocol()) || orch().updateHold)
      throw httpError(409, "Switch to Normal or Full Tilt first.");
    const wt = run.spent.worktree;
    const workspace = createGitWorkspace({ root: wt.path, isolated: true });
    const wanted = spec || run.spec;
    let proposalId = run.spent.proposalId;
    const edited = spec && JSON.stringify(spec) !== JSON.stringify(run.spec);
    if (edited || !armory.get(proposalId)) { // edited by the user, or forgotten by a restart: same content = same hash
      const p = armory.propose(wanted, { workspaceRevision: await workspace.checkpoint(), proposedBy: "user", cwd: wt.cwd });
      if (!p.ok) throw httpError(400, `The climb is not valid: ${p.errors.slice(0, 4).join("; ")}`);
      proposalId = p.proposalId;
      patchSpent(runId, { proposalId, revisionHash: p.revisionHash }, { spec: p.spec });
      push(runId);
      if (p.revisionHash !== revisionHash) throw httpError(409, "The climb or its files changed. Check the card and arm it again.", { code: "ERR_REVISION_MISMATCH" });
    }
    const seats = await seatsFor(need(runId)); // from here to the start nothing awaits, so a double click starts one climb
    if (need(runId).status !== "awaiting_arm" || running.has(runId))
      throw httpError(409, "This climb is not waiting to be armed.");
    let armed;
    try { armed = armory.arm({ proposalId, userConfirmed: true, source: "user", revisionHash, handsOffConsent: handsOffConsent === true, namedFiles }); } catch (e) { throw cycleStatus(e); }
    const busy = registry.busyJob();
    if (busy) throw httpError(409, `Another autonomous job is already running (${busy.label || busy.id}).`);
    patchSpent(runId, { state: null, activeMs: 0, capture: null });
    begin(need(runId), seats, { armToken: armed.armToken });
    return view(need(runId));
  }

  const seatsFor = async (run) => pickSeats(await orch().routerState(), { critic: ["picture", "constrained_perf_visual", "video"].includes(run.spec.kind) });

  /** Nothing awaits in here before the engine owns the run: the caller checked everything and nobody can slip in between. */
  function begin(run, seats, { armToken = null, resume = null } = {}) {
    const project = store.getProject(run.projectId);
    const wt = run.spent.worktree;
    const { spec } = run;
    const usage = (seat, r) => store.recordDetachedUsage({ projectId: run.projectId, workerId: r.workerId, provider: seat.id, model: seat.model, taskType: "climb", durationMs: r.durationMs, usage: r.usage });
    const worker = async ({ attempt, feedback, trackRun }) => { // the engine itself has already counted this launch
      await needFreeSeat(store, orch, seats.worker);
      const rulesBlock = resolveDesignRulesForTask({ projectPath: wt.cwd, item: { taskType: "code", task: `${spec.title || ""}\n${spec.goal}`, owns: spec.owns } }).block; // WRK-02
      const r = await orch().runJobSeat({
        provider: seats.worker, readOnly: false, cwd: wt.cwd, projectId: run.projectId, threadId: run.threadId, role: "climb", task: `🍯 ${oneLine(spec.title || spec.goal, 120)}`, record: { name: "Climb bee", deptId: run.deptId, climbRunId: run.id, attempt },
        prompt: [`Improve one measured result. Goal: ${spec.goal}`, `Edit only: ${spec.owns.join(", ")}. Never touch the check, the reference or anything else. Do not use git and do not start other agents.`, spec.verifier ? `Royal-Swarm measures it with: ${[spec.verifier.cmd, ...(spec.verifier.args || [])].join(" ")} (${spec.verifier.direction || "higher"} is better${spec.verifier.target != null ? `, target ${spec.verifier.target}` : ""}).` : "", NO_POPUP_RULES, missingFilesNote(wt.missingFiles), rulesBlock, `Attempt ${attempt}. Make one focused change.`, feedback ? `Last attempt: ${JSON.stringify(feedback).slice(0, 3000)}` : ""].filter(Boolean).join("\n"),
        onHandle: (h) => trackRun(jobRun(orch(), h)),
      });
      orHeld(r);
      usage(seats.worker, r);
      return climbWorkerResult(r);
    };
    const critic = seats.critic && (async ({ goal, reference, A, B, trackRun }) => {
      await needFreeSeat(store, orch, seats.critic);
      const dir = path.join(dataDir, "climbs", run.id, newId("critic"));
      fs.mkdirSync(dir, { recursive: true });
      try {
        const files = [["reference", reference], ["A", A], ["B", B]].flatMap(([n, v]) => (Array.isArray(v) ? v : [v]).map((buf, i) => {
          const f = path.join(dir, `${n}${Array.isArray(v) ? `_${i + 1}` : ""}.png`);
          fs.writeFileSync(f, buf);
          return path.basename(f);
        }));
        const r = await orch().runJobSeat({ provider: seats.critic, readOnly: true, cwd: dir, projectId: run.projectId, threadId: run.threadId, role: "climb", task: "Compare two renders", record: { name: "Climb critic", deptId: run.deptId, climbRunId: run.id }, onHandle: (h) => trackRun(jobRun(orch(), h)), prompt: `Look at the image files in this folder: ${files.join(", ")}.\nGoal: ${goal}\nWhich of A and B is closer to the reference? Judge only what you see.\nAnswer with JSON only: {"better": "A|B|tie", "assessment": "tunable|asset_gap|dead_end", "notes": "<one sentence>"}` });
        orHeld(r);
        usage(seats.critic, r);
        const at = String(r.text || "").indexOf("{");
        const end = at < 0 ? -1 : jsonEnd(r.text, at);
        return end < 0 ? null : JSON.parse(r.text.slice(at, end));
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
    if (!resume && registry.get(run.id)) registry.unregister(run.id);
    clocks.set(run.id, { base: resume ? run.spent.activeMs || 0 : 0, since: now() });
    rows().updateHillRun(run.id, { status: "running", reason: null });
    const p = runClimb({
      armory, registry, workspace: createGitWorkspace({ root: wt.path, isolated: true }), cwd: wt.cwd, worker, workerProvider: seats.worker.id, ...(critic ? { critic, criticProvider: seats.critic.id } : {}),
      getUsage, quotaPools: [seats.worker.id, seats.critic?.id].filter(Boolean), jobId: run.id, ...(armToken ? { armToken } : {}), ...(resume ? { resume } : {}),
      launchHold: () => holdReason(store, orch, [run.projectId, "honey_climb", spec.owns]) || saveHold(store, [seats.worker, seats.critic]),
      onEvent: (e) => {
        if (e.type === "rendered" && !need(run.id).spent?.state?.firstRenderReviewed) saveCapture(run.id, e);
        if (e.type === "decision") patchSpent(run.id, { guardsOk: e.reason !== "guard_failed" });
        push(run.id);
      },
    }).then(async (r) => {
      persistState(run.id, r.state);
      rows().updateHillRun(run.id, { status: r.status, reason: r.outcome || null });
      if (r.status !== "parked") {
        try {
          await worktrees.commitSnapshot(project.path, wt.ownerId, `Honey Climb: ${oneLine(spec.title || spec.goal, 80)}`);
        } catch { /* the edits stay in the worktree */ }
        worktrees.release?.(wt.ownerId);
        const gone = await worktrees.removeSafe(project.path, wt.ownerId).catch(() => null);
        if (run.threadId) {
          try {
            store.addMessage(run.threadId, { role: "system", text: `🍯 Honey Climb ${r.status}: ${oneLine(r.outcome || "", 200) || "finished"}. ${gone?.removed ? "Nothing was kept." : `The best result is on branch ${wt.branch}; merge it when you like it.`}`, meta: { studio: true, climbRunId: run.id } });
          } catch { /* notice only */ }
        }
      }
    }).catch((e) => {
      const why = oneLine(e?.message || e, 300);
      // refused before the engine took it over: a paused climb stays paused, a freshly armed one waits for a new Arm click
      if (resume && registry.get(run.id)?.status === "parked") {
        rows()?.updateHillRun(run.id, { status: "parked", reason: why });
        return;
      }
      if (!resume && e?.code === "ERR_ENGINE_BUSY" && !registry.get(run.id)) {
        rows()?.updateHillRun(run.id, { status: "awaiting_arm", reason: why });
        return;
      }
      rows()?.updateHillRun(run.id, { status: "failed", reason: why });
      if (registry.get(run.id)) {
        try {
          registry.finish(run.id, "failed", { reason: why });
        } catch { /* a process is still closing: its own stop finishes the job */ }
      }
    }).finally(() => {
      running.delete(run.id);
      clocks.delete(run.id);
      push(run.id);
      if (FINAL_RUN.includes(rows()?.getHillRun(run.id)?.status)) void keeper.putAway(project.path, wt.ownerId); // WRK-44: one that waits goes after half an hour
    });
    running.set(run.id, p);
    push(run.id);
  }

  const activeMs = (id) => {
    const c = clocks.get(id);
    return c ? { activeMs: c.base + Math.max(0, now() - c.since) } : {};
  };
  const persistState = (id, state) => {
    if (state)
      patchSpent(id, { state, ...activeMs(id) }, { baseline: state.baseline ?? null, best: state.bestMedian != null ? { median: state.bestMedian } : state.bestDistance ?? null, bestCommit: state.best ?? null });
  };

  function onJobChange(j) {
    if (j.kind !== "honey_climb" || !rows()?.getHillRun(j.id)) return;
    persistState(j.id, j.state);
    const status = j.status === "waiting" || j.status === "resting" ? "running" : j.status;
    rows().updateHillRun(j.id, { status, reason: j.reason || null });
    push(j.id);
  }

  /** Give the best checkpoint its folder back; whatever an interrupted attempt left behind is set aside, never mixed in. */
  /** WRK-44: the folder of a paused climb, made again when it was put away. The run as it is saved now, or null when its branch is gone. */
  async function withFolder(run) {
    const wt = run.spent?.worktree; const project = store.getProject(run.projectId);
    const at = wt && project ? await keeper.open(project.path, wt) : null;
    if (!at) return null;
    if (at.path !== wt.path || at.cwd !== wt.cwd) patchSpent(run.id, { worktree: at });
    return need(run.id);
  }
  async function backToBest(run) {
    const wt = run.spent.worktree;
    const r = await worktrees.resetToTree({ worktreePath: wt.path, tree: run.spent.state.best, expectedBranch: wt.branch, message: `Honey Climb ${run.id}` });
    if (r.setAside) patchSpent(run.id, { setAside: { commit: r.setAside, at: now() } });
    return r;
  }

  /**
   * The user's own Resume click on a paused climb. The attempts, launches, quota spend and running time it already used go
   * on counting. Every refusal leaves it paused exactly as it was; only a changed spec sends it back to the Arm card.
   */
  async function resumeClimb(runId) {
    // Runs three times on purpose: the reads in between take a moment, and the user may stop or switch something meanwhile.
    const check = () => {
      const run = need(runId);
      const project = store.getProject(run.projectId);
      if (!PAUSED_JOB.includes(run.status)) throw httpError(409, "This climb is not paused.");
      if (running.has(runId)) throw httpError(409, "This climb is still closing. Try again in a moment.");
      if (!project) throw httpError(404, "unknown project");
      needOpenGate(store, run.projectId, "honey_climb", run.spec.owns);
      if (!climbAllowed(project, run.deptId ? rows().getDepartment(run.deptId) : null))
        throw httpError(409, "Honey Climb is switched off. Turn it on in Studio Setup.");
      if (!["normal", "full_tilt"].includes(store.getProtocol()) || orch().updateHold)
        throw httpError(409, orch().updateHold ? "An update is waiting. Resume after the restart." : "Switch to Normal or Full Tilt first.");
      const busy = registry.busyJob();
      if (busy)
        throw httpError(409, `Another autonomous job is already running (${busy.label || busy.id}). This climb stays paused.`);
      return run;
    };
    if (resuming.has(runId)) throw httpError(409, "This climb is already being resumed.");
    resuming.add(runId);
    try {
      if (!(await withFolder(check()))) throw httpError(409, "The branch this climb worked on is gone, so it cannot go on. Stop it.");
      const paused = check();
      const wt = paused.spent.worktree;
      const saved = paused.spent.state;
      const v = validateClimbSpec(paused.spec, { cwd: wt.cwd });
      if (!v.ok)
        throw httpError(409, `This climb's settings are no longer valid (${v.errors.slice(0, 3).join("; ")}). Stop it and propose it again.`);
      if (!saved?.best || v.specSha !== saved.specSha) { // HIL-01: nobody armed exactly this
        if (saved?.best) await backToBest(paused);
        const p = armory.propose(paused.spec, { workspaceRevision: await createGitWorkspace({ root: wt.path, isolated: true }).checkpoint(), proposedBy: "user", cwd: wt.cwd });
        if (!p.ok) throw httpError(409, `This climb cannot be armed again: ${p.errors.slice(0, 3).join("; ")}`);
        const reason = saved?.best ? "Its settings changed while it was paused." : "It was closed before it measured anything.";
        if (registry.get(runId)) registry.unregister(runId);
        patchSpent(runId, { proposalId: p.proposalId, revisionHash: p.revisionHash, state: null, activeMs: 0 }, { spec: p.spec, status: "awaiting_arm", reason });
        push(runId);
        throw httpError(409, `${reason} Check the card and arm it again.`, { code: "ERR_REVISION_MISMATCH" });
      }
      const maxMinutes = paused.spec.limits.maxMinutes;
      if ((paused.spent.activeMs || 0) >= maxMinutes * 60_000)
        throw httpError(409, "This climb already used its whole time limit. Stop it; its best result stays on its branch.");
      const seats = await seatsFor(paused);
      const quota = await createQuotaGate({ getUsage, pools: [seats.worker.id, seats.critic?.id], now, saved: saved.quota }).check();
      if (!quota.allowed)
        throw httpError(409, QUOTA_TEXT[quota.reason] || "There is no quota left for this climb right now.", { code: quota.reason });
      check();
      try {
        await backToBest(paused);
      } catch (e) {
        throw httpError(409, `The climb's best checkpoint could not be put back, so it stays paused: ${oneLine(e?.message || e, 200)}`);
      }
      const run = check(); // the steps above took a moment; from here to the start nothing awaits
      if (registry.get(runId)) registry.unregister(runId);
      registry.restore([{ id: runId, kind: "honey_climb", label: run.spec.title, startedAt: now() - (run.spent.activeMs || 0), maxMinutes, status: "parked", state: run.spent.state }]);
      begin(run, seats, { resume: { jobId: runId, state: run.spent.state, spec: run.spec, userInitiated: true } });
    } finally { resuming.delete(runId); }
    return view(need(runId));
  }

  /** Stop on a paused climb: there is no engine left to do it, so its best result is put on its branch here. */
  async function endPaused(run) {
    if (running.has(run.id) || resuming.has(run.id))
      throw httpError(409, "This climb is busy for a moment. Try again.");
    const wt = run.spent?.worktree;
    const project = store.getProject(run.projectId);
    let gone = null;
    let kept = true;
    if (registry.get(run.id)) registry.unregister(run.id);
    rows().updateHillRun(run.id, { status: "stopped", reason: "Stopped by you." });
    if (wt && project) {
      try {
        const back = run.spent.state?.best ? await withFolder(run) : null;
        if (back) await backToBest(back);
        await worktrees.commitSnapshot(project.path, wt.ownerId, `Honey Climb: ${oneLine(run.spec.title || run.spec.goal, 80)}`);
      } catch {
        kept = false; /* everything stays in the worktree as it is */
      }
      worktrees.release?.(wt.ownerId);
      gone = await worktrees.removeSafe(project.path, wt.ownerId).catch(() => null); // keeps every branch that holds work
      if (!gone?.removed) void keeper.putAway(project.path, wt.ownerId);
    }
    if (run.threadId) {
      try {
        store.addMessage(run.threadId, { role: "system", text: `🍯 Honey Climb stopped by you. ${!kept ? `Its best result could not be put back; everything is still in its worktree on branch ${wt?.branch}.` : gone?.removed ? "Nothing was kept." : `The best result is on branch ${wt?.branch}; merge it when you like it.`}`, meta: { studio: true, climbRunId: run.id } });
      } catch { /* notice only */ }
    }
    push(run.id);
    return view(need(run.id));
  }

  /**
   * continue = the first render looks right (or resume a paused climb), approve = good enough, stop = end it. mode
   * "after_cycle" lets the running attempt finish first.
   */
  async function decide(runId, action, { mode = "now" } = {}) {
    const run = need(runId);
    if (!isMine(run)) throw httpError(404, "unknown climb");
    if (!["continue", "approve", "stop"].includes(action))
      throw httpError(400, "action must be continue, approve or stop");
    if (!["now", "after_cycle"].includes(mode)) throw httpError(400, "mode must be now or after_cycle");
    if (action === "stop" && PAUSED_JOB.includes(run.status)) return endPaused(run);
    if (run.status === "awaiting_arm") {
      if (action !== "stop") throw httpError(409, "Arm this climb first.");
      if (registry.get(runId)) await registry.stopJob(runId, "now");
      rows().updateHillRun(runId, { status: "cancelled", reason: "Skipped by you." });
      armory.discard(run.spent.proposalId);
      worktrees.release?.(run.spent.worktree.ownerId);
      const project = store.getProject(run.projectId);
      if (project) await worktrees.removeSafe(project.path, run.spent.worktree.ownerId).catch(() => {});
      push(runId);
      return view(need(runId));
    }
    if (PAUSED_JOB.includes(run.status)) {
      if (action !== "continue") throw httpError(409, "This climb is paused.");
      return resumeClimb(runId);
    }
    if (FINAL_RUN.includes(run.status)) throw httpError(409, "This climb has already ended.");
    if (action === "stop") {
      if (registry.get(runId)) {
        const r = await registry.stopJob(runId, mode);
        if (!r.ok) throw httpError(500, r.error || "the climb could not be stopped");
      }
      push(runId);
      return view(need(runId));
    }
    try { registry.decideGate(runId, action, { userInitiated: true }); } catch (e) { throw cycleStatus(e); }
    return view(need(runId));
  }

  const summaryOf = (projectId) => {
    const r = (rows()?.listHillRuns(projectId) || []).find((x) => isMine(x) && !FINAL_RUN.includes(x.status));
    return r ? view(r) : null;
  };
  /** WRK-44: why the folder of this climb may not be put away right now, or null. */
  function folderInUse(ownerId) {
    const run = ownerId.startsWith("climb_") ? runOf(ownerId) : null;
    return !run ? null : running.has(run.id) || resuming.has(run.id) ? "its Honey Climb is running" : run.status === "awaiting_arm" ? "its Honey Climb waits for your Arm click" : null;
  }
  const runOf = (ownerId) => (store.state?.projects || []).flatMap((p) => rows()?.listHillRuns(p.id) || []).find((r) => r.spent?.worktree?.ownerId === ownerId) || null;
  /** The best result of a climb that waits needs a ref of its own: no branch holds that tree. */
  const bestTree = (ownerId) => { const run = runOf(ownerId); return run && !FINAL_RUN.includes(run.status) ? run.spent.state?.best || null : null; };
  return { folderInUse, bestTree, propose, arm, decide, view, capture, summaryOf, onJobChange, get: (id) => view(need(id)), whenDone: (id) => running.get(id) || Promise.resolve(), boot() {
    pruneCaptures();
    for (const p of store.state?.projects || [])
      for (const r of rows()?.listHillRuns(p.id) || [])
        if (isMine(r) && !FINAL_RUN.includes(r.status) && r.spent?.worktree)
          worktrees?.hold?.(r.spent.worktree.ownerId);
  } };
}

// ==== Ever-Buzz — work in cycles until the goal, the deadline or a limit is reached (PST-01) ====
/** 🐝 Ever-Buzz (∞) service: a bounded marathon the user starts. It can propose a climb, never arm one. */
export function createEverBuzzService({ store, orchestrator, registry, worktrees, snapshots, studio, honeyClimb, emit = () => {}, getUsage, now = Date.now, runBuzz = runEverBuzz, keeper = createWorktreeKeeper({ worktrees, now }) }) {
  const orch = () => orchestrator();
  const rows = () => store.studioStore;
  const need = (id) => {
    const r = rows()?.getHillRun(id);
    if (!r || r.kind !== "ever_buzz") throw httpError(404, "unknown Ever-Buzz run");
    return r;
  };
  const running = new Map();
  const usageSeen = new Map();

  function view(run) {
    const s = run.spent || {};
    const j = registry.get(run.id);
    const resting = j?.status === "resting";
    return {
      runId: run.id, status: resting ? "resting" : j?.status === "waiting" ? "waiting" : run.status, reason: run.reason || null, deptId: run.deptId || null, threadId: run.threadId || null, goal: run.spec.goal, stopCondition: run.spec.stopCondition,
      startedAt: s.startedAt || null, deadlineAt: run.deadlineAt || null, cycle: s.state?.cycle || 0, maxCycles: run.spec.limits.maxCycles, resting, restReason: resting ? j.reason || null : null,
      fiveHPct: usageSeen.get(run.id) ?? null, fiveHCeiling: s.fiveHCeiling, stopAfterCycle: Boolean(j?.stopAfterCycle), branch: s.worktree?.branch || null,
    };
  }
  function push(id) {
    const r = rows()?.getHillRun(id);
    if (!r) return;
    emit("ever_buzz_update", { projectId: r.projectId, run: view(r) });
    studio.changed(r.projectId);
  }
  const patchSpent = (id, spent, rest = {}) => rows().updateHillRun(id, { ...rest, spent: { ...(need(id).spent || {}), ...spent } });

  async function start({ projectId, threadId = null, deptId = null, goal, stopCondition, maxHours, maxCycles, fiveHCeiling = CYCLE_CEILINGS.AUTONOMOUS_5H_LAUNCH_CEILING, constrainedClimbSpec = null, fileChoice = null }) {
    let project = store.getProject(projectId);
    if (!project) throw httpError(404, "unknown project");
    if (!studioOn(project) || project.studio.everBuzzEnabled !== true)
      throw httpError(409, "Ever-Buzz is switched off for this project. Turn it on in Studio Setup.");
    if (!["normal", "full_tilt"].includes(store.getProtocol()) || orch().updateHold)
      throw httpError(409, "Switch to Normal or Full Tilt first.");
    if (!Number.isFinite(fiveHCeiling) || fiveHCeiling < 1 || fiveHCeiling > CYCLE_CEILINGS.AUTONOMOUS_5H_LAUNCH_CEILING)
      throw httpError(400, `The 5h ceiling must be between 1 and ${CYCLE_CEILINGS.AUTONOMOUS_5H_LAUNCH_CEILING} %.`);
    const dept = deptId ? studio.needDept(deptId) : null;
    if (dept && dept.projectId !== projectId) throw httpError(400, "That department belongs to another project.");
    needOpenGate(store, projectId, "ever_buzz", dept?.owns);
    const v = validateEverBuzzSpec({ goal, stopCondition, limits: { ...(maxHours != null ? { hours: maxHours } : {}), ...(maxCycles != null ? { maxCycles } : {}) } }, { cwd: project.path });
    if (!v.ok) throw httpError(400, v.errors.slice(0, 4).join("; "), { errors: v.errors });
    const busy = registry.busyJob();
    if (busy) throw httpError(409, `Another autonomous job is already running (${busy.label || busy.id}).`);
    const seats = pickSeats(await orch().routerState());
    const id = newId("buzz");
    let worktree = null;
    let files = null; // HST-17: the user's answer about files that are not in Git
    if (!isInPlace(project) && fileChoice?.choice === "folder") {
      studio.useProjectFolder(projectId);
      project = store.getProject(projectId);
    }
    if (!isInPlace(project)) {
      const owner = `buzz_${id}`;
      if (isObj(fileChoice)) files = await worktrees.chooseFiles(project.path, { choice: fileChoice.choice, paths: fileChoice.paths, fingerprint: fileChoice.fingerprint, message: "Save project files before a Royal-Swarm run" });
      const wt = orch().worktreesAllowed(project) ? await worktrees.create(project.path, owner, { fileChoice: files }).catch(async (e) => {
        if (e?.code === FILES_CODE) throw httpError(409, e.message, { code: FILES_CODE, check: { ...checkView(await worktrees.checkFiles(project.path)), folder: true } });
        if (e?.code === PLACE_CODE) throw e;
        return null;
      }) : null;
      if (!wt)
        throw httpError(409, "This project cannot use isolated worktrees. Choose the Checkpointed workspace in Studio Setup.");
      worktrees.hold?.(owner);
      worktree = { ownerId: owner, path: wt.path, cwd: wt.cwd, branch: wt.branch, ...(wt.missingFiles ? { missingFiles: wt.missingFiles } : {}) };
    }
    const at = now();
    rows().createHillRun({ id, projectId, threadId, deptId, kind: "ever_buzz", spec: v.spec, status: "running", deadlineAt: at + v.spec.limits.hours * 3600_000, spent: { startedAt: at, fiveHCeiling, worktree } });
    let proposal = null;
    if (constrainedClimbSpec) {
      try {
        proposal = await honeyClimb.propose({ projectId, threadId, deptId, spec: constrainedClimbSpec, fileChoice: files });
      } catch (e) {
        proposal = { error: e.message };
      }
    }
    begin(need(id), seats);
    return { ...view(need(id)), ...(proposal ? { climbProposal: proposal } : {}) };
  }

  /** Quota reading for one run. At or above the user's own, lower 5h ceiling the engine sees its hard limit. */
  const usageFor = (run) => async (pool) => {
    const u = await getUsage(pool);
    if (u && Number.isFinite(u.fiveHPct)) usageSeen.set(run.id, u.fiveHPct);
    else if (u?.fiveHAbsent) usageSeen.delete(run.id); // the plan has no 5h window (any more): show no old value
    return u && u.fiveHPct >= run.spent.fiveHCeiling ? { ...u, fiveHPct: Math.max(u.fiveHPct, CYCLE_CEILINGS.AUTONOMOUS_5H_LAUNCH_CEILING) } : u;
  };

  /**
   * The user's own Resume click on a paused marathon; no timer, protocol change, bee or restart ever calls this. The
   * original deadline, launch count and quota spend go on, and the stop check runs again before the first new cycle.
   * Any refusal leaves the run paused exactly as it was.
   */
  async function resume(runId, { userInitiated = false } = {}) {
    if (userInitiated !== true) throw httpError(403, "Only you can resume Ever-Buzz.");
    const check = () => {
      const run = need(runId);
      const project = store.getProject(run.projectId);
      if (!PAUSED_JOB.includes(run.status)) throw httpError(409, "This Ever-Buzz run is not paused.");
      if (running.has(runId)) throw httpError(409, "This Ever-Buzz run is still closing. Try again in a moment.");
      if (!project) throw httpError(404, "unknown project");
      if (!studioOn(project) || project.studio.everBuzzEnabled !== true)
        throw httpError(409, "Ever-Buzz is switched off for this project. Turn it on in Studio Setup.");
      if (!["normal", "full_tilt"].includes(store.getProtocol()) || orch().updateHold)
        throw httpError(409, "Switch to Normal or Full Tilt first.");
      needOpenGate(store, run.projectId, "ever_buzz", run.deptId ? rows().getDepartment(run.deptId)?.owns : null);
      if (!run.spent?.state)
        throw httpError(409, "This run was closed before it saved anything. Stop it and start a new one.");
      if (!run.spent.worktree && !isInPlace(project))
        throw httpError(409, "The workspace mode changed since this run was paused. Stop it and start a new one.");
      const busy = registry.busyJob();
      if (busy) throw httpError(409, `Another autonomous job is already running (${busy.label || busy.id}).`);
      return run;
    };
    const paused = check();
    if (now() >= paused.deadlineAt)
      throw httpError(409, "The time limit of this run has passed. Stop it and start a new one.");
    const seats = pickSeats(await orch().routerState());
    const quota = await createQuotaGate({ getUsage: usageFor(paused), pools: [seats.worker.id], now, saved: paused.spent.state.quota }).check();
    if (!quota.allowed)
      throw httpError(409, QUOTA_TEXT[quota.reason] || "There is no quota left for this run right now.", { code: quota.reason });
    if (paused.spent.worktree) { // WRK-44: its folder may have been put away while it waited
      const at = await keeper.open(store.getProject(paused.projectId).path, paused.spent.worktree);
      if (!at) throw httpError(409, "The branch this run worked on is gone. Stop it and start a new one.");
      patchSpent(runId, { worktree: at });
    }
    // The answers from before the quota check are old by now, so the run is looked up and judged once more.
    const run = check(); // the reads above took a moment; from here to the start nothing awaits
    const { state } = run.spent;
    const { hours } = run.spec.limits;
    if (registry.get(runId)) registry.unregister(runId);
    registry.restore([{ id: runId, kind: "ever_buzz", label: run.spec.title, startedAt: run.deadlineAt - hours * 3600_000, maxMinutes: hours * 60, status: "parked", state }]);
    begin(run, seats, { jobId: runId, state, spec: run.spec, userInitiated: true });
    return view(need(runId));
  }

  function begin(run, seats, resumeFrom = null) {
    const project = store.getProject(run.projectId);
    const wt = run.spent.worktree;
    const cwd = wt?.cwd || project.path;
    const dept = run.deptId ? rows().getDepartment(run.deptId) : null;
    const workspace = wt ? createGitWorkspace({ root: wt.path, isolated: true }) : null;
    const plannedMark = () => {
      try {
        return tickedBoxes(fs.readFileSync(path.join(cwd, "planned.md"), "utf8"));
      } catch {
        return null;
      }
    };
    let lastSnapshot = null;
    let changes = Number(/changes:(\d+)/.exec(resumeFrom?.state.mark || "")?.[1]) || 0;
    const runCycle = async ({ cycle, feedback, charge, trackRun }) => {
      await needFreeSeat(store, orch, seats.worker);
      const before = workspace ? await workspace.checkpoint() : null;
      if (!workspace) {
        const snap = await studio.takeSnapshot(project, { owns: dept?.owns, runId: run.id, attempt: cycle });
        if (!snap.ok) return { ok: false, summary: `Not started: ${snap.message}` };
        lastSnapshot = snap.snapshotId;
      }
      const rulesBlock = resolveDesignRulesForTask({ projectPath: cwd, item: { taskType: "code", task: run.spec.goal, owns: dept?.owns || [] } }).block; // WRK-02
      const r = await orch().runJobSeat({
        provider: seats.worker, readOnly: false, cwd, projectId: run.projectId, threadId: run.threadId, role: "buzz", writeLock: workspace ? null : project, task: `🐝 ${oneLine(run.spec.goal, 120)}`, record: { name: "Ever-Buzz bee", deptId: run.deptId, everBuzzRunId: run.id },
        prompt: [`You work in cycles toward this goal: ${run.spec.goal}`, `Cycle ${cycle} of ${run.spec.limits.maxCycles}. Do the next useful step, check it, then stop. Do not start other agents and do not use git.`, dept ? `Change files only in: ${dept.owns.join(", ") || "nothing (this department owns no folders)"}` : "", `Royal-Swarm checks by itself whether the goal is reached. Never edit that check: ${JSON.stringify(run.spec.stopCondition).slice(0, 1000)}`, NO_POPUP_RULES, missingFilesNote(wt?.missingFiles), orch().localImageHint?.({ runner: seats.worker.runner }) || "", rulesBlock, feedback ? `Last cycle: ${JSON.stringify(feedback).slice(0, 3000)}` : ""].filter(Boolean).join("\n"),
        onHandle: (h) => {
          charge();
          trackRun(jobRun(orch(), h));
        },
      });
      orHeld(r);
      store.recordDetachedUsage({ projectId: run.projectId, workerId: r.workerId, provider: seats.worker.id, model: seats.worker.model, taskType: "ever_buzz", durationMs: r.durationMs, usage: r.usage });
      const files = workspace ? await workspace.changedFiles(before) : ((await snapshots.compareSnapshot({ snapshotId: lastSnapshot })).changedInOwns || []).map((c) => ({ path: c.relPath, afterHash: c.afterHash ?? null }));
      const bad = dept ? effectiveAuditChanges(wt ? files.map((f) => toProjectRel(wt, f)) : files, dept.id, studio.ownership(project)).violations : [];
      if (bad.length) {
        if (workspace) await workspace.restore(before);
        else {
          const list = files.filter((f) => bad.some((b) => b.path === f.path));
          await snapshots.restoreSelectedFiles({ snapshotId: lastSnapshot, selectedPaths: list.map((f) => f.path), expectedHashes: Object.fromEntries(list.map((f) => [f.path, f.afterHash])) });
        }
        return { ok: false, summary: `Rejected: this cycle changed files the department does not own (${bad.slice(0, 5).map((b) => b.path).join(", ")}).` };
      }
      if (files.length) changes++;
      return { ok: r.ok, summary: r.timedOut ? hungRunFeedback(r) : oneLine(r.text || r.error, 800) }; // v2.8.3 (WRK-24)
    };
    const p = runBuzz({
      registry, cwd, runCycle, spec: run.spec, jobId: run.id, userInitiated: true, launchesPerCycle: 1, quotaPools: [seats.worker.id],
      measureProgress: async () => plannedMark() ?? (workspace ? workspace.checkpoint() : `changes:${changes}`),
      getUsage: usageFor(run), launchHold: () => holdReason(store, orch, [run.projectId, "ever_buzz", dept?.owns]) || saveHold(store, [seats.worker]), ...(resumeFrom ? { resume: resumeFrom } : {}), onEvent: () => push(run.id),
    }).then(async (r) => {
      patchSpent(run.id, { state: r.state }, { status: r.status, reason: r.outcome || null });
      if (r.status !== "parked") await settle(run, r);
    }).catch((e) => {
      rows()?.updateHillRun(run.id, { status: "failed", reason: oneLine(e?.message || e, 300) });
      if (registry.get(run.id)) {
        try {
          registry.finish(run.id, "failed", { reason: oneLine(e?.message || e, 200) });
        } catch { /* a process is still closing */ }
      }
    })
      .finally(() => {
        running.delete(run.id);
        push(run.id);
        if (wt && FINAL_RUN.includes(rows()?.getHillRun(run.id)?.status)) void keeper.putAway(project.path, wt.ownerId); // WRK-44
      });
    running.set(run.id, p);
    push(run.id);
  }

  function onJobChange(j) {
    if (j.kind !== "ever_buzz" || !rows()?.getHillRun(j.id)) return;
    patchSpent(j.id, j.state ? { state: j.state } : {}, { status: ["waiting", "resting"].includes(j.status) ? "running" : j.status, reason: j.reason || null });
    push(j.id);
  }

  /** The run is over for good: its work is committed on its own branch, and an empty worktree is removed. */
  async function settle(run, { status, outcome }) {
    const project = store.getProject(run.projectId);
    const wt = run.spent.worktree;
    let gone = null;
    if (wt && project) {
      try {
        await worktrees.commitSnapshot(project.path, wt.ownerId, `Ever-Buzz: ${oneLine(run.spec.goal, 80)}`);
      } catch { /* the edits stay in the worktree */ }
      worktrees.release?.(wt.ownerId);
      gone = await worktrees.removeSafe(project.path, wt.ownerId).catch(() => null);
      if (!gone?.removed && !running.has(run.id)) void keeper.putAway(project.path, wt.ownerId);
    }
    if (run.threadId) {
      try {
        store.addMessage(run.threadId, { role: "system", text: `🐝 Ever-Buzz (∞) ${status}: ${oneLine(outcome || "finished", 200)}.${wt ? (gone?.removed ? " Nothing changed." : ` The work is on branch ${wt.branch}, not merged.`) : ""}`, meta: { studio: true, everBuzzRunId: run.id } });
      } catch { /* notice only */ }
    }
  }

  async function stop(runId, mode = "now") {
    const run = need(runId);
    const idle = PAUSED_JOB.includes(run.status) && !running.has(runId); // paused: no engine is left to clean up
    if (!["now", "after_cycle"].includes(mode)) throw httpError(400, "mode must be now or after_cycle");
    if (registry.get(runId)) {
      const r = await registry.stopJob(runId, mode);
      if (!r.ok) throw httpError(500, r.error || "Ever-Buzz could not be stopped");
    } else if (!FINAL_RUN.includes(run.status))
      rows().updateHillRun(runId, { status: "stopped", reason: "Stopped by you." });
    if (idle) await settle(run, { status: "stopped", outcome: "stopped by you" });
    push(runId);
    return view(need(runId));
  }

  const summaryOf = (projectId) => {
    const r = (rows()?.listHillRuns(projectId) || []).find((x) => x.kind === "ever_buzz" && !FINAL_RUN.includes(x.status));
    return r ? view(r) : null;
  };
  return { folderInUse: (ownerId) => (ownerId.startsWith("buzz_") && running.has(ownerId.slice(5)) ? "its Ever-Buzz run is working" : null), start, resume, stop, view, summaryOf, onJobChange, get: (id) => view(need(id)), whenDone: (id) => running.get(id) || Promise.resolve(), boot() { for (const p of store.state?.projects || [])
    for (const r of rows()?.listHillRuns(p.id) || [])
      if (r.kind === "ever_buzz" && !FINAL_RUN.includes(r.status) && r.spent?.worktree)
        worktrees?.hold?.(r.spent.worktree.ownerId); } };
}
