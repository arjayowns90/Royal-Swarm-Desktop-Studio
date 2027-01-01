// v2.9.0 (docs/DESIGN_RULES.md MTH-02, MTH-04, MTH-06, MTH-07): the one place that decides whether automated work may scale up.
//
//  - admit() is asked by every automated way to start work. A project without a contract is a legacy project: always allowed.
//  - Everything it reads comes from SQLite. The exported file is only hashed, to see whether somebody edited it.
//  - The verdict is computed here from facts, in a fixed order, without scores. No model decides, grants or counts anything.
//
// Owns: the verdict, the state of every gate, grants, the proof budget, open debts, and the one answer to "may this start?".
// Does NOT own: the contract shape (methods.mjs), taking pictures (proof_capture.mjs), judging them (visual_critic.mjs), the tables.
// Data flow: request -> admit -> yes or a reason. Proof: facts -> recordVerdict -> the user approves -> the gate opens.
// Partners: studio.mjs, orchestrator.mjs, v2_routes.mjs (clicks), db_store.mjs (tables), method_checks.mjs, git_worktrees.mjs.
// Rules: MTH-02, MTH-03, MTH-04, MTH-05, MTH-06, MTH-07, MTH-08, MTH-15.
import fs from "node:fs";
import path from "node:path";
import { decodePng, luminance, meanAndDeviation, sha256 } from "./image_metrics.mjs";
import { LIMIT_KEY, MAX_DRAWN_FILES, TEXT_DETECTORS, allowsDrawn, auditObligations, describeHits, drawnScope, drawnUnderMth05, isAssetFile, limitHit, runDetectors, waiverFor } from "./method_checks.mjs";
import { ART_CHECKLIST_ID, EXPIRY_EVENTS, EXPORT_FILES, PREDICATES, PROOF_LIMITS, VERDICTS, canonicalContract, checkExportDrift, hashContract, hashInputs, isCutOffExport, isProductionDoc, isRetired, isServerContractFile, matchesAny, matchesGlob, productionFilesOf, renderRoleCard, serializeContract, serverWrittenFiles, validateContract, validateGlob, writeExports } from "./methods.mjs";
import { arr, isObj } from "./shared_utils.mjs";

const HUD_FOLDER_RE = /^(?:ui|gui|huds?|interface)$/i;

// ==== Limits and small helpers ====
export const MAX_FOCUSED_FIXES = 2;
export const MAX_PIVOTS = 2;
const OPEN = new Set(["open_proven", "open_accepted_unproven"]);
/** Statuses of a Studio job that works right now (studio.mjs RUNNING_JOB). Until it ends the checklist stays as it is (MTH-15). */
const WORKING_JOB = new Set(["planning", "working", "reviewing"]);
/** Tasks that only look. A "readOnly" flag counts too: the runners enforce it. */
const READ_TYPES = new Set(["audit", "read", "scout"]);
/** So many unclear findings of one part are kept one by one. A clear one is never dropped; the files of the others stay open as "not checked". */
const MAX_DEBT = 200;
/** A debt remembers at most this many old findings of its file; with more, none of them counts as old. */
const MAX_ALLOWED = 500;

const fail = (message, status = 409, extra = {}) => Object.assign(new Error(message), { status, ...extra });
const oneLine = (s, max = 300) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

// ==== Verdict — facts in, one word out, fixed order (MTH-07) ====

/** Facts of a proof picture. A picture of one tone is blank: it proves nothing. */
export function captureFacts(buffer) {
  try {
    const img = decodePng(buffer);
    return { ok: true, hash: sha256(buffer), width: img.width, height: img.height, blank: meanAndDeviation(luminance(img)).deviation < 1 };
  } catch (e) { return { ok: false, hash: null, blank: true, reason: oneLine(e?.message || e, 120) }; }
}

const meets = (v) => v === "meets";
/**
 * The verdict, in a fixed order of precedence; the first match wins:
 * UNVERIFIED > MISSING_ASSET > METHOD_FAILURE_PIVOT > IMPLEMENTATION_FIX > POLISH > PASS. There is no number in here.
 *
 * input: {
 *   stale,                               the exported policy was edited
 *   visual (default true), output: { ok }   a part without a picture is judged by its output
 *   capture: { ok, blank, current, cancelled },
 *   observables: [{ id, level: "must" | "should" }],
 *   critics: [{ maker, observables: { [id]: "meets" | "close" | "unmet" }, methodFailure }],
 *   human: { methodFailure },
 *   obligations: [{ id, required, state }], generatorBlocked,
 *   blockingHits: [], attempts: { [observableId]: focused fixes },
 *   ceilings: [{ predicateId, ceiling }] }
 * -> { verdict, raw, basis: null | "confirmed" | "plateau", message, open: [observable ids], cappedBy }
 */
export function computeVerdict(input = {}) {
  const observables = arr(input.observables);
  const critics = arr(input.critics).filter((c) => isObj(c) && isObj(c.observables));
  const musts = observables.filter((o) => o.level === "must");
  const shoulds = observables.filter((o) => o.level !== "must");
  const answers = (id) => critics.map((c) => c.observables[id]);
  const known = (id) => critics.length > 0 && answers(id).every((a) => ["meets", "close", "unmet"].includes(a));
  const openOf = (list) => list.filter((o) => !answers(o.id).every(meets)).map((o) => o.id);
  const decide = () => {
    // 1. nothing reliable to judge
    if (input.stale) return ["UNVERIFIED", null, "The exported contract was edited and is not approved yet.", []];
    if (input.visual === false) { if (input.output?.ok !== true) return ["UNVERIFIED", null, "The output of this part was not checked.", []]; }
    else {
      const c = input.capture;
      if (!c || c.cancelled || c.ok !== true) return ["UNVERIFIED", null, "There is no proof picture.", []];
      if (c.blank) return ["UNVERIFIED", null, "The proof picture is blank.", []];
      if (c.current !== true) return ["UNVERIFIED", null, "The proof picture is older than the work or the contract.", []];
    }
    if (!critics.length) return ["UNVERIFIED", null, "No reviewer looked at the result.", []];
    const silent = observables.filter((o) => !known(o.id)).map((o) => o.id);
    if (!musts.length || silent.length)
      return ["UNVERIFIED", null, silent.length ? `The review says nothing about: ${silent.slice(0, 5).join(", ")}.` : "The contract names nothing that must be met.", silent];
    const split = observables.filter((o) => {
      const a = answers(o.id);
      return a.some(meets) && !a.every(meets);
    }).map((o) => o.id);
    if (split.length)
      return ["UNVERIFIED", null, `The reviewers disagree about: ${split.slice(0, 5).join(", ")}.`, split];
    // 2. a real asset is owed: no amount of fixing replaces it
    const owed = arr(input.obligations).filter((o) => o.required !== false && o.state !== "final").map((o) => o.id);
    if (owed.length || input.generatorBlocked)
      return ["MISSING_ASSET", null, owed.length ? `Final assets are missing: ${owed.slice(0, 5).join(", ")}.` : "No picture generator is available, so an asset is missing.", owed];
    // 3. the method itself: two makers or a person say so, or two focused fixes changed nothing
    const openMusts = openOf(musts);
    const makers = new Set(critics.filter((c) => c.methodFailure === true && typeof c.maker === "string" && c.maker).map((c) => c.maker));
    if (input.human?.methodFailure === true || makers.size >= 2) return ["METHOD_FAILURE_PIVOT", "confirmed", input.human?.methodFailure === true ? "You confirmed that this method does not work here." : "Two independent makers say that this method does not work here.", openMusts];
    const stuck = openMusts.filter((id) => (Number(input.attempts?.[id]) || 0) >= MAX_FOCUSED_FIXES);
    if (stuck.length) return ["METHOD_FAILURE_PIVOT", "plateau", `two focused fixes did not improve this: ${stuck.slice(0, 5).join(", ")}`, stuck];
    // 4. something required is open
    if (openMusts.length)
      return ["IMPLEMENTATION_FIX", null, `Not met yet: ${openMusts.slice(0, 5).join(", ")}.`, openMusts];
    const hits = arr(input.blockingHits);
    if (hits.length)
      return ["IMPLEMENTATION_FIX", null, `A check found: ${hits.slice(0, 3).map((h) => oneLine(h?.detail || h?.ruleId || "a problem", 120)).join("; ")}.`, []];
    // 5. / 6.
    const openShoulds = openOf(shoulds);
    if (openShoulds.length)
      return ["POLISH", null, `Good enough; still nice to have: ${openShoulds.slice(0, 5).join(", ")}.`, openShoulds];
    return ["PASS", null, "Everything the contract asks for is met.", []];
  };
  const [raw, basis, message, open] = decide();
  let verdict = raw;
  let cappedBy = null;
  for (const c of arr(input.ceilings))
    if (VERDICTS.includes(c?.ceiling) && VERDICTS.indexOf(c.ceiling) < VERDICTS.indexOf(verdict)) {
      verdict = c.ceiling;
      cappedBy = c.predicateId || "exception";
    }
  return { verdict, raw, basis, message, open, cappedBy };
}

// ==== The gate of one store — shared by Studio, the orchestrator and the routes ====

