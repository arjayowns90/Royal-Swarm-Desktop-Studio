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
import { ceilingEnv } from "./internal_dirs.mjs"; // HST-36
import { writeFileAtomic } from "./state_store.mjs";
import { execHiddenAsync, findGitRoot } from "./subprocess.mjs";
import { ownedPrefix } from "./temp_owner.mjs";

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
  const fullEnv = gitEnv({ ...ceilingEnv(cwd), ...(env || {}) }); // HST-36: a checkout without its .git link never falls through to the project around it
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
 * Symlink / junction containment for Undo and Discard. v1.1.11: EVERY existing folder between `abs` and the project folder is looked at, and none of
 * them may be a link, wherever it leads: a link to another folder of the same project would let Undo delete the real files over there. A folder that
 * cannot be read counts as unsafe too; one that is not there is skipped. The project folder itself may be reached through a link.
 * cache: a Map that remembers the folders of one pass over many files. Without it everything is looked up again.
 */
export function parentInsideRepo(rootReal, abs, cache = new Map()) {
  const look = (d) => {
    const up = path.dirname(d); let st; let real;
    try { st = fs.lstatSync(d); } catch (e) { return (e?.code === "ENOENT" || e?.code === "ENOTDIR") && up !== d && inside(up); }
    try { real = realOf(d); } catch { return false; }
    if (samePath(real, rootReal)) { // the project folder, unless the way there comes out of the project itself (a link to its own top or to a folder above)
      for (let a = up, last = d; a !== last; last = a, a = path.dirname(a)) { try { if (withinReal(rootReal, realOf(a))) return false; } catch { /* above the project: not ours to judge */ } }
      return true;
    }
    return !st.isSymbolicLink() && withinReal(rootReal, real) && up !== d && inside(up);
  };
  const inside = (d) => { let ok = cache.get(d); if (ok === undefined) { ok = look(d); cache.set(d, ok); } return ok; };
  return inside(path.dirname(abs));
}
/** Why parentInsideRepo() says no: { path, why } of the first folder on the way (repo-relative), or null. Links are looked at, never followed. */
function obstacleOn(rootAbs, rootReal, rel) {
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i++) {
    const up = parts.slice(0, i).join("/"); const dir = path.join(rootAbs, up); let st;
    try { st = fs.lstatSync(dir); } catch (e) { return e?.code === "ENOENT" || e?.code === "ENOTDIR" ? null : { path: up, why: "folder_unreadable" }; }
    if (!st.isSymbolicLink()) continue;
    let real = null; try { real = realOf(dir); } catch { /* it leads nowhere */ }
    return { path: up, why: real && !withinReal(rootReal, real) ? "outside_link" : "folder_link" };
  }
  return null;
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
const eolSeen = new Map(); // absolute path -> { size, mtimeMs, kind }: a file that did not change is not read again
const EOL_SEEN_MAX = 200_000;
/** Is there any file with Git attributes: at the top, in a folder, for this copy only, or the user's own one? list: the files of the project when they are known. */
async function hasEolRules(root, own, list) {
  if (own || fs.existsSync(path.join(root, ".gitattributes"))) return true;
  if (!list) { const r = await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":(top,glob)**/.gitattributes"], { cwd: root }); list = r.ok ? r.stdout.split("\0") : []; }
  if (list.some((p) => /(?:^|\/)\.gitattributes$/i.test(p))) return true;
  const info = await git(["rev-parse", "--git-path", "info/attributes"], { cwd: root });
  return info.ok && fs.existsSync(path.resolve(root, info.stdout.trim()));
}
/**
 * What does Git do with line ends here, as far as its settings go? "crlf": it writes CRLF where the saved content has LF. "lf": it saves LF for a CRLF
 * file and gives LF back (core.autocrlf = input, or .gitattributes without CRLF). A rule in .gitattributes can say something else for single files.
 * null: every file comes back as it was, and nothing has to be remembered.
 */
