// Mechanism: Production Methods — exceptions are mandatory data, only the server grants them, proof comes before scaling, the
// verdict has one order and a merge is never a proof (docs/DESIGN_RULES.md MTH-01..MTH-15). Structure and pure self-tests only:
// anything with files, git, a database or fake bees lives in tests/v290_methods_and_gate.test.mjs.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { contractProblems } from "./_contracts.mjs";
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "methods",
  mechanism: "Production Methods",
  rules: ["methods:contract-and-exceptions", "methods:server-only-grants", "methods:rejected-methods-stay-out", "methods:one-admission", "methods:detectors-and-obligations", "methods:current-real-capture", "methods:verdict-order", "methods:merge-is-not-proof", "methods:only-new-findings-count", "methods:unread-is-open", "methods:left-check-survives", "methods:expired-resume-waits", "methods:asset-debt-ends-by-budget", "methods:limit-has-no-measure", "methods:checklist-one-click"],
};

const METHODS = "server/methods.mjs"; const GATE = "server/production_gate.mjs"; const CHECKS = "server/method_checks.mjs"; const STUDIO = "server/studio.mjs"; const ORCH = "server/orchestrator.mjs"; const ROUTES = "server/v2_routes.mjs"; const DB = "server/db_store.mjs";
const TREES = "server/git_worktrees.mjs"; const SCENE = "server/godot_capture.mjs"; const UPGRADE = "server/methods_upgrade.mjs";
const PROOF = "server/proof_capture.mjs"; const CRITIC = "server/visual_critic.mjs"; const CARD = "web/pivot_card.js";

/** Body of a function or method whose head matches `re`, brace matched; "" when missing. */
const bodyOf = (src, re) => { const m = re.exec(src); if (!m) return ""; const close = matchParen(src, src.indexOf("(", m.index)); return close < 0 ? "" : blockAfter(src, close); };
const fn = (src, name) => bodyOf(src, new RegExp(`\\n\\s*(?:export\\s+)?(?:async\\s+)?function ${name}\\(`));
const method = (src, name) => bodyOf(src, new RegExp(`\\n\\s+(?:async\\s+)?${name}\\(`));
const before = (src, a, b) => { const i = src.search(a); const j = src.search(b); return i >= 0 && j >= 0 && i < j; };
const PREDICATE_IDS = ["user_approved_greybox", "registered_vector_or_hud", "capture_ladder_rung", "approved_playtest", "no_visual_output", "single_maker_connected", "hard_constraint_single_method", "local_or_supplied_evidence", "bounded_proof_work", "user_continue_unproven", "user_edited_export", "user_supplied_capture", "user_override_unproven"];

