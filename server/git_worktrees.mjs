// v1.2.5 Wave 3: isolated git worktrees for parallel writable worker bees.
//
// Each isolated bee gets `git worktree add -b hmd/<workerId> <dataDir>/worktrees/<projectHash>/<workerId> HEAD`, so
// parallel bees never overwrite each other's files and the user's repo folder never gains untracked worktree folders.
// Merge-back is an explicit user action: the bee's changes are committed on its own hmd/* branch, conflicts are
// detected up front with `git merge-tree --write-tree` (nothing is touched when they exist), and only a clean merge
// runs `git merge --no-ff` into the branch checked out in the main working tree (which must be clean).
// Removal only ever deletes worktrees inside our own data folder and branches named hmd/*.
// Every git call goes through execHiddenAsync (zero console flash on Windows 10, argv only).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, repoRoot, headCommit, snapshotTree, diffTrees, changedFiles, isSafeRef, isTreeId } from "./checkpoints.mjs";
import { BASELINE_FILE, EXPORT_FILES } from "./methods.mjs";
import { FILES_CODE, TOO_LARGE_CODE, checkView, coversFiles, heavyStaged, listUncommitted, missingOf, saveTicked, tooLargeOf, withProjectLock } from "./uncommitted_files.mjs";

export const WORKER_ID_RE = /^[A-Za-z0-9][\w-]{0,79}$/;
export const HMD_BRANCH_RE = /^hmd\/[A-Za-z0-9][\w-]{0,79}$/;
export const isWorkerId = (s) => typeof s === "string" && WORKER_ID_RE.test(s);
export const branchFor = (workerId) => `hmd/${workerId}`;
/** v2.9.1: the commit whose production files (docs/production) the server put into a worktree. Outside refs/heads: no branch, never merged. */
export const seedRefFor = (workerId) => `refs/royalswarm/seed/${workerId}`;
/** The same before v1.1.9: still read, and removed as soon as the seed is saved again or dropped. */
const legacySeedRefFor = (workerId) => `refs/hivemind/seed/${workerId}`;
const SEED_NAMES = Object.freeze([...Object.values(EXPORT_FILES), BASELINE_FILE]);
const SEED_MARK = "Royal-Swarm-Project-Folder: ";
/** Seeds written before the v1.0.0 rebrand carry the old mark; both are read. */
const SEED_MARKS = Object.freeze([SEED_MARK, "Hivemind-Project-Folder: "]);

const fail = (msg, status = 400, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
const errText = (r, fallback) => String(r?.stderr || r?.error || fallback).trim().slice(0, 600);
/**
 * The lines of "git rev-list --objects": an object id, and for a file or folder a space and its name. The name may hold any character, also
 * ones that JavaScript takes for a line end. Every object is returned, and a line that does not look like that is an error, never skipped.
 */
export function listedObjects(out) {
  return String(out ?? "").split(/\r?\n/).filter(Boolean).map((line) => {
    const at = line.indexOf(" "); const blob = at < 0 ? line : line.slice(0, at);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(blob)) throw new Error("Git listed the objects in a form that cannot be read");
    return { blob, path: (at < 0 ? "" : line.slice(at + 1)) || blob };
  });
}
const sizedNames = (files) => `${files.slice(0, 5).map((f) => `${f.path} (${Math.ceil(f.size / 1048576)} MB)`).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`;
/**
 * HST-34: refuse a merge that would bring a file over GitHub's limit into the branch. Every commit of the range counts, not only the last
 * one: a file that one commit adds and the next one deletes stays in the history, and GitHub refuses the push. Nothing is rewritten here.
 */
async function refuseTooLarge(root, from, to, what) {
  let files;
  try {
    const r = await git(["-c", "core.quotepath=false", "rev-list", "--objects", `${from}..${to}`, "--"], { cwd: root, timeout: 5 * 60_000, maxBuffer: 256 * 1024 * 1024 });
    if (!r.ok) throw new Error(errText(r, "git rev-list failed"));
    files = await tooLargeOf(root, listedObjects(r.stdout));
  } catch (e) { throw fail(`${what} refused: the file sizes could not be checked (${String(e?.message || e).slice(0, 300)}). Nothing was merged. Try again.`, 409, { code: "size_check_failed" }); }
  if (!files.length) return;
  throw fail(`${what} refused: larger than 100 MB, and GitHub refuses such files: ${sizedNames(files)}. That also counts when a later commit deletes the file again. Nothing was merged. Do the work again without this file in Git: use Git LFS for it, or add it to .gitignore.`, 409, { code: TOO_LARGE_CODE, files });
}
const samePath = (a, b) => {
  const n = (p) => path.resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};