async function eolModeOf(root, list = null) {
  const r = await git(["config", "--get-regexp", "^core\\.(autocrlf|eol|attributesfile)$"], { cwd: root }); const c = {};
  for (const line of r.ok ? r.stdout.split(/\r?\n/) : []) { const m = /^core\.(\w+)\s+(.*)$/i.exec(line); if (m) c[m[1].toLowerCase()] = m[2].trim().toLowerCase(); }
  if (["true", "yes", "on", "1"].includes(c.autocrlf)) return "crlf";
  const rules = c.autocrlf === "input" || await hasEolRules(root, c.attributesfile, list);
  if (c.autocrlf !== "input" && (c.eol === "crlf" || (process.platform === "win32" && c.eol !== "lf" && rules))) return "crlf";
  return c.autocrlf === "input" || rules ? "lf" : null;
}
/** The line ends of a text file: "lf", "crlf" or "mixed". "" = it cannot be read, is binary or has no line end. Scans past 64 KB when the first line is long. */
async function eolKindOf(abs) {
  let st; try { st = await fs.promises.lstat(abs); } catch { return ""; }
  if (!st.isFile() || !st.size) return "";
  const was = eolSeen.get(abs); if (was && was.size === st.size && was.mtimeMs === st.mtimeMs) return was.kind;
  let kind = ""; let fh = null;
  try {
    fh = await fs.promises.open(abs, "r");
    const cap = Math.min(st.size, 8 * 1024 * 1024);
    const buf = Buffer.allocUnsafe(Math.min(cap, EOL_SAMPLE));
    let pos = 0; let prev = 0; let sawCrLf = false; let sawLf = false;
    while (pos < cap) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, cap - pos), pos);
      if (!bytesRead) break;
      const part = buf.subarray(0, bytesRead);
      if (part.includes(0)) { sawCrLf = sawLf = false; break; }
      for (let i = 0; i < bytesRead; i++) {
        if (part[i] === 10) {
          if ((i === 0 ? prev : part[i - 1]) === 13) sawCrLf = true; else sawLf = true;
          if (sawCrLf && sawLf) break;
        }
      }
      prev = part[bytesRead - 1]; pos += bytesRead;
      if (sawCrLf && sawLf) break; // v1.2.1: one kind so far proves nothing about the rest of the file
    }
    kind = sawCrLf && sawLf ? "mixed" : sawCrLf ? "crlf" : sawLf ? "lf" : "";
  } catch { return ""; } finally { await fh?.close().catch(() => {}); }
  if (eolSeen.size >= EOL_SEEN_MAX) eolSeen.clear();
  eolSeen.set(abs, { size: st.size, mtimeMs: st.mtimeMs, kind });
  return kind;
}
/** Git gave a file the other kind of line end (a rule in .gitattributes beats every setting): puts the kind it had back. latin1 keeps every other byte. Throws when it cannot. */
async function putEolBack(abs, kind) {
  const now = await eolKindOf(abs);
  if (now === kind) return;
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) throw new Error("it is not a text file");
  if (!buf.includes(10)) return;
  const raw = buf.toString("latin1");
  const hasCrLf = raw.includes("\r\n");
  const hasLf = /(?:^|[^\r])\n/.test(raw);
  const full = hasCrLf && hasLf ? "mixed" : hasCrLf ? "crlf" : "lf";
  if (full === kind || full === "mixed") return;
  writeFileAtomic(abs, Buffer.from(raw.replace(/\r?\n/g, kind === "crlf" ? "\r\n" : "\n"), "latin1"), { mode: fs.lstatSync(abs).mode & 0o777 });
}
/**
 * The line ends the files (repo-relative) really have on disk: { mode, lf, crlf, mixed }. The last three are Sets, or null when Git changes no line ends here.
 * v1.1.11: both kinds are named, whatever core.autocrlf says, because a rule in .gitattributes can turn either one around. mixed: no setting of Git brings
 * those back. mode: see eolModeOf().
 * paths: only these. Read here and not by "git ls-files --eol", which reads every big asset of a game project to its end.
 */
export async function eolFilesOf(root, paths = null) {
  const none = { mode: null, lf: null, crlf: null, mixed: null };
  let list = paths;
  if (!list) { const r = await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root }); if (!r.ok) return none; list = [...new Set(r.stdout.split("\0").filter(safeRelPath))]; }
  const mode = await eolModeOf(root, paths ? null : list);
  if (!mode) return none;
  const out = { mode, lf: new Set(), crlf: new Set(), mixed: new Set() }; let next = 0;
  await Promise.all(Array.from({ length: 16 }, async () => { while (next < list.length) { const rel = list[next++]; const kind = await eolKindOf(path.join(root, rel)); if (kind) out[kind].add(rel); } }));
  return out;
}
/** Only the files that have LF, or null. */
export const lfFilesOf = async (root, paths = null) => (await eolFilesOf(root, paths)).lf;

/** At most this much is remembered of the ignored files while a turn runs. Only what the turn's own new files need goes into the record. */
export const IGNORED_MAX = Object.freeze({ entries: 20_000, chars: 2_000_000 });
/**
 * v1.1.11: what Git ignores right now: { paths, over }. A folder that is ignored as a whole is one entry with "/" at its end. An ignore file that ignores
 * itself (the cache folders of Python tools have one) is in no tree, so only this list knows what it covered. over = there was more, or Git did not answer.
 */
