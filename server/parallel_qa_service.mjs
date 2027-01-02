// v2.15.0 (HST-23): "Check and live test" for council_service.mjs. Freezes the commit, says on the card what it costs, runs the
// code check in parts and the live test side by side, and keeps one saved run for both. The flow itself is parallel_qa.mjs.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "./checkpoints.mjs";
import { cliPromptMaxBytes } from "./context_meter.mjs";
import { endOpenRecords } from "./council_end.mjs";
import { COUNCIL_META } from "./council_presets.mjs";
import { createLiveLane, exportCommit, liveTurns } from "./live_test.mjs";
import { chunkDiff, confirmPrompt, FINDINGS_ASK, freezeCommit, parseFindings, parseVerdicts, runParallelQa } from "./parallel_qa.mjs";
import { isSourceCode, secretName, secretText } from "./uncommitted_files.mjs";
import { ownedPrefix } from "./temp_owner.mjs";
import { removeTree } from "./tree_remove.mjs";

const httpError = (status, message) => Object.assign(new Error(message), { status });
const KEEP_RUNS = 12; // pictures of the newest checks
const RUN_ID_RE = /^council_[0-9a-f]{16}$/;
const NEVER_TWICE = "A second fix pass only starts from your own click.";

/** The pictures of a check, for the contact sheet in the app. Disposable: they lie in the cache folder. */
function createPictureStore(dataDir) {
  const root = dataDir ? path.join(dataDir, "cache", "qa-pictures") : null;
  const dirOf = (runId) => (root && RUN_ID_RE.test(String(runId)) ? path.join(root, runId) : null);
  return {
    keep(runId, round, sheet, pictures) {
      const dir = dirOf(runId); if (!dir) return;
      fs.mkdirSync(dir, { recursive: true });
      if (sheet) fs.writeFileSync(path.join(dir, `r${round}_sheet`), sheet);
      for (const p of pictures) fs.writeFileSync(path.join(dir, `r${round}_${p.n}`), p.buffer);
      const all = fs.readdirSync(root).filter((n) => RUN_ID_RE.test(n)).map((n) => ({ n, at: fs.statSync(path.join(root, n)).mtimeMs })).sort((a, b) => b.at - a.at);
      for (const old of all.slice(KEEP_RUNS)) fs.rmSync(path.join(root, old.n), { recursive: true, force: true });
    },
    /** which: "sheet" or a number. null = not there any more. */
    read(runId, round, which) {
      const dir = dirOf(runId);
      if (!dir || !/^[1-9]$/.test(String(round)) || !/^(?:sheet|[1-9]\d?)$/.test(String(which))) return null;
      try { return fs.readFileSync(path.join(dir, `r${round}_${which}`)); } catch { return null; }
    },
  };
}

/** The findings a code-check council ends with: the newest readable list of every seat, from its free-text rounds. */
export function findingsOfRun(result) {
  const free = (result?.rounds || []).filter((r) => !/[AB]$/.test(String(r.round)));
  const out = []; const missing = [];
  for (const seat of result?.seats || []) {
    const list = free.map((r) => r.outputs.find((o) => o.seat === seat.id && o.status === "done")).filter(Boolean).map((o) => parseFindings(o.text)).filter(Boolean).at(-1);
    if (list) out.push(...list.map((f) => ({ ...f, seat: seat.id }))); else missing.push(seat.label || seat.id);
  }
  return { findings: out, missing, lists: (result?.seats || []).length - missing.length };
}

/**
 * deps: { studio, engine, turn, queenSeat, queenEffort, providersNow, heavySlot, browserShot, dataDir, recentBuilders(project, sinceCommit), now }
 * turn is council_service's own launch path; it takes `cwd` for the live half.
 */
