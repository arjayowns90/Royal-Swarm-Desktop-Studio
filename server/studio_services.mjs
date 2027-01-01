// v2.6.0 Hive Studio services: builds the one shared job registry, Studio, 🍯 Honey Climb, 🐝 Ever-Buzz (∞) and the
// Review Council for server/index.mjs, and stops all of them together. No HTTP in here (see server/v2_routes.mjs).
import path from "node:path";
import { createCouncilService } from "./council_service.mjs";
import { createJobRegistry } from "./cycle_engine.mjs";
import { pickQueen } from "./router.mjs";
import { createScopedSnapshots } from "./scoped_snapshots.mjs";
import { createProofService } from "./proof_capture.mjs";
import { productionGateOf } from "./production_gate.mjs";
import { createEverBuzzService, createHoneyClimbService, createStudio } from "./studio.mjs";
import { createWorktreeKeeper } from "./worktree_keeper.mjs";

const httpError = (status, message, extra = {}) => Object.assign(new Error(message), { status, ...extra });

/**
 * deps: { store, dataDir, orchestrator: () => Orchestrator, runners, worktrees, emit(type, data), getRouterState,
 * getTelemetry: async () => { providers }, runCheck?, runClimb?, runBuzz?, browserShot?, localImage?, proofOptions?, fileChecks? }
 */