export async function ignoredNow(root, max = IGNORED_MAX) {
  const r = await git(["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"], { cwd: root });
  if (!r.ok) return { paths: [], over: true };
  const paths = []; let chars = 0;
  for (const p of r.stdout.split("\0")) {
    if (!p) continue;
    if (paths.length >= max.entries || (chars += p.length) > max.chars) return { paths, over: true };
    paths.push(p);
  }
  return { paths, over: false };
}
/** Does one of these entries name the file, or a folder it lies in? */
function coveredBy(entries) {
  const known = new Set(entries.map((p) => foldCase(p.replace(/\/$/, ""))));
  return (rel) => { const parts = foldCase(rel).split("/"); for (let i = 1; i <= parts.length; i++) if (known.has(parts.slice(0, i).join("/"))) return true; return false; };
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
  const box = fs.mkdtempSync(path.join(os.tmpdir(), ownedPrefix("hmd-ignore-"))); const idx = tempIndexPath();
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
/** Takes away a folder link itself. Never recursive, so nothing behind it can go. */
function removeLink(at) { try { fs.unlinkSync(at); } catch (e) { if (e?.code === "ENOENT") return; fs.rmdirSync(at); } }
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
  return [
    ["ignored_before", "Kept, because your ignore rules already covered them before this turn"], ["nested_repo", "Kept, because they are Git projects of their own"],
    ["folder_link", "Kept, because these are folder links, and links are never followed"], ["folder_unreadable", "Kept, because these folders could not be checked"],
    ["ignored_unknown", "Kept, because it is not sure that this turn made them"], ["line_endings", "Put back, but with one kind of line end, because these files had two kinds mixed"],
  ].map(([why, text]) => { const list = names(why); return list ? ` ${text}: ${list}.` : ""; }).join("");
}

/**
 * Restore the files a turn touched (from -> to) back to `from`:
 *   - files modified / deleted / type-changed during the turn are rewritten from `from`
 *   - files ADDED during the turn are deleted (and now-empty parent folders removed)
 * Anything else in the working tree is never touched. Uses a throwaway index (real index untouched).
 * v1.1.11: a path with a symlink / junction on its way is skipped, wherever the link leads, and the link stays. dropNewLinks (only for a folder nobody
 * else edits) removes the link itself, never what it leads to, when it is surely the turn's: made after beganAt, and nothing at its place before.
 * Returns { restored: [...], removed: [...], skipped: [...], failed: [{ path, error }], kept: [{ path, reason }], partial }.
 * v1.1.10 (HST-35): kept = left alone on purpose, or worth a word (the reasons are in keptSentence()); only failed files make the Undo partial.
 * crlfPaths, mixedPaths: the files that had CRLF, or both kinds, before the turn (eolFilesOf()). lfPaths and crlfPaths also win over .gitattributes.
 * ignoredAtStart: what Git ignored when the turn began (ignoredNow()), with ignoredOver when that list was not complete.
 * lfPaths: the files that had LF line ends before the turn (lfFilesOf()); without it the file on disk decides.
 * beganAt: when the turn began. An empty folder that is older stays; without it every folder that becomes empty is removed.
 * nested: folders with a Git project of their own that were left out of a checkpoint (`omitted` of both checkpoints and of the safety
 * snapshot). No tree says what is in them, so they and everything below them are left alone, and named in `kept`.
 * opts (tests): runGit (git runner), chunkSize.
 */
