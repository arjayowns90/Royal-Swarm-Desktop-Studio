// v2.13.0 Councils: the service behind /api/v2/council/*. It collects the evidence, says who sits and what it costs, starts the
// engine (council.mjs) and runs every seat through the orchestrator. No HTTP in here (see server/v2_routes.mjs).
import crypto from "node:crypto";
import { createCouncilEngine } from "./council.mjs";
import { git } from "./checkpoints.mjs";
import { changeSize, chosenFiles, workingChange } from "./council_evidence.mjs";
import { mockupPictures, mockupText, pictureFolder, releaseEvidence } from "./council_stage_evidence.mjs";
import { COUNCIL_KINDS, COUNCIL_STAGES, councilModels, recommendCouncil } from "./council_presets.mjs";
import { cliPromptMaxBytes } from "./context_meter.mjs";
import { classifyWorkerFailure } from "./orchestrator.mjs";
import { createParallelQaService } from "./parallel_qa_service.mjs";
import { isExhausted, pickedSeatBlock } from "./router.mjs";

/** Only these fields of a run go out while it works. No answer, plan, brief or summary: they are read with GET when somebody looks. */
const only = (o, keys) => (o && typeof o === "object" ? Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]])) : o ?? null);
const each = (list, fn) => (Array.isArray(list) ? list.map(fn) : []);
const lengthOf = (s) => String(s || "").length;
const RUN_FIELDS = ["id", "projectId", "threadId", "topic", "status", "targetHash", "createdAt", "updatedAt"];
const RESULT_FIELDS = ["kind", "name", "stage", "roundsTotal", "steps", "turns", "turnsUsed", "headline", "error", "message", "signedOff"];
const noteOf = (n) => n && { ...only(n, ["id", "label", "status", "error"]), chars: lengthOf(n.text) };
const qaProgress = (q) => ({
  ...only(q, ["hash", "base", "status", "uncommitted"]), fix: q.fix ? only(q.fix, ["status", "reason", "from", "to", "findings", "notRechecked"]) : null,
  rounds: each(q.rounds, (r) => ({ ...only(r, ["no", "hash"]), checkers: each(r.checkers, (c) => only(c, ["id", "lane", "label", "part", "hash", "status", "findings", "error", "runId", "missing"])) })),
  findings: each(q.findings, (f) => ({ ...only(f, ["id", "title", "file", "line", "severity", "status", "measured", "lanes"]), seats: each(f.seats, String) })),
  live: each(q.live, (l) => ({ ...only(l, ["round", "hash", "steps", "grid", "sheet", "opened", "refused", "problems"]), shots: each(l.shots, (s) => only(s, ["n", "label"])), notes: noteOf(l.notes), judges: each(l.judges, noteOf) })),
});
export function progressOf(run) {
  const r = run.result;
  return {
    ...only(run, RUN_FIELDS), light: true, source: only(run.source, ["source", "target", "kind", "stage", "directiveIds"]),
    result: r && {
      ...only(r, RESULT_FIELDS), seats: each(r.seats, (s) => only(s, ["id", "provider", "model", "label", "cli", "effort", "serviceTier", "weight"])), excluded: each(r.excluded, (s) => only(s, ["id", "label", "reason", "builder"])),
      seatStates: Object.fromEntries(Object.entries(r.seatStates || {}).map(([id, s]) => [id, only(s, ["status", "round", "error", "failedRound"])])), failures: each(r.failures, (f) => only(f, ["seat", "round", "status", "reason"])),
      rounds: each(r.rounds, (x) => ({ round: x.round, outputs: each(x.outputs, (o) => ({ ...only(o, ["seat", "status", "error", "finalTurn"]), chars: lengthOf(o.text) })) })),
      ...(r.signoffs ? { signoffs: each(r.signoffs, (s) => only(s, ["seat", "status"])) } : {}), ...(r.summary ? { summary: { ...only(r.summary, ["label", "status", "error"]), chars: lengthOf(r.summary.text) } } : {}),
      ...(r.decision ? { decision: only(r.decision, ["choice", "seat", "at"]) } : {}), ...(r.qa ? { qa: qaProgress(r.qa) } : {}),
    },
  };
}

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const MAX_CONTEXT_CHARS = 200_000;
/** The click on the quota warning is good for one start of this council, for this long. */
export const ROYAL_TOKEN_MS = 5 * 60_000;
export const ROYAL_WARNING = "Queen's Royal Council runs every model at its top effort over 5 rounds. Claude's own menu warns that Max can use 5x or more usage than Medium, so this can drain a large part of your weekly quota.";
export const ULTRA_NOTE = "Ultra uses extra quota. Royal-Swarm switches helper agents off for council models, so Ultra works alone here.";