const gates = new WeakMap(); // store -> gate: Studio, the orchestrator and the routes share one
/** The production gate of a StateStore. */
export function productionGateOf(store) {
  if (!store || typeof store !== "object") return createProductionGate({ store: null });
  if (!gates.has(store)) gates.set(store, createProductionGate({ store }));
  return gates.get(store);
}

export function createProductionGate({ store, now = Date.now }) {
  const db = () => store?.methodStore || null;
  const need = () => db() || (() => { throw fail("The production contract needs the SQLite database."); })();
  const projectDir = (projectId) => store?.getProject?.(projectId)?.path || null;
  const drift = (projectId, rev) => {
    const dir = projectDir(projectId);
    if (!dir || rev?.status !== "approved") return { ok: true, stale: false, reason: null };
    const d = checkExportDrift(dir, rev);
    if (!d.stale || !d.diskHash) return d;
    // MTH-15: the database is a step ahead because the app ended between the save and the export. Nobody edited anything, so the files are written again
    const older = db().listRevisions(projectId).find((r) => r.revision < rev.revision && r.approvedAt && r.contractHash === d.diskHash);
    if (!older || !isCutOffExport(dir, older.contract, rev.contract)) return d;
    try { writeExports(dir, rev.contract); } catch { return d; }
    return checkExportDrift(dir, rev);
  };
  const pillarOf = (rev, pillarId) => arr(rev?.contract?.pillars).find((p) => p.id === pillarId) || null;
  /** Gate row of a pillar for exactly this revision; an older row only passes on what outlives a revision. */
  function gateRow(projectId, pillarId, rev) {
    const g = db().getGate(projectId, pillarId);
    return g && g.revision === rev.revision ? g : { projectId, pillarId, revision: rev.revision, state: "locked", verdict: null, updatedAt: null, details: { rejectedMethods: arr(g?.details?.rejectedMethods) } };
  }
  const saveDetails = (projectId, pillarId, rev, patch, over = {}) => { const g = gateRow(projectId, pillarId, rev); return db().setGate({ projectId, pillarId, revision: rev.revision, state: over.state ?? g.state, verdict: over.verdict !== undefined ? over.verdict : g.verdict, details: { ...g.details, ...patch } }); };
  /**
   * The gate row of a part in a new revision, for approve(), switchMethod() and amendChecklist(). Without an older row it starts locked and keeps only
   * the rejected methods. With one it goes on exactly as it was: this never opens a part that was not open.
   */
  const placeGate = (projectId, pillarId, revision, old = null) => db().setGate({ projectId, pillarId, revision, state: old?.state ?? "locked", verdict: old?.verdict ?? null, details: old ? old.details : { rejectedMethods: rejectedMethods(projectId, pillarId) } });
  const contractRev = (projectId) => (projectId && db() ? db().activeRevision(projectId) : null);

  // ==== Grants — asked again at every use, ended by events (MTH-02) ====
  /** Is this grant alive right now? Every use asks again; nothing about a grant is ever taken from a file or an answer. */
  const alive = (g, rev) => Boolean(rev) && rev.status === "approved" && g.revision === rev.revision && !g.revokedAt && !(g.expiresAt && g.expiresAt <= now()) && Object.hasOwn(PREDICATES, g.predicateId);
  /**
   * The grants that hold for a question. ctx: { pillarId?, path?, proof?, serverCapture?, rung?, makers?, captured? } from server code.
   * Without a ctx: every grant that is alive.
   */
  function evaluateGrants(projectId, ctx = null) {
    const rev = contractRev(projectId);
    if (!rev) return [];
    return db().listGrants(projectId).filter((g) => {
      if (!alive(g, rev)) return false;
      if (!ctx) return true;
      if (ctx.pillarId && g.scope?.pillarId && g.scope.pillarId !== ctx.pillarId) return false;
      if (ctx.path && arr(g.scope?.paths).length && !matchesAny(ctx.path, g.scope.paths)) return false;
      const pillar = ctx.pillarId ? pillarOf(rev, ctx.pillarId) : null;
      return PREDICATES[g.predicateId].holds({ ...ctx, pillar, inScope: !arr(g.scope?.paths).length || !ctx.path || matchesAny(ctx.path, g.scope.paths) }, g) === true;
    });
  }
  /**
   * Issue one exception. Only server code calls this; a user_click needs the user's own click (userInitiated).
   * The exception must be part of the approved contract (same rule, same predicate), and the grant names a real part of it.
   */
  function issueGrant({ projectId, ruleId, predicateId, scope = {}, expiresAt = null, reason = null, evidence = null, userInitiated = false }) {
    const rev = contractRev(projectId);
    if (!rev || rev.status !== "approved")
      throw fail("There is no approved production contract to make an exception from.");
    const p = Object.hasOwn(PREDICATES, predicateId) ? PREDICATES[predicateId] : null;
    if (!p) throw fail(`Unknown exception: ${String(predicateId).slice(0, 60)}`, 400);
    const rule = arr(rev.contract.rules).find((r) => r.id === ruleId);
    const x = arr(rule?.exceptions).find((e) => e.predicateId === predicateId);
    if (!x) throw fail(`${String(ruleId).slice(0, 40)} has no exception "${predicateId}".`, 400);
    if (x.grantedBy === "user_click" && userInitiated !== true) throw fail("Only the user can allow this exception.", 403);
    // a real click is recorded as one, also where the server itself could grant it: some predicates allow the user more
    const grantedBy = userInitiated === true && p.grantedBy.includes("user_click") ? "user_click" : x.grantedBy;
    const clean = {};
    if (arr(scope.paths).length) {
      const globs = scope.paths.map(validateGlob);
      const bad = globs.find((g) => !g.ok);
      if (bad) throw fail(bad.reason, 400);
      if (globs.some((g) => !/[\p{L}\p{N}]/u.test(g.glob)))
        throw fail("An exception for the whole project is not possible. Name folders.", 400);
      clean.paths = globs.map((g) => g.glob);
    }
    if (scope.pillarId != null) {
      if (!pillarOf(rev, scope.pillarId)) throw fail("Unknown pillar.", 400);
      clean.pillarId = scope.pillarId;
    }
    if (arr(scope.obligationIds).length) {
      if (scope.obligationIds.some((id) => !arr(rev.contract.obligations).some((o) => o.id === id)))
        throw fail("Unknown obligation.", 400);
      clean.obligationIds = [...scope.obligationIds];
    }
    if (!Object.keys(clean).length) throw fail("An exception for the whole project is not possible. Name folders, a pillar or assets.", 400);
    if (expiresAt != null && !(Number.isFinite(expiresAt) && expiresAt > now()))
      throw fail("The end of an exception must be in the future.", 400);
    return db().addGrant({ projectId, revision: rev.revision, ruleId, exceptionId: x.id, predicateId, grantedBy, scope: clean, expiresAt, expiresOn: arr(x.expires).length ? arr(x.expires) : [x.expires], ceiling: x.ceiling, recordedAs: x.recordedAs, reason: reason ? oneLine(reason, 400) : null, evidence });
  }
  /**
   * v1.1.6 (MTH-09): could "Allow These Exact Files" answer these refusals? Every one must come from a rule about shapes and labels drawn in
   * code (allowsDrawn()), and every file must have a name an exception can hold. blocks: [{ ruleId, file }] -> { revision, files: [{ ruleId, file }] } | null
   */
  function drawnFiles(projectId, blocks) {
    const rev = contractRev(projectId);
    if (rev?.status !== "approved" || !drawnScope(blocks)) return null;
    const rules = new Map(arr(rev.contract.rules).map((r) => [r.id, r]));
    return blocks.every((b) => allowsDrawn(rules.get(b.ruleId))) ? { revision: rev.revision, files: blocks.map((b) => ({ ruleId: b.ruleId, file: b.file })) } : null;
  }
  /**
   * v1.1.6 (MTH-09), the user's click on "Allow These Exact Files": the exception "registered HUD or vector" for exactly the refused files, one
   * grant per rule (issued under MTH-05 when that rule has no such exception), and each only for the rule that refused them. revision: the
   * contract the card was made with. Everything is asked again here. It ends with the contract. All or nothing. -> the grants
   */
  function allowDrawnFiles({ projectId, blocks, revision, reason = null, userInitiated = false }) {
    if (userInitiated !== true) throw fail("Only the user can allow this exception.", 403);
    const rev = contractRev(projectId);
    if (rev?.status !== "approved" || rev.revision !== revision)
      throw fail("The production contract changed since this card was made, so its files cannot be allowed any more. Choose another answer on the card.", 409, { code: "ERR_REVISION_MISMATCH" });
    if (!drawnFiles(projectId, blocks)) throw fail("The production contract has no exception for these files: a rule refused them that is not about shapes or labels drawn in code, or they cannot be named one by one.", 400);
    const byRule = new Map();
    for (const b of blocks) byRule.set(b.ruleId, [...new Set([...(byRule.get(b.ruleId) || []), b.file])]);
    const made = [];
    try {
      for (const [ruleId, files] of byRule) {
        const own = arr(rev.contract.rules.find((r) => r.id === ruleId)?.exceptions).some((e) => e.predicateId === "registered_vector_or_hud");
        made.push(issueGrant({ projectId, ruleId: own ? ruleId : "MTH-05", predicateId: "registered_vector_or_hud", scope: { paths: files }, evidence: { rules: [ruleId] }, reason, userInitiated }));
      }
    } catch (e) {
      for (const g of made) revokeGrant(g.id, { userInitiated: true });
      throw e;
    }
    return made;
  }
  /**
   * v1.1.7, the user's click for whole HUD folders: the same exception, but the server alone writes down which rules it answers (the ones about
   * shapes and labels drawn in code). Without such a rule there is nothing to allow. The contract itself stays as it is.
   */
  function allowHudFolders({ projectId, paths, revision = null, reason = null, userInitiated = false }) {
    if (userInitiated !== true) throw fail("Only the user can allow this for a folder.", 403);
    const rev = contractRev(projectId);
    if (revision != null && rev?.revision !== revision) throw fail("The contract changed since you looked at it. Check it again.", 409, { code: "ERR_REVISION_MISMATCH" });
    const rules = hudRules(projectId);
    if (!rules.length) throw fail("The production contract has no rule about shapes or labels drawn in code, so there is nothing to allow for these folders.", 409, { code: "no_drawn_rule" });
    return issueGrant({ projectId, ruleId: "MTH-05", predicateId: "registered_vector_or_hud", scope: { paths }, evidence: { rules }, reason, userInitiated });
  }
  const hudRules = (projectId) => { const rev = contractRev(projectId); return rev?.status === "approved" ? arr(rev.contract.rules).filter(drawnUnderMth05).map((r) => r.id) : []; };
  /**
   * v1.1.7: the HUD folders worth one button: at least two files in the same ui / hud / gui / interface folder were refused for shapes or
   * labels drawn in code, and no exception answers them yet. refused: what a finished job could not deliver, [{ ruleId, file }]. A lone HUD file
   * outside such a folder never gets a folder here; it stays with "Allow These Exact Files". -> [{ path: "game/scripts/ui/**", files: 2 }]
   */
  function hudFolders(projectId, refused = []) {
    const rules = hudRules(projectId);
    if (!rules.length) return [];
    const { contract } = contractRev(projectId);
    const grants = evaluateGrants(projectId);
    const answered = (h) => waiverFor({ contract, rule: contract.rules.find((r) => r.id === h.ruleId), file: h.file, grants });
    const folders = new Map();
    for (const h of [...(debtRows(projectId)?.rows || []).map(({ row }) => row), ...arr(refused)]) {
      if (h.key === LIMIT_KEY || !h.file || !rules.includes(h.ruleId) || answered(h)) continue;
      const parts = String(h.file).replace(/\\/g, "/").split("/");
      const at = parts.slice(0, -1).findIndex((x) => HUD_FOLDER_RE.test(x));
      if (at < 0) continue;
      const glob = `${parts.slice(0, at + 1).join("/")}/**`;
      if (!validateGlob(glob).ok) continue;
      folders.set(glob, (folders.get(glob) || new Set()).add(h.file.toLowerCase()));
    }
    return [...folders].filter(([, files]) => files.size > 1).map(([p, files]) => ({ path: p, files: files.size })).sort((a, b) => b.files - a.files).slice(0, 3);
  }
  /** Take a grant back. A gate that was only open because of it closes at once. */
  function revokeGrant(grantId, { userInitiated = false } = {}) {
    const g = need().getGrant(grantId);
    if (!g) throw fail("unknown exception", 404);
    if (g.grantedBy === "user_click" && userInitiated !== true) throw fail("Only the user can take this exception back.", 403);
    const done = db().revokeGrant(grantId);
    relock(g.projectId);
    return done;
  }
  /** Take back what the user's click just allowed. Whatever goes wrong, the answer is the truth: -> the ids that are still in force. */
  function takeBack(ids) {
    return arr(ids).filter((id) => {
      try { revokeGrant(id, { userInitiated: true }); } catch { /* the saved row below decides */ }
      try { const g = need().getGrant(id); return Boolean(g && !g.revokedAt); } catch { return true; }
    });
  }
  /** Something happened that ends grants (EXPIRY_EVENTS). */
  function expireOn(projectId, event, { pillarId = null, keep = [] } = {}) {
    if (!EXPIRY_EVENTS.includes(event)) return 0;
    let n = 0;
    for (const g of db().listGrants(projectId))
      if (!g.revokedAt && !keep.includes(g.id) && g.expiresOn.includes(event) && (!pillarId || !g.scope?.pillarId || g.scope.pillarId === pillarId) && db().revokeGrant(g.id))
        n++;
    return n;
  }
  const acceptGrant = (projectId, pillarId) => evaluateGrants(projectId, { pillarId }).find((g) => g.scope?.pillarId === pillarId && ["user_continue_unproven", "user_override_unproven"].includes(g.predicateId) && ["MTH-04", "MTH-08"].includes(g.ruleId)) || null;
  function relock(projectId) {
    const rev = contractRev(projectId);
    if (!rev) return;
    for (const p of arr(rev.contract.pillars)) {
      const g = gateRow(projectId, p.id, rev);
      if (g.state === "open_accepted_unproven" && !acceptGrant(projectId, p.id))
        saveDetails(projectId, p.id, rev, {}, { state: "locked" });
    }
  }

  // ==== Contract — draft, the user's approval, export ====
  /** Save a contract draft. It changes nothing until the user approves it. */
  function saveDraft({ projectId, contract, inputs = null }) {
    const s = need();
    if (!store.getProject(projectId)) throw fail("unknown project", 404);
    return s.transaction(() => {
      const revision = s.nextRevision(projectId);
      const full = canonicalContract(contract, { revision });
      const v = validateContract(full);
      if (!v.ok)
        throw fail(`The production contract is not valid: ${v.errors.slice(0, 5).join("; ")}`, 400, { errors: v.errors });
      const rejected = rejectedIn(projectId, full); if (rejected.length) throw fail(`These methods were already rejected here: ${rejected.join(", ")}`, 409, { errors: rejected });
      return s.addRevision({ projectId, revision, status: full.status === "unresolved" ? "unresolved" : "draft", inputHash: hashInputs(inputs), contractHash: hashContract(full), contractJson: serializeContract(full) });
    });
  }
  const rejectedMethods = (projectId, pillarId) => arr(db()?.getGate(projectId, pillarId)?.details?.rejectedMethods);
  const rejectedIn = (projectId, contract) => arr(contract.pillars).filter((p) => p.methodId && rejectedMethods(projectId, p.id).includes(p.methodId)).map((p) => p.methodId);
  /** The user approved this revision: it becomes the policy, every gate closes, every older grant ends, the files are written. */
  function approve({ projectId, revision, contractHash = null, approvedBy = "user", userInitiated = false }) {
    if (userInitiated !== true) throw fail("Only the user can approve a production contract.", 403);
    const s = need();
    const row = s.getRevision(projectId, revision);
    if (!row) throw fail("unknown contract revision", 404);
    if (row.status === "superseded") throw fail("This revision was replaced by a newer one.");
    if (contractHash && contractHash !== row.contractHash)
      throw fail("The contract changed since you looked at it. Check it again.", 409, { code: "ERR_REVISION_MISMATCH" });
    if (hashContract(row.contract) !== row.contractHash)
      throw fail("The saved contract does not match its own hash, so it cannot be approved.");
    const rejected = rejectedIn(projectId, row.contract);
    if (rejected.length) throw fail(`These methods were already rejected here: ${rejected.join(", ")}`);
    if (row.status !== "approved") s.transaction(() => {
      s.approveRevision(projectId, revision, approvedBy);
      for (const p of row.contract.pillars)
        placeGate(projectId, p.id, revision);
      s.dropGatesExcept(projectId, row.contract.pillars.map((p) => p.id));
      for (const r of row.contract.rules) for (const x of r.exceptions) { // what the blueprint itself allows, inside its own named scope
        const named = isObj(x.scope) && !x.scope.kind;
        if (named && x.grantedBy === "blueprint_approval") s.addGrant({ projectId, revision, ruleId: r.id, exceptionId: x.id, predicateId: x.predicateId, grantedBy: x.grantedBy, scope: x.scope, expiresOn: [].concat(x.expires), ceiling: x.ceiling, recordedAs: x.recordedAs, reason: "approved with the contract" });
      }
    });
    exportContract(projectId);
    return s.getRevision(projectId, revision);
  }
  // ==== The art checklist — changed in place by the user's click, with everything that was proven (MTH-15) ====
  /** All of a contract but its checklist. Two revisions that agree here ask for the same work, by the same rules. */
  const rulesOf = ({ revision: _r, obligations, retiredArt: _a, ...rest }) => serializeContract({ ...rest, obligations: arr(obligations).filter((o) => o?.id !== ART_CHECKLIST_ID) });
  const sameRules = (projectId, revision, rev) => { if (revision === rev.revision) return true; const old = Number.isInteger(revision) ? db().getRevision(projectId, revision) : null; return Boolean(old?.approvedAt) && rulesOf(old.contract) === rulesOf(rev.contract); };
  const artFilesOf = (contract) => arr(arr(contract.obligations).find((o) => o.id === ART_CHECKLIST_ID)?.files);
  /** Is a Studio job of this project working? What cannot be read counts as yes. */
  function jobWorks(projectId) {
    try { return arr(store?.studioStore?.listJobs?.(projectId)).some((j) => WORKING_JOB.has(j.status)); } catch { return true; }
  }
  /** What tasks delivered, without the files that left the checklist: otherwise they would be reported as missing for ever. */
  function prunedDetails(details, contract, dropped) {
    if (!isObj(details?.delivered)) return details;
    const gone = new Set(dropped.map((f) => f.toLowerCase()));
    const wanted = new Set(arr(contract.obligations).flatMap((o) => arr(o.files)).map((f) => f.toLowerCase()));
    const delivered = {};
    for (const [id, d] of Object.entries(details.delivered)) {
      const files = arr(d?.files).filter((f) => { const low = String(f).replace(/\\/g, "/").toLowerCase(); return wanted.has(low) || (!gone.has(low) && !isRetired(f, contract.retiredArt)); });
      if (files.length) delivered[id] = { ...d, files };
    }
    return { ...details, delivered };
  }
  /**
   * The user's click on a checklist change: a new approved revision in which only existing_art_assets and retiredArt differ. Parts, rules and checks must be
   * the same byte for byte, so every gate row, proof budget, exception in force and used fix attempt goes along. It opens no gate and brings no ended
   * exception back. All rows are written in one step; the files follow. contract: the whole contract with its new checklist.
   * -> { changed, revision, contractHash, exported, warning }
   */
  function amendChecklist({ projectId, contract, expectedRevision, expectedContractHash, approvedBy = "user", source = null, userInitiated = false }) {
    if (userInitiated !== true) throw fail("Only the user can change the art checklist.", 403);
    const s = need();
    const rev = contractRev(projectId);
    if (!rev || rev.status !== "approved") throw fail("There is no approved production contract yet.", 409, { code: "contract_not_approved" });
    if (expectedRevision !== rev.revision || expectedContractHash !== rev.contractHash) throw fail("The contract changed since you looked at it. Check it again.", 409, { code: "ERR_REVISION_MISMATCH" });
    if (jobWorks(projectId)) throw fail("A Studio job of this project is still running. Change the checklist when it has ended.", 409, { code: "job_running" });
    if (drift(projectId, rev).stale) throw fail(`${EXPORT_FILES.methods} was edited outside Royal-Swarm. Approve the edit or restore the file first.`, 409, { code: "policy_export_drifted" });
    const next = canonicalContract(contract, { revision: rev.revision });
    if (rulesOf(next) !== rulesOf(rev.contract)) throw fail("This would change more than the art checklist, so it has to be approved as a new contract.", 409, { code: "not_checklist_only" });
    const rejected = rejectedIn(projectId, next); if (rejected.length) throw fail(`These methods were already rejected here: ${rejected.join(", ")}`, 409, { errors: rejected }); // also when nothing would change: "done" would say that this method is fine
    if (hashContract(next) === rev.contractHash) return { changed: false, revision: rev.revision, contractHash: rev.contractHash, exported: true, warning: null };
    const left = new Set(artFilesOf(next).map((f) => f.toLowerCase()));
    const dropped = artFilesOf(rev.contract).filter((f) => !left.has(f.toLowerCase()));
    const fresh = s.transaction(() => {
      const gates = arr(rev.contract.pillars).map((p) => gateRow(projectId, p.id, rev));
      const inForce = s.listGrants(projectId).filter((g) => alive(g, rev)).map((g) => g.id);
      const draft = saveDraft({ projectId, contract: next, inputs: { checklistOnly: true, source, basedOn: rev.contractHash } });
      s.approveRevision(projectId, draft.revision, approvedBy);
      for (const g of gates) placeGate(projectId, g.pillarId, draft.revision, { ...g, details: prunedDetails(g.details, next, dropped) });
      s.moveToRevision(projectId, rev.revision, draft.revision, inForce);
      return s.getRevision(projectId, draft.revision);
    });
    let warning = null;
    try { exportContract(projectId); } catch (e) { warning = oneLine(e?.message || e, 300); }
    return { changed: true, revision: fresh.revision, contractHash: fresh.contractHash, exported: !warning, warning };
  }
  function exportContract(projectId) {
    const rev = contractRev(projectId);
    const dir = projectDir(projectId);
    if (!dir || rev?.status !== "approved") return [];
    try {
      return writeExports(dir, rev.contract);
    } catch (e) {
      throw fail(`The contract is approved, but its files could not be written: ${oneLine(e?.message || e, 200)}`, 500);
    }
  }

  // ==== State — what is open, stale or still waiting ====
  const pillarOpen = (g) => OPEN.has(g.state) && (g.state === "open_accepted_unproven" ? true : !arr(g.details?.debt).length);
  /** Everything the gate knows about a project, or null for a legacy one. */
  function status(projectId) {
    const rev = contractRev(projectId);
    if (!rev) return null;
    relock(projectId);
    const d = drift(projectId, rev);
    const pillars = arr(rev.contract.pillars).map((p) => {
      const g = gateRow(projectId, p.id, rev);
      const used = g.details?.proof || {};
      return { id: p.id, title: p.title, methodId: p.methodId || null, state: g.state, open: pillarOpen(g), verdict: g.verdict, message: g.details?.message || null, basis: g.details?.basis || null, awaitingApproval: g.state !== "open_proven" && g.details?.awaitingApproval === true, captureHash: g.details?.captureHash || null, checkedAt: g.details?.checkedAt || null, needs: g.details?.needs || null, awaits: g.details?.awaits || null, reviewer: g.details?.reviewer || null, debt: arr(g.details?.debt), rejectedMethods: arr(g.details?.rejectedMethods), pivots: db().pivots(projectId, p.id), reviewRequired: g.details?.reviewRequired === true, proof: { launches: used.launches || 0, newAssets: arr(used.newAssets).length, ...budgetOf(p, g) } };
    });
    const approved = rev.status === "approved";
    const resolved = rev.contract.status === "resolved";
    return { revision: rev.revision, approved, resolved, stale: d.stale, staleReason: d.reason, open: approved && resolved && !d.stale && pillars.length > 0 && pillars.every((p) => p.open), pillars, grants: evaluateGrants(projectId), contract: rev.contract, contractHash: rev.contractHash };
  }
  const isOpen = (projectId) => {
    const s = status(projectId);
    return !s || s.open;
  };

  // ==== Proof budget — bee starts count before they happen, new assets before they are taken over ====
  /**
   * The limits of a pillar's proof. The contract names them; the user may change them in place (amendProofBudget). That
   * change lives in the gate's own details, so a new contract revision ends it, and switchMethod() carries it along with
   * the rest of a part that stays proven. Its revision is a note, never a reason to drop it.
   */
  function budgetOf(pillar, gate = null) {
    const cap = (v, dflt, max) => (Number.isInteger(v) && v >= 0 ? Math.min(v, max) : dflt);
    const contractDefault = { maxLaunches: cap(pillar?.proof?.maxLaunches, PROOF_LIMITS.defaultLaunches, PROOF_LIMITS.maxLaunches), maxNewAssets: cap(pillar?.proof?.maxNewAssets, PROOF_LIMITS.defaultNewAssets, PROOF_LIMITS.maxNewAssets) };
    const own = isObj(gate?.details?.proofBudget) ? gate.details.proofBudget : {};
    const maxLaunches = cap(own.maxLaunches, contractDefault.maxLaunches, PROOF_LIMITS.maxLaunches);
    const maxNewAssets = cap(own.maxNewAssets, contractDefault.maxNewAssets, PROOF_LIMITS.maxNewAssets);
    return { maxLaunches, maxNewAssets, contractDefault, raisedByUser: maxLaunches > contractDefault.maxLaunches || maxNewAssets > contractDefault.maxNewAssets };
  }
  /**
   * The user changes the proof limits of one part in place (ACT-03). Only this one note is written: the contract, its
   * exported files, the gate state, the verdict, the exceptions and the used counts stay exactly as they are.
   */
  function amendProofBudget({ projectId, pillarId, revision, maxLaunches, maxNewAssets, userInitiated = false }) {
    if (userInitiated !== true) throw fail("Only the user can change a proof budget.", 403);
    const rev = contractRev(projectId);
    if (!rev || rev.status !== "approved") throw fail("There is no approved production contract yet.");
    if (revision !== rev.revision)
      throw fail("The contract changed since you looked at it. Check it again.", 409, { code: "ERR_REVISION_MISMATCH" });
    const p = pillarOf(rev, pillarId);
    if (!p) throw fail("unknown pillar", 404);
    if (drift(projectId, rev).stale)
      throw fail(`${EXPORT_FILES.methods} was edited outside Royal-Swarm. Approve the edit or restore the file first.`);
    const used = gateRow(projectId, pillarId, rev).details?.proof || {};
    for (const [n, max, spent, what] of [[maxLaunches, PROOF_LIMITS.maxLaunches, used.launches || 0, "launches"], [maxNewAssets, PROOF_LIMITS.maxNewAssets, arr(used.newAssets).length, "art files"]]) {
      if (!Number.isInteger(n) || n < 0) throw fail(`The number of ${what} must be a whole number.`, 400);
      if (n > max) throw fail(`A proof may use at most ${max} ${what}.`, 400);
      if (n < spent) throw fail(`This proof already used ${spent} ${what}, so the limit cannot be lower.`);
    }
    saveDetails(projectId, pillarId, rev, { proofBudget: { maxLaunches, maxNewAssets, revision: rev.revision, at: now() } });
    settleAssets(projectId, rev); // MTH-13: a debt about this very budget ends here when its files fit now
    return budgetOf(p, gateRow(projectId, pillarId, rev));
  }
  /** Take one launch of a pillar's proof budget before the bee starts. -> { ok, refund() } | { ok: false, reason } */
  function reserveProofLaunch(projectId, pillarId) {
    const rev = contractRev(projectId);
    const p = pillarOf(rev, pillarId);
    if (!p) return { ok: false, reason: "This proof job names no pillar of the contract." };
    const gate = gateRow(projectId, pillarId, rev);
    const { maxLaunches } = budgetOf(p, gate);
    const used = gate.details?.proof || {};
    if ((used.launches || 0) >= maxLaunches) return { ok: false, code: "proof_budget_spent", reason: `The proof of "${oneLine(p.title, 80)}" has used all of its ${maxLaunches} bee starts. Look at the result, then choose another method or go on yourself.` };
    const add = (n) => {
      const r = contractRev(projectId);
      if (r?.revision !== rev.revision) return;
      const cur = gateRow(projectId, pillarId, r).details?.proof || {};
      saveDetails(projectId, pillarId, r, { proof: { ...cur, launches: Math.max(0, (cur.launches || 0) + n) } });
    };
    add(1);
    // A launch may be given back once. A second refund for the same start would hand out a free one.
    let back = false;
    return { ok: true, refund() {
      if (!back) {
        back = true;
        add(-1);
      }
    } };
  }
  /** Count the new asset files of a proof job. Over the limit nothing is recorded: the caller must not take the work over. */
  function noteProofAssets(projectId, pillarId, files, { record = true } = {}) {
    const rev = contractRev(projectId);
    const p = pillarOf(rev, pillarId);
    if (!p) return { ok: false, reason: "This proof job names no pillar of the contract." };
    const fresh = arr(files).filter(isAssetFile).map((f) => String(f).replace(/\\/g, "/"));
    if (!fresh.length) return { ok: true, count: 0 };
    const gate = gateRow(projectId, pillarId, rev);
    const cur = gate.details?.proof || {};
    const all = [...new Set([...arr(cur.newAssets), ...fresh])];
    const { maxNewAssets } = budgetOf(p, gate);
    const ok = all.length <= maxNewAssets;
    if (record && ok) saveDetails(projectId, pillarId, rev, { proof: { ...cur, newAssets: all } });
    return ok ? { ok, count: all.length } : { ok, count: all.length, reason: `A proof may add at most ${maxNewAssets} new asset files, and this would make ${all.length}. Prove the hardest case with fewer files.` };
  }

  // ==== Admission — the one question every automated start asks (MTH-04) ====
  const readOnlyItem = (x) => x?.readOnly === true || (READ_TYPES.has(x?.taskType) && x?.readOnly !== false) || x?.role === "scout";
  /** MTH-11: is there an ended job whose leftover files nobody has checked yet? What cannot be read counts as yes. */
  function leftUnchecked(projectId) {
    try { return arr(store?.studioStore?.jobsWithUncheckedFiles?.(projectId)).length > 0; } catch { return true; }
  }
  /** docs: the exact files the user approved (server code fills them in), paths: what the task may write. Every one must be a human document of docs/production. */
  function docsOnly(projectId, docs, paths) {
    const files = arr(docs); const root = projectDir(projectId);
    if (!files.length || !arr(paths).length || !files.every((f) => isProductionDoc(f, root))) return false;
    const may = new Set(files.map((f) => f.toLowerCase()));
    return paths.every((p) => may.has(String(p).toLowerCase()));
  }
  /** Do these folders lie completely inside a user's path exception for unproven work? */
  function coveredByUser(projectId, paths) {
    const list = arr(paths).map((p) => String(p || "").replace(/\\/g, "/").replace(/\/\*\*?$/, "").replace(/\/+$/, "")).filter(Boolean);
    if (!list.length || list.length !== arr(paths).length) return null;
    const grants = evaluateGrants(projectId).filter((g) => g.grantedBy === "user_click" && arr(g.scope?.paths).length && (g.predicateId === "user_approved_greybox" || (["MTH-04", "MTH-08"].includes(g.ruleId) && ["user_continue_unproven", "user_override_unproven"].includes(g.predicateId))));
    // a glob that covers a folder covers it with everything inside: the folder itself and any file below it must match
    return grants.find((g) => list.every((p) => g.scope.paths.some((s) => matchesGlob(p, s.replace(/\/\*\*$/, "")) && matchesGlob(`${p}/x/y.z`, s)))) || null;
  }

  /**
   * May this automated work start? The single decision for Studio jobs, Start Work, /batch, saved workflows, the Queen's bees,
   * Honey Climb and Ever-Buzz.
   *  request: { projectId, kind, manual, items: [{ taskType, readOnly, role, owns, paths }], paths, proof: { pillarId }, repair, docs, discovery, method }
   *  -> { ok: true, mode: "legacy" | "manual" | "open" | "read_only" | "proof" | "exception" | "repair" | "docs", ... }
   * repair (v1.1.7): the wish to settle open findings. It only helps when every closed part is proven and nothing but findings closes it, and
   * then only for exactly the files of those findings (files), and paths must name them. A list = the files the server gave this job: one whose
   * findings are settled meanwhile is not among them any more.
   *   | { ok: false, code, reason, pillars }
   */
  function admit(request = {}) {
    const { projectId = null, kind = "work", manual = false, items = null, paths = null, proof = null, repair = null, docs = null, discovery = false } = request;
    let rev = null;
    try { if (!projectId || !db()?.hasContract(projectId)) return { ok: true, legacy: true, mode: "legacy" }; rev = contractRev(projectId); } catch (e) { return { ok: false, code: "gate_unreadable", reason: `The production contract could not be read (${oneLine(e?.message || e, 120)}), so nothing automatic starts.`, pillars: [] }; }
    if (manual === true) return { ok: true, legacy: false, mode: "manual" };
    if (!rev)
      return { ok: false, code: "contract_not_approved", reason: "This project has a production contract, but no revision of it is in force. Approve one first.", pillars: [] };
    const s = status(projectId);
    const reads = discovery === true || (arr(items).length > 0 && items.every(readOnlyItem));
    // MTH-11: what an ended job left in the folder is not known yet, so nobody writes on top of it
    if (!reads && leftUnchecked(projectId)) return { ok: false, legacy: false, code: "left_unchecked", reason: "The files that an ended Studio job left in the project folder are still being checked against the production contract. Try again in a moment.", kind, revision: s.revision, pillars: [] };
    if (s.open) return { ok: true, legacy: false, mode: "open", revision: s.revision };
    if (reads)
      return { ok: true, legacy: false, mode: "read_only", revision: s.revision };
    const closed = s.pillars.filter((p) => !p.open);
    const names = closed.slice(0, 4).map((p) => `"${oneLine(p.title, 60)}"`).join(", ");
    const no = (code, reason) => ({ ok: false, legacy: false, code, reason, kind, revision: s.revision, pillars: closed.map((p) => p.id) });
    // before any writable way in: a proof or a freed folder needs a contract that is approved, decided and unchanged
    if (s.stale) return no(s.staleReason, `${EXPORT_FILES.methods} was edited outside Royal-Swarm. The approved contract still counts; approve the edit as a new revision or restore the file before more work starts.`);
    if (!s.approved) return no("contract_not_approved", "The production contract is not approved yet, so only research may run.");
    if (!s.resolved) return no("contract_unresolved", "The production contract still has undecided methods, so only research may run.");
    // the user approved exactly these documents for a task of its own. They are no game work, so an open proof does not hold them back
    if (docsOnly(projectId, docs, paths)) return { ok: true, legacy: false, mode: "docs", files: [...docs], revision: s.revision };
    if (proof?.pillarId) {
      const p = s.pillars.find((x) => x.id === proof.pillarId);
      if (!p)
        return no("unknown_pillar", `The contract has no pillar "${oneLine(proof.pillarId, 60)}". It has: ${s.pillars.map((x) => x.id).join(", ")}.`);
      if (p.reviewRequired) return no("target_or_budget_review_required", `"${oneLine(p.title, 80)}" changed its method ${MAX_PIVOTS} times. Decide about the goal or the effort first.`);
      const method = request.method || p.methodId;
      if (method && p.rejectedMethods.includes(method)) return no("method_rejected", `The method "${oneLine(method, 60)}" already failed for "${oneLine(p.title, 80)}". Approve a contract with another method first.`);
      if (!proof.reserved && p.proof.launches >= p.proof.maxLaunches)
        return no("proof_budget_spent", `The proof of "${oneLine(p.title, 80)}" has used all of its ${p.proof.maxLaunches} bee starts.`);
      return { ok: true, legacy: false, mode: "proof", pillarId: p.id, revision: s.revision };
    }
    const g = coveredByUser(projectId, paths || arr(items).flatMap((x) => (arr(x?.paths).length ? x.paths : arr(x?.owns).length ? x.owns : [""])));
    if (g)
      return { ok: true, legacy: false, mode: "exception", grantId: g.id, ceiling: g.ceiling, revision: s.revision };
    const debts = [...new Map(closed.flatMap((p) => p.debt).map((d) => [d.key, d])).values()].sort((a, b) => (a.tier === "block" ? 0 : 1) - (b.tier === "block" ? 0 : 1));
    const found = debts.length ? `Open findings: ${describeHits(debts, 4)}. ` : "";
    if (closed.every((p) => p.state === "open_proven")) { // the proof counts: only findings hold it back
      const files = repairFilesOf(projectId, s);
      const mine = Array.isArray(repair) ? new Set(repair.map((f) => String(f).toLowerCase())) : null;
      const may = new Set(repairFilesOf(projectId, s, Infinity).map((f) => f.toLowerCase()).filter((f) => !mine || mine.has(f))); // still open, and given to this job
      if (repair && files.length && arr(paths).length > 0 && arr(paths).every((p) => may.has(String(p).toLowerCase()))) return { ok: true, legacy: false, mode: "repair", files, revision: s.revision };
      return no("gate_locked", `The proof of ${names} counts, but the gate is closed. ${found}Until that is settled only research, the proof job itself and a repair of ${files.length ? "exactly these files" : "nothing else"} may run.`);
    }
    if (closed.every((p) => p.awaitingApproval)) return no("gate_locked", `The proof of ${names} passed and waits for your approval. Until then only research and the proof job itself may run.`);
    return no("gate_locked", `Not proven yet: ${names}. ${found}Until then only research and the proof job itself may run.`);
  }

  /** The files of the findings that alone hold back proven parts, clear ones first, never more than a job can be told by name (max). [] = something else closes the gate. */
  function repairFilesOf(projectId, s, max = MAX_DRAWN_FILES) {
    const root = projectDir(projectId);
    const closed = arr(s?.pillars).filter((p) => !p.open);
    if (!closed.length || !s.approved || !s.resolved || s.stale || closed.some((p) => p.state !== "open_proven")) return [];
    const debts = closed.flatMap((p) => p.debt);
    const files = [...debts.filter((d) => d.tier === "block"), ...debts.filter((d) => d.tier !== "block")].flatMap(filesOf);
    return [...new Map(files.filter((f) => f && !isServerContractFile(f, root)).map((f) => [f.toLowerCase(), f])).values()].slice(0, max);
  }
  const repairFiles = (projectId, max) => repairFilesOf(projectId, status(projectId), max);

  // ==== Debts and deliveries — findings stay until the file is settled (MTH-05) ====
  /** The files a debt is about. */
  const filesOf = (d) => (d.key === LIMIT_KEY ? restOf(d) : arr(d.files).length ? d.files : [d.file]);
  /** MTH-13: too many new asset files is about the proof budget. No detector knows it, so no look at a file ever settles it. */
  const isAssetDebt = (d) => /^MTH-04\|.*\|assets$/.test(String(d?.key));
  /** Only "there is no such file" means deleted. A file that is locked or forbidden (EACCES, EPERM, EBUSY) is still there. */
  const isGone = (abs) => { try { fs.statSync(abs); return false; } catch (e) { return e?.code === "ENOENT" || e?.code === "ENOTDIR"; } };
  /**
   * MTH-13: count the files of that debt again. It ends when those that are still there fit the budget, and then they count as used. A row from
   * before v1.1.7 names no list: it ends when its file is gone, or when the user raised the budget after it was made.
   */
  function settleAssets(projectId, rev) {
    const root = projectDir(projectId);
    if (!root || isGone(root)) return; // an absent folder says nothing about its files
    for (const p of arr(rev.contract.pillars)) {
      const gate = gateRow(projectId, p.id, rev); const debt = arr(gate.details?.debt); const row = debt.find(isAssetDebt);
      if (!row) continue;
      const left = filesOf(row).filter((f) => f && !isGone(path.join(root, f)));
      const proof = gate.details?.proof || {}; const all = [...new Set([...arr(proof.newAssets), ...left])]; const budget = budgetOf(p, gate);
      const over = arr(row.files).length ? left.length > 0 && all.length > budget.maxNewAssets : left.length > 0 && !(budget.raisedByUser && (gate.details?.proofBudget?.at || 0) >= (row.at || 0));
      if (!over) saveDetails(projectId, p.id, rev, { debt: debt.filter((d) => d !== row), ...(left.length ? { proof: { ...proof, newAssets: all } } : {}) });
      else if (arr(row.files).length && left.length !== row.files.length) saveDetails(projectId, p.id, rev, { debt: debt.map((d) => (d === row ? { ...row, files: left, file: left[0] } : d)) });
    }
  }
  /** Every open debt with its part, as a repair job keeps it: its own branch may settle a finding that still stands in the project. */
  const debtRows = (projectId) => { const s = status(projectId); return s ? { revision: s.revision, rows: s.pillars.flatMap((p) => p.debt.map((row) => ({ pillarId: p.id, row }))) } : null; };
  /** Put these debts back with their old measure, then look at the files in root: what is really fixed there is settled at once. */
  function reopenDebt(projectId, saved, root) {
    const rev = contractRev(projectId);
    if (!rev || rev.status !== "approved") return;
    if (sameRules(projectId, saved?.revision, rev)) for (const p of arr(rev.contract.pillars)) {
      const cur = arr(gateRow(projectId, p.id, rev).details?.debt); const list = new Map(cur.map((d) => [d.key, d]));
      for (const { pillarId, row } of arr(saved.rows)) if (pillarId === p.id) list.set(row.key, row.key === LIMIT_KEY && list.has(row.key) ? { ...list.get(row.key), rest: [...new Set([...restOf(list.get(row.key)), ...restOf(row)])] } : list.get(row.key) || row);
      if (list.size && JSON.stringify([...list.values()]) !== JSON.stringify(cur)) saveDetails(projectId, p.id, rev, { debt: [...list.values()] });
    }
    refreshDebt(projectId, root);
  }
  /**
   * Remember what the detectors found, on the pillar of the rule (or on every pillar). Checked files without a hit are cleared, but never one
   * that a limit kept from being looked at completely (LIMIT_KEY): those stay open, by name, until a later check has seen each of them.
   */
  function noteDebt(projectId, hits, { checked = [], jobId = null } = {}) {
    const rev = contractRev(projectId);
    if (!rev) return;
    const low = (f) => String(f).replace(/\\/g, "/").toLowerCase();
    const missed = arr(hits).filter((h) => h.key === LIMIT_KEY).flatMap((h) => h.rest);
    const unseen = new Set(missed.map(low));
    const clean = new Set(arr(checked).map(low).filter((f) => !unseen.has(f)));
    for (const p of arr(rev.contract.pillars)) {
      const mine = arr(hits).filter((h) => h.key !== LIMIT_KEY && (!h.pillarId || h.pillarId === p.id));
      const cur = arr(gateRow(projectId, p.id, rev).details?.debt);
      const limit = cur.find((d) => d.key === LIMIT_KEY);
      const next = new Map(cur.filter((d) => d !== limit && (isAssetDebt(d) || !clean.has(low(d.file)))).map((d) => [d.key, d]));
      const rest = new Map([...(limit ? restOf(limit) : []), ...missed].filter((f) => !clean.has(low(f))).map((f) => [low(f), f]));
      for (const h of mine) {
        // MTH-09: what was old when the debt was made stays the measure for as long as the debt is open. A row without a list is strict.
        const old = cur.find((d) => d.key === h.key);
        if (h.outside && old && !old.outside) continue; // MTH-10: a finding of a job itself is never made weaker
        const outside = h.outside === true || (old?.outside === true && !jobId); // a mere second look does not say who made it
        const allowed = old ? old.allowed : arr(h.allowed).length && h.allowed.length <= MAX_ALLOWED ? h.allowed : undefined;
        next.set(h.key, { key: h.key, ruleId: h.ruleId, tier: outside ? "flag" : h.tier, file: h.file, line: h.line ?? null, detail: h.detail, jobId: jobId ?? old?.jobId ?? null, at: now(), ...(allowed ? { allowed } : {}), ...(outside ? { outside } : {}), ...(arr(h.files).length ? { files: [...new Set([...arr(old?.files), ...h.files])] } : {}) });
      }
      const unclear = [...next.values()].filter((d) => d.tier !== "block");
      for (const d of unclear.slice(0, Math.max(0, unclear.length - MAX_DEBT))) { next.delete(d.key); rest.set(low(d.file), d.file); }
      const { pillarId: _p, detector: _d, ...open } = rest.size ? limitHit([...rest.values()]) : {};
      const list = [...next.values(), ...(rest.size ? [{ ...open, jobId: limit?.jobId ?? jobId, at: limit?.at ?? now() }] : [])];
      if (JSON.stringify(list) !== JSON.stringify(cur)) saveDetails(projectId, p.id, rev, { debt: list });
    }
  }
  /** The files a limit left open. A row from before v1.1.6 only names the first one. */
  const restOf = (d) => (arr(d.rest).length ? d.rest : [d.file]);
  /** MTH-09: every open debt with the findings it counts as old (null = none): hit key -> ids. Two rows of one key: the strict one counts. */
  function allowedOf(projectId, rev) {
    const out = new Map();
    for (const p of arr(rev.contract.pillars))
      for (const d of arr(gateRow(projectId, p.id, rev).details?.debt))
        out.set(d.key, arr(d.allowed).length && out.get(d.key) !== null ? d.allowed : null);
    // MTH-14: a file no limit let anybody look at has no measure. Until it was looked at once, nothing in it counts as old
    const texts = arr(rev.contract.rules).filter((r) => TEXT_DETECTORS.includes(r.detector?.id));
    for (const p of arr(rev.contract.pillars))
      for (const d of arr(gateRow(projectId, p.id, rev).details?.debt).filter((x) => x.key === LIMIT_KEY))
        for (const f of restOf(d)) for (const r of texts) { const key = `${r.id}|${String(f).replace(/\\/g, "/").toLowerCase()}`; if (!out.has(key)) out.set(key, null); }
    return out;
  }
  /**
   * Run the contract's detectors over changed files, with the grants that are alive now. null = a legacy project.
   * readBefore(rel) (v1.1.6, MTH-09): the file when the job began, so only what the job added counts. An open debt keeps its own measure.
   */
  function checkFiles(projectId, root, files, { readBefore = null } = {}) {
    const rev = contractRev(projectId);
    if (!rev || rev.status !== "approved") return null;
    return runDetectors({ contract: rev.contract, root, files, grants: evaluateGrants(projectId), readBefore, allowed: allowedOf(projectId, rev) });
  }
  /** Look at every file with an open debt again: fixed, excused or deleted ones are settled. */
  function refreshDebt(projectId, root) {
    const rev = contractRev(projectId);
    if (!rev || rev.status !== "approved") return [];
    const files = [...new Set(arr(rev.contract.pillars).flatMap((p) => arr(gateRow(projectId, p.id, rev).details?.debt).flatMap(filesOf)))];
    if (files.length) noteDebt(projectId, runDetectors({ contract: rev.contract, root, files, grants: evaluateGrants(projectId), ownFiles: ownFiles(projectId, root), allowed: allowedOf(projectId, rev) }).hits, { checked: files });
    settleAssets(projectId, rev);
    return files;
  }
  /** A finished task said it delivers an obligation. Only the files that really changed are recorded; whether they are final is checked every time. */
  function noteDelivery(projectId, obligationId, { files = [], taskId = null } = {}) {
    const rev = contractRev(projectId);
    const o = arr(rev?.contract?.obligations).find((x) => x.id === obligationId);
    if (!o) return false;
    const cur = gateRow(projectId, o.pillarId, rev).details?.delivered || {};
    const declared = arr(o.files);
    const got = declared.length ? declared : arr(files).filter(isAssetFile);
    if (!got.length || !arr(files).length) return false;
    saveDetails(projectId, o.pillarId, rev, { delivered: { ...cur, [obligationId]: { files: got.slice(0, 200), taskId, at: now() } } });
    return true;
  }
  function obligations(projectId, root, pillarId = null) {
    const rev = contractRev(projectId);
    if (!rev) return [];
    const delivered = Object.assign({}, ...arr(rev.contract.pillars).map((p) => gateRow(projectId, p.id, rev).details?.delivered || {}));
    return auditObligations({ contract: rev.contract, root, delivered, pillarId });
  }

  // ==== Proof — record, approve, go on without it, or change the method ====
  /** Hash of what the proof picture shows and how it was taken. Another capture recipe makes older evidence outdated. */
  const recipeHash = (pillar) => hashInputs({ capture: pillar?.proof?.capture || null, check: pillar?.proof?.check || null, persistence: pillar?.proof?.persistence || null, hasMotion: pillar?.hasMotion === true, references: arr(pillar?.references), observables: arr(pillar?.observables), methodId: pillar?.methodId || null });

  /**
   * Judge one pillar and store the result. facts come from server code only:
   *  { root, integrationHash, capture: { ok, hash, blank, revision, integrationHash, recipeHash, cancelled, source: "server" | "user" }, output: { ok },
   *    critics, human: { methodFailure }, generatorBlocked, focusedFix: observableId, makers,
   *    evidenceId, findings, note: why there is no picture or review, needs / awaits: what the user can do about it, reviewer: "independent" | "same_maker" }
   * A first PASS or POLISH does not open the gate by itself: the user looks at it and approves it (approveProof).
   * A focused fix is counted only when the picture was valid, the reviewers agreed, no asset was missing, and the point is still open.
   */
  function recordVerdict(projectId, pillarId, facts = {}) {
    const rev = contractRev(projectId);
    const p = pillarOf(rev, pillarId);
    if (!p || rev.status !== "approved") throw fail("There is no approved contract with this pillar.");
    const root = facts.root || projectDir(projectId);
    const d = drift(projectId, rev);
    if (root) refreshDebt(projectId, root);
    const cap = facts.capture || null;
    const recipe = recipeHash(p);
    const user = cap?.source === "user";
    const visual = p.visual !== false;
    if (user && !evaluateGrants(projectId, { pillarId }).some((g) => g.predicateId === "user_supplied_capture")) throw fail("The user has to allow a picture of their own as proof first.", 403);
    const current = Boolean(cap) && (cap.revision ?? rev.revision) === rev.revision && (cap.recipeHash ?? recipe) === recipe && (cap.integrationHash ?? null) === (facts.integrationHash ?? null);
    const attempts = () => Object.fromEntries(db().listAttempts(projectId, pillarId, rev.revision).map((a) => [a.observableId, a.focusedFixes]));
    // the real assets are here, so the stand-ins the user allowed until now are over; anything still drawn in code counts again
    if (cap?.ok === true && root && obligations(projectId, root, pillarId).every((o) => !o.required || o.state === "final") && expireOn(projectId, "proof_gate", { pillarId })) refreshDebt(projectId, root);
    const active = evaluateGrants(projectId, { pillarId, captured: cap?.ok === true, serverCapture: cap?.source === "server", rung: facts.rung ?? null, makers: facts.makers ?? null });
    const ceilings = active.filter((g) => g.scope?.pillarId === pillarId || arr(g.scope?.obligationIds).some((id) => arr(rev.contract.obligations).some((o) => o.id === id && o.pillarId === pillarId)) || arr(g.scope?.paths).length).map((g) => ({ predicateId: g.predicateId, ceiling: g.ceiling }));
    const input = () => ({
      stale: d.stale, visual, output: facts.output || null, capture: cap ? { ok: cap.ok === true, blank: cap.blank === true, current, cancelled: cap.cancelled === true } : null,
      observables: p.observables, critics: facts.critics, human: facts.human || null, obligations: root ? obligations(projectId, root, pillarId) : arr(rev.contract.obligations).filter((o) => o.pillarId === pillarId), generatorBlocked: facts.generatorBlocked === true,
      blockingHits: arr(gateRow(projectId, pillarId, rev).details?.debt).filter((x) => x.tier === "block"), attempts: attempts(), ceilings,
    });
    let v = computeVerdict(input());
    let counted = false;
    const fix = facts.focusedFix;
    if (fix && ["IMPLEMENTATION_FIX"].includes(v.raw) && v.open.includes(fix)) { db().countFix(projectId, pillarId, fix, rev.revision, v.raw); counted = true; v = computeVerdict(input()); }
    if (facts.note && v.raw === "UNVERIFIED" && !d.stale) v = { ...v, message: oneLine(facts.note) };
    const grade = user ? "user_supplied" : cap?.ok === true || facts.output?.ok === true ? "captured" : "seat_reported";
    db().addEvidence({ projectId, revision: rev.revision, pillarId, captureHash: cap?.hash || null, recipeHash: recipe, integrationHash: facts.integrationHash || null, grade, payload: { kind: "verdict", reviewer: facts.reviewer || null, evidenceId: facts.evidenceId || null, findings: arr(facts.findings), verdict: v.verdict, raw: v.raw, basis: v.basis, message: v.message, open: v.open, cappedBy: v.cappedBy, critics: arr(facts.critics), focusedFix: fix || null, counted } });
    if (cap?.ok && !cap.cancelled) expireOn(projectId, "next_capture", { pillarId });
    expireOn(projectId, "review_end", { pillarId });
    const debt = arr(gateRow(projectId, pillarId, rev).details?.debt);
    const before = gateRow(projectId, pillarId, rev);
    const proven = ["PASS", "POLISH"].includes(v.verdict) && !debt.length;
    const approved = proven && Boolean(before.details?.approvedProof);
    const state = approved ? "open_proven" : before.state === "open_accepted_unproven" && acceptGrant(projectId, pillarId) ? "open_accepted_unproven" : "locked";
    saveDetails(projectId, pillarId, rev, { message: v.message, basis: v.basis, integrationHash: facts.integrationHash || null, captureHash: cap?.hash || null, checkedAt: now(), needs: facts.needs || null, awaits: facts.awaits || null, reviewer: facts.reviewer || null, awaitingApproval: proven && !approved, approvedProof: proven ? before.details?.approvedProof || null : null }, { state, verdict: v.verdict });
    if (proven) expireOn(projectId, "proof_gate", { pillarId });
    return { ...v, state, counted, awaitingApproval: proven && !approved };
  }

  /** The user looked at a passed proof and unlocks the rest of the work. captureHash: the picture they saw. */
  function approveProof({ projectId, pillarId, captureHash = null, userInitiated = false }) {
    if (userInitiated !== true) throw fail("Only the user can approve a proof.", 403);
    const rev = contractRev(projectId);
    if (!pillarOf(rev, pillarId)) throw fail("unknown pillar", 404);
    if (rev.status !== "approved" || rev.contract.status !== "resolved")
      throw fail("Approve a contract with a decided method first.");
    if (drift(projectId, rev).stale)
      throw fail(`${EXPORT_FILES.methods} was edited outside Royal-Swarm. Approve the edit or restore the file first.`);
    const g = gateRow(projectId, pillarId, rev);
    if (g.state === "open_proven") return { ok: true, repeated: true, state: g.state };
    if (!["PASS", "POLISH"].includes(g.verdict) || g.details?.awaitingApproval !== true) throw fail("There is no passed proof to approve yet.", 409, { code: "proof_not_passed" });
    if (arr(g.details?.debt).length)
      throw fail("There are still open findings on this part, so it cannot be approved yet.", 409, { code: "proof_not_passed" });
    if (captureHash && captureHash !== g.details?.captureHash) throw fail("There is a newer proof than the one you looked at. Check it again.", 409, { code: "ERR_REVISION_MISMATCH" });
    saveDetails(projectId, pillarId, rev, { awaitingApproval: false, approvedProof: { at: now(), captureHash: g.details?.captureHash || null } }, { state: "open_proven" });
    return { ok: true, repeated: false, state: "open_proven" };
  }

  /** The user goes on without proof. The gate opens as "accepted", which is never the same as proven. */
  function acceptUnproven({ projectId, pillarId, reason = null, userInitiated = false }) {
    const rev = contractRev(projectId);
    if (!pillarOf(rev, pillarId)) throw fail("unknown pillar", 404);
    if (rev.contract.status !== "resolved")
      throw fail("Choose a method first: an undecided contract cannot be accepted.");
    const g = issueGrant({ projectId, ruleId: "MTH-04", predicateId: "user_continue_unproven", scope: { pillarId }, reason, userInitiated });
    const cur = gateRow(projectId, pillarId, rev);
    saveDetails(projectId, pillarId, rev, { acceptedBy: "user", acceptedGrant: g.id }, { state: "open_accepted_unproven", verdict: ["PASS", "POLISH"].includes(cur.verdict) ? "UNVERIFIED" : cur.verdict || "UNVERIFIED" });
    return g;
  }

  /** Give up the current method of a pillar. After MAX_PIVOTS the user decides about the goal or the effort instead. */
  function pivot({ projectId, pillarId, userInitiated = false }) {
    const rev = contractRev(projectId);
    const p = pillarOf(rev, pillarId);
    if (!p) throw fail("unknown pillar", 404);
    const g = gateRow(projectId, pillarId, rev);
    if (userInitiated !== true && g.verdict !== "METHOD_FAILURE_PIVOT")
      throw fail("A method is only given up after a failed proof or by the user.", 403);
    if (p.methodId && arr(g.details?.rejectedMethods).includes(p.methodId))
      return { ok: true, repeated: true, pivots: db().pivots(projectId, pillarId), rejectedMethods: arr(g.details?.rejectedMethods) };
    if (db().pivots(projectId, pillarId) >= MAX_PIVOTS) {
      saveDetails(projectId, pillarId, rev, { reviewRequired: true }, { state: "locked" });
      return { ok: false, code: "target_or_budget_review_required", pivots: MAX_PIVOTS, reason: `This part already changed its method ${MAX_PIVOTS} times. Decide about the goal or the effort first.` };
    }
    return db().transaction(() => {
      const pivots = db().countPivot(projectId, pillarId);
      const rejected = [...new Set([...arr(g.details?.rejectedMethods), ...(p.methodId ? [p.methodId] : [])])];
      expireOn(projectId, "pivot", { pillarId });
      saveDetails(projectId, pillarId, rev, { rejectedMethods: rejected, basis: g.details?.basis || null, awaitingApproval: false, approvedProof: null }, { state: "locked" });
      return { ok: true, pivots, rejectedMethods: rejected };
    });
  }

  /** Candidates of a pillar that did not fail here yet, without the current method. */
  const otherMethods = (projectId, p) => arr(p?.candidates).filter((c) => c.id !== p.methodId && !rejectedMethods(projectId, p.id).includes(c.id));
  /**
   * The user's "switch method": the current one is given up (pivot) and the next candidate becomes a new approved revision.
   * Parts that are already proven stay proven, because nothing about them changes.
   * -> pivot()'s result plus { methodId, revision } or { methodId: null, needsMethod: true } when no candidate is left.
   */
  function switchMethod({ projectId, pillarId, methodId = null, userInitiated = false }) {
    if (userInitiated !== true) throw fail("Only the user can switch the method here.", 403);
    const rev = contractRev(projectId);
    const p = pillarOf(rev, pillarId);
    if (!p) throw fail("unknown pillar", 404);
    if (rev.status !== "approved") throw fail("There is no approved production contract yet.");
    if (drift(projectId, rev).stale)
      throw fail(`${EXPORT_FILES.methods} was edited outside Royal-Swarm. Approve the edit or restore the file first.`);
    const left = otherMethods(projectId, p);
    if (methodId != null && !left.some((c) => c.id === methodId))
      throw fail("This method is not one of the open candidates.", 400);
    const done = pivot({ projectId, pillarId, userInitiated });
    if (!done.ok) return done;
    const next = methodId ?? left[0]?.id ?? null;
    if (!next)
      return { ...done, methodId: null, needsMethod: true, reason: "No other method is left in the contract. A new one has to be found first." };
    const proven = arr(rev.contract.pillars).filter((x) => x.id !== pillarId).map((x) => gateRow(projectId, x.id, rev)).filter((g) => g.state === "open_proven" || g.details?.awaitingApproval === true);
    const draft = saveDraft({ projectId, contract: { ...structuredClone(rev.contract), pillars: rev.contract.pillars.map((x) => (x.id === pillarId ? { ...structuredClone(x), methodId: next } : structuredClone(x))) }, inputs: { switchedFrom: p.methodId, pillarId, basedOn: rev.contractHash } });
    const fresh = approve({ projectId, revision: draft.revision, contractHash: draft.contractHash, userInitiated });
    for (const g of proven)
      placeGate(projectId, g.pillarId, fresh.revision, { ...g, state: g.state === "open_proven" ? g.state : "locked" });
    return { ...done, methodId: next, revision: fresh.revision };
  }

  // ==== Views — role cards, checks and files for the other modules ====
  const roleCard = (projectId, deptKey = null) => {
    const rev = contractRev(projectId);
    return rev ? renderRoleCard({ ...rev.contract, pillars: arr(rev.contract.pillars).map((p) => ({ ...p, rejectedMethods: rejectedMethods(projectId, p.id) })) }, deptKey, evaluateGrants(projectId)) : "";
  };
  /** The engineering checks the user approved with the contract: [{ id, label, command, mandatory }]. */
  const approvedChecks = (projectId) => {
    const rev = contractRev(projectId);
    return rev?.status === "approved" ? arr(rev.contract.checks).map((c) => ({ id: c.id, label: c.label, command: structuredClone(c.command), mandatory: c.mandatory !== false })) : [];
  };
  /** Files of docs/production that the server wrote (exports with its exact bytes, and the baseline of an upgrade): they never stand in the way of a merge. */
  const ownFiles = (projectId, root) => {
    const rev = contractRev(projectId);
    return rev?.status === "approved" ? serverWrittenFiles(root, rev.contract, db().listRevisions(projectId).map((r) => r.contractHash)) : [];
  };
  /** v2.9.1: what a worktree of this project gets as docs/production (server/git_worktrees.mjs), or null without an approved contract. */
  const productionFiles = (projectId) => {
    const rev = contractRev(projectId);
    const dir = projectDir(projectId);
    return dir && rev?.status === "approved" ? productionFilesOf(dir, rev.contract, db().listRevisions(projectId).map((r) => r.contractHash)) : null;
  };
  /** What the exceptions in force are, in short lines for the seal, the evidence and the Queen. */
  const exceptionLines = (projectId) => evaluateGrants(projectId).map((g) => `${g.predicateId} (${g.ruleId}; ${[arr(g.scope?.paths).join(", "), g.scope?.pillarId, arr(g.scope?.obligationIds).join(", ")].filter(Boolean).join("; ")}): ${g.recordedAs}, at most ${g.ceiling}`);

  return {
    admit, status, isOpen, hasContract: (projectId) => Boolean(projectId && db()?.hasContract(projectId)), saveDraft, approve, exportContract, issueGrant, drawnFiles, allowDrawnFiles, allowHudFolders, hudRules, revokeGrant, takeBack, evaluateGrants, acceptUnproven, approveProof, pivot, switchMethod, otherMethods, recordVerdict, amendChecklist, isGone,
    amendProofBudget, reserveProofLaunch, noteProofAssets, checkFiles, noteDebt, refreshDebt, repairFiles, debtRows, hudFolders, reopenDebt, noteDelivery, obligations, rejectedMethods, recipeHash, roleCard, approvedChecks, ownFiles, productionFiles, exceptionLines,
    attempts: (projectId, pillarId) => {
      const rev = contractRev(projectId);
      return rev ? db().listAttempts(projectId, pillarId, rev.revision) : [];
    },
    evidence: (projectId, filter) => db()?.listEvidence(projectId, filter) || [],
  };
}