export async function restoreFiles(root, from, to, { runGit = git, chunkSize = 100, onlyPaths = null, lfPaths = null, crlfPaths = null, mixedPaths = null, beganAt = null, ignoredAtStart = null, ignoredOver = false, dropNewLinks = false, nested = [] } = {}) {
  if (!isTreeId(from) || !isTreeId(to)) throw Object.assign(new Error("invalid checkpoint tree"), { status: 400 });
  const onlySet = Array.isArray(onlyPaths) && onlyPaths.length ? new Set(onlyPaths.filter(safeRelPath)) : null;
  const all = (await changedFiles(root, from, to)).filter((f) => safeRelPath(f.path));
  const wanted = all.filter((f) => !onlySet || onlySet.has(f.path));
  const rootAbs = path.resolve(root);
  let rootReal;
  try { rootReal = realOf(rootAbs); } catch { throw Object.assign(new Error("project folder not found"), { status: 404 }); }
  /** seen: a Map for one pass over many files. Without it, right before a file is deleted, every folder on the way is looked at again. */
  const contained = (rel, seen = null) => { const abs = path.resolve(rootAbs, rel); return abs.startsWith(rootAbs + path.sep) && (seen ? parentInsideRepo(rootReal, abs, seen) : parentInsideRepo(rootReal, abs)); };
  const skipped = [];
  const skip = (rel) => {
    skipped.push(rel);
    const o = obstacleOn(rootAbs, rootReal, rel); // a link that leads outside is named by the chat already
    if (o && o.why !== "outside_link" && !kept.some((k) => k.path === o.path && k.reason === o.why)) kept.push({ path: o.path, reason: o.why });
  };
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
  if (ignoredAtStart?.length) { const covered = coveredBy(ignoredAtStart); for (const rel of added) if (covered(rel)) ignored.add(rel); }
  /** The list of ignored files was not complete: then only a file that is younger than the turn is surely the turn's. */
  const unproven = (rel) => { if (!ignoredOver) return false; const st = lstatOf(path.join(rootAbs, rel)); return Boolean(st) && !(Number.isFinite(beganAt) && Number(st.birthtimeMs) >= beganAt); };
  const mayGo = (rel) => !unsure && added.has(rel) && !ignored.has(rel) && !unproven(rel);
  const linksAfter = new Set(toEntries.filter((e) => e.mode === "120000").map((e) => e.path));
  /** Why this file cannot be put back without deleting something that is not the turn's, or null. */
  const blockedBy = (rel) => {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) { const up = parts.slice(0, i).join("/"); const st = lstatOf(path.join(rootAbs, up)); if (!st) break; if (st.isFile() && !mayGo(up)) return `the file ${up} is in the way and is not part of this turn`; }
    const st = lstatOf(path.join(rootAbs, rel));
    if (st?.isSymbolicLink() && !linksAfter.has(rel)) return "a link with this name is in its place now, and links are never followed"; // Git could empty the folder it leads to
    if (!st?.isDirectory()) return null;
    try { const p = strangerIn(rootAbs, rel, mayGo); return p && `a folder with this name now holds ${p}, which is not part of this turn`; } catch (e) { return `the folder with this name could not be checked (${e?.code || e?.message})`; }
  };
  // v1.2.26 audit R3: RESTORE FIRST, then delete. Before, added files were deleted first and a checkout failure mid-way
  // threw a 500 with the tree half-undone and no report. A failed chunk is now retried file by file and whatever still
  // fails is reported in `failed` (partial: true) instead of throwing.
  const restored = [];
  const ways = new Map();
  const restoreSafe = restore.filter((rel) => {
    if (!contained(rel, ways)) { skip(rel); return false; }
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
      // files that had LF get LF back and files that had CRLF get CRLF back, whatever Git would write on this PC
      const disk = lfPaths || crlfPaths ? null : await eolFilesOf(root, restoreSafe);
      // an old record without lists: the file on disk decides, and only where the setting of Git would turn it around
      const lf = new Set(lfPaths || (disk?.mode === "crlf" && disk.lf) || []); const crlf = new Set(crlfPaths || (disk?.mode === "lf" && disk.crlf) || []);
      for (const [asItWas, group] of [
        [[], restoreSafe.filter((rel) => !lf.has(rel) && !crlf.has(rel))],
        [["-c", "core.autocrlf=false", "-c", "core.eol=lf"], restoreSafe.filter((rel) => lf.has(rel))],
        [["-c", "core.autocrlf=true"], restoreSafe.filter((rel) => crlf.has(rel) && !lf.has(rel))],
      ]) {
        const checkout = (paths) => runGit([...asItWas, "checkout-index", "-f", "--", ...paths], { cwd: root, env });
        for (let i = 0; i < group.length; i += step) {
          const now = new Map(); // a link that appeared meanwhile counts as well
          const chunk = group.slice(i, i + step).filter((rel) => { if (contained(rel, now)) return true; skip(rel); return false; });
          if (!chunk.length) continue;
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
    // v1.1.11: a rule in .gitattributes beats the settings above, so every file is looked at once more. Only what the record says counts here.
    const had = new Map([...[...(crlfPaths || [])].map((rel) => [rel, "crlf"]), ...[...(lfPaths || [])].map((rel) => [rel, "lf"])]);
    for (const rel of restored.filter((p) => had.has(p))) {
      try {
        if (!contained(rel)) throw new Error("a folder link is on its way now");
        await putEolBack(path.join(rootAbs, rel), had.get(rel));
      } catch (e) { restored.splice(restored.indexOf(rel), 1); failed.push({ path: rel, error: `its line ends could not be put back (${e?.code || e?.message})`.slice(0, 200) }); }
    }
    const back = new Set(restored); // both kinds of line ends in one file: Git knows only one. Named, unless the file did come back as it was
    for (const rel of mixedPaths || []) if (back.has(rel) && (await eolKindOf(path.join(rootAbs, rel))) !== "mixed") kept.push({ path: rel, reason: "line_endings" });
  }
  if (dropNewLinks && Number.isFinite(beganAt)) {
    const before = entries.map((e) => foldCase(e.path)); const asked = new Set();
    for (const rel of remove) {
      const link = obstacleOn(rootAbs, rootReal, rel)?.path;
      if (!link || asked.has(link)) continue;
      asked.add(link);
      const key = foldCase(link); const at = path.join(rootAbs, link); const st = lstatOf(at);
      if (!st?.isSymbolicLink() || !(Number(st.birthtimeMs) >= beganAt) || before.some((p) => p === key || p.startsWith(`${key}/`))) continue;
      try { removeLink(at); removed.push(link); } catch (e) { failed.push({ path: link, error: `the folder link could not be removed (${e?.code || e?.message})` }); }
    }
  }
  const twins = new Map(); // the turn only changed the letter case: both names are one file on this disk
  for (const f of all) if (f.status !== "A") twins.set(f.path.toLowerCase(), f.path);
  for (const rel of remove) {
    const abs = path.resolve(rootAbs, rel);
    if (!contained(rel)) { skip(rel); continue; } // behind a symlink / junction
    const twin = twins.get(rel.toLowerCase());
    if (twin && twin !== rel && sameFile(lstatOf(abs), lstatOf(path.resolve(rootAbs, twin)))) {
      if (failed.some((f) => f.path === twin)) { failed.push({ path: rel, error: `this is the same file as ${twin}, which could not be restored` }); continue; }
      try { spellAsBefore(rootAbs, rel, twin); } catch (e) { failed.push({ path: rel, error: `the old spelling could not be restored (${e?.code || e?.message})` }); }
      continue;
    }
    if (ignored.has(rel)) { if (lstatOf(abs)) kept.push({ path: rel, reason: "ignored_before" }); continue; }
    if (unsure) { if (lstatOf(abs)) failed.push({ path: rel, error: `not deleted: the ignore rules from before this turn could not be checked (${unsure})`.slice(0, 200) }); continue; }
    if (unproven(rel)) { kept.push({ path: rel, reason: "ignored_unknown" }); continue; }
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

/**
 * What a record keeps for a later Undo: when the turn began, the line ends of the changed files, which of the new files Git ignored before the turn, and
 * which folders are not in the trees. eol = eolFilesOf(), ignored = ignoredNow(), both from before the turn.
 */
export const checkpointFacts = ({ beganAt = null, eol = null, ignored = null, files = [], omitted = [] }) => {
  const changed = (set) => files.filter((f) => f.status !== "A" && set.has(f.path)).map((f) => f.path);
  const covered = ignored?.paths.length ? files.filter((f) => f.status === "A").map((f) => f.path).filter(coveredBy(ignored.paths)) : [];
  const mixed = eol?.mixed ? changed(eol.mixed) : [];
  return {
    ...(Number.isFinite(beganAt) ? { beganAt } : {}),
    ...(eol?.lf ? { lfPaths: changed(eol.lf) } : {}),
    ...(eol?.crlf ? { crlfPaths: changed(eol.crlf) } : {}),
    ...(mixed.length ? { mixedPaths: mixed } : {}),
    ...(covered.length ? { ignoredAtStart: covered } : {}),
    ...(ignored?.over ? { ignoredOver: true } : {}),
    ...(omitted.length ? { omitted: [...new Set(omitted)].slice(0, 100) } : {}), // at most 50 of each of the two checkpoints
  };
};

/**
 * Service used by the orchestrator: begin(dir) snapshots before a writable turn, end(begin) snapshots after it and
 * returns the checkpoint record (or null when nothing changed / not a git project). Never throws.
 */
export function createCheckpointService() {
  return {
    async begin(dir) {
      try {
        const beganAt = Date.now(); const s = await checkpointTree(dir);
        if (!s.ok) return null;
        const [eol, ignored] = await Promise.all([eolFilesOf(s.root), ignoredNow(s.root)]);
        return { root: s.root, beforeTree: s.tree, at: Date.now(), beganAt, omitted: s.omitted, eol, ignored };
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
          ...checkpointFacts({ beganAt: begun.beganAt, eol: begun.eol, ignored: begun.ignored, files, omitted: [...(begun.omitted || []), ...s.omitted] }),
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
