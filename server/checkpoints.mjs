// v1.2.5 Wave 3: per-turn checkpoints, "What changed this turn" diffs and safe Undo of a turn's file changes.
//
// A checkpoint is a git TREE object written from a throwaway index:
//   GIT_INDEX_FILE=<temp copy of the real index>  git add -A  ->  git write-tree
// This captures tracked AND untracked (non-ignored) files while the user's real HEAD, real index, branches and
// `git stash list` stay 100 % untouched (only content-addressed blob / tree objects are added to the object store,
// exactly like `git stash create` would). Restoring uses the same trick in reverse (`git read-tree` + `git
// checkout-index` into a temp index), so the real index is never rewritten either.
//
// Every git call goes through execHiddenAsync (zero console flash on Windows 10, token stripped, argv only).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DIFF_CONFIG, DIFF_FLAGS, HIDDEN_NOTE, maskSecretParts } from "./diff_parts.mjs";
import { execHiddenAsync, findGitRoot } from "./subprocess.mjs";

export const CHECKPOINTS_MAX = 50;
export const DIFF_MAX_CHARS = 1_500_000;
export const UNTRACKED_PREVIEW_MAX_FILES = 40;
export const UNTRACKED_PREVIEW_MAX_BYTES = 64 * 1024;
const TREE_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export const isTreeId = (s) => typeof s === "string" && TREE_RE.test(s);

/**
 * Run git with an argv array (never a shell string). Resolves { ok, code, stdout, stderr, error } and never rejects.
 * GIT_TERMINAL_PROMPT=0 so a missing credential can never hang a hidden process waiting on a console prompt.
 */
// v1.2.26 audit R2: these were inherited from process.env, so a server started from inside a git hook / `git rebase
// --exec` (GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE ... are exported there) ran every checkpoint / worktree / merge
// command against THAT repo instead of the project folder's (snapshot of the wrong repo, worktree commits landing in
// another repository, or "not a git repository" for every project). Only explicitly passed values are kept.
const GIT_LOCATION_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_PREFIX"];
export function gitEnv(env = null) {
  const inherited = { ...process.env };
  for (const k of Object.keys(inherited)) if (GIT_LOCATION_ENV.includes(k.toUpperCase())) delete inherited[k];
  return { ...inherited, GIT_TERMINAL_PROMPT: "0", ...(env || {}) };
}
export function git(args, { cwd, env = null, timeout = 60_000, maxBuffer = 64 * 1024 * 1024, runProc = execHiddenAsync, disableFsmonitor = true } = {}) {
  const fullEnv = gitEnv(env);
  const prefix = disableFsmonitor ? ["--no-optional-locks", "-c", "core.fsmonitor=false"] : ["--no-optional-locks"];
  return runProc("git", [...prefix, ...args.map(String)], { cwd, env: fullEnv, timeout, maxBuffer, windowsHide: true });
}

/** Repo top-level for a folder, or null (pure fs pre-check first, so non-git folders never spawn git). */
export async function repoRoot(dir) {
  if (!dir || !fs.existsSync(dir) || !findGitRoot(dir)) return null;
  const r = await git(["rev-parse", "--show-toplevel"], { cwd: dir });
  return r.ok && r.stdout.trim() ? path.resolve(r.stdout.trim()) : null;
}

/** HEAD commit id or null (unborn branch). */
export async function headCommit(root) {
  const r = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: root });
  return r.ok && r.stdout.trim() ? r.stdout.trim() : null;
}

