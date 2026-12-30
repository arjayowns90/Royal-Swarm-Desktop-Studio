// v2.0.0 Phase 2 Pillar #6: reusable multi-step workflows + durable schedules.
//
// Complements (never replaces) the v1.2.x single-prompt scheduler (server/scheduler.mjs) and the Start/Stop Work
// timers (server/work_timers.mjs). A workflow is a named, parameterised list of steps; expandWorkflowSteps() turns it
// into plain { prompt, role, model } items that the caller queues through the EXISTING planWave / orchestrator path.
// This module never dispatches anything itself — it only stores definitions, computes schedules, and keeps a durable,
// idempotent run ledger so a restart / sleep / crash can never launch the same scheduled run twice.
//
// Both files go through createSafeJson() (DAT-21). A change is built next to the memory, saved, and only then shown.

import path from "node:path";
import { randomUUID } from "node:crypto";
import { writeFileAtomic } from "./atomic_file.mjs";
import { createSafeJson, isPlainObject, wrongShape } from "./safe_json_store.mjs";

export const MAX_STEPS = 20;
export const MAX_INPUTS = 20;
export const MAX_RUNS = 200;
export const MIN_INTERVAL_MIN = 5;
export const MAX_INTERVAL_MIN = 7 * 24 * 60;
export const SCHEDULE_KINDS = Object.freeze(["manual", "daily", "weekly", "interval"]);
export const RUN_TRIGGERS = Object.freeze(["manual", "schedule"]);
export const RUN_STATUSES = Object.freeze(["running", "done", "failed", "cancelled"]);
export const FINAL_STATUSES = Object.freeze(["done", "failed", "cancelled"]);
export const WORKFLOWS_FILE = "workflows.json";
export const RUNS_FILE = "workflow_runs.json";

const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,39}$/;
/** v1.1.10: one whole {{name}}. A "{{" that opens no name is plain text and never swallows a variable behind it. */
const VAR_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,39})\s*\}\}/g;
const ID_RE = /^[\w-]{1,128}$/;
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const LIMITS = Object.freeze({ name: 120, description: 2000, title: 200, prompt: 20000, label: 200, value: 20000, short: 64, summary: 4000 });
const MISSED_SCAN_CAP = 100_000;
const NOT_STARTED = "Not started: the workflow could not be saved. Run it again.";

function fail(message, code = "WORKFLOW_INVALID") {
  const err = new Error(message);
  err.code = code;
  return err;
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const finiteOrNull = (v) => (Number.isFinite(v) ? v : null);

function str(v, max, field, { required = false } = {}) {
  if (v === undefined || v === null) v = "";
  if (typeof v !== "string") throw fail(`${field} must be a string`);
  const s = v.trim();
  if (required && !s) throw fail(`${field} must not be empty`);
  if (s.length > max) throw fail(`${field} exceeds ${max} characters`);
  return s;
}

function optShort(v, field) {
  if (v === undefined || v === null || v === "") return null;
  const s = str(v, LIMITS.short, field);
  return s || null;
}

function optId(v, field) {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v !== "string" || !ID_RE.test(v)) throw fail(`${field} is not a valid id`);
  return v;
}

export function isValidVarName(name) {
  return typeof name === "string" && VAR_NAME_RE.test(name);
}

// ---------------------------------------------------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------------------------------------------------

export function normalizeSchedule(raw) {
  const s = isObj(raw) ? raw : {};
  const kind = s.kind === undefined || s.kind === null ? "manual" : s.kind;
  if (!SCHEDULE_KINDS.includes(kind)) throw fail(`schedule.kind must be one of ${SCHEDULE_KINDS.join(", ")}`);
  const timezone = s.timezone === undefined || s.timezone === null ? "local" : s.timezone;
  if (timezone !== "UTC" && timezone !== "local") throw fail('schedule.timezone must be "UTC" or "local"');
  const time = s.time === undefined || s.time === null || s.time === "" ? "09:00" : s.time;
  if (typeof time !== "string" || !HHMM_RE.test(time)) throw fail("schedule.time must be HH:MM (24h)");
  let days = [];
  if (s.days !== undefined && s.days !== null) {
    if (!Array.isArray(s.days)) throw fail("schedule.days must be an array of 0..6");
    for (const d of s.days) if (!Number.isInteger(d) || d < 0 || d > 6) throw fail("schedule.days must contain integers 0..6");
    days = [...new Set(s.days)].sort((a, b) => a - b);
  }
  if (kind === "weekly" && days.length === 0) throw fail("weekly schedule needs at least one day");
  let intervalMin = null;
  if (kind === "interval" || (s.intervalMin !== undefined && s.intervalMin !== null)) {
    const n = s.intervalMin;
    if (!Number.isInteger(n) || n < MIN_INTERVAL_MIN || n > MAX_INTERVAL_MIN) {
      throw fail(`schedule.intervalMin must be an integer between ${MIN_INTERVAL_MIN} and ${MAX_INTERVAL_MIN}`);
    }
    intervalMin = n;
  }
  const enabled = kind === "manual" ? false : s.enabled === true;
  return { enabled, kind, time, days, intervalMin, timezone };
}