export async function run(ctx) {
  const src = (rel) => stripJsComments(ctx.text(rel) || "");
  const methods = src(METHODS); const gate = src(GATE); const checks = src(CHECKS); const studio = src(STUDIO); const orch = src(ORCH); const routes = src(ROUTES); const db = src(DB); const proof = src(PROOF); const critic = src(CRITIC); const card = src(CARD);
  const load = (rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);
  const out = [];
  const check = async (rule, body) => {
    const problems = [];
    try { await body((ok, message) => { if (!ok) problems.push(message); }); } catch (e) { problems.push(`self-test failed: ${e?.message || e}`); }
    out.push(verdict(rule, problems));
  };
  const DRAFT = () => ({ pillars: [{ id: "world", title: "World", methodId: "sprites", candidates: [{ id: "sprites", title: "Sprites" }], observables: [{ id: "real", text: "Real art", level: "must" }] }], obligations: [], rules: [] });
  const RULE = (over = {}, x = {}) => ({ id: "NO-STANDIN", title: "No stand-ins", type: "ban", enforcedBy: "critic", exceptions: [{ id: "hud", predicateId: "registered_vector_or_hud", grantedBy: "blueprint_approval", scope: { paths: ["ui/hud/**"] }, expires: ["contract_change"], requiresInstead: "Look at it", ceiling: "PASS", recordedAs: "waived", ...x }], ...over });

  // MTH-01
  await check("methods:contract-and-exceptions", async (need) => {
    const M = await load(METHODS);
    const test = (rule) => M.validateContract(M.canonicalContract({ ...DRAFT(), rules: [rule] }));
    need(test(RULE()).ok, `${METHODS}: a complete rule must be valid`);
    need(!test(RULE({ exceptions: [] })).ok && !test(RULE({ exceptions: undefined })).ok, `${METHODS}: a rule without exceptions[] must be refused`);
    for (const f of ["id", "predicateId", "grantedBy", "scope", "expires", "requiresInstead", "ceiling", "recordedAs"]) need(!test(RULE({}, { [f]: undefined })).ok, `${METHODS}: an exception without ${f} must be refused`);
    need(!test(RULE({}, { scope: { paths: ["**"] } })).ok, `${METHODS}: a project-wide scope must be refused`);
    need(!test(RULE({ enforcedBy: "detector", detector: { id: "literal_token_in_globs", regex: "a+", literals: ["abc"], globs: ["src/**"] } })).ok, `${METHODS}: a pattern in a detector must be refused`);
    const v = fn(methods, "validateContract");
    need(/!Array\.isArray\(r\.exceptions\) \|\| !r\.exceptions\.length/.test(v), `${METHODS}: validateContract() must demand exceptions[]`);
    need(/for \(const f of EXCEPTION_FIELDS\)/.test(fn(methods, "checkException")), `${METHODS}: checkException() must demand every field`);
    need(/catchAll\(g\.glob\)/.test(fn(methods, "checkScope")), `${METHODS}: checkScope() must refuse the whole project`);
    need(!/\beval\s*\(|new Function|new RegExp|\bspawn|child_process/.test(methods), `${METHODS}: nothing in a contract is ever run or compiled`);
    need(/const same = hash === want;/.test(fn(methods, "checkExportDrift")) && !/JSON\.parse/.test(fn(methods, "checkExportDrift")), `${METHODS}: checkExportDrift() only compares hashes`);
    need(!/JSON\.parse|readFileSync/.test(gate), `${GATE}: policy is read from the database, never from a file`);
    for (const t of ["revisions", "grants", "gates", "attempts", "evidence"]) need(db.includes(`CREATE TABLE IF NOT EXISTS method_${t} (`), `${DB}: the additive table method_${t} is missing`);
    need(/DB_SCHEMA_VERSION = 1;/.test(db), `${DB}: additive tables need no new schema_version`);
  });

  // MTH-02
  await check("methods:server-only-grants", async (need) => {
    const { PREDICATES } = await load(METHODS);
    need(PREDICATE_IDS.every((id) => Object.hasOwn(PREDICATES, id)) && Object.keys(PREDICATES).length === PREDICATE_IDS.length, `${METHODS}: PREDICATES must be exactly the ${PREDICATE_IDS.length} known ones`);
    const issue = fn(gate, "issueGrant");
    need(/x\.grantedBy === "user_click" && userInitiated !== true/.test(issue), `${GATE}: a user_click exception needs the user's click`);
    need(/if \(!x\) throw/.test(issue) && /Object\.keys\(clean\)\.length/.test(issue), `${GATE}: issueGrant() needs an exception of the approved contract and a real scope`);
    need(/g\.revision === rev\.revision && !g\.revokedAt && !\(g\.expiresAt && g\.expiresAt <= now\(\)\)/.test(gate), `${GATE}: a grant ends with its revision, its time or a revoke`);
    need(/!alive\(g, rev\)/.test(fn(gate, "evaluateGrants")), `${GATE}: evaluateGrants() must ask alive() at every use`);
    for (const [rel, text] of [[METHODS, methods], [GATE, gate], [CHECKS, checks], [STUDIO, studio], [ORCH, orch]]) need(!/METHOD_OK/.test(text), `${rel}: a marker in code must never count as permission`);
    need(/isServerContractFile\(file, root\)/.test(fn(checks, "runDetectors")), `${CHECKS}: a bee's edit of a contract file must be refused`);
    // v1.3.0: four layers, one answer
    const own = src("server/studio_ownership.mjs"); const M = await load(METHODS); const wt = src(TREES);
    need(M.SERVER_CONTRACT_FILES.join() === "docs/production/methods.json,docs/production/assets.json,docs/production/PRODUCTION_METHODS.md,docs/production/baseline.json", "server/contract_files.mjs: exactly the four contract files are locked");
    for (const f of ["docs/production/methods.json", "DOCS\\Production\\Assets.JSON", "./docs/production/baseline.json", "docs/production/methods.json.", "docs/production/methods.json ", "docs/production/methods.json::$DATA", "docs/x/../production/production_methods.md"]) need(M.isServerContractFile(f), `server/contract_files.mjs: "${f}" is a contract file`);
    for (const f of ["docs/production/plan.md", "docs/methods.json", "docs/production"]) need(!M.isServerContractFile(f), `server/contract_files.mjs: "${f}" is an ordinary path`);
    const C = await import(`data:text/javascript,${encodeURIComponent(ctx.text("server/contract_files.mjs") || "")}`); // only Node built-ins, so the very text that is checked runs
    for (const f of ["../docs/production/methods.json", "a/../../docs/production/methods.json", "../x/docs/production/baseline.json"]) need(!C.isServerContractFile(f), `server/contract_files.mjs: "${f}" leads out of the project`);
    need(C.isServerContractFile("\\\\server\\share\\game\\docs\\production\\methods.json") && C.isServerContractFile("\\\\?\\UNC\\server\\share\\docs\\production\\assets.json"), "server/contract_files.mjs: a network path is an absolute path");
    need(M.isProductionDoc("docs/production/plan.md") && M.isProductionDoc("docs/production/a/b.TXT") && !["docs/production/PRODUCTION_METHODS.md", "docs/production/a.json", "docs/plan.md", "docs/production/*.md", "docs/production/../a.md"].some((f) => M.isProductionDoc(f)), "server/contract_files.mjs: isProductionDoc() is for exact .md and .txt documents only");
    need(/!isServerContractFile\(f, root\)/.test(fn(gate, "repairFilesOf")), `${GATE}: a repair never names a contract file`);
    for (const name of ["merge", "integrate"]) need(/const edits = await contractEdits\([^\n]*\n\s*if \(edits\.length\) throw contractRefusal\(/.test(fn(wt, name)), `${TREES}: ${name}() must refuse changed contract files, also without a seed`);
    need(/"merge-base", target, candidate/.test(fn(wt, "contractEdits")) && /"--no-renames"/.test(fn(wt, "contractEdits")) && /if \(!seed\) return files;/.test(fn(wt, "contractEdits")), `${TREES}: contractEdits() looks from the merge base, and a deletion or rename counts`);
    need(/\|\| isServerContractFile\(violation\.path\) \|\| isServerContractFile\(file\.path\)\) return false;/.test(fn(own, "coveredByGrant")), "server/studio_ownership.mjs: no grant covers a contract file");
    need(/isServerContractFile\(/.test(fn(studio, "arbitrateShared")) && /isServerContractFile\(/.test(fn(studio, "checkShared")), `${STUDIO}: a request and a shared file are never a contract file`);
    // v2.9.1: worktrees get the approved files, a diff hides them only while unchanged, and a merge leaves them behind
    const trees = src(TREES); const index = src("server/index.mjs"); const merge = fn(trees, "merge");
    need(/createWorktreeManager\(\{ dataDir, productionFiles: /.test(index), "server/index.mjs: worktrees must be created with the approved production files");
    need(/planSeed\(projectPath, root, baseCommit, baseRef\)/.test(fn(trees, "create")) && /worktrees\.syncSeed\(/.test(fn(studio, "prepareWorkspace")), `${TREES}: a new and a resumed worktree must hold the approved production files`);
    for (const name of ["diffStat", "diff"]) need(/await diffBase\(projectPath, workerId, /.test(fn(trees, name)), `${TREES}: ${name}() must compare through diffBase()`);
    need((studio.match(/await worktrees\.diffBase\(/g) || []).length === 2, `${STUDIO}: both diffs of a job must start from diffBase()`);
    need(before(merge, /code: "production_docs_changed"/, /\["add", "-A"/) && before(merge, /strip\.commit\(candidate\)/, /"merge-tree"/) && /msg, what\]/.test(merge), `${TREES}: merge() must refuse a changed production file first, then check and merge the stripped commit`);
    for (const [rel, text] of [["server/index.mjs", index], [STUDIO, studio]]) for (const m of text.matchAll(/worktrees\.merge\([^\n]*/g)) need(/\bownFiles[:,]/.test(m[0]), `${rel}: worktrees.merge() needs ownFiles`);
  });

  // MTH-03
  await check("methods:rejected-methods-stay-out", async (need) => {
    need((gate.match(/rejectedIn\(projectId, (?:full|row\.contract)\)/g) || []).length === 2, `${GATE}: saveDraft() and approve() must refuse rejected methods`);
    need(/db\(\)\.pivots\(projectId, pillarId\) >= MAX_PIVOTS/.test(fn(gate, "pivot")) && /target_or_budget_review_required/.test(fn(gate, "pivot")) && /MAX_PIVOTS = 2;/.test(gate), `${GATE}: after two pivots the user decides`);
    need(/rejectedMethods\.includes\(/.test(fn(studio, "refusedEntry")), `${STUDIO}: refusedEntry() must refuse a failed method`);
    need(/const addLeadTasks = \(ctx, entries\) => queueLeadTasks\(ctx, allowEntries\(ctx, entries\)\);/.test(studio) && (studio.match(/queueLeadTasks\(/g) || []).length === 2 && /next = allowEntries\(ctx, found\.entries\);/.test(studio) && /entries = queueLeadTasks\(ctx, next\);/.test(studio), `${STUDIO}: addLeadTasks() and the automatic rework must hand out allowed briefs only`);
  });

  // MTH-04
  await check("methods:one-admission", async (need) => {
    need(/if \(repair && files\.length && arr\(paths\)\.length > 0 && arr\(paths\)\.every\(\(p\) => may\.has\(/.test(fn(gate, "admit")) && /every\(\(p\) => p\.state === "open_proven"\)/.test(fn(gate, "admit")), `${GATE}: a repair needs a proven gate, and touches nothing but the files of the open findings`);
    const task = fn(studio, "runTask"); need(/if \(!stuck\) return openRepair\(job\.projectId, mode\.files \|\| \[\]\);/.test(fn(studio, "repairOnResume")) && /brief\.sharedGrants = openRepair\(ctx\.projectId, mine\);/.test(task) && /const left = openRepair\(ctx\.projectId, grants\);\s*if \(!left\.length\) return/.test(task) && /repairFiles\(projectId, Infinity\)/.test(studio), `${STUDIO}: a repair goes on with the files that still have an open finding, on Resume and before every task that writes`);
    need(/const pass = admitJob\(project\.id, list\);\s*if \(!pass\.ok\) return/.test(studio), `${STUDIO}: start() must ask the gate`);
    need(/kind: "studio_resume"/.test(studio) && /if \(!pass\.ok\) throw httpError\(409/.test(fn(studio, "resumeJob")), `${STUDIO}: resumeJob() must ask the gate`);
    need(/const pass = admitTask\(ctx, dept, brief, readOnly\);\s*if \(!pass\.ok\)/.test(studio), `${STUDIO}: every task must ask the gate`);
    need(/if \(ctx\.gateMode === "read_only" \|\| ctx\.readOnlyJob\) brief\.readOnly = true;/.test(studio), `${STUDIO}: a research job is read-only whatever the Lead planned`);
    need(/kind: "plan_wave", discovery: waveZero/.test(fn(studio, "holdFor")), `${STUDIO}: holdFor() must ask the gate for a Start Work wave`);
    need((orch.match(/this\.studio\?\.holdFor\?\.\((?:project\.id|run\.projectId), \{ dispatch: true, waveZero: isProofWave\(open\.title\) \}\)/g) || []).length === 2, `${ORCH}: startPlanRun() and advancePlanRun() must ask the gate`);
    const workers = method(orch, "runWorkers");
    need(/productionGateOf\(this\.store\)\.admit\(\{[^\n]*kind: "bee", manual: /.test(workers) && /if \(!gateFor\.ok\) \{ blocked\(item, workerId, gateFor\.reason/.test(workers), `${ORCH}: runWorkers() must ask the gate before every bee`);
    need(before(workers, /kind: "bee", manual: /, /this\.launchWorker\(/), `${ORCH}: runWorkers() must ask before it launches`);
    need(/kind: "bee", manual: manual && !approved && !unattended,/.test(workers) && /manual: true, unattended: options\.scheduled === true/.test(orch), `${ORCH}: only a shortcut the user typed just now is manual, never an approved plan or a scheduled task`);
    need(/paths: item\.studio\?\.paths\?\.length \? item\.studio\.paths : \[""\]/.test(workers), `${ORCH}: only a Studio task may use a freed folder, never the Queen's "owns" label`);
    need(/if \(gateFor\.mode === "read_only" && item\.readOnly !== true\) item = \{ \.\.\.item, readOnly: true \};/.test(workers), `${ORCH}: a bee let in as research must be read-only`);
    need(/kind: "workflow" \}\);\s*if \(!gateFor\.ok\) return/.test(routes), `${ROUTES}: a saved workflow must ask the gate`);
    need((studio.match(/\n\s+needOpenGate\(store, [^\n]*"honey_climb"/g) || []).length === 2 && (studio.match(/\n\s+needOpenGate\(store, [^\n]*"ever_buzz"/g) || []).length === 2, `${STUDIO}: Honey Climb and Ever-Buzz must ask at start and at resume`);
    need((studio.match(/launchHold: \(\) => holdReason\(store, orch, \[/g) || []).length === 2, `${STUDIO}: a running climb or marathon must stop when the gate closes`);
    const admit = fn(gate, "admit");
    need(/code: "gate_unreadable"/.test(admit), `${GATE}: an unreadable contract must start nothing`);
    need(before(admit, /hasContract\(projectId\)\) return \{ ok: true, legacy: true/, /if \(manual === true\)/), `${GATE}: a legacy project is always allowed`);
    for (const way of [/if \(proof\?\.pillarId\)/, /coveredByUser\(projectId, paths/]) for (const stop of [/if \(s\.stale\) return no/, /if \(!s\.approved\) return no/, /if \(!s\.resolved\) return no/]) need(before(admit, stop, way), `${GATE}: admit() must refuse an edited, unapproved or undecided contract before any writable way in`);
    need(/\(used\.launches \|\| 0\) >= maxLaunches/.test(fn(gate, "reserveProofLaunch")) && /Math\.min\(v, max\)/.test(fn(gate, "budgetOf")), `${GATE}: the proof budget belongs to the server`);
  });

  // MTH-05
  await check("methods:detectors-and-obligations", async (need) => {
    const { inspectImage, findToken } = await load(CHECKS); const { DETECTORS, validateGlob, matchesGlob } = await load(METHODS);
    need(["literal_token_in_globs", "placeholder_wording_scan", "flat_or_tiny_image", "forbidden_file_kind"].every((id) => Object.hasOwn(DETECTORS, id) && new RegExp(`\\n  ${id}(?:\\(|:)`).test(checks)), `${CHECKS}: the four detectors must exist`);
    need(findToken("draw_rect(a)", "draw_rect") === 0 && findToken("redraw_rects(a)", "draw_rect") === -1, `${CHECKS}: a word is matched as a whole`);
    need(inspectImage(Buffer.alloc(0)).problem === "unreadable", `${CHECKS}: an empty picture is no picture`);
    need(!validateGlob("../x/**").ok && matchesGlob("art/a/b.png", "art/**"), `${METHODS}: globs stay inside the project`);
    need(!/new RegExp|child_process|\bspawn/.test(checks), `${CHECKS}: detectors never build a pattern or start a program`);
    const audit = fn(checks, "auditObligations");
    need(/if \(o\.state !== "final" && !own\) return/.test(audit) && /const gone = files\.filter\(/.test(audit) && /findConsumers\(root, wanted\)/.test(audit), `${CHECKS}: auditObligations() must look for delivery, files on disk and their use`);
    const art = fn(src(UPGRADE), "proposeArt"); need(/skip: isScratch/.test(art) && /auditObligations\(/.test(art) && /entry\(loose, false\)/.test(art), `${UPGRADE}: only art the game uses may be proposed as required, and the proposal must pass the gate's own audit`);
    need(/if \(wt && r\.blocks\.length\) return \{ reject:/.test(fn(studio, "checkMethods")), `${STUDIO}: an Isolated job must refuse a clear stand-in`);
    need(/const methods = checkMethods\([^)]*\);\s*if \(methods\.reject\) throw new Error\(methods\.reject\);\s*const merged = wt \? await integrateWorker\(ctx, wt\) : null;\s*methods\.settle\(\);/.test(studio), `${STUDIO}: the check must run before the work is taken over`);
    need(/!g\.hasContract\(ctx\.projectId\)/.test(fn(studio, "checkMethods")), `${STUDIO}: a legacy project is not checked`);
  });

  // MTH-06
  await check("methods:current-real-capture", async (need) => {
    const rec = fn(gate, "recordVerdict");
    need(/=== rev\.revision && \(cap\.recipeHash \?\? recipe\) === recipe && \(cap\.integrationHash \?\? null\) === \(facts\.integrationHash \?\? null\)/.test(rec), `${GATE}: a proof picture must belong to this revision, recipe and work`);
    need(/if \(c\.blank\) return \["UNVERIFIED"/.test(gate) && /if \(c\.current !== true\) return \["UNVERIFIED"/.test(gate), `${GATE}: a blank or old picture proves nothing`);
    need(/user_supplied_capture/.test(rec) && /addEvidence\(/.test(rec), `${GATE}: a user's picture needs a grant, and every judged picture is kept`);
    need(/validateCaptureCommand\(cmd, \{ resolve: false \}\)/.test(fn(methods, "validateContract")), `${METHODS}: the capture command of a contract must pass validateCaptureCommand()`);
    need(/\(proof \? validateCaptureCommand : validateVerifierCommand\)/.test(src("server/hill_verify.mjs")), "server/hill_verify.mjs: runCapture({ proof: true }) must use validateCaptureCommand()");
    const P = await load(PROOF); const { validateCaptureCommand } = await load("server/hill_verify.mjs");
    const shot = P.buildGodotCaptureCommand({ godotPath: "C:/tools/godot.exe", projectDir: "C:/game", outDir: "C:/out", width: 640, height: 360 }); const words = (shot.command?.args || []).join(" ");
    need(shot.ok && validateCaptureCommand(shot.command, { resolve: false }).ok && /--rendering-driver vulkan/.test(words) && /--write-movie/.test(words) && /--quit-after/.test(words), `${PROOF}: the Godot capture must use the real Vulkan renderer and end by itself`);
    need(/"--windowed", "--single-window", \.\.\.extraArgs/.test(proof) && /--windowed --single-window/.test(words) && ["--fullscreen", "-f", "--maximized", "-m", "--always-on-top", "-t"].every((a) => !P.buildGodotCaptureCommand({ godotPath: "C:/tools/godot.exe", projectDir: "C:/game", outDir: "C:/out", extraArgs: [a] }).ok), `${PROOF}: the Godot capture stays windowed, and no switch may show it`);
    const godot = fn(proof, "captureGodot"); const custom = fn(proof, "captureCommand");
    need(before(godot, /scanWindowCalls\(projectDir\)/, /runCheckCommand\(/) && before(godot, /pickProofScene\(projectDir/, /runCheckCommand\(/) && before(custom, /godotCommandRisk\(v\.command, cwd\)/, /runCmd\(/), `${PROOF}: the fullscreen scan and the scene choice come before every launch, the import included`);
    need((godot.match(/env: CAPTURE_ENV/g) || []).length === 2 && /env: CAPTURE_ENV/.test(custom), `${PROOF}: every capture launch must carry ROYALSWARM_CAPTURE`);
    const S = await load(SCENE);
    need(S.windowCallsIn("func a(m):\n\tDisplayServer.window_set_mode(m)\n").length === 1 && S.windowCallsIn(`func a(m):\n\t${S.CAPTURE_GUARD_LINE}\n\tDisplayServer.window_set_mode(m)\n`).length === 0 && S.isMenuLike("ui/title_screen.tscn") && !S.isMenuLike("fight.tscn"), `${SCENE}: an unguarded window call is found, the advised line settles it, and a title scene is no proof`);
    need(!/child_process|\bspawn|writeFile/.test(src(SCENE)), `${SCENE}: it only reads`);
    const seen = fn(proof, "verifyCaptureProvenance");
    for (const [re, what] of [[/"work_changed"/, "work that changed"], [/startedAt/, "an old picture"], [/"wrong_size"/, "a wrong size"], [/blank/, "a blank picture"], [/hasMotion/, "a still picture of a moving part"], [/isReferenceCopy\(/, "a copy of a concept picture"]]) need(re.test(seen), `${PROOF}: verifyCaptureProvenance() must refuse ${what}`);
    need(!/child_process|\bfetch\s*\(|https?:\/\//.test(proof), `${PROOF}: programs start only through the tracked runner, and nothing is downloaded`);
    need(/heavyWorkers\.add\(id\)/.test(fn(src("server/studio_services.mjs"), "heavySlot")) && /acquireSlot: heavySlot/.test(src("server/studio_services.mjs")), "server/studio_services.mjs: a capture must take the heavy-task slot");
    // v2.12.0: the motion check and Godot's own error lines warn, and never touch the proof
    for (const p of contractProblems(ctx, ["MOTION_MAX_FRAMES", "MOTION_MAX_SUSPECTS"])) need(false, p);
    const MOTION = "server/motion_check.mjs"; const take = fn(proof, "takePictures"); const look = fn(proof, "prove");
    need(before(take, /captures\.save\(place, proof\.shown\)/, /checkMotion\(shot\.files, \{ signal \}\)/) && before(take, /checkMotion\(/, /captures\.dropRaw\(place\)/), `${PROOF}: the motion check reads the raw frames before they are deleted, after the proof pictures are fixed`);
    need(!/motionCheck|suspects|engineLog|checkMotion/.test(look) && /frames: taken\?\.proof\?\.shown\.map/.test(look) && !/motionCheck|suspects|engineLog/.test(gate + critic), `${PROOF}: motion warnings and suspect frames never reach a reviewer or the verdict`);
    need(/suspects \} : \{\}\)/.test(take) && /frame_\$\{PROOF_FRAMES_SHOWN \+ i \+ 1\}\.png/.test(proof) && /export const PROOF_FRAMES_SHOWN = 3;/.test(proof), `${PROOF}: suspect frames are frame_4 and frame_5 in a list of their own beside three proof pictures`);
    need(/new Worker\(workerUrl/.test(src(MOTION)) && /addEventListener\("abort", onAbort/.test(src(MOTION)) && /worker\.terminate\(\)/.test(src(MOTION)) && /files\.slice\(0, MOTION_MAX_FRAMES\)/.test(src(MOTION)) && !/checkMotion|new Worker/.test(src("server/motion_worker.mjs")), `${MOTION}: frames are decoded in one bounded worker that Stop and a time limit end`);
    const thread = src("server/motion_worker.mjs"); need(/decodePng\(/.test(thread) && /Date\.now\(\) > until/.test(thread) && /size > MAX_FRAME_BYTES/.test(thread) && /stopped: error/.test(thread) && /m\.stopped \? \{ stopped:/.test(src(MOTION)) && /stopped early: \$\{m\.stopped\}/.test(card), "server/motion_worker.mjs: it decodes the pictures itself, within a time and size limit, and says why it ended early");
    const M = await load(MOTION); const shut = M.engineLog({ stdout: "", stderr: "" }); const loud = M.engineLog({ ok: true, stdout: "Godot Engine v4\nSCRIPT ERROR: Invalid call\n", stderr: "ERROR: No texture\n" });
    need(/if \(!all\.length && !texts\[0\]\?\.trim\(\)\) return \{ available: false,/.test(src(MOTION)) && shut.available === false && loud.available && loud.errors === 2 && /log: engineLog\(\[r, imp\.result\], /.test(godot), `${MOTION}: Godot's error lines count after exit code 0 too, those of the import as well, and an empty log is never "no errors"`);
    need(/Godot log not available/.test(card) && /frames checked/.test(card), `${CARD}: the card says how many frames were checked and when there is no log`);
    need(/"proof-captures"/.test(src("server/backup_sync.mjs")), "server/backup_sync.mjs: proof-captures is disposable");
  });

  // MTH-07
  await check("methods:verdict-order", async (need) => {
    const { computeVerdict } = await load(GATE); const observables = [{ id: "a", level: "must" }, { id: "b", level: "should" }];
    const say = (a, b, more = {}) => [{ maker: "x", observables: { a, b }, ...more }];
    const good = { capture: { ok: true, blank: false, current: true }, observables, critics: say("meets", "meets") }; const v = (o) => computeVerdict({ ...good, ...o });
    const owed = [{ id: "o", required: true, state: "missing" }];
    need(v({}).verdict === "PASS" && v({ critics: say("meets", "close") }).verdict === "POLISH" && v({ critics: say("unmet", "meets") }).verdict === "IMPLEMENTATION_FIX", `${GATE}: PASS, POLISH and IMPLEMENTATION_FIX`);
    const plateau = v({ critics: say("unmet", "meets"), attempts: { a: 2 } });
    need(plateau.verdict === "METHOD_FAILURE_PIVOT" && plateau.basis === "plateau" && plateau.message.startsWith("two focused fixes did not improve this"), `${GATE}: two fixes without a gain are a plateau`);
    need(v({ critics: say("unmet", "meets"), attempts: { a: 2 }, obligations: owed }).verdict === "MISSING_ASSET", `${GATE}: a missing asset comes before a pivot`);
    need(v({ capture: null, obligations: owed }).verdict === "UNVERIFIED", `${GATE}: without a picture nothing is judged`);
    need(v({ ceilings: [{ predicateId: "p", ceiling: "UNVERIFIED" }] }).verdict === "UNVERIFIED", `${GATE}: a ceiling lowers the verdict`);
    need(!/score/i.test(gate), `${GATE}: a verdict has no scores`);
    need(/fix && \["IMPLEMENTATION_FIX"\]\.includes\(v\.raw\) && v\.open\.includes\(fix\)/.test(fn(gate, "recordVerdict")), `${GATE}: only a focused fix on a valid picture is an attempt`);
    need(/MAX_FOCUSED_FIXES = 2;/.test(gate), `${GATE}: two focused fixes`);
    const C = await load(CRITIC); need([...C.FINDING_STATUS].sort().join() === "cannot_tell,close,meets,misses", `${CRITIC}: the reviewer has four words`);
    need(!/score|confidence/i.test(critic) && !/\d/.test(C.parseFindings(JSON.stringify({ findings: [{ observableId: "a", status: "meets", evidence: "frame_1.png", note: "95% right, 9/10" }] }), [{ id: "a", level: "must" }], ["frame_1.png"]).findings[0].note), `${CRITIC}: the reviewer gives no numbers`);
    let asked = 0; const alone = await C.confirmMethodLimit({ first: { maker: C.makerOf("claude"), methodLimit: true, findings: [] }, seats: [{ id: "claude" }], ask: async () => { asked++; return ""; }, title: "x", observables: [] });
    need(alone.confirmed === false && alone.needs === "human" && asked === 0, `${CRITIC}: the same maker never confirms a method failure`);
  });

  // MTH-08
  await check("methods:merge-is-not-proof", async (need) => {
    const accept = fn(studio, "acceptJob");
    need(/if \(merge && qualityUnproven && confirmQualityUnproven !== true\) throw httpError\(409/.test(accept), `${STUDIO}: merging unproven work needs its own confirmation`);
    need(/const ticks = gateOpen \? pending : \[\];/.test(accept), `${STUDIO}: a closed gate ticks nothing on accept`);
    need(accept && !/setGate|acceptUnproven|recordVerdict|issueGrant/.test(accept), `${STUDIO}: a merge must never touch the gate`);
    need(/if \(ticks\.length && !gate\(\)\.isOpen\(ctx\.projectId\)\)/.test(studio), `${STUDIO}: deferTicks() must refuse ticks while the gate is closed`);
    need(/!productionGateOf\(this\.store\)\.isOpen\(project\.id\)/.test(orch), `${ORCH}: the Queen's own ticks must be refused while the gate is closed`);
    need(/return done\(mandatory \? "unverified" : "passed"/.test(fn(studio, "runWaxSeal")), `${STUDIO}: a skipped required check is never "passed"`);
    need(/sealChecksFor\(cwd, gate\(\)\.approvedChecks\(ctx\.projectId\)\)/.test(fn(studio, "runWaxSeal")), `${STUDIO}: the approved checks run in the Wax Seal`);
    need((studio.match(/\brunProofSeal\(ctx\)/g) || []).length >= 3, `${STUDIO}: the proof seal must run with the Wax Seal, also by hand`);
    need(/confirmQualityUnproven: i\.confirmQualityUnproven === true/.test(routes), `${ROUTES}: accept must pass the user's confirmation on`);
    const okay = fn(gate, "approveProof");
    need(/userInitiated !== true\) throw/.test(okay) && /details\?\.awaitingApproval !== true\) throw/.test(okay) && /captureHash !== g\.details\?\.captureHash\) throw/.test(okay), `${GATE}: only the user approves a passed proof, and only the one they saw`);
    need(/userInitiated !== true\) throw/.test(fn(gate, "switchMethod")), `${GATE}: only the user switches the method`);
    const route = fn(routes, "gateRoute");
    need(/Object\.hasOwn\(USER_EXCEPTIONS,/.test(route) && /\.grants\.some\(\(x\) => x\.id === i\.grantId\)\) throw/.test(route), `${ROUTES}: only listed exceptions, and only this project's grants`);
    need(card && !/window\.open|<dialog|popover|position:\s*fixed|backdrop-filter|will-change/.test(card), `${CARD}: the proof card is plain DOM in the chat`);
    need(card.includes('"Two focused fixes did not improve this"') && /confirmQualityUnproven: true/.test(card), `${CARD}: honest plateau words, and a confirmed merge`);
    const style = (ctx.text("web/styles.css") || "").split("\n").filter((l) => /\.pv-/.test(l)).join("\n");
    need(style && !/backdrop-filter|will-change|position:\s*fixed/.test(style), "web/styles.css: the proof card makes no extra layers");
  });
  // MTH-09 (v1.1.6)
  await check("methods:only-new-findings-count", async (need) => {
    const STUCK = "server/stuck_loop.mjs"; const stuck = src(STUCK); const run = fn(checks, "runDetectors"); const debt = fn(gate, "noteDebt"); const allow = fn(gate, "allowDrawnFiles"); const click = fn(studio, "allowFiles");
    need(before(run, /if \(reads && allowed\?\.has\(key\)\) known = allowed\.get\(key\);/, /else if \(reads && readBefore\)/) && /const fresh = newFindings\(found, known\);/.test(run) && /skipTests && TEST_FILE_RE\.test\(file\)/.test(run), `${CHECKS}: an open debt keeps its own measure, then the file before the job counts, and test files are skipped`);
    need(/const allowed = old \? old\.allowed : /.test(debt) && /allowed: allowedOf\(projectId, rev\)/.test(fn(gate, "checkFiles")) && /allowed: allowedOf\(projectId, rev\)/.test(fn(gate, "refreshDebt")), `${GATE}: a debt never takes a newer state of the file as old`);
    need(/ctx\.integration\.baseCommit\}:\$\{file\}/.test(fn(studio, "textsBefore")) && /\{ readBefore: \(rel\) => audit\.before\?\.get\(rel\) \}/.test(fn(studio, "checkMethods")), `${STUDIO}: old means before the job began`);
    need(/if \(userInitiated !== true\) throw/.test(allow) && /predicateId: "registered_vector_or_hud"/.test(allow) && /for \(const g of made\) revokeGrant\(/.test(allow) && /scope: \{ paths: files \}/.test(allow) && !/\*\*|folder/i.test(allow), `${GATE}: only the user allows drawn files, all or nothing, and only the files themselves`);
    need(/rev\.revision !== revision/.test(allow) && /if \(!drawnFiles\(projectId, blocks\)\) throw/.test(allow) && /evidence: \{ rules: \[ruleId\] \}/.test(allow) && /blocks\.every\(\(b\) => allowsDrawn\(rules\.get\(b\.ruleId\)\)\)/.test(fn(gate, "drawnFiles")), `${GATE}: the click asks again for the revision and for rules about drawn shapes, and names those rules`);
    need(/d\.tier !== "block"\)/.test(debt) && !/\.slice\(-MAX_DEBT\)/.test(debt) && /filter\(\(f\) => !unseen\.has\(f\)\)/.test(debt) && /rest\.set\(low\(d\.file\), d\.file\)/.test(debt) && /hit\.tier === "block" \|\| unclear\+\+ < MAX_HITS\) hits\.push\(hit\); else dropped\.add\(file\);/.test(run), `${GATE}, ${CHECKS}: no limit drops a clear finding, and what was not looked at stays open`);
    need(/blocks: e\.contractFiles, revision: e\.contractRevision,/.test(click) && /catch \(err\) \{\s*const left = gate\(\)\.takeBack\(ids\);[^]*?failed: true[^]*?throw err;/.test(click), `${STUDIO}: a retry that cannot start takes the new exception back, and says so when it could not`);
    need(/methodStore\.transaction\(\(\) => \{[^]*?allowDrawnFiles\([^]*?saveAllowed\([^]*?\}\);/.test(click) && before(click, /saveAllowed\(job\.id, \[\.\.\.earlier, \{ ids: made/, /tryAgain\(job/), `${STUDIO}: the exception and its note are saved in one step before the retry`);
    need(/dropIdleGrants\(job\);/.test(fn(studio, "dropReports")) && /!a\.failed && \(job\.spent\.writers \|\| 0\) > a\.writers/.test(fn(studio, "dropIdleGrants")) && before(fn(studio, "dropIdleGrants"), /takeBack\(a\.ids\)/, /saveAllowed\(/) && /if \(!readOnly\) save\(ctx, \{ spent: \{ writers:/.test(studio) && /dropIdleGrants\(j\);/.test(studio), `${STUDIO}: a job that ends before a bee that may write takes the exception back too, and forgets it only when it is gone`);
    const left = fn(studio, "noteLeftDebt"); need(/noteDebt\(ctx\.projectId, r\.hits, \{ checked: left, jobId: ctx\.id \}\);/.test(left) && /readBefore: \(rel\) => before\.get\(rel\)/.test(left) && /await noteLeftDebt\(ctx\);/.test(fn(studio, "runJob")) && /\["stopped", "failed"\]\.includes\(rows\(\)\?\.getJob\(ctx\.id\)\?\.status\)\) await noteLeftDebt\(ctx\);/.test(fn(studio, "launch")) && /noteLeftDebt\(newContext\(job/.test(fn(studio, "endPaused")), `${STUDIO}: what a failed or stopped Checkpointed bee leaves becomes a debt before the job ends`);
    need(/copies\.find\(/.test(fn(studio, "textsBefore")) && /listSnapshots\(ctx\.projectId\)\.filter\(\(s\) => s\.jobId === ctx\.id\)\.reverse\(\)/.test(fn(studio, "textsBefore")), `${STUDIO}: Checkpointed compares with the first copy of the job, never with a later one`);
    need(/entry\?\.contractFiles\?\.length \? \[STUCK_ALLOW\] : \[\]/.test(stuck) && /drawnFiles\(ctx\.projectId, blocks\)/.test(studio), `${STUCK}: the button is only on a card about shapes and labels drawn in code`);
    const raw = ctx.text(CHECKS) || ""; need(/if \(!files\.length \|\| files\.length > MAX_DRAWN_FILES\) return null;/.test(raw) && raw.includes('g.ruleId === "MTH-05" && !TEXT_DETECTORS.includes(rule?.detector?.id)) return false;') && raw.includes("if (arr(g.evidence?.rules).length && !g.evidence.rules.includes(rule.id)) return false;") && raw.includes("|(?:^|\\/)test_[^/]+"), `${CHECKS}: at most 40 exact files, no picture through MTH-05, only the rules that refused, and test_ files in any folder`);
    need(/export const stuckActions = \(entry\) => \[\.\.\.STUCK_ACTIONS\./.test(stuck), `${STUCK}: the button that allows files is never the first one`);
    const C = await load(CHECKS); const S = await load(STUCK);
    const many = (dir) => Array.from({ length: C.MAX_DRAWN_FILES + 1 }, (_, i) => ({ file: `${dir(i)}/f${i}.gd` }));
    need(C.MAX_DRAWN_FILES === 40 && C.drawnScope(many(() => "ui/art")) === null && C.drawnScope(many(() => "ui/art").slice(1))?.files.length === 40 && C.drawnScope([{ file: "ui/*.gd" }]) === null, `${CHECKS}: drawnScope() self-test failed`);
    const waives = (detector, over = {}) => Boolean(C.waiverFor({ contract: {}, rule: { id: "R", detector: { id: detector } }, file: "ui/a.png", grants: [{ predicateId: "registered_vector_or_hud", ruleId: "MTH-05", scope: { paths: ["ui/**"] }, ...over }] }));
    need(C.TEXT_DETECTORS.every((d) => waives(d)) && !waives("flat_or_tiny_image") && !waives("forbidden_file_kind") && waives("flat_or_tiny_image", { predicateId: "user_approved_greybox" }) && !waives("literal_token_in_globs", { evidence: { rules: ["OTHER"] } }), `${CHECKS}: waiverFor() self-test failed`);
    const rule = (over) => ({ id: "R", detector: { id: "literal_token_in_globs" }, ...over }); need(!C.allowsDrawn(rule()) && C.allowsDrawn(rule({ id: "NO-PRIMITIVE-ART" })) && C.allowsDrawn(rule({ exceptions: [{ predicateId: "registered_vector_or_hud" }] })) && !C.allowsDrawn(rule({ id: "NO-PRIMITIVE-ART", detector: { id: "flat_or_tiny_image" } })), `${CHECKS}: allowsDrawn() self-test failed`);
    // v1.1.7: an old button goes for good, and what was allowed can be taken back while the gate is open
    need(/if \(err\?\.code === "ERR_REVISION_MISMATCH"\) dropStaleAllow\(job, e\);/.test(fn(studio, "stuckAction")) && /contractFiles: null/.test(fn(studio, "dropStaleAllow")) && /refreshStudioAction/.test(fn(studio, "dropStaleAllow")), `${STUDIO}: a card made with an older contract loses its button to allow files, also after a reload`);
    const pv = src("web/pivot_card.js"); need(before(pv.slice(pv.indexOf("    onClick(e) {")), /at\("\[data-pv-revoke\]"\)/, /if \(!p\) return false;/) && /exceptionStripHtml\(\{ view: ui\.view/.test(pv) && /view\.gate\?\.open !== true\) return "";/.test(pv), "web/pivot_card.js: while the gate is open, every exception the user allowed still has its Revoke button");
    need(/files\.size > 1/.test(fn(gate, "hudFolders")) && /waiverFor\(/.test(fn(gate, "hudFolders")), `${GATE}: a HUD folder is only offered for several refused files that nothing answers yet`);
    need(S.stuckActions({ contractFiles: [{ file: "a" }] }).at(-1) === S.STUCK_ALLOW && S.stuckActions({ contractFiles: [{ file: "a" }] })[0] !== S.STUCK_ALLOW && (ctx.text("web/render_utils.js") || "").includes(`"${S.STUCK_ALLOW_LABEL}": "`) && !S.stuckActions({}).includes(S.STUCK_ALLOW) && S.stuckActionOf(S.STUCK_ALLOW_LABEL) === S.STUCK_ALLOW, `${STUCK}: stuckActions() self-test failed`);
    need(["tests/a.gd", "a.test.js", "test_a.py", "game/test_a.py"].every((f) => C.TEST_FILE_RE.test(f)) && !C.TEST_FILE_RE.test("ui/contest.gd"), `${CHECKS}: TEST_FILE_RE self-test failed`);
    need(raw.includes('g.ruleId === "MTH-05" && rule.id !== "MTH-05" && !onlyDrawn(rule)) return false;') && /\(onlyDrawn\(rule\) && \(rule\.detector\.id === "placeholder_wording_scan"/.test(raw), `${CHECKS}: an exception for drawn things answers no ban of another word`);
    const hud = [{ predicateId: "registered_vector_or_hud", ruleId: "MTH-05", scope: { paths: ["ui/**"] } }]; const banOf = (w) => rule({ id: "NO-PRIMITIVE-ART", detector: { id: "literal_token_in_globs", literals: [w] } }); need(C.allowsDrawn(banOf("draw_rect")) && !C.allowsDrawn(banOf("eval")) && C.waiverFor({ contract: {}, rule: banOf("draw_rect"), file: "ui/a.gd", grants: hud }) && !C.waiverFor({ contract: {}, rule: banOf("eval"), file: "ui/a.gd", grants: hud }), `${CHECKS}: only known drawing words are drawn things`);
    need(/evidence: \{ rules \}/.test(fn(gate, "allowHudFolders")) && /if \(!rules\.length\) throw/.test(fn(gate, "allowHudFolders")) && /userInitiated !== true\) throw/.test(fn(gate, "allowHudFolders")), `${GATE}: the server alone fills in the rules of a HUD folder`);
  });
  // MTH-10 (v1.1.7)
  await check("methods:unread-is-open", async (need) => {
    const run = fn(checks, "runDetectors"); const read = fn(checks, "readText"); const left = fn(studio, "noteLeftDebt");
    need(/\[\.\.\.dropped, \.\.\.unread, /.test(run) && (read.match(/if \(isScript\(rel\)\) failed\?\.\(\);/g) || []).length === 2, `${CHECKS}: a script that could not be read stays open by name`);
    need(/for \(const x of cmp\.errors \|\| \[\]\) files\.add\(x\.relPath\);/.test(left) && /ownsWithoutCopy\(ctx\.project, \[\.\.\.lost\]\)/.test(left) && /unread = \(cmp\.errors \|\| \[\]\)\.map/.test(fn(studio, "auditWorker")), `${STUDIO}: one unreadable file never switches off the check of the others`);
    need(/tier: "flag", outside: true/.test(fn(studio, "outsideFindings")) && !/restore/.test(fn(studio, "outsideFindings") + left) && /if \(h\.outside && old && !old\.outside\) continue;/.test(fn(gate, "noteDebt")), `${STUDIO}, ${GATE}: changes outside the job are unclear, never put back, and make no blocking row weaker`);
    need(/todo\.forEach\(\(dir\) => unseen\(dir\)\);\s*return out;/.test(fn(checks, "filesIn")), `${CHECKS}: a folder that was not looked into is named`);
    const C = await load(CHECKS); need(C.decodeText(Buffer.from([0xff, 0xfe, 0x41, 0])) === "A" && C.decodeText(Buffer.from([0xfe, 0xff, 0, 0x41])) === "A" && C.decodeText(Buffer.from([1, 0, 2])) === null, `${CHECKS}: decodeText() self-test failed`);
  });
  // MTH-11 (v1.1.7)
  await check("methods:left-check-survives", async (need) => {
    need(/status, reason: reason \|\| null, spent: \{ \.\.\.owesLeftCheck\(ctx, status\)/.test(studio) && /status: "stopped", reason, spent: \{[^\n]*owesLeftCheck\(ctx, "stopped"\)/.test(fn(studio, "endPaused")) && /status: view\.status, reason, spent: owesLeftCheck\(ctx, view\.status\)/.test(studio), `${STUDIO}: the mark is written together with the final status`);
    need(/retryLeftChecks\(p\.id\)/.test(studio) && /retryLeftChecks\(project\.id\);/.test(studio) && (studio.match(/pendingLeftDebt: false/g) || []).length === 1, `${STUDIO}: the start of the app and the next job look again, and one place takes the mark away`);
    need(/"left_unchecked"/.test(fn(gate, "admit")), `${GATE}: nothing that writes starts before the look`);
  });
  // MTH-12 (v1.1.7)
  await check("methods:expired-resume-waits", async (need) => {
    need(/const pending = endPaused\([^\n;]*\)\.catch\(\(\) => \{\}\);[^\n]*\n\s*throw httpError\(409, [^\n]*\{ pending \}\);/.test(fn(studio, "resumeJob")) && (studio.match(/await err\?\.pending; throw err;/g) || []).length === 3, `${STUDIO}: an expired Resume hands its look over, and every caller waits for it; a look that fails is caught here, never left without a handler`);
    need(/studio\.resumeJob\([^\n]*catch \(e\) \{ await e\?\.pending; throw e; \}/.test(routes), `${ROUTES}: the answer comes after the findings are saved`);
  });
  // MTH-13 (v1.1.7)
  await check("methods:asset-debt-ends-by-budget", async (need) => {
    need(/const isGone = \(abs\) => \{ try \{ fs\.statSync\(abs\); return false; \} catch \(e\) \{ return e\?\.code === "ENOENT" \|\| e\?\.code === "ENOTDIR"; \} \};/.test(gate) && /filter\(\(f\) => f && !isGone\(path\.join\(root, f\)\)\)/.test(fn(gate, "settleAssets")) && !/existsSync/.test(fn(gate, "settleAssets")), `${GATE}: only a file the system does not know is a deleted one`);
    need(/\(isAssetDebt\(d\) \|\| !clean\.has\(low\(d\.file\)\)\)/.test(fn(gate, "noteDebt")) && /files: added\.filter\(isAssetFile\)/.test(fn(studio, "checkMethods")), `${GATE}, ${STUDIO}: a clean file never ends a debt about the number of files, and the row lists them`);
    need(before(fn(gate, "amendProofBudget"), /saveDetails\(/, /settleAssets\(projectId, rev\)/) && /settleAssets\(projectId, rev\)/.test(fn(gate, "refreshDebt")), `${GATE}: it is counted again after a new budget and on every refresh`);
  });
  // MTH-14 (v1.1.7)
  await check("methods:limit-has-no-measure", async (need) => {
    need(/TEXT_DETECTORS\.includes\(/.test(fn(gate, "allowedOf")) && /restOf\(d\)/.test(fn(gate, "allowedOf")) && /if \(!out\.has\(key\)\) out\.set\(key, null\);/.test(fn(gate, "allowedOf")), `${GATE}: every finding in a file nobody looked at counts`);
  });
  // MTH-15 (v1.3.0)
  await check("methods:checklist-one-click", async (need) => {
    const M = await load(METHODS); const sync = src("server/checklist_sync.mjs"); const up = src(UPGRADE); const index = src("server/index.mjs");
    const art = { id: M.ART_CHECKLIST_ID, pillarId: "world", state: "final", required: true, files: ["art/a.png"] };
    const made = (retiredArt) => M.canonicalContract({ ...DRAFT(), obligations: [art], ...(retiredArt === undefined ? {} : { retiredArt }) }); const ok = (list) => M.validateContract(made(list)).ok;
    need(M.serializeContract(made([])) === M.serializeContract(made()) && !("retiredArt" in made([])), `${METHODS}: no retired art means the same bytes as before`);
    need(/Array\.isArray\(d\.retiredArt\) && !d\.retiredArt\.length\)\) delete d\.retiredArt;/.test(methods) && /d\.retiredArt = sortedPaths\(d\.retiredArt\);/.test(methods), `${METHODS}: canonicalContract() sorts retiredArt and leaves an empty one out`);
    need(made(["b.png", "a.png", "B.png"]).retiredArt.length === 2 && made(["b.png", "a.png"]).retiredArt[0] === "a.png", `${METHODS}: retiredArt is sorted and names each path once`);
    need(ok(["old"]) && !ok(["**"]) && !ok(["*/x.png"]) && !ok(["art"]) && !ok(["art/a.png"]) && !ok(Array.from({ length: 201 }, (_, i) => `old/${i}.png`)), `${METHODS}: retiredArt needs a limit, no catch-all and nothing that is still on the checklist`);
    const amend = fn(gate, "amendChecklist"); const write = amend.slice(amend.indexOf("s.transaction("));
    need(/^\{\s*if \(userInitiated !== true\) throw/.test(amend), `${GATE}: amendChecklist() starts with the user's click`);
    need(/expectedRevision !== rev\.revision \|\| expectedContractHash !== rev\.contractHash/.test(amend) && /if \(jobWorks\(projectId\)\) throw/.test(amend) && /drift\(projectId, rev\)\.stale\) throw/.test(amend), `${GATE}: amendChecklist() needs the contract the user saw, no working job and an unedited export`);
    need(before(amend, /const rejected = rejectedIn\(projectId, next\); if \(rejected\.length\) throw/, /return \{ changed: false/), `${GATE}: amendChecklist() refuses a rejected method before it can say that nothing changed`);
    need(/if \(rulesOf\(next\) !== rulesOf\(rev\.contract\)\) throw/.test(amend) && /o\?\.id !== ART_CHECKLIST_ID/.test(gate), `${GATE}: amendChecklist() changes nothing but the checklist`);
    need(/catch \{ return true; \}/.test(fn(gate, "jobWorks")), `${GATE}: jobs that cannot be read count as working`);
    need(/placeGate\(/.test(write) && /\{ \.\.\.g, details: prunedDetails\(/.test(write) && /s\.moveToRevision\(projectId, rev\.revision, draft\.revision, inForce\)/.test(write) && /filter\(\(g\) => alive\(g, rev\)\)/.test(write), `${GATE}: gate rows, exceptions in force and used tries go along in one database step`);
    need(!/addGrant|issueGrant|open_proven|open_accepted/.test(amend) && /state: old\?\.state \?\? "locked"/.test(gate), `${GATE}: a checklist change never grants or opens anything`);
    need(before(amend, /s\.transaction\(/, /exportContract\(projectId\)/), `${GATE}: the files follow the database`);
    need(/UPDATE method_grants SET revision = \?[^"]*AND revoked_at IS NULL/.test(db) && /UPDATE method_attempts SET revision = \?[^"]*observable_id <> ''/.test(db), `${DB}: exceptions and tries are moved, an ended one is left behind`);
    need(/if \(!older \|\| !isCutOffExport\(/.test(gate), `${GATE}: only a cut-off export is written again`);
    need(/!isRetired\(f, retired\)\)\.slice\(0, MAX_ART_CANDIDATES\)/.test(fn(up, "proposeArt")) && /!isRetired\(f, retired\)/.test(fn(up, "repairFor")), `${UPGRADE}: retired art leaves before the limits and never comes back`);
    need(!/checklist|amendChecklist/i.test(fn(studio, "acceptJob")) && before(fn(studio, "acceptWithChecklist"), /checklistAnswer\(/, /await acceptJob\(/) && before(fn(studio, "acceptWithChecklist"), /await acceptJob\(/, /syncDeleted\(/) && /if \(choice !== "update"\) return/.test(fn(studio, "acceptWithChecklist")), `${STUDIO}: the question stands before the merge, the change after it, and acceptJob() knows nothing of it`);
    need(/studio\.acceptWithChecklist\(/.test(routes) && !/studio\.acceptJob\(/.test(routes), `${ROUTES}: a click on Merge or Keep goes through the question`);
    need(/const choice = checklistAnswer\(seen, body\.checklist\);/.test(index) && /out\.merged && choice === "update" \? syncDeleted\(/.test(index), "server/index.mjs: merging a bee's copy asks the same question");
    need(/known && answer\.token === seen\.token/.test(fn(sync, "checklistAnswer")) && /gate\.isGone\(/.test(fn(sync, "syncDeleted")) && /canonicalJson\(plan\.state\) !== canonicalJson\(seen\.state\)/.test(fn(sync, "syncDeleted")), "server/checklist_sync.mjs: the answer counts for what the user saw, and the files are looked at again");
    const asked = fn(sync, "askDeleted");
    need(/files, plan\.state\]\)\)/.test(fn(sync, "previewDeleted")) && (asked.match(/throw unread\(e\);/g) || []).length === 2 && !/catch[^\n]*(?:return null|\{\s*\})/.test(asked), "server/checklist_sync.mjs: deleted art that cannot be read stops the merge, and the token covers the whole result");
    need(/recheck: \(now\) => recheck\(inFolder\(now\)\) \}\);/.test(index) && /recheck: \(now = null\) => recheck\(/.test(fn(studio, "acceptWithChecklist")) && /if \(cmp\?\.ok !== true\) throw/.test(fn(studio, "deletedArt")), "server/index.mjs, server/studio.mjs: what the user confirmed is looked at once more right before it is taken over");
    need(/if \(!merge && recheck\) await recheck\(\);/.test(fn(studio, "acceptJob")) && /if \(recheck\) \{ try \{ await recheck\([^\n]*catch \(e\) \{ await rollBack\(\); throw e; \} \}\s*const m = await git\(/.test(src("server/git_worktrees.mjs")), "server/git_worktrees.mjs: merge() asks its caller once more behind the lock, right before git merge");
    need(/isRetired\("assets\/hero\.png", retired\) \? \[\]/.test(fn(up, "proposeArt")) && (up.match(/withRetired\(/g) || []).length === 3, `${UPGRADE}: a proposal, a model's version and an upgrade keep everything that is retired`);
    need(/if \(e\?\.code !== "not_checklist_only"\) throw e;/.test(fn(up, "persistApprovedContract")) && !/if \(done\.changed\) return/.test(up), `${UPGRADE}: an edited contract file is never approved over, and no change is no new revision`);
    need(/=> artStateOf\(gateStatus\(d, c\)\.contract\)/.test(src("server/app_actions.mjs")) && /artPlan\(d, c, wish\)\.state/.test(src("server/app_actions.mjs")), "server/app_actions.mjs: a card compares and applies the whole item, required or not included");
    const page = src("web/methods_upgrade.js"); need(/const seq = \+\+auditSeq;/.test(page) && /if \(seq !== auditSeq\) return;/.test(page) && (page.match(/keepTyped\(\);/g) || []).length >= 4, "web/methods_upgrade.js: a redraw keeps the typed text, and an older audit never answers over a newer one");
    const callers = ctx.list({ under: "server", ext: [".mjs"] }).map((f) => (typeof f === "string" ? f : f.rel)).filter((rel) => /\.amendChecklist\(/.test(src(rel))).sort().join();
    need(callers === "server/checklist_sync.mjs,server/index.mjs,server/methods_upgrade.mjs", `amendChecklist() is called from ${callers}: only the user's clicks may`);
    need(/const click = body\.approvedBy === "user_click";/.test(up) && /hashInputs\(plan\.state\) !== body\.planHash/.test(up), `${UPGRADE}: the checklist route only shows until the user clicks on that result`);
  });
  return out;
}
