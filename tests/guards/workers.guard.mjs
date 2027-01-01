// Mechanism: Workers — safe prompt transport, automatic design-rule briefs, fix-bee regression gate, safe worktrees,
// whole-plan Start Work gates and Model Controls drag-order routing (docs/DESIGN_RULES.md WRK-01..WRK-24, WRK-27, WRK-29..WRK-35, WRK-38, WRK-40..WRK-42, WRK-45).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { contractProblems } from "./_contracts.mjs";
import { blockAfter, matchParen, verdict, stripJsComments } from "./_scan.mjs";

export const guardMeta = {
  id: "workers",
  mechanism: "Workers",
  rules: ["workers:prompt-stdin-only", "workers:scoped-verification", "workers:read-only-shell", "workers:design-rules-injected", "workers:fix-guard-gate", "workers:safe-worktree-remove", "workers:no-unsafe-main-fallback", "workers:router-order-only", "workers:plan-run-gated", "workers:workflows-one-engine", "workers:batch-preview-gated", "workers:preview-allowlisted", "workers:agy-stream-json-and-warm-session", "workers:fixture-repo-owners", "workers:queen-slot-and-native-fallback", "workers:permission-grant-only", "workers:queen-idle-clears-thinking", "workers:headless-no-popups", "workers:run-watchdogs", "workers:question-queue", "workers:stuck-loop-card", "workers:tool-denied", "workers:codex-safe-git-dirs", "workers:stop-order", "workers:protocol-card-label", "workers:explicit-capability-commands", "workers:council-reports-fit", "workers:council-final-turn", "workers:save-lock-every-picker", "workers:rolling-messages"],
};

/** v2.13.0 (WRK-34): sentences that used to open the model card. They are ordinary chat now. */
export const OLD_TRIGGER_PHRASES = Object.freeze([
  "can you do a code review of app.js", "review my code", "give me a second opinion on the parser", "audit this pull request",
  "deep research on home solar", "search the web for Node 24", "do a web search on X", "search online for prices", "look it up online", "latest news about fusion",
  "make an image", "generate an image of a cat", "draw a picture of a dragon", "make me a logo for my bakery", "create 3 wallpapers for my desktop",
  "draw a chart", "draw a chart of revenue by region", "plot a chart of sales", "create an interactive dashboard", "visualize this data",
]);

/** v2.5.3 (WRK-18): the only github.com/<owner>/ placeholder owners permitted in tests/** fixtures. */
export const FIXTURE_REPO_OWNERS = Object.freeze(["your-org", "example", "other", "k2-fsa"]);
/** v2.16.0 (MED-07): the one public release a test must spell out, only together with its repository, never the owner alone. */
export const FIXTURE_UPSTREAM_RELEASES = Object.freeze(["xinntao/real-esrgan/releases/"]);

const ORCH = "server/orchestrator.mjs";
/** Body of a class method (`name(…) {` or `async name(…) {`), brace matched; "" when missing. */
const methodBody = (src, name) => {
  const m = new RegExp(`\\n\\s+(?:async\\s+)?${name}\\(`).exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};
