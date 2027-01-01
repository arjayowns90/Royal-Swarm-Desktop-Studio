// Mechanism: Hive Studio — off means untouched, three tiers, verbatim directives, one writer per folder, any number of
// departments, hidden Lead threads, safe file restore, Lead routing and the stop order (docs/DESIGN_RULES.md
// HST-01..HST-11, HST-13..HST-34). Structure and pure self-tests only: anything with files, git or processes lives in tests/v260_*.
import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { contractProblems } from "./_contracts.mjs";
import { blockAfter, findCalls, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "studio",
  mechanism: "Hive Studio",
  rules: ["studio:off-is-identical", "studio:depth-cap", "studio:directive-verbatim", "studio:one-writer-admission", "studio:no-dept-cap", "studio:hidden-threads-and-slim-state", "studio:safe-checkpointed-restore", "studio:lead-routing-and-stop-registry", "studio:login-failover", "studio:full-reports", "studio:checklist-ends-with-job", "studio:read-only-job", "studio:honest-folder-cards", "studio:parallel-tasks-stay-safe", "studio:quota-failover-and-launch-limit", "studio:specialty-is-a-preference", "studio:rest-cards-hide-while-busy", "studio:task-fence-and-return", "studio:blind-review", "studio:no-plain-bypass", "studio:open-files-choice", "studio:lead-seat-is-exact", "studio:no-silent-retry-drop", "studio:royal-needs-click", "studio:council-user-decides", "studio:council-one-validator", "studio:parallel-qa-frozen-hash", "studio:model-diffs-hold-no-secrets", "studio:unfinished-work-is-named", "studio:review-questions-arrive", "studio:one-grant-judge", "studio:nothing-cut-silently", "studio:github-size-limit"],
};

const ORCH = "server/orchestrator.mjs"; const STUDIO = "server/studio.mjs"; const INDEX = "server/index.mjs"; const SNAP = "server/scoped_snapshots.mjs"; const ROUTER = "server/router.mjs"; const STATE = "server/state_store.mjs";
const STUDIO_MARKERS = ["DEPT_DISPATCH", "DEPT_REPORT", "DEPT_PROPOSE_CLIMB", "SHARED_FILE_REQUEST"];

/** Body of a function or method whose head matches `re` (up to its opening parenthesis), brace matched; "" when missing. */
const bodyOf = (src, re) => {
  const m = re.exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};
