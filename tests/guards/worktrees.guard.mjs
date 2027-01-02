// Mechanism: Workers — where the bees' working copies lie and how they are put away (WRK-44), that nothing done in one reaches the project
// around it (HST-36), and that every temp folder names its owner (DAT-22). Structure only: real Git, locked files and dead owners are in
// tests/v130_worktrees_and_storage.test.mjs.
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "worktrees",
  mechanism: "Workers",
  rules: ["worktrees:project-local-and-parked", "worktrees:contained", "worktrees:owned-temp"],
};

const WT = "server/git_worktrees.mjs"; const KEEP = "server/worktree_keeper.mjs"; const STORAGE = "server/worktree_storage.mjs"; const DIRS = "server/internal_dirs.mjs"; const OWNER = "server/temp_owner.mjs";
const IDX = "server/index.mjs"; const STUDIO = "server/studio.mjs"; const PANEL = "web/storage_panel.js"; const RIG = "tests/v2120_studio_rig.mjs";
/** Who walks through a whole project, and the list its skip names are in. */
export const PROJECT_WALKERS = Object.freeze({
  "server/godot_capture.mjs": "SKIP_DIRS", "server/proof_capture.mjs": "SIDE_SKIP", "server/scoped_snapshots.mjs": "TOOL_CHURN_DIRS", "server/project_files.mjs": "ignored", "server/studio_ownership.mjs": "SCAN_SKIP_DIRS",
});

const fn = (src, name) => {
  const m = new RegExp(`(?:^|\\n)\\s*(?:export\\s+)?(?:async\\s+)?function ${name}\\(`).exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};
/** Do these texts all stand in `src`, in this order? */
const inOrder = (src, ...parts) => { let at = -1; return parts.every((p) => { at = src.indexOf(p, at + 1); return at >= 0; }); };