const tempIndexPath = () => path.join(os.tmpdir(), `hmd-idx-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
const rmQuiet = (f) => { for (const x of [f, `${f}.lock`]) { try { fs.rmSync(x, { force: true }); } catch { /* best effort */ } } };

/**
 * Snapshot the whole working tree (tracked + untracked, .gitignore honoured) into a git tree object.
 * Returns { ok, tree, root } or { ok: false, error }. The user's real index file is only READ (copied as a seed so
 * `git add -A` can reuse its stat cache); HEAD, refs and the stash are never written.
 */
export async function snapshotTree(dir) {
  const root = await repoRoot(dir);
  if (!root) return { ok: false, noGit: true, error: "not a git repository" };
  const tmp = tempIndexPath();
  try {
    const ip = await git(["rev-parse", "--git-path", "index"], { cwd: root });
    const real = ip.ok ? path.resolve(root, ip.stdout.trim()) : null;
    if (real && fs.existsSync(real)) fs.copyFileSync(real, tmp);
    const env = { GIT_INDEX_FILE: tmp };
    let add = await git(["add", "-A", "--", "."], { cwd: root, env });
    if (!add.ok) { rmQuiet(tmp); add = await git(["add", "-A", "--", "."], { cwd: root, env }); } // unusual seed index: start empty
    if (!add.ok) return { ok: false, error: (add.stderr || add.error || "git add failed").trim().slice(0, 400) };
    const wt = await git(["write-tree"], { cwd: root, env });
    const tree = wt.stdout.trim();
    if (!wt.ok || !isTreeId(tree)) return { ok: false, error: (wt.stderr || wt.error || "git write-tree failed").trim().slice(0, 400) };
    return { ok: true, tree, root };
  } finally { rmQuiet(tmp); }
}

/** Parse `git diff --name-status -z --no-renames` output into [{ status, path }]. */
export function parseNameStatusZ(out) {
  const parts = String(out || "").split("\0").filter((x) => x !== "");
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ status: parts[i].trim().charAt(0) || "M", path: parts[i + 1] });
  return files;
}

/** Files that differ between two trees / commits: [{ status: A|M|D|T, path }] (repo-relative, forward slashes). */
export async function changedFiles(root, from, to) {
  const r = await git(["diff", "--name-status", "-z", "--no-renames", "--no-ext-diff", from, to, "--"], { cwd: root });
  if (!r.ok) throw Object.assign(new Error((r.stderr || r.error || "git diff failed").trim().slice(0, 400)), { status: 500 });
  return parseNameStatusZ(r.stdout);
}

const cap = (s) => (s.length > DIFF_MAX_CHARS ? { diff: `${s.slice(0, DIFF_MAX_CHARS)}\n… diff truncated (${s.length - DIFF_MAX_CHARS} more chars)`, truncated: true } : { diff: s, truncated: false });

/**
 * DAT-17: a difference for the user's screen hides what is in a file with a password or key, and is masked BEFORE it is cut to size.
 * secrets = { secretName, secretText, isCode } from the caller (this file stays free of an import cycle); null = the raw text, for the app's own work.
 */
const shown = (text, secrets) => cap(secrets ? maskSecretParts(text, secrets, { max: DIFF_MAX_CHARS }) : text);

/** Unified diff between two trees / commits (binary files shown as "Binary files differ"). */
export async function diffTrees(root, from, to, { paths = [], secrets = null } = {}) {
  const r = await git([...DIFF_CONFIG, "diff", ...DIFF_FLAGS, "--no-renames", from, to, "--", ...paths], { cwd: root, env: paths.length ? { GIT_LITERAL_PATHSPECS: "1" } : null });
  if (!r.ok) throw Object.assign(new Error((r.stderr || r.error || "git diff failed").trim().slice(0, 400)), { status: 500 });
  return shown(r.stdout, secrets);
}

/** True when the path is a plain repo-relative path that stays inside the repo. */
export function safeRelPath(p) {
  if (typeof p !== "string" || !p || p.length > 4096 || p.includes("\0")) return false;
  if (path.isAbsolute(p) || /^[a-zA-Z]:/.test(p) || p.startsWith("/") || p.startsWith("\\")) return false;
  return !p.split(/[\\/]+/).some((seg) => seg === ".." || seg.toLowerCase() === ".git");
}

const realOf = (p) => (fs.realpathSync.native || fs.realpathSync)(p);
const foldCase = (p) => (["win32", "darwin"].includes(process.platform) ? p.toLowerCase() : p);
const samePath = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
/** True when `real` is the real repo root itself or strictly inside it (case-insensitive on Windows). */
export function withinReal(rootReal, real) {
  if (!rootReal || !real) return false;
  if (samePath(real, rootReal)) return true;
  const base = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  return samePath(real.slice(0, base.length), base);
}

/**
 * Symlink / junction containment for Undo: resolve the real path of the nearest EXISTING folder above `abs` and require
 * it to stay inside the real repo root. A parent folder that is (or passes through) a symlink or junction pointing
 * outside the repo makes the path unsafe, so Undo never deletes or rewrites a file outside the repo.
 */
export function parentInsideRepo(rootReal, abs) {
  let d = path.dirname(abs);
  for (;;) {
    try { return withinReal(rootReal, realOf(d)); } catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") return false;
      const up = path.dirname(d);
      if (up === d) return false;
      d = up;
    }
  }
}

// ---- v1.1.10 (HST-35): what Undo has to know before it touches a file

/**
 * The snapshot of a checkpoint. A folder with its own Git project but without a commit makes "git add" fail for the whole tree: only here,
 * for Undo and Honey Climb, such folders are left out and named in `omitted`. snapshotTree() stays as it is, so a bee's work is never saved
 * with a folder missing.
 */
export async function checkpointTree(dir) {
  const whole = await snapshotTree(dir);
  if (whole.ok || whole.noGit) return { ...whole, omitted: [] };
  const root = await repoRoot(dir); const tmp = tempIndexPath(); const omitted = [];
  try {
    const ip = await git(["rev-parse", "--git-path", "index"], { cwd: root });
    const real = ip.ok ? path.resolve(root, ip.stdout.trim()) : null;
    if (real && fs.existsSync(real)) fs.copyFileSync(real, tmp);
    const env = { GIT_INDEX_FILE: tmp, LC_ALL: "C", LANGUAGE: "C" };
    for (;;) {
      const add = await git(["add", "-A", "--", ".", ...omitted.map((p) => `:(top,exclude,literal)${p}`)], { cwd: root, env });
      if (add.ok) break;
      const rel = /'(.+?)\/?' does not have a commit checked out/.exec(add.stderr || "")?.[1];
      if (!rel || !safeRelPath(rel) || omitted.includes(rel) || omitted.length >= 50 || !fs.existsSync(path.join(root, rel, ".git"))) return { ok: false, error: whole.error, omitted: [] };
      omitted.push(rel);
    }
    const wt = await git(["write-tree"], { cwd: root, env }); const tree = wt.stdout.trim();
    return wt.ok && isTreeId(tree) ? { ok: true, tree, root, omitted } : { ok: false, error: whole.error, omitted: [] };
  } finally { rmQuiet(tmp); }
}

const EOL_SAMPLE = 64 * 1024;
const eolSeen = new Map(); // absolute path -> { size, mtimeMs, lf }: a file that did not change is not read again
const EOL_SEEN_MAX = 200_000;
/** Would Git write CRLF where the saved content has LF? Only then the line endings on disk have to be remembered. */
async function gitWritesCrlf(root) {
  const r = await git(["config", "--get-regexp", "^core\\.(autocrlf|eol)$"], { cwd: root }); const c = {};
  for (const line of r.ok ? r.stdout.split(/\r?\n/) : []) { const m = /^core\.(\w+)\s+(.*)$/i.exec(line); if (m) c[m[1].toLowerCase()] = m[2].trim().toLowerCase(); }
  if (["true", "yes", "on", "1"].includes(c.autocrlf)) return true;
  return c.autocrlf !== "input" && (c.eol === "crlf" || (process.platform === "win32" && c.eol !== "lf" && fs.existsSync(path.join(root, ".gitattributes"))));
}
/** Text with LF line ends only, by its first 64 KB. A file that cannot be read, a binary one and one without a line end are not. */
async function hasOnlyLf(abs) {
  let st; try { st = await fs.promises.lstat(abs); } catch { return false; }
  if (!st.isFile() || !st.size) return false;
  const was = eolSeen.get(abs); if (was && was.size === st.size && was.mtimeMs === st.mtimeMs) return was.lf;
  let lf = false; let fh = null;
  try {
    fh = await fs.promises.open(abs, "r"); const buf = Buffer.allocUnsafe(Math.min(st.size, EOL_SAMPLE)); const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const part = buf.subarray(0, bytesRead); lf = part.includes(10) && !part.includes("\r\n") && !part.includes(0);
  } catch { return false; } finally { await fh?.close().catch(() => {}); }
  if (eolSeen.size >= EOL_SEEN_MAX) eolSeen.clear();
  eolSeen.set(abs, { size: st.size, mtimeMs: st.mtimeMs, lf });
  return lf;
}
/**
 * The files (repo-relative) that have LF on disk although Git would write CRLF, or null when Git would not: then nothing has to be
 * remembered. paths: only these. Read here and not by "git ls-files --eol", which reads every big asset of a game project to its end.
 */
export async function lfFilesOf(root, paths = null) {
  if (!(await gitWritesCrlf(root))) return null;
  let list = paths;
  if (!list) { const r = await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root }); if (!r.ok) return null; list = [...new Set(r.stdout.split("\0").filter(safeRelPath))]; }
  const out = new Set(); let next = 0;
  await Promise.all(Array.from({ length: 16 }, async () => { while (next < list.length) { const rel = list[next++]; if (await hasOnlyLf(path.join(root, rel))) out.add(rel); } }));
  return out;
}

/** Entries of a tree: [{ mode, path }]. */
async function treeEntries(root, tree) {
  const r = await git(["ls-tree", "-r", "-z", tree], { cwd: root });
  if (!r.ok) throw new Error((r.stderr || r.error || "git ls-tree failed").trim().slice(0, 200));
  return r.stdout.split("\0").filter(Boolean).map((line) => ({ mode: line.slice(0, 6), path: line.slice(line.indexOf("\t") + 1) }));
}
/**
 * Which of these paths did the ignore rules of the state before the turn cover? Those files can have been there all along: the turn only
 * made Git see them (it changed .gitignore). Asked in an empty folder that holds the old .gitignore files. Throws when that cannot be answered.
 */
async function ignoredBefore(root, tree, entries, paths) {
  const rules = entries.filter((e) => e.mode.startsWith("100") && /(?:^|\/)\.gitignore$/i.test(e.path)).map((e) => e.path);
  const box = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-ignore-")); const idx = tempIndexPath();
  try {
    const must = async (args, opts) => { const r = await git(args, opts); if (!r.ok) throw new Error((r.stderr || r.error || "git failed").trim().slice(0, 200)); return r.stdout; };
    await must(["init", "-q", "--template="], { cwd: box });
    const env = { GIT_INDEX_FILE: idx }; await must(["read-tree", tree], { cwd: root, env });
    for (let i = 0; i < rules.length; i += 100) await must(["-c", "core.autocrlf=false", "checkout-index", "-f", `--prefix=${box.replace(/\\/g, "/")}/`, "--", ...rules.slice(i, i + 100)], { cwd: root, env });
    const own = path.resolve(root, (await must(["rev-parse", "--git-path", "info/exclude"], { cwd: root })).trim());
    if (fs.existsSync(own)) { fs.mkdirSync(path.join(box, ".git", "info"), { recursive: true }); fs.copyFileSync(own, path.join(box, ".git", "info", "exclude")); }
    const cfg = ["-c", "core.quotePath=false"];
    for (const [key, type] of [["core.excludesFile", "--path"], ["core.ignoreCase", "--bool"]]) { const r = await git(["config", type, "--get", key], { cwd: root }); if (r.ok && r.stdout.trim()) cfg.push("-c", `${key}=${r.stdout.trim()}`); }
    const hit = new Set();
    for (let i = 0; i < paths.length;) {
      const part = []; for (let size = 0; i < paths.length && part.length < 200 && (!part.length || size + paths[i].length < 24_000);) { size += paths[i].length + 5; part.push(`./${paths[i++]}`); } // "./": a name that starts with ":" is a name too
      const r = await git([...cfg, "check-ignore", "--no-index", "--", ...part], { cwd: box });
      if (!r.ok && r.code !== 1) throw new Error((r.stderr || r.error || "git check-ignore failed").trim().slice(0, 200));
      const asked = new Set(part);
      for (const line of r.stdout.split("\n").filter(Boolean)) { if (!asked.has(line)) throw new Error("the answer of git check-ignore could not be read"); hit.add(line.slice(2)); }
    }
    return hit;
  } finally { rmQuiet(idx); try { fs.rmSync(box, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a temp folder */ } }
}

const lstatOf = (abs) => { try { return fs.lstatSync(abs, { bigint: true }); } catch { return null; } };
const sameFile = (a, b) => Boolean(a && b) && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
/** Give a file or folder its old letter case back, part by part: only a part that has exactly the spelling the turn gave it. Two steps, because one is not enough on every disk. */
function spellAsBefore(rootAbs, now, before) {
  const n = now.split("/"); const b = before.split("/");
  for (let i = 0; i < b.length; i++) {
    if (n[i] === b[i]) continue;
    const dir = path.join(rootAbs, ...b.slice(0, i)); const names = fs.readdirSync(dir);
    if (names.includes(b[i]) || !names.includes(n[i])) continue;
    const between = path.join(dir, `.${b[i]}.rsds-${crypto.randomBytes(4).toString("hex")}`);
    fs.renameSync(path.join(dir, n[i]), between);
    try { fs.renameSync(between, path.join(dir, b[i])); } catch (e) { fs.renameSync(between, path.join(dir, n[i])); throw e; }
  }
}
/** The first file below a folder that may not go with it (repo-relative), or null. Links are looked at, never followed. */
function strangerIn(rootAbs, rel, mayGo) {
  for (const ent of fs.readdirSync(path.join(rootAbs, rel), { withFileTypes: true })) {
    const p = `${rel}/${ent.name}`;
    if (ent.name.toLowerCase() === ".git") return p;
    const deeper = ent.isDirectory() ? strangerIn(rootAbs, p, mayGo) : mayGo(p) ? null : p;
    if (deeper) return deeper;
  }
  return null;
}
/** Files Undo leaves alone, as sentences for the chat ("" = none). */
export function keptSentence(kept = []) {
  const names = (why) => { const l = kept.filter((k) => k.reason === why).map((k) => k.path); return l.length ? `${l.slice(0, 5).join(", ")}${l.length > 5 ? ` (+${l.length - 5} more)` : ""}` : ""; };
  const ignored = names("ignored_before"); const repos = names("nested_repo");
  return `${ignored ? ` Kept, because your ignore rules already covered them before this turn: ${ignored}.` : ""}${repos ? ` Kept, because they are Git projects of their own: ${repos}.` : ""}`;
}

/**
 * Restore the files a turn touched (from -> to) back to `from`:
 *   - files modified / deleted / type-changed during the turn are rewritten from `from`
 *   - files ADDED during the turn are deleted (and now-empty parent folders removed)
 * Anything else in the working tree is never touched. Uses a throwaway index (real index untouched).
 * Paths whose parent folder resolves (through a symlink / junction) outside the real repo root are skipped.
 * Returns { restored: [...], removed: [...], skipped: [...], failed: [{ path, error }], kept: [{ path, reason }], partial }.
 * v1.1.10 (HST-35): kept = left alone on purpose ("ignored_before", "nested_repo"); only failed files make the Undo partial.
 * lfPaths: the files that had LF line ends before the turn (lfFilesOf()); without it the file on disk decides.
 * beganAt: when the turn began. An empty folder that is older stays; without it every folder that becomes empty is removed.
 * nested: folders with a Git project of their own that were left out of a checkpoint (`omitted` of both checkpoints and of the safety
 * snapshot). No tree says what is in them, so they and everything below them are left alone, and named in `kept`.
 * opts (tests): runGit (git runner), chunkSize.
 */
export async function restoreFiles(root, from, to, { runGit = git, chunkSize = 100, onlyPaths = null, lfPaths = null, beganAt = null, nested = [] } = {}) {
  if (!isTreeId(from) || !isTreeId(to)) throw Object.assign(new Error("invalid checkpoint tree"), { status: 400 });
  const onlySet = Array.isArray(onlyPaths) && onlyPaths.length ? new Set(onlyPaths.filter(safeRelPath)) : null;
  const all = (await changedFiles(root, from, to)).filter((f) => safeRelPath(f.path));
  const wanted = all.filter((f) => !onlySet || onlySet.has(f.path));
  const rootAbs = path.resolve(root);
  let rootReal;
  try { rootReal = realOf(rootAbs); } catch { throw Object.assign(new Error("project folder not found"), { status: 404 }); }
  const contained = (rel) => { const abs = path.resolve(rootAbs, rel); return abs.startsWith(rootAbs + path.sep) && parentInsideRepo(rootReal, abs); };
  const skipped = [];
  const removed = [];
  const failed = [];
  const kept = [];
  const entries = wanted.length ? await treeEntries(root, from) : [];
  const toEntries = wanted.length ? await treeEntries(root, to) : [];
  const repos = new Set([...entries, ...toEntries].filter((e) => e.mode === "160000").map((e) => e.path)); // Git projects inside the project (before or after): their files are not in our trees
  // Before anything is written or deleted: what lies in a Git project of its own is not the turn's to undo, whether it was one before, after or is one now
  const shield = new Map([...nested.filter(safeRelPath).map((p) => p.replace(/\\/g, "/").replace(/\/+$/, "")), ...repos].map((p) => [foldCase(p), p]));
  const hit = new Set(); const looked = new Set();
  const shielded = (rel) => {
    const parts = rel.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const up = parts.slice(0, i).join("/"); const key = foldCase(up);
      if (i < parts.length && !looked.has(key)) { looked.add(key); if (!shield.has(key) && lstatOf(path.join(rootAbs, up, ".git"))) shield.set(key, up); }
      if (shield.has(key)) { hit.add(key); return true; }
    }
    return false;
  };
  const files = wanted.filter((f) => !shielded(f.path));
  for (const [key, p] of shield) if (hit.has(key) || (!repos.has(p) && lstatOf(path.join(rootAbs, p, ".git")))) kept.push({ path: p, reason: "nested_repo" });
  const restore = files.filter((f) => f.status !== "A").map((f) => f.path);
  const remove = files.filter((f) => f.status === "A").map((f) => f.path);
  const added = new Set(all.filter((f) => f.status === "A").map((f) => f.path));
  let ignored = new Set(); let unsure = null;
  if (added.size) { try { ignored = await ignoredBefore(root, from, entries, [...added]); } catch (e) { unsure = String(e?.message || e).slice(0, 200); } }
  const mayGo = (rel) => !unsure && added.has(rel) && !ignored.has(rel);
  /** Why this file cannot be put back without deleting something that is not the turn's, or null. */
  const blockedBy = (rel) => {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) { const up = parts.slice(0, i).join("/"); const st = lstatOf(path.join(rootAbs, up)); if (!st) break; if (st.isFile() && !mayGo(up)) return `the file ${up} is in the way and is not part of this turn`; }
    const st = lstatOf(path.join(rootAbs, rel));
    if (!st?.isDirectory()) return null;
    try { const p = strangerIn(rootAbs, rel, mayGo); return p && `a folder with this name now holds ${p}, which is not part of this turn`; } catch (e) { return `the folder with this name could not be checked (${e?.code || e?.message})`; }
  };
  // v1.2.26 audit R3: RESTORE FIRST, then delete. Before, added files were deleted first and a checkout failure mid-way
  // threw a 500 with the tree half-undone and no report. A failed chunk is now retried file by file and whatever still
  // fails is reported in `failed` (partial: true) instead of throwing.
  const restored = [];
  const restoreSafe = restore.filter((rel) => {
    if (!contained(rel)) { skipped.push(rel); return false; }
    const why = blockedBy(rel); if (why) failed.push({ path: rel, error: why.slice(0, 200) });
    return !why;
  });
  if (restoreSafe.length) {
    const tmp = tempIndexPath();
    const env = { GIT_INDEX_FILE: tmp };
    try {
      const rt = await runGit(["read-tree", from], { cwd: root, env });
      if (!rt.ok) throw Object.assign(new Error((rt.stderr || rt.error || "git read-tree failed").trim().slice(0, 400)), { status: 500 }); // nothing changed yet
      const step = Math.max(1, chunkSize | 0);
      // files that had LF get LF back, whatever Git would write on this PC; .gitattributes still counts
      const lf = lfPaths ? new Set(lfPaths) : await lfFilesOf(root, restoreSafe);
      for (const [asLf, group] of [[false, restoreSafe.filter((rel) => !lf?.has(rel))], [true, restoreSafe.filter((rel) => lf?.has(rel))]]) {
        const checkout = (paths) => runGit([...(asLf ? ["-c", "core.autocrlf=false", "-c", "core.eol=lf"] : []), "checkout-index", "-f", "--", ...paths], { cwd: root, env });
        for (let i = 0; i < group.length; i += step) {
          const chunk = group.slice(i, i + step);
          const co = await checkout(chunk);
          if (co.ok) { restored.push(...chunk); continue; }
          for (const rel of chunk) {
            const one = await checkout([rel]);
            if (one.ok) restored.push(rel);
            else failed.push({ path: rel, error: (one.stderr || one.error || "git checkout-index failed").trim().slice(0, 200) });
          }
        }
      }
    } finally { rmQuiet(tmp); }
  }
  const twins = new Map(); // the turn only changed the letter case: both names are one file on this disk
  for (const f of all) if (f.status !== "A") twins.set(f.path.toLowerCase(), f.path);
  for (const rel of remove) {
    const abs = path.resolve(rootAbs, rel);
    if (!contained(rel)) { skipped.push(rel); continue; } // parent is a symlink / junction leading outside the repo
    const twin = twins.get(rel.toLowerCase());
    if (twin && twin !== rel && sameFile(lstatOf(abs), lstatOf(path.resolve(rootAbs, twin)))) {
      if (failed.some((f) => f.path === twin)) { failed.push({ path: rel, error: `this is the same file as ${twin}, which could not be restored` }); continue; }
      try { spellAsBefore(rootAbs, rel, twin); } catch (e) { failed.push({ path: rel, error: `the old spelling could not be restored (${e?.code || e?.message})` }); }
      continue;
    }
    if (ignored.has(rel)) { if (lstatOf(abs)) kept.push({ path: rel, reason: "ignored_before" }); continue; }
    if (unsure) { if (lstatOf(abs)) failed.push({ path: rel, error: `not deleted: the ignore rules from before this turn could not be checked (${unsure})`.slice(0, 200) }); continue; }
    try {
      const st = fs.lstatSync(abs);
      if (st.isDirectory()) { if (fs.existsSync(path.join(abs, ".git"))) kept.push({ path: rel, reason: "nested_repo" }); continue; }
      if (st.isFile() || st.isSymbolicLink()) { fs.rmSync(abs, { force: true }); removed.push(rel); }
    } catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") failed.push({ path: rel, error: String(e?.message || e).slice(0, 200) });
      continue;
    }
    // tidy up folders the turn created and that are empty now (never the repo root)
    for (let d = path.dirname(abs); d.startsWith(rootAbs + path.sep); d = path.dirname(d)) {
      try {
        const st = fs.lstatSync(d);
        if (st.isSymbolicLink() || !withinReal(rootReal, realOf(d)) || fs.readdirSync(d).length) break;
        if (Number.isFinite(beganAt) && !(st.birthtimeMs >= beganAt)) break; // it was there, and empty, before the turn
        fs.rmdirSync(d);
      } catch { break; }
    }
  }
  return { restored, removed, skipped, failed, kept, partial: failed.length > 0 };
}

// ------------------------------------------------------------------ per-thread checkpoint records

export const newCheckpointId = () => `cp_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;

/** Append a checkpoint record to thread.checkpoints (newest 50 kept). Returns the stored record. */
export function pushCheckpoint(store, threadId, cp) {
  const t = store.getThread(threadId);
  if (!t) return null;
  const list = [...(Array.isArray(t.checkpoints) ? t.checkpoints : []), cp].slice(-CHECKPOINTS_MAX);
  store.updateThread(threadId, { checkpoints: list });
  return cp;
}

/** Patch one stored checkpoint (e.g. msgId once the turn's message exists, revertedAt after Undo). */
export function patchCheckpoint(store, threadId, checkpointId, patch) {
  const t = store.getThread(threadId);
  if (!t || !Array.isArray(t.checkpoints)) return null;
  let hit = null;
  const list = t.checkpoints.map((c) => (c.checkpointId === checkpointId ? (hit = { ...c, ...patch }) : c));
  if (hit) store.updateThread(threadId, { checkpoints: list });
  return hit;
}

export function findCheckpoint(thread, checkpointId) {
  return (Array.isArray(thread?.checkpoints) ? thread.checkpoints : []).find((c) => c.checkpointId === checkpointId) || null;
}

/** What a record keeps for a later Undo: when the turn began, which changed files had LF, which folders are not in the trees. */
export const checkpointFacts = ({ beganAt = null, lf = null, files = [], omitted = [] }) => ({
  ...(Number.isFinite(beganAt) ? { beganAt } : {}),
  ...(lf ? { lfPaths: files.filter((f) => f.status !== "A" && lf.has(f.path)).map((f) => f.path) } : {}),
  ...(omitted.length ? { omitted: [...new Set(omitted)].slice(0, 100) } : {}), // at most 50 of each of the two checkpoints
});

/**
 * Service used by the orchestrator: begin(dir) snapshots before a writable turn, end(begin) snapshots after it and
 * returns the checkpoint record (or null when nothing changed / not a git project). Never throws.
 */
export function createCheckpointService() {
  return {
    async begin(dir) {
      try {
        const beganAt = Date.now(); const s = await checkpointTree(dir);
        return s.ok ? { root: s.root, beforeTree: s.tree, at: Date.now(), beganAt, omitted: s.omitted, lf: await lfFilesOf(s.root) } : null;
      } catch { return null; }
    },
    async end(begun, { turnIndex = null, projectId = null } = {}) {
      if (!begun) return null;
      try {
        const s = await checkpointTree(begun.root);
        if (!s.ok || s.tree === begun.beforeTree) return null;
        const files = await changedFiles(begun.root, begun.beforeTree, s.tree);
        if (!files.length) return null;
        return {
          checkpointId: newCheckpointId(), kind: "turn", turnIndex, msgId: null, projectId, root: begun.root,
          beforeTree: begun.beforeTree, afterTree: s.tree, at: Date.now(), filesChanged: files.length, files: files.slice(0, 200),
          ...checkpointFacts({ beganAt: begun.beganAt, lf: begun.lf, files, omitted: [...(begun.omitted || []), ...s.omitted] }),
        };
      } catch { return null; }
    },
  };
}

// ------------------------------------------------------------------ Diffs panel view modes

/** Synthesised "new file" diff for an untracked file (text only, capped), so the Diffs panel previews its contents. */
export function untrackedPreview(root, rel, { secrets = null } = {}) {
  const abs = path.resolve(root, rel);
  const head = `diff --git a/${rel} b/${rel}\nnew file (untracked)\n--- /dev/null\n+++ b/${rel}\n`;
  if (secrets?.secretName(rel)) return `${head}${HIDDEN_NOTE.name}\n`; // DAT-17: such a file is not even opened
  let buf;
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return "";
    const fd = fs.openSync(abs, "r");
    try { buf = Buffer.alloc(Math.min(st.size, UNTRACKED_PREVIEW_MAX_BYTES)); fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
    if (buf.includes(0)) return `${head}Binary file (${st.size} bytes)\n`;
    const lines = buf.toString("utf8").replace(/\r\n/g, "\n").split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    if (secrets?.secretText(lines.join("\n"), { code: secrets.isCode?.(rel) === true })) return `${head}${HIDDEN_NOTE.text}\n`;
    return `${head}@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}`).join("\n")}\n${st.size > buf.length ? `… preview truncated (${st.size} bytes)\n` : ""}`;
  } catch { return ""; }
}

/** The empty tree, which Git knows without storing it: what a project without a commit is compared with. */
async function emptyTree(root) {
  const r = await git(["rev-parse", "--show-object-format"], { cwd: root });
  return r.ok && r.stdout.trim() === "sha256" ? "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321" : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
}
/** Uncommitted changes vs HEAD (or the staged set), plus untracked files with a content preview. No commit yet (v1.1.10, B-56): vs nothing, so edits made after staging show too. */
export async function uncommittedDiff(root, { staged = false, file = null, secrets = null } = {}) {
  const head = await headCommit(root);
  const pathArgs = file && safeRelPath(file) ? [file] : [];
  const args = ["diff", staged ? "--cached" : head ? "HEAD" : await emptyTree(root), "--no-color", "--no-ext-diff"];
  const d = await git([...DIFF_CONFIG, "diff", ...DIFF_FLAGS, ...args.slice(1), "--", ...pathArgs], { cwd: root, env: pathArgs.length ? { GIT_LITERAL_PATHSPECS: "1" } : null });
  if (!d.ok) throw Object.assign(new Error((d.stderr || d.error || "git diff failed").trim().slice(0, 400)), { status: 500 });
  const ns = await git([...args.filter((a) => a !== "--no-color"), "--name-status", "-z", "--no-renames", "--", ...pathArgs], { cwd: root, env: pathArgs.length ? { GIT_LITERAL_PATHSPECS: "1" } : null });
  const files = ns.ok ? parseNameStatusZ(ns.stdout) : [];
  let text = secrets ? maskSecretParts(d.stdout, secrets, { max: DIFF_MAX_CHARS }) : d.stdout;
  const untracked = [];
  if (!staged) {
    const u = await git(["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathArgs], { cwd: root, env: pathArgs.length ? { GIT_LITERAL_PATHSPECS: "1" } : null });
    for (const rel of (u.ok ? u.stdout.split("\0").filter(Boolean) : [])) {
      untracked.push(rel);
      files.push({ status: "?", path: rel });
      if (untracked.length <= UNTRACKED_PREVIEW_MAX_FILES && text.length < DIFF_MAX_CHARS) text += untrackedPreview(root, rel, { secrets });
    }
  }
  return { ...cap(text), files, untracked };
}

const REF_RE = /^(?!-)(?!.*\.\.)(?!.*[\s~^:?*[\\])(?!.*@\{)[\w./-]{1,200}$/;
// v1.2.26 audit R2: only whole-string rules were checked, so names git itself rejects (check-ref-format: a component
// starting with "." or ending in ".lock", an empty "a//b" component) passed as "safe" and reached git argv.
export const isSafeRef = (s) => typeof s === "string" && REF_RE.test(s) && !s.endsWith(".lock") && !s.endsWith("/") && !s.endsWith(".")
  && s.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));

/** Base branch for "Branch vs Main": explicit (validated) or the first of main / master / origin/HEAD that exists. */
export async function resolveBaseBranch(root, wanted = "") {
  const tryRef = async (ref) => (isSafeRef(ref) && (await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: root })).ok ? ref : null);
  if (wanted) {
    const ok = await tryRef(wanted);
    if (!ok) throw Object.assign(new Error(`unknown base branch '${String(wanted).slice(0, 80)}'`), { status: 400 });
    return ok;
  }
  for (const c of ["main", "master"]) if (await tryRef(c)) return c;
  const o = await git(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { cwd: root });
  if (o.ok && (await tryRef(o.stdout.trim()))) return o.stdout.trim();
  return null;
}

/** `git diff <base>...HEAD`: what the current branch adds on top of its merge-base with the base branch. */
export async function branchDiff(root, base, { secrets = null } = {}) {
  const range = `${base}...HEAD`;
  const d = await git([...DIFF_CONFIG, "diff", ...DIFF_FLAGS, range, "--"], { cwd: root });
  if (!d.ok) throw Object.assign(new Error((d.stderr || d.error || "git diff failed").trim().slice(0, 400)), { status: 500 });
  const ns = await git(["diff", "--name-status", "-z", "--no-renames", range, "--"], { cwd: root });
  return { ...shown(d.stdout, secrets), files: ns.ok ? parseNameStatusZ(ns.stdout) : [] };
}