function normalizeStep(raw, index, seenIds) {
  if (!isObj(raw)) throw fail(`steps[${index}] must be an object`);
  let id = raw.id;
  if (id === undefined || id === null || id === "") id = `step-${index + 1}`;
  if (typeof id !== "string" || !ID_RE.test(id)) throw fail(`steps[${index}].id is not a valid id`);
  if (seenIds.has(id)) throw fail(`duplicate step id "${id}"`);
  seenIds.add(id);
  const prompt = str(raw.prompt, LIMITS.prompt, `steps[${index}].prompt`, { required: true });
  const title = str(raw.title, LIMITS.title, `steps[${index}].title`) || `Step ${index + 1}`;
  return { id, title, prompt, role: optShort(raw.role, `steps[${index}].role`), model: optShort(raw.model, `steps[${index}].model`) };
}

function normalizeInput(raw, index, seen) {
  if (!isObj(raw)) throw fail(`inputs[${index}] must be an object`);
  if (!isValidVarName(raw.name)) throw fail(`inputs[${index}].name must match ${VAR_NAME_RE.source}`);
  if (seen.has(raw.name)) throw fail(`duplicate input name "${raw.name}"`);
  seen.add(raw.name);
  let defaultValue = raw.defaultValue;
  if (defaultValue === undefined || defaultValue === null) defaultValue = "";
  if (typeof defaultValue === "number" || typeof defaultValue === "boolean") defaultValue = String(defaultValue);
  if (typeof defaultValue !== "string" || defaultValue.length > LIMITS.value) throw fail(`inputs[${index}].defaultValue is invalid`);
  return {
    name: raw.name,
    label: str(raw.label, LIMITS.label, `inputs[${index}].label`) || raw.name,
    defaultValue,
    required: raw.required === true,
  };
}