export async function run(ctx) {
  const cache = new Map();
  const src = (rel) => { if (!cache.has(rel)) cache.set(rel, stripJsComments(ctx.text(rel) || "")); return cache.get(rel); };
  const wt = src(WT); const idx = src(IDX); const studio = src(STUDIO);
  const server = ctx.list({ under: "server", ext: [".mjs"] }).map((f) => (typeof f === "string" ? f : f.rel));
  const out = [];
  const check = (rule, body) => { const problems = []; body((ok, message) => { if (!ok) problems.push(message); }); out.push(verdict(rule, problems)); };

  // WRK-44
  check("worktrees:project-local-and-parked", (need) => {
    need(/const placeFor = \(projectPath, root\) => placesOf\(projectPath, root\)\.find\(\(p\) => p\.kind === \(locationOf\(path\.resolve\(projectPath\)\) === "sibling" \? "sibling" : "project"\)\);/.test(wt), `${WT}: a new copy goes into the project or beside it, never into the data folder`);
    const prep = fn(wt, "preparePlace");
    need(inOrder(prep, "refuseLinks(place)", '"ls-tree"', "length <= pathLimit", "if (!allowed) throw noPlace(", '"ls-files"', '"check-ignore"', '"info/exclude"', "writeFileAtomic(file", "if (!(await ignored())) throw", "fs.mkdirSync(place.wt", "refuseLinks(place)", '".gdignore"'), `${WT}: preparePlace() must check links, path length, tracked files and the exclude line before the folder is made, and links again after it`);
    for (const name of ["create", "materializeUnlocked"]) need(inOrder(fn(wt, name), "await preparePlace(", '"worktree", "add"'), `${WT}: ${name}() must go through preparePlace() before "git worktree add"`);
    for (const rel of server) if (/"worktree",\s*"prune"/.test(src(rel))) need(false, `${rel}: "git worktree prune" also drops copies of other projects and drives; take out one entry with unregister()`);
    const park = fn(wt, "parkUnlocked");
    need(inOrder(park, "const busy = inUse(", "if (busy) throw", "await ownWorktree(", "await commitSnapshot(", "refuseLarge: true", "!(await isClean(cwd))) throw", "if (ignored.length) throw", "if (inner.length) throw", "if (unread.length) throw", "await keepBest()", "writeFileAtomic(note, ", "const late = inUse(", "if (late) {", "renameWithRetry(wt.path, trash", "unregister(root, wt.path)", "renameWithRetry(trash, wt.path)", "!== head) {", "await removeTree(trash)"), `${WT}: parkUnlocked() must save and check everything, rename, take the entry off Git's list, look at the branch again and only then delete the trash`);
    need(!/removeTree\(wt\.path|rmSync\(wt\.path/.test(park), `${WT}: parkUnlocked() may only delete in the trash, never the copy itself`);
    need(!/removeTree\((?!trash\))/.test(park), `${WT}: parkUnlocked() deletes only what it renamed itself; what lies in the trash already goes through dropEntry() after parkedNote()`);
    const note = fn(wt, "parkedNote");
    need(/n\.entry !== entry \|\| !aboutFolder\(n, dir\)/.test(note) && /"merge-base", "--is-ancestor", n\.commit/.test(note), `${WT}: parkedNote() must prove that the note is about exactly this folder and that what was saved is on the branch`);
    const finish = fn(wt, "finishParksUnlocked");
    need(inOrder(finish, "const note = await parkedNote(root, p, e.name); if (!note) continue;", "fs.renameSync(dir, at)", "await dropEntry(p, e.name)") && !/removeTree\(|rmSync\(/.test(finish), `${WT}: finishParks() brings back or deletes a folder in the trash only with its note, never for its name or its .git link`);
    const only = fn(wt, "onlyHere");
    need(/!toolMade\(cwd, e\)/.test(only) && /reposBelow\(cwd, /.test(only) && !/no-empty-directory/.test(only), `${WT}: onlyHere() looks beside and into every ignored folder; a name alone never makes one disposable`);
    need(/const park = async [^\n]*withProjectLock\(/.test(wt) && /const materialize = async [^\n]*withProjectLock\(/.test(wt), `${WT}: park() and materialize() run behind the project lock`);
    const sweep = fn(src(KEEP), "sweepIdle");
    need(/w\.kind === "legacy"[^\n]*continue;/.test(sweep) && /inUse\(\{/.test(sweep), `${KEEP}: the idle clock never touches copies in the data folder or copies in use`);
    const st = src(STORAGE); const planOf = fn(st, "planOf");
    need(/confirm !== true\) throw/.test(planOf) && /plans\.delete\(/.test(planOf), `${STORAGE}: a click needs a confirmation and works once per preview`);
    for (const name of ["parkLegacy", "cleanTemp"]) need(/^\{\s*const plan = planOf\(body\);/.test(fn(st, name).trim()) && !/body\b(?!\))/.test(fn(st, name)), `${STORAGE}: ${name}() works from the plan of a preview only, never from a path in the request`);
    need((idx.match(/worktreeStorage\.parkLegacy\(/g) || []).length === 1 && !/parkLegacy|cleanTemp/.test(fn(idx, "tidyWorktrees")), `${IDX}: copies of older versions are parked by the user's click only, never at the start`);
    need(/if \(m === "POST" && p === "\/api\/storage\/worktrees\/park-legacy"\)/.test(idx), `${IDX}: parking old copies is a POST`);
    need(/\["project", "sibling"\]\.includes\(body\.worktreeLocation\)\) throw/.test(src("server/state_store.mjs")), "server/state_store.mjs: worktreeLocation is one of two places, never a free folder");
    need(/const at = ticks\.length \? await folderOf\(jobId\) : null;/.test(studio) && /const back = run\.spent\.state\?\.best \? await withFolder\(run\) : null;/.test(studio), `${STUDIO}: a parked folder comes back before ticks are written into it or a climb goes back to its best`);
    need(/await withFolder\(check\(\)\)/.test(studio) && /const at = await folderOf\(ctx\.id\);/.test(studio), `${STUDIO}: Resume makes a parked folder again first`);
    for (const name of ["measure", "refresh"]) need(inOrder(fn(src(PANEL), name), "++", "await api(", "!host.isConnected) return;") && /if \(seq !== (?:measureSeq|sumSeq) \|\| !host\.isConnected\) return;/.test(fn(src(PANEL), name)), `${PANEL}: ${name}() drops an answer that is not the last one before it keeps or shows anything`);
    need(inOrder(fn(src(PANEL), "measure"), "++measureSeq", "await placing; if (seq !== measureSeq) return;", "await api("), `${PANEL}: measure() waits for a place that is being saved, or the old one shows for a moment`);
    need(/worktreeLocation/.test(src(PANEL)) && !/body: JSON\.stringify\([^)]*path/.test(src(PANEL)), `${PANEL}: the choice of the place, without a folder name`);
  });

  // HST-36
  check("worktrees:contained", (need) => {
    need(/RSDS_INTERNAL_SKIP_DIRS = Object\.freeze\(\[MANAGED_DIR, SIBLING_DIR\]\)/.test(src(DIRS)), `${DIRS}: RSDS_INTERNAL_SKIP_DIRS names both folders`);
    for (const [rel, list] of Object.entries(PROJECT_WALKERS)) need(new RegExp(`\\b${list} = [^\\n]*\\.\\.\\.RSDS_INTERNAL_SKIP_DIRS`).test(src(rel)), `${rel}: ${list} must hold ...RSDS_INTERNAL_SKIP_DIRS, or the walker reads every working copy as part of the project`);
    need(/SCAN_SKIP_DIRS/.test(src("server/methods_upgrade.mjs")), "server/methods_upgrade.mjs: walks with SCAN_SKIP_DIRS");
    need(/gitEnv\(\{ \.\.\.ceilingEnv\(cwd\), /.test(src("server/checkpoints.mjs")), "server/checkpoints.mjs: git() must stop at the folder of the copies (ceilingEnv)");
    need(/Object\.assign\(childEnv, ceilingEnv\(cwd, env\)\);/.test(src("server/runners.mjs")), "server/runners.mjs: a bee's own Git must stop there as well");
    need(/\.\.\.ceilingEnv\(worktreePath, cleanEnv\)/.test(src("server/worktree_preview.mjs")), "server/worktree_preview.mjs: a preview's Git must stop there as well");
    for (const [name, before] of [["syncSeed", '"merge", "--ff-only"'], ["commitSnapshot", '"add", "-A"'], ["resetTo", '"reset", "--hard"'], ["resetToTree", "const setAside = await commit("], ["integrate", '"merge", "--no-ff"'], ["parkUnlocked", "commitSnapshot("], ["remove", '"worktree", "remove"']])
      need(inOrder(fn(wt, name), "ownWorktree(", before), `${WT}: ${name}() must prove with ownWorktree() that the folder is ours before it changes anything`);
    const list = fn(wt, "list"); const remove = fn(wt, "remove");
    need(/offBranch: true/.test(list) && /\.\.\.worktrees\.map\(\(w\) => w\.branch\)\]\)/.test(list), `${WT}: list() names a copy that stands on another branch or commit, and never calls its branch parked`);
    need(inOrder(remove, "if (wt?.offBranch) throw offBranch(", "await ownWorktree(", "if (e.code !== \"no_git_link\") throw e; await proveUnlinked(", "\"worktree\", \"remove\""), `${WT}: remove() refuses a copy on another branch first, and a copy with a broken .git link needs its own proof`);
    need(inOrder(fn(wt, "proveUnlinked"), "placeAt(wt.path, ", "refuseLinks(place)", "folderId(wt.path)", "path.join(realest(place.wt), workerId)", "w.branch === branchFor(workerId)", "!entryOf(wt.path, "), `${WT}: proveUnlinked() checks the place, links, the folder, Git's list and the .git in it`);
    need(inOrder(remove, "await proveStray(root, x, workerId)", "await proveStray(root, x, workerId)", "await removeTree(x.dir)") && (remove.match(/removeTree\(/g) || []).length === 2, `${WT}: remove() deletes only what ownWorktree(), proveUnlinked() or proveStray() proved`);
    need(inOrder(fn(wt, "proveStray"), "refuseLinks(place)", "folderId(dir)", "listedBy(root)", "entryOf(dir, "), `${WT}: proveStray() checks links, the folder, Git's list and the folder's own proof`);
    need(/for \(let i = 0, at = path\.resolve\(worktreePath\); i < 3;/.test(fn(wt, "ownWorktree")), `${WT}: ownWorktree() refuses a copy that is reached through a link`);
    need((fn(wt, "integrate").match(/await ownWorktree\(/g) || []).length === 2, `${WT}: integrate() checks both sides`);
    need((fn(wt, "merge").match(/await ownWorktree\(wt\.path, wt\.branch\)/g) || []).length === 3 && /"--mixed", origHead\], \{ cwd: await ownWorktree\(/.test(fn(wt, "merge")), `${WT}: merge() checks at the start, right before its first change and before the rollback`);
    const merge = fn(wt, "merge");
    need(inOrder(merge, "let tip = origHead;", "let what = tip;", "await deletedBy(projectPath, root, wt, what, what)", '"merge", "--no-ff", "--no-edit", "-m", msg, what]') && !/what = wt\.branch|\|\| wt\.branch/.test(merge) && /if \(removeAfter && \(await tipOf\(root, wt\)\) === tip\)/.test(merge) && /if \(committedInWorktree && \(await tipOf\(root, wt\)\) === tip\)/.test(merge), `${WT}: merge() checks and merges one commit id, never the name of the branch, and a later commit on it is kept`);
    const open = src("server/local_open.mjs"); const contained = fn(open, "assertContainedReadableFile");
    need(inOrder(contained, "strictRootOf(", "if (strict) return containedWorktreeFile(", "const okRoots"), "server/local_open.mjs: a file in a working copy is judged by the strict rule before the project rule");
    need(inOrder(contained, "const okRoots", "if (!okRoots.some((r) => inside(real", "const ledTo = strictRootOf(real, ", "if (ledTo) return containedWorktreeFile(real, ledTo") && /const ledTo = inWt \? null : strictRootOf\(real, [^\n]*\n\s*if \(ledTo\) real = containedWorktreeFile\(real, ledTo/.test(fn(open, "resolveVizFile")), "server/local_open.mjs: a link in the project that leads into a working copy is judged by the strict rule of the copy");
    need(/const ARTIFACT_PATH = \[".gemini", "antigravity", "brain"\];/.test(open) && /artifactReadableRoots = [^\n]*\? \[path\.join\(homeDir, \.\.\.ARTIFACT_PATH\)\] : \[\]\);/.test(open) && /artifactRoots: artifactReadableRoots\(\{ homeDir \}\)/.test(idx), `server/local_open.mjs, ${IDX}: of .gemini only the folder of the imported chats opens`);
    need(inOrder(contained, "const artifact = strictRootOf(", "if (artifact) return containedArtifactFile(", "const okRoots") && inOrder(fn(open, "containedArtifactFile"), "if (!insideWithoutLinks(", "throw httpError(403", "return containedWorktreeFile("), "server/local_open.mjs: a file of an imported chat is judged by the strict rule of a working copy");
    need(/const worktreesDirs = \(\) => \[path\.join\(dataDir, "worktrees"\), \.\.\.worktrees\.managedDirs\(\)\];/.test(idx), `${IDX}: the strict rule covers every place a copy can lie in`);
    need(/getBlockedRoots: [^\n]*\.\.\.worktrees\.managedDirs\(\)/.test(idx), `${IDX}: the working copies are blocked roots as well`);
  });

  // DAT-22
  check("worktrees:owned-temp", (need) => {
    const o = src(OWNER); const named = (/RUNTIME_PREFIXES = Object\.freeze\(\[([^\]]*)\]/.exec(o)?.[1].match(/"[^"]+"/g) || []).map((s) => s.slice(1, -1));
    need(named.length > 0, `${OWNER}: RUNTIME_PREFIXES is empty`);
    for (const rel of server) {
      for (const m of src(rel).matchAll(/mkdtemp(?:Sync)?\(path\.join\([^,()]*(?:\(\))?, "(hmd-[^"]*)"/g)) need(false, `${rel}: ${m[1]} names no owner; use ownedPrefix("${m[1]}")`);
      for (const m of src(rel).matchAll(/ownedPrefix\("([^"]+)"\)/g)) need(named.includes(m[1]), `${rel}: ${m[1]} is missing in RUNTIME_PREFIXES, so nobody cleans it up`);
    }
    const sweep = fn(o, "sweepRuntimeTemp"); const roots = fn(o, "sweepTestRoots");
    need(/RUNTIME_RE\.exec\(e\.name\)/.test(sweep) && /e\.isSymbolicLink\(\)/.test(sweep) && /=== process\.pid \|\| alive\(Number\(m\[1\]\)\)\) continue;/.test(sweep), `${OWNER}: sweepRuntimeTemp() deletes exact names of ended processes only, never through a link`);
    need(/if \(!owner \|\| isAlive\(owner\)\) continue;/.test(roots) && /!e\.isSymbolicLink\(\)/.test(o), `${OWNER}: sweepTestRoots() leaves a folder without a readable owner, or with one that runs`);
    need(/return e\?\.code !== "ESRCH";/.test(fn(o, "pidAlive")), `${OWNER}: an unclear answer counts as a running owner`);
    need(!/mtime|birthtime/.test(o), `${OWNER}: age never decides`);
    for (const rel of ["server/agy_metadata.mjs", "server/blind_review.mjs"]) need(!/readdir|lstat\(|maxAge|STALE|function sweep/.test(src(rel)), `${rel}: no clean-up of its own; only sweepRuntimeTemp() deletes temp folders, by their dead owner`);
    const rigStays = fn(src(STORAGE), "rigStays");
    need(!/mtime|birthtime/.test(rigStays) && inOrder(rigStays, "if (!owner) return ", "ownerAlive(owner) ?"), `${STORAGE}: a test folder without a readable owner stays, however old it is`);
    need(/if \(r\.already\) continue;/.test(fn(src(STORAGE), "parkLegacy")), `${STORAGE}: only what this click put away counts as freed`);
    need(/if \(e\?\.code === "ENOENT"\) return null; throw e;/.test(src("server/tree_remove.mjs")), "server/tree_remove.mjs: only ENOENT means that a folder is gone");
    for (const rel of ["scripts/release_check.mjs", "scripts/test_tiers.mjs"]) need(/const temp = openTestTemp\(\);[\s\S]*?finally \{ leftover = temp\.close\(\); \}/.test(src(rel)), `${rel}: the whole run gets one temp folder that goes in finally`);
    need(/r = withCleanup\(r, leftover\);/.test(src("scripts/release_check.mjs")) && /fs\.rmSync\(r\.file, \{ force: true \}\);\s*return \{ \.\.\.r, ok: false,/.test(fn(src("scripts/release_check.mjs"), "withCleanup")) && (src("scripts/test_tiers.mjs").match(/process\.exit\(runExitCode\(results, leftover, tier\)\);/g) || []).length === 2 && /\|\| \(leftover \? 1 : 0\);/.test(src("scripts/test_tiers.mjs")), "scripts: a temp folder that stays behind fails the run and takes its receipt away");
    need(/ownedPrefix\(TEMP_PREFIX\)/.test(src("server/agy_metadata.mjs")) && /ownedPrefix\(prefix\)/.test(fn(src("server/blind_review.mjs"), "withPacket")) && ["hmd-blind-review-", "hmd-fresh-start-", "hmd-notepad-", "rsds-agy-"].every((x) => named.includes(x)), "server/agy_metadata.mjs, server/blind_review.mjs: these folders name their owner, too");
    need(/RSDS_TEST_TMP/.test(fn(o, "openTestTemp")) && /writeOwner\(dir\)/.test(fn(o, "openTestTemp")), `${OWNER}: openTestTemp() names its owner and hands RSDS_TEST_TMP on`);
    const rig = src(RIG);
    need(/writeOwner\(root\)/.test(rig) && /for \(const c of closers\.splice\(0\)\) \{ try \{ await c\(\); \} catch \(e\) \{ failed\.push\(e\); \} \}/.test(rig) && /if \(failed\.length\) throw new AggregateError/.test(rig), `${RIG}: every closer runs by itself, and a folder that stays fails the suite`);
    for (const rel of ["tests/v116_studio_pipeline.test.mjs", "tests/v117_wave2_studio_fixes.test.mjs"]) need(/dropAfter\(t, /.test(src(rel)), `${rel}: a test with large files deletes them itself (dropAfter)`);
  });
  return out;
}