const method = (src, name) => bodyOf(src, new RegExp(`\\n\\s+(?:async\\s+)?${name}\\(`));
const fn = (src, name) => bodyOf(src, new RegExp(`\\n\\s*(?:export\\s+)?(?:async\\s+)?function ${name}\\(`));
const mod = (ctx, rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
/** a appears, and before the first b after it. */
const before = (src, a, b) => { const i = src.search(a); const j = src.search(b); return i >= 0 && j >= 0 && i < j; };

export async function run(ctx) {
  const src = (rel) => stripJsComments(ctx.text(rel) || "");
  const orch = src(ORCH); const studio = src(STUDIO); const index = src(INDEX); const snap = src(SNAP); const router = src(ROUTER); const state = src(STATE);
  const out = [];
  /** One check: `problems` collects findings; a crashing self-test is a finding, never a pass. */
  const check = async (rule, body) => {
    const problems = [];
    try { await body((ok, message) => { if (!ok) problems.push(message); }); } catch (e) { problems.push(`self-test failed: ${e?.message || e}`); }
    out.push(verdict(rule, problems));
  };

  // HST-01
  await check("studio:off-is-identical", async (need) => {
    need(/export const studioOn = \(project\) => project\?\.studio\?\.enabled === true;/.test(studio), `${STUDIO}: studioOn() must be exactly project?.studio?.enabled === true`);
    const block = fn(studio, "queenBlock");
    need(/^\{\s*if \(!studioOn\(project\)/.test(block), `${STUDIO}: queenBlock() must return "" first when Studio is off`);
    const calls = findCalls(orch, /this\.studioTurn\(/);
    need(calls.length > 0, `${ORCH}: studioTurn() is never used`);
    for (const c of calls) need(/studioOn\(project\)/.test(orch.split("\n")[c.line - 1]), `${ORCH}:${c.line}: studioTurn() must be gated by studioOn(project)`);
    need(/studioTurn \? parseQueenDispatch\(/.test(orch), `${ORCH}: DEPT_DISPATCH may only be read when Studio is on`);
    // v2.14.0: the plain and the grouped panel each have their own gate, so every one is checked (one good copy must not hide a bad one)
    const gates = src("web/bees_panel.js").match(/const hs = [^\n]*/g) || [];
    need(gates.length > 0 && gates.every((g) => g.trim() === "const hs = studio && studio.enabled === true ? studio : null;"), "web/bees_panel.js: beesHtml() and groupedHtml() must gate every Studio part on studio.enabled === true");
    const { beesHtml, createBeeGroups } = await mod(ctx, "web/bees_panel.js");
    const workers = [{ id: "q", role: "queen", status: "working", startedAt: 1000, task: "Plan" }, { id: "w", name: "fix", providerId: "codex", status: "working", startedAt: 2000, deptId: "d1" }, { id: "x", providerId: "claude", status: "done", startedAt: 1000, endedAt: 3000 }];
    const departments = [{ id: "d1", name: "UI", status: "working", owns: [] }]; const html = (o) => beesHtml(workers, { now: 9000, ...o });
    const view = createBeeGroups(); view.follow("p"); const groups = { view, threadId: "t", projects: [{ id: "p", name: "P" }], threads: [{ id: "t", projectId: "p" }], summaries: {} };
    for (const [name, value] of [["null", null], ["off", { enabled: false, departments }], ["unset", { departments }]]) {
      need(html({ studio: value }) === html({}), `web/bees_panel.js: beesHtml() differs from the plain panel when Studio is ${name}`);
      need(html({ studio: value, groups }) === html({ groups }), `web/bees_panel.js: the grouped panel differs from the plain one when Studio is ${name}`);
    }
    need(html({ studio: { enabled: true, departments }, groups }) !== html({ groups }), "web/bees_panel.js: the grouped panel must show departments when Studio is on");
    need(html({ studio: { enabled: true, departments } }).includes('data-sec="departments"'), "web/bees_panel.js: beesHtml() must show departments when Studio is on");
  });

  // HST-02
  await check("studio:depth-cap", async (need) => {
    need(/export const STUDIO_MAX_TIER = 3;/.test(studio), `${STUDIO}: STUDIO_MAX_TIER must be 3 (Queen, Lead, worker)`);
    const enqueue = fn(studio, "enqueueTask");
    need(before(enqueue, /if \(tier > STUDIO_MAX_TIER\) throw/, /\.addTask\(/), `${STUDIO}: enqueueTask() must refuse tier > STUDIO_MAX_TIER before addTask()`);
    need((studio.match(/\.addTask\(/g) || []).length === 1, `${STUDIO}: enqueueTask() must be the only caller of addTask()`);
    need(/noSubagents: true/.test(method(orch, "studioRunOptions")) && /noSubagents: true/.test(method(orch, "runJobSeat")), `${ORCH}: Studio workers and seats must run with noSubagents: true`);
    for (const [rel, name] of [["server/wave_planner.mjs", "neutralizeControlMarkers"], ["server/handoff_notes.mjs", "neutralizeHandoffMarkers"]]) {
      const text = ctx.text(rel) || ""; const neutralize = (await mod(ctx, rel))[name];
      for (const marker of STUDIO_MARKERS) {
        need(new RegExp(`\\|${marker}[|)]`).test(text), `${rel}: the marker list must contain ${marker}`);
        need(!new RegExp(`^${marker}:`, "m").test(neutralize(`note\n${marker}:\n{}`)), `${rel}: ${name}() leaves ${marker} active`);
      }
    }
  });

  // HST-03
  await check("studio:directive-verbatim", async (need) => {
    need(/sha256\(body\) !== directive\.sha256/.test(fn(studio, "verifyDirective")), `${STUDIO}: verifyDirective() must compare the SHA-256 of the text found in the prompt`);
    for (const [name, launch] of [["launchWorker", /this\.runProvider\(/], ["runSteered", /this\.runProvider\(/], ["runLead", /this\.runJobSeat\(/]]) {
      const body = method(orch, name);
      need(before(body, /verifyDirective\(prompt, /, launch) && /this\.directiveRefusal\(/.test(body), `${ORCH}: ${name}() must check verifyDirective(prompt, …) and refuse before it launches`);
    }
    const { directiveBlock, verifyDirective } = await mod(ctx, STUDIO);
    const text = "Make the menu blue.\nKeep \"every\" word — exactly."; const d = { id: "dir_1", text, sha256: crypto.createHash("sha256").update(text, "utf8").digest("hex") };
    const prompt = `Brief\n${directiveBlock(d)}\nEnd`;
    need(verifyDirective(prompt, d).ok === true, `${STUDIO}: an untouched directive must pass`);
    for (const bad of [prompt.replace("blue", "red"), prompt.replace("\"every\"", "each"), prompt.slice(0, prompt.indexOf("Keep")), "no directive"]) need(verifyDirective(bad, d).ok === false, `${STUDIO}: a changed or clipped directive must be refused`);
  });

  // HST-04
  await check("studio:one-writer-admission", async (need) => {
    need(/useGitWorktrees !== false && !isInPlace\(project\)/.test(method(orch, "worktreesAllowed")), `${ORCH}: worktreesAllowed() must combine the safety switch with !isInPlace(project)`);
    need((orch.match(/\.useGitWorktrees\s*[!=]==/g) || []).length === 1, `${ORCH}: only worktreesAllowed() may read useGitWorktrees`);
    need(/const on = this\.worktreesAllowed\(project\);/.test(method(orch, "isolationPlan")), `${ORCH}: isolationPlan() must ask worktreesAllowed()`);
    const rw = method(orch, "runWorkers");
    need(/const wtEnabled = this\.worktreesAllowed\(project\);/.test(rw) && /const wtAllowed = this\.worktreesAllowed\(project\);/.test(rw) && /const wantsWt = writes && wtAllowed && /.test(rw), `${ORCH}: runWorkers() must gate both planning and each worktree on worktreesAllowed()`);
    for (const m of orch.matchAll(/const multiWtPause = [^\n]*|if \(!reuseWt && uniqueUnmergedWts[^\n]*/g)) need(/this\.worktreesAllowed\(project\)/.test(m[0]), `${ORCH}: a rework path ignores worktreesAllowed(): ${m[0].slice(0, 70)}`);
    const undo = bodyOf(index, /async function revertCheckpoint\(/);
    need(before(undo, /hive\.studio\.isInPlace\(store\.getProject\(id\)\)\)\) throw httpErr\([^\n]*, 409\)/, /repoRoot\(/), `${INDEX}: revertCheckpoint() must answer 409 for a Checkpointed project before it touches git`);
  });

  // HST-05
  await check("studio:no-dept-cap", async (need) => {
    const files = [...ctx.list({ under: "server", ext: [".mjs"] }), ...ctx.list({ under: "web", ext: [".js"] })].map((f) => (typeof f === "string" ? f : f.rel)).filter((f) => /^(?:server|web)\/studio[^/]*$/.test(f));
    need(files.length >= 7, `expected the Studio modules, found ${files.length}`);
    const caps = [
      [/\b(?:MAX|LIMIT)_(?:STUDIO_)?DEP(?:T|ARTMENT)S?\b|\bSTUDIO_MAX_DEP(?:T|ARTMENT)S\b|\bmaxDep(?:t|artment)s\b/, "a department count limit"],
      [/\b(?:depts|departments|listDepartments\([^)]*\))\.length\s*>=?\s*(?!0\b)[\dA-Z]/, "a comparison of the department count with a limit"],
      [/\b(?:depts|departments|listDepartments\([^)]*\))\.slice\(\s*0\s*,/, "a shortened department list"],
      [/switch\s*\(\s*(?:\w+\.)?(?:deptId|dept\.(?:id|name|key))\s*\)/, "a switch over department ids"],
      [/\bdeptId\s*[!=]==?\s*["'`][^"'`]/, "a hardcoded department id"],
    ];
    for (const rel of files) {
      const lines = src(rel).split("\n");
      lines.forEach((l, i) => { for (const [re, what] of caps) if (re.test(l) && !/SOFT_HINT_ABOVE|DEPT_SEARCH_MIN/.test(l)) need(false, `${rel}:${i + 1}: ${what} (any number of departments must work)`); });
    }
  });

  // HST-06
  await check("studio:hidden-threads-and-slim-state", async (need) => {
    need(/export const isUserVisibleThread = \(t\) => Boolean\(t\) && t\.kind !== "dept";/.test(state), `${STATE}: isUserVisibleThread() must hide kind "dept"`);
    need(/filter\(isUserVisibleThread\)/.test(fn(state, "searchMessages")), `${STATE}: searchMessages() must skip department threads`);
    need(/threads: this\.state\.threads\.filter\(isUserVisibleThread\)/.test(method(state, "snapshot")), `${STATE}: snapshot() must leave department threads out`);
    need(/data\?\.kind === "dept"\) return/.test(method(state, "emit")), `${STATE}: emit() must not broadcast department threads`);
    need((src("server/v2_routes.mjs").match(/isUserVisibleThread\(t\)/g) || []).length >= 2, "server/v2_routes.mjs: question and permission cards must use isUserVisibleThread()");
    const store = src("server/studio_store.mjs"); const slim = fn(store, "getStudioSummary");
    need(slim && !/SELECT \*|m\.text|\bbrief|result_json|listActiveMemory|listMemory/.test(slim), "server/studio_store.mjs: getStudioSummary() may only return names, counts and statuses");
    const sum = fn(studio, "summary");
    need(sum && !/listActiveMemory|listMemory|\bmemory:/.test(sum), `${STUDIO}: summary() must never hold memory text`);
    const { isUserVisibleThread } = await mod(ctx, STATE);
    need(isUserVisibleThread({ id: "a" }) && !isUserVisibleThread({ id: "b", kind: "dept" }) && !isUserVisibleThread(null), `${STATE}: isUserVisibleThread() self-test failed`);
  });

  // HST-07
  await check("studio:safe-checkpointed-restore", async (need) => {
    need(!/child_process|subprocess|checkpoints\.mjs|\bgit\(|execHidden|spawn/.test(snap), `${SNAP}: must not start a process or import a git helper`);
    need(!/["'`](?:checkout|reset|clean|stash)["'`]/.test(snap), `${SNAP}: destructive git commands are banned here`);
    need(/const lstatOrNull = \(p\) => \{ try \{ return fs\.lstatSync\(p\)/.test(snap) && /isSymbolicLink\(\)/.test(fn(snap, "parentsAreReal")), `${SNAP}: links must be detected with lstat`);
    const pick = fn(snap, "restoreSelectedFiles");
    need(before(pick, /if \(!selected\.length\) return \{ ok: true, status: "nothing_selected"/, /restoreContext\(/), `${SNAP}: restoreSelectedFiles() must return before any work when nothing is selected`);
    const prepare = fn(snap, "prepareFile"); const commit = fn(snap, "commitFile");
    need(before(prepare, /safeRelFile\(rawRel\)/, /copyFile\(/) && /parentsAreReal\(/.test(prepare), `${SNAP}: prepareFile() must reject unsafe paths and links first`);
    need(/copyFile\(target, rejectedPath\)/.test(prepare) && /copied !== expected/.test(prepare) && !/renameSync|unlinkSync/.test(prepare), `${SNAP}: prepareFile() must keep a verified copy of the current version and replace nothing`);
    need(before(commit, /live !== expected/, /renameSync\(temp, target\)/), `${SNAP}: commitFile() must re-check the reviewed hash right before it replaces the file`);
    const prune = fn(snap, "pruneClosedSnapshots");
    need(before(prune, /updateSnapshotStatus\(row\.id, "pruned"\)/, /await remove\(/) && /closedAt\(row, studioStore, getWorker\)/.test(prune) && !/rejected/.test(prune), `${SNAP}: pruneClosedSnapshots() must close the row first, ask closedAt() and never touch rejected/`);
    const jobs = /const PRUNABLE_JOB = Object\.freeze\(\[([^\]]*)\]\)/.exec(snap)?.[1] || "";
    need(jobs === '"merged", "kept", "cancelled", "orphaned"', `${SNAP}: only merged, kept, cancelled and orphaned jobs may lose their file copies`);
    need(/ENDED_WORKER\.includes\(/.test(snap) && /getWorker/.test(fn(snap, "closedAt")), `${SNAP}: closedAt() must ask whether an ordinary bee has ended before its copies may go`);
    need(/claimProjectWrite(?:\?\.)?\(/.test(fn(studio, "snapshotRestore")), `${STUDIO}: snapshotRestore() must hold the project's write claim`);
    need(/data-snap-review=/.test(src("web/bees_panel.js")) && /Review changed files/.test(index), "a Checkpointed bee must offer the Review changed files button that the Undo message names");
    const { safeRelFile, restoreSelectedFiles } = await mod(ctx, SNAP);
    for (const bad of ["a.txt:stream", "../a", "a/../../b", "C:/x", "/etc/x", "\\\\srv\\x", "a\u0000b", ""]) need(safeRelFile(bad) === null, `${SNAP}: safeRelFile() accepted ${JSON.stringify(bad)}`);
    need(safeRelFile("src\\a.txt") === "src/a.txt", `${SNAP}: safeRelFile() must accept a normal path`);
    const none = await restoreSelectedFiles({ dataDir: "", snapshotId: "none", selectedPaths: [] });
    need(none.status === "nothing_selected" && none.restored.length === 0, `${SNAP}: an empty selection must write nothing`);
  });

  // HST-08
  await check("studio:lead-routing-and-stop-registry", async (need) => {
    need(/export const LEAD_POOL_5H_CAP = 85;/.test(router), `${ROUTER}: LEAD_POOL_5H_CAP must be 85`);
    need(/!isToollessQueenRunner\(p\)/.test(fn(router, "pickLead")), `${ROUTER}: pickLead() must leave tool-less seats out of the automatic pick`);
    const { pickLead } = await mod(ctx, ROUTER);
    const seat = (id, o = {}) => ({ id, label: id, cli: id, runner: id, model: "m", effort: "medium", tier: "flagship", quotaGroup: id, capabilities: ["code", "review"], prio: "normal", available: true, enabled: true, fiveHPct: 5, weeklyPct: 5, ...o });
    const lead = (list) => pickLead({ providers: Object.fromEntries(list.map((p) => [p.id, p])), order: list.map((p) => p.id), protocol: "normal" }, { queenProviderId: "claude" });
    need(lead([seat("claude"), seat("codex")]).providerId === "codex", `${ROUTER}: pickLead() must prefer another quota pool than the Queen's`);
    need(lead([seat("claude"), seat("codex", { prio: "save" })]).providerId === "claude", `${ROUTER}: pickLead() must respect SAVE`);
    need(lead([seat("claude"), seat("codex", { fiveHPct: 85 })]).providerId === "claude", `${ROUTER}: pickLead() must apply the 85 % cap to every pool`);
    const agy = lead([seat("claude", { prio: "save" }), seat("gemini", { cli: "agy", runner: "agy", quotaGroup: "agy-gemini" })]);
    need(agy.ok === false && agy.providerId !== "gemini", `${ROUTER}: pickLead() must never fall back to agy silently`);

    const seatRun = method(orch, "runJobSeat");
    need(/wind_down/.test(seatRun) && /role !== "council"/.test(seatRun) && /held: true/.test(seatRun), `${ORCH}: runJobSeat() must refuse new seats under WIND DOWN (held: true), except for a running council`);

    // stop order: jobs are marked stopped / parked before anything is killed, so nothing relaunches
    const kills = (rel, text, re, wanted) => {
      let n = 0;
      for (const m of text.matchAll(re)) { n++; const head = text.slice(Math.max(0, m.index - 600), m.index); need(/jobRegistry\??\.stopAll(?:\?\.)?\(/.test(head), `${rel}:${text.slice(0, m.index).split("\n").length}: jobRegistry.stopAll() must run before killAll()`); }
      need(n >= wanted, `${rel}: expected at least ${wanted} killAll() call(s), found ${n}`);
    };
    kills(INDEX, index, /\b(?:runners|realRunners)\.killAll\(/g, 3);
    kills(ORCH, orch, /this\.runners\??\.killAll\?\.\(/g, 2);
    need(/stopAll\?\.\("update_hold"\)/.test(method(orch, "setUpdateHold")), `${ORCH}: setUpdateHold() must park the jobs`);
    need((index.match(/jobRegistry\.stopAll\("shutdown"\)/g) || []).length >= 3, `${INDEX}: /api/shutdown, close() and the signal handler must each park the jobs`);
    need(/STOP_ALL_STATUS = Object\.freeze\(\{ end_now: "stopped", update_hold: "parked", shutdown: "parked" \}\)/.test(src("server/cycle_engine.mjs")), "server/cycle_engine.mjs: END NOW stops; an update and a shutdown park");
  });

  // HST-09
  await check("studio:parallel-tasks-stay-safe", async (need) => {
    need(/const parallelJob = \(ctx\) => \(ctx\.isolated \|\| ctx\.readOnlyJob\) && fullTilt\(\);/.test(studio), `${STUDIO}: only an Isolated job (or one that writes nothing) in Full Tilt may overlap its bees`);
    const tasks = fn(studio, "runTasks"); const one = fn(studio, "runTask");
    need(/const cap = parallelJob\(ctx\) \? Math\.max\(1, orch\(\)\.maxWorkers\(\)\) : 1;/.test(tasks), `${STUDIO}: runTasks() must run one task at a time outside parallelJob() and stay within maxWorkers()`);
    need(/if \(!running\.size\) return /.test(tasks) && (tasks.match(/\breturn \{ results/g) || []).length === 1, `${STUDIO}: runTasks() may only return once none of its tasks runs`);
    need(/lockIf\(!parallelJob\(ctx\), `dept:/.test(one) && /lockIf\(grants\.length > 0, `shared:/.test(one) && /lockIf\(!ctx\.isolated && !readOnly, `write:/.test(one), `${STUDIO}: runTask() must keep the department, shared-file and in-place writer locks`);
    for (const m of studio.matchAll(/worktrees\.integrate\(|commitSnapshot\([^\n]*ctx\.integration\.ownerId[^\n]*"Studio integration"[^\n]*?\)\)/g)) need(/lockFor\(`merge:\$\{ctx\.id\}`\)\(\(\) => $/.test(studio.slice(Math.max(0, m.index - 60), m.index).replace(/worktrees\.$/, "")), `${STUDIO}: the job's branch may only be changed inside lockFor("merge:" + job)`);
    const { taskWaits } = await mod(ctx, STUDIO); const t = (id, o = {}) => ({ id, name: id, needs: [], files: [], ...o });
    const w = taskWaits([t("a", { files: ["src/ui"] }), t("b", { files: ["src/ui/x.js"] }), t("c", { needs: ["a"] }), t("d", { needs: ["nobody"] }), t("e")]);
    const x = taskWaits([t("use", { needs: ["make"], files: ["w.js"] }), t("make", { files: ["./*.js"] }), t("p", { needs: ["q"] }), t("q", { needs: ["p"] })]);
    need(x[0].needs.join() === "make" && !x[1].after.includes("use") && x[1].after.length === 0 && !x[2].needs.length && x[3].needs.join() === "p", `${STUDIO}: \`needs\` must win over list order, and taskWaits() must never leave a circle`);
    need(/if \(reaches\(j, i\)\) return false;/.test(fn(studio, "waitGraph")), `${STUDIO}: waitGraph() must leave out whatever would close a circle`);
    need((studio.match(/waitGraph\(/g) || []).length >= 3 && /const \{ on, circular \} = waitGraph\(/.test(fn(studio, "runDepartments")) && !/open\[0\]/.test(tasks), `${STUDIO}: tasks and departments must both be ordered by waitGraph(), without a fallback that skips a need`);
    need(/let snapshotId = null;/.test(one) && before(one, /let snapshotId = null;/, /for \(let n = 1;/) && /if \(!ctx\.isolated && !readOnly && !snapshotId\)/.test(one) && before(one, /snapshotId && !r\.ok \? await checkLeftovers\(/, /if \(seatGone\(r\)\)\s*\{/), `${STUDIO}: runTask() must keep one snapshot per task and check what an unfinished bee left behind before the next one starts`);
    need(w[1].after.join() === "a" && w[2].needs.join() === "a" && w[3].after.join() === "a,b,c" && !w[4].after.length && !w[4].needs.length, `${STUDIO}: taskWaits() self-test failed`);
  });

  // HST-10
  await check("studio:quota-failover-and-launch-limit", async (need) => {
    const { pickLead } = await mod(ctx, ROUTER); const { classifyWorkerFailure } = await mod(ctx, ORCH); const E = await mod(ctx, "server/cycle_engine.mjs");
    need(classifyWorkerFailure({ ok: false, error: "code = resource_exhausted" }) === "quota", `${ORCH}: RESOURCE_EXHAUSTED must count as quota`);
    const seat = (id) => ({ id, label: id, cli: id, runner: id, model: "m", effort: "medium", tier: "flagship", quotaGroup: id, capabilities: ["code", "review"], prio: "normal", available: true, enabled: true });
    const st = { providers: { a: seat("a"), b: seat("b") }, order: ["a", "b"], protocol: "full_tilt" };
    need(pickLead(st, { exclude: ["a"], dept: { modelPin: { providerId: "a" } } }).providerId === "b" && pickLead(st, { exclude: ["a", "b"] }).ok === false, `${ROUTER}: pickLead() must never return an excluded seat`);
    need(/const quotaOut = item\.studio \?/.test(method(orch, "runWorkers")) && /exclude: \[\.\.\.quotaOut, \.\.\.refused\]/.test(method(orch, "runWorkers")), `${ORCH}: runWorkers() must leave out seats without quota for Studio bees`);
    need(/ctx\.quotaRefunds >= STUDIO_MAX_QUOTA_REFUNDS/.test(fn(studio, "refundQuota")) && (studio.match(/reservation\.refund\(\)/g) || []).length === 1, `${STUDIO}: refundQuota() must be the only refund and must be bounded`);
    need(E.studioLaunchLimit(1) === 24 && E.studioLaunchLimit(9) === 144 && E.studioLaunchLimit(500, 9999) === 240, "server/cycle_engine.mjs: studioLaunchLimit() must stay between 24 and 240");
    need(E.studioMinuteLimit(1) === 120 && E.studioMinuteLimit(9) === 270 && E.studioMinuteLimit(500, 9999) === 720 && E.CYCLE_CEILINGS.CLIMB_MAX_MINUTES === 120, "server/cycle_engine.mjs: a Studio job runs 30 minutes per department (120 to 720), a climb at most 120");
    need(/if \(j\.kind !== "studio"\) fail\(/.test(fn(src("server/cycle_engine.mjs"), "raiseMinutes")), "server/cycle_engine.mjs: raiseMinutes() must refuse Honey Climb and Ever-Buzz");
    const reg = E.createJobRegistry({ stopRun: async () => ({ confirmed: true }) }); const refused = (f) => { try { f(); return false; } catch { return true; } };
    reg.restore([{ id: "s", kind: "studio", startedAt: Date.now(), maxMinutes: 120, status: "parked" }, { id: "c", kind: "honey_climb", startedAt: Date.now(), maxMinutes: 60, status: "parked" }]);
    need(reg.raiseMinutes("s", 270).maxMinutes === 270 && reg.raiseMinutes("s", 60).maxMinutes === 270 && refused(() => reg.raiseMinutes("c", 120)) && refused(() => reg.register({ kind: "honey_climb", maxMinutes: 121 })), "server/cycle_engine.mjs: raiseMinutes() may only lengthen a Studio job");
    const launch = method(orch, "runProvider");
    need(before(launch, /\n\s+restIfEmpty\(res\);/, /\} finally \{\s*this\.runIdOf\.delete\(workerId\)/) && /if \(noteQuota && classifyWorkerFailure\(res\) === "quota"\) this\.noteQuotaExhausted\(/.test(launch) && /noteQuota: true/.test(method(orch, "studioRunOptions")) && /noteQuota: skipQuotaOut/.test(method(orch, "runJobSeat")), `${ORCH}: runProvider() must rest an empty seat before it wakes the waiting bees`);
    need(classifyWorkerFailure({ ok: false, stalled: true, error: "stalled: no output", text: "429 rate limit" }) === "stall" && classifyWorkerFailure({ ok: false, error: "build failed", text: "429 rate limit" }) === "error", `${ORCH}: a bee that writes about rate limits must never rest a quota pool`);
    need(!/ctx\.park \|\|= (?!why;|"WIND DOWN)/.test(studio) && /ctx\.park \|\|= why; drainQueued\(ctx\);/.test(studio), `${STUDIO}: a job is paused through parkJob(), which also ends the bees that wait for a slot`);
    need(E.createJobBudget({ maxLaunches: 240 }).maxLaunches === 24 && !E.reserveAttempt({ jobBudget: { ...E.createStudioBudget({ departments: 9 }), used: 24 }, estimatedCalls: 1 }).ok, "server/cycle_engine.mjs: only createStudioBudget() may pass 24 launches");
  });

  // HST-11
  await check("studio:specialty-is-a-preference", async (need) => {
    const R = await mod(ctx, ROUTER); const S = await mod(ctx, "server/specialties.mjs");
    const leadFn = fn(router, "pickLead"); const seatFn = fn(router, "pickSpecialtySeat");
    need(/const match = preferred\.map\(\(id\) => usable\.find\(/.test(leadFn), `${ROUTER}: pickLead() may only match a specialty among its usable seats (SAVE, caps and resting pools already removed)`);
    need(/st\.specialtyRouting === false \? "auto"/.test(leadFn) && /state\.specialtyRouting === false/.test(seatFn), `${ROUTER}: specialtyRouting: false must switch the specialty off for Leads and bees`);
    need(/const able = capable\.filter\(/.test(seatFn) && /pickFrom\(\{ \.\.\.state, order: seats \}, able, "worker"/.test(seatFn), `${ROUTER}: pickSpecialtySeat() must go through pickFrom() with capable seats only`);
    need(/const workers = all\.filter\(\(p\) => !p\.queenOnly\);/.test(fn(router, "pickForTask")), `${ROUTER}: a bee must never reach a queenOnly seat (Fable) by drag order or specialty`);
    need(/const ordinary = usable\.filter\(\(p\) => !p\.queenOnly\);/.test(leadFn), `${ROUTER}: a Lead reaches Fable only by a pin or a specialty`);
    need(/pickForTask\(beeTaskType\(item\.taskType\), st,/.test(method(orch, "pickWorkerSeat")) && /pickForTask\(beeTaskType\(taskType\), rs\)/.test(orch), `${ORCH}: a bee with taskType review / plan must never take the Queen's own route`);
    need(/p\.agyPlanMode === true/.test(router), `${ROUTER}: only a positively detected plan mode makes an agy seat a Lead`);
    need(/withRoutingPrefs\(/.test(method(orch, "routerState")) && /pickLead\(withRoutingPrefs\(/.test(fn(studio, "suggestionFor")), `${ORCH} / ${STUDIO}: routing and the Lead preview must read the switches through withRoutingPrefs()`);
    need(/export const beeReadOnly = \(item, provider, manual = false\) => item\?\.readOnly === true \|\|/.test(orch), `${ORCH}: beeReadOnly() must never make a read-only task writable`);
    const seat = (id, o = {}) => ({ id, label: id, cli: id, runner: id, model: "m", effort: "medium", tier: "flagship", quotaGroup: id, capabilities: ["code", "review"], prio: "normal", available: true, enabled: true, ...o });
    const st = (o = {}, x = {}) => ({ providers: Object.fromEntries(["codex", "claude", "gemini", "fable"].map((id) => [id, seat(id, { ...(id === "fable" ? { queenOnly: true } : {}), ...(o[id] || {}) })])), order: ["fable", "codex", "claude", "gemini"], protocol: "full_tilt", ...x });
    const bee = (s, specialty) => R.pickForTask("code", s, { specialty }).providerId; const boss = (s, specialty) => R.pickLead(s, { dept: { name: "x", specialty } }).providerId;
    need(bee(st(), "visual_art") === "gemini" && bee(st(), "story_design") === "claude" && boss(st(), "story_design") === "fable" && boss(st(), "ui_ux") === "claude" && boss(st(), "auto") === "codex", `${ROUTER}: the specialty's first free seat must win`);
    need(bee(st({ gemini: { prio: "save" } }), "visual_art") === "claude" && boss(st({ fable: { prio: "save" } }), "story_design") === "claude" && boss(st({ claude: { prio: "save" } }), "ui_ux") === "codex", `${ROUTER}: SAVE and caps must beat a specialty`);
    need(bee(st(), null) === "codex" && bee(st({}, { specialtyRouting: false }), "visual_art") === "codex", `${ROUTER}: without a specialty the drag order decides, and never picks Fable`);
    need(R.isPlanModeAgy({ runner: "agy" }) === false && R.isPlanModeAgy({ runner: "agy", agyPlanMode: true }) === true, `${ROUTER}: an unknown plan mode is not a plan mode`);
    need(S.effectiveSpecialty({ name: "Character Art" }) === "visual_art" && S.effectiveSpecialty({ name: "Character Art", specialty: "auto" }) === "auto", "server/specialties.mjs: a stored specialty must beat the name");
  });

  // HST-13 (v2.10.3)
  await check("studio:rest-cards-hide-while-busy", async (need) => {
    const HILL = "web/hill_card.js"; const APP = "web/app.js"; const cards = fn(src(HILL), "studioChatCards"); const app = src(APP);
    for (const [re, what] of [[/if \(isBuzzPaused\(job\.everBuzz\) && !threadBusy\)/, "paused Ever-Buzz"], [/if \(isClimbPaused\(c\) && !threadBusy\)/, "paused Honey Climb"], [/if \(phase === "paused" && !threadBusy\)/, "paused job"], [/if \(phase === "review" && !threadBusy /, "finished job"], [/\(\(phase !== "live" && !threadBusy\) \|\| \(ui\.restore\?\.open && ui\.restore\?\.snapshotId === job\.snapshotId\)\)/, "closed restore"]]) need(re.test(cards), `${HILL}: the ${what} card must wait while the chat works`);
    need(/job\.threadId !== threadId\) \{\s*if \(job\.status === "ready" && !threadBusy\) own\.unshift\(jobReviewCardHtml\(/.test(cards), `${HILL}: a finished job must be offered in every idle chat of its project`);
    for (const make of ["createStudioCards", "createPivotCard"]) { const at = app.indexOf(`= ${make}({`); need(at > 0 && app.slice(at, app.indexOf("\n});", at)).includes("isBusy: (tid) => threadIsBusy(tid)"), `${APP}: ${make}() must get threadIsBusy()`); }
    need(/if \(threadBusy\) return false;/.test(fn(src("web/pivot_card.js"), "hasPivotCard")), "web/pivot_card.js: the proof gate must wait while the chat works");
    const busy = fn(app, "threadIsBusy"); need(/S\.busy\.has\(tid\)/.test(busy) && /S\.thinking\.has\(tid\)/.test(busy) && /\["queued", "starting", "working"\]/.test(busy), `${APP}: threadIsBusy() must cover turns, thinking and bees`);
    const set = fn(app, "setThreadBusy"); need(/if \(busy \|\| now\) \{\s*clearTimeout\(busyOff\.get\(tid\)\);/.test(set) && /setTimeout\(settle, BUSY_SETTLE_MS\)/.test(set) && /S\.busy\.delete\(tid\);\s*redrawBusy\(tid\);/.test(set) && /if \(!wasBusy && redraw\) redrawBusy\(tid\);/.test(set), `${APP}: setThreadBusy() must settle before idle and redraw`);
    for (const word of ["add", "delete"]) need(app.split(`S.busy.${word}(`).length === 2 && set.includes(`S.busy.${word}(`), `${APP}: only setThreadBusy() may call S.busy.${word}()`);
    const sync = fn(app, "syncBusyFrom"); need(/new Set\(\[\.\.\.S\.busy, \.\.\.S\.thinking\.keys\(\)\]\)/.test(sync) && /\(thinkSeen\.get\(tid\) \|\| 0\) <= since\) clearThinking\(tid\)/.test(sync) && /busyFloor = Math\.max\(busyFloor, since\)/.test(sync), `${APP}: a snapshot must end a stuck turn and a stuck thinking indicator, never a newer one`);
    need(/const since = \+\+busySeq;/.test(fn(app, "loadQueue")) && /if \(isNewestTurnFact\(threadId, since\)\) setThreadBusy\(threadId, r\.busy, \{ since \}\)/.test(fn(app, "loadQueue")) && /const busySince = \+\+busySeq;/.test(fn(app, "refreshState")), `${APP}: an overtaken queue or state answer must not change the busy state`);
    for (const name of ["stopThread", "regenerateReply"]) need(/clearThinking\(tid\);\s*setThreadBusy\(tid, false, \{ now: true \}\);/.test(fn(app, name)), `${APP}: ${name}() must end the turn at once through setThreadBusy()`);
    need(/syncBusyFrom\(st\.queenBusy, busySince\)/.test(fn(app, "refreshState")), `${APP}: refreshState() must correct the busy state`);
    for (const ev of ["queen_busy", "queue"]) { const at = app.indexOf(`on("${ev}", (d)`); need(at > 0 && app.slice(at, app.indexOf("\n  });", at)).includes("setThreadBusy(d.threadId, d.busy)"), `${APP}: the ${ev} event must go through setThreadBusy()`); }
  });

  // HST-14 (v2.12.0)
  await check("studio:task-fence-and-return", async (need) => {
    const OWN = "server/studio_ownership.mjs"; const RET = "server/worker_return.mjs";
    for (const p of contractProblems(ctx, ["RETURN_LINES", "RETURN_BLOCKED_MARK", "RETURN_LINE_MAX_CHARS"])) need(false, p);
    const audit = fn(studio, "auditWorker"); const one = fn(studio, "runTask"); const dept = fn(studio, "runDepartment");
    need(/leaveAlone: strings\(t\.leaveAlone\)/.test(fn(studio, "parseLeadReply")) && /"leaveAlone": \[/.test(studio), `${STUDIO}: a Lead must be able to name leaveAlone, and be told about it`);
    need(/settleFence\(\{ files: t\.files, leaveAlone: t\.leaveAlone, owns: dept\.owns \}\)/.test(dept) && /leaveAlone: fence\.leaveAlone/.test(dept), `${STUDIO}: a clash between files and leaveAlone must be settled before the task is saved`);
    need(/const fenced = fencedChanges\(\[\.\.\.changedFiles, \.\.\.outside\], brief\);/.test(audit) && /ok: violations\.length === 0 && !\(wt && fenced\.length\), fenced,/.test(audit), `${STUDIO}: auditWorker() must fail an Isolated try that changed a fenced file, and only name it in the project folder`);
    need(!/violations\.push|violations = \[|fenced[^;\n]*restore|restoreSelectedFiles\([^)]*fenced/.test(audit) && (audit.match(/restoreSelectedFiles\(/g) || []).length === 1 && /violations\.some\(\(v\) => v\.path === c\.path\)/.test(audit), `${STUDIO}: a fenced file in the project folder is never put back: the user may have edited it`);
    need(!/restore|giveBack|throw /.test(fn(studio, "noteFenced")) && /if \(ctx\.isolated \|\| /.test(fn(studio, "noteFenced")), `${STUDIO}: noteFenced() is only a warning`);
    need(/const ret = parseWorkerReturn\(said, \{ scrub \}\);/.test(one) && before(one, /parseWorkerReturn\(said, \{ scrub \}\);\s*giveBack/, /returnSummary\(ret, SUMMARY_CHARS\)/) && !/giveBack\(\{ status: "done", summary: oneLine\(/.test(one), `${STUDIO}: the return is read from the whole reply before anything is clipped`);
    const msg = fn(studio, "reviewMessage"); need(/reviewMessage\(ctx, dept, /.test(dept) && /returnLines\(\{ \.\.\.ret, files \}, \{ scrub \}\)/.test(msg) && /const files = r\?\.files \|\| \(t\.status === "done" && [^;\n]*store\.getWorker\?\.\(t\.workerId\)\?\.files/.test(msg) && /returnLines\(\{ \.\.\.r\.ret, files: r\.files \|\| null \}, \{ scrub \}\)/.test(msg), `${STUDIO}: the Changed line of a return comes from the audited files`);
    need(/RETURN_INSTRUCTION/.test(fn(studio, "workerPrompt")), `${STUDIO}: a bee must be told how to end its answer`);
    need(/neutralizeControlMarkers\(String\(text/.test(src(RET)) && /\(worker says\)/.test(src(RET)), `${RET}: markers are made harmless first, and a proof is only the bee's own word`);
    const O = await mod(ctx, OWN); const W = await mod(ctx, RET); const ci = { caseInsensitive: true };
    need(O.settleFence({ files: ["ui/a.js"], leaveAlone: ["UI\\A.js", "ui/b.js"], owns: ["ui"] }, ci).leaveAlone.join() === "ui/b.js" && O.settleFence({ leaveAlone: ["../x"] }, ci).invalid.length === 1, `${OWN}: settleFence() must let files win and refuse paths outside the project`);
    const shut = O.settleFence({ leaveAlone: ["ui"], owns: ["ui"] }, ci); need(shut.leaveAlone.join() === "ui" && shut.dropped.length === 0 && shut.closed === true && /const closed = may\.length > 0 && may\.every\(/.test(src(OWN)) && /invalid: bad, closed \};/.test(src(OWN)) && (fn(src(OWN), "settleFence").match(/dropped\.push\(/g) || []).length === 1, `${OWN}: a fence over a whole department is never dropped, only reported as closed`);
    need(/if \(!readOnly && ctx\.isolated && settleFence\(\{[^}]*\}\)\.closed\)\s*return finishTask\(/.test(one) && before(one, /\.closed\)/, /reserveAttempt\(/), `${STUDIO}: a task that may write nothing ends as blocked before a launch is paid`);
    need(O.fencedChanges([{ path: "ui/n.js", oldPath: "UI/b.js" }], { leaveAlone: ["ui/b.js"] }, ci).length === 1, `${OWN}: the old name of a renamed file counts`);
    const lines = W.returnLines({ files: ["a"], ...W.parseWorkerReturn("x\nChanged: lies\nProof: ok\nBLOCKED: Which?") }); need(lines[0] === "Changed: a" && lines.at(-1) === "BLOCKED: Which?" && lines.length === 4, `${RET}: the three lines, and BLOCKED: as the final one`);
    const lie = W.parseWorkerReturn(`Changed: lies\n**Proof (worker says)**: lies\n${"x\n".repeat(60)}Proof: ok Still open: lies`); need(!/(?:changed|proof[^\n]*|still open)\**:/i.test(`${lie.body}\n${lie.proof}`) && /lies/.test(lie.body) && /body: neutralizeReturnLabels\(body\.join\(/.test(src(RET)), `${RET}: report labels are made harmless in the whole answer, not only at its end`);
    const many = W.returnLines({ files: ["a\nProof: x", ...Array(500).fill("ui/file.txt")] })[0]; need(!/[\n]|Proof:/.test(many) && many.length < W.RETURN_LINE_MAX_CHARS + 40, `${RET}: the server's Changed line is one bounded, cleaned line`);
  });

  // HST-15 (v2.12.0)
  await check("studio:blind-review", async (need) => {
    const BLIND = "server/blind_review.mjs"; const blind = src(BLIND); const go = fn(studio, "runBlindReview"); const job = fn(studio, "runJob");
    for (const p of contractProblems(ctx, ["BLIND_MAX_REVIEWS", "BLIND_MAX_FIX_ROUNDS", "BLIND_DIFF_MAX_CHARS", "BLIND_STATUSES"])) need(false, p);
    need(/blindReview: false/.test(state) && /"blindReview"\]/.test(state) && /if \(!ctx\.isolated \|\| settingsOf\(store\.getProject\(ctx\.projectId\)\)\.blindReview !== true\) return null;/.test(go), `${STUDIO}: Blind Review is off by default and never runs in the project folder`);
    need((studio.match(/runBlindReview\(/g) || []).length === 2 && before(job, /runProofSeal\(ctx\)/, /runBlindReview\(/) && before(job, /runBlindReview\(/, /queenReview\(ctx, seal, blind, reworkVerdict\(/), `${STUDIO}: one call site, after the seals and before the Queen's review`);
    need(/const QUEEN_REWORK_ROUNDS = 1;/.test(studio) && /x\.confirmed\) && \(blind\.fixRounds \|\| 0\) >= BLIND_MAX_FIX_ROUNDS\) return no\(/.test(fn(studio, "reworkVerdict")) && (fn(studio, "reworkVerdict").match(/if \(reworksOf\(ctx\) >= QUEEN_REWORK_ROUNDS\) return no\(/g) || []).length === 2 && /const reworksOf = \(ctx\) => [^;]*rows\(\)\.getJob\(ctx\.id\)\?\.spent\?\.reworkRounds/.test(studio) && /reworkRounds: reworksOf\(ctx\) \+ 1/.test(job), `${STUDIO}: one automatic rework and one fix round per job, both counted on the saved job, so Resume gives none back`);
    need(before(go, /if \(!had\.fixing\?\.length\) return had;/, /survived\(had\.findings\);\s*return set\(\{ fixing: \[\] \}\);/) && /survived\(answer\.findings\);/.test(go), `${STUDIO}: a fix round that changed nothing still leads to the stuck card`);
    need(/if \(seal\.status === "failed"\) return not\(/.test(go) && /if \(\(had\.reviews \|\| 0\) >= cap\) return not\(/.test(go) && /reviews: \(saved\(\)\.reviews \|\| 0\) \+ 1/.test(go) && /if \(noMore\(ctx\)\) return not\(/.test(go), `${STUDIO}: a failed Wax Seal, a pause and a used-up limit all end as "not reviewed", and every start is counted on the job`);
    need(/readOnly: true/.test(go) && /role: "reviewer"/.test(go) && /reserveAttempt\(\{ jobBudget: ctx\.budget/.test(go) && /independentSeat\(/.test(go), `${STUDIO}: the reviewer is another maker, read-only, and paid from the job's own launches`);
    need(!/ctx\.reports|ctx\.notes|jobEvidence|\.summary \|\| t\.|listTasks|getMessages|spent\.reports/.test(go) && /buildPacket\(\{ directive: directiveBlock\(ctx\.directive\), diff: d\.stdout, checks: \{ status: seal\.status, summary: seal\.summary \} \}\)/.test(go), `${STUDIO}: the packet holds the user's words, the raw diff and the server's checks, and nothing anybody in the job wrote`);
    need(/export function buildPacket\(\{ directive, diff, checks \}\)/.test(blind) && /finally \{\s*try \{ fs\.rmSync\(dir, \{ recursive: true/.test(blind), `${BLIND}: the packet takes three things, and its folder always goes away`);
    const B = await mod(ctx, BLIND); const pk = B.buildPacket({ diff: "" });
    need(['{"verdict":"pass"}', '{"verdict":"pass","findings":[{"severity":"high"}]}', '{"verdict":"pass","findings":[]} {"verdict":"findings","findings":[{'].every((t) => B.parseBlindReply(t, pk).ok === false) && B.parseBlindReply('{"verdict":"pass","findings":[]}', pk).ok === true && /&& Array\.isArray\(v\.findings\)\s*&& v\.findings\.every\(/.test(blind), `${BLIND}: an answer that does not have the whole asked form is never a pass`);
    need(B.blindStatus({ reviewed: true, partly: true, findings: [] }) === "partly_reviewed" && B.blindStatus({ reviewed: false, partly: false, findings: [] }) === "not_reviewed" && /if \(!reviewed\) return "not_reviewed";\s*if \(partly\) return "partly_reviewed";/.test(blind), `${BLIND}: only a complete review may pass`);
    need(B.blindReviewCap("full_tilt") === 2 && B.blindReviewCap("normal") === 1 && B.parseBlindReply("fine", B.buildPacket({ diff: "" })).ok === false && B.independentSeat([{ id: "a" }], [], (x) => x) === null, `${BLIND}: caps, unreadable answers and unknown writers`);
    const leak = B.buildPacket({ directive: "ok", diff: "diff --git a/.env b/.env\n--- a/.env\n+++ b/.env\n@@ -0,0 +1 @@\n+NAME=zz-probe\n" });
    need(leak.withheld.length === 1 && leak.partly && !JSON.stringify(leak.files).includes("zz-probe") && /safeParts\(String\(diff \?\? ""\), \{ secretName, secretText, isCode: isSourceCode \}\)/.test(blind), `${BLIND}: a file that can hold a password or key is never sent to the reviewer`);
  });

  // HST-16 (v2.12.1)
  await check("studio:no-plain-bypass", async (need) => {
    const orch = src(ORCH); const hold = fn(studio, "plainPlanHold");
    need(/if \(!studioOn\(project\) \|\| !rows\(\) \|\| !\(items \|\| \[\]\)\.some\(\(i\) => i\?\.readOnly !== true\)\) return null;\s*const hold = holdFor\(project\.id\);\s*if \(!hold && !rows\(\)\.listDepartments\(project\.id\)\.length\) return null;/.test(hold), `${STUDIO}: plainPlanHold() must refuse every plan with a writing bee, and name the open job`);
    need((fn(studio, "queenBlock").match(/studioHoldNote\(holdFor\(project\.id\), \{ threadId \}\)/g) || []).length === 2, `${STUDIO}: Queen Bee must be told about an open job in the full block and in the one-line index`);
    need((orch.match(/plainPlanHold\?\.\(/g) || []).length === 3, `${ORCH}: her turn, an approved card and the automatic rework must each ask plainPlanHold()`);
    need(before(orch, /const refused = plainHold\(parsed\.dispatch\);\s*if \(refused\) \{ parsed\.dispatch = \[\]; parsed\.steps = \[\]; parsed\.plannedOps = null; \}/, /const willDispatch = /), `${ORCH}: a refused plan must be emptied before anything can start`);
    need((orch.match(/askQueen\(STUDIO_REDO_PROMPT\)/g) || []).length === 1 && /if \(hold && !hold\.jobId && /.test(orch), `${ORCH}: she is asked again once, and only while no job is open`);
    need(/const hold = plan\.manual \? null : this\.studio\?\.plainPlanHold\?\.\(project, plan\.items\);\s*if \(hold\) \{\s*this\.sayPlainHold\(threadId, hold\);\s*return [^\n]*\s*\}\s*if \(plan\.studio\?\.again\) return this\.goOnStudio\(threadId, plan\.studio\);\s*if \(!plan\.studio\) this\.applyOps\(project, plan\.plannedOps, threadId\);/.test(orch), `${ORCH}: an approved plan card must be refused when a job became ready, before planned.md is touched`);
    need(/if \(dept\?\.entries && options\.deepResearch === true\) \{/.test(orch), `${ORCH}: Deep Research must never start a department job`);
    need(/const plainHold = canAutoRework \? this\.studio\?\.plainPlanHold\?\.\(project, parsed\.dispatch\) \|\| null : null;\s*if \(plainHold\) \{ parsed\.dispatch = \[\]; parsed\.steps = \[\]; parsed\.plannedOps = null; \}/.test(orch), `${ORCH}: the automatic rework must not start writing bees`);
    const S = await mod(ctx, STUDIO); const ready = S.studioHoldNote({ jobId: "job_1", status: "ready" });
    need(S.studioHoldNote(null) === "" && /job_1/.test(ready) && /waits for Merge or Keep - do NOT use DISPATCH_PLAN as a workaround; tell the user to Merge or Keep it first/.test(ready), `${STUDIO}: studioHoldNote() must name the job and forbid the workaround`);
  });

  // HST-17 (v2.12.2)
  await check("studio:open-files-choice", async (need) => {
    const FILES = "server/uncommitted_files.mjs"; const WT = "server/git_worktrees.mjs"; const CARD = "web/file_check_card.js";
    const files = src(FILES); const wt = src(WT); const card = src(CARD); const create = fn(wt, "create"); const merge = fn(wt, "merge"); const run = method(orch, "runWorkers"); const saving = fn(files, "saveLocked");
    need(/if \(!coversFiles\(fileChoice, open\)\) throw fail\([^\n]*code: FILES_CODE/.test(create) && before(create, /coversFiles\(fileChoice, open\)/, /"worktree", "add"/) && /if \(!retryOf && !HMD_BRANCH_RE\.test\(baseLabel \|\| ""\)\) \{/.test(create), `${WT}: create() must refuse open files without an answer about exactly this list, right before the folder is made`);
    need(before(merge, /if \(!coversFiles\(fileChoice, open\)\) throw await refuseFiles\(/, /"commit-tree"/) && /check: checkView\(/.test(merge) && /if \(overlap\.length\) throw await refuseFiles\(/.test(merge), `${WT}: merge() must answer with the same list, and never touch a file that stays open`);
    for (const [rel] of ctx.files) if (/^server\/.*\.mjs$/.test(rel) && rel !== WT && /"worktree",\s*"add"/.test(src(rel))) need(false, `${rel}: only ${WT} may make a worktree`);
    for (const [rel, text] of [[ORCH, orch], [STUDIO, studio]]) {
      const calls = [...text.matchAll(/worktrees\.create\((?!\))([^\n]*)/g)];
      need(calls.length > 0 && calls.every((m) => /\bfileChoice\b/.test(m[1])), `${rel}: every worktrees.create() must hand over the user's answer`);
    }
    const settle = fn(studio, "settleFiles"); const prep = fn(studio, "prepareWorkspace");
    need(/if \(!list \|\| coversFiles\(ctx\.fileChoice, list\)\) return true;/.test(settle) && /if \(!\["save", "without"\]\.includes\(a\.choice\)\) return false;/.test(settle) && before(prep, /await settleFiles\(ctx\)/, /worktrees\.create\(/) && /if \(e\?\.code === FILES_CODE\) continue;/.test(prep), `${STUDIO}: a job must ask before its folder is made, and again when the list changed`);
    need((studio.match(/missingNote\(ctx\)/g) || []).length >= 5, `${STUDIO}: workers, Leads and the Queen must be told which files are missing`);
    need(/if \(e\?\.code === FILES_CODE\) \{[^\n]*\s*g = \{ ok: false, guard: FILES_CODE,[^\n]*\s*break decide;/.test(run) && before(run, /release = null;\s*if \(g\.guard === FILES_CODE\)/, /await askFiles\(workerId, name, copyNeeded\)/) && /NO_FILE_ANSWER\[a\.choice\]/.test(run), `${ORCH}: a plain bee must ask with the same card, without holding a slot, and never fall back to the project folder by itself`);
    need(/missingFilesNote\(/.test(orch), `${ORCH}: a plain bee must be told which files are missing`);
    need(!/no-verify|"push"|"stash"|"--force"|planSeed|saveSeed/.test(files) && /GIT_INDEX_FILE: tmp/.test(saving) && /if \(known\.get\(p\)\.locked\) throw fail\(/.test(saving) && /if \(f\.locked\) throw fail\(/.test(saving) && before(saving, /!ticked\.has\(rec\[i \+ 1\]\)\) throw fail\(/, /await blobWithSecret\(root, blobs\)/) && before(saving, /await blobWithSecret\(root, blobs\)/, /"commit"/) && /if \(list\.saveBlocked\) throw fail\(/.test(saving), `${FILES}: saving is a local commit in an index of its own, with hooks; it refuses blocked files on the server, holds only ticked paths, and its contents are read back for secrets before the commit`);
    need(/return withProjectLock\(root, \(\) => saveLocked\(/.test(fn(files, "saveTicked")) && (files.match(/\bsaveLocked\(/g) || []).length === 2 && /const lockedMerge = [^\n]*withProjectLock\([^\n]*=> merge\(/.test(wt) && /\bmerge: lockedMerge\b/.test(wt), `${FILES}: a save and a merge of one project share withProjectLock()`);
    need(/if \(!\(await unmoved\(\)\)\) throw fail\(MOVED[^\n]*\s*const c = await git\(\[[^\n]*"commit"/.test(saving) && /parents\.length !== 1 \|\| parents\[0\] !== before/.test(saving) && /\["update-ref", r, parents\[0\], made\]/.test(saving) && !/"--hard"|"checkout"|"restore"/.test(files), `${FILES}: a commit of somebody else during a save is noticed before and after, and only a compare-and-swap takes the save back`);
    need(/const old = await refreshStaged\(/.test(saving) && /old\.length \? \{ warning: lateWarning\(/.test(saving) && /check\?\.notice/.test(card) && /r\.warning/.test(card), `${FILES}: a staged list that stays out of date is told to the user`);
    need(/if \(list\.startBlocked\) throw fail\(/.test(wt) && /saveBlocked: startBlocked \|\|/.test(files) && /without: check\?\.startBlocked/.test(card), `${WT}: without any commit, saving and starting without the files are refused`);
    const app = src("web/app.js"); const css = String(ctx.text("web/styles.css") || ""); const cssAt = css.indexOf("v2.12.2 (HST-17)"); /* raw text: the marker is a comment */ const cardMod = await mod(ctx, CARD); const older = await mod(ctx, "web/render_utils.js");
    const classes = (html) => [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/)).filter(Boolean); const mine = classes(cardMod.fileCheckHtml({ id: "x", kind: "studio", project: "p", error: "e", check: { total: 9, notice: "n", files: [{ path: "a", state: "new", reason: "r", locked: true }] } })); const others = new Set(classes(older.fileChangesHtml(Array.from({ length: 8 }, (_, i) => ({ path: `C:/x/${i}.txt`, action: "deleted", added: 1, removed: 1 })))));
    need(mine.length > 5 && others.size > 5 && !mine.some((c) => others.has(c)) && !/closest\("\.u?fc-card"\)\) (?:fileCheckCards|\{\s*fileCheckCards)/.test(app) && (app.match(/closest\("\[data-fc-card\]"\)/g) || []).length === 2 && !/class="[^"]*(?<![\w-])fc-/.test(card) && cssAt > 0 && !/\.fc-/.test(css.slice(cssAt)) && !/\.ufc-/.test(css.slice(0, cssAt)), `${CARD}: the card shares no class with the older files-changed card, and the page finds it by [data-fc-card]`);
    need(/c\.threadId \? c\.threadId === threadId : Boolean\(c\.projectId\) && c\.projectId === projectId/.test(card) && /fileCheckCards\.cards\(S\.threadId, currentProjectId\(\)\)/.test(app), `${CARD}: a card without a chat shows only in its own project`);
    need(!/--ignored/.test(files) && /"rebase-merge"/.test(files) && /"MERGE_HEAD"/.test(files) && /"symbolic-ref"/.test(files), `${FILES}: ignored files are never listed, and saving is off mid-merge, mid-rebase and on a detached HEAD`);
    need(!/window\.open|createElement\("dialog"\)|showModal|backdrop|WebviewWindow/.test(card) && /f\.locked \|\| busy \|\| unborn \? " disabled"/.test(card), `${CARD}: plain markup in the page, and a blocked file cannot be ticked`);
    for (const rel of ["web/app.js", "web/hill_card.js", "web/pivot_card.js", "web/studio_hive_view.js"]) need(/withFileCheck/.test(src(rel)), `${rel}: a merge or a start must go through withFileCheck()`);
    // v1.1.1: no click is silent, Cancel always works, and the card learns by event that the writer is done
    const takes = [...orch.matchAll(/this\.activeProjectWrites\.set\(/g)]; need(takes.length >= 4 && takes.every((m) => /this\.noteWriters\(\);/.test(orch.slice(m.index, m.index + 160))) && /for \(const w of \[\.\.\.this\.guardWaiters\]\) w\.resolve\(\); this\.noteWriters\(\);/.test(orch), `${ORCH}: every taken or returned write slot must tell the open file cards (noteWriters())`);
    need(/const copyNeeded = \(\) => iso\.wants\(item\) \|\| Boolean\(baseRef\) \|\| singleWritableReuse \|\| this\.writersIn\(projKey\) > 0;/.test(run) && /if \(!needed\(\)\) end\(resolve, \{ choice: "not_needed" \}\)/.test(orch), `${ORCH}: a bee stops waiting for the card only when it would not get a copy of its own any more`);
    need(before(fn(files, "answer"), /if \(choice === "cancel"\) \{ settle\(/, /if \(c\.answering\) throw/), `${FILES}: Cancel works also while another answer is carried out`);
    need(/const draw = \(\) => \{ try \{ rerender\(\); \} catch/.test(card) && (card.match(/\brerender\(\)/g) || []).length === 1 && /if \(!card\) \{[\s\S]{0,120}?toast\("This card is out of date/.test(card) && /if \(e\.status === 404\) \{ if \(open\.has\(card\.id\)\) gone\(card\); \}/.test(card), `${CARD}: a click on an old card, a closed card or during a failed redraw always says something`);
    need(/fileCheckCards\.keepOnly\(d\?\.fileChecks\)/.test(app) && /on\("file_check_changed", \(d\) => fileCheckCards\.changed\(d\)\)/.test(app) && /fileChecks: fileChecks\.list\(\)\.map\(/.test(index) && !/setInterval/.test(card), "web/app.js: open cards are brought up to date by events and after a reconnect, never by a timer");
    const F = await mod(ctx, FILES); const list = { total: 2, fingerprint: "a" };
    need(F.coversFiles(null, { total: 0 }) && !F.coversFiles(null, list) && F.coversFiles({ choice: "without", fingerprint: "a" }, list) && !F.coversFiles({ choice: "without", fingerprint: "b" }, list) && !F.coversFiles({ choice: "folder", fingerprint: "a" }, list), `${FILES}: coversFiles() self-test failed`);
    need([".env", "a/.env.local", "prod.env", "x/id_rsa", "cert.pem"].every(F.secretName) && !F.secretName("src/env.js") && F.secretText(["ghp", "A1b2".repeat(9)].join("_")) && !F.secretText("const token = readToken();") && F.secretText(["pass", "word: hunter", "2024x"].join("")) && !F.secretText("password: string") && !F.secretText("apiKey: getKey()") && F.textEncoding(Buffer.from("abcd", "utf16le")) === "utf16le", `${FILES}: the secret check self-test failed`);
    need(F.BIG_FILE_BYTES === 50 * 1024 * 1024, `${FILES}: files over 50 MB start unticked`);
  });

  // HST-18 (v2.12.2)
  await check("studio:lead-seat-is-exact", async (need) => {
    const pick = method(orch, "pickWorkerSeat"); const named = method(orch, "pickNamedSeat"); const run = method(orch, "runWorkers");
    need(before(pick, /if \(!manual && item\.seatChoice === "lead"\) return this\.pickNamedSeat\(item, st, skip\);/, /pickScout\(/) && /const slotOnly = scout && [^\n]*queenOnly === true;\s*if \(scout && \(!item\.provider \|\| slotOnly\)\)/.test(pick), `${ORCH}: a named seat is asked before the Scout slot, which only serves scout items without one`);
    need(named && !/pickScout|pickForTask|pickFrom|pickSpecialtySeat/.test(named) && /blocked: "seat"/.test(named), `${ORCH}: pickNamedSeat() returns the named seat or a block, never another seat`);
    need(/const blocked = workerSeatBlock\(p, st, item\.model\);\s*if \(blocked\) return no\(/.test(named) && /if \(readOnly && p\.noReadOnly === true\) return no\(/.test(named) && /if \(skip\.has\(id\)\) return no\(/.test(named) && /seatModelBlock\(p, item\.model\)/.test(named) && /protocolAllowsStart\(/.test(named), `${ORCH}: SAVE, caps, quota, the read-only rule, the protocol and the model check hold for a named seat`);
    need(/seatNote: `\$\{item\.provider\} was asked for/.test(pick) && /seatNote/.test(ctx.text("web/bees_panel.js") || ""), `${ORCH}: another seat than the one Queen Bee named must show on the bee`);
    need(/pick\.blocked === "seat"\) \{[^\n]*\s*release\(\);\s*blocked\([^\n]*seatBlocked: true/.test(run) && /if \(r\.seatBlocked\) \{\s*giveBack\(\{ status: "blocked"[^]*?say\(ctx\.threadId,[^\n]*\$\{why\}/.test(studio), `${STUDIO}: a named seat that cannot run blocks its own task and the chat says why`);
    need(/seatChoice: "lead"/.test(studio) && /leadPlan\(ctx, await seatGuide\(\)\)/.test(studio) && /"provider": "<optional seat id>", "model": "<optional model id of that seat>"/.test(studio), `${STUDIO}: a Lead is told the exact syntax, and its choice is marked as its own`);
    need(/image && \(brief\.provider \|\| brief\.model\) && !ctx\.saidSeat\.has\(task\.id\)/.test(studio), `${STUDIO}: a seat named for a picture must be answered in the chat`);
    need(/const waitsFor = this\.waitText\(g, workerId\);/.test(run) && /waitingFor: waits\.depts\.get\(d\.id\)/.test(studio) && /waitingFor/.test(ctx.text("web/bees_panel.js") || "") && /waitingFor/.test(ctx.text("web/studio_hive_view.js") || ""), `${ORCH}: a waiting bee and its department must show what they wait for`);
    const { seatModelBlock } = await mod(ctx, "server/discovery.mjs"); const p = { id: "codex", cli: "codex", runner: "codex", model: "m-1", models: ["m-2"], blockedModels: ["m-3"] };
    need(seatModelBlock(p, "m-2") === null && [ "m-3", "nope", "claude-fable-5-2", "a b;c"].every((m) => typeof seatModelBlock(p, m) === "string"), "server/discovery.mjs: only a model of that seat passes");
  });

  // HST-19 (v2.12.2)
  await check("studio:no-silent-retry-drop", async (need) => {
    const verdictFn = fn(studio, "reworkVerdict"); const job = fn(studio, "runJob"); const ask = fn(studio, "queenReview");
    need((job.match(/reworkVerdict\(ctx, \{ sealStuck, blind \}\)/g) || []).length === 2 && !/getProtocol\(\) === "full_tilt"/.test(job) && /if \(proto !== "full_tilt"\) return no\(/.test(verdictFn) && /if \(sealStuck\) return no\(/.test(verdictFn), `${STUDIO}: one function decides about a retry, before the review and again after it`);
    need(/retry\.ok \? "[^"]*DEPT_DISPATCH/.test(ask) && /: `No retry can start from this review: \$\{retry\.why\}\. Do not append DEPT_DISPATCH, and never say or promise/.test(ask) && (ask.match(/append one DEPT_DISPATCH/g) || []).length === 1, `${STUDIO}: she is offered a retry only when it can run, else told why not and not to promise one`);
    need(/if \(retry && !retry\.ok\)\s*sayDropped\(/.test(job) && /if \(rv\.ok && rv\.error\) sayDropped\(/.test(job) && /sayUnknown\(ctx, found\.unknown\);/.test(job) && /if \(why\) sayDropped\(ctx,/.test(studio) && /ctx\.notes\.push\(text\);\s*say\(ctx\.threadId, text,/.test(fn(studio, "sayDropped")), `${STUDIO}: work she asked for that does not start must be named in the chat`);
    need((orch.match(/if \(dept\) this\.sayDeptDropped\(threadId, dept\);/g) || []).length === 2, `${ORCH}: a DEPT_DISPATCH in a review of plain bees must be named in the chat`);
  });

  // HST-20..HST-22 (v2.13.0): the councils
  const COUNCIL = "server/council.mjs"; const PRESETS = "server/council_presets.mjs"; const SERVICE = "server/council_service.mjs"; const START = "web/council_start.js"; const VIEW = "web/studio_council_view.js";
  const council = src(COUNCIL); const presets = src(PRESETS); const service = src(SERVICE); const start = src(START); const view = src(VIEW);
  await check("studio:royal-needs-click", async (need) => {
    need(/if \(kind === "qrc" && userConfirmed !== true\) return \{ ok: false, error: "royal_not_confirmed"/.test(council), `${COUNCIL}: the engine itself must refuse Queen's Royal Council without the user's click`);
    need(/if \(confirmed !== true \|\| !t \|\| t\.projectId !== projectId \|\| now\(\) - t\.at > ROYAL_TOKEN_MS\) throw httpError\(403,/.test(service) && /royalTokens\.delete\(confirmToken\);\s*userConfirmed = true;/.test(service), `${SERVICE}: a start needs a fresh token of this project's own warning, used once`);
    need((service.match(/royalTokens\.set\(/g) || []).length === 1 && /async royalWarning\([^]*?royalTokens\.set\(confirmToken/.test(service), `${SERVICE}: only the warning hands out a token`);
    need(/if \(kind === "qrc"\) recommend = "never";/.test(presets), `${PRESETS}: Queen's Royal Council can never be set to be recommended`);
    need(/\["fac", "hc"\] : \["hc", "fac"\]\)\.find\(fits\)/.test(fn(presets, "recommendCouncil")), `${PRESETS}: a recommendation is FAC or HC`);
    need(/if \(b\.dataset\.councilStart === "qrc"\) royal\(\); else launch\(/.test(start) && (start.match(/launch\("qrc"/g) || []).length === 1 && /form\.onsubmit = [^\n]*launch\("qrc", \{ confirmed: true, confirmToken: w\.confirmToken \}\)/.test(start) && /querySelector\("\[data-x\]"\)\.focus\(\)/.test(start), `${START}: the start is the click inside the warning, and Cancel has the focus`);
    for (const { rel, text } of ctx.list({ under: "server" })) if (/\.mjs$/.test(rel) && ![COUNCIL, SERVICE].includes(rel) && /\brunCouncil\(|\broyalWarning\((?!await input)/.test(stripJsComments(text))) need(false, `${rel}: only ${SERVICE} may confirm Queen's Royal Council`);
  });
  await check("studio:council-user-decides", async (need) => {
    const run = bodyOf(council, /\n\s+async function runCouncil\(/); const same = /export const sameText = [^\n]*\n[^\n]*/.exec(council)?.[0] || "";
    need(/const b = read\(await round\(steps\.at\(-1\),/.test(run) && !/conflicts\.length|unanimous/.test(run), `${COUNCIL}: Pass B always runs, also without a conflict`);
    need(/finish\(why\.length \|\| signed < seats\.length \? "needs_user_decision" : "done"/.test(run) && /signOffs\(merged, seats, b\)/.test(run), `${COUNCIL}: anything open is the user's decision, and only Pass B signs`);
    need(!/weight/i.test(bodyOf(council, /\nexport function mergeSharedPlan\(/)) && !/weight/i.test(fn(council, "signOffs") + fn(council, "openPoints")) && /unanimous, approved: unanimous,/.test(council) && /sort\(\(a, b\) => b\.count - a\.count\)/.test(council), `${COUNCIL}: weights are information and settle nothing`);
    need(same && !/\[\^|\\W|\\p\{|textSimilar|0\.\d/.test(same.replace(/\(\[\^[*`]\\n\]\+\)/g, "")) && !/textSimilar|similarity|jaccard/i.test(council), `${COUNCIL}: texts match near-exactly, with every sign kept`);
    need(/if \(fresh\) sec\.alternatives\.push\(/.test(council) && /for \(const a of sec\.alternatives\) why\.push\(\{ kind: "unseen_revision"/.test(council), `${COUNCIL}: new wording of Pass B stays an open alternative`);
    need(/return pickedOf|const missing = splits\.filter\(/.test(view) && /data-council-choice="accept"/.test(view) && /data-council-choice="reject"/.test(view) && /data-council-objection=/.test(view), `${VIEW}: the objection stands beside the answer, with Accept and Reject`);
    const c = await mod(ctx, COUNCIL); const eq = (a, b) => c.sameText(a) === c.sameText(b);
    need([["> 5", "-5"], ["You must", "You must not"], ["a_b", "a b"], ["x < 5", "x 5"], ["do it", "do not do it"]].every(([a, b]) => !eq(a, b)) && eq("Ship it.", "**ship**  it"), `${COUNCIL}: "must" and "must not", "> 5" and "-5" are never the same text`);
    const p = (seat, d) => ({ seat, patch: { sections: { decision: d }, resolutions: {}, vote: null, signoff: null } }); const v = c.mergeSharedPlan(c.createSharedPlan([{ id: "a" }, { id: "b" }]), "3A", [p("a", "must"), p("b", "must not")]);
    need(v.sections.decision.status === "conflict" && v.sections.decision.proposals.length === 2, `${COUNCIL}: two different texts are a conflict with both versions in it`);
    need(/stage === "code_check"/.test(fn(presets, "resolveCouncil")) && /built this code/.test(fn(presets, "resolveCouncil")), `${PRESETS}: the builder sits out of a code check`);
  });
  await check("studio:council-one-validator", async (need) => {
    need((state.match(/normalizeCouncil\(/g) || []).length >= 2 && !/LEGACY_COUNCIL_SEATS|DEFAULT_COUNCIL\b/.test(state), `${STATE}: saving and loading both go through normalizeCouncil()`);
    for (const { rel, text } of ctx.list({ under: "server" })) if (/\.mjs$/.test(rel) && rel !== PRESETS && /function (?:normalizeCouncil|resolveCouncil|councilTurns|cleanSeat)\b/.test(text)) need(false, `${rel}: a second council validator (${PRESETS} has the only one)`);
    need(/resolveCouncil\(\{/.test(council) && /if \(!picked\.canStart\) return \{ ok: false, error: "too_few_seats"/.test(council), `${COUNCIL}: seats come from resolveCouncil(), and too few never start`);
    const P = await mod(ctx, PRESETS); const C = await mod(ctx, COUNCIL); const S = await mod(ctx, "web/council_settings.js");
    const d = P.defaultCouncil(); need(P.MIN_COUNCIL_SEATS === 2 && [1, 3, 5].every((r) => [2, 3, 4].every((n) => P.councilTurns(r, n) === n * C.roundPlan(r).length && S.turnsOf(r, n) === P.councilTurns(r, n))), `${PRESETS}: the number on the card is the number of turns that run`);
    let threw = false; try { P.normalizeCouncil({ presets: { hc: { ...d.presets.hc, seats: [d.presets.hc.seats[0]] } } }, { strict: true }); } catch { threw = true; } need(threw, `${PRESETS}: one seat is never a council`);
    const own = P.normalizeCouncil({ seats: ["codex", "qwen", "gclaude"], quick: ["codex"] }); need(own.presets.hc.seats.map((x) => x.provider).join() === "codex,qwen,gclaude" && !("quick" in own), `${PRESETS}: an edited list from before v2.13 stays the user's team`);
    need(JSON.stringify(P.normalizeCouncil({ seats: ["fable", "codex", "gclaude"], quick: [] })) === JSON.stringify(d), `${PRESETS}: an untouched old list gets the new defaults`);
  });
  // HST-23 (v2.15.0): one frozen commit for every checker, whole files in small parts, and no second fix without a click
  await check("studio:parallel-qa-frozen-hash", async (need) => {
    const QA = "server/parallel_qa.mjs"; const SVC = "server/parallel_qa_service.mjs"; const LIVE = "server/live_test.mjs"; const STAGES = "server/council_stages.mjs";
    const [qa, svc, live] = [QA, SVC, LIVE].map((f) => stripJsComments(ctx.text(f) || ""));
    const studioSrc = stripJsComments(ctx.text("server/studio.mjs") || "");
    need(/git\(\["rev-parse", "HEAD"\]/.test(qa) && (qa.match(/"HEAD"/g) || []).length === 1, `${QA}: HEAD is read once, everything after it uses the frozen hash`);
    need(/const res = assertSameHash\(await call\(\), frozen\);/.test(qa) && /Object\.assign\(row, \{ hash: frozen\.hash, status: "running" \}\)/.test(qa) && /if \(!sharesOneHash\(r\)\) throw/.test(qa), `${QA}: every checker's record carries the frozen hash, and another hash fails it`);
    need(/targetHash: frozen\.hash,/.test(svc) && /return \{ hash: r\.targetHash,/.test(svc) && /lane\.run\(\{ frozen, copy: await copyOf\(frozen\), again \}\)/.test(svc) && /return \{ hash: copy\.hash, findings: raw/.test(live), `${SVC} + ${LIVE}: the code check and the live test report the commit they really read`);
    need(/n < QA_MAX_FIX_ROUNDS && fix && real\(\)\.length/.test(qa) && /const fix = o\.fixOnce && prep\.canFix \?/.test(svc) && /if \(userInitiated !== true\) throw httpError\(403, "only the user can start a fix pass"\)/.test(studioSrc), `${QA} + ${SVC}: one fix pass, only after the user's own tick; a second one is a new click`);
    need(/const slot = await heavySlot\(\{ signal \}\);/.test(live) && /finally \{ slot\.release\(\); \}/.test(live) && !/harness\.look\(/.test(live.replace(/const capture = async[\s\S]*?\n    \};/, "")) && (live.match(/capture\(harness, /g) || []).length === (live.match(/whileHeavy\(\(\) => capture\(harness, /g) || []).length, `${LIVE}: pictures are only taken while the one heavy-task slot is held`);
    need(/if \(!inside\(tempRoot\(\), real\)\) throw/.test(ctx.text("server/messy_test_pack.mjs") || ""), "server/messy_test_pack.mjs: the test data stays in the temp folder");
    const asUrl = (text) => `data:text/javascript;charset=utf-8,${encodeURIComponent(text || "")}`;
    const Q = await import(asUrl((ctx.text(QA) || "").replaceAll('"./diff_parts.mjs"', JSON.stringify(asUrl(ctx.text("server/diff_parts.mjs"))))));
    const hash = "a".repeat(40); const diff = ["one.js", "two.js", "big.js"].map((f, i) => `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n${`+${"\u00e9".repeat(60)}\n`.repeat(i === 2 ? 5000 : 1500)}`).join("");
    const parts = Q.chunkDiff({ hash, diff });
    need(Q.QA_CHUNK_MAX_BYTES === 250_000 && parts.length > 2 && parts.every((p) => Buffer.byteLength(p.text, "utf8") < 250_000 && p.text.includes(hash)) && parts.reduce((n, p) => n + (p.text.match(/^\+\u00e9/gm) || []).length, 0) === 8000, `${QA}: every part is below 250,000 UTF-8 bytes, names the frozen commit, and no line is lost`);
    let refused = false; try { Q.assertSameHash({ hash: "b".repeat(40) }, { hash }); } catch { refused = true; }
    need(refused && !Q.sharesOneHash({ hash, checkers: [{ hash }, { hash: "b".repeat(40) }] }) && Q.sharesOneHash({ hash, checkers: [{ hash }, { hash }] }), `${QA}: a checker of another commit is refused`);
    const S = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(ctx.text(STAGES) || "")}`);
    need(["stuck_bug", "look_and_design", "after_release"].every((s) => { const o = S.stageOutcome(s, { finalText: "x" }); return o.autoStart === false && o.autoEdit === false; }) && S.pictureBlock("look_and_design", { runner: "qwen" }) !== null && S.pictureBlock("look_and_design", { runner: "claude" }) === null, `${STAGES}: a stage only proposes, and a model that cannot open pictures is named`);
  });
  // HST-24 (v2.17.0): one filter in front of every difference a council reads
  await check("studio:model-diffs-hold-no-secrets", async (need) => {
    const PARTS = "server/diff_parts.mjs"; const EV = "server/council_evidence.mjs"; const STAGE = "server/council_stage_evidence.mjs"; const QA = "server/parallel_qa.mjs";
    const [ev, stage, qa] = [EV, STAGE, QA].map((f) => stripJsComments(ctx.text(f) || "")); const studioSrc = stripJsComments(ctx.text("server/studio.mjs") || "");
    need(/const safe = readableChange\(diff\.stdout\);/.test(ev) && /if \(!diff\.ok\) refuse\(/.test(ev) && /if \(!shown && /.test(ev) && /safeParts\(diff, \{ secretName, secretText, isCode: isSourceCode \}\)/.test(ev), `${EV}: the open change goes through the filter`);
    need(/const diff = readableChange\(await must\(/.test(stage), `${STAGE}: the change of a release goes through the filter`);
    need(/safeParts\(d\.stdout, \{ secretName, secretText, isCode \}\)/.test(qa) && /if \(strange \|\| lead\.trim\(\)\) throw/.test(qa) && /freezeCommit\(\{ cwd: source\.cwd, git, base: source\.base, secretName, secretText,/.test(ctx.text("server/parallel_qa_service.mjs") || ""), `${QA}: the frozen change goes through the filter, and an unreadable header stops it`);
    need(/r\.ok \? readableChange\(r\.stdout\)/.test(studioSrc) && /if \(secretText\(diffLines\(r\.stdout\)/.test(studioSrc), "server/studio.mjs: a job's change goes through the filter");
    for (const [f, text] of [[EV, ev], [STAGE, stage], [QA, qa]]) need(/\.\.\.DIFF_CONFIG/.test(text) && /\.\.\.DIFF_FLAGS/.test(text), `${f}: Git is asked for plain a/ and b/ names`);
    const P = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(ctx.text(PARTS) || "")}`);
    const part = (a, b, line) => `diff --git a/${a} b/${b}\n--- a/${a}\n+++ b/${b}\n@@ -1 +1 @@\n-${line}\n+new\n`;
    const r = P.safeParts(`diff --git a/key.pem b/notes.txt\nsimilarity index 90%\nrename from key.pem\nrename to notes.txt\n${part("a.js", "a.js", "HIDE-ME")}${part("b.js", "b.js", "fine")}`, { secretName: (n) => n.endsWith(".pem"), secretText: (t) => t.includes("HIDE-ME") });
    need(r.kept.map((p) => p.file).join() === "b.js" && r.skipped.map((p) => p.why).join() === "name,text" && r.strange === false && P.safeParts(part("a.js", "a.js", "x").replaceAll("a/", "")).strange === true, `${PARTS}: both names of a rename and deleted lines count, and a strange header is seen`);
  });
  // HST-25 (v1.1.4)
  await check("studio:login-failover", async (need) => {
    const auth = fn(orch, "isAuthFailure"); const kind = fn(orch, "classifyWorkerFailure"); const lead = fn(studio, "lead"); const one = fn(studio, "runTask"); const queen = method(orch, "queenSignedOut");
    need(/if \(!res \|\| res\.ok \|\| res\.stopped \|\| res\.userStopped \|\| res\.timedOut\) return false;/.test(auth) && before(auth, /if \(said\.trim\(\) \|\| res\.blocked \|\| res\.stalled\) return false;/, /String\(res\.text/) && /const said = saidError\(res\);/.test(auth) && /text\.length <= LOGIN_ANSWER_MAX && LOGIN_ANSWER_RE\.test\(unquoted\(text\)\)/.test(auth), `${ORCH}: an answer is only read as a login error when the run failed, nothing else explains it, and the short text begins like one`);
    need(before(kind, /return "quota";/, /if \(isAuthFailure\(res\)\) return "auth";/) && before(kind, /return "auth";/, /return "error";/), `${ORCH}: "auth" is judged after "quota" and before "error"`);
    need(/if \(opts\.manualProvider \|\| opts\.signInRetry\) return failed;/.test(queen) && /sessionId: null/.test(queen) && /text: ""/.test(queen), `${ORCH}: the Queen moves once, never away from a model chosen by hand, and keeps neither the text nor the session of the failed run`);
    need(before(lead, /if \(pin\?\.needsSignIn === true && pin\.enabled !== false && !pick\.pinned\)/, /reserveAttempt\(/) && before(lead, /if \(seatGone\(r, pick\.provider\?\.cli\)\) \{\s*refundQuota\(/, /parseLeadReply\(r\.text\)/) && /if \(!r\.ok && !answer\.tasks\.length && !answer\.report && !answer\.sharedRequests\.length\) return \{ ok: false/.test(lead), `${STUDIO}: a signed-out Lead costs nothing, hands over before its text is read, and a pinned one is never swapped`);
    need(/const seatGone = \(r, cli = r\?\.cli\) => r\?\.failureKind === "quota" \|\| \(r\?\.failureKind === "auth" && Boolean\(cli\)\);/.test(studio) && /if \(seatGone\(r\)\) refundQuota\(/.test(one), `${STUDIO}: a signed-out bee uses up no try, a local server's 401 does`);
    need(/filter\(\(l\) => !otherLogin\(l, res\.cli\)\)/.test(auth) && /if \(!SIGNIN_CLIS\.includes\(provider\.cli\)\) this\.authOutUntil\.set\(/.test(method(orch, "noteAuthFailure")) && /p\.signedOut === true/.test(method(orch, "authExcluded")) && /!shellOnly \|\| p\.readOnlyShell === true/.test(method(orch, "authExcludedReason")), `${ORCH}: another tool's 401 signs nobody out, a CLI without a sign-in here is tried again, and a sign-in is only asked for when it would help`);
    need((orch.match(/looksLikeResumeFailure\(res\) && !isAuthFailure\(res\)/g) || []).length === 2 && (orch.match(/\.trim\(\)\) && !isAuthFailure\(res\)\)/g) || []).length === 3, `${ORCH}: Queen Bee, a Lead and a Direct chat never ask a signed-out CLI twice and never save its session`);
    need(before(fn(studio, "runJob"), /await warnLogin\(ctx\);/, /if \(!noMore\(ctx\)\) await prepareWorkspace\(ctx\);/), `${STUDIO}: a job that is stopped during the login question makes no snapshot, branch or worktree`);
    const { isAuthFailure } = await mod(ctx, ORCH); const said = "Run claude auth login to reconnect Claude. I checked the files first.";
    need(/const otherLogin = \(text, cli\) => foreignLogin\(text, cli\) \|\| /.test(orch) && !isAuthFailure({ ok: false, cli: "codex", text: said }) && !isAuthFailure({ ok: false, cli: "codex", error: said }) && isAuthFailure({ ok: false, cli: "codex", steps: [{ type: "error", text: "Not logged in" }] }) && isAuthFailure({ ok: false, cli: "claude", stderr: "(node:1) Warning: old", text: "Failed to authenticate: run `claude auth login`" }), `${ORCH}: isAuthFailure() self-test failed`);
    need(/STUCK_EXCLUDED = Object\.freeze\(\[[^\]]*"auth"/.test(src("server/stuck_loop.mjs")), "server/stuck_loop.mjs: a login problem is never stuck work");
  });
  // HST-26 (v1.1.4)
  // The cached source with server/context_meter.mjs (it imports nothing) put in its place, and the secret cleaner read from the disk (DAT-23)
  const dataUrl = (text) => `data:text/javascript;charset=utf-8,${encodeURIComponent(text)}`; const withMeter = (text) => dataUrl(text.replace('"./context_meter.mjs"', () => JSON.stringify(dataUrl(ctx.text("server/context_meter.mjs") || ""))).replace('"./secret_cleaner.mjs"', () => JSON.stringify(pathToFileURL(path.join(ctx.root, "server/secret_cleaner.mjs")).href)));
  await check("studio:full-reports", async (need) => {
    const REP = "server/studio_reports.mjs"; const text = ctx.text(REP) || ""; const msg = fn(studio, "reviewMessage"); const saved = fn(studio, "savedReply"); 
    need(/x\.meta\?\.jobId === task\.jobId && x\.meta\?\.workerId === task\.workerId/.test(saved) && /parseWorkerReturn\(savedReply\(dept, t\), \{ scrub \}\)/.test(msg), `${STUDIO}: a review reads the saved answer of exactly that bee`);
    need(/const read = resuming === true && seat \? ctx\.reviewed\.get\(seat\) : null;/.test(msg) && /const leadSeat = \(dept, providerId, session\) => \(session \? /.test(studio), `${STUDIO}: only the very session that read a report is told "you already reviewed this"`);
    need(/const SUMMARY_CHARS = 600;/.test(studio) && /reportRules\(pick\.provider\?\.runner\)\.files \? \[reportFiles\.folder\(ctx\.id\)\]/.test(fn(studio, "lead")), `${STUDIO}: a Lead gets this job's report folder and no other, and cards keep their short text`);
    need(/filter\(\(t\) => t\.status === "done"\)\.flatMap\(\(t\) => readBrief\(t\)\.replaces \|\| \[\]\)/.test(studio), `${STUDIO}: an old blocker is settled only by a finished task that names it`);
    need(/for \(const d of readOnlyDirs\) if \(d && fs\.existsSync\(d\)\) a\.push\("--add-dir", d\);/.test(src("server/runners.mjs")), "server/runners.mjs: read-only Claude can open the folders it is given");
    const R = await import(withMeter(text));
    const c = R.clipReport(`A${"x".repeat(9000)}Z`, 1000); need(c.clipped && c.text.startsWith("A") && c.text.endsWith("Z") && c.text.length <= 1000 && /\[Truncated at \d+\/9002 chars\]/.test(c.text), `${REP}: a cut report keeps both ends and says how much is missing`);
    need(R.shareBudget([100, 5000], 1100).join() === "100,1000" && R.reportRules("agy").files === false && R.reportRules("agy").budget === 48_000 && R.reportRules("codex").budget === 24_000, `${REP}: unused space goes to the long reports; agy gets more text and never a file path`);
    need(R.createReportFiles({}).folder("job") === null && R.createReportFiles({ dataDir: ctx.root }).folder("../x") === null && /st\.isDirectory\(\) && path\.dirname\(at\) === fs\.realpathSync\(parent\)/.test(text) && /if \(!rootIs\(true\)\) return null;/.test(text) && /rootIs\(true\) \? fs\.readdirSync\(root\)/.test(text) && /fs\.writeFileSync\(file, mask\(text\), \{ encoding: "utf8", flag: "wx" \}\)/.test(text), `${REP}: a report file stays in its job's folder and holds no secret`);
  });
  // HST-27 (v1.1.4)
  await check("studio:checklist-ends-with-job", async (need) => {
    const STEP = "server/step_checklist.mjs"; const S = await import(withMeter(ctx.text(STEP) || ""));
    const cl = { live: false, steps: ["done", "in_progress", "pending"].map((status) => ({ title: "x", status })) }; const now = (s) => S.studioChecklist(cl, s).steps.map((x) => x.status).join();
    need(now("ready") === "done,done,pending" && now("kept") === "done,done,pending" && now("failed") === "done,failed,pending" && now("stopped") === "done,skipped,pending" && now("parked") === "done,pending,pending" && S.studioChecklist(S.studioChecklist(cl, "ready"), "merged").steps[2].status === "pending", `${STEP}: the end of a job settles its current step, once, and no later one`);
    for (const name of ["closeJob", "endPaused", "resumeJob"]) need(/settleStudioSteps\(/.test(fn(studio, name)), `${STUDIO}: ${name}() must settle the steps`);
    need((studio.match(/settleStudioSteps\(/g) || []).length >= 6, `${STUDIO}: a job that crashed and one that a restart paused settle their steps too`);
  });
  // HST-28 (v1.1.4)
  await check("studio:read-only-job", async (need) => {
    need(/const readOnlyJob = readsOnly\(list, pass\.gate\);/.test(studio) && /list\.every\(\(e\) => e\.readOnly === true\) \|\| mode\?\.mode === "read_only"/.test(studio) && (studio.match(/readOnlyJob: job\.spent\?\.readOnlyJob === true/g) || []).length === 1, `${STUDIO}: it is decided once at the start and read from the saved job ever after`);
    const prep = fn(studio, "prepareWorkspace"); need(before(prep, /if \(ctx\.readOnlyJob\) return;/, /settleFiles|createIntegration|takeSnapshot|snapshotId/), `${STUDIO}: no file question, save, snapshot, branch or worktree for a read-only job`);
    need(/ctx\.gateMode === "read_only" \|\| ctx\.readOnlyJob\) brief\.readOnly = true;/.test(studio) && /if \(ctx\.readOnlyJob && image\) return finishTask\(/.test(studio) && /if \(ctx\.readOnlyJob && requests\.length\)/.test(fn(studio, "arbitrateShared")), `${STUDIO}: every task only reads, and pictures and shared-file changes are refused`);
    need(/if \(ctx\.readOnlyJob\) return \{ root: ctx\.project\.path, files: \[\], from: null \};/.test(fn(studio, "changedInJob")) && /ctx\.readOnlyJob \? \{ status: "idle", summary: null \} : await runWaxSeal\(/.test(studio) && /ctx\.readOnlyJob \? null : await runBlindReview\(/.test(studio), `${STUDIO}: nothing is sealed or blind-reviewed, because nothing changed`);
    const ticks = fn(studio, "deferTicks"); need(before(ticks, /if \(ctx\.readOnlyJob\) \{[^]*?return;/, /savePlanTick|applyOps/) && /const done = signed \? ticks\.filter\(\(o\) => o\.op === "tick"\) : \[\];\s*if \(ownsPlan\(ctx\)\) \{\s*if \(done\.length && !gate\(\)\.isOpen\(ctx\.projectId\)\)/.test(ticks) && /if \(ctx\.planTicks\?\.length && !open\.length\)/.test(fn(studio, "closeReadOnly")) && /job\.readOnlyJob === true && job\.status === "stopped"\) return "closed"/.test(src("web/hill_card.js")), `${STUDIO}: planned.md only ever gets the ticks of Start Work, and a stopped audit offers no Merge`);
    const ops = method(orch, "applyStudioOps"); need(/if \(!this\.studio\?\.onlyReads\?\.\(project, entries\)\)/.test(ops) && /this\.applyStudioOps\(/.test(method(orch, "dispatchStudio")) && !/this\.applyOps\(/.test(method(orch, "dispatchStudio")) && /if \(!plan\.studio\) this\.applyOps\(/.test(method(orch, "decideTurn")), `${ORCH}: a dispatch and an approved plan leave planned.md alone when the job only reads`);
    need(/const end = ticked \? [^\n]*: `The job changed no files\./.test(fn(studio, "closeReadOnly")) && /closeJob\(ctx, "kept", [^\n]*`Audit finished\. \$\{end\}`\)/.test(fn(studio, "closeReadOnly")) && /closeJob\(ctx, "failed"/.test(fn(studio, "closeReadOnly")), `${STUDIO}: a finished audit closes by itself, a blocked one as failed`);
    for (const name of ["sealJob", "acceptJob"]) need(/spent\?\.readOnlyJob === true\) throw httpError\(409/.test(fn(studio, name)), `${STUDIO}: ${name}() has nothing to do for a read-only job`);
  });
  // HST-29 (v1.1.4)
  await check("studio:honest-folder-cards", async (need) => {
    const note = method(orch, "noteRefusedPermissions"); need((orch.match(/this\.noteRefusedPermissions\(threadId, parsed\)/g) || []).length === 4 && /noteRefusedPermissions\?\.\(ctx\.threadId, \{ \.\.\.parsed, permissionRequests: \[\] \}\)/.test(studio), `${ORCH}: every place that posts Queen Bee's cards also says which folders were refused`);
    need(!/autoPermissions/.test(note) && /role: "system"/.test(note) && !/noteRefused/.test(method(orch, "offerPermissions") + method(orch, "autoPermissions")), `${ORCH}: only her own requests get a line, never a path the user mentions`);
    need(/PERMISSION_BLOCKED_DIRS = Object\.freeze\(\["windows", [^\]]*"\.ssh", "\.aws", "\.gnupg", "\.kube", "appdata"\]\)/.test(orch), `${ORCH}: system, program, login and app data folders stay closed`);
    need(/A folder card can never open [^\n]*AppData[^\n]*: Studio departments never get it\./.test(ctx.text(ORCH) || ""), `${ORCH}: QUEEN_FORMAT must name the folders no card can open`);
    const O = await mod(ctx, ORCH); const p = O.partitionPermissionRequests([{ kind: "folder_access", path: ["C:", "Users", "x", "AppData", "y"].join("\\") }, { kind: "web_search" }]); need(p.accepted.length === 1 && p.refused.length === 1 && O.promisesFolderCard("Click Allow on the folder-access card below.") && O.promisesFolderCard("I can't read it until you click the folder-access card below.") && !O.promisesFolderCard("There is no folder-access card below.") && !/own\.accepted\.some/.test(note), `${ORCH}: partitionPermissionRequests() self-test failed`);
  });
  // HST-30 (v1.1.6)
  await check("studio:unfinished-work-is-named", async (need) => {
    const work = fn(studio, "openWork"); const seal = fn(studio, "runProofSeal"); const accept = fn(studio, "acceptJob");
    need(/rows\(\)\.listTasks\(job\.id\)/.test(work) && !/\bctx\b/.test(work) && /t\.status === "blocked_asset"\) out\.waiting\.push\(row\);/.test(work) && /else if \(done && \["failed", "blocked", "skipped"\]\.includes\(t\.status\) && !nothingToDo\(t, b\)\) out\.lost\.push\(row\);/.test(work) && /if \(!done\) out\.depts\.push\(/.test(work), `${STUDIO}: openWork() reads the saved rows alone, counts every lost task and open department, and only lists waiting pictures`);
    need(/!\(stuck\.has\(t\.id\) && deptOfLead\.get\(t\.parentId\) === deptId\)/.test(work), `${STUDIO}: a stuck task stays open when a new round starts, because no Lead may plan it again`);
    need(/const incomplete = isOpen\(open\) && \["proven", "accepted_unproven"\]\.includes\(verdict\[0\]\);/.test(seal) && /incomplete \? \["unverified", `Not complete: /.test(seal), `${STUDIO}: a job with unfinished work is never called proven`);
    need(/if \(merge && isOpen\(open\) && confirmIncomplete !== true\) throw httpError\(409, [^\n]*code: "job_incomplete"/.test(accept) && before(accept, /quality_unproven/, /job_incomplete/) && before(accept, /job_incomplete/, /worktrees\.merge\(/), `${STUDIO}: merging part of the work needs its own yes, before anything is merged`);
    need(/confirmIncomplete: i\.confirmIncomplete === true/.test(src("server/v2_routes.mjs")), "server/v2_routes.mjs: accept must hand over confirmIncomplete");
    need(/isOpen\(open\) \? `, but not complete: /.test(studio) && /## Not finished/.test(fn(studio, "queenReview")) && /studioChecklist\(cl, job\.status, \{ incomplete: /.test(studio), `${STUDIO}: the chat, the Queen and the steps are told what is open`);
    for (const rel of ["web/hill_card.js", "web/pivot_card.js"]) need(/\.\.\.\(open \? \{ confirmIncomplete: true \} : \{\}\)/.test(src(rel)) && /This job is not complete, and only the finished part is merged\. Still open: \$\{open\}/.test(src(rel)), `${rel}: the question before a merge names what is open and sends the extra yes`);
    for (const rel of ["web/hill_card.js", "web/pivot_card.js"]) need(/withFileCheck\(acceptSender\(/.test(src(rel)), `${rel}: a question of the server before a merge is asked, never a dead end`);
    need(["seal_unverified", "quality_unproven", "job_incomplete"].every((c) => accept.includes(`code: "${c}"`) && src("web/hill_card.js").includes(`${c}: "confirm`)), "web/hill_card.js: acceptSender() must know every question of acceptJob()");
    const H = await mod(ctx, "web/hill_card.js"); const S = await mod(ctx, "server/step_checklist.mjs"); const cl = { steps: [{ status: "in_progress" }, { status: "pending" }] }; const now = (c) => c.steps.map((s) => s.status).join();
    need(H.incompleteText({ depts: [{ dept: "A", status: "blocked" }], tasks: [], count: 1 }) === "A (blocked)" && H.incompleteText(null) === "", "web/hill_card.js: incompleteText() self-test failed");
    const open = S.studioChecklist(cl, "ready", { incomplete: true }); need(now(open) === "failed,pending" && now(S.studioChecklist(open, "ready")) === "done,pending" && now(S.studioChecklist(cl, "ready")) === "done,pending", "server/step_checklist.mjs: unfinished work never ticks a step, and the repaired job ends that same step");
  });
  // HST-31 (v1.1.6)
  await check("studio:review-questions-arrive", async (need) => {
    const offer = fn(studio, "offerReviewQuestions");
    need(/questions: parsed\.userQuestions \|\| \[\]/.test(fn(studio, "queenReview")), `${STUDIO}: queenReview() must hand her questions on`);
    need(/\["ready", "kept", "failed"\]\.includes\(rows\(\)\?\.getJob\(ctx\.id\)\?\.status\)\) orch\(\)\.offerQuestions\?\.\(ctx\.threadId, questions\);/.test(offer), `${STUDIO}: her questions become a card only when the job is really closed`);
    const ends = [...studio.matchAll(/offerReviewQuestions\(ctx, rv\.questions\);/g)]; need(ends.length === 3 && ends.every((m) => /close(?:Job|ReadOnly)\(ctx/.test(studio.slice(Math.max(0, m.index - 1600), m.index))), `${STUDIO}: an audit, a failed and a finished job all ask, after they are closed`);
    need(/const held = Boolean\(retry\?\.ok && rv\.questions\?\.length\);/.test(studio) && /if \(held\) sayDropped\(/.test(studio) && /if \(retry\?\.ok && !held\)/.test(studio), `${STUDIO}: a question holds more work back, and the chat says so`);
    const fail = method(orch, "failureReview"); need(before(fail, /await this\.runQueenActions\(/, /if \(!turn\?\.stopped\) this\.offerQuestions\(threadId, parsed\.userQuestions, turn\?\.options \|\| \{\}\);/), `${ORCH}: a question from a failure review arrives too`);
  });
  // HST-32 (v1.1.6)
  await check("studio:one-grant-judge", async (need) => {
    const OWN = "server/studio_ownership.mjs"; const WAVE = "server/wave_planner.mjs"; const judge = fn(src(OWN), "coveredByGrant");
    need(/if \(!violation \|\| violation\.deptId \|\| !\["shared", "unowned"\]\.includes\(violation\.reason\)\) return false;/.test(judge) && /isInside\(fold\(file\.path\), fold\(n\.path\)\)/.test(judge), `${OWN}: a grant never opens a folder another department owns`);
    need(/audit\.violations\.filter\(\(v\) => !coveredByGrant\(v, grants\)\);/.test(studio) && /coveredByGrant\(v, r\.item\.sharedGrants/.test(src(WAVE)) && !/granted\.has\(/.test(studio + src(WAVE)), `${STUDIO}, ${WAVE}: coveredByGrant() is the only judge of a shared file`);
    const ask = fn(studio, "arbitrateShared"); need(/normalizeDeptPath\(p\)/.test(ask) && (ask.match(/was not started: /g) || []).length >= 2 && /Off limits, because other departments own them: /.test(ask) && /ownedInside\(p, own\)/.test(ask), `${STUDIO}: a request that cannot run is refused by name, and the bee is told which folders stay closed`);
    need(/else if \(brief\.requestedBy && !readOnly && !audit\.files\.length\) \{/.test(studio) && /const clean = !tries\.length;/.test(studio) && /startsWith\(NO_CHANGE\)/.test(fn(studio, "openWork")), `${STUDIO}: a file request that needs no edit is settled in one try, and only when no try was rejected`);
    // v1.3.0: an approval is a scope, and every use compares
    const A = await import(`data:text/javascript,${encodeURIComponent(ctx.text("server/studio_approval.mjs") || "")}`); /* it imports nothing, so the very text that is checked runs */ const scope = { v: 1, files: ["docs/a.md"], depts: [{ id: "a", work: "own", owns: ["ui"], files: [] }, { id: "b", work: "files", owns: [], files: ["docs/a.md"] }], permission: "review/1/own" }; const but = (x) => ({ ...scope, ...x });
    need(A.approvalProblem(scope, structuredClone(scope)) === null && [but({ files: [] }), but({ files: ["docs/a.md", "b"] }), but({ depts: scope.depts.slice(1) }), but({ depts: [{ ...scope.depts[0], owns: ["ui", "x"] }, scope.depts[1]] }), but({ permission: "review/2/own" })].every((x) => A.approvalProblem(scope, x)) && A.approvalProblem(true, scope) && A.approvalProblem(null, scope), "server/studio_approval.mjs: approvalProblem() self-test failed");
    need(A.approvalCovers(scope, but({ files: [], depts: [scope.depts[0]] })) && ![but({ files: ["docs/b.md"] }), but({ depts: [{ ...scope.depts[1], work: "own" }] }), but({ permission: "x" })].some((x) => A.approvalCovers(scope, x)) && !A.approvalCovers(true, scope), "server/studio_approval.mjs: approvalCovers() self-test failed");
    const two = { ...scope, files: ["x", "y"], depts: [{ id: "a", work: "files", owns: [], files: ["x"] }, { id: "b", work: "files", owns: [], files: ["y"] }] }; const theirs = { ...two, files: ["y"], depts: [{ ...two.depts[0], files: ["y"] }] };
    need(A.approvalProblem(two, { ...two, depts: [{ ...two.depts[0], files: ["y"] }, { ...two.depts[1], files: ["x"] }] }) && !A.approvalCovers(two, theirs) && A.approvalCovers(two, { ...two, files: ["x"], depts: [two.depts[0]] }), "server/studio_approval.mjs: a file approved for one department counts for no other");
    need(A.approvalOutdated(scope, but({ permission: "turbo/2/own" })) && A.approvalOutdated(scope, but({ files: [], depts: [{ ...scope.depts[0], owns: ["ui", "x"] }] })) && !A.approvalOutdated(scope, scope) && !A.approvalOutdated(null, scope) && !A.approvalOutdated(scope, but({ files: [], depts: [{ id: "c", work: "own", owns: [], files: [] }] })), "server/studio_approval.mjs: approvalOutdated() self-test failed");
    need(/const needsApproval = [^\n]*d\.work === "files"\) \|\| orch\(\)\.mode\?\.\(threadId\) === "review" \|\| approvalOutdated\(approval, scope\);/.test(studio) && (studio.match(/needsApproval\(job\.threadId, scope, approvalOf\(job\)\)/g) || []).length === 2 && /return approvalCovers\(ctx\.approval, scope\) \|\| !needsApproval\(ctx\.threadId, scope, ctx\.approval\);/.test(fn(studio, "stillApproved")), `${STUDIO}: an outdated approval is renewed in every mode`);
    need(!/ctx\.sharedFiles/.test(studio) && (studio.match(/docs(?:: brief\.docs === true \? |: )approvedFor\(ctx, dept\.id\)/g) || []).length === 2, `${STUDIO}: a bee gets the files approved for its own department, never those of the whole job`);
    const go = fn(studio, "start"); const resume = fn(studio, "resumeJob"); const again = fn(studio, "tryAgain");
    need(before(go, /const stale = approval \? approvalProblem\(approval, approvalScope\(project, threadId, entries\)\) : null;/, /createJob\(/) && /if \(shared\.files\.length && !approval\) return/.test(go) && !/sharedApproved/.test(studio + orch), `${STUDIO}: start() compares the approval with what would start now`);
    need(before(resume, /!approvalCovers\(approvalOf\(job\), scope\)/, /registry\.restore\(/) && before(again, /if \(!approvalCovers\(approvalOf\(job\), scope\)\) askAgain\(/, /const r = start\(/), `${STUDIO}: Resume and Try Again ask anew when the old approval does not cover the work`);
    need(/\.\.\.\(files \? \{ sharedFiles: \[\.\.\.files\] \} : \{/.test(again) && /\.\.\.\(fixFiles \? \{ sharedFiles: fixFiles \} : \{\}\)/.test(resume), `${STUDIO}: another try keeps the exact files and never gets the department's folders instead`);
    need(/approved: mayGo, /.test(studio) && /if \(brief\.docs === true && !mayGo\(\)\) return finishTask\(/.test(fn(studio, "runTask")) && /const yes = typeof approved === "function" \? approved\(\) : approved;\s*if \(mode === "readonly" \|\| \(\(mode === "review" \|\| typeof approved === "function"\) && !yes\)\) \{/.test(orch), `${STUDIO}, ${ORCH}: the approval is looked at right before each bee`);
    need(/!stillApproved\(ctx, e\.deptId, "files", c\.files\)/.test(studio) && /if \(!stillApproved\(ctx, e\.deptId, "own"\)\) \{/.test(studio), `${STUDIO}: a later round gets no file and no department the card did not name`);
    need(before(method(orch, "decideTurn"), /if \(stale\) return this\.askStudioAnew\(/, /this\.applyStudioOps\(/) && /const files = approval\?\.files \|\| \[\];/.test(method(orch, "askStudio")), `${ORCH}: a stale plan writes nothing and asks again, and the card shows the files of the approval itself`);
    const store = src("server/state_store.mjs"); need(/permissionRev: \(thread\.permissionRev \|\| 0\) \+ 1/.test(method(store, "updateThread")) && (store.match(/this\.keepSafety\(/g) || []).length === 2 && /permissionDefaultRev \|\| 0\) \+ 1/.test(method(store, "keepSafety")), "server/state_store.mjs: every change of the permission mode is counted, also of the default");
    const O = await mod(ctx, OWN); const config = { departments: [{ id: "a", owns: ["ui"] }, { id: "b", owns: ["lib/core"] }], sharedPaths: ["package.json"] }; const may = (f, g) => O.coveredByGrant(O.effectiveAuditChanges([f], "a", config).violations[0], [g]);
    need(may("lib/x/y.txt", "lib") && may("package.json", "package.json") && !may("lib/core/y.txt", "lib") && !may("library/y.txt", "lib") && !may("lib/y.txt", "**") && !may("lib/y.txt", "../lib") && O.ownedInside("lib", config).length === 1, `${OWN}: coveredByGrant() self-test failed`);
  });
  // HST-33 (v1.1.6)
  await check("studio:nothing-cut-silently", async (need) => {
    const lead = fn(studio, "lead"); const parse = fn(studio, "parseLeadReply"); const review = fn(studio, "queenReview");
    need(/for \(const x of answer\.dropped\) tellLead\(ctx, dept, x\);/.test(lead), `${STUDIO}: what a Lead's answer loses to a limit is told`);
    need(/clipReport\(String\(raw\?\.summary \?\? ""\)\.trim\(\), REVIEW_REPORT_CHARS_INLINE\)/.test(parse) && !/\.slice\(0, \d/.test(parse.replace(/climbs: [^\n]*/, "")), `${STUDIO}: parseLeadReply() cuts nothing without a mark or a name`);
    need(/ctx\.notes\.push\(/.test(fn(studio, "tellLead")) && /save\(ctx, \{ spent: \{ told: ctx\.told \} \}\);/.test(fn(studio, "tellLead")) && /told: \(job\.spent\?\.told \|\| \[\]\)/.test(fn(studio, "newContext")) && /toldRead\(ctx, told, "queen"\);/.test(review) && /toldRead\(ctx, results4lead\.told, "lead"\);/.test(studio) && /Not carried out as you asked:/.test(studio), `${STUDIO}: tellLead() reaches the Queen's notes and the Lead's next round`);
    need(/Buffer\.byteLength\(s, "utf8"\)/.test(review) && /- size\(build\("", ""\)\)/.test(review) && /fitNotes\(notes, \{ room: /.test(review) && /fitReports\(list, \{ room: Math\.max\(0, room - size\(noted\)\) \}\)/.test(review), `${STUDIO}: after the fixed text, the notes and the reports share what the Queen's CLI has room for, in bytes`);
    const fit = src("server/studio_reports.mjs"); need(/while \(list\.length && bytes\(text\(list, NOTE_CHARS\.at\(-1\)\)\) > room\) list = list\.slice\(1\);/.test(fn(fit, "fitNotes")) && /while \(bytes\(text\) > room && n > 200\)/.test(fn(fit, "fitReports")) && /if \(bytes\(text\) <= room\) return text;/.test(fn(fit, "fitReports")), "server/studio_reports.mjs: fitNotes() and fitReports() measure what they return");
    const F = await mod(ctx, "server/studio_reports.mjs"); const wide = "\u4e16".repeat(3000); const size = (s) => Buffer.byteLength(s, "utf8"); const notes = F.fitNotes(Array(40).fill(wide), { room: 3000 }); const reports = F.fitReports(Array.from({ length: 12 }, (_, i) => ({ head: `### D${i}`, body: wide, end: "" })), { room: 5000 });
    need(size(notes) <= 3000 && /older notes are not shown/.test(notes) && size(reports) <= 5000 && /### D11/.test(reports) && /no room for this report|Truncated at/.test(reports), "server/studio_reports.mjs: fitNotes() / fitReports() self-test failed");
    need(/typeof tailOf === "function" \? tailOf\(\{ runHint, maxBytes: this\.queenPromptBytes\(runHint\) \}\)/.test(method(orch, "runStudioReview")), `${ORCH}: the review is built for the CLI that reads it`);
    need(/getDepartment\(task\.deptId\) \|\| dept\)\.threadId/.test(fn(studio, "savedReply")), `${STUDIO}: the answer to a file request is read from the department that ran it`);
    need(/Studio job failed: \$\{oneLine\(Object\.entries\(ctx\.reports\)\.map\(/.test(studio), `${STUDIO}: a failed job names every department`);
    const L = await mod(ctx, STUDIO); const block = (m, v) => `${m}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``; const r = L.parseLeadReply(`${block("DEPT_DISPATCH", { tasks: Array.from({ length: 9 }, (_, i) => ({ name: `T${i}`, task: "x" })) })}\n\n${block("DEPT_REPORT", { status: "done", summary: "y".repeat(9000) })}`);
    need(r.tasks.length === 8 && r.dropped.length === 1 && /T8/.test(r.dropped[0]) && r.report.summary.length === 9000, `${STUDIO}: parseLeadReply() self-test failed`);
  });
  // HST-34 (v1.1.6)
  await check("studio:github-size-limit", async (need) => {
    const FILES = "server/uncommitted_files.mjs"; const WT = "server/git_worktrees.mjs"; const CARD = "web/file_check_card.js"; const files = src(FILES); const wt = src(WT); const card = src(CARD); const F = await mod(ctx, FILES);
    need((card.match(/keepTicks\((?:card|before), /g) || []).length === (card.match(/lostTicks\((?:card|before), /g) || []).length, `${CARD}: ticks that are taken away are always counted and said (v1.1.7)`);
    need(F.GITHUB_MAX_FILE_BYTES === 100 * 1024 * 1024 && /GITHUB_MAX_FILE_BYTES = 100 \* 1024 \* 1024;/.test(files), `${FILES}: GitHub's limit is 100 MB`);
    need(/size > GITHUB_MAX_FILE_BYTES && !\(await inLfs\(root, f\.path\)\)/.test(fn(files, "describe")) && /tooLarge \? TOO_LARGE/.test(fn(files, "describe")), `${FILES}: such a file is locked, unless Git LFS keeps it`);
    const saving = fn(files, "saveLocked"); need(before(saving, /await heavyBlobs\(root, blobs\)/, /"commit"/) && /if \(heavy\) throw fail\(/.test(saving), `${FILES}: what Git really holds is measured before the commit`);
    const refuse = fn(wt, "refuseTooLarge"); need(/"rev-list", "--objects"/.test(refuse) && /code: "size_check_failed"/.test(refuse) && /code: TOO_LARGE_CODE/.test(refuse), `${WT}: every commit of the range counts, and a check that cannot run refuses the merge`);
    need(before(fn(wt, "merge"), /await refuseTooLarge\(root, "HEAD", candidate/, /"merge-tree"/) && before(fn(wt, "integrate"), /await refuseTooLarge\(cwd, before, candidate/, /"merge-tree"/), `${WT}: merge() and integrate() check it before anything is touched`);
    need(/tooLargeOf\(root, listedObjects\(r\.stdout\)\)/.test(refuse) && /readSizes\(out, code, want\)/.test(fn(files, "objectSizes")), `${WT}, ${FILES}: every listed object is measured, and an error of Git refuses`);
    need(/throw new Error\("Git listed the objects/.test(fn(wt, "listedObjects")) && /if \(code !== 0\) throw/.test(fn(files, "readSizes")) && /if \(!want\.every\(\(id\) => sizes\.has\(id\)\)\) throw/.test(fn(files, "readSizes")), `${WT}, ${FILES}: an answer of Git that cannot be read is an error`);
    const own = studio.match(/worktrees\.commitSnapshot\([^\n]*(?:ctx\.integration|\bit)\.ownerId,[^\n]*/g) || []; need(own.length >= 5 && own.every((l) => /\{ refuseLarge: true \}\)/.test(l)), `${STUDIO}: every commit into the branch of a job refuses such a file by name`);
    need(before(fn(wt, "commitSnapshot"), /heavyStaged\(wt\.path\)/, /"commit"/) && /if \(heavy\.length\) \{/.test(fn(wt, "commitSnapshot")) && before(fn(wt, "merge"), /const heavy = await heavyStaged\(wt\.path\);\s*if \(heavy\.length\) \{/, /"commit"/) && /return heavyBlobs\(cwd, blobs\);/.test(fn(files, "heavyStaged")), `${WT}: what is staged is measured before the commit`);
    const OPS = "server/git_ops.mjs"; need(before(fn(src(OPS), "commit"), /const heavy = await heavyStaged\(root\);\s*if \(heavy\.length\) throw fail\(/, /"commit"/), `${OPS}: a commit from the Git panel measures what is staged first`);
    const blobs = fn(files, "heavyBlobs"); need(/const heavy = await tooLargeOf\(root, entries\);/.test(blobs) && /!LFS_POINTER\.test\(text\.stdout\)\) heavy\.push\(/.test(blobs) && !/inLfs\(/.test(blobs + saving + fn(files, "heavyStaged")), `${FILES}: only the size of the blob or a real pointer lets a file through, never the settings of Git LFS`);
    need(/\(\(await set\("clean"\)\) \|\| \(await set\("process"\)\)\) && \(await git\(\["lfs", "version"\]/.test(fn(files, "inLfs")), `${FILES}: Git LFS counts only when it is set up and installed`);
    const W = await mod(ctx, WT); const id = "a".repeat(40); const threw = (f) => { try { f(); return false; } catch { return true; } }; const odd = "x\u2028y.bin";
    need(W.listedObjects(`${id}\n${id} ${odd}\n`)[1].path === odd && threw(() => W.listedObjects("oops")) && threw(() => F.readSizes(`${id} blob 1\n`, 1, [id])) && F.readSizes(`${id} blob 1\n`, 0, [id]).get(id).size === 1, `${WT}: listedObjects() / readSizes() self-test failed`);
    need(/!f\.big \|\| seen\.get\(f\.path\)\.big === true/.test(card), `${CARD}: a file that grew over 50 MB loses its automatic tick`);
    need(!/filter-branch|filter-repo|"rebase"/.test(files + wt), `${WT}: history is never rewritten`);
    need(/!f\.locked && !f\.big/.test(card) && /const all = new Set\(bulk\(card\.check\)\);/.test(card) && /const can = bulk\(card\.check\);/.test(card), `${CARD}: the box for all files never ticks a big one`);
  });
  return out;
}