/** Body of a top-level function, also with a destructured parameter; "" when missing. */
const topFn = (src, name) => {
  const at = src.indexOf(`function ${name}(`);
  const close = at < 0 ? -1 : matchParen(src, src.indexOf("(", at));
  return close < 0 ? "" : blockAfter(src, close);
};
const mod = (ctx, rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
/** The module as the scanned text has it, so a mutated copy is judged by what it does. Only for a file that imports nothing but node: modules. */
const modText = (ctx, rel) => import(`data:text/javascript;base64,${Buffer.from(ctx.text(rel) || "", "utf8").toString("base64")}`);

export async function run(ctx) {
  const out = [];

  const q = [];
  try {
    const { cmdQuote } = await mod(ctx, "server/subprocess.mjs");
    for (const bad of ["a&b", "line1\nline2", "say \"hi\"", "%PATH%", "x|y", "a>b", "a^b", "wow!"]) {
      let threw = false;
      try { cmdQuote(bad); } catch { threw = true; }
      if (!threw) q.push(`server/subprocess.mjs: cmdQuote accepted ${JSON.stringify(bad)} (prompts must go through stdin)`);
    }
    if (cmdQuote("two words") !== "\"two words\"") q.push("server/subprocess.mjs: cmdQuote must quote arguments with spaces");
  } catch (e) { q.push(`server/subprocess.mjs: cmdQuote self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:prompt-stdin-only", q));

  const orch = ctx.text(ORCH) || "";
  const inj = [];
  if (!/import \{[^}]*\bresolveDesignRulesForTask\b[^}]*\} from "\.\/design_rules\.mjs"/.test(orch)) inj.push(`${ORCH}: must import resolveDesignRulesForTask from ./design_rules.mjs`);
  for (const m of ["launchWorker", "runSteered"]) if (!/resolveDesignRulesForTask\(/.test(methodBody(orch, m))) inj.push(`${ORCH}: ${m}() must add resolveDesignRulesForTask() to the bee brief`);
  try {
    const D = await modText(ctx, "server/design_rules.mjs");
    const parsed = D.parseDesignRules(ctx.text("docs/DESIGN_RULES.md") || "");
    const r = D.resolveDesignRulesForTask({ parsed, item: { taskType: "fix", task: "Fix flicker in src-tauri/src/lib.rs", owns: ["src-tauri/src/lib.rs"] } });
    if (!r.ruleIds.includes("GPU-01") || !r.block.includes(D.NO_NEW_GUARD_MARK)) inj.push("server/design_rules.mjs: a src-tauri fix bee must receive the GPU rules and the fix gate line");
    if (D.resolveDesignRulesForTask({ parsed, item: { taskType: "scout", readOnly: true, task: "read src-tauri/src/lib.rs" } }).block) inj.push("server/design_rules.mjs: read-only scouts must get no rules block");
    // v1.2.0: broad rules never push out the rule of the exact file, and what does not fit is never listed as delivered
    const cards = D.parseBuilderCards(ctx.text("docs/BUILDER_CARDS.md") || "");
    const need = { "server/checkpoints.mjs": ["HST-35"], "server/scheduler.mjs": ["WRK-42", "DAT-21"], "server/browser_store.mjs": ["DAT-07", "DAT-21"], "server/workflows.mjs": ["DAT-21"], "server/orchestrator.mjs": [], "server/checkpoints.mjs server/subprocess.mjs server/media_store.mjs": [] };
    for (const [file, ids] of Object.entries(need)) {
      const b = D.resolveDesignRulesForTask({ parsed, cards, item: { taskType: "code", task: "x", owns: file.split(" ") } });
      const lines = b.block.split("\n"); const has = (id) => lines.some((l) => l.startsWith(`- ${id} `));
      for (const id of ids) if (!has(id)) inj.push(`server/design_rules.mjs: a bee that owns ${file} must receive ${id}`);
      const gone = b.ruleIds.filter((id) => !has(id));
      if (gone.length) inj.push(`server/design_rules.mjs: ${file}: ruleIds names rules that are not in the block (${gone.join(", ")})`);
      if (b.block.length > 4000) inj.push(`server/design_rules.mjs: ${file}: the block has ${b.block.length} characters (at most 4000)`);
      if (b.cardIds.length > 2) inj.push(`server/design_rules.mjs: ${file}: ${b.cardIds.length} builder cards (at most 2)`);
      if (file === "server/orchestrator.mjs" && !(lines.includes("Card RUNS:") && lines.some((l) => /^- .*\bSAVE\b.*before the launch/.test(l)))) inj.push(`docs/BUILDER_CARDS.md: a bee that owns ${file} must get the card RUNS with its SAVE check`);
    }
  } catch (e) { inj.push(`server/design_rules.mjs: resolver self-test failed: ${e?.message || e}`); }
  const studioSrc = stripJsComments(ctx.text("server/studio.mjs") || "");
  if ((studioSrc.match(/const rulesBlock = resolveDesignRulesForTask\(\{ projectPath: [^\n]*\bowns: /g) || []).length !== 2 || (studioSrc.match(/\n\s*prompt: \[[^\n]*\brulesBlock, /g) || []).length !== 2) inj.push("server/studio.mjs: Honey Climb and Ever-Buzz must both add resolveDesignRulesForTask() to the prompt of their worker");
  if (!/const brief = resolveDesignRulesForTask\(\{ projectPath: ROOT, [^\n]*\n\s*write\(`\$\{brief\.block\}\\n`\);/.test(stripJsComments(ctx.text("scripts/builder_brief.mjs") || ""))) inj.push("scripts/builder_brief.mjs: must print the block of resolveDesignRulesForTask()");
  out.push(verdict("workers:design-rules-injected", inj));

  const gate = [];
  if (!/checkFixGuardGate\(/.test(methodBody(orch, "runWorkers"))) gate.push(`${ORCH}: runWorkers() must run checkFixGuardGate() on finished bees`);
  if (!/guardGate/.test(ctx.text("server/wave_planner.mjs") || "")) gate.push("server/wave_planner.mjs: formatAuditBlock() must report the fix guard gate");
  try {
    const D = await mod(ctx, "server/design_rules.mjs");
    const item = { taskType: "fix" };
    const g = D.checkFixGuardGate([
      { ok: true, workerId: "a", item, diffStat: { files: [{ status: "M", path: "web/app.js" }] }, text: "done" },
      { ok: true, workerId: "b", item, diffStat: { files: ["tests/guards/gpu_css.guard.mjs"] } },
      { ok: true, workerId: "c", item, diffStat: { files: ["web/app.js"] }, text: "NO_NEW_GUARD_REASON: typo in a label" },
    ], { projectPath: ctx.root, exists: () => true });
    if (g.gaps.map((x) => x.workerId).join() !== "a" || g.satisfied.length !== 1 || g.waived.length !== 1) gate.push("server/design_rules.mjs: checkFixGuardGate must flag only the unprotected fix bee");
  } catch (e) { gate.push(`server/design_rules.mjs: gate self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:fix-guard-gate", gate));

  // WRK-10: orchestrator cleanup uses worktrees.removeSafe() which inspects diffStat before removing
  const wtSafe = [];
  const gwt = ctx.text("server/git_worktrees.mjs") || "";
  if (!/async function removeSafe\([\s\S]*diffStat\(/.test(gwt)) wtSafe.push("server/git_worktrees.mjs: must export removeSafe() that checks diffStat() before deleting");
  if (!/this\.worktrees\.removeSafe\(/.test(orch)) wtSafe.push(`${ORCH}: cleanupWorktree() must route through worktrees.removeSafe()`);
  out.push(verdict("workers:safe-worktree-remove", wtSafe));

  // WRK-11: no silent fallback to main tree on failed worktree creation + Direct writes reserve activeProjectWrites
  const iso = [];
  if (!/blocked unsafe write to main tree/.test(orch)) iso.push(`${ORCH}: must block unsafe main-tree fallback when required worktree creation fails`);
  if (!/directProjKey[\s\S]*activeProjectWrites\.get\(directProjKey\)/.test(orch)) iso.push(`${ORCH}: writable Direct runs must serialize through activeProjectWrites`);
  out.push(verdict("workers:no-unsafe-main-fallback", iso));

  // WRK-13: routing follows the Model Controls drag order (no pace-line demotion, no CHEAP_TASKS tier cascade)
  const ord = [];
  const router = stripJsComments(ctx.text("server/router.mjs") || "");
  const gBody = (/export function groupOf\([^)]*\)\s*\{([\s\S]*?)\n\}/.exec(router) || [])[1] || "";
  if (!gBody) ord.push("server/router.mjs: groupOf() not found");
  else if (/weeklyDelta/.test(gBody)) ord.push("server/router.mjs: groupOf() must not demote seats on the weekly pace line (weeklyDelta)");
  const pBody = (/export function pickForTask\([\s\S]*?\n\}/.exec(router) || [""])[0];
  if (/\.tier\s*===\s*"(?:local|budget)"[\s\S]*?pickFrom\(|local first|-> budget|pool fallback/.test(pBody.replace(/manual === "local"[^\n]*\n/g, ""))) ord.push("server/router.mjs: pickForTask() must not route CHEAP_TASKS through a local -> budget -> pool tier cascade");
  if (!/claudeFull && isConsumerClaude\(p, state\)/.test(router)) ord.push("server/router.mjs: rankCandidates() must keep the claude.exe concurrency-full spill");
  try {
    const R = await mod(ctx, "server/router.mjs");
    const seat = (id, tier, extra = {}) => ({ id, tier, runner: id, capabilities: ["code", "read_heavy", "summarize", "boilerplate", "web_research"], quotaGroup: id, prio: "normal", available: true, ...extra });
    const st = { protocol: "full_tilt", activeCount: 0, order: ["codex", "qwen", "ollama"], providers: { codex: seat("codex", "flagship", { weeklyDelta: 25 }), qwen: seat("qwen", "budget", { prio: "burn" }), ollama: seat("ollama", "local", { prio: "burn" }) } };
    if (R.groupOf(st.providers.codex, "worker", st) !== 0) ord.push("server/router.mjs: groupOf() demoted an over-pace NORMAL seat");
    if (R.pickForTask("code", st).providerId !== "codex") ord.push("server/router.mjs: an over-pace #1 NORMAL seat with headroom must win code tasks");
    for (const t of R.CHEAP_TASKS) if (R.pickForTask(t, st).providerId !== "codex") ord.push(`server/router.mjs: ${t} must pick #1 in drag order (got ${R.pickForTask(t, st).providerId})`);
    if (R.pickForTask("read_heavy", { ...st, providers: { ...st.providers, codex: { ...st.providers.codex, prio: "save" } } }).providerId !== "qwen") ord.push("server/router.mjs: SAVE #1 must spill to #2 in drag order");
  } catch (e) { ord.push(`server/router.mjs: router order self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:router-order-only", ord));

  // WRK-12: whole-plan Start Work - one entry point, one prompt, auto-advance only at turn exit behind every gate
  const pr = [];
  const orchCode = stripJsComments(orch);
  const adv = methodBody(orchCode, "advancePlanRun");
  if (!adv) pr.push(`${ORCH}: advancePlanRun() not found`);
  else {
    const gates = [
      [/proto === "end_now"/, "End Now must clear the run"], [/proto === "wind_down"/, "Wind Down must pause the run"],
      [/proto !== "normal" && proto !== "full_tilt"/, "only Normal / Full Tilt may advance"],
      [/this\.updateHold/, "an update hold must block advancing"], [/turn\?\.stopped/, "a stopped turn must never advance"],
      [/error \|\| result\?\.ok === false/, "an error turn must stop the run"], [/this\.pendingCard\(/, "a pending plan / question / permission card must block advancing"],
      [/this\.quotaPaused\.has\(/, "a quota-paused thread must not advance"], [/PLAN_RUN_MAX_ZERO_PASSES/, "the zero-progress cap must apply"],
      [/PLAN_RUN_MAX_ATTEMPTS/, "the per-wave attempt cap must apply"], [/planRunPrompt\(/, "passes must use the shared planRunPrompt()"],
    ];
    for (const [re, why] of gates) if (!re.test(adv)) pr.push(`${ORCH}: advancePlanRun(): ${why}`);
    const order = ["proto === \"end_now\"", "this.updateHold", "turn?.stopped", "this.pendingCard(", "this.quotaPaused.has(", "this.submitMessage("].map((k) => adv.indexOf(k));
    if (order.some((i, n) => i < 0 || (n && i < order[n - 1]))) pr.push(`${ORCH}: advancePlanRun() must check every gate before submitMessage()`);
    if (/decide\(threadId, "approve"|decideTurn\(/.test(adv)) pr.push(`${ORCH}: advancePlanRun() must never auto-approve a plan`);
  }
  if (!/planRunPrompt\(/.test(methodBody(orchCode, "startPlanRun"))) pr.push(`${ORCH}: startPlanRun() must use the shared planRunPrompt()`);
  for (const m of ["handleMessage", "decide"]) if (!/finally \{[^}]*this\.planTurnExit\(threadId, exit\)/.test(methodBody(orchCode, m))) pr.push(`${ORCH}: ${m}() must call planTurnExit() at turn exit (finally)`);
  if (!/this\.clearPlanRunForThread\(threadId\)/.test(methodBody(orchCode, "stopThread"))) pr.push(`${ORCH}: stopThread() must clear the thread's plan run`);
  const idx = stripJsComments(ctx.text("server/index.mjs") || "");
  if (!/p === "\/api\/planned\/start-run"[\s\S]{0,400}?startPlanRun\(/.test(idx)) pr.push("server/index.mjs: POST /api/planned/start-run must call startPlanRun()");
  const timer = (/const fireStartTimer = async[\s\S]*?\n  \};/.exec(idx) || [""])[0];
  if (!/startPlanRun\(/.test(timer) || /orchestrator\.submitMessage\(/.test(timer)) pr.push("server/index.mjs: the Start Work timer must go through startPlanRun() (no duplicated wave prompt)");
  const app = stripJsComments(ctx.text("web/app.js") || "");
  if (!/api\("\/api\/planned\/start-run"/.test(app) || /Start the next open wave in planned\.md/.test(app)) pr.push("web/app.js: the Start button must call POST /api/planned/start-run (no duplicated wave prompt)");
  try {
    const S = await mod(ctx, "server/state_store.mjs");
    const r = S.normalizePlanRuns({ p: { projectId: "p", threadId: "t", active: true, status: "running" }, q: { projectId: "q", threadId: "u", active: true, status: "paused" } }, { boot: true });
    if (r.p?.status !== "paused_on_restart" || r.p.active !== false || r.q?.active !== false) pr.push("server/state_store.mjs: normalizePlanRuns({ boot: true }) must load armed runs as paused_on_restart (active: false)");
  } catch (e) { pr.push(`server/state_store.mjs: plan-run boot self-test failed: ${e?.message || e}`); }
  if (!/normalizePlanRuns\(this\.state\.planRuns, \{[^}]*boot: true/.test(ctx.text("server/state_store.mjs") || "")) pr.push("server/state_store.mjs: the loader must normalize planRuns with { boot: true }");
  // v2.4.2 (M7 / M8): arming behind an unrelated turn burns no pass; a denied card never wedges the run in "waiting"
  if (!/const armed = \{ \.\.\.base, attemptsOnWave: 0 \};/.test(methodBody(orchCode, "startPlanRun"))) pr.push(`${ORCH}: startPlanRun() must arm behind a card / busy turn with attemptsOnWave: 0 (no wave pass dispatched yet)`);
  const advBody = methodBody(orchCode, "advancePlanRun");
  if (!/const firstPass = run\.attemptsOnWave === 0;/.test(advBody) || !/if \(firstPass\) patch = \{ attemptsOnWave: 1, zeroProgressPasses: 0 \}/.test(advBody)) pr.push(`${ORCH}: advancePlanRun() must start pass #1 cleanly after an unrelated turn (never burn attemptsOnWave)`);
  if (!/this\.reconcilePlanRunAfterDenial\(threadId, perm\.kind\)/.test(methodBody(orchCode, "respondPermission"))) pr.push(`${ORCH}: denying a permission card must reconcile the plan run (reconcilePlanRunAfterDenial)`);
  if (!/status: "stopped", reason/.test(methodBody(orchCode, "reconcilePlanRunAfterDenial"))) pr.push(`${ORCH}: reconcilePlanRunAfterDenial() must move the run out of "waiting" with an explicit reason`);
  out.push(verdict("workers:plan-run-gated", pr));
  // WRK-14 (v2.4): saved workflows run through submitMessage and schedule through the ONE scheduler.mjs engine
  const fnBody = (src, re) => { const m = re.exec(src); if (!m) return ""; const close = matchParen(src, src.indexOf("(", m.index)); return close < 0 ? "" : blockAfter(src, close); };
  const wfo = [];
  const WF = "server/workflows.mjs";
  const wfSrc = stripJsComments(ctx.text(WF) || "");
  const v2 = stripJsComments(ctx.text("server/v2_routes.mjs") || "");
  const sch = stripJsComments(ctx.text("server/scheduler.mjs") || "");
  const exec = fnBody(wfSrc, /export async function executeWorkflowRun\(/);
  if (!/store\.beginRun\(/.test(exec) || !/await submitMessage\(tid,/.test(exec)) wfo.push(`${WF}: executeWorkflowRun() must record the run (beginRun) and submit each step through submitMessage()`);
  if (/\bset(?:Interval|Timeout)\(/.test(wfSrc)) wfo.push(`${WF}: must own no timer (workflow schedules run from server/scheduler.mjs only)`);
  if (/\bdueWorkflows\(/.test(v2) || /\bdueWorkflows\(/.test(idx)) wfo.push("server/v2_routes.mjs / server/index.mjs: nothing may poll dueWorkflows() (that would be a second scheduler daemon)");
  if (!/runWorkflow = null/.test(sch) || !/await runWorkflow\(t\.workflowId,/.test(sch)) wfo.push("server/scheduler.mjs: tasks with workflowId must run through the injected runWorkflow hook");
  if (!/runWorkflow: \(workflowId, opts\) => v2\.runWorkflow\(workflowId, opts\)/.test(idx) || !/scheduler: \(\) => scheduler/.test(idx)) wfo.push("server/index.mjs: wire createScheduler({ runWorkflow }) and createV2Router({ scheduler, orchestrator })");
  if (!/\/run\$`\)\.exec\(p\)\) && m === "POST"/.test(v2) || !/wf\.m\.executeWorkflowRun\(/.test(v2)) wfo.push("server/v2_routes.mjs: POST /api/v2/workflows/:id/run must call executeWorkflowRun()");
  if (!/return s\.create\(\{ \.\.\.base, schedule, enabled: on \}\)/.test(fnBody(v2, /\bfunction linkSchedule\(/))) wfo.push("server/v2_routes.mjs: workflow schedules must be created as scheduler.mjs tasks (linkSchedule)");
  out.push(verdict("workers:workflows-one-engine", wfo));

  // WRK-15 (v2.4): /batch fans out only after the Batch Preview card's Run Batch (or in Turbo)
  const bat = [];
  if (!/this\.mode\(threadId\) === "turbo" \|\| \(options\.batchApproved === true && this\.mode\(threadId\) !== "readonly"\)/.test(orch)) bat.push(`${ORCH}: a /batch fans out only in Turbo or with options.batchApproved in a writable chat`);
  if (!/body\.batchApproved === true && \/\^\\s\*\\\/batch\\b\/i\.test\(/.test(idx)) bat.push("server/index.mjs: forward batchApproved only for text that starts with /batch");
  const appSrc = stripJsComments(ctx.text("web/app.js") || "");
  const si = appSrc.indexOf("async function sendInner(");
  const sendBody = si >= 0 ? appSrc.slice(si, appSrc.indexOf("\nasync function ", si + 10) > 0 ? appSrc.indexOf("\nasync function ", si + 10) : appSrc.length) : "";
  if (!/if \(isBatchCommand\(text\) && !batchOk[^)]*\) \{ await openBatchPreview\(text\); return; \}/.test(sendBody)) bat.push("web/app.js: sendInner() must show the Batch Preview card before any /batch is sent");
  if (!/\.\.\.\(batchOk \? \{ batchApproved: true \} : \{\}\)/.test(sendBody)) bat.push("web/app.js: only the approved (Run Batch) send may carry batchApproved");
  if (!/return ok\(res, \{ preview: true, executed: false,/.test(v2)) bat.push("server/v2_routes.mjs: POST /api/v2/batch/preview must only plan (executed: false)");
  out.push(verdict("workers:batch-preview-gated", bat));

  // WRK-16 (v2.4): one-click previews run only the worktree's validated allowlisted npm script
  const pv = [];
  const wp = stripJsComments(ctx.text("server/worktree_preview.mjs") || "");
  const det = fnBody(wp, /export function detectPreviewCommand\(/);
  if (!/PREVIEW_SCRIPT_NAMES/.test(det) || !/validatePreviewCommand\("npm", args\) === null/.test(det)) pv.push("server/worktree_preview.mjs: detectPreviewCommand() must only return allowlisted npm scripts that pass validatePreviewCommand()");
  if (!/export const PREVIEW_SCRIPT_NAMES = Object\.freeze\(\["dev", "start", "preview", "serve"\]\)/.test(wp)) pv.push("server/worktree_preview.mjs: PREVIEW_SCRIPT_NAMES must stay dev / start / preview / serve");
  const startRoute = v2.slice(v2.indexOf('p === "/api/v2/previews/start"'), v2.indexOf('p === "/api/v2/previews/stop"'));
  if (!/isUnc\(wt\)/.test(startRoute) || !/const cmdError = wp\.validatePreviewCommand\(cmd, args\);\s*if \(cmdError\) throw/.test(startRoute)) pv.push("server/v2_routes.mjs: /api/v2/previews/start must reject UNC paths and re-validate the final cmd / args");
  if (!/spawnImpl = spawnHidden\b/.test(wp)) pv.push("server/worktree_preview.mjs: previews must start through spawnHidden() by default");
  // v1.1.11: known command shapes only, a real file for a bare name, and no variable that loads code
  if (!/return shapeError\(name, argv\);/.test(fnBody(wp, /export function validatePreviewCommand\(/)) || !/const EXEC_TARGETS = new Set\(\["vite", "next", "astro", "http-server", "serve", "live-server", "node"\]\);/.test(wp)) pv.push("server/worktree_preview.mjs: npx, exec, dlx and x may start only the listed dev servers");
  if (!/safePreviewEnv\(\{ \.\.\.process\.env, \.\.\.env \}\)/.test(wp) || !/if \(spawnImpl === spawnHidden\) \{[\s\S]{0,400}resolveExecutable\(cmd,/.test(wp)) pv.push("server/worktree_preview.mjs: start() must clean the environment and find the real program file first");
  out.push(verdict("workers:preview-allowlisted", pv));

  // WRK-17 (v2.4.1): agy reads official stream-json stdin (no ~64 KB text cutoff / 48 KB cap) and threads keep warm
  // Queen sessions; buildQueenContext() trims static sections before ever dropping recent chat turns.
  const agy = [];
  const run = stripJsComments(ctx.text("server/runners.mjs") || "");
  const argsFn = fnBody(run, /export function buildAgyArgs\(/);
  if (!/"--input-format", "stream-json", "--output-format", "stream-json"/.test(argsFn) || /"--input-format", "text"/.test(run)) agy.push("server/runners.mjs: buildAgyArgs() must use --input-format stream-json (never text)");
  if (!/if \(readOnly && planMode === true\) a\.push\("--mode", "plan"\);/.test(argsFn) || !/planMode: provider\.agyPlanMode \}\)/.test(run)) agy.push("server/runners.mjs: a read-only agy run must pass --mode plan only when this agy.exe positively has it (unknown = the old arguments); a writable run never does");
  if (!/JSON\.stringify\(\{ event: "user", message: \{ role: "user", content: String\(prompt \?\? ""\) \} \}\) \+ "\\n"/.test(fnBody(run, /export function agyStdinLine\(/))) agy.push("server/runners.mjs: agyStdinLine() must write ONE NDJSON user event line");
  if (!/case "agy": args = buildAgyArgs\([^)]*\); stdinText = agyStdinLine\(text\);/.test(run)) agy.push("server/runners.mjs: the agy run must send its prompt as agyStdinLine(text)");
  const cm = stripJsComments(ctx.text("server/context_meter.mjs") || "");
  const cap = /CLI_PROMPT_MAX_BYTES = Object\.freeze\(\{\s*agy: (\d+) \* 1024,/.exec(cm);
  if (!cap || Number(cap[1]) < 180) agy.push("server/context_meter.mjs: CLI_PROMPT_MAX_BYTES.agy must be >= 180 KB (stream-json has no 64 KB cliff)");
  const warmFn = fnBody(orch, /export function preferWarmQueenTier\(/);
  if (!/lastQueenProviderId === providerId && Boolean\(sessionFor\(runner\)\)/.test(warmFn) || !/if \(warm\(fastProviderId, fastRunner\) \|\| !warm\(deepProviderId, deepRunner\)\) return tier;/.test(warmFn)) agy.push(`${ORCH}: preferWarmQueenTier() must keep a warm Deep Queen session unless the Fast Coordinator is warm`);
  if (!/tierInfo = preferWarmQueenTier\(tierInfo, \{/.test(methodBody(orch, "runQueenUnlocked"))) agy.push(`${ORCH}: runQueenUnlocked() must route fast turns through preferWarmQueenTier()`);
  const bqc = fnBody(orch, /export function buildQueenContext\(/);
  const trimAt = bqc.indexOf("const recentNeed = hist.slice(start)");
  if (trimAt < 0 || trimAt > bqc.indexOf("packHistory(hist,") || !/lines\.splice\(cut\.start, cut\.count, \.\.\.cut\.stub\)/.test(bqc) || !/rank: 1, stub: \["\(Thread index left out/.test(bqc)) agy.push(`${ORCH}: buildQueenContext() must trim threadIndex / skill summaries BEFORE packing (never drop recent turns first)`);
  out.push(verdict("workers:agy-stream-json-and-warm-session", agy));

  // WRK-18 (v2.5.3): test fixtures use only placeholder github.com/<owner>/ owners (no personal/private repo names)
  const fro = [];
  const ownerRe = /github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\//g;
  for (const { rel, text } of ctx.list({ under: "tests" })) {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      ownerRe.lastIndex = 0;
      let m;
      while ((m = ownerRe.exec(lines[i])) !== null) {
        if (!FIXTURE_REPO_OWNERS.includes(m[1].toLowerCase()) && !FIXTURE_UPSTREAM_RELEASES.some((r) => lines[i].toLowerCase().startsWith(`github.com/${r}`, m.index))) {
          fro.push(`${rel}:${i + 1}: non-placeholder github.com owner in test fixture (use one of: ${FIXTURE_REPO_OWNERS.join(", ")})`);
        }
      }
    }
  }
  out.push(verdict("workers:fixture-repo-owners", fro));

  // WRK-19 (v2.5.4): customizable Deep Queen slot + native-CLI-first Queen & Coordinator fallback (never silently agy)
  const qfb = [];
  const modal = ctx.text("web/settings_modal.js") || "";
  if (!/data-queen-model/.test(modal) || !/data-queen-effort/.test(modal) || !/data-queen-reset/.test(modal)) {
    qfb.push("web/settings_modal.js: Settings › Routing must expose data-queen-model, data-queen-effort and data-queen-reset");
  }
  if (!/queenSlot:\s*manualProvider\s*\?\s*null\s*:\s*this\.queenSlot\(\)/.test(orchCode)) {
    qfb.push(`${ORCH}: runQueenUnlocked() must pass queenSlot: this.queenSlot() into pickForTask("queen")`);
  }
  try {
    const R = await mod(ctx, "server/router.mjs");
    if (!R.TASK_MODEL_SLOTS.includes("queen")) qfb.push("server/router.mjs: TASK_MODEL_SLOTS must include 'queen'");
    const baseProviders = {
      fable: { id: "fable", runner: "claude", tier: "flagship", quotaGroup: "claude", capabilities: ["queen", "plan", "review"], queenOnly: true, prio: "burn", available: true },
      claude: { id: "claude", runner: "claude", tier: "flagship", quotaGroup: "claude", capabilities: ["code", "review", "read_heavy"], prio: "normal", available: true },
      gclaude: { id: "gclaude", runner: "agy", tier: "flagship", quotaGroup: "agy-3p", capabilities: ["code", "review", "read_heavy"], prio: "normal", available: true },
      codex: { id: "codex", runner: "codex", tier: "flagship", quotaGroup: "codex", capabilities: ["code", "review", "read_heavy"], prio: "normal", available: true },
    };
    // 1. Fable capped with gclaude #1 in drag order -> Queen fallback MUST pick native claude Opus 5.6, never toolless gclaude
    const stFableCap = { protocol: "normal", activeCount: 0, order: ["gclaude", "claude", "codex", "fable"], providers: { ...baseProviders, fable: { ...baseProviders.fable, weeklyPct: 99 } } };
    const p1 = R.pickForTask("queen", stFableCap);
    if (!p1.ok || p1.providerId !== "claude" || p1.model !== "claude-opus-5-6") {
      qfb.push(`server/router.mjs: capped fable with gclaude #1 must fall back to native claude Opus 5.6 (got ${p1.providerId}/${p1.model})`);
    }
    // 2. Shared Claude 5h full -> MUST pick native codex Astra ahead of gclaude #1
    const st5h = { protocol: "normal", activeCount: 0, order: ["gclaude", "claude", "codex", "fable"], providers: { ...baseProviders, fable: { ...baseProviders.fable, fiveHPct: 99 }, claude: { ...baseProviders.claude, fiveHPct: 99 } } };
    const p2 = R.pickForTask("queen", st5h, { queenSlot: R.DEFAULT_QUEEN_MODEL });
    if (!p2.ok || p2.providerId !== "codex") qfb.push(`server/router.mjs: shared Claude 5h cap must fall back to codex ahead of gclaude (got ${p2.providerId})`);
    // 3. Coordinator spillover with gclaude #1 and codex on SAVE while Fable is healthy -> MUST return ok:false (hand off to Deep Queen), never toolless gclaude
    const stCoord = { protocol: "normal", activeCount: 0, order: ["gclaude", "claude", "codex", "fable"], providers: { ...baseProviders, claude: { ...baseProviders.claude, prio: "save" }, codex: { ...baseProviders.codex, prio: "save" } } };
    const p3 = R.pickCoordinator(stCoord, R.DEFAULT_COORDINATOR_MODEL);
    if (p3.ok) qfb.push(`server/router.mjs: pickCoordinator spillover must not silently pick toolless agy seat while native Queen is alive (got ${p3.providerId})`);
    // 4. Fable on SAVE with slot claude::claude-fable-5-2 -> MUST NOT run claude-fable-5-2 on providers.claude
    const stFableSave = { protocol: "normal", activeCount: 0, order: ["gclaude", "claude", "codex", "fable"], providers: { ...baseProviders, fable: { ...baseProviders.fable, prio: "save" } } };
    const p4 = R.pickQueen(stFableSave, { providerId: "claude", model: "claude-fable-5-2", effort: "high" });
    if (!p4.ok || p4.providerId !== "claude" || /fable/i.test(p4.model || "")) {
      qfb.push(`server/router.mjs: blocked Fable slot must never run claude-fable-5-2 on claude seat (got ${p4.providerId}/${p4.model})`);
    }
    // 5. CLI < 2.1.340 (blockedModels contains claude-opus-5-6) -> must drop back to seat default ("") instead of forcing 5.6
    const stOldCli = { protocol: "normal", activeCount: 0, order: ["claude", "codex", "fable"], providers: { ...baseProviders, claude: { ...baseProviders.claude, model: "claude-opus-5-5", blockedModels: ["claude-opus-5-6"] } } };
    const p5 = R.pickQueen(stOldCli, R.DEFAULT_QUEEN_MODEL);
    if (!p5.ok || p5.providerId !== "claude" || p5.model !== "") {
      qfb.push(`server/router.mjs: blockedModels must prevent forcing claude-opus-5-6 on older Claude CLI (got ${p5.providerId}/${p5.model})`);
    }
    // 6. Google-only setup (zero native Queen seats alive) -> coordinator allows warned agy Medium spillover
    const stGOnly = { protocol: "normal", activeCount: 0, order: ["gclaude", "claude", "codex", "fable"], providers: { ...baseProviders, claude: { ...baseProviders.claude, available: false }, codex: { ...baseProviders.codex, available: false }, fable: { ...baseProviders.fable, available: false } } };
    const p6 = R.pickCoordinator(stGOnly, R.DEFAULT_COORDINATOR_MODEL);
    if (!p6.ok || p6.providerId !== "gclaude" || !p6.warning) {
      qfb.push(`server/router.mjs: Google-only coordinator spillover must allow warned agy Medium fallback (got ok=${p6.ok} id=${p6.providerId})`);
    }
  } catch (e) { qfb.push(`server/router.mjs: WRK-19 self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:queen-slot-and-native-fallback", qfb));

  // WRK-21 (v2.6.2): a permission card of a turn that already runs only grants
  const grant = []; const code = stripJsComments(orch);
  if (!/const noResend = \(o\) => \(\{ text: "", options: retryOptions\(o\) \}\);/.test(code)) grant.push(`${ORCH}: noResend() must carry no text`);
  if (!/parsed\.permissionRequests\], willDispatch \? noResend\(options\) : \{ text: originalText,/.test(code)) grant.push(`${ORCH}: a turn that dispatches bees must offer its cards with noResend()`);
  if (!/ask\(r\.ok \? noResend\(\) : resend\)/.test(methodBody(code, "dispatchStudio"))) grant.push(`${ORCH}: a started Studio job must offer its cards with noResend()`);
  const fin = methodBody(code, "finish");
  if (!/const cardRetry = started \? noResend\(retry\?\.options\) : retry;/.test(fin) || /this\.offerPermissions\([^\n]*, retry\);/.test(fin)) grant.push(`${ORCH}: finish() must offer its cards with cardRetry (nothing is re-sent once a bee ran)`);
  if (!/if \(perm\.retry\?\.text\)/.test(methodBody(code, "respondPermission"))) grant.push(`${ORCH}: respondPermission() may only re-send a retry that has text`);
  // v2.7.0: an approved Request Review plan runs its request, so its cards and its queued retry must not send it again
  const decide = methodBody(code, "decideTurn"); const only = methodBody(code, "grantOnly");
  if (!/if \(r\.ok\) this\.grantOnly\(threadId, plan\);/.test(decide) || !/\n\s*this\.grantOnly\(threadId, plan\);\s*if \(!plan\.items\.length\)/.test(decide) || decide.indexOf("this.grantOnly(") < decide.indexOf('decision === "reject") return')) grant.push(`${ORCH}: decideTurn() must call grantOnly() for an approved plan and a started Studio job, never for a rejected plan or a job that did not start`);
  if (!/perm\.retry\?\.text !== text/.test(only) || !/retry: noResend\(perm\.retry\.options\)/.test(only) || !/q\.meta\?\.permissionRetry && q\.prompt === text/.test(only)) grant.push(`${ORCH}: grantOnly() must strip open cards and drop queued retries of exactly this request`);
  if (!/q\.options\?\.webSearch === true\)\) this\.webOnce\.add\(threadId\)/.test(only)) grant.push(`${ORCH}: grantOnly() must keep an "Allow once" for web search`);
  if (!/resendText: originalText/.test(code)) grant.push(`${ORCH}: a paused plan must remember the text its cards would send`);
  out.push(verdict("workers:permission-grant-only", grant));

  // WRK-22 (v2.6.2): the thinking indicator ends with the Queen's own run
  const idle = [];
  if (!/!this\.threadQueens\.get\(threadId\)\?\.size\) this\.emit\("orchestrator", \{ threadId, phase: "queen_idle" \}\)/.test(methodBody(code, "queenIdle"))) idle.push(`${ORCH}: queenIdle() must stay silent while a Queen / Direct run is live`);
  if (!/^\s*\{?\s*this\.queenIdle\(threadId\);/.test(methodBody(code, "runWorkers"))) idle.push(`${ORCH}: runWorkers() must start with queenIdle()`);
  if ((code.match(/\.finally\(\(\) => this\.queenIdle\(threadId\)\)/g) || []).length < 2) idle.push(`${ORCH}: failure reviews and the Studio review must end with queenIdle()`);
  if (!/if \(d\.phase === "done" \|\| d\.phase === "queen_idle"\) clearThinking\(d\.threadId\)/.test(app)) idle.push("web/app.js: queen_idle must clear the thinking indicator");
  if (!/const wasThinking = !d\.busy && S\.thinking\.has\(d\.threadId\);\s*if \(wasThinking\) clearThinking\(d\.threadId\);\s*setThreadBusy\(d\.threadId, d\.busy\);/.test(app)) idle.push("web/app.js: a thread that is no longer busy must not keep the thinking indicator");
  if (!/S\.busy\.delete\(tid\);/.test(topFn(app, "setThreadBusy")) || !/S\.thinking\.delete\(threadId\);/.test(topFn(app, "clearThinking"))) idle.push("web/app.js: the end of a turn must clear both the busy state and the thinking indicator");
  if (!/thinkSeen\.set\(threadId, \+\+busySeq\);/.test(topFn(app, "noteThinking")) || !/thinkSeen\.set\(threadId, \+\+busySeq\);/.test(topFn(app, "clearThinking")) || (app.match(/S\.thinking\.set\(/g) || []).length !== 1) idle.push("web/app.js: every change of the thinking indicator must be numbered (noteThinking / clearThinking)");
  if (/\bsetThinking\(/.test(app) && !/function setThinking\(/.test(app)) idle.push("web/app.js: setThinking() is used but not defined");
  if (!/Date\.now\(\) - lastEventAt >= ALIVE_EVENT_MS/.test(ctx.text("server/runners.mjs") || "")) idle.push("server/runners.mjs: event-less stream lines must send a throttled alive event");
  // v1.1.7: a reload in the middle of a turn
  if (!/this\.noteTurnPhase\(data\);\s*return emit\(type, data\);/.test(code) || !/this\.activeQueenByThread\.delete\(threadId\);\s*this\.turnPhase\.delete\(threadId\);/.test(methodBody(code, "markBusy")) || !/busyThreadIds\(\)\.filter\(/.test(methodBody(code, "busyTurns"))) idle.push(`${ORCH}: the phase and the start of a live turn are kept for a reload, and end with it`);
  if (!/restoreThinking\(st\.queenTurns, busySince\);/.test(topFn(app, "refreshState")) || !/> since\) continue;/.test(topFn(app, "restoreThinking")) || !/since < busyFloor/.test(topFn(app, "restoreThinking"))) idle.push("web/app.js: a reload shows the thinking row again, and never over a newer event");
  out.push(verdict("workers:queen-idle-clears-thinking", idle));

  // WRK-23 (v2.8.2): every prompt that can start a program carries the No pop-ups / headless-only rule
  const pop = []; const RULES = "server/headless_rules.mjs"; const STUDIO = "server/studio.mjs";
  const need = (ok, detail) => { if (!ok) pop.push(detail); };
  const studio = stripJsComments(ctx.text(STUDIO) || ""); const rules = stripJsComments(ctx.text(RULES) || "");
  const between = (src, from, to) => { const a = src.indexOf(from); const b = a < 0 ? -1 : src.indexOf(to, a); return b < 0 ? "" : src.slice(a, b); };
  const FULL = /\bNO_POPUP_RULES\b/;
  need(FULL.test(methodBody(code, "launchWorker")), `${ORCH}: launchWorker() must add NO_POPUP_RULES`);
  need(FULL.test(methodBody(code, "runSteered")) && /\bNO_POPUP_REMINDER\b/.test(methodBody(code, "runSteered")), `${ORCH}: runSteered() must keep the rule in fresh and resumed relaunches`);
  need(/if \(!resuming\) lines\.push\("", NO_POPUP_RULES\)/.test(methodBody(code, "directPrompt")), `${ORCH}: directPrompt() must add NO_POPUP_RULES to every fresh session`);
  need(between(code, "export const QUEEN_FORMAT = `", "`;\n").includes("${QUEEN_NO_POPUP_RULE}"), `${ORCH}: QUEEN_FORMAT must include QUEEN_NO_POPUP_RULE`);
  need(FULL.test(between(studio, "function workerPrompt(", "async function runTask(")), `${STUDIO}: workerPrompt() must add NO_POPUP_RULES`);
  need(FULL.test(between(studio, "function leadFrame(", "const leadPlan =")), `${STUDIO}: leadFrame() must add NO_POPUP_RULES`);
  need(/\bLEAD_NO_POPUP_RULE\b/.test(between(studio, "const leadPlan =", "const LEAD_REVIEW =")), `${STUDIO}: leadPlan() must add LEAD_NO_POPUP_RULE`);
  for (const start of ["prompt: [`Improve one measured result.", "prompt: [`You work in cycles"]) need(FULL.test(between(studio, start, "].filter(Boolean).join(")), `${STUDIO}: the bee prompt "${start.slice(10)}" must add NO_POPUP_RULES`);
  need(rules && !/\bimport\b|\brequire\s*\(/.test(rules), `${RULES}: must stay a text-only module`);
  // checked on the source, so an edited rule text is caught too
  const text = { bees: between(rules, "export const NO_POPUP_RULES", "export const NO_POPUP_REMINDER"), Queen: between(`${rules}\n//end`, "export const QUEEN_NO_POPUP_RULE", "//end") };
  for (const [who, t] of Object.entries(text)) {
    for (const word of ["Godot", "${HEADLESS}", "-NullRHI -unattended -nop4 -nosplash", "-batchmode -nographics -quit", "--background", "${HEADLESS}=new", "explicitly asks to launch, play or preview", "ask first", "cannot be verified headless or needs", "Is it okay to launch a headed window for this next test?", "only after approval"]) need(t.includes(word), `${RULES}: the rule for ${who} must keep "${word}"`);
    need(/Godot[^.;,]*\\`\$\{HEADLESS\}\\`/.test(t), `${RULES}: the rule for ${who} must pair Godot with the bare switch`); // "=new" is for browsers only
  }
  need(text.Queen.includes("ask first with USER_QUESTIONS"), `${RULES}: Queen must ask with USER_QUESTIONS`);
  need(between(rules, "export const NO_POPUP_REMINDER", "export const LEAD_NO_POPUP_RULE").includes("approved a headed window"), `${RULES}: the reminder must keep the approved-test exception`);
  need(between(rules, "export const LEAD_NO_POPUP_RULE", "export const QUEEN_NO_POPUP_RULE").includes("a Honey Climb / Ever-Buzz check command"), `${RULES}: Leads must write the switches into check commands too`);
  need(/const HEADLESS = `--\$\{\["head", "less"\]\.join\(""\)\}`;/.test(rules), `${RULES}: HEADLESS must stay the real switch`);
  out.push(verdict("workers:headless-no-popups", pop));

  // WRK-24 (v2.8.3): silence, passive-poll streak and hard ceiling; one idempotent kill; a hung run is retried once
  const wd = []; const RUN = "server/runners.mjs"; const STORE = "server/state_store.mjs"; const WATCH = "server/run_watch.mjs";
  const must = (ok, detail) => { if (!ok) wd.push(detail); };
  const runners = stripJsComments(ctx.text(RUN) || ""); const store = stripJsComments(ctx.text(STORE) || "");
  const safetyOf = (src) => between(src, "export const DEFAULT_SAFETY = Object.freeze({", "});").replace(/\s+/g, "");
  for (const [rel, src] of [[RUN, runners], [STORE, store]]) {
    must(/\bqueenMaxSec:0,/.test(safetyOf(src)), `${rel}: DEFAULT_SAFETY must have queenMaxSec: 0: a fixed time never ends a Queen or Lead that thinks, the 2-minute check does`);
    must(/\bworkerMaxSec:0,/.test(safetyOf(src)), `${rel}: DEFAULT_SAFETY must have workerMaxSec: 0: a fixed time never ends a bee that works, the activity check does`);
  }
  must(safetyOf(runners) === safetyOf(store), `${RUN} and ${STORE}: the two DEFAULT_SAFETY copies must be identical`);
  must(/RUN_CEILING_RANGES = Object\.freeze\(\{ workerMaxSec: \[/.test(store) && /Object\.entries\(RUN_CEILING_RANGES\)/.test(between(store, "export function normalizeSafety(", "\n}\n")), `${STORE}: normalizeSafety() must validate both run ceilings`);
  const spawnFn = between(runners, "export function spawnTracked(", "\nconst EFFORTS"); const localFn = between(runners, "export async function runLocal(", "\nconst ACCOUNT_ENV_NAMES"); const startFn = between(runners, "export function startRun(", "\nfunction redactArgs(");
  must(/\bmaxRunMs = 0\b/.test(spawnFn), `${RUN}: spawnTracked() must default to no run ceiling`);
  for (const kind of ["silence", "poll", "deadline", "no_progress"]) must(spawnFn.includes(`terminateRun("${kind}"`), `${RUN}: the ${kind} watchdog must end a run through terminateRun()`);
  must(/terminateRun = async \(stallKind, error\) => \{\s*if \(finished\(\)\) return false;\s*killing = true;/.test(spawnFn), `${RUN}: terminateRun() must claim the run before its first await`);
  must(/finished = \(\) => settled \|\| killing \|\| childExited \|\| Boolean\(resultTimer\) \|\| rec\.stopped;/.test(spawnFn), `${RUN}: a settled, ending, exited, answered or user-stopped run is no watchdog's business`);
  must(/const dueBeforeProbe = stallDueAt;[^]{0,240}if \(finished\(\) \|\| stallDueAt !== dueBeforeProbe\) return;/.test(spawnFn), `${RUN}: the silence watchdog must check again after its activity probe`);
  must(/const gone = await killTree\(\);[^]*?fin\(null, null, [^\n]*, stallKind, gone\)/.test(spawnFn), `${RUN}: the process tree must be gone before the run settles, and an unconfirmed kill must be reported`);
  must(/once\("error", \(\) => \{ if \(!child\.pid\) r\(true\); \}\)/.test(between(runners, "export function treeKiller(", "\n}\n")) && /on\("error", \(e\) => \{ if \(!killing && !child\.pid\) fin\(/.test(spawnFn), `${RUN}: an error event of a started process is a failed kill, never its exit`);
  must(/markResult = \(\) => \{[^]{0,120}cancelWatchdogs\(\);/.test(spawnFn) && /childExited = true;\s*cancelWatchdogs\(\);/.test(spawnFn) && /r\.stopped = true;\s*r\.cancelWatchdogs\?\.\(\);/.test(runners), `${RUN}: a result, an exit and a Stop must cancel every watchdog`);
  must(/return \{[^}]*\bmarkResult, markPoll, markProgress \}/.test(spawnFn), `${RUN}: the handle must offer markPoll() and markProgress()`);
  for (const [name, fn] of [["spawnTracked", spawnFn], ["runLocal", localFn]]) must(/createAwakeClock\(\{ now, sleepGapMs: sleepGap\(tick\) \}\)/.test(fn) && /awake\.read\(\)/.test(fn) && !/setTimeout\([^;]*,\s*max(?:Run)?Ms\)/.test(fn), `${RUN}: ${name}() must count its ceiling in awake time`);
  must(/timedOut = true;\s*inner\.abort\(/.test(localFn), `${RUN}: runLocal() must abort its own request at the ceiling`);
  must((startFn.match(/\bstallTimeoutMs, (?:firstTokenGraceMs, )?maxRunMs, /g) || []).length === 2, `${RUN}: startRun() must pass maxRunMs to spawnTracked() and runLocal()`);
  must(/if \(signal === "poll"\) handle\?\.markPoll\?\.\(\); else if \(signal === "progress"\) handle\?\.markProgress\?\.\(\);/.test(startFn), `${RUN}: every line must be reported as poll or progress`);
  must(/signal = polls\.classify\(ev\);/.test(runners), `${RUN}: polls must be recognized on the raw event`);
  must(/const finish = [^]{0,600}\btimedOut, stallKind,/.test(startFn), `${RUN}: finish() must forward timedOut and stallKind`);
  must(/runCeilingMs\(role, safety, \{ heavy \}\)/.test(methodBody(code, "runProvider")) && /stallTimeoutMs, maxRunMs, \.\.\.\(role === "direct" \? \{ pollStallMs: 0 \} : \{\}\),/.test(methodBody(code, "runProvider")), `${ORCH}: runProvider() must pass the ceiling of its role, and no polling limit to a Direct chat`);
  const cls = between(code, "export function classifyWorkerFailure(", "\n}\n");
  must(cls.includes('return "timeout"') && cls.indexOf('return "timeout"') < cls.indexOf('return "quota"'), `${ORCH}: a hung run must be recognized before quota and other errors`);
  const rw = methodBody(code, "runWorkers");
  must(/failureKind === "timeout"\s*\? \{ \.\.\.item, task: [^\n]*hungRunFeedback\(res/.test(rw) && /if \(failureKind !== "timeout" && \(postRetryKind === "quota" \|\| postRetryKind === "auth" \|\| postRetryKind === "stall" \|\| postRetryKind === "spawn_error" \|\| postRetryKind === "tool_denied"\) && canAutoRecover\(\)\)/.test(rw), `${ORCH}: a hung run gets one corrective retry on the same provider and never a failover`);
  must(/if \(r\.stalled \|\| r\.timedOut\) return \{ ok: false,[^]*?parseLeadReply\(r\.text\)/.test(between(studio, "async function lead(", "function arbitrateShared(")), `${STUDIO}: a stalled or timed-out Lead must fail before its text is read`);
  must(/STUDIO_TIMEOUT_ATTEMPTS = 2;/.test(studio) && /if \(r\.timedOut\) maxAttempts = STUDIO_TIMEOUT_ATTEMPTS;/.test(studio) && /n <= maxAttempts;/.test(studio), `${STUDIO}: a task that hung may be tried twice at most`);
  for (const word of ["cap every loop with a max-iteration or elapsed-time counter that exits non-zero", "--quit-after <frames>"]) must(text.bees.includes(word), `${RULES}: bees must be told "${word}"`);
  const watch = stripJsComments(ctx.text(WATCH) || "");
  const pool = stripJsComments(ctx.text("server/account_pool.mjs") || "");
  must(/if \(isGrokTool\(ev\)\) return grokStep\(ev\);/.test(watch) && /else if \(isGrokTool\(ev\)\) grok\(ev\);\s*else if \(ev\.type === "tool_call"\) cursor\(ev\);/.test(watch), `${WATCH}: Grok Build sends events, so the poll check and the activity check must both read them (else a working Grok bee is ended)`);
  must(/ACCOUNT_ENV_ALIASES = Object\.freeze\(\{ grok: Object\.freeze\(\["GROK_HOME"\]\) \}\)/.test(pool) && /for \(const name of accountEnvNames\(account\.provider\)\) env\[name\] = account\.configDir;/.test(pool) && /ACCOUNT_ENV_NAMES = new Set\(ACCOUNT_PROVIDERS\.flatMap\(accountEnvNames\)\);/.test(runners), `${RUN} and server/account_pool.mjs: a Grok account must set GROK_CONFIG_DIR and GROK_HOME together`);
  must(/SLEEP_COMMAND_RE\.test\(cmd\) \|\| isPollLoop\(cmd\);/.test(watch) && watch.indexOf('return "poll"') < watch.indexOf('? "media" : "command"'), `${WATCH}: a loop that only looks and sleeps is a poll, and toolKind() must ask for that first`);
  must(/return HARMLESS\.has\(word\);/.test(watch) && !/\b(?:npm|node|git|curl|rm|find|xargs|eval|sh|bash)\b/.test(between(watch, "const HARMLESS = new Set([", "]);")), `${WATCH}: only commands that change nothing may stand in a poll loop`);
  try {
    const P = await mod(ctx, WATCH);
    must(P.isPollLoop("for i in $(seq 1 9); do grep -q ok log && break; sleep 5; done") && P.isPollLoop("while ($true) { Start-Sleep 5 }"), `${WATCH}: isPollLoop() must know a loop that only waits`);
    for (const work of ["while true; do npm test; sleep 5; done", "while true; do echo x > log; sleep 5; done", "while true; do echo \"$(npm test)\"; sleep 5; done", "while ($true) { npm test; Start-Sleep 5 }", "sleep 5 && npm test"]) must(!P.isPollLoop(work), `${WATCH}: this is work, not waiting: ${work}`);
  } catch (e) { must(false, `${WATCH}: poll loop self-test failed: ${e?.message || e}`); }
  must(/if \(role === "direct"\) return 0;/.test(watch), `${WATCH}: Direct chat must have no run ceiling`);
  must(/if \(ev\.type === "stream_event"\) return null;/.test(watch), `${WATCH}: Claude's streaming deltas must never count as polls`);
  // v2.12.2: the regular look at real work, and texts that never claim a hang nobody saw
  must(/\bactivityCheckMs = 0\b/.test(spawnFn) && /at >= nextCheck/.test(spawnFn) && /await probe\(child\.pid\)\); \} catch \{ busy = false; \}\s*if \(finished\(\)\) return;\s*const seen = monitor\.check\(/.test(spawnFn), `${RUN}: the activity check runs in awake time, is off unless asked for, and looks again after its probe`);
  must(/if \(seen\.verdict === "stalled"\) endWith\("no_progress", seen\.error\);/.test(localFn), `${RUN}: a local model that repeats itself must end too`);
  must(/activity\?\.observe\(ev\);/.test(runners) && /activity\.observeText\(line\);/.test(startFn) && (startFn.match(/activityCheckMs, onActivityCheck,/g) || []).length === 2, `${RUN}: every CLI event must reach the activity tracker, and startRun() must pass the check on`);
  must(/ACTIVITY_CHECK_SEC = 600;/.test(watch) && /STALLED_CHECKS = 2;/.test(watch) && /d\.madeRealProgress = d\.progressEvents > 0 \|\| d\.writing;/.test(watch), `${WATCH}: a check every 10 minutes, two empty ones end a run, and only counted work is progress`);
  must(!/hung/.test(/export const deadlineError = [^\n]*/.exec(watch)?.[0] || "hung"), `${WATCH}: a time limit must not be reported as a hang`);
  must(/activityCheckMs: activityCheckMsFor\(role\), onActivityCheck: noteCheck,/.test(methodBody(code, "runProvider")), `${ORCH}: runProvider() must check worker bees and show each check`);
  must(/if \(savedSettings\.workerLimitV2122 !== true\) \{\s*if \(saved && this\.state\.settings\.safety\.workerMaxSec === 1800\)/.test(store) && /\n {4}this\.state\.settings\.workerLimitV2122 = true;/.test(store) && /\|\| workerLimitMoved \|\|/.test(store), `${STORE}: only the old 1800 s default is switched off, once`);
  // v1.1.1: Queen, Lead, council and read-only reviewers are judged by their thinking, never by a clock
  must(/if \(role === "direct"\) return 0;\s*if \(role === "council"\) return 0;/.test(watch), `${WATCH}: a council has no run ceiling, so the Queen's limit never ends a seat`);
  must(/if \(savedSettings\.queenLimitV111 !== true\) \{\s*if \(saved && this\.state\.settings\.safety\.queenMaxSec === 900\)/.test(store) && /\n {4}this\.state\.settings\.queenLimitV111 = true;/.test(store) && /\|\| queenLimitMoved \|\|/.test(store), `${STORE}: only the old 900 s default is switched off, once`);
  const probeFn = between(runners, "export async function sampleProcessTreeActivity(", "\n}\n"); const provRun = methodBody(code, "runProvider");
  must(/if \(-not \$a\) \{ Write-Output 'UNKNOWN'; exit 0 \}/.test(probeFn) && /if \(-not \$b\) \{ Write-Output 'UNKNOWN'; exit 0 \}/.test(probeFn), `${RUN}: a process query that failed must print UNKNOWN, never IDLE`);
  must(/if \(res\?\.ok === false\) return null;/.test(probeFn) && /\? false : null;/.test(probeFn) && /catch \{\s*return null;/.test(probeFn) && /const unknown = busy === null;\s*const again = unknown && stallUnknown;\s*stallUnknown = unknown;\s*if \(busy \|\| \(unknown && !again\)\)/.test(spawnFn) && spawnFn.includes("; process activity could not be measured"), `${RUN}: a failed measurement is not an idle process: one more window, then the end with that reason`);
  must(/if \(resetExtensions\) \{ stallExtensions = 0; stallUnknown = false; \}/.test(spawnFn) && (spawnFn.match(/activity\?\.noteOutput\(\);/g) || []).length === 2, `${RUN}: every output starts the silence over and is reported to the activity tracker`);
  must(/createActivityTracker\(\{ thinker: activityThinker \}\)/.test(localFn) && /onActivityCheck, watchTickMs, activityThinker \}\)/.test(startFn), `${RUN}: a local Queen or council seat must be judged as a thinker too`);
  must(/createActivityTracker\(\{ thinker: activityThinker \}\)/.test(startFn) && /\bactivityThinker = false\b/.test(startFn) && /checkActivity, maxStallExtensions, lastTool:/.test(startFn), `${RUN}: startRun() must pass on the thinker mode (off unless asked for) and the limit of silence windows`);
  must(/thinks && readOnly === true\s*\? \{ activityThinker: true, activityCheckMs: activityCheckMsFor\(role, readOnly\), maxStallExtensions: thinkerStallExtensions\(stallTimeoutMs\) \}\s*: thinks \? \{ activityCheckMs: ACTIVITY_CHECK_SEC \* 1000 \}/.test(provRun) && /onActivityCheck: noteCheck, \.\.\.thinkerLimits, \.\.\.councilPoll,/.test(provRun) && /role === "council" && limits\?\.stallMs > 0 \? \{ pollStallMs: limits\.stallMs \}/.test(provRun), `${ORCH}: only a read-only Queen, Lead, council seat or reviewer is judged as a thinker, with at most 60 silent minutes`);
  try {
    const W = await modText(ctx, WATCH); let n = 0;
    const tokens = () => ({ type: "system", subtype: "thinking_tokens", estimated_tokens: 50, estimated_tokens_delta: 50, uuid: `u${++n}` });
    const read = () => { const id = `r${++n}`; return [{ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Read", input: { file_path: "a.js" } }] } }, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "same" }] } }]; };
    /** The verdict of each look; looks = what arrives before it. */
    const play = (looks, o = { thinker: true }, before = []) => { const t = W.createActivityTracker(o); for (const e of before) t.observe(e); const m = W.createActivityMonitor({ tracker: t }); return looks.map((evs, i) => { for (const e of evs) t.observe(e); return m.check({ elapsedMs: (i + 1) * 120_000 }).verdict; }); };
    const all = (list, v) => list.every((x) => x === v); const times = (k, fn) => Array.from({ length: k }, fn); const ping = () => [{ type: "system", subtype: "hook_started" }]; const loop = () => [...read(), ...read(), ...read(), tokens()];
    const replay = tokens();
    must(all(play(times(40, () => [tokens()])), "active") && play([[replay], [replay]])[1] === "waiting", `${WATCH}: growing thinking tokens are work, each event once (Fable shows nothing else while it thinks)`);
    const plain = W.createActivityTracker(); plain.observe(tokens()); plain.observe({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "words\n" } } });
    must(plain.thinker === false && plain.snapshot().softEvents === 0 && play([[tokens()], [tokens()]], {}).join() === "quiet,stalled", `${WATCH}: thinking alone is no work for a bee that edits files`);
    const spun = play(times(5, loop), undefined, read());
    must(spun[0] === "repeating", `${WATCH}: three repeated tool steps outrank new thinking`);
    must(spun.join() === "repeating,repeating,repeating,repeating,stalled", `${WATCH}: five looks in circles end a thinker, not one fewer or more`);
    must(all(play(times(40, () => [])), "waiting") && play([loop(), [], loop(), [], loop(), [], loop(), [], []], undefined, read()).at(-1) === "waiting", `${WATCH}: a silent look is waiting, never one more step in circles`);
    const noisy = play(times(30, ping)); must(all(noisy.slice(0, 29), "waiting") && noisy[29] === "stalled", `${WATCH}: 60 minutes of output without any work end a thinker`);
    const gaps = play(times(30, (_, i) => ((i + 1) % 3 ? ping() : []))); must(all(gaps.slice(0, 29), "waiting") && gaps[29] === "stalled", `${WATCH}: silent looks between status messages must not stretch the 60 minutes`);
    must(all(play([ping(), ...times(40, () => [])]), "waiting"), `${WATCH}: a run that went silent belongs to the silence watchdog`);
    const reasoning = (text) => () => [{ type: "item.completed", item: { id: `i${++n}`, type: "reasoning", text } }];
    must(play(times(6, reasoning("Same thought"))).at(-1) === "stalled" && all(play(times(40, reasoning(""))), "active"), `${WATCH}: the same Codex reasoning under a new item id is a repetition, an item without text is thinking`);
    must([15, 30, 60].map((min) => W.thinkerStallExtensions(min * 60_000)).join() === "3,1,0", `${WATCH}: a silent thinker gets 60 minutes in total, whatever its limit`);
    must(["queen", "lead", "council"].every((r) => W.activityCheckMsFor(r) === 120_000) && W.activityCheckMsFor("reviewer", true) === 120_000 && W.activityCheckMsFor("reviewer") === 600_000 && W.activityCheckMsFor("worker", true) === 600_000 && W.activityCheckMsFor("direct") === 0, `${WATCH}: thinkers are looked at every 2 minutes, worker bees every 10, Direct chat never`);
  } catch (e) { must(false, `${WATCH}: thinker self-test failed: ${e?.message || e}`); }
  must(/\bmanage_task\b/.test(watch) && /if \(d > 0 && d <= sleepGapMs\) awake \+= d;/.test(watch), `${WATCH}: must know agy's manage_task polls and never count sleep as run time`);
  out.push(verdict("workers:run-watchdogs", wd));

  // WRK-40 (v1.1.1): an edit runs the checks of what it changed; the full suites and the pre-ship checklist belong to a release
  const sv = []; const scoped = (ok, detail) => { if (!ok) sv.push(detail); };
  const agents = ctx.text("AGENTS.md") || ""; const agentLine = (start) => agents.split(/\r?\n/).find((l) => l.startsWith(`- ${start}`)) || "";
  scoped(!/DESIGN_RULES\.md` in full/.test(agents) && /only the matching `## Mechanism:` section of `docs\/DESIGN_RULES\.md`/.test(agents), "AGENTS.md: ask for the matching section of the design rules, never for the whole document");
  for (const [start, need] of [["Always:", "scripts/run_guards.mjs"], ["`web/*.js` changed:", "tdz_audit.mjs"], ["Rust, WebView2, Win32, layout, Browser, or CSS changed:", "v131_gpu_design_rules.test.mjs"], ["`src-tauri/` changed:", "cargo test"], ["`tests/guards/` or `docs/DESIGN_RULES.md` changed:", "guards_mutation.test.mjs"], ["Full suites", "are for releases or when explicitly requested"]]) scoped(agentLine(start).includes(need), `AGENTS.md: the line "${start}" must name ${need}`);
  const speed = between(orch, "export const WORKER_SPEED_RULES = [", "].join(");
  scoped(/"- Proof pictures: only when the task asks for visual proof, and then at most 4 full-window screenshots in total/.test(speed) && /Never write zoom, crop or contact-sheet scripts/.test(speed), `${ORCH}: WORKER_SPEED_RULES must limit proof pictures to 4, and only on request`);
  scoped(/"- Whole-project checks \([^"]*\) only when your change touches that part or the task explicitly asks\./.test(speed), `${ORCH}: WORKER_SPEED_RULES must keep whole-project checks out of a small edit`);
  scoped(/"Visual proof: ask a bee for it only when the change is visible[^"]*at most 4 full-window screenshots[^"]*reuse pictures a bee already made/.test(between(orch, "const DELEGATION_RULES = [", "\n];")), `${ORCH}: DELEGATION_RULES must limit visual proof`);
  scoped(/### WRK-08:[^#]*- Rule: Before shipping a release, not after every edit:/.test(ctx.text("docs/DESIGN_RULES.md") || ""), "docs/DESIGN_RULES.md: WRK-08 is a checklist for a release, not for every edit");
  out.push(verdict("workers:scoped-verification", sv));

  // WRK-27 (v2.10.3): question boxes wait in line, typing is safe, answers arrive in order
  const qs = []; const ask = (ok, detail) => { if (!ok) qs.push(detail); };
  const ui = stripJsComments(ctx.text("web/app.js") || ""); const uiFn = (name) => between(ui, `function ${name}(`, "\n}\n");
  const dockFn = uiFn("renderChoiceDockFor");
  ask(/dockEl\._choiceSig === sig && dockEl\.firstElementChild && \(!force \|\| focused\)/.test(dockFn) && /syncChoiceQueueBadgeInPlace\(dockEl, queued\);\s*return;/.test(dockFn), "web/app.js: an unchanged question box with the focus inside must never be rebuilt");
  ask(/const focusedOther = sameCard && /.test(dockFn), "web/app.js: the cursor may only return to the same card");
  ask(/msg: pending\[0\]/.test(uiFn("activeChoiceForThread")) && /choiceAnswerChangeable\(msgs, reopen\.messageId\)/.test(uiFn("activeChoiceForThread")), "web/app.js: the oldest open card is shown, after an answer the user is changing");
  ask((uiFn("bindChoiceDock").match(/shownChoice\(dockEl, tid\)/g) || []).length === 3, "web/app.js: input, click and keys in the question box must go through shownChoice()");
  ask(/keepSettledChoices\(st\.messages, busySince\);\s*S\.st = st;/.test(ui) && /if \(q && isOldChoice\(d\.threadId, d\.id, q\)\) return;/.test(ui), "web/app.js: a late snapshot or event must not bring an answered card back");
  const keep = uiFn("keepSettledChoices");
  ask(/choiceRevision\(m\.meta\.questions\) < choiceRevision\(questions\)\) m\.meta = /.test(keep) && /since > at && !S\.threadLoads\?\.has\(threadId\)\) settledChoices\.delete\(id\)/.test(keep) && /choiceRevision\(questions\) < Math\.max\(choiceRevision\(shown\), /.test(uiFn("isOldChoice")) && !/status === "pending"/.test(uiFn("settleChoice")), "web/app.js: a changed answer must win over every older state of its card, and confirmed cards must be forgotten");
  const respond = methodBody(code, "respondQuestions");
  ask(/const resolvedAt = Math\.max\(Date\.now\(\), \(Number\(card\.resolvedAt\) \|\| 0\) \+ 1\);/.test(respond) && (respond.match(/ok: true, status: "\w+",(?: replyText,)? resolvedAt,/g) || []).length === 4, `${ORCH}: every settled card must return a rising resolvedAt`);
  ask(/findIndex\(\(q\) => !q\.bypassHold\)/.test(methodBody(code, "queueBehindCardReplies")) && /this\.queueBehindCardReplies\(threadId, \{ \.\.\.item, bypassHold: true \}\)/.test(methodBody(code, "queueCardReply")) && !/\.unshift\(/.test(respond + methodBody(code, "respondPermission") + methodBody(code, "resumeAfterUpdate")), `${ORCH}: answers must keep the order of the clicks (queueCardReply)`);
  ask(/!overrideCards && !list\[0\]\?\.bypassHold && \(this\.hasPendingQuestions/.test(methodBody(code, "drainQueue")), `${ORCH}: another open card must never hold back an answer`);
  ask(/this\.openQuestions\(threadId\), \.\.\.this\.unreadAnsweredQuestions\(threadId\)\]\.map\(questionKey\)/.test(methodBody(code, "offerQuestions")) && /return !asked\.has\(key\) && Boolean\(asked\.add\(key\)\);/.test(methodBody(code, "offerQuestions")), `${ORCH}: a question that is already open must not be added again`);
  ask((code.match(/openQuestions: this\.openQuestions\(threadId\)/g) || []).length === 3 && (code.match(/if \(openCards\) lines\.push\(openCards\);/g) || []).length === 2, `${ORCH}: every Queen prompt must name the open question cards`);
  out.push(verdict("workers:question-queue", qs));

  // WRK-29 (v2.12.0): a job that goes round in circles stops and asks, once, with buttons only the server understands
  const LOOP = "server/stuck_loop.mjs"; const st = contractProblems(ctx, ["STUCK_TRIGGERS", "STUCK_EXCLUDED", "STUCK_ACTIONS", "STUCK_TAIL_MAX_CHARS"]); const stuck = (ok, detail) => { if (!ok) st.push(detail); };
  const loop = stripJsComments(ctx.text(LOOP) || ""); const act = methodBody(code, "respondStudioAction"); const clicked = between(studio, "async function stuckAction(", "\n  }\n"); const sealRun = between(studio, "async function runWaxSeal(", "\n  }\n"); const task = between(studio, "async function runTask(", "function waitForAsset(");
  stuck(/const same = Boolean\(before && !before\.excluded && now\.signature && now\.signature === before\.signature && now\.diffHash && now\.diffHash === before\.diffHash\);/.test(loop) && /if \(!now \|\| now\.excluded\) return \{ stop: false/.test(loop), `${LOOP}: try 3 is only skipped for the same error and the same change that is not empty, and excluded kinds never count`);
  stuck(/const stuck = decideTask\(tries, \{ last: n >= maxAttempts \}\);/.test(task) && /const again = n < maxAttempts && !stuck\.stop;/.test(task) && /excludedKind\(\{ failureKind: r\.failureKind, timedOut: r\.timedOut, stalled: r\.stalled, conflict \}\)/.test(task), `${STUDIO}: runTask() must ask decideTask() after every failed try`);
  stuck(/failure = \{ \.\.\.sealFailureOf\(c\.label, r\.result, r\.reason, \{ scrub \}\), at: now\(\) \}/.test(sealRun) && /if \(!r\.ok && !excludedKind\(\{ \.\.\.r\.result, stopped: [^}]*\}\)\) failure = /.test(sealRun) && /failure \?\?= null;/.test(sealRun), `${STUDIO}: a failed Wax Seal must keep its real error, but nothing of the excluded kinds and never an older one`);
  const view = between(studio, "function jobView(", "\n  }\n");
  stuck(/waxSeal: s\.waxSeal/.test(view), `${STUDIO}: jobView() was not found, so nobody can say what reaches /api/state (HST-06)`);
  stuck(!/sealFailure|\bstuck\b|\.tail\b/.test(view), `${STUDIO}: raw check output must not reach /api/state (HST-06)`);
  const own = between(studio, "async function attemptDiffHash(", "\n  }\n"); const requeue = between(studio, "function requeueStuck(", "\n  }\n");
  stuck(/snapshotId && filesBefore \? await changedSince\(snapshotId\) : null;\s*if \(!files\) return null;/.test(own) && /if \(from !== to\) own\.push\(/.test(own) && /if \(snapshotId && n <= 2\) filesBefore = await changedSince\(snapshotId\);/.test(task), `${STUDIO}: in the project folder a try only answers for what it changed itself`);
  stuck(/waits\.get\(t\.id\)\.some\(\(id\) => again\.has\(id\)\)/.test(requeue) && /taskWaits\(/.test(requeue) && !/t\.status === "skipped"\)\.map/.test(requeue), `${STUDIO}: a retry runs the stuck task and what needs it, never every skipped sibling`);
  const L = await import(pathToFileURL(path.join(ctx.root, LOOP)).href); const bare = L.sealFailureOf("test", { stdout: "> x@1 test\n", stderr: "" }, "exit code 1");
  stuck(/!NOISE_LINE_RE\.test\(l\) && !EMPTY_LINE_RE\.test\(l\)/.test(loop) && bare.signature === "" && L.failureSignature({ text: "Error: x" }) !== "", `${LOOP}: a bare exit code is no evidence of the same error`);
  const appJs = stripJsComments(ctx.text("web/app.js") || ""); const keys = between(appJs, "function bindChoiceDock(", "\n}\n");
  stuck((keys.match(/runChoiceAction\(dockEl, tid, msg, draft, idx\)/g) || []).length === 2 && /submitChoiceCard\(/.test(between(appJs, "function runChoiceAction(", "\n}\n")), "web/app.js: a click, 1 to 3 and Enter all run the button of a stuck card at once");
  stuck(/if \(userInitiated !== true\) throw httpError\(403/.test(clicked) && /if \(e\.settled \|\| /.test(clicked) && (studio.match(/stuckAction\(/g) || []).length === 1 && (code.match(/studio\.stuckAction\([^\n]*\{ userInitiated: true, threadId/g) || []).length === 2 && (code.match(/studio\.stuckAction\(/g) || []).length === 2 && /studio\.stuckAction\(/.test(methodBody(code, "goOnStudio")) && (code.match(/this\.goOnStudio\(/g) || []).length === 1 && /this\.goOnStudio\(/.test(methodBody(code, "decideTurn")), `${STUDIO}: a stuck card only works through the user's own click, once`);
  stuck(/if \(card\.action\) return this\.respondStudioAction\(/.test(methodBody(code, "respondQuestions")) && /if \(change === true\) throw/.test(act) && /if \(card\.status !== "pending"\) throw/.test(act) && /this\.studioActionClaims\.add\(msg\.id\);/.test(act) && act.indexOf("studioActionClaims.add") < act.indexOf("await "), `${ORCH}: the click is claimed before anything can wait, and it cannot be changed later`);
  stuck(!/dispatchItem|newQueueItem|chatProtocolSwitch|deliverChoiceAnswer/.test(act), `${ORCH}: a stuck card runs a server action, never chat text`);
  stuck(/!q\.action &&/.test(between(ctx.text("server/v2_routes.mjs") || "", "function pendingQuestionCards(", "\n}\n")) && /q && !q\.action && q\.status !== "pending"/.test(methodBody(code, "latestSettledChoiceCard")), "server/v2_routes.mjs: a stuck card stays on the desktop and never becomes a changeable answer");
  stuck(/used: Math\.max\(0, Math\.trunc\(Number\(job\.spent\?\.launches\) \|\| 0\)\)/.test(between(studio, "async function investigate(", "const run = ")) && /if \(stuck && \(job\.spent\?\.launches \|\| 0\) >= studioLaunchLimit\(/.test(between(studio, "function resumeJob(", "registry.restore")), `${STUDIO}: a stuck card never refills the job's launch limit`);
  out.push(verdict("workers:stuck-loop-card", st));

  // WRK-30 (v2.12.2): a refused tool call is retried, then moved to another seat, then paused; it never fails a job
  const DEN = "server/tool_denied.mjs"; const dn = []; const refused = (ok, detail) => { if (!ok) dn.push(detail); };
  const lead = between(studio, "async function lead(", "function arbitrateShared("); const deny = stripJsComments(ctx.text(DEN) || ""); const rwd = methodBody(code, "runWorkers");
  refused(/if \(r\.failureKind === "tool_denied"\) \{[^]*?STUDIO_MAX_ATTEMPTS\) continue;\s*parkJob\(ctx,[^\n]*\s*return \{ ok: false, halted: true \};/.test(lead) && lead.indexOf('r.failureKind === "tool_denied") {') < lead.indexOf("parseLeadReply(r.text)") && /pickLead\(st, \{[^\n]*refused: refusedSeats\(\) \}\);/.test(lead), `${STUDIO}: a Lead that was refused a tool must be asked again, then another seat, then the job is parked, before its text is read`);
  refused(/if \(n >= maxAttempts\) return endDenied\(/.test(task) && /if \(r\.toolDenied\) return endDenied\(/.test(task) && /r\.failureKind === "tool_denied" \? deniedFeedback\(r\)/.test(task) && /refusedSeats: \[\.\.\.denials\]\.filter\(\(\[, c\]\) => c >= 2\)/.test(task), `${STUDIO}: a worker's second try must name the refused path, and a second refusal must take the seat out`);
  refused(/if \(denied\.length && !\(await anythingFinished\(ctx, denied\)\)\) \{[^\n]*\s*const why = [^\n]*\s*for \(const id of denied\) requeueStuck\(ctx\.id, id\);\s*closeJob\(ctx, "parked",[^\n]*\s*return;\s*\}[^]*?closeJob\(ctx, "failed", `Studio job failed: \$\{oneLine\(Object/.test(studio), `${STUDIO}: a job with a refused tool and no result must be parked before it can be closed as failed`);
  refused((studio.match(/failureKind === "tool_denied" \? partialText\(/g) || []).length + (studio.match(/said && r\.failureKind === "tool_denied" \? partialText\(said\)/g) || []).length >= 2, `${STUDIO}: unfinished text must be labelled as partial`);
  refused(/failureKind === "tool_denied"\) && canAutoRecover\(\)/.test(rwd) && /\[Retry note: \$\{deniedFeedback\(res\)\}\]/.test(rwd), `${ORCH}: a plain bee must get one more try with the refused path named`);
  refused(/const about = agyWorktreeNote\(cwd, this\.gitFactsAt\.get\(cwd\)\);/.test(methodBody(code, "runProvider")) && /\`\.git\` is off limits/.test(ctx.text(DEN) || "") && !/add-dir|"allow"|read_file\(/.test(deny), `${ORCH}: agy in a worktree must be told that .git is off limits, and never get access to the main one`);
  try {
    const { classifyWorkerFailure } = await mod(ctx, ORCH); const { createStreamParser } = await mod(ctx, "server/runners.mjs"); const D = await mod(ctx, DEN);
    const end = (response, after) => { const p = createStreamParser("agy"); const step = (o) => p.push(JSON.stringify({ event: "step_update", step_update: o }));
      step({ step_index: 1, step_type: "agent_response", text_delta: "First I look." });
      step({ step_index: 2, step_type: "tool", state: "ERROR", tool_name: "read_file", tool_info: { parameters: { Content: "PASTED FILE TEXT", CommandLine: "type notes", AbsolutePath: "C:/x/.git" }, error: { message: "permission check failed: user denied permission" } } });
      if (after) step({ step_index: 3, step_type: "agent_response", text_delta: after });
      p.push(JSON.stringify({ event: "result", result: { status: "SUCCESS", response, denied_actions: ["ReadFile"] } })); return p.finish(); };
    const cut = end("First I look."); const whole = end("All done.", "All done.");
    refused(cut.isError && /C:\/x\/\.git/.test(cut.error) && !/PASTED|type notes/.test(JSON.stringify([cut.error, cut.deniedTools])) && !whole.isError && whole.text === "All done.", "server/runners.mjs: text from before a refused call is never an answer, text after it is");
    refused(classifyWorkerFailure({ ok: false, error: cut.error, deniedActions: cut.deniedActions, deniedTools: cut.deniedTools }) === "tool_denied" && /read_file on C:\/x\/\.git/.test(D.deniedFeedback(cut)), `${DEN}: the refusal must be recognised and the path named`);
  } catch (e) { dn.push(`${DEN}: self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:tool-denied", dn));

  // WRK-31 (v2.12.2): Codex trusts exactly its own folders, never "*", and nobody's git config is written
  const SUB = "server/subprocess.mjs"; const gd = []; const safe = (ok, detail) => { if (!ok) gd.push(detail); };
  const sub = stripJsComments(ctx.text(SUB) || ""); const runnersSrc = stripJsComments(ctx.text("server/runners.mjs") || "");
  safe(/const env = provider\.runner === "codex" \? withSafeGitDirs\(baseEnv, cwd\) : baseEnv;/.test(runnersSrc) && (runnersSrc.match(/withSafeGitDirs\(/g) || []).length === 1, "server/runners.mjs: a Codex run, and only a Codex run, gets the safe folders");
  safe(/const runArgs = provider\.runner === "codex" \? withCodexGitKeys\(args, env\) : args;/.test(runnersSrc) && /spawnTracked\(provider\.binPath, runArgs, \{/.test(runnersSrc) && !/shell_environment_policy(?!\.set\.\$\{k\}=)/.test(sub + runnersSrc), "server/runners.mjs: the names Codex may filter are put back one by one, and the user's own policy is never replaced");
  safe(/v\.includes\("\*"\)/.test(topFn(sub, "safeDirValue")), `${SUB}: a folder that could mean more than itself is never trusted`);
  for (const [rel] of ctx.files) if (/^(?:server|scripts)\/.*\.mjs$/.test(rel) && /safe\.directory\s*=|"safe\.directory",\s*"\*"|"config",\s*"--(?:global|system)"/.test(stripJsComments(ctx.text(rel) || ""))) safe(false, `${rel}: never trust every folder, and never write the user's git config`);
  try {
    const S = await mod(ctx, SUB); const before = { PATH: "x", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.quotepath", GIT_CONFIG_VALUE_0: "off" };
    const here = path.join(ctx.root, "server"); const env = S.withSafeGitDirs(before, here, { platform: "win32" }); const n = Number(env.GIT_CONFIG_COUNT || 0);
    const values = Array.from({ length: n }, (_, k) => [env[`GIT_CONFIG_KEY_${k}`], env[`GIT_CONFIG_VALUE_${k}`]]);
    safe(values.every(([k, v]) => k && v !== undefined) && values[0]?.[0] === "core.quotepath" && values.slice(1).every(([k, v]) => k === "safe.directory" && !/[*\\]/.test(v)) && before.GIT_CONFIG_COUNT === "1", `${SUB}: new entries follow the old ones without a gap, as exact folders with forward slashes`);
    safe(S.withSafeGitDirs(before, here, { platform: "linux" }) === before, `${SUB}: other systems are left alone`);
  } catch (e) { gd.push(`${SUB}: self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:codex-safe-git-dirs", gd));

  // WRK-32 (v2.12.2): a typed stop order reaches the Studio job, and her actions run on every kind of turn
  const CP = "server/chat_protocol.mjs"; const so = []; const stops = (ok, detail) => { if (!ok) so.push(detail); };
  const typed = methodBody(code, "typedStopOrder"); const byOrder = methodBody(code, "stopByOrder"); const stopT = methodBody(code, "stopThread"); const actions = methodBody(code, "executeWorkerActions"); const submit = methodBody(code, "submitMessage");
  stops(/options\.scheduled === true \|\| options\.autonomous === true \|\| options\.planRun === true/.test(typed) && /typeof options\.chatText !== "string"\) return null;\s*return detectStopOrder\(options\.chatText\);/.test(typed) && (code.match(/detectStopOrder\(/g) || []).length === 1, `${ORCH}: only words the user typed are an order to stop`);
  stops(/this\.stopThread\(threadId, \{ except: turn \}\)/.test(byOrder) && !/stopAll|end_now|setProtocol/.test(byOrder) && (code.match(/this\.stopByOrder\(/g) || []).length === 2 && submit.indexOf("this.typedStopOrder(options)") >= 0 && submit.indexOf("this.typedStopOrder(options)") < submit.indexOf("this.refuseFullQueue(") && /studio/.test(stopT), `${ORCH}: the order takes the path of the chat's own Stop button, in a busy chat too`);
  stops(/errors\.length \? `Not everything stopped\. Still running:/.test(stopT) && /stopFailed: true/.test(stopT), `${ORCH}: "Stopped" is only said when everything really stopped`);
  stops((code.match(/this\.executeWorkerActions\(/g) || []).length === 1 && (code.match(/await this\.runQueenActions\(threadId, parsed, /g) || []).length === 5 && /runQueenActions\?\.\(ctx\.threadId, parsed, \{ turn: ctx\.turn, fromUser: false, ownJob: ctx\.id \}\)/.test(studio), `${ORCH}: every kind of Queen turn must carry out her WORKER_ACTIONS through runQueenActions()`);
  stops(/this\.studio\.stopJob\(job, "now", \{ by: fromUser \? "user" : "queen" \}\)/.test(actions) && /reason: fromUser \? "chat" : "queen"/.test(actions) && /stoppedBy: "queen"/.test(methodBody(code, "stopInfo")) && /if \(!fromUser\) return \{ ok: false/.test(actions) && actions.indexOf("if (!fromUser)") < actions.indexOf('"cancel_queued"') && actions.indexOf('"cancel_queued"') > 0, `${ORCH}: she can stop the open job, and only a message of the user lets her touch queued messages or files; her own stop is never called the user's`);
  stops(/readOnly: readOnly \|\| this\.mode\(threadId\) === "readonly"/.test(methodBody(code, "runQueenActions")), `${ORCH}: runQueenActions() reads Read-Only from the chat itself`);
  stops(stopT.indexOf("new Set(this.queenRunsOf(threadId))") > 0 && stopT.indexOf("new Set(this.queenRunsOf(threadId))") < stopT.search(/\bawait\b/), `${ORCH}: stopThread() lists the runs it ends before its first wait`);
  try {
    const C = await mod(ctx, CP);
    stops(["stop everything", "Stop all bees!", "no wait, stop everything now", "please stop everything"].every((t) => C.detectStopOrder(t)), `${CP}: the plain order must be understood`);
    stops(["stop everything from flickering", "should I stop everything?", "did you stop everything?", "`stop everything`", '"stop everything" is what it said', "stop everything but the docs bee", "stop everything if the build fails", "stop everything, just keep the docs bee", "stop everything, leave the docs bee running", "stop everything other than the docs bee", "kill all tasks", "stop all animations", "do not stop everything"].every((t) => C.detectStopOrder(t) === null), `${CP}: questions, quotes, code, conditions, spared bees and ordinary requests are no order`);
    const { hideQuotedMarks, showQuotedMarks } = await mod(ctx, "server/wave_planner.mjs"); const names = ["DISPATCH_PLAN", "PLANNED_OPS", "PERMISSION_REQUESTS", "USER_QUESTIONS", "QUICK_LAUNCH", "WORKER_ACTIONS", "APP_LOOKUP", "APP_ACTIONS", "PROJECT_MEMORY", "DEPT_DISPATCH"];
    const marks = /^const ACTION_MARK_RE = (.*)$/m.exec(ctx.text("server/wave_planner.mjs") || "")?.[1] || "";
    stops(names.every((m) => new RegExp(`\\b${m}\\b`).test(marks.replace(/\\b/g, " "))), "server/wave_planner.mjs: every section that does something is in ACTION_MARK_RE");
    stops(names.every((m) => [`> ${m}: []`, `    ${m}: []`, `\`\`\`\n${m}: []\n\`\`\``].every((t) => { const h = hideQuotedMarks(t); return !h.includes(m) && h.length === t.length && showQuotedMarks(h) === t; }) && hideQuotedMarks(`${m}:\n\`\`\`json\n[]\n\`\`\``).startsWith(m)), "server/wave_planner.mjs: a quoted marker is only text, a real section still counts");
    stops(/const s = hideQuotedMarks\(taken\.text\);/.test(code) && /takeMarker\(reply, "DEPT_DISPATCH", \{ find: hideQuotedMarks \}\)/.test(studio), `${ORCH}: every section of her reply is read without its quotes`);
  } catch (e) { so.push(`${CP}: self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:stop-order", so));

  // WRK-33 (v2.12.2): the label of a protocol card is its target
  const RU = "web/render_utils.js"; const pl = []; const label = (ok, detail) => { if (!ok) pl.push(detail); };
  try {
    const R = await mod(ctx, RU); const card = (p) => R.permissionCardHtml({ id: "m", meta: { permission: { kind: "switch_protocol", status: "pending", label: "x", ...p } } });
    label(/Switch to Full Tilt/.test(card({ protocol: "full_tilt" })) && !/Switch to Normal/.test(card({ protocol: "full_tilt" })) && /Switch to Normal/.test(card({})) && /END NOW/.test(card({ protocol: "end_now", userEndNow: true })) && !/END NOW/.test(card({ protocol: "end_now" })), `${RU}: the button must name the protocol the server switches to`);
    label(/Switched to Full Tilt/.test(card({ protocol: "full_tilt", status: "allowed", scope: "always" })) && !/Allowed for good/.test(card({ protocol: "normal", status: "allowed", scope: "always" })), `${RU}: the result must name the protocol too`);
  } catch (e) { pl.push(`${RU}: self-test failed: ${e?.message || e}`); }
  label(/const landed = perm\.kind === "switch_protocol" && !perm\.protocol \? \{ protocol: this\.store\.getProtocol\(\) \} : \{\};/.test(code), `${ORCH}: a card without a target must keep the protocol the hive is really in`);
  for (const rel of ["web/remote_companion.js", "web/v2_options_panel.js"]) label(!/Switch to (?:Normal|Full Tilt)/.test(stripJsComments(ctx.text(rel) || "")), `${rel}: no view draws a protocol label of its own`);
  out.push(verdict("workers:protocol-card-label", pl));

  // WRK-34 (v2.13.0): a special job starts with a link, a file or its own command, never with ordinary words, and no send path loses a message
  const CAP = "server/capabilities.mjs"; const cc = []; const caps = (ok, detail) => { if (!ok) cc.push(detail); };
  try {
    const C = await mod(ctx, CAP); const RT = await mod(ctx, "server/router.mjs"); const X = await mod(ctx, "server/extensions.mjs");
    const seat = (id) => ({ id, label: id, available: true, enabled: true, prio: "normal", tier: "flagship" }); const providers = { gemini: seat("gemini"), claude: seat("claude"), codex: seat("codex") }; const keys = { openai: true, gemini: true };
    for (const text of OLD_TRIGGER_PHRASES) caps(C.detectCapabilities(text).ids.length === 0 && C.resolveCapabilityRoute({ text, providers, keys }).action === "none", `${CAP}: ordinary words must go to Queen Bee: "${text}"`);
    caps(C.detectCapabilities("see https://youtu.be/abcdefgh").ids[0] === "youtube" && C.detectCapabilities("read a.pdf").ids[0] === "pdf_vision" && C.detectCapabilities("hear b.mp3").ids[0] === "video_audio", `${CAP}: links and files are still recognised`);
    for (const [cmd, capability] of [["/review", "code_review"], ["/research", "web_research"], ["/image", "image_gen"], ["/chart", "data_viz"]]) {
      caps(RT.RESERVED_SLASH_COMMANDS.includes(cmd) && RT.SLASH_COMMANDS.some((r) => r.cmd === cmd) && X.BUILTIN_SLASH_TOKENS.includes(cmd.slice(1)) && X.findSkillForSlash([{ id: `a:${cmd.slice(1)}`, slug: cmd.slice(1), name: cmd.slice(1), source: "project", enabled: true }], cmd) === null, `server/router.mjs: ${cmd} must stay reserved, so no skill can take its name`);
      for (const o of [{}, { settings: { smartRouting: false } }, { directModel: { providerId: "codex", model: "" } }]) { const r = C.resolveCapabilityRoute({ text: `${cmd} x`, providers, keys, ...o }); caps(r.capability === capability && ["auto", "pick"].includes(r.action), `${CAP}: ${cmd} must work with the switch off and with a pinned model`); }
      caps(RT.capabilityCommandPrompt(RT.parseSlash(`${cmd} /high the x`)) === "/high the x" && !RT.parseSlash(`${cmd} the x`).text.includes(cmd), `server/router.mjs: no model may see ${cmd}`);
    }
    caps(["/queen", "/deep", "/batch", ...Object.keys(RT.SLASH_PROVIDERS), ...Object.keys(RT.SLASH_EFFORT)].every((c) => RT.isBuiltinSlash(c) && X.BUILTIN_SLASH_TOKENS.includes(c.slice(1))), "server/router.mjs: every command of Royal-Swarm is reserved in both places");
  } catch (e) { cc.push(`${CAP}: self-test failed: ${e?.message || e}`); }
  caps(/export const BUILTIN_SLASH_TOKENS = Object\.freeze\(RESERVED_SLASH_COMMANDS\.map\(/.test(ctx.text("server/extensions.mjs") || ""), "server/extensions.mjs: the reserved names come from the one list in server/router.mjs");
  const sendRoute = ctx.text("server/index.mjs") || "";
  caps(/if \(r\.action === "refuse"\) return send\(res, 400, \{ error: r\.message \}\);/.test(sendRoute) && /const words = command\?\.command \? capabilityCommandPrompt\(command\) : body\.text;/.test(sendRoute) && /const payload = \{ text: body\.text, prompt, /.test(sendRoute), "server/index.mjs: a refused command saves nothing, the model gets the text without the command, the chat keeps it");
  const posts = [...appJs.matchAll(/\/message`/g)].map((m) => appJs.slice(m.index, m.index + 420));
  caps(posts.length >= 6 && posts.every((p) => /\.needsChoice\)/.test(p) || /^[^\n]*(?:handoffNotes: true|\.\.\.p\.(?:payload|body), capabilityChoice) \}/.test(p)), "web/app.js: every send must handle the answer \"choose a model\" (needsChoice), or the message is lost");
  caps(/S\.capDeclined\.set\(p\.threadId, capSendKey\(p\.payload\)\);/.test(between(appJs, "function cancelCapPicker(", "\n}\n")) && (appJs.match(/cancelCapPicker\(\);/g) || []).length === 2 && (appJs.match(/S\.capDeclined\.get\([\w.]+\) === capSendKey\(\w+\)\) \w+\.capabilityChoice = \{ bypass: true \};/g) || []).length === 2, "web/app.js: a message sent again unchanged after Cancel goes to Queen Bee, it never opens the card twice");
  out.push(verdict("workers:explicit-capability-commands", cc));

  // WRK-38 (v2.13.0): nothing a council reads is cut off, and nothing it wrote is lost
  const CO = "server/council.mjs"; const councilSrc = stripJsComments(ctx.text(CO) || ""); const cf = []; const fits = (ok, detail) => { if (!ok) cf.push(detail); };
  const runC = topFn(councilSrc, "runCouncil"); const prompts = topFn(councilSrc, "buildPrompts");
  fits(/if \(bytes\(prompt\) > room\) throw new CouncilStop\("prompt_too_big"/.test(runC) && runC.indexOf("bytes(prompt) > room") < runC.indexOf("await Promise.all(jobs.map("), `${CO}: every prompt of a round is measured before its first seat starts`);
  fits(/const fit = evidenceFit\(/.test(runC) && runC.indexOf("const fit = evidenceFit(") < runC.indexOf("await round("), `${CO}: evidence that does not fit is refused before any quota is spent`);
  fits(prompts.length > 500 && !/(?<!runId)\.slice\(|\bclip\(|substring\(|oneLine\([^)]*text/.test(prompts), `${CO}: a prompt never holds a shortened report`);
  fits(/if \(!signal\?\.aborted\) persist\(\);\s*\}\)\);/.test(runC) && /history\.push\(entry\);[^]*?persist\(\);\s*await Promise\.all/.test(runC), `${CO}: every answer is saved when it arrives, so a restart loses none`);
  fits(/limits: \{ stallMs: seat\.quietMs \}/.test(runC) && /limits: \{ stallMs: COUNCIL_META\[kind\]\.quietMs \}/.test(runC) && !/\bturnMs\b|\bmaxRunMs\b/.test(runC), `${CO}: each council brings its own silence limit and no fixed time`);
  const presets = stripJsComments(ctx.text("server/council_presets.mjs") || "");
  fits([["fac", 15], ["hc", 30], ["qrc", 60]].every(([k, min]) => new RegExp(`\\b${k}: Object\\.freeze\\(\\{[^\\n]*\\bquietMs: ${min} \\* MIN \\}\\)`).test(presets)) && !/\bturnMs\b/.test(presets), "server/council_presets.mjs: quietMs is 15, 30 and 60 minutes");
  const qaSrc = stripJsComments(ctx.text("server/parallel_qa_service.mjs") || ""); const csSrc = stripJsComments(ctx.text("server/council_service.mjs") || "");
  fits(/const limits = \{ stallMs: COUNCIL_META\[o\.kind\]\.quietMs \};/.test(qaSrc) && !/\bmaxRunMs\b|\bminutesPerTurn\b/.test(qaSrc + csSrc), "server/parallel_qa_service.mjs and server/council_service.mjs: a live test has a silence limit only, and no card promises minutes");
  fits(/error: late \? r\.error \|\| "stopped: no output or progress"/.test(csSrc), "server/council_service.mjs: a seat that was stopped shows the real reason");
  try {
    const C = await mod(ctx, CO); const P = await mod(ctx, "server/council_presets.mjs"); const seats = P.defaultCouncil().presets.hc.seats;
    fits(C.evidenceFit({ seats, rounds: 3, evidence: "x".repeat(20_000) }).ok && !C.evidenceFit({ seats, rounds: 3, evidence: "x".repeat(190_000) }).ok, `${CO}: evidenceFit() must know the limit`);
    fits(["fac", "hc", "qrc"].map((k) => P.COUNCIL_META[k].quietMs / 60_000).join() === "15,30,60", "server/council_presets.mjs: 15, 30 and 60 silent minutes per turn");
  } catch (e) { cf.push(`${CO}: self-test failed: ${e?.message || e}`); }
  out.push(verdict("workers:council-reports-fit", cf));

  // WRK-35 (v2.13.0): Fable always gets to its answer, and no code check starts without the change
  const ft = []; const last = (ok, detail) => { if (!ok) ft.push(detail); }; const RN = "server/runners.mjs"; const rn = stripJsComments(ctx.text(RN) || ""); const two = methodBody(code, "runWithFinalTurn");
  last(/maxTurns: FABLE_TOOL_CAP, limits: \{ \.\.\.limits, maxRunMs: limitMs - reserve \}/.test(two) && /fableBudgetNote\(limitMs\)/.test(two), `${ORCH}: Fable's first run has a call budget in its prompt, a cap on its command and time kept back`);
  last(/prompt: FABLE_FINAL_PROMPT, resume: first\.sessionId, noTools: true/.test(two), `${ORCH}: the last turn resumes the same session with every tool off`);
  last(/const capped = role === "council" && readOnly && [^\n]*fable/i.test(code) && /const FABLE_FINAL_PROMPT = "ANSWER NOW\./.test(code), `${ORCH}: the cap holds for every read-only council turn of Fable`);
  last(/a\.push\("--tools", noTools \? "" :/.test(rn) && /a\.push\("--max-turns", String\(maxTurns\)\)/.test(rn), `${RN}: the cap and the tool-free turn must reach the command line`);
  last(/if \(stage === "code_check" && !prompt\.includes\(evidence\)\) throw new CouncilStop\("evidence_missing"/.test(runC) && /if \(stage === "code_check" && !evidence\.trim\(\)\) return \{ ok: false, error: "evidence_required"/.test(runC), `${CO}: no seat of a code check starts without the frozen change in its prompt`);
  out.push(verdict("workers:council-final-turn", ft));

  // WRK-41 (v1.1.4): a read-only task that has to run commands goes to a seat that can, or nowhere
  const sh = []; const shell = (ok, detail) => { if (!ok) sh.push(detail); }; const DI = "server/discovery.mjs"; const di = stripJsComments(ctx.text(DI) || ""); const st41 = stripJsComments(ctx.text("server/studio.mjs") || "");
  shell((di.match(/readOnlyShell: true/g) || []).length === 1 && /\n  codex: \{(?:(?!\n  \},)[^])*?readOnlyShell: true/.test(di), `${DI}: only Codex has a shell that cannot write`);
  shell(/CLAUDE_READONLY_TOOLS = "(?![^"]*(?:Bash|mcp))[^"]+"/.test(rn), `${RN}: read-only Claude runs with bypassPermissions, so it never gets Bash`);
  shell(/if \(needsReadOnlyShell\(item\) && p\.readOnlyShell !== true\) return no\(/.test(methodBody(code, "pickNamedSeat")) && /const shellOnly = !manual && needsReadOnlyShell\(item\);/.test(methodBody(code, "pickWorkerSeat")) && /filter\(\(p\) => p\?\.readOnlyShell !== true\)\.map\(/.test(methodBody(code, "pickWorkerSeat")), `${ORCH}: a named seat without a read-only shell is refused before it starts, and an automatic pick never lands on one`);
  shell(/\(t\.needsShell === true \? \{ needsShell: true \} : \{\}\)/.test(st41) && /readOnly && brief\.needsShell \? \{ needsShell: true \}/.test(st41) && /"needsShell": false/.test(st41), "server/studio.mjs: needsShell is offered to the Lead, saved with the task and reaches the seat choice");
  out.push(verdict("workers:read-only-shell", sh));

  // WRK-42 (v1.1.10): SAVE counts for the model that really runs, in every picker, again before a retry, and in scheduled work
  const sl = []; const save = (ok, detail) => { if (!ok) sl.push(detail); }; const RT = "server/router.mjs"; const SC = "server/scheduler.mjs";
  const fnIn = (name) => between(router, `function ${name}(`, "\n}\n");
  save(/fable\.prio === "save"/.test(fnIn("fableModelBlock")) && /!eligible\(fable\)/.test(fnIn("fableModelBlock")) && /isExhausted\(fable, role, state\)/.test(fnIn("fableModelBlock")) && !/providerId/.test(fnIn("fableModelBlock")), `${RT}: fableModelBlock() must check SAVE, sign-in and caps of the Fable seat, and only refuse, never name another seat`);
  for (const name of ["pickQueen", "pickNativeFirstQueenFallback", "leadBlock", "pickCoordinator", "pickScout", "workerSeatBlock", "pickFrom"]) save(/fableModelBlock\(state, /.test(fnIn(name)), `${RT}: ${name}() must ask fableModelBlock() before it takes the Claude seat`);
  save(/leadBlock\(st, p, \{ capMatters: false, model: wanted \}\)/.test(fnIn("pickLead")), `${RT}: a pinned Lead is checked with the model of its pin`);
  save(/saveOverride === false && p\.prio === "save"\) return \{ ok: false/.test(fnIn("pickForTask")), `${RT}: a shortcut without the SAVE override must refuse a SAVE seat`);
  save(/const noFable = saveOverride === false \? fableModelBlock\(state, p, "", isQueenTask \? "head" : "worker"\) : null;\s*if \(noFable\) return \{ ok: false/.test(fnIn("pickForTask")), `${RT}: such a shortcut must refuse a Claude seat that would run a locked Fable model`);
  const seatNow = between(code, "const sameSeatFree = async () => {", "\n          };");
  save(/await this\.routerState\(\)/.test(seatNow) && /!workerSeatBlock\(now\.providers\?\.\[pick\.providerId\], now,/.test(seatNow) && /catch \{ return false; \}/.test(seatNow) && !/store\.state\?*\.providers/.test(code), `${ORCH}: a retry must read its seat from the live routerState(); a seat that is gone is not free`);
  save(/if \(wtReady && await sameSeatFree\(\) && canAutoRecover\(\)\) \{/.test(code), `${ORCH}: the seat is checked again right before the retry starts`);
  save(/const slashLiftsSave = \(o\) => o\?\.scheduled !== true \|\| o\?\.overrideSave === true;/.test(code) && /manual: true, unattended: [^\n]*, saveOverride: slashLiftsSave\(options\),/.test(code) && /manual: Boolean\(slash\.provider\) && slashLiftsSave\(options\),/.test(code), `${ORCH}: a scheduled task must never lift SAVE through a model shortcut`);
  save(/const text = \(t\.target \? t\.target \+ " " : ""\) \+ t\.prompt;\s*const targetId = t\.workflowId \? null : parseSlash\(text\)\.provider;/.test(stripJsComments(ctx.text(SC) || "")), `${SC}: the SAVE check must parse the exact text of the run, prompt included`);
  // v1.1.11: a seat that was picked earlier is asked again: every job seat, every climb and marathon run, every council turn
  save(/!overrideSave && seatOnSave\(this\.store\.state\?\.priorities, provider, chosen\)[\s\S]{0,200}holdReason: "seat_save"/.test(code) && /: onSave\(\) \|\| quotaOut\(\)\);/.test(code), `${ORCH}: runJobSeat() must hold a seat that is on SAVE by now, unless the user picked it by name`);
  const studioNow = stripJsComments(ctx.text("server/studio.mjs") || "");
  save((studioNow.match(/await needFreeSeat\(store, orch, seats\.(?:worker|critic)\);/g) || []).length === 3 && (studioNow.match(/launchHold: \(\) => holdReason\([^\n]*\) \|\| saveHold\(store, \[/g) || []).length === 2 && /r\.holdReason === "seat_save"\) throw heldError\("seat_save"/.test(studioNow), "server/studio.mjs: climb worker, critic and marathon cycle must ask for SAVE before each run, and pause with seat_save");
  save(/const no = pickedSeatBlock\([^\n]*\n\s*if \(no\) return \{ ok: false/.test(between(stripJsComments(ctx.text("server/council_service.mjs") || ""), "async function turn(", "orch().runJobSeat(")), "server/council_service.mjs: turn() must refuse a seat that is on SAVE before it starts it");
  out.push(verdict("workers:save-lock-every-picker", sl));

  // WRK-45 (v1.3.0): queued messages are answered together, with honest times, and none is lost
  const rm = []; const roll = (ok, detail) => { if (!ok) rm.push(detail); }; const RM = "server/rolling_messages.mjs"; const has = (name, ...parts) => { const b = methodBody(code, name); return b && parts.every((x) => (x instanceof RegExp ? x.test(b) : b.includes(x))); };
  try {
    const R = await modText(ctx, RM); const m = (text, o = {}, more = {}) => ({ prompt: text, meta: {}, options: { webSearch: false, deepResearch: false, draftToNotes: false, chatText: text, ...o }, stopSeq: 0, at: 1000, ...more });
    const count = (list, isOrder) => R.selectRollingBurst(list, isOrder).length; const pic = (k) => ({ meta: { attachments: Array.from({ length: k }, () => ({})) } });
    roll(count([m("a"), m("b"), m("c")]) === 3 && count(Array.from({ length: 12 }, () => m("a"))) === 8, `${RM}: plain chat is merged, at most 8 messages`);
    roll(count([m("a"), m("b", { chatText: undefined })]) === 1, `${RM}: a message without typed text goes alone`);
    roll(count([m("a"), m("/batch x")]) === 1 && count([m("a"), m("b", { newOption: true })]) === 1 && count([m("a"), m("b", {}, { meta: { other: 1 } })]) === 1, `${RM}: a slash command and whatever is unknown go alone`);
    roll(count([m("a"), m("b"), m("c")], (x) => x.prompt === "b") === 1, `${RM}: a typed order is a barrier`);
    roll(count([m("a"), m("b", {}, { solo: true })]) === 1 && count([m("a", {}, { bypassHold: true }), m("b")]) === 1, `${RM}: a late Send now and a card answer go alone`);
    roll(count([m("a"), m("b", {}, { stopSeq: 1 })]) === 1 && count([m("a", {}, { heldBeforeStop: true }), m("b")]) === 1, `${RM}: nothing is merged over a Stop`);
    roll(count([m("a"), m("b", { webSearch: true })]) === 1, `${RM}: another web search setting is another turn`);
    roll(count([m("x".repeat(9000)), m("y".repeat(9000))]) === 1 && count([m("a", {}, pic(5)), m("b", {}, pic(4))]) === 1, `${RM}: bytes and pictures of one turn are limited`);
    const keep = Number(/RETRY_TEXT_MAX\s*=\s*([\d_]+)/.exec(orch + (ctx.text("server/state_store.mjs") || ""))?.[1].replaceAll("_", "")); roll(R.MAX_BURST_BYTES < keep, `${RM}: MAX_BURST_BYTES must stay below RETRY_TEXT_MAX (${keep}), or a retry loses the end`);
    roll(R.joinBurst([m("a"), m("b")]).options.chatStartIntent === false, `${RM}: a merged text must never be read as an order`);
    roll(R.buildRollingFraming({ items: [m("a")], replyAt: 500 }) === null && /before your last reply/.test(R.buildRollingFraming({ items: [m("a")], replyAt: 2000 })?.note || ""), `${RM}: a plain message gets no note, an early one is called early`);
    roll(!/DISPATCH_PLAN|```/.test(R.quoteStoppedReply("DISPATCH_PLAN:\n```json\n[]\n```")), `${RM}: a cut reply is quoted so that it can start nothing`);
  } catch (e) { rm.push(`${RM}: self-test failed: ${e?.message || e}`); }
  roll(has("listQueue", "annotateQueueGroups(list, (q) => this.isTypedOrder(q))") && has("drainQueue", "overrideCards ? [list[0]] : selectRollingBurst(list, (q) => this.isTypedOrder(q))", "list.unshift(...(r ? r.unsaved : burst))"), `${ORCH}: the queue is sent and shown with the same selector, a click sends one message, and an unsaved one goes back`);
  roll(has("isTypedOrder", "this.typedStopOrder(o)", "this.typedProtocolChange(o)", "detectChatStartIntent(o.chatText)"), `${ORCH}: stop, protocol and start words are orders`);
  roll(has("dispatchItems", "const { prompt, options } = joinBurst(burst);", "this.handleMessage(threadId, prompt, options, {") && !/options\.(?:rolling|carried|burst|typedAt)|options:? ?\{[^}]*\b(?:rolling|carried)\b/.test(code), `${ORCH}: times and bursts never enter the options a retry keeps`);
  roll(has("queenMidReply", "this.threadQueens.get(threadId)?.size", "this.queenLocks.has(threadId)", "this.queenHandover.has(threadId)", 't.phase !== "bees"') && has("isBeesOnlyBusy", "!this.queenMidReply(threadId)", "this.activeWorkerCount(threadId) > 0"), `${ORCH}: queenMidReply() must see a live run, the lock, a Send now and a turn in preparation`);
  roll(has("mayRunBesideBees", "t.stopped || t.deferredCard", "this.writersIn("), `${ORCH}: a stopped turn, an open card and a writing Direct chat still wait`);
  const now = methodBody(code, "sendQueuedNow"); const firstWait = now.indexOf("await ");
  const taken = now.indexOf("this.queenHandover.set(threadId, mine)"); const second = now.indexOf("if (owner) {");
  roll(second > 0 && second < taken && /if \(owner\) \{\s*owner\.newest = sending;\s*this\.queueClicked\(threadId, item\);[^]{0,160}return \{ ok: true, queueId, stopped: 0, dispatched: false, mode: "queen", waitingOn: "busy" \};/.test(now) && /if \(this\.queenHandover\.get\(threadId\) === mine\) this\.queenHandover\.delete\(threadId\);/.test(now), `${ORCH}: one click owns the chat until it is done; a second one waits next in line and never takes or frees the place of the first`);
  const ends = methodBody(code, "endTurns"); const clock = ends.indexOf("setTimeout(() => r(false), this.handoverWaitMs)");
  roll(clock > 0 && clock < ends.indexOf("this.stopWorker(") && /Promise\.race\(\[Promise\.all\(\[\.\.\.stops, \.\.\.turns\.map\(\(t\) => t\.over\)\]\)\.then\(\(\) => true\), late\]\)/.test(ends) && !/this\.stopWorker\(/.test(now) && (now.match(/await /g) || []).length === 1, `${ORCH}: one deadline for the stops and the end of the turns, and it starts before the first stop`);
  roll(/if \(!over \|\| this\.updateHold\) \{/.test(now) && /for \(const \[tid, \{ item \}\] of this\.queenHandover\)/.test(methodBody(code, "captureUpdateResume")) && /q\.solo === true \? \{ solo: true \}/.test(methodBody(code, "captureUpdateResume")) && /if \(q\.solo === true\) item\.solo = true;/.test(methodBody(code, "resumeAfterUpdate")) && /q\.solo === true \? \{ solo: true \}/.test(ctx.text("server/state_store.mjs") || ""), `${ORCH}, server/state_store.mjs: an update restart keeps a clicked message alone, and the one that is just being sent`);
  roll(has("refuseFullQueue", "this.queenHandover.get(threadId)?.item", "!list.includes(carried) ? 1 : 0) >= MESSAGE_QUEUE_MAX") && has("submitMessage", "this.refuseFullQueue(threadId)") && has("submitNow", "this.refuseFullQueue(threadId)"), `${ORCH}: the message Send now carries takes a place in a full queue`);
  roll(/for \(const q of t\.queued\) \{/.test(methodBody(code, "resumeAfterUpdate")) && !/MESSAGE_QUEUE_MAX/.test(methodBody(code, "resumeAfterUpdate")), `${ORCH}: an update restart brings back every message that was accepted`);
  roll(/return send\(res, out\.ok === false \? out\.status \|\| 500 : 200, out\);/.test(ctx.text("server/index.mjs") || ""), "server/index.mjs: a Send now that sent nothing is never a 200");
  const page = ctx.text("web/app.js") || ""; roll(/finally \{ for \(const b of all\) b\.disabled = false; \}/.test(ctx.text("web/render_utils.js") || "") && (page.match(/whileBusy\(/g) || []).length === 3 && !/(?:send \|\| x\)|retryUm|decision)\.disabled = true/.test(page), "web/app.js: a click that failed gives its button back, because an unchanged redraw keeps it");
  roll(taken > 0 && taken < firstWait && now.indexOf("t.superseded = true; t.stopped = true;") > 0 && now.indexOf("t.superseded = true; t.stopped = true;") < firstWait && /finally \{[^]*this\.queenHandover\.delete\(threadId\)/.test(now), `${ORCH}: Send now reserves the chat and ends the old turn before its first wait`);
  roll(now.includes("!this.reviewRuns.has(id)") && /opts\.kind === "review"\) this\.reviewRuns\.add\(id\)/.test(code) && (code.match(/kind: "review"/g) || []).length >= 2, `${ORCH}: Send now never stops a review`);
  roll(/item\.solo = true;\s*this\.messageQueues\.set\(threadId, \[item, /.test(now) && has("endTurns", "this.handoverWaitMs"), `${ORCH}: a reply that does not end in time keeps the message first in the queue`);
  roll(has("stopThread", "this.openAsks.delete(threadId)", "q.heldBeforeStop = true"), `${ORCH}: Stop ends the open questions and marks what waits`);
  roll((code.match(/if \(turn\?\.stopped \|\| rv\.stopped\) \{/g) || []).length >= 2, `${ORCH}: a stopped final review and a stopped failure review are never parsed`);
  roll(has("advancePlanRun", "const older = turn?.parallel === true ||", "if (turn?.planHeld)"), `${ORCH}: a message beside the bees neither holds nor advances Start Work`);
  roll(/turn\.phase = "bees";[^]{0,200}this\.drainQueue\(threadId\);/.test(methodBody(code, "runWorkers")) && has("pause", 'reason: "plan_waiting"'), `${ORCH}: the queue moves when the bees take over, and a second plan waits for the first`);
  roll(/attachedPicturePaths\([^\n]*messageIds: turnPictureIds\(turn\)/.test(code), `${ORCH}: a turn gets the pictures of all its messages`);
  roll(/options: q\.options \|\| \{\}, at: q\.at,/.test(code) && /Number\.isFinite\(q\.at\) && q\.at > 0 \? \{ at: q\.at \}/.test(ctx.text("server/state_store.mjs") || "") && /const typedAt = Date\.now\(\);/.test(ctx.text("server/index.mjs") || "") && /meta, at: typedAt, options:/.test(ctx.text("server/index.mjs") || ""), "server/index.mjs, server/state_store.mjs: the time a message was sent is taken at the route entry and survives a restart");
  roll(/if \(row\._queueSig !== html\)/.test(ctx.text("web/app.js") || ""), "web/app.js: an unchanged queue row is not drawn again");
  out.push(verdict("workers:rolling-messages", rm));
  return out;
}