/**
 * deps: { store, orch: () => Orchestrator, studio, emit, queenSeat, routerState: async () => state, providersNow, getState, now?,
 *   dataDir? (attached pictures), heavySlot? and browserShot? (live test) }
 */
export function createCouncilService({ store, orch, studio, emit = () => {}, queenSeat, routerState, providersNow, getState = () => null, now = Date.now, dataDir = null, heavySlot = null, browserShot = null, liveLane = undefined }) {
  const running = new Map(); // projectId -> { ac, runId, cwd, done }
  const royalTokens = new Map(); // token -> { projectId, at, bound }
  const settings = () => store.state.settings;

  /** Live quota, not only SAVE and sign-in: a pool that is at its cap or was turned away a moment ago cannot sit. */
  const quotaBlocked = (p) => Boolean(p) && (orch().quotaExcluded?.() || []).includes(p.id) || isExhausted(p, "worker", { ...(getState() || {}), providers: providersNow() });

  /** HST-20: exactly what the user read in the warning: the request, who sits at which effort and speed (MOD-07), and what it costs. */
  const boundTo = ({ kind, ...request }, card) => crypto.createHash("sha256").update(JSON.stringify([request, card.seats.map((s) => [s.id, s.provider, s.model, s.effort, s.serviceTier || null]), card.rounds, card.turns, card.parts ?? null, card.frozen ?? null])).digest("hex");
  function push(projectId, run) {
    if (run) emit("council_update", { projectId, run: progressOf(run) });
  }

  /** One turn of a seat or of the Queen through the shared launch path, as { ok, text, status, error }. */
  async function turn({ provider, model, effort, serviceTier = null, strictEffort, prompt, limits, signal, runId, projectId, threadId, task, name, cwd = null, seatRole = "worker" }) {
    // v1.1.11 (WRK-42): the seats were picked when the council was called. One that is on SAVE by now answers nothing more, and
    // no other seat steps in. The Queen's own turns come through here too, as "head": she keeps her 98 % cap on Fable.
    const live = typeof routerState === "function" ? await Promise.resolve().then(routerState).catch(() => null) : null;
    const no = pickedSeatBlock(store.state?.priorities, live, provider, model || provider.model, seatRole);
    if (no) return { ok: false, text: "", status: "failed", final: true, error: /on SAVE$/.test(no) ? "Seat is on SAVE" : no };
    const r = await orch().runJobSeat({
      provider, model, effort, serviceTier, strictEffort, limits, prompt, cwd: cwd || running.get(projectId)?.cwd || store.getProject(projectId)?.path, readOnly: true, projectId, threadId, role: "council", signal, task, skipQuotaOut: true, record: { name, councilRunId: runId },
    });
    store.recordDetachedUsage({ projectId, threadId, workerId: r.workerId, provider: provider.id, model: model || provider.model, taskType: "council", durationMs: r.durationMs, usage: r.usage });
    if (r.ok) return { ok: true, text: r.text, finalTurn: r.finalTurn === true };
    const kind = r.failureKind || classifyWorkerFailure(r);
    const late = kind === "timeout" || kind === "stall";
    // v2.13.0: runProvider already removed stored secrets from text and error; what was written before the end is kept
    return {
      ok: false, text: kind === "auth" ? "" : r.text || "", status: late ? "timed_out" : "failed", final: kind === "quota" || kind === "auth" || r.blocked === true, // v1.1.4 (HST-25): a login error is no answer
      error: late ? r.error || "stopped: no output or progress" : kind === "quota" ? "it ran out of quota" : kind === "auth" ? "it is not signed in" : r.error || "no answer",
    };
  }

  const engine = createCouncilEngine({
    store, getSettings: settings, getProviders: providersNow, quotaBlocked, now, onUpdate: (run) => push(run.projectId, run),
    runSeat: ({ seat, round, ...rest }) => {
      const provider = providersNow()[seat.provider];
      if (!provider) throw new Error("its CLI is not available any more");
      return turn({ ...rest, provider, model: seat.model || null, strictEffort: true, task: `Council round ${round}`, name: `Council: ${seat.label}` });
    },
    summarize: ({ prompt, bytes, ...rest }) => {
      const q = queenSeat();
      const provider = providersNow()[q.providerId];
      if (!provider) throw new Error("Queen Bee's own model is not available");
      if (bytes > cliPromptMaxBytes({ runner: provider.runner, providerId: provider.id }) - 6000) throw new Error("the answers are too long for one turn, so read them below");
      return turn({ ...rest, prompt, provider, model: q.model || null, effort: orch().queenSlot?.()?.effort || "high", strictEffort: false, task: "Summary of the council", name: "Queen's summary", seatRole: "head" });
    },
  });
  const needProject = (id) => store.getProject(id) || (() => { throw httpError(404, "unknown project"); })();
  const cleanKind = (k) => (COUNCIL_KINDS.includes(k) ? k : (() => { throw httpError(400, "unknown council"); })());
  const cleanStage = (s) => (COUNCIL_STAGES.includes(s) ? s : (() => { throw httpError(400, "unknown council stage"); })());

  /** Who wrote what is not committed yet: every bee and Direct chat that could edit this project since its last commit (or since another one). */
  async function recentBuilders(project, sinceCommit = "HEAD") {
    const r = await git(["log", "-1", "--format=%ct", sinceCommit, "--"], { cwd: project.path });
    const since = r.ok ? (Number(r.stdout.trim()) || 0) * 1000 : 0;
    const found = (store.state.workers || []).filter((w) => w.providerId && w.readOnly === false && w.startedAt && (w.endedAt || now()) >= since && (w.projectId || store.getThread(w.threadId)?.projectId) === project.id);
    return [...new Map(found.map((w) => [`${w.providerId}|${w.model || ""}`, { provider: w.providerId, model: w.model || "" }])).values()];
  }

  const qa = createParallelQaService({ studio, engine, turn, queenSeat, queenEffort: () => orch().queenSlot?.()?.effort || "high", providersNow, heavySlot, browserShot, dataDir, recentBuilders, ...(liveLane ? { liveLane } : {}), now });

  /** The evidence of one council: { text, cwd, job, builders, size }. A code check without a change is refused here. */
  async function evidenceOf({ projectId, stage, source, targetHash, contextText, files, builtBy, jobId, stuckId, pictures, release, bugs }) {
    const project = needProject(projectId);
    if (typeof contextText !== "string" || contextText.length > MAX_CONTEXT_CHARS) throw httpError(413, `contextText is limited to ${MAX_CONTEXT_CHARS} characters`);
    const none = { ...changeSize(""), files: files.length };
    if (stage === "stuck_bug") { // v2.14.0: only from a stuck card; what failed is read from the saved job, never from the client
      const s = await studio.stuckEvidence(projectId, jobId, stuckId);
      return { text: [s.text, contextText].filter(Boolean).join("\n\n"), cwd: s.cwd, job: null, stuck: { jobId, stuckId }, builders: [], size: { ...none, lines: 201 } };
    }
    if (stage === "look_and_design") {
      const shots = mockupPictures({ projectPath: project.path, dataDir, pictures });
      return { text: [mockupText(shots, contextText), files.length ? chosenFiles(project.path, files) : ""].filter(Boolean).join("\n\n"), cwd: project.path, pictures: shots, job: null, builders: [], size: none };
    }
    if (stage === "after_release") {
      const r = await releaseEvidence({ cwd: project.path, release, bugs });
      return { text: [r.text, contextText].filter(Boolean).join("\n\n"), cwd: project.path, job: null, builders: [], size: { ...none, lines: 201 } };
    }
    const job = source === "studio_job" || (targetHash && stage === "code_check") ? studio.auditTarget(projectId, targetHash) : null;
    if (stage === "live_test") { const prep = await qa.prepare({ project, job, builtBy }); return { text: prep.frozen.diff, cwd: project.path, job, prep, commit: prep.frozen.hash, builders: prep.builders, size: changeSize(prep.frozen.diff) }; }
    // one look at the branch: the evidence is read from this commit, and the saved run names this commit
    const commit = job ? await studio.integrationHead(job.id) : null;
    if (stage === "planning") {
      const text = [contextText, files.length ? chosenFiles(project.path, files) : ""].filter(Boolean).join("\n\n");
      return { text, cwd: project.path, job, commit, builders: [], size: { ...changeSize(""), files: files.length } };
    }
    const e = job ? await studio.jobEvidence(job.id, { whole: true, commit }) : { cwd: project.path, changes: contextText || await workingChange(project.path) };
    if (!String(e.changes || "").trim()) throw httpError(409, "There is no change to check. Nothing was started.");
    if (e.shown === false) throw httpError(409, "Only files that cannot be attached were changed, so there is nothing a model could check. Nothing was started.");
    const text = [e.text || e.changes, job ? contextText : ""].filter(Boolean).join("\n\n");
    const builders = [...(job ? studio.jobBuilders(job.id) : contextText ? [] : await recentBuilders(project)), ...builtBy.map((model) => ({ provider: model, model }))];
    return { text, cwd: e.cwd, job, commit, builders, size: changeSize(e.changes) };
  }
  const readInput = ({ projectId, kind = "hc", stage = null, source = "manual", targetHash = null, contextText = "", topic = "", files = [], builtBy = [], jobId = null, stuckId = null, pictures = [], release = "", bugs = "", fixOnce = false } = {}) => {
    if (!Array.isArray(files) || !Array.isArray(builtBy) || builtBy.length > 12 || !builtBy.every((x) => typeof x === "string" && x.length <= 120)) throw httpError(400, "files and builtBy must be lists");
    if (typeof release !== "string" || typeof bugs !== "string" || bugs.length > 20_000 || !Array.isArray(pictures)) throw httpError(400, "release, bugs or pictures are not readable");
    return { projectId, kind: cleanKind(kind), stage: cleanStage(stage || (source === "studio_job" ? "code_check" : "planning")), source, targetHash, contextText, topic: typeof topic === "string" ? topic.slice(0, 4000) : "", files, builtBy, jobId, stuckId, pictures, release, bugs, fixOnce: fixOnce === true };
  };
  /** The start card: who sits, who does not and why, the real number of turns, and whether the evidence fits. */
  const cardOf = (picked, e, topic) => {
    if (e.prep) return qa.card(picked.kind, e.prep, topic);
    const fit = picked.canStart ? engine.fit(picked, e.text, topic) : { ok: true, message: "" };
    const p = providersNow();
    return {
      kind: picked.kind, name: picked.name, short: picked.short, stage: picked.stage, rounds: picked.rounds, turns: picked.turns, queenSummary: picked.queenSummary,
      seats: picked.seats.map((s) => ({ id: s.id, label: s.label, cli: p[s.provider]?.label || s.provider, provider: s.provider, model: s.model, effort: s.effort, ...(s.serviceTier ? { serviceTier: s.serviceTier } : {}) })), out: picked.out,
      canStart: picked.canStart && fit.ok, problem: picked.problem || fit.message || null, ultraNote: picked.seats.some((s) => s.effort === "ultra") ? ULTRA_NOTE : null,
    };
  };

  /**
   * v2.14.0: a stuck-bug council that is signed off, or whose answer the user accepted, leaves its brief on the stuck card. That is
   * all: the next try starts from the user's click on the card (WRK-29).
   */
  function handOver(run) {
    if (run?.source?.stage !== "stuck_bug" || !(run.status === "accepted" || (run.status === "done" && run.result?.signedOff === true))) return;
    const [jobId, stuckId] = String(run.source.target || "").split("/");
    const brief = run.result?.outcome?.brief;
    if (jobId && stuckId && brief) studio.saveStuckBrief(jobId, stuckId, brief);
  }

  const council = {
    engine,
    /** Cards for all three councils plus the suggestion (FAC or HC, never QRC). Starts nothing. */
    async estimate(input) {
      const o = readInput(input);
      needProject(o.projectId);
      await routerState();
      const e = await evidenceOf(o);
      const cards = Object.fromEntries(COUNCIL_KINDS.map((kind) => [kind, cardOf(engine.plan({ kind, stage: o.stage, builders: e.builders }), e, o.topic)]));
      const advice = recommendCouncil({ stage: o.stage, text: `${o.topic}\n${o.contextText}`, ...e.size, council: settings()?.council });
      return { stage: o.stage, cards, recommended: advice.kind, reason: advice.reason, builderKnown: !["code_check", "live_test"].includes(o.stage) || e.builders.length > 0 };
    },
    /** HST-20: the quota warning. Its token opens exactly one start of Queen's Royal Council for this project. */
    async royalWarning(input) {
      const o = readInput({ ...input, kind: "qrc" });
      needProject(o.projectId);
      await routerState();
      const e = await evidenceOf(o);
      const card = cardOf(engine.plan({ kind: "qrc", stage: o.stage, builders: e.builders }), e, o.topic);
      for (const [t, v] of royalTokens) if (v.projectId === o.projectId || now() - v.at > ROYAL_TOKEN_MS) royalTokens.delete(t);
      const confirmToken = crypto.randomBytes(24).toString("hex");
      royalTokens.set(confirmToken, { projectId: o.projectId, at: now(), bound: boundTo(o, card) });
      return { card, text: ROYAL_WARNING, confirmToken, expiresInMs: ROYAL_TOKEN_MS };
    },
    /** Starts the read-only review and returns its first record; the rounds go on in the background. */
    async run(input) {
      const { threadId = null, confirmed = false, confirmToken = "" } = input || {};
      const o = readInput(input);
      const { projectId } = o;
      const project = needProject(projectId);
      if (!o.topic.trim()) throw httpError(400, "topic is required");
      if (threadId && !store.getThread(threadId)) throw httpError(404, "unknown thread");
      const proto = store.getProtocol(); // a council that already sits finishes its rounds under WIND DOWN; a new one does not start
      if (["end_now", "wind_down"].includes(proto) || orch().updateHold) throw httpError(409, orch().updateHold ? "An update is waiting. Start the council after the restart." : `${proto === "end_now" ? "End Now" : "Wind Down"} is on. Switch to Normal first.`);
      if (running.has(projectId)) throw httpError(409, "A council is already running for this project.");
      let userConfirmed = false; let bound = null;
      if (o.kind === "qrc") {
        const t = typeof confirmToken === "string" ? royalTokens.get(confirmToken) : null;
        if (confirmed !== true || !t || t.projectId !== projectId || now() - t.at > ROYAL_TOKEN_MS) throw httpError(403, "Queen's Royal Council only starts from your own click after the quota warning.", { code: "royal_not_confirmed" });
        royalTokens.delete(confirmToken); // one click, one council
        userConfirmed = true;
        bound = t.bound;
      }
      const c = { ac: new AbortController(), runId: null, cwd: project.path, done: null };
      running.set(projectId, c); // taken before the first await: two quick clicks never start two councils
      let folder = null;
      try {
        await routerState();
        const e = await evidenceOf(o);
        c.cwd = e.cwd;
        if (userConfirmed && bound !== boundTo(o, cardOf(engine.plan({ kind: o.kind, stage: o.stage, builders: e.builders }), e, o.topic))) throw httpError(403, "The request, the models or the number of turns changed since you read the quota warning. Open it again.", { code: "royal_not_confirmed" });
        if (["code_check", "live_test"].includes(o.stage) && !e.builders.length && input.builderUnknown !== true) throw httpError(409, "Say which model built this change first, so that it does not check its own work.", { code: "builder_unknown" });
        // bound to the commit the council really reads, whatever the client sent; without a branch the engine hashes the evidence
        const targetHash = e.commit || null;
        if (c.ac.signal.aborted) throw httpError(409, "Stopped.");
        if (e.prep) { // v2.15.0: code check and live test at once, on one frozen commit
          const qaRun = qa.start({ o, project, threadId, job: e.job, prep: e.prep, c, checkPart: (x) => engine.runCouncil({ ...x, userConfirmed }) });
          c.done = qaRun.done; c.runId = qaRun.run.id;
          if (e.job) studio.linkCouncil(e.job.id, c.runId);
          void c.done.catch(() => {}).finally(() => { running.delete(projectId); push(projectId, engine.getRun(c.runId)); studio.changed(projectId); });
          return engine.getRun(c.runId);
        }
        if (e.pictures) { folder = pictureFolder(e.pictures); c.cwd = folder.dir; }
        const known = new Set(engine.listRuns(projectId).map((r) => r.id));
        c.done = engine.runCouncil({ projectId, threadId, kind: o.kind, stage: o.stage, topic: o.topic, source: o.source, target: e.job?.id || (e.stuck ? `${e.stuck.jobId}/${e.stuck.stuckId}` : null), targetHash, directiveIds: e.job?.directiveId ? [e.job.directiveId] : [], contextText: e.text, builders: e.builders, userConfirmed, signal: c.ac.signal });
        const id = engine.listRuns(projectId).find((r) => !known.has(r.id))?.id || null; // the engine stores its record before its first await
        if (!id) {
          const r = await c.done;
          throw httpError(409, r.message || r.error || "the council did not start", { code: r.error });
        }
        c.runId = id;
        if (e.job) studio.linkCouncil(e.job.id, id);
        void c.done.catch(() => {}).finally(() => { running.delete(projectId); folder?.drop(); handOver(engine.getRun(id)); push(projectId, engine.getRun(id)); studio.changed(projectId); });
        return engine.getRun(id);
      } catch (e) { running.delete(projectId); try { folder?.drop(); } catch { /* the system cleans its temp folder */ } throw e; }
    },
    /** The user's Accept, Follow or Reject, saved with the run. */
    decide(id, input = {}) {
      const r = engine.decide(id, { choice: input.choice, seat: input.seat ?? null, picks: input.picks && typeof input.picks === "object" ? input.picks : {} });
      if (!r.ok) throw httpError(r.error === "unknown_run" ? 404 : r.error === "nothing_to_decide" ? 409 : 400, r.message);
      handOver(r.run);
      push(r.run.projectId, r.run);
      return r.run;
    },
    cancel(projectId) {
      const c = running.get(projectId);
      if (!c) throw httpError(409, "No council is running for this project.");
      c.ac.abort();
      return { stopping: true };
    },
    /** Every model the picker can show, with the reason beside each one that cannot sit. */
    async models() {
      await routerState();
      return councilModels(providersNow(), { quotaBlocked });
    },
    runs: (projectId) => { needProject(projectId); return engine.listRuns(projectId); },
    get: (id) => engine.getRun(id) || (() => { throw httpError(404, "unknown council run"); })(),
    /** One picture of a live test, for its contact sheet. null = not kept any more. */
    picture: (id, round, which) => qa.picture(id, round, which),
    whenDone: (projectId) => Promise.resolve(running.get(projectId)?.done).catch(() => {}),
    activeCount: () => running.size,
    isRunning: (projectId) => running.has(projectId),
    stopAll() { for (const c of running.values()) c.ac.abort(); },
  };
  return council;
}