/** Validate + normalise a workflow definition. Throws Error(code=WORKFLOW_INVALID) with a clear message. */
export function normalizeWorkflow(raw, { now } = {}) {
  if (!isObj(raw)) throw fail("workflow must be an object");
  const nowMs = Number.isFinite(now) ? now : Date.now();
  const id = raw.id === undefined || raw.id === null || raw.id === "" ? randomUUID() : raw.id;
  if (typeof id !== "string" || !ID_RE.test(id)) throw fail("workflow id is not a valid id");

  const stepsRaw = raw.steps === undefined ? [] : raw.steps;
  if (!Array.isArray(stepsRaw)) throw fail("steps must be an array");
  if (stepsRaw.length === 0) throw fail("workflow needs at least one step");
  if (stepsRaw.length > MAX_STEPS) throw fail(`workflow has ${stepsRaw.length} steps (max ${MAX_STEPS})`);
  const stepIds = new Set();
  const steps = stepsRaw.map((s, i) => normalizeStep(s, i, stepIds));

  const inputsRaw = raw.inputs === undefined || raw.inputs === null ? [] : raw.inputs;
  if (!Array.isArray(inputsRaw)) throw fail("inputs must be an array");
  if (inputsRaw.length > MAX_INPUTS) throw fail(`workflow has ${inputsRaw.length} inputs (max ${MAX_INPUTS})`);
  const inputNames = new Set();
  const inputs = inputsRaw.map((x, i) => normalizeInput(x, i, inputNames));

  const lastStatus = RUN_STATUSES.includes(raw.lastStatus) ? raw.lastStatus : null;
  return {
    id,
    name: str(raw.name, LIMITS.name, "name", { required: true }),
    description: str(raw.description, LIMITS.description, "description"),
    projectId: optId(raw.projectId, "projectId"),
    steps,
    inputs,
    schedule: normalizeSchedule(raw.schedule),
    createdAt: finiteOrNull(raw.createdAt) ?? nowMs,
    updatedAt: nowMs,
    lastRunAt: finiteOrNull(raw.lastRunAt),
    lastRunId: typeof raw.lastRunId === "string" && ID_RE.test(raw.lastRunId) ? raw.lastRunId : null,
    lastStatus,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Templating (no eval, no dynamic RegExp)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Replace {{varName}} (whitespace inside the braces allowed) with values[varName]. Unknown / undeclared placeholders and
 * malformed names are left verbatim. Values are inserted literally — "$&", "$1", "{{x}}" in a value are never expanded.
 */
export function renderWorkflowPrompt(template, values = {}) {
  const vals = isObj(values) ? values : {};
  return String(typeof template === "string" ? template : "").replace(VAR_RE, (all, name) => (Object.hasOwn(vals, name) && vals[name] !== undefined && vals[name] !== null ? String(vals[name]) : all));
}

/** Every distinct {{var}} name referenced by a template (in order of first use). */
export function templateVariables(template) {
  return [...new Set([...String(typeof template === "string" ? template : "").matchAll(VAR_RE)].map((m) => m[1]))];
}

/** Defaults + caller values for the workflow's declared inputs only. Throws WORKFLOW_MISSING_INPUTS. */
export function resolveWorkflowInputs(workflow, values = {}) {
  const vals = isObj(values) ? values : {};
  const resolved = Object.create(null);
  const missing = [];
  for (const input of workflow?.inputs || []) {
    let v = Object.hasOwn(vals, input.name) ? vals[input.name] : undefined;
    if (v === undefined || v === null) v = input.defaultValue ?? "";
    if (typeof v !== "string") v = String(v);
    if (v.length > LIMITS.value) throw fail(`input "${input.name}" exceeds ${LIMITS.value} characters`);
    if (input.required && !v.trim()) missing.push(input.name);
    resolved[input.name] = v;
  }
  if (missing.length) {
    const err = fail(`Missing required workflow input(s): ${missing.join(", ")}`, "WORKFLOW_MISSING_INPUTS");
    err.missing = missing;
    throw err;
  }
  return resolved;
}

/**
 * Validate inputs, apply defaults, and render every step. The result is plain data meant to be queued through the
 * existing planWave / orchestrator path — this module never dispatches.
 */
export function expandWorkflowSteps(workflow, values = {}) {
  if (!isObj(workflow) || !Array.isArray(workflow.steps)) throw fail("workflow is invalid");
  const resolved = resolveWorkflowInputs(workflow, values);
  return workflow.steps.map((step, stepIndex) => ({
    stepIndex,
    id: step.id,
    title: renderWorkflowPrompt(step.title, resolved),
    prompt: renderWorkflowPrompt(step.prompt, resolved),
    role: step.role ?? null,
    model: step.model ?? null,
  }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Schedules (pure, deterministic)
// ---------------------------------------------------------------------------------------------------------------------

function dayAt(fromMs, offsetDays, hh, mm, utc) {
  const d = new Date(fromMs);
  if (utc) return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + offsetDays, hh, mm, 0, 0);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offsetDays, hh, mm, 0, 0).getTime();
}

/**
 * Next fire time strictly after fromMs, or null for manual / disabled / invalid schedules.
 * daily: next HH:MM. weekly: next HH:MM on one of `days` (0 = Sunday). interval: fromMs + intervalMin.
 */
export function computeNextRunAt(schedule, fromMs = Date.now()) {
  if (!isObj(schedule) || !Number.isFinite(fromMs)) return null;
  let s;
  try { s = normalizeSchedule({ ...schedule, enabled: schedule.enabled }); } catch { return null; }
  if (!s.enabled || s.kind === "manual") return null;
  if (s.kind === "interval") return fromMs + s.intervalMin * 60_000;
  const [hh, mm] = s.time.split(":").map(Number);
  const utc = s.timezone === "UTC";
  const allowed = s.kind === "daily" ? null : new Set(s.days);
  for (let offset = 0; offset <= 8; offset++) {
    const at = dayAt(fromMs, offset, hh, mm, utc);
    if (at <= fromMs) continue;
    const dow = utc ? new Date(at).getUTCDay() : new Date(at).getDay();
    if (!allowed || allowed.has(dow)) return at;
  }
  return null;
}

/**
 * Scheduled fire times in (sinceMs, nowMs] that never ran. Returns at most `maxCatchUp` of the NEWEST missed times
 * (ascending), so coming back from two weeks offline fires one catch-up run, not fourteen.
 */
export function findMissedRuns(workflow, { sinceMs, nowMs = Date.now(), maxCatchUp = 1 } = {}) {
  const schedule = workflow?.schedule;
  const cap = Number.isInteger(maxCatchUp) && maxCatchUp > 0 ? maxCatchUp : 0;
  if (!cap || !Number.isFinite(sinceMs) || !Number.isFinite(nowMs) || nowMs <= sinceMs) return [];
  const first = computeNextRunAt(schedule, sinceMs);
  if (first === null || first > nowMs) return [];
  if (schedule.kind === "interval") {
    const step = schedule.intervalMin * 60_000;
    const last = sinceMs + Math.floor((nowMs - sinceMs) / step) * step;
    const out = [];
    for (let t = last; t > sinceMs && out.length < cap; t -= step) out.unshift(t);
    return out;
  }
  const window = [];
  let t = first;
  for (let n = 0; t !== null && t <= nowMs && n < MISSED_SCAN_CAP; n++) {
    window.push(t);
    if (window.length > cap) window.shift();
    t = computeNextRunAt(schedule, t);
  }
  return window;
}

// ---------------------------------------------------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------------------------------------------------

const clone = (v) => (v === null || v === undefined ? v : structuredClone(v));

function sanitizeValues(values) {
  const out = {};
  if (!isObj(values)) return out;
  for (const [k, v] of Object.entries(values)) {
    if (!isValidVarName(k) || v === undefined || v === null) continue;
    out[k] = String(v).slice(0, LIMITS.value);
  }
  return out;
}

/** A step cannot choose its own model, so a new save says so instead of dropping the choice without a word. */
function refuseStepModels(steps) {
  const at = steps.findIndex((s) => s.model);
  if (at >= 0) throw fail(`steps[${at}].model is not supported: a workflow step cannot choose its model. Remove "${steps[at].model}" and save again.`);
}

/** "model not applied (step 1: x)" for a workflow saved with step models before v1.1.7, or "". */
export function modelNote(steps) {
  const list = (steps || []).map((s, i) => (s?.model ? `step ${i + 1}: ${s.model}` : "")).filter(Boolean);
  return list.length ? `model not applied (${list.join(", ")})` : "";
}

export class WorkflowStore {
  /** new WorkflowStore({ dataDir, clock }) or new WorkflowStore(dataDir) */
  constructor(opts = {}) {
    const o = typeof opts === "string" ? { dataDir: opts } : opts || {};
    if (typeof o.dataDir !== "string" || !o.dataDir) throw new Error("WorkflowStore needs a dataDir");
    this.dataDir = o.dataDir;
    this.clock = typeof o.clock === "function" ? o.clock : Date.now;
    this.workflowsFile = path.join(this.dataDir, WORKFLOWS_FILE);
    this.runsFile = path.join(this.dataDir, RUNS_FILE);
    this.workflows = [];
    this.runs = [];
    const write = (file, key) => (rows) => writeFileAtomic(file, `${JSON.stringify({ version: 1, [key]: rows }, null, 2)}\n`);
    this.#wfDisk = createSafeJson({
      file: this.workflowsFile, dataDir: this.dataDir, what: "Your workflows", write: write(this.workflowsFile, "workflows"),
      decode: (raw, lost) => this.#readWorkflows(raw, lost),
      adopt: (rows) => { this.workflows = rows || []; },
    });
    this.#runDisk = createSafeJson({
      file: this.runsFile, dataDir: this.dataDir, what: "The history of your workflows", write: write(this.runsFile, "runs"),
      decode: (raw, lost) => (isPlainObject(raw) && Array.isArray(raw.runs) ? raw.runs : wrongShape()).filter((r) => (isObj(r) && typeof r.id === "string" && ID_RE.test(r.id)) || lost()).slice(-MAX_RUNS),
      adopt: (rows) => { this.runs = rows || []; },
    });
  }

  #wfDisk;
  #runDisk;
  /** run id -> how it ended, while that could not be saved. The first result stays, whatever a later look at the chat says. */
  #unsaved = new Map();

  #readWorkflows(raw, lost) {
    const out = [];
    for (const w of isPlainObject(raw) && Array.isArray(raw.workflows) ? raw.workflows : wrongShape()) {
      let n = null;
      try { n = normalizeWorkflow(w, { now: finiteOrNull(w?.updatedAt) ?? this.clock() }); } catch { /* counted below */ }
      if (n && !out.some((x) => x.id === n.id)) out.push(n);
      else lost();
    }
    return out;
  }

  #now(now) { return Number.isFinite(now) ? now : this.clock(); }
  #saveWorkflows(rows) { this.#wfDisk.save(rows); this.workflows = rows; }
  #saveRuns(rows) { this.#runDisk.save(rows); this.runs = rows; }
  #patchWorkflow(id, patch) { this.#saveWorkflows(this.workflows.map((w) => (w.id === id ? { ...w, ...patch } : w))); }
  #patchRun(id, patch) { this.#saveRuns(this.runs.map((r) => (r.id === id ? { ...r, ...patch } : r))); }
  /** Before a read: one more try at a file that was locked. */
  #fresh() { this.#wfDisk.fresh(); this.#runDisk.fresh(); }
  #find(id) { return this.workflows.find((w) => w.id === id) || null; }

  list({ projectId = null } = {}) {
    this.#fresh();
    return clone(projectId ? this.workflows.filter((w) => w.projectId === projectId) : this.workflows);
  }

  get(id) { this.#fresh(); return clone(this.#find(id)); }

  create(raw) {
    this.#wfDisk.ready();
    const now = this.clock();
    const input = isObj(raw) ? { ...raw } : raw;
    if (isObj(input)) {
      if (input.id && this.#find(input.id)) throw fail(`workflow "${input.id}" already exists`, "WORKFLOW_EXISTS");
      delete input.createdAt; delete input.lastRunAt; delete input.lastRunId; delete input.lastStatus;
    }
    const wf = normalizeWorkflow(input, { now });
    refuseStepModels(wf.steps);
    wf.createdAt = now;
    this.#saveWorkflows([...this.workflows, wf]);
    return clone(wf);
  }

  update(id, patch) {
    this.#wfDisk.ready();
    const cur = this.#find(id);
    if (!cur) throw fail(`workflow "${id}" not found`, "WORKFLOW_NOT_FOUND");
    if (!isObj(patch)) throw fail("patch must be an object");
    const merged = { ...cur, ...patch };
    if (isObj(patch.schedule)) merged.schedule = { ...cur.schedule, ...patch.schedule };
    Object.assign(merged, { id: cur.id, createdAt: cur.createdAt, lastRunAt: cur.lastRunAt, lastRunId: cur.lastRunId, lastStatus: cur.lastStatus });
    const next = normalizeWorkflow(merged, { now: this.clock() });
    if (patch.steps !== undefined) refuseStepModels(next.steps); // an old workflow can still be renamed or rescheduled
    this.#saveWorkflows(this.workflows.map((w) => (w === cur ? next : w)));
    return clone(next);
  }

  delete(id) {
    this.#wfDisk.ready();
    if (!this.#find(id)) return false;
    this.#saveWorkflows(this.workflows.filter((w) => w.id !== id));
    return true;
  }

  /**
   * Record the start of a run. Idempotent by runId: a second call with the same runId returns
   * { duplicate: true, run } and launches nothing. On success returns { duplicate: false, run, steps } where `steps`
   * are the expanded prompts for the caller to queue via planWave / the orchestrator.
   * The run is on the disk before this returns. When it cannot be saved this throws, nothing was recorded and the same runId may be tried
   * again. When only the workflow cannot be saved, the run is recorded as failed (notStarted) and its runId is used up: a missed run is
   * better than one that is paid twice.
   */
  beginRun(workflowId, { runId, trigger = "manual", values = {}, now, threadId = null } = {}) {
    if (runId !== undefined && runId !== null && (typeof runId !== "string" || !ID_RE.test(runId))) throw fail("runId is not a valid id");
    this.#wfDisk.ready();
    this.#runDisk.ready();
    const existing = runId ? this.runs.find((r) => r.id === runId) : null;
    if (existing) return { duplicate: true, run: { ...clone(existing), ...this.#unsaved.get(existing.id) } };
    const wf = this.#find(workflowId);
    if (!wf) throw fail(`workflow "${workflowId}" not found`, "WORKFLOW_NOT_FOUND");
    if (!RUN_TRIGGERS.includes(trigger)) throw fail(`trigger must be one of ${RUN_TRIGGERS.join(", ")}`);
    const steps = expandWorkflowSteps(wf, values); // throws on missing required inputs before anything is recorded
    const t = this.#now(now);
    const run = {
      id: runId || randomUUID(),
      workflowId: wf.id,
      workflowName: wf.name,
      projectId: wf.projectId,
      trigger,
      values: sanitizeValues(resolveWorkflowInputs(wf, values)),
      stepCount: steps.length,
      status: "running",
      summary: "",
      startedAt: t,
      finishedAt: null,
      threadId: typeof threadId === "string" && ID_RE.test(threadId) ? threadId : null,
    };
    this.#saveRuns([...this.runs, run].slice(-MAX_RUNS));
    try { this.#patchWorkflow(wf.id, { lastRunAt: t, lastRunId: run.id, lastStatus: "running" }); } catch (e) {
      const result = { status: "failed", summary: NOT_STARTED, finishedAt: t, notStarted: true };
      try { this.#patchRun(run.id, result); } catch { this.#unsaved.set(run.id, result); } // finishRun() saves it later; the first error counts
      throw e;
    }
    return { duplicate: false, run: clone(run), steps };
  }

  /**
   * Finish a run (idempotent: an already-finished run is returned unchanged with alreadyFinished: true). The workflow is saved first: when
   * one of the two saves fails, the run is still open and the next try sets both, with the result of the first try.
   */
  finishRun(runId, { status = "done", summary = "", now } = {}) {
    if (FINAL_STATUSES.includes(status) && !this.#unsaved.has(runId) && this.runs.some((r) => r.id === runId && r.status === "running")) {
      this.#unsaved.set(runId, { status, summary: typeof summary === "string" ? summary.slice(0, LIMITS.summary) : "", finishedAt: this.#now(now) });
    }
    this.#wfDisk.ready();
    this.#runDisk.ready();
    const run = this.runs.find((r) => r.id === runId);
    if (!run) throw fail(`run "${runId}" not found`, "WORKFLOW_RUN_NOT_FOUND");
    if (!FINAL_STATUSES.includes(status)) throw fail(`status must be one of ${FINAL_STATUSES.join(", ")}`);
    if (run.status !== "running") { this.#unsaved.delete(run.id); return { alreadyFinished: true, run: clone(run) }; }
    // the run file may have been locked until just now, so the look above did not know this run yet
    if (!this.#unsaved.has(run.id)) this.#unsaved.set(run.id, { status, summary: typeof summary === "string" ? summary.slice(0, LIMITS.summary) : "", finishedAt: this.#now(now) });
    const result = this.#unsaved.get(run.id);
    const wf = this.#find(run.workflowId);
    if (wf && this.#isNewest(wf, run)) this.#patchWorkflow(wf.id, { lastRunAt: result.finishedAt, lastRunId: run.id, lastStatus: result.status });
    this.#patchRun(run.id, result);
    this.#unsaved.delete(run.id);
    return { alreadyFinished: false, run: this.getRun(run.id) };
  }

  /** How a run ended that is still open only because this could not be saved, or null. */
  unsavedResult(runId) { return clone(this.#unsaved.get(runId) || null); }

  /** v1.1.10: does the workflow show this run? An older run that ends late never speaks for a newer one. Same start time: the higher id is the newer. */
  #isNewest(wf, run) {
    if (!wf.lastRunId || wf.lastRunId === run.id) return true;
    const at = this.runs.find((r) => r.id === wf.lastRunId)?.startedAt ?? wf.lastRunAt ?? 0;
    return run.startedAt > at || (run.startedAt === at && run.id > wf.lastRunId);
  }

  getRun(runId) { this.#fresh(); return clone(this.runs.find((r) => r.id === runId) || null); }

  /** v2.4: remember which chat thread a run's steps were submitted to (shown in run history, used for completion). */
  setRunThread(runId, threadId) {
    this.#runDisk.ready();
    const run = this.runs.find((r) => r.id === runId);
    if (!run) throw fail(`run "${runId}" not found`, "WORKFLOW_RUN_NOT_FOUND");
    if (typeof threadId !== "string" || !ID_RE.test(threadId)) throw fail("threadId is not a valid id");
    this.#patchRun(run.id, { threadId });
    return this.getRun(run.id);
  }

  /** v2.4: runs still marked running (oldest first) — the completion tracker settles them. */
  runningRuns() { this.#fresh(); return clone(this.runs.filter((r) => r.status === "running")); }

  /** Newest first. */
  listRuns({ workflowId = null, limit = 50 } = {}) {
    this.#fresh();
    const n = Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_RUNS) : 50;
    const out = [];
    for (let i = this.runs.length - 1; i >= 0 && out.length < n; i--) {
      if (!workflowId || this.runs[i].workflowId === workflowId) out.push(this.runs[i]);
    }
    return clone(out);
  }

  /**
   * Workflows whose enabled schedule has a missed/due slot since lastRunAt || createdAt (at most one catch-up each).
   * Each item carries a deterministic runId ("sched-<workflowId>-<dueAt>") so passing it to beginRun makes a repeated
   * tick, a restart, or two racing timers collapse into a single run.
   */
  dueWorkflows(nowMs = Date.now()) {
    this.#fresh();
    const due = [];
    for (const wf of this.workflows) {
      if (!wf.schedule.enabled || wf.schedule.kind === "manual") continue;
      if (wf.lastStatus === "running") continue;
      const missed = findMissedRuns(wf, { sinceMs: wf.lastRunAt ?? wf.createdAt, nowMs, maxCatchUp: 1 });
      if (!missed.length) continue;
      const dueAt = missed[missed.length - 1];
      const runId = `sched-${wf.id}-${dueAt}`.slice(0, 128);
      if (this.runs.some((r) => r.id === runId)) continue;
      due.push({ workflow: clone(wf), dueAt, runId });
    }
    return due.sort((a, b) => a.dueAt - b.dueAt);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// v2.4 Wave C1: real execution + scheduling through the EXISTING engines (orchestrator submitMessage + scheduler.mjs)
// ---------------------------------------------------------------------------------------------------------------------

const NO_UTC = 'UTC times are not supported: schedules run in this PC\'s local time. Choose "local" and enter the local time.';
const SCHED_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Translate a workflow-shape ({ kind, time, days, intervalMin }) or scheduler-shape ({ kind, timeHHMM, dayOfWeek,
 * everyMinutes, cron }) schedule into the shape server/scheduler.mjs stores. Returns null for "manual" / off.
 * Workflow schedules are ALWAYS run by the one scheduled-tasks engine (scheduler.mjs) — there is no second daemon.
 */
export function toSchedulerSchedule(raw) {
  if (raw === undefined || raw === null || raw === false) return null;
  if (!isObj(raw)) throw fail("schedule must be an object");
  const kind = raw.kind ?? "manual";
  if (kind === "manual" || kind === "off") return null;
  if (kind !== "interval" && raw.timezone === "UTC") throw fail(NO_UTC); // never run at another hour than the user chose
  if (kind === "cron") {
    const cron = typeof raw.cron === "string" ? raw.cron.trim().replace(/\s+/g, " ") : "";
    if (!cron || cron.length > 120 || cron.split(" ").length !== 5) throw fail("cron needs five fields: minute hour day month weekday");
    return { kind: "cron", cron };
  }
  if (kind === "interval") {
    const n = Number(raw.everyMinutes ?? raw.intervalMin);
    if (!Number.isInteger(n) || n < MIN_INTERVAL_MIN || n > MAX_INTERVAL_MIN) throw fail(`interval must be ${MIN_INTERVAL_MIN}-${MAX_INTERVAL_MIN} whole minutes`);
    return { kind: "interval", everyMinutes: n };
  }
  if (kind === "daily" || kind === "weekly") {
    const timeHHMM = String(raw.timeHHMM ?? raw.time ?? "09:00");
    if (!SCHED_HHMM_RE.test(timeHHMM)) throw fail("schedule time must be HH:MM (24h)");
    if (kind === "daily") return { kind, timeHHMM };
    const listed = raw.dayOfWeek === undefined ? (raw.days === undefined ? [1] : Array.isArray(raw.days) ? raw.days : [raw.days]) : [raw.dayOfWeek];
    // Number(null), Number("") and Number([]) are 0, and 0 is Sunday: only a number or its digit names a day
    const days = [...new Set(listed.map((d) => (typeof d === "number" || (typeof d === "string" && d.trim()) ? Number(d) : NaN)))].sort((a, b) => a - b);
    if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw fail("weekly schedule needs a weekday 0-6");
    const [day] = days;
    if (days.length > 1) return { kind: "cron", cron: `${Number(timeHHMM.slice(3))} ${Number(timeHHMM.slice(0, 2))} * * ${days.join(",")}` }; // several days in one task
    return { kind, timeHHMM, dayOfWeek: day };
  }
  throw fail("schedule.kind must be manual, cron, interval, daily or weekly");
}

/** The chat message a workflow step is submitted as (title header + rendered prompt). */
export function workflowStepMessage(workflow, step, index, total) {
  const name = String(workflow?.name || "Workflow").slice(0, LIMITS.name);
  const title = String(step?.title || `Step ${index + 1}`).slice(0, LIMITS.title);
  const role = String(step?.role || "").trim();
  return `Workflow "${name}" — step ${index + 1}/${total}: ${title}\n\n${role ? `Your role for this step: ${role}\n\n` : ""}${String(step?.prompt || "")}`;
}

/**
 * Run a saved workflow for real: record the run (idempotent by runId), make sure a target thread exists, then submit
 * every expanded step IN ORDER through the orchestrator's normal submitMessage path (the first starts at once, the rest
 * wait in that thread's FIFO queue — protocol, SAVE locks, permission cards and guards all apply as for typed chat).
 * Returns { ok, run, threadId } or { ok: false, error, run }. Throws when the start of the run cannot be saved; then nothing was started.
 */
export async function executeWorkflowRun({ store, workflowId, threadId = null, values = {}, trigger = "manual", runId, createThread, submitMessage, note = null, now } = {}) {
  if (!(store instanceof WorkflowStore)) throw fail("executeWorkflowRun needs a WorkflowStore");
  if (typeof submitMessage !== "function" || typeof createThread !== "function") throw fail("workflow runs need the desktop orchestrator", "WORKFLOW_NO_ORCHESTRATOR");
  const begun = store.beginRun(workflowId, { runId, trigger, values, now });
  if (begun.duplicate && begun.run.notStarted) return { ok: false, duplicate: true, error: begun.run.summary, run: begun.run, threadId: null };
  if (begun.duplicate) return { ok: true, duplicate: true, run: begun.run, threadId: begun.run.threadId ?? null };
  const wf = store.get(workflowId);
  const finishFailed = (error) => {
    const msg = String(error?.message || error || "run failed").split("\n")[0].slice(0, 300);
    let run;
    // a result that cannot be saved right now leaves the run open; the store remembers it and the run tracker saves it later
    try { run = store.finishRun(begun.run.id, { status: "failed", summary: msg }).run; } catch { run = store.getRun(begun.run.id) || begun.run; }
    return { ok: false, error: msg, run, threadId: run.threadId ?? null };
  };
  let tid = typeof threadId === "string" && ID_RE.test(threadId) ? threadId : null;
  try {
    if (!tid) tid = String((await createThread({ projectId: wf?.projectId || null, title: `Workflow: ${wf?.name || "run"}`.slice(0, 120) }))?.id || "");
    if (!ID_RE.test(tid)) throw new Error("could not create a thread for this run");
    store.setRunThread(begun.run.id, tid);
  } catch (e) { return finishFailed(e); }
  const steps = begun.steps;
  const unapplied = modelNote(steps);
  if (unapplied) { try { await note?.(tid, `Workflow "${wf?.name || "run"}": ${unapplied}. The steps run on the models this chat normally uses.`); } catch { /* a notice only */ } }
  // autonomous: nobody typed these words, so they never switch a protocol and count as unattended at the production gate
  const options = { autonomous: true, ...(trigger === "schedule" ? { scheduled: true } : {}) };
  for (let i = 0; i < steps.length; i++) {
    const text = workflowStepMessage(wf, steps[i], i, steps.length);
    try {
      await submitMessage(tid, { text, prompt: text, meta: { workflowRun: begun.run.id, workflowStep: i + 1 }, options: { ...options } });
    } catch (e) { return finishFailed(new Error(`step ${i + 1}/${steps.length} not submitted: ${String(e?.message || e)}`)); }
  }
  return { ok: true, run: store.getRun(begun.run.id), threadId: tid };
}