export function createParallelQaService({ studio, engine, turn, queenSeat, queenEffort = () => "high", providersNow, heavySlot = null, browserShot = null, dataDir = null, recentBuilders, liveLane = createLiveLane, now = Date.now }) {
  const pictures = createPictureStore(dataDir);

  /** Freeze the commit and find out who built it. A job's commit is its own branch; everything else is HEAD of the project. */
  async function prepare({ project, job, builtBy }) {
    const source = job ? await studio.frozenSource(job.id) : { cwd: project.path, base: null, canFix: false };
    const freeze = () => freezeCommit({ cwd: source.cwd, git, base: source.base, secretName, secretText, isCode: isSourceCode });
    const frozen = await freeze();
    const builders = [...(job ? studio.jobBuilders(job.id) : await recentBuilders(project, frozen.base)), ...builtBy.map((model) => ({ provider: model, model }))];
    return { source, freeze, frozen, builders, canFix: source.canFix === true && typeof studio.fixFindings === "function" };
  }
  const plans = (kind, prep) => ({ code: engine.plan({ kind, stage: "code_check", builders: prep.builders }), live: engine.plan({ kind, stage: "live_test" }) });
  const partsFor = (code, topic, frozen, only = null) => chunkDiff({ hash: frozen.hash, diff: frozen.diff, maxBytes: engine.room(code, topic, FINDINGS_ASK), only });

  /** The start card of one council. The number of turns is what runs without a repeat; everything on top is named in `note`. */
  function card(kind, prep, topic) {
    const { code, live } = plans(kind, prep);
    const p = providersNow();
    let parts = []; let problem = code.problem || live.problem || (!browserShot || !heavySlot ? "The built-in Browser is not available, so there is no live test." : null);
    if (!problem) { try { parts = partsFor(code, topic, prep.frozen); } catch (e) { problem = e.message; } }
    const seats = [...new Map([...code.seats, ...live.seats].map((s) => [s.id, s])).values()];
    const judging = new Set(live.seats.map((s) => s.id));
    return {
      kind, name: code.name, short: code.short, stage: "live_test", rounds: code.rounds, turns: parts.length * code.turns + (problem ? 0 : liveTurns(live.seats)), queenSummary: code.queenSummary,
      seats: seats.map((s) => ({ id: s.id, label: s.label, cli: p[s.provider]?.label || s.provider, provider: s.provider, model: s.model, effort: s.effort, ...(s.serviceTier ? { serviceTier: s.serviceTier } : {}) })),
      out: [...code.out.map((o) => (judging.has(o.id) ? { ...o, reason: "built this code, so it only takes part in the live test", builder: false } : o)), ...live.out.filter((o) => !code.out.some((c) => c.id === o.id)).map((o) => ({ ...o, reason: `${o.reason}, so it only checks code` }))],
      canStart: !problem, problem, ultraNote: null, parts: parts.length, frozen: prep.frozen.hash, uncommitted: prep.frozen.uncommitted, canFix: prep.canFix,
      note: `Frozen commit ${prep.frozen.hash.slice(0, 10)}. ${parts.length > 1 ? `The change is checked in ${parts.length} parts. ` : ""}Problems that only one model found get one more turn each time.${prep.canFix ? " After the fix pass only what failed runs again." : ""}${prep.frozen.uncommitted ? ` ${prep.frozen.uncommitted} unsaved ${prep.frozen.uncommitted === 1 ? "file is" : "files are"} not part of it.` : ""}`,
    };
  }

  /**
   * Starts both halves and returns { run, done }. c = the service's entry of this project: its cwd is where the code seats read.
   * checkPart comes from council_service.mjs, which alone knows whether the user confirmed Queen's Royal Council (HST-20).
   */
  function start({ o, project, threadId, job, prep, c, checkPart }) {
    const { code, live } = plans(o.kind, prep);
    const info = card(o.kind, prep, o.topic);
    if (!info.canStart) throw httpError(409, info.problem);
    const signal = c.ac.signal;
    const run = {
      id: `council_${crypto.randomBytes(8).toString("hex")}`, projectId: project.id, threadId, topic: o.topic.trim(), status: "running", targetHash: prep.frozen.hash,
      source: { source: o.source, target: job?.id || null, kind: o.kind, stage: "live_test", directiveIds: job?.directiveId ? [job.directiveId] : [] },
      result: { kind: o.kind, name: info.name, stage: "live_test", roundsTotal: info.rounds, turns: info.turns, turnsUsed: 0, seats: info.seats, excluded: info.out, seatStates: {}, failures: [], rounds: [], qa: { hash: prep.frozen.hash, base: prep.frozen.base, status: "running", rounds: [], findings: [], live: [] } },
    };
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), ownedPrefix("hmd-qa-"))));
    const over = () => run.status !== "running"; // v1.1.10: what a stopped check still hears from a slow seat changes nothing any more
    const save = () => engine.saveRun(run);
    const count = async (r) => { const x = await r; if (!over()) run.result.turnsUsed++; return x; };
    const limits = { stallMs: COUNCIL_META[o.kind].quietMs };
    const seatTurn = ({ seat, prompt, cwd, task }) => {
      const provider = providersNow()[seat.provider];
      if (!provider) return Promise.resolve({ ok: false, error: "its CLI is not available any more" });
      return count(turn({ provider, model: seat.model || null, effort: seat.effort, serviceTier: seat.serviceTier ?? null, strictEffort: true, prompt, cwd, limits, signal, runId: run.id, projectId: project.id, threadId: null, task, name: `Live test: ${seat.label}` }));
    };
    const queenTurn = ({ prompt, cwd, task }) => {
      const q = queenSeat(); const provider = providersNow()[q.providerId];
      if (!provider) return Promise.resolve({ ok: false, error: "Queen Bee's own model is not available" });
      return count(turn({ provider, model: q.model || null, effort: queenEffort(), strictEffort: false, prompt, cwd, limits, signal, runId: run.id, projectId: project.id, threadId: null, task, name: "Live test: Queen Bee", seatRole: "head" }));
    };
    const lane = liveLane({ root, seats: live.seats, topic: o.topic, heavySlot, browserShot, seatTurn, queenTurn, signal, keep: (round, sheet, shots) => pictures.keep(run.id, round, sheet, shots), onUpdate: (l) => { if (over()) return; const at = run.result.qa.live.findIndex((x) => x.round === l.round); if (at >= 0) run.result.qa.live[at] = l; else run.result.qa.live.push(l); save(); } });
    const copies = new Map(); // hash -> { dir, hash }: both halves read the same files
    const copyOf = async (frozen) => {
      if (!copies.has(frozen.hash)) copies.set(frozen.hash, exportCommit({ cwd: prep.source.cwd, hash: frozen.hash, dest: path.join(root, `copy_${copies.size + 1}`), git }).then((dir) => ({ dir, hash: frozen.hash })));
      const copy = await copies.get(frozen.hash);
      c.cwd = copy.dir;
      return copy;
    };

    async function codeCheck({ frozen, part }) {
      await copyOf(frozen);
      const r = await checkPart({
        projectId: project.id, threadId: null, kind: o.kind, stage: "code_check", topic: part.total > 1 ? `${run.topic} (part ${part.index} of ${part.total})` : run.topic, source: "parallel_qa", target: run.id, targetHash: frozen.hash,
        directiveIds: run.source.directiveIds, contextText: part.text, builders: prep.builders, note: FINDINGS_ASK, signal,
      });
      if (!over()) run.result.turnsUsed += r.turnsUsed || 0;
      if (!r.targetHash) throw new Error(r.message || r.error || "the council did not say which commit it read");
      const f = findingsOfRun(r);
      return { hash: r.targetHash, runId: r.runId, findings: f.findings, missing: f.missing, ...(r.ok ? (f.lists < 2 ? { error: "fewer than two models handed in a readable list" } : {}) : { error: r.message || r.error || "the council did not finish" }) };
    }
    /** A second look by seats that did not report the problem themselves. */
    async function confirm({ frozen, findings }) {
      const copy = await copyOf(frozen);
      const free = [...new Map([...code.seats, ...live.seats.filter((s) => !code.out.some((x) => x.id === s.id && x.builder))].map((s) => [s.id, s])).values()];
      const groups = new Map();
      for (const f of findings) {
        const seat = free.filter((s) => !f.seats.includes(s.id)).sort((a, b) => (groups.get(a.id)?.list.length || 0) - (groups.get(b.id)?.list.length || 0))[0];
        if (!seat) continue;
        if (!groups.has(seat.id)) groups.set(seat.id, { seat, list: [] });
        groups.get(seat.id).list.push(f);
      }
      const ask = async (seat, list) => {
        const prompt = confirmPrompt({ hash: frozen.hash, findings: list });
        if (Buffer.byteLength(prompt) > cliPromptMaxBytes({ runner: providersNow()[seat.provider]?.runner || "", providerId: seat.provider }) - 6000) {
          if (list.length < 2) return [];
          const half = Math.ceil(list.length / 2); return [...await ask(seat, list.slice(0, half)), ...await ask(seat, list.slice(half))]; // a long list goes in pieces, never cut off
        }
        const r = await seatTurn({ seat, prompt, cwd: copy.dir, task: "Check reported problems" });
        return r.ok ? parseVerdicts(r.text, list.map((f) => f.id)) : [];
      };
      const all = await Promise.all([...groups.values()].map(({ seat, list }) => ask(seat, list)));
      return all.flat();
    }
    const fix = o.fixOnce && prep.canFix ? ({ findings, frozen }) => studio.fixFindings(job.id, { findings, hash: frozen.hash, userInitiated: true, signal }) : null; // the tick on the start card is the user's go-ahead for exactly one pass

    const end = (status, more = {}) => {
      if (over()) return run;
      run.status = status; Object.assign(run.result, more);
      endOpenRecords(run.result, status === "cancelled" ? "cancelled" : "failed", status === "cancelled" ? "stopped" : more.message || "the check ended");
      save(); return run;
    };
    save();
    const done = (async () => {
      try {
        let first = true;
        const state = await runParallelQa({
          freeze: async () => { if (first) { first = false; return prep.frozen; } return prep.freeze(); },
          partsOf: async (frozen, { only = null }) => partsFor(code, o.topic, frozen, only), codeCheck,
          liveTest: async ({ frozen, again }) => lane.run({ frozen, copy: await copyOf(frozen), again }),
          confirm, fix, signal,
          onUpdate: (s) => { if (over()) return; run.targetHash = s.hash; run.result.qa = { ...run.result.qa, ...structuredClone(s) }; save(); },
        });
        const by = (st) => state.findings.filter((f) => f.status === st).length;
        const real = by("confirmed"); const open = by("open"); const unchecked = by("fixed_unchecked");
        const broke = state.rounds.at(-1).checkers.filter((x) => x.status === "failed");
        const why = [
          ...broke.map((x) => ({ kind: "missing", text: `${x.label} did not finish: ${x.error}` })),
          ...(real ? [{ kind: "problems", text: `${real} confirmed ${real === 1 ? "problem is" : "problems are"} left.${state.next?.kind === "second_fix" ? ` ${NEVER_TWICE}` : ""}` }] : []),
          ...(open ? [{ kind: "open", text: `${open} reported ${open === 1 ? "problem" : "problems"} could not be confirmed or ruled out.` }] : []),
          ...(unchecked ? [{ kind: "unchecked", text: `${unchecked} ${unchecked === 1 ? "fix was" : "fixes were"} not checked again.` }] : []),
          ...(state.fix?.status === "failed" ? [{ kind: "fix_failed", text: `The fix pass did not work: ${state.fix.reason}` }] : []),
          ...(state.fix?.notRechecked?.length ? [{ kind: "not_rechecked", text: `The fix pass also changed ${state.fix.notRechecked.slice(0, 5).join(", ")}. Only what failed was checked again.` }] : []),
          ...(state.skipped.length ? [{ kind: "skipped", text: `Not sent to the models, because it can hold passwords or keys: ${state.skipped.slice(0, 5).join(", ")}` }] : []),
        ];
        if (real && state.next?.kind === "second_fix" && prep.canFix) { try { studio.offerFindings?.(job.id, { findings: state.findings.filter((f) => f.status === "confirmed"), hash: state.hash }); } catch { /* the run itself still shows them */ } }
        end(why.length ? "needs_user_decision" : "done", { openPoints: why, finalText: state.next?.brief || "", outcome: state.next ? { kind: "brief", brief: state.next.brief, autoStart: false, autoEdit: false } : null, headline: broke.length ? "Not completely checked" : real ? `${real} confirmed ${real === 1 ? "problem" : "problems"}` : open || unchecked ? "Open questions" : "No problem found" });
      } catch (e) {
        if (signal.aborted) end("cancelled", { error: "cancelled" }); else end("failed", { error: e.code || "failed", message: String(e?.message || e).slice(0, 400) });
      } finally {
        await lane.close();
        await removeTree(root).catch((e) => console.warn(`live test: the working copy ${root} could not be deleted (${e?.code || e?.message || e}); the next start of the app tries again`)); // DAT-22
      }
      return run;
    })();
    return { run, done, at: now() };
  }
  return { prepare, card, start, picture: pictures.read };
}