export function createStudioServices({ store, dataDir, orchestrator, runners, worktrees, emit = () => {}, getRouterState, getTelemetry = async () => null, runCheck, runClimb, runBuzz, browserShot = null, localImage = null, proofOptions = {}, fileChecks = null, keeperOptions = {}, worktreeUse = null }) {
  const orch = () => orchestrator();
  let lastState = null;
  const routerState = async () => { lastState = await getRouterState(); return lastState; };
  const providersNow = () => orch()?.lastProviders || lastState?.providers || {};

  /** The seat that really answers as Queen Bee right now (her configured one while nothing is known yet). */
  function queenSeat() {
    const slot = orch().queenSlot();
    const p = pickQueen({ ...(lastState || {}), providers: providersNow(), protocol: store.getProtocol() }, slot);
    if (p.ok) return { providerId: p.providerId, model: p.model || p.provider?.model || "" };
    return { providerId: slot.providerId === "claude" && /fable/i.test(slot.model || "") ? "fable" : slot.providerId, model: slot.model || "" };
  }

  let studio = null; let honeyClimb = null; let everBuzz = null; let council = null;
  const registry = createJobRegistry({
    stopRun: (id) => runners.stopRun(id, { confirm: true }),
    onChange: (job) => { for (const s of [studio, honeyClimb, everBuzz]) { try { s?.onJobChange(job); } catch { /* one listener (or a closed database) never blocks a stop */ } } },
  });
  const snapshots = createScopedSnapshots({ dataDir });
  /** Telemetry of one quota pool for the autonomous modes. A local model has no quota. */
  const getUsage = async (pool) => {
    if (providersNow()[pool]?.tier === "local") return { unmetered: true };
    return (await getTelemetry())?.providers?.[pool] || null;
  };

  /** WRK-25: a proof picture and a picture from the local generator never render at the same time. Taken in one step, so nobody slips in between. */
  async function heavySlot({ signal = null, waitMs = 10 * 60_000, retryMs = 2000 } = {}) {
    const o = orch(); const id = `proof_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`; const until = Date.now() + waitMs; let why = "something heavy is still running";
    const release = () => { if (o.heavyWorkers.delete(id)) o.wakeGuardWaiters(); };
    for (;;) {
      if (signal?.aborted) return { ok: false, reason: "stopped" };
      if (["end_now", "wind_down"].includes(store.getProtocol()) || o.updateHold) return { ok: false, reason: "nothing new starts right now" };
      if (o.heavyActive() === 0 && !(runners.listRuns?.() || []).some((r) => r.kind === "local")) {
        o.heavyWorkers.add(id); let g;
        try { g = o.checkGuards ? await o.checkGuards({ isLocal: false, isHeavy: true, isGpu: true, heavyActive: 0, provider: null, item: { task: "proof picture", taskType: "code" } }) : { ok: true }; } catch { g = { ok: false, reason: "the GPU and memory could not be checked" }; }
        if (g?.ok !== false && !signal?.aborted) return { ok: true, release };
        release(); why = g?.reason || why;
      }
      if (Date.now() >= until) return { ok: false, reason: why };
      await new Promise((r) => { const t = setTimeout(done, retryMs); function done() { clearTimeout(t); signal?.removeEventListener("abort", done); r(); } signal?.addEventListener("abort", done, { once: true }); });
    }
  }
  const proofs = createProofService({ store, gate: productionGateOf(store), dataDir, localImage, browserShot, acquireSlot: heavySlot, ...proofOptions });

  /** WRK-44: why a checkout may not be put away right now, or null. One answer for the idle clock, the end of a job and the user's click. */
  function worktreeInUse({ workerId, path: dir }) {
    for (const s of [studio, honeyClimb, everBuzz]) { const why = s?.folderInUse(workerId); if (why) return why; }
    const job = workerId.startsWith("studio_") ? store.studioStore?.getJob?.(workerId.slice(7)) : null;
    if (job && council?.isRunning(job.projectId)) return "a council is reading it";
    const inside = (p) => typeof p === "string" && p && (path.relative(dir, p) === "" || !/^\.\.(?:[\\/]|$)/.test(path.relative(dir, p)) && !path.isAbsolute(path.relative(dir, p)));
    const bee = (store.state.workers || []).find((w) => ["working", "queued", "starting"].includes(w?.status) && (w.id === workerId || w.worktree?.ownerId === workerId || inside(w.cwd)));
    return bee || orch()?.activeWorkers?.has(workerId) ? "a bee is working in it" : null;
  }
  const keeper = createWorktreeKeeper({ worktrees, inUse: (o) => (worktreeUse || worktreeInUse)(o), parkOptions: (id) => ({ bestTree: honeyClimb?.bestTree(id) || null }), ...keeperOptions });
  studio = createStudio({
    keeper, prover: () => proofs, fileChecks, dataDir,
    store, orchestrator, registry, worktrees, snapshots, emit, getRouterState: routerState, queenProviderId: () => queenSeat().providerId, ...(runCheck ? { runCheck } : {}),
    climbSummary: (id) => honeyClimb?.summaryOf(id) || null, buzzSummary: (id) => everBuzz?.summaryOf(id) || null, proposeClimb: (o) => honeyClimb.propose(o),
  });
  honeyClimb = createHoneyClimbService({ keeper, store, orchestrator, registry, worktrees, studio, emit, getUsage, dataDir, ...(runClimb ? { runClimb } : {}) });
  everBuzz = createEverBuzzService({ keeper, store, orchestrator, registry, worktrees, snapshots, studio, honeyClimb, emit, getUsage, ...(runBuzz ? { runBuzz } : {}) });
  store.setStudioSummaryProvider(studio.summary);

  council = createCouncilService({ store, orch, studio, emit, queenSeat, routerState, providersNow, getState: () => lastState, runners, dataDir, heavySlot, browserShot });

  /**
   * Stop everything that runs by itself. The new status is written synchronously, before the returned promise is awaited,
   * so a caller that kills every process next can never race a relaunch. reason: end_now | update_hold | shutdown.
   */
  function stopAll(reason) {
    council.stopAll();
    studio.stopSeals();
    return registry.stopAll(reason).catch((e) => ({ ok: false, stopped: 0, results: [], error: String(e?.message || e) }));
  }

  return {
    registry, keeper, worktreeInUse, snapshots, studio, honeyClimb, everBuzz, proofs, council, councilEngine: council.engine, queenSeat, getUsage, stopAll,
    activeCount: () => registry.activeCount() + council.activeCount(),
    /** Server start: whatever ran when the app closed waits for the user's Resume. Nothing starts by itself. */
    boot() {
      const counts = store.pauseActiveJobsOnBoot();
      try { store.studioStore?.reconcileOrphanedSnapshots?.(); } catch { /* a clean-up problem never stops the start */ } // copies missing after a backup restore: no Undo offer
      studio.boot(); honeyClimb.boot(); everBuzz.boot(); return counts;
    },
    /** Why a chat or a project cannot be removed right now, or null. */
    busyReason({ projectId = null, threadId = null }) {
      if (threadId && studio.liveJobOf(threadId)) return "Stop the Studio job of this chat first.";
      if (projectId && (studio.holdFor(projectId)?.live || council.isRunning(projectId) || [honeyClimb, everBuzz].some((s) => ["running", "waiting", "resting"].includes(s.summaryOf(projectId)?.status)))) return "Stop the running Studio work of this project first.";
      return null;
    },
    close() { keeper.close(); studio.close(); },
  };
}