const isInside = (child, parent) => {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/** Short stable id for a repo root (case-insensitive on Windows). */
export function projectHash(root) {
  const key = path.resolve(root).replace(/[\\/]+$/, "");
  return crypto.createHash("sha256").update(process.platform === "win32" ? key.toLowerCase() : key).digest("hex").slice(0, 12);
}

/** Parse `git worktree list --porcelain`. */
export function parseWorktreeList(out) {
  const list = []; let cur = null;
  for (const line of String(out || "").split(/\r?\n/)) {
    if (!line.trim()) { if (cur) list.push(cur); cur = null; continue; }
    const sp = line.indexOf(" ");
    const k = sp < 0 ? line : line.slice(0, sp); const v = sp < 0 ? "" : line.slice(sp + 1);
    if (k === "worktree") { if (cur) list.push(cur); cur = { path: path.resolve(v) }; continue; }
    if (!cur) continue;
    if (k === "HEAD") cur.head = v;
    else if (k === "branch") cur.branch = v.replace(/^refs\/heads\//, "");
    else if (k === "detached") cur.detached = true;
    else if (k === "locked") cur.locked = true;
    else if (k === "prunable") cur.prunable = true;
  }
  if (cur) list.push(cur);
  return list;
}

/**
 * createWorktreeManager({ dataDir }) -> { baseDir(root), create, list, find, diff, merge, remove }.
 * All methods take the project folder (any folder inside the repo); non-git folders are a safe no-op / 400.
 *
 * v2.9.1 productionFiles(projectPath) -> { [path in the project]: text or bytes } | null: the approved production contract as the
 * server writes it. The user's checkout may hold these files uncommitted or ignored, so a fresh worktree would miss them. Each
 * worktree gets them as a commit of its own ("seed"), every diff leaves them out while they are unchanged, and a merge takes them
 * out again: the user's own copies are never written, moved or staged. Without the callback or a contract nothing changes.
 * v2.12.2 ownFiles(projectPath) -> the unchanged docs/production copies the server wrote: they never count as the user's open files.
 */
export function createWorktreeManager({ dataDir, productionFiles = null, ownFiles: ownFilesOf = () => [] }) {
  if (!dataDir) throw new Error("dataDir required");
  const baseDir = (root) => path.join(dataDir, "worktrees", projectHash(root));
  // v2.6.0: worktrees of a live or parked Studio job (its integration branch starts out empty, which pruneClean() would
  // otherwise read as "nothing in it, delete").
  const held = new Set();
  const hold = (workerId) => { if (isWorkerId(workerId)) held.add(workerId); };
  const release = (workerId) => held.delete(workerId);

  const needRoot = async (projectPath) => {
    const root = await repoRoot(projectPath);
    if (!root) throw fail("not a git repository");
    return root;
  };

  /** Fallback git identity args (-c user.name=... -c user.email=...) only when missing in git config. */
  async function commitIdentity(cwd) {
    const [n, e] = await Promise.all([git(["config", "user.name"], { cwd }), git(["config", "user.email"], { cwd })]);
    const name = n.ok && n.stdout.trim() ? n.stdout.trim() : null;
    const email = e.ok && e.stdout.trim() ? e.stdout.trim() : null;
    const args = [];
    const env = {};
    if (!name) { args.push("-c", "user.name=Royal-Swarm"); env.GIT_AUTHOR_NAME = "Royal-Swarm"; env.GIT_COMMITTER_NAME = "Royal-Swarm"; }
    if (!email) { args.push("-c", "user.email=royal-swarm@local"); env.GIT_AUTHOR_EMAIL = "royal-swarm@local"; env.GIT_COMMITTER_EMAIL = "royal-swarm@local"; }
    return { args, env };
  }

  // ------------------------------------------------------------------------------------------------ production files (seed)

  const must = (r, what) => { if (!r.ok) throw fail(errText(r, what), 500); return r.stdout; };
  /** Folder of the project inside its repository: "" or "game/". Git answers, so links and short names cannot confuse it. */
  const prefixOf = async (projectPath) => must(await git(["rev-parse", "--show-prefix"], { cwd: projectPath }), "git rev-parse failed").replace(/\r?\n$/, "");
  /** What a commit or tree holds at these paths: Map(path -> { mode, sha }). A missing path is not in the map. */
  async function entriesAt(cwd, tree, paths) {
    const out = new Map(); if (!paths.length) return out;
    for (const l of must(await git(["ls-tree", "-z", "--full-tree", tree, "--", ...paths], { cwd }), "git ls-tree failed").split("\0")) { const m = /^(\d+) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(l); if (m) out.set(m[3], { mode: m[1], sha: m[2] }); }
    return out;
  }
  const differing = (a, b, paths) => paths.filter((p) => a.get(p)?.sha !== b.get(p)?.sha);
  /** The tree of `target` with exactly `entries` at `paths` (no entry = no file). A throwaway index: no index, file or branch is touched. */
  async function treeWith(cwd, target, entries, paths) {
    const tmp = path.join(os.tmpdir(), `hmd-seed-${process.pid}-${crypto.randomBytes(6).toString("hex")}`); const env = { GIT_INDEX_FILE: tmp };
    try {
      must(await git(["read-tree", target], { cwd, env }), "git read-tree failed");
      const set = paths.filter((p) => entries.has(p)); const drop = paths.filter((p) => !entries.has(p));
      const args = [...(set.length ? ["--add", "--replace", ...set.flatMap((p) => ["--cacheinfo", `${entries.get(p).mode},${entries.get(p).sha},${p}`])] : []), ...(drop.length ? ["--force-remove", "--", ...drop] : [])];
      if (args.length) must(await git(["update-index", ...args], { cwd, env }), "git update-index failed");
      const tree = must(await git(["write-tree"], { cwd, env }), "git write-tree failed").trim();
      if (!isTreeId(tree)) throw fail("git write-tree failed", 500);
      return tree;
    } finally { for (const f of [tmp, `${tmp}.lock`]) { try { fs.rmSync(f, { force: true }); } catch { /* best effort */ } } }
  }
  /** The one helper for both directions: `target` with the files that `source` has at `paths`. */
  const overlayTree = async (cwd, target, source, paths) => treeWith(cwd, target, await entriesAt(cwd, source, paths), paths);
  async function commitTree(cwd, tree, parent, message) {
    const id = await commitIdentity(cwd);
    return must(await git([...id.args, "commit-tree", tree, "-p", parent, "-m", message], { cwd, env: id.env }), "git commit-tree failed").trim();
  }
  /** The server's files as git would store them (line-ending filters applied): { prefix, paths, entries } or null. */
  async function wantedSeed(projectPath, root) {
    const files = typeof productionFiles === "function" ? await productionFiles(projectPath) : null;
    const names = SEED_NAMES.filter((n) => files?.[n] != null); if (!names.length) return null;
    const prefix = await prefixOf(projectPath); const entries = new Map(); const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-seed-"));
    try {
      for (const n of names) { const f = path.join(tmp, "blob"); fs.writeFileSync(f, files[n]); entries.set(prefix + n, { mode: "100644", sha: must(await git(["-c", "core.safecrlf=false", "hash-object", "-w", `--path=${prefix}${n}`, f], { cwd: root }), "git hash-object failed").trim() }); }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    return { prefix, entries, paths: [...entries.keys()] };
  }
  const seedMessage = (prefix) => `Royal-Swarm: production contract (seed)\n\n${SEED_MARK}${JSON.stringify(prefix)}`;
  /** The seed of a worktree: { commit, prefix, paths } or null. It names its own project folder, so another project of the repo cannot misread it. */
  async function seedOf(root, workerId) {
    let r;
    for (const ref of [seedRefFor(workerId), legacySeedRefFor(workerId)]) { r = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: root }); if (r.ok && r.stdout.trim()) break; }
    if (!r.ok || !r.stdout.trim()) return null;
    const commit = r.stdout.trim(); const text = must(await git(["log", "-1", "--format=%B", commit], { cwd: root }), "git log failed");
    let prefix = null; try { prefix = JSON.parse(text.split(/\r?\n/).map((l) => { const mark = SEED_MARKS.find((m) => l.startsWith(m)); return mark ? l.slice(mark.length) : null; }).find((x) => x !== null)); } catch { throw fail("the production files of this worktree cannot be identified", 409); }
    return { commit, prefix, paths: SEED_NAMES.map((n) => prefix + n) };
  }
  const dropLegacySeed = (root, workerId) => git(["update-ref", "-d", legacySeedRefFor(workerId)], { cwd: root });
  const saveSeed = async (root, workerId, commit) => { must(await git(["update-ref", seedRefFor(workerId), commit], { cwd: root }), "git update-ref failed"); await dropLegacySeed(root, workerId); };
  const dropSeed = async (root, workerId) => { await dropLegacySeed(root, workerId); return git(["update-ref", "-d", seedRefFor(workerId)], { cwd: root }); };
  /** What a new worktree starts from: { start: commit for its branch, seed: commit for its seed ref or null }. */
  async function planSeed(projectPath, root, baseCommit, baseRef) {
    const parentId = HMD_BRANCH_RE.test(baseRef || "") ? baseRef.slice(4) : null;
    if (parentId && held.has(parentId)) return { start: baseCommit, seed: (await seedOf(root, parentId))?.commit || null }; // a task of a running job keeps that job's own copies
    const want = await wantedSeed(projectPath, root); if (!want) return { start: baseCommit, seed: null };
    if (!differing(await entriesAt(root, baseCommit, want.paths), want.entries, want.paths).length) { // nothing to add; if HEAD has them as well, they are normal files of the user
      const head = await headCommit(root); if (head && !differing(await entriesAt(root, head, want.paths), want.entries, want.paths).length) return { start: baseCommit, seed: null };
      return { start: baseCommit, seed: await commitTree(root, `${baseCommit}^{tree}`, baseCommit, seedMessage(want.prefix)) };
    }
    const seed = await commitTree(root, await treeWith(root, baseCommit, want.entries, want.paths), baseCommit, seedMessage(want.prefix));
    return { start: seed, seed };
  }
  /**
   * The starting point to compare a worktree with: `commit` with the seeded files laid over it. An untouched seed is no change of the
   * bee; an edited or deleted one still shows up (MTH-02).
   */
  async function diffBase(projectPath, workerId, commit) {
    const root = await needRoot(projectPath); const seed = isWorkerId(workerId) ? await seedOf(root, workerId) : null;
    return seed ? overlayTree(root, commit, seed.commit, seed.paths) : commit;
  }
  /**
   * Bring the production files of a kept worktree up to date (a resumed job after a method switch). Copies the bee changed are left
   * as they are, so the change stays visible. The commit the job started from is not moved. -> { changed, reason? }
   */
  async function syncSeed(projectPath, workerId, { baseCommit = null } = {}) {
    const { root, wt } = await find(projectPath, workerId); if (!wt) throw fail("unknown worktree", 404);
    const want = await wantedSeed(projectPath, root); if (!want) return { changed: false };
    const seed = await seedOf(root, workerId); const snap = await snapshotTree(wt.path); if (!snap.ok) throw fail(snap.error || "snapshot failed", 500);
    const have = await entriesAt(root, snap.tree, want.paths); const before = await entriesAt(root, seed?.commit || baseCommit || (await forkPointOf(root, wt)), want.paths);
    if (differing(have, before, want.paths).length) return { changed: false, reason: "edited" };
    const tip = await headCommit(wt.path);
    if (!differing(have, want.entries, want.paths).length) { // also a job from before v2.9.1 whose base holds them already
      return { changed: false };
    }
    const next = await commitTree(root, await treeWith(root, tip, want.entries, want.paths), tip, seedMessage(want.prefix));
    must(await git(["merge", "--ff-only", next], { cwd: wt.path }), "the production files could not be updated in the worktree");
    await saveSeed(root, workerId, next);
    return { changed: true, commit: next };
  }

  // ------------------------------------------------------------------------------------------------ files that are not in Git yet (HST-17)

  /** The user's open files with everything the card needs, or null without a Git project. */
  const checkFiles = (projectPath, { ownFiles = ownFilesOf(projectPath), scan = true } = {}) => listUncommitted(projectPath, { ownFiles, scan });
  /**
   * Carry out "save" or "without" for exactly the list the user saw. -> { choice, fingerprint, filesKey, missing, commit? }: the record that lets
   * create() and merge() go on. Any other list throws { code: "list_changed" }. Every refusal carries the current list as `check`.
   */
  async function chooseFiles(projectPath, o = {}) {
    try { return await carryOut(projectPath, o); } catch (e) {
      if (e.status === 409 && !e.check) { try { e.check = checkView(await checkFiles(projectPath, o.ownFiles ? { ownFiles: o.ownFiles } : {})); } catch { /* the reason alone */ } }
      throw e;
    }
  }
  async function carryOut(projectPath, { choice, paths = [], fingerprint = "", message = "", ownFiles = ownFilesOf(projectPath) }) {
    if (choice === "save") {
      const r = await saveTicked(projectPath, { paths, fingerprint, message, ownFiles, identity: commitIdentity });
      return { choice, commit: r.commit, fingerprint: r.fingerprint, filesKey: r.filesKey, missing: missingOf({ files: r.left }), ...(r.warning ? { warning: r.warning } : {}) };
    }
    if (choice !== "without") throw fail("unknown choice");
    const list = await listUncommitted(projectPath, { ownFiles, scan: false });
    if (!list) throw fail("not a git repository");
    if (list.startBlocked) throw fail(list.startBlocked, 409, { code: "no_commit" });
    if (list.fingerprint !== fingerprint) throw fail("The files changed since this list was made. Check the new list.", 409, { code: "list_changed" });
    return { choice, fingerprint, filesKey: list.filesKey, missing: missingOf(list) };
  }
  const missingAt = new Map(); // hmd/* branch -> files its folder does not have, for a retry or a second round on top of it

  /** Our worktrees for this repo: [{ workerId, path, branch, head }]. */
  async function list(projectPath) {
    const root = await repoRoot(projectPath);
    if (!root) return { root: null, worktrees: [], noGit: true };
    const r = await git(["worktree", "list", "--porcelain"], { cwd: root });
    if (!r.ok) throw fail(errText(r, "git worktree list failed"), 500);
    const base = baseDir(root);
    const worktrees = parseWorktreeList(r.stdout)
      .filter((w) => isInside(w.path, base) && HMD_BRANCH_RE.test(w.branch || ""))
      .map((w) => ({ workerId: path.basename(w.path), path: w.path, branch: w.branch, head: w.head || null, prunable: Boolean(w.prunable) }))
      .filter((w) => isWorkerId(w.workerId) && w.branch === branchFor(w.workerId));
    return { root, worktrees };
  }

  async function find(projectPath, workerId) {
    if (!isWorkerId(workerId)) throw fail("invalid worker id");
    const { root, worktrees } = await list(projectPath);
    if (!root) throw fail("not a git repository");
    return { root, wt: worktrees.find((w) => w.workerId === workerId) || null };
  }

  /**
   * Create an isolated worktree for one bee. Returns { path, cwd, branch, base, baseCommit, root, projectHash } or
   * null (non-git folder / repo without commits / git failure): callers then simply run in the project folder.
   * v1.3.0: optional `baseRef` (e.g. an unmerged Round 1 `hmd/*` branch or commit) bases Round 2 off Round 1's work.
   * v2.9.1: the branch may start one commit later, with the production files; baseCommit stays the commit the work is based on.
   * v2.12.2 (HST-17): throws { code: "uncommitted_files" } when the project holds files that are not in Git and `fileChoice` (the
   * record of chooseFiles()) is not about exactly that list. Work on top of an hmd/* branch and `retryOf` (another try of a bee that
   * already started) go on with the answer their first start had. missingFiles = what the folder does not have.
   */
  async function create(projectPath, workerId, { baseRef = null, fileChoice = null, retryOf = null, retryMissing = [] } = {}) {
    if (!isWorkerId(workerId)) return null;
    const root = await repoRoot(projectPath);
    if (!root) return null;
    let missingFiles = missingAt.get(HMD_BRANCH_RE.test(baseRef || "") ? baseRef : branchFor(retryOf || "")) || (retryOf && Array.isArray(retryMissing) ? retryMissing : []); // the folder of the first try may be gone already
    let baseCommit = null;
    let baseLabel = null;
    if (typeof baseRef === "string" && baseRef && isSafeRef(baseRef)) {
      const br = await git(["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], { cwd: root });
      if (br.ok && br.stdout.trim()) { baseCommit = br.stdout.trim(); baseLabel = baseRef; }
    }
    if (!retryOf && !HMD_BRANCH_RE.test(baseLabel || "")) { // before HEAD is read: a file saved in between is then in the commit
      const open = await listUncommitted(projectPath, { ownFiles: ownFilesOf(projectPath), scan: false });
      if (!coversFiles(fileChoice, open)) throw fail(`${open.total} file(s) of this project are not saved in Git, so an isolated copy would not have them`, 409, { code: FILES_CODE });
      missingFiles = missingOf(open);
    }
    if (!baseCommit) baseCommit = await headCommit(root);
    if (!baseCommit) return null; // unborn branch: nothing to branch from
    const sb = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root });
    const dir = path.join(baseDir(root), workerId);
    if (fs.existsSync(dir)) return null;
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const branch = branchFor(workerId);
    // v1.2.26 audit R2: a `worktree add` that failed AFTER git had created the branch + folder + worktree entry (a
    // failing post-checkout hook, a checkout error on an unwritable path, a timeout) returned null and leaked all
    // three: nobody records a null worktree, so nothing ever removed them, and the same worker id could never get a
    // worktree again. Now a failed add rolls back what IT created (never a pre-existing branch or foreign folder).
    const branchRef = `refs/heads/${branch}`;
    if ((await git(["rev-parse", "--verify", "--quiet", branchRef], { cwd: root })).ok) return null; // stale branch: never reuse / clobber
    let plan; try { plan = await planSeed(projectPath, root, baseCommit, baseRef); } catch { return null; } // nothing exists yet
    let r = await git(["worktree", "add", "-b", branch, dir, plan.start], { cwd: root });
    if (r.ok) { if (plan.seed) { try { await saveSeed(root, workerId, plan.seed); } catch { r = { ok: false }; } } else await dropSeed(root, workerId); } // never an old seed of the same name
    if (!r.ok) {
      try {
        if (isInside(dir, baseDir(root))) {
          await git(["worktree", "remove", "--force", "--force", dir], { cwd: root });
          if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
        }
        await git(["worktree", "prune"], { cwd: root });
        if ((await git(["rev-parse", "--verify", "--quiet", branchRef], { cwd: root })).ok) await git(["branch", "-D", branch], { cwd: root });
      } catch { /* best effort */ }
      return null;
    }
    if (missingFiles.length) missingAt.set(branch, missingFiles);
    // a project inside a sub-folder of the repo runs in the same sub-folder of the worktree
    const rel = path.relative(root, path.resolve(projectPath));
    const cwd = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? path.join(dir, rel) : dir;
    return { path: dir, cwd: fs.existsSync(cwd) ? cwd : dir, branch, base: baseLabel || (sb.ok ? sb.stdout.trim() : null), baseCommit, root, projectHash: projectHash(root), createdAt: Date.now(), ...(missingFiles.length ? { missingFiles } : {}) };
  }

  /**
   * v2.6.0: commit a worktree's changes are measured from. Default: where its branch left the main checkout's HEAD.
   * With baseRef (a Studio worker forked off the job's integration branch) it is where the branch left THAT ref, so a
   * worker is never blamed for the other departments' work it started from. An unknown baseRef throws (never a silent
   * fallback to HEAD, which would report a wrong diff). strict: an unknown checkout HEAD or merge-base throws as well
   * (WRK-10). Measured from the branch's own tip, committed work would look like "no changes" and be cleaned away.
   */
  async function forkPointOf(root, wt, baseRef = null, { strict = false } = {}) {
    if (baseRef) {
      const mb = await git(["merge-base", await resolveCommit(root, baseRef), wt.branch], { cwd: root });
      if (!mb.ok || !mb.stdout.trim()) throw fail("the base of this worktree could not be found", 409);
      return mb.stdout.trim();
    }
    const mainHead = await headCommit(root);
    const mb = mainHead ? await git(["merge-base", mainHead, wt.branch], { cwd: root }) : { ok: false };
    if (mb.ok && mb.stdout.trim()) return mb.stdout.trim();
    if (strict) throw fail("the commit this worktree started from could not be found, so its changes are unknown", 409);
    return wt.head;
  }

  async function resolveCommit(root, ref) {
    if (typeof ref !== "string" || !ref || !isSafeRef(ref)) throw fail("invalid base reference");
    const r = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: root });
    if (!r.ok || !r.stdout.trim()) throw fail("unknown base reference", 404);
    return r.stdout.trim();
  }

  /**
   * Compact `git diff --stat` + changed file list for one worktree (committed + uncommitted + untracked). Clean-up trusts
   * `empty`, so an unknown starting point throws instead of being guessed.
   */
  async function diffStat(projectPath, workerId, { baseRef = null } = {}) {
    const { root, wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    const forkPoint = await diffBase(projectPath, workerId, await forkPointOf(root, wt, baseRef, { strict: true }));
    const snap = await snapshotTree(wt.path);
    if (!snap.ok) throw fail(snap.error || "snapshot failed", 500);
    const files = await changedFiles(wt.path, forkPoint, snap.tree);
    let stat = "";
    if (files.length) {
      const st = await git(["diff", "--stat", "--no-color", "--no-ext-diff", forkPoint, snap.tree, "--"], { cwd: wt.path });
      if (st.ok) stat = st.stdout.trim();
    }
    return { workerId, branch: wt.branch, path: wt.path, files, stat, empty: files.length === 0 };
  }

  /**
   * Commit pending worktree changes onto its own hmd/* branch (with fallback identity), e.g. before Round 2 branches off it.
   * refuseLarge (HST-34): for the branch of a whole job. A file GitHub refuses would stay in its history for good, so nothing is committed and
   * the file is named; it stays in the folder, and everything committed before is as it was.
   */
  async function commitSnapshot(projectPath, workerId, message = "", { refuseLarge = false } = {}) {
    const { wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    if (!HMD_BRANCH_RE.test(wt.branch)) throw fail("refusing: not an hmd/* branch", 403);
    const add = await git(["add", "-A", "--", "."], { cwd: wt.path });
    if (!add.ok) throw fail(errText(add, "git add failed in the worktree"), 500);
    const staged = await git(["diff", "--cached", "--quiet"], { cwd: wt.path });
    if (staged.code === 1) {
      if (refuseLarge) {
        let heavy;
        try { heavy = await heavyStaged(wt.path); } catch (e) { await git(["reset", "-q"], { cwd: wt.path }); throw fail(`Nothing was saved to the job's branch: the file sizes could not be checked (${String(e?.message || e).slice(0, 300)}). Try again.`, 409, { code: "size_check_failed" }); }
        if (heavy.length) {
          await git(["reset", "-q"], { cwd: wt.path });
          throw fail(`Nothing was saved to the job's branch: larger than 100 MB, and GitHub refuses such files: ${sizedNames(heavy)}. It lies in the job's own folder (${path.basename(wt.path)}), left there by a check or a bee that only reads. Finished work is safe. Delete the file there, add it to .gitignore or use Git LFS for it, then try again.`, 409, { code: TOO_LARGE_CODE, files: heavy });
        }
      }
      const id = await commitIdentity(wt.path);
      const c = await git([...id.args, "commit", "-m", String(message || `Royal-Swarm worker ${workerId}`).slice(0, 500)], { cwd: wt.path, env: id.env });
      if (!c.ok) throw fail(errText(c, "git commit failed in the worktree"), 500);
    }
    return { committed: staged.code === 1, branch: wt.branch, head: await headCommit(wt.path) };
  }

  /** Everything the bee changed vs the commit its branch forked from (committed + uncommitted + untracked). */
  async function diff(projectPath, workerId, { baseRef = null, secrets = null } = {}) {
    const { root, wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    const forkPoint = await diffBase(projectPath, workerId, await forkPointOf(root, wt, baseRef));
    const snap = await snapshotTree(wt.path);
    if (!snap.ok) throw fail(snap.error || "snapshot failed", 500);
    const files = await changedFiles(wt.path, forkPoint, snap.tree);
    return { workerId, branch: wt.branch, path: wt.path, files, ...(await diffTrees(wt.path, forkPoint, snap.tree, { secrets })) };
  }

  /**
   * Merge the bee's work back (explicit user action only). Refuses when the main working tree is dirty, the main
   * worktree is on a detached HEAD, or the merge would conflict (exact conflicted paths returned; NOTHING is touched —
   * conflict check runs on a detached snapshot commit BEFORE committing onto the worktree branch!).
   * Uses fallback git identity (-c user.name=Royal-Swarm -c user.email=royal-swarm@local) when git config lacks one, and
   * rolls back the worktree commit cleanly if the main merge unexpectedly fails.
   * v2.9.1: ownFiles are paths inside the project. Seeded production files never travel: what is checked and merged is a child
   * commit of the branch tip with those paths as they were at the merge base. The branch and the folder keep their copies.
   * v2.12.2 (HST-17): open files in the main folder answer 409 { code: "uncommitted_files", check } for the same card as at the start.
   * With `fileChoice` (chooseFiles()) about exactly this list the merge goes on around them, unless it would touch one of them.
   * Handed out only behind withProjectLock(), so it never runs beside a save of the same project (see the end of this file).
   */
  async function merge(projectPath, workerId, { message = "", removeAfter = false, ownFiles = [], fileChoice = null } = {}) {
    const { root, wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    if (!HMD_BRANCH_RE.test(wt.branch)) throw fail("refusing: not an hmd/* branch", 403);
    const into = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root });
    if (!into.ok || !into.stdout.trim()) throw fail("refusing to merge: the main working tree is on a detached HEAD", 409);
    const dirty = await git(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root });
    if (!dirty.ok) throw fail(errText(dirty, "git status failed"), 500);
    const states = dirty.stdout.split("\0").filter(Boolean); const prefix = ownFiles.length ? await prefixOf(projectPath) : ""; const mine = new Set(ownFiles.map((f) => prefix + f));
    const staged = states.filter((l) => mine.has(l.slice(3)) && !/^[ ?]/.test(l)).map((l) => l.slice(3));
    const dirtyFiles = states.map((l) => l.slice(3)).filter((f) => !mine.has(f)); // v2.9.0: ownFiles = unchanged copies the server itself wrote (docs/production)
    const refuseFiles = async (why, extra = {}) => fail(why, 409, { code: FILES_CODE, dirty: dirtyFiles.slice(0, 50), check: checkView(await checkFiles(projectPath, { ownFiles })), ...extra });
    if (dirtyFiles.length) {
      const open = await listUncommitted(projectPath, { ownFiles, scan: false });
      if (!coversFiles(fileChoice, open)) throw await refuseFiles("refusing to merge: the main working tree has uncommitted changes");
      if (open.files.some((f) => f.staged)) throw await refuseFiles("refusing to merge: some uncommitted changes are staged, and Git merges only without staged files. Save or unstage them first");
    }
    if (staged.length) throw fail(`refusing to merge: production files are staged in the main working tree — commit or unstage them first: ${staged.join(", ")}`, 409, { dirty: staged });

    // 1. Build a detached candidate commit from the worktree snapshot WITHOUT mutating wt.branch or its index!
    const origHead = await headCommit(wt.path);
    const origTreeR = origHead ? await git(["rev-parse", `${origHead}^{tree}`], { cwd: wt.path }) : { ok: false };
    const snap = await snapshotTree(wt.path);
    if (!snap.ok) throw fail(snap.error || "snapshot failed in the worktree", 500);
    const hasPending = !origTreeR.ok || snap.tree !== origTreeR.stdout.trim();
    const id = await commitIdentity(root);
    let candidate = origHead || wt.branch;
    if (hasPending && origHead) {
      const ct = await git([...id.args, "commit-tree", snap.tree, "-p", origHead, "-m", `Royal-Swarm worker ${workerId}`], { cwd: wt.path, env: id.env });
      if (!ct.ok || !ct.stdout.trim()) throw fail(errText(ct, "git commit-tree failed in the worktree"), 500);
      candidate = ct.stdout.trim();
    }

    // 2. Anything to merge at all?
    const ahead = await git(["rev-list", "--count", `HEAD..${candidate}`], { cwd: root });
    if (ahead.ok && Number(ahead.stdout.trim()) === 0) {
      return { merged: false, nothingToMerge: true, into: into.stdout.trim(), branch: wt.branch };
    }

    await refuseTooLarge(root, "HEAD", candidate, "merge"); // HST-34

    // 2b. v2.9.1: the seeded production files stay behind. A changed copy stops the merge before anything is touched (MTH-02).
    const seed = await seedOf(root, workerId); let strip = null;
    if (seed) {
      const changed = differing(await entriesAt(root, candidate, seed.paths), await entriesAt(root, seed.commit, seed.paths), seed.paths);
      if (changed.length) throw fail(`refusing to merge: only Royal-Swarm writes the production contract, and this branch changed ${changed.join(", ")}`, 409, { code: "production_docs_changed", files: changed });
      const mb = await git(["merge-base", "HEAD", candidate], { cwd: root }); if (!mb.ok || !mb.stdout.trim()) throw fail("the commit this worktree started from could not be found", 409);
      const base = mb.stdout.trim(); strip = (commit) => overlayTree(root, commit, base, seed.paths);
      strip.tree = await strip(candidate);
      if (strip.tree === must(await git(["rev-parse", `${base}^{tree}`], { cwd: root }), "git rev-parse failed").trim()) return { merged: false, nothingToMerge: true, into: into.stdout.trim(), branch: wt.branch };
      strip.commit = (parent) => commitTree(root, strip.tree, parent, `Royal-Swarm worker ${workerId}: without the production files`);
      candidate = await strip.commit(candidate);
    }

    // 3. Conflict check BEFORE mutating/committing inside the worktree or main tree!
    // core.quotepath=false keeps non-ASCII names verbatim in conflicts[].
    const mt = await git(["-c", "core.quotepath=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", "HEAD", candidate], { cwd: root });
    if (mt.code === 1) {
      const conflicts = mt.stdout.split(/\r?\n/).slice(1).map((s) => s.trim()).filter(Boolean);
      throw fail(`merge refused: ${conflicts.length} conflicting file(s)`, 409, { conflicts });
    }
    if (dirtyFiles.length) { // the files that stay open must not be touched: Git would refuse halfway, or overwrite them
      const d = mt.ok ? await git(["diff", "--name-only", "-z", "--no-renames", "HEAD", mt.stdout.split(/\r?\n/)[0].trim(), "--"], { cwd: root }) : { ok: false };
      const low = (p) => p.replace(/\/$/, "").toLowerCase();
      const touched = d.ok ? d.stdout.split("\0").filter(Boolean).map(low) : null;
      const overlap = touched ? dirtyFiles.filter((f) => touched.some((t) => t === low(f) || t.startsWith(`${low(f)}/`) || low(f).startsWith(`${t}/`))) : dirtyFiles;
      if (overlap.length) throw await refuseFiles(`refusing to merge: the merge changes files that also have uncommitted changes. Save them first: ${overlap.slice(0, 8).join(", ")}`, { overlap: overlap.slice(0, 50) });
    }
    if (!mt.ok) {
      // very old git without merge-tree --write-tree: try the merge against candidate and abort on conflict (tree is clean)
      const m = await git(["merge", "--no-ff", "--no-commit", candidate], { cwd: root });
      if (!m.ok) {
        const u = await git(["-c", "core.quotepath=false", "diff", "--name-only", "--diff-filter=U"], { cwd: root });
        await git(["merge", "--abort"], { cwd: root });
        throw fail("merge refused: conflicts", 409, { conflicts: u.stdout.split(/\r?\n/).filter(Boolean) });
      }
      await git(["merge", "--abort"], { cwd: root });
    }

    // 4. Conflict-free! Commit the bee's pending work onto its own hmd/* branch (with fallback identity).
    let committedInWorktree = false;
    if (hasPending) {
      const add = await git(["add", "-A", "--", "."], { cwd: wt.path });
      if (!add.ok) throw fail(errText(add, "git add failed in the worktree"), 500);
      const staged = await git(["diff", "--cached", "--quiet"], { cwd: wt.path });
      if (staged.code === 1) {
        const heavy = await heavyStaged(wt.path); // HST-34: a filter of Git LFS that does not work leaves no real pointer behind
        if (heavy.length) { await git(["reset", "-q"], { cwd: wt.path }); throw fail(`merge refused: Git LFS did not take over these files: ${sizedNames(heavy)}. Nothing was merged. Repair Git LFS, or add the files to .gitignore.`, 409, { code: TOO_LARGE_CODE, files: heavy }); }
        const c = await git([...id.args, "commit", "-m", `Royal-Swarm worker ${workerId}`], { cwd: wt.path, env: id.env });
        if (!c.ok) throw fail(errText(c, "git commit failed in the worktree"), 500);
        committedInWorktree = true;
      }
    }

    // 5. Merge into main; if anything fails unexpectedly, abort AND roll back the worktree commit cleanly.
    const msg = String(message || "").trim().slice(0, 2000) || `Merge ${wt.branch} (Royal-Swarm worker)`;
    const rollBack = async () => { if (committedInWorktree && origHead) await git(["reset", "--mixed", origHead], { cwd: wt.path }); };
    let what = wt.branch;
    if (strip) {
      try {
        const tip = await headCommit(wt.path);
        if ((await strip(tip)) !== strip.tree) throw fail("the worktree changed while it was being merged. Try again.", 409);
        what = await strip.commit(tip);
      } catch (e) { await rollBack(); throw e; }
    }
    const at = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root });
    if (!at.ok || at.stdout.trim() !== into.stdout.trim()) { // everything above was checked for the other branch
      await rollBack();
      throw fail(`nothing was merged: the main folder is no longer on ${into.stdout.trim()}. Try again.`, 409);
    }
    const m = await git([...id.args, "merge", "--no-ff", "--no-edit", "-m", msg, what], { cwd: root, env: id.env });
    if (!m.ok) {
      await git(["merge", "--abort"], { cwd: root });
      await rollBack();
      throw fail(`merge failed: ${errText(m, "git merge failed")}`, 409);
    }
    const head = await headCommit(root);
    let cleanedUp = false;
    if (removeAfter) {
      try { await remove(projectPath, workerId); cleanedUp = true; } catch { /* best effort */ }
    }
    return { merged: true, into: into.stdout.trim(), branch: wt.branch, commit: head, ...(cleanedUp ? { cleanedUp: true } : {}) };
  }

  /**
   * Automatically prune empty (0-diff), failed/stopped, or already-merged worktrees + hmd/* branches.
   * NEVER auto-deletes an active worktree or any worktree that still holds unmerged user/worker changes!
   */
  async function pruneClean(projectPath, { activeWorkerIds = new Set(), failedOrStoppedIds = new Set() } = {}) {
    const { root, worktrees } = await list(projectPath);
    if (!root) return { pruned: [], kept: [] };
    const active = activeWorkerIds instanceof Set ? activeWorkerIds : new Set(activeWorkerIds || []);
    const discard = failedOrStoppedIds instanceof Set ? failedOrStoppedIds : new Set(failedOrStoppedIds || []);
    const pruned = []; const kept = [];
    for (const w of worktrees) {
      if (active.has(w.workerId) || held.has(w.workerId)) { kept.push(w.workerId); continue; }
      let shouldRemove = discard.has(w.workerId);
      if (!shouldRemove) {
        try {
          const st = await diffStat(projectPath, w.workerId);
          if (st.empty) shouldRemove = true;
          else {
            const clean = await git(["status", "--porcelain=v1", "--untracked-files=all"], { cwd: w.path });
            const merged = clean.ok && !clean.stdout.trim() && (await git(["merge-base", "--is-ancestor", w.branch, "HEAD"], { cwd: root })).ok;
            if (merged) shouldRemove = true;
          }
        } catch { shouldRemove = false; }
      }
      if (shouldRemove) {
        try { await remove(projectPath, w.workerId); pruned.push(w.workerId); } catch { kept.push(w.workerId); }
      } else {
        kept.push(w.workerId);
      }
    }
    return { pruned, kept };
  }

  /** Remove the worktree folder and delete its hmd/* branch (never any other branch, never outside our folder). */
  async function remove(projectPath, workerId) {
    const root = await needRoot(projectPath);
    if (!isWorkerId(workerId)) throw fail("invalid worker id");
    const branch = branchFor(workerId);
    if (!HMD_BRANCH_RE.test(branch)) throw fail("refusing: not an hmd/* branch", 403);
    const { wt } = await find(projectPath, workerId);
    const dir = path.join(baseDir(root), workerId);
    let removedWorktree = false;
    if (wt) {
      if (!isInside(wt.path, baseDir(root))) throw fail("refusing: worktree outside the Royal-Swarm data folder", 403);
      // v1.2.26 audit R2: a single --force refuses a LOCKED worktree, and `worktree prune` keeps locked entries, so the
      // hmd/* branch stayed checked out there and `branch -D` failed: remove leaked the entry + branch. Double force.
      const r = await git(["worktree", "remove", "--force", "--force", wt.path], { cwd: root });
      removedWorktree = r.ok;
      if (!r.ok && fs.existsSync(wt.path) && samePath(wt.path, dir)) { fs.rmSync(wt.path, { recursive: true, force: true }); removedWorktree = true; }
    } else if (fs.existsSync(dir)) { fs.rmSync(dir, { recursive: true, force: true }); removedWorktree = true; }
    await git(["worktree", "prune"], { cwd: root });
    const exists = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: root });
    let deletedBranch = false;
    if (exists.ok) deletedBranch = (await git(["branch", "-D", branch], { cwd: root })).ok;
    if (deletedBranch || !exists.ok) { missingAt.delete(branch); await dropSeed(root, workerId); }
    return { ok: true, workerId, branch, removedWorktree, deletedBranch };
  }

  /**
   * v2.2.1 (WRK-10): Safe worktree removal wrapper. Inspects `diffStat()` first and REFUSES to remove any non-empty
   * or uninspectable worktree unless `forceDiscard: true` is explicitly passed. Only verified-empty or already-merged
   * clean worktrees are removed automatically. v2.6.0: with baseRef, "empty" and "merged" are measured against that ref
   * (a Studio worker already integrated into its job's branch may go; the job's branch itself is still unmerged).
   */
  async function removeSafe(projectPath, workerId, { forceDiscard = false, baseRef = null } = {}) {
    if (!forceDiscard) {
      let ds = null;
      try { ds = await diffStat(projectPath, workerId, { baseRef }); } catch { ds = null; }
      if (!ds) return { ok: false, removed: false, preserved: true, reason: "worktree diff uninspectable — preserved" };
      if (!ds.empty) {
        let merged = false;
        try {
          const root = await needRoot(projectPath);
          const { wt } = await find(projectPath, workerId);
          if (wt) {
            const clean = await git(["status", "--porcelain=v1", "--untracked-files=all"], { cwd: wt.path });
            merged = clean.ok && !clean.stdout.trim() && (await git(["merge-base", "--is-ancestor", branchFor(workerId), baseRef ? await resolveCommit(root, baseRef) : "HEAD"], { cwd: root })).ok;
          }
        } catch { merged = false; }
        if (!merged) return { ok: false, removed: false, preserved: true, reason: "worktree has unmerged edits — preserved", files: ds.files };
      }
    }
    const r = await remove(projectPath, workerId);
    return { ...r, removed: true, preserved: false };
  }

  /**
   * v2.6.0 🍯 Honey Climb Resume: put one of OUR worktrees back to an exact git TREE (the best checkpoint of a climb).
   * Whatever is there now is first committed on a side commit of its own, which the branch never contains, so an unfinished
   * attempt can still be looked up by its id (until git tidies up) and never travels with a merge. The switch itself is resetTo(): same containment
   * checks, ignored files stay. Returns { ok, changed, setAside: <commit id> | null, head }.
   */
  async function resetToTree({ worktreePath, tree, expectedBranch, message = "" } = {}) {
    if (typeof tree !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(tree)) throw fail("refusing: a full tree id is required");
    const cwd = await ownWorktree(worktreePath, expectedBranch);
    if (!(await git(["cat-file", "-e", `${tree}^{tree}`], { cwd })).ok) throw fail("the saved checkpoint is no longer in this repository", 409);
    const now = await snapshotTree(cwd);
    if (!now.ok) throw fail(now.error || "snapshot failed", 500);
    const parent = await headCommit(cwd);
    if (!parent) throw fail("the worktree has no commit", 409);
    if (now.tree === tree) return { ok: true, changed: false, setAside: null, head: parent };
    const id = await commitIdentity(cwd);
    const commit = async (t, text) => {
      const c = await git([...id.args, "commit-tree", t, "-p", parent, "-m", text], { cwd, env: id.env });
      if (!c.ok) throw fail(errText(c, "git commit-tree failed in the worktree"), 500);
      return c.stdout.trim();
    };
    const setAside = await commit(now.tree, `${message || "Royal-Swarm"}: unfinished attempt, set aside`);
    const best = await commit(tree, `${message || "Royal-Swarm"}: best checkpoint`);
    const r = await resetTo({ worktreePath, commitSha: best, expectedBranch });
    const after = await snapshotTree(cwd);
    if (!after.ok || after.tree !== tree) throw fail("the worktree could not be put back to its checkpoint", 500);
    return { ok: true, changed: true, setAside, head: r.head };
  }

  /** One of OUR worktrees by folder: inside <dataDir>/worktrees/<hash>/, a real git top level, on its own hmd/* branch. */
  async function ownWorktree(worktreePath, expectedBranch) {
    if (typeof expectedBranch !== "string" || !HMD_BRANCH_RE.test(expectedBranch)) throw fail("refusing: not an hmd/* branch", 403);
    if (typeof worktreePath !== "string" || !worktreePath || !path.isAbsolute(worktreePath)) throw fail("refusing: invalid worktree path", 403);
    let real; let base;
    try { real = fs.realpathSync.native(worktreePath); base = fs.realpathSync.native(path.join(dataDir, "worktrees")); } catch { throw fail("unknown worktree", 404); }
    // exactly <base>/<projectHash>/<workerId>, after resolving links: never a parent, a sub-folder or a linked folder
    if (!isInside(real, base) || path.relative(base, real).split(path.sep).length !== 2) throw fail("refusing: worktree outside the Royal-Swarm data folder", 403);
    if (branchFor(path.basename(real)) !== expectedBranch) throw fail("refusing: that worktree belongs to another branch", 403);
    // a folder whose .git link is gone would make git climb into whatever repository contains it
    const top = await git(["rev-parse", "--show-toplevel"], { cwd: real });
    let topReal = null;
    try { topReal = top.ok ? fs.realpathSync.native(top.stdout.trim()) : null; } catch { topReal = null; }
    if (!topReal || !samePath(topReal, real)) throw fail("refusing: that folder is not a git worktree of its own", 409);
    const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: real });
    if (!head.ok || head.stdout.trim() !== expectedBranch) throw fail(`refusing: the worktree is not on ${expectedBranch}`, 409);
    return real;
  }

  const isClean = async (cwd) => {
    const r = await git(["status", "--porcelain=v1", "--untracked-files=all"], { cwd });
    if (!r.ok) throw fail(errText(r, "git status failed"), 500);
    return !r.stdout.trim();
  };

  /**
   * v2.6.0 Studio: merge one of our hmd/* branches into another one, inside the target's own worktree. The user's
   * checkout and branches are never touched. Both sides must be committed (commitSnapshot() first); a conflict throws
   * 409 with { conflicts } before anything changes. Returns { merged, nothingToMerge?, from, into, before, commit }.
   */
  async function integrate({ fromBranch, intoBranch, root: projectPath } = {}) {
    for (const b of [fromBranch, intoBranch]) if (typeof b !== "string" || !HMD_BRANCH_RE.test(b)) throw fail("refusing: not an hmd/* branch", 403);
    if (fromBranch === intoBranch) throw fail("refusing: a branch cannot be merged into itself");
    const { root, worktrees } = await list(projectPath);
    if (!root) throw fail("not a git repository");
    const from = worktrees.find((w) => w.branch === fromBranch);
    const into = worktrees.find((w) => w.branch === intoBranch);
    if (!from || !into) throw fail(`unknown worktree for ${from ? intoBranch : fromBranch}`, 404);
    const cwd = await ownWorktree(into.path, intoBranch);
    if (!(await isClean(cwd))) throw fail(`refusing to integrate: ${intoBranch} has uncommitted changes`, 409);
    if (!(await isClean(from.path))) throw fail(`refusing to integrate: ${fromBranch} has uncommitted changes`, 409);
    const before = await headCommit(cwd);
    const candidate = await resolveCommit(root, fromBranch);
    if ((await git(["merge-base", "--is-ancestor", candidate, before], { cwd })).ok) return { merged: false, nothingToMerge: true, from: fromBranch, into: intoBranch, before, commit: before };
    await refuseTooLarge(cwd, before, candidate, "integration"); // HST-34
    const mt = await git(["-c", "core.quotepath=false", "merge-tree", "--write-tree", "--name-only", "--no-messages", before, candidate], { cwd });
    if (mt.code === 1) {
      const conflicts = mt.stdout.split(/\r?\n/).slice(1).map((s) => s.trim()).filter(Boolean);
      throw fail(`integration refused: ${conflicts.length} conflicting file(s)`, 409, { conflicts });
    }
    const id = await commitIdentity(cwd);
    const m = await git([...id.args, "merge", "--no-ff", "--no-edit", "-m", `Integrate ${fromBranch} (Royal-Swarm Studio)`, candidate], { cwd, env: id.env });
    if (!m.ok) { // also covers an old git without merge-tree --write-tree
      const u = await git(["-c", "core.quotepath=false", "diff", "--name-only", "--diff-filter=U"], { cwd });
      await git(["merge", "--abort"], { cwd });
      throw fail(`integration failed: ${errText(m, "git merge failed")}`, 409, { conflicts: u.ok ? u.stdout.split(/\r?\n/).filter(Boolean) : [] });
    }
    return { merged: true, from: fromBranch, into: intoBranch, before, commit: await headCommit(cwd) };
  }

  /**
   * v2.6.0 Studio: put one of OUR worktrees back to an exact commit (before a retry / after a rejected attempt). Discards
   * its uncommitted and untracked files; ignored files (node_modules, build caches) stay. Every containment check in
   * ownWorktree() must pass first, so this can never reset the user's checkout. Returns { ok, head, branch }.
   */
  async function resetTo({ worktreePath, commitSha, expectedBranch } = {}) {
    if (typeof commitSha !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commitSha)) throw fail("refusing: a full commit id is required");
    const cwd = await ownWorktree(worktreePath, expectedBranch);
    const sha = await resolveCommit(cwd, commitSha);
    const r = await git(["reset", "--hard", sha], { cwd });
    if (!r.ok) throw fail(errText(r, "git reset failed in the worktree"), 500);
    const c = await git(["clean", "-fd"], { cwd });
    if (!c.ok) throw fail(errText(c, "git clean failed in the worktree"), 500);
    const head = await headCommit(cwd);
    if (head !== sha || !(await isClean(cwd))) throw fail("the worktree could not be reset cleanly", 500);
    return { ok: true, head, branch: expectedBranch };
  }

  const lockedMerge = async (projectPath, ...rest) => withProjectLock((await repoRoot(projectPath)) || String(projectPath || ""), () => merge(projectPath, ...rest));

  return { baseDir, checkFiles, chooseFiles, list, find, create, diff, diffStat, diffBase, syncSeed, commitSnapshot, merge: lockedMerge, remove, removeSafe, pruneClean, integrate, resetTo, resetToTree, hold, release, isHeld: (workerId) => held.has(workerId) };
}
