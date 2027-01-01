// v2.12.2 (HST-17): the one file check in front of every isolated worktree and every merge.
//
// A worktree starts from a commit, so a file that is not in Git yet is missing in it. This module lists those files, saves the ones
// the user ticks as a local commit (never pushed), and holds the open cards until the user answers. git_worktrees.mjs asks it right
// before `git worktree add`, so no caller can start an isolated bee without a clean project or the user's answer to that exact list.
//
// Does NOT own: worktrees and merging (git_worktrees.mjs), or what happens after an answer (studio.mjs, orchestrator.mjs).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, gitEnv, headCommit, repoRoot } from "./checkpoints.mjs";
import { MANAGED_DIR } from "./internal_dirs.mjs";
import { PRIVATE_KEY, SECRET_TEXT, isSourceCode, secretName, secretText } from "./secret_patterns.mjs";
import { spawnHidden } from "./subprocess.mjs";

export const FILE_CHOICES = Object.freeze(["save", "folder", "without", "cancel"]);
export const FILES_CODE = "uncommitted_files";
/** Files above this size start unticked. */
export const BIG_FILE_BYTES = 50 * 1024 * 1024;
/** v1.1.6 (HST-34): GitHub refuses a push with a larger file anywhere in its history, so the app never saves or merges one. Git LFS files are small in Git itself. */
export const GITHUB_MAX_FILE_BYTES = 100 * 1024 * 1024;
export const TOO_LARGE_CODE = "file_too_large";
/** More files than this are not offered for saving: that is a project without a .gitignore, not a few forgotten files. */
export const MAX_CHECK_FILES = 2000;
export const FILE_ANSWER_WAIT_MS = 30 * 60_000;
/** The waits between the tries to bring the staged list up to date after a save (about 3 seconds in all). */
export const REFRESH_WAITS_MS = Object.freeze([150, 400, 900, 1600]);
const NOTE_PATHS = 100;
const COMMIT_TIMEOUT_MS = 5 * 60_000;
const ADD_TIMEOUT_MS = 10 * 60_000;
const CHUNK = 1024 * 1024;
const OVERLAP = 4096;

const fail = (msg, status = 409, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
const errText = (r, fallback) => String(r?.stderr || r?.stdout || r?.error || fallback).trim().slice(0, 600);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ==== One lock per project folder — a save and a merge both move the checked-out branch, so they never overlap ====
const rootKey = (root) => (process.platform === "win32" ? path.resolve(root).toLowerCase() : path.resolve(root));
const locks = new Map(); // project root -> the end of its waiting line
/** Run fn alone for this project root, in order of arrival. Always released, also when fn throws. Not reentrant: fn never asks for the same root again. */
export async function withProjectLock(root, fn) {
  const key = rootKey(root);
  const mine = (locks.get(key) || Promise.resolve()).then(() => fn());
  const end = mine.then(() => {}, () => {});
  locks.set(key, end);
  try { return await mine; } finally { if (locks.get(key) === end) locks.delete(key); }
}

// ==== Secrets — a file that matches is never saved to Git by the app, whatever the user or a client asks for ====
export { SECRET_TEXT, isSourceCode, secretName, secretText }; // server/secret_patterns.mjs: the one list
const scanned = new Map(); // file|size|mtime -> true (looks like a secret) | false
const scanKey = (file, st) => `${file}|${st.size}|${st.mtimeMs}`;
/**
 * utf8 | utf16le | utf16be, or null for a binary file. Without a mark, UTF-16 shows in its zero bytes: many, and (nearly) all on the same side
 * of each pair. v1.1.10: a few zero bytes in a text that is otherwise clean are damage, and the text is still a text.
 */
export function textEncoding(head) {
  if (head[0] === 0xff && head[1] === 0xfe) return "utf16le";
  if (head[0] === 0xfe && head[1] === 0xff) return "utf16be";
  const zeros = [0, 0];
  for (let i = 0; i < Math.min(head.length, 8192); i++) if (!head[i]) zeros[i % 2]++;
  if (!zeros[0] && !zeros[1]) return "utf8";
  const n = Math.min(head.length, 8192);
  const many = Math.max(zeros[0], zeros[1]) >= n / 20; // one in ten pairs
  if (many && zeros[1] > zeros[0] * 20 && (zeros[1] > 1 || n <= 4)) return "utf16le";
  if (many && zeros[0] > zeros[1] * 20 && (zeros[0] > 1 || n <= 4)) return "utf16be";
  let odd = 0;
  for (let i = 0; i < n; i++) if (head[i] && (head[i] < 9 || (head[i] > 13 && head[i] < 32 && head[i] !== 27) || head[i] === 127)) odd++;
  return zeros[0] + zeros[1] <= Math.max(2, n / 20) && odd <= n / 100 ? "utf8" : null;
}
/**
 * Looks for tokens in a file that arrives in pieces of any size. add(piece) and end() answer true once something was found. A binary
 * file holds no readable text, but a private key inside one has the same first line, so that line is looked for in every file.
 */
function secretScanner(name) {
  const code = isSourceCode(name);
  let enc; let waiting = []; let size = 0; let tail = ""; let tailPlain = ""; let marked = false; let hit = false;
  const look = (part) => {
    if (enc === undefined) { enc = textEncoding(part); marked = (part[0] === 0xff && part[1] === 0xfe) || (part[0] === 0xfe && part[1] === 0xff); }
    // v1.1.10: UTF-16 without a mark is a guess, so its bytes are read as plain text too, without the zeros
    const plain = enc?.startsWith("utf16") && !marked ? tailPlain + part.toString("latin1").replaceAll("\0", "") : "";
    if (enc === "utf16be") part.subarray(0, part.length & ~1).swap16();
    const text = tail + (enc ? (enc === "utf8" ? part.toString("utf8").replaceAll("\0", "") : part.toString("utf16le")) : part.toString("latin1").replaceAll("\0", ""));
    hit ||= enc ? secretText(text, { code }) || (plain !== "" && secretText(plain, { code })) : PRIVATE_KEY.test(text);
    tailPlain = plain.slice(-OVERLAP);
    tail = text.slice(-OVERLAP);
  };
  const flush = (keep) => { // whole pairs of bytes only, so a UTF-16 sign is never cut in half
    const all = Buffer.concat(waiting); const n = keep ? all.length & ~1 : all.length;
    waiting = n < all.length ? [all.subarray(n)] : []; size = all.length - n;
    if (n) look(Buffer.from(all.subarray(0, n)));
  };
  return {
    add(piece) { if (!hit && piece.length) { waiting.push(piece); size += piece.length; if (size >= CHUNK) flush(true); } return hit; },
    end() { if (!hit) flush(false); return hit; },
  };
}
/** Read a whole file and look for tokens. */
async function holdsSecret(file, st) {
  const key = scanKey(file, st);
  if (scanned.has(key)) return scanned.get(key);
  const scan = secretScanner(file);
  let hit = false;
  const fh = await fs.promises.open(file, "r");
  try {
    const buf = Buffer.alloc(CHUNK);
    for (let pos = 0; !hit;) {
      const { bytesRead } = await fh.read(buf, 0, CHUNK, pos);
      if (!bytesRead) break;
      hit = scan.add(Buffer.from(buf.subarray(0, bytesRead)));
      pos += bytesRead;
    }
    hit = scan.end();
  } finally { await fh.close(); }
  if (scanned.size > 20_000) scanned.clear();
  scanned.set(key, hit);
  return hit;
}

/**
 * What Git itself holds for these files, read back from its own store: exactly the bytes that a commit would take, whatever size or
 * time the file on disk has now. entries: [{ path, blob }]. -> the first path that holds a secret, or null.
 */
function blobWithSecret(root, entries) {
  if (!entries.length) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const p = spawnHidden("git", ["--no-optional-locks", "cat-file", "--batch"], { cwd: root, env: gitEnv(), stdio: ["pipe", "pipe", "ignore"] });
    let at = 0; let left = -1; let scan = null; let head = Buffer.alloc(0); let over = false; // left: bytes of the current file, -1 = its first line comes next
    const done = (error, hit = null) => { if (over) return; over = true; clearTimeout(timer); p.kill(); if (error) reject(fail(`Nothing was saved: ${error}`)); else resolve(hit); };
    const timer = setTimeout(() => done("the files could not be checked in time."), ADD_TIMEOUT_MS);
    p.on("error", () => done("Git could not read the files back."));
    p.on("close", () => done("Git could not read all files back."));
    p.stdin.on("error", () => {});
    p.stdout.on("data", (data) => {
      let d = data;
      while (d.length && !over) {
        if (left < 0) {
          const nl = d.indexOf(10);
          head = Buffer.concat([head, nl < 0 ? d : d.subarray(0, nl)]);
          if (nl < 0) return;
          const m = /^([0-9a-f]+) blob (\d+)$/.exec(head.toString("latin1"));
          if (!m || m[1] !== entries[at].blob) return done("Git could not read the files back.");
          head = Buffer.alloc(0); left = Number(m[2]) + 1; scan = secretScanner(entries[at].path); d = d.subarray(nl + 1);
          continue;
        }
        const n = Math.min(left, d.length); left -= n; // the last byte is the line end Git adds
        if (scan.add(Buffer.from(d.subarray(0, left ? n : n - 1))) || (!left && scan.end())) return done(null, entries[at].path);
        d = d.subarray(n);
        if (!left) { left = -1; at++; if (at === entries.length) return done(null); }
      }
    });
    p.stdin.end(`${entries.map((e) => e.blob).join("\n")}\n`);
  });
}

// ==== HST-34: files GitHub refuses ====
/** The answer of "git cat-file --batch-check" as a Map id -> { type, size }. Throws when Git failed, or did not answer for every id. */
export function readSizes(out, code, want) {
  if (code !== 0) throw fail("Git stopped with an error while it told the file sizes", 500);
  const sizes = new Map(String(out).split(/\r?\n/).map((l) => /^([0-9a-f]+) ([a-z]+) (\d+)$/.exec(l)).filter(Boolean).map((m) => [m[1], { type: m[2], size: Number(m[3]) }]));
  if (!want.every((id) => sizes.has(id))) throw fail("Git did not tell the size of every file", 500);
  return sizes;
}
/** Sizes as Git stores them, asked in one call. ids: object ids. -> Map id -> { type, size }. Throws when Git does not answer for every id. */
export function objectSizes(root, ids) {
  const want = [...new Set(ids)];
  if (!want.length) return Promise.resolve(new Map());
  return new Promise((resolve, reject) => {
    const p = spawnHidden("git", ["--no-optional-locks", "cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], { cwd: root, env: gitEnv(), stdio: ["pipe", "pipe", "ignore"] });
    let out = ""; let over = false;
    const done = (error, sizes) => { if (over) return; over = true; clearTimeout(timer); p.kill(); if (error) reject(fail(error, 500)); else resolve(sizes); };
    const timer = setTimeout(() => done("the file sizes could not be read from Git in time"), ADD_TIMEOUT_MS);
    p.on("error", () => done("the file sizes could not be read from Git"));
    p.on("close", (code) => { try { done(null, readSizes(out, code, want)); } catch (e) { done(e.message); } });
    p.stdin.on("error", () => {});
    p.stdout.setEncoding("latin1");
    p.stdout.on("data", (d) => { out += d; });
    p.stdin.end(`${want.join("\n")}\n`);
  });
}
/** What Git LFS leaves in Git in place of a file: its three lines, and optional ext- lines. */
const LFS_POINTER = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\n(?:ext-\d-[^\n]+\n)*oid sha256:[0-9a-f]{64}\nsize \d+\n$/;
/**
 * HST-34: what is staged (cwd, env: which index), looked at right before a commit. GitHub refuses a blob over 100 MB, whatever is set up for Git
 * LFS: a filter that hands the file on as it is keeps nothing. A file over 100 MB on the disk that is marked for LFS must have become a real pointer,
 * so a broken filter never saves half a file. entries: [{ path, blob }], paths from the top of the repository. -> [{ path, size }]
 */
export async function heavyBlobs(root, entries) {
  const heavy = await tooLargeOf(root, entries); const named = new Set(heavy.map((f) => f.path));
  for (const e of entries) {
    if (named.has(e.path)) continue;
    let size = 0;
    try { const st = await fs.promises.lstat(path.join(root, e.path)); size = st.isFile() ? st.size : 0; } catch { /* gone from the disk: its blob counts */ }
    if (size <= GITHUB_MAX_FILE_BYTES || !(await markedLfs(root, e.path))) continue;
    const stored = (await objectSizes(root, [e.blob])).get(e.blob).size;
    const text = stored <= 1024 ? await git(["cat-file", "blob", e.blob], { cwd: root }) : null;
    if (!text?.ok || !LFS_POINTER.test(text.stdout)) heavy.push({ path: e.path, size });
  }
  return heavy;
}
/** The same for everything that is staged in this folder's own index. Throws when Git's answer cannot be read, so nothing is committed unseen. */
export async function heavyStaged(cwd) {
  const raw = await git(["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", "--"], { cwd });
  if (!raw.ok) throw fail(errText(raw, "the prepared files could not be read"), 500);
  const rec = raw.stdout.split("\0"); const blobs = [];
  for (let i = 0; i + 1 < rec.length; i += 2) {
    const m = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) ([A-Z])/.exec(rec[i]);
    if (!m) throw fail("the prepared files could not be read", 500);
    if (m[3] !== "D" && m[3] !== "U" && m[1] !== "160000") blobs.push({ path: rec[i + 1], blob: m[2] }); // U: an open conflict, Git itself commits nothing then
  }
  return heavyBlobs(cwd, blobs);
}
/** entries: [{ path, blob }] -> [{ path, size }] of the ones GitHub refuses, each path once. */
export async function tooLargeOf(root, entries) {
  const sizes = await objectSizes(root, entries.map((e) => e.blob));
  const found = new Map();
  for (const e of entries) { const o = sizes.get(e.blob); if (o.type === "blob" && o.size > GITHUB_MAX_FILE_BYTES) found.set(e.path, Math.max(o.size, found.get(e.path) || 0)); }
  return [...found].map(([path, size]) => ({ path, size }));
}
const TOO_LARGE = "Larger than 100 MB. GitHub refuses it, so it is not saved. Use Git LFS for it, or add it to .gitignore.";
const markedLfs = async (root, file) => { const r = await git(["check-attr", "-z", "filter", "--", file], { cwd: root }); return r.ok && r.stdout.split("\0")[2] === "lfs"; };
/**
 * Does this path look like it goes through Git LFS? A line in .gitattributes alone does nothing: the filter must be set up, and the program must be
 * there. Only good for the list on the card: whether the filter does its work is seen in what it staged (heavyBlobs()).
 */
async function inLfs(root, file) {
  if (!(await markedLfs(root, file))) return false;
  const set = async (key) => { const c = await git(["config", "--get", `filter.lfs.${key}`], { cwd: root }); return c.ok && Boolean(c.stdout.trim()); };
  return ((await set("clean")) || (await set("process"))) && (await git(["lfs", "version"], { cwd: root })).ok;
}

// ==== The list — what the project folder holds that its last commit does not ====
/** Parse `git status --porcelain=v2 -z --no-renames`. Ignored files are never asked for, so they can never be offered. */
export function parseStatus(out) {
  const byPath = new Map();
  for (const rec of String(out || "").split("\0")) {
    const kind = rec[0];
    if (kind === "?") {
      const p = rec.slice(2);
      const had = byPath.get(p);
      byPath.set(p, had ? { ...had, partial: true } : { path: p, state: "new", staged: false });
      continue;
    }
    const m = kind === "1" ? /^1 (..) (\S+) (?:\S+ ){5}([\s\S]+)$/.exec(rec) : kind === "u" ? /^u (..) (\S+) (?:\S+ ){7}([\s\S]+)$/.exec(rec) : null;
    if (!m) continue;
    const [, xy, sub, p] = m;
    const state = kind === "u" ? "changed" : xy[1] === "D" || (xy[0] === "D" && xy[1] === ".") ? "deleted" : xy[0] === "A" || xy[1] === "A" ? "new" : "changed";
    byPath.set(p, { path: p, state, staged: xy[0] !== ".", ...(kind === "u" ? { conflict: true } : {}), ...(xy[0] !== "." && xy[1] !== "." ? { partial: true } : {}), ...(sub[0] === "S" ? { repo: true } : {}) });
  }
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
}
const sha = (parts) => crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
/**
 * at: { root, ref, head }. An approval is good for one repository, branch, commit and list, with what is staged in it.
 * filesKey is the list alone, on this branch: a recorded answer about these files stays good when a finished bee was merged meanwhile.
 */
const keysOf = (files, { root, ref, head }) => ({
  fingerprint: sha([rootKey(root), ref || "", head || "", files.map((f) => [f.path, f.state, Boolean(f.staged), Boolean(f.partial), Boolean(f.conflict)])]),
  filesKey: sha([rootKey(root), ref || "", files.map((f) => [f.path, f.state])]),
});

/** Why nothing can be committed right now, in words for the card. null = it can. */
async function saveProblem(root, files) {
  const dirR = await git(["rev-parse", "--absolute-git-dir"], { cwd: root });
  if (!dirR.ok) return "Git could not be asked about this project.";
  const at = (n) => fs.existsSync(path.join(dirR.stdout.trim(), n));
  if (at("rebase-merge") || at("rebase-apply")) return "A rebase is in progress. Finish or abort it first.";
  if (at("MERGE_HEAD") || files.some((f) => f.conflict)) return "A merge is in progress. Finish or abort it first.";
  if (at("CHERRY_PICK_HEAD") || at("REVERT_HEAD")) return "A cherry-pick or revert is in progress. Finish or abort it first.";
  if (at("index.lock")) return "Another Git program is working in this project right now.";
  if (!(await git(["symbolic-ref", "--quiet", "HEAD"], { cwd: root })).ok) return "No branch is checked out (detached HEAD), so a commit could get lost.";
  if (files.length > MAX_CHECK_FILES) return `${files.length} files are too many to save here. Commit them yourself, or add a .gitignore.`;
  return null;
}

/** A project without any commit: there is nothing an isolated copy could start from, whatever the user answers. */
const NO_COMMIT = "This project has no commit yet, so Git has no saved version that an isolated copy could start from. Make the first commit yourself, then try again.";

// ---- saves whose files Git still lists as staged changes, because the staged list could not be brought up to date
const lateAt = new Map(); // project root -> [{ before, commit, paths: Set }]
// "..." means the same in cmd, PowerShell and sh, as long as nothing in it is special in one of them. Everything else goes in '...'.
const shellWord = (w) => (!/[$`"\\!%\u201c-\u201e]/.test(w) ? `"${w}"` : `'${process.platform === "win32" ? w.replace(/['\u2018-\u201b]/g, "$&$&") : w.replace(/'/g, "'\\''")}'`);
/** The words and the exact command for the user. It touches the staged list only, and only these paths: other staged work and the files stay. */
export function lateWarning(root, commit, paths) {
  const lines = chunked(paths, 6000).map((c) => `git -C ${shellWord(process.platform === "win32" ? root.replaceAll("\\", "/") : root)} --literal-pathspecs reset -q -- ${c.map(shellWord).join(" ")}`);
  return `Your files were saved as ${commit.slice(0, 10)}, but Git's staged list is out of date: another program was using it. Nothing is lost. Close other Git programs and run this in a terminal. It refreshes only the saved files and keeps everything else you staged:\n${lines.join("\n")}`;
}
/** Run fn(env) with an index of its own, so the user's staged list is not touched. */
async function withIndex(fn) {
  const tmp = path.join(os.tmpdir(), `hmd-save-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  try { return await fn({ GIT_INDEX_FILE: tmp }); } finally { for (const f of [tmp, `${tmp}.lock`]) { try { fs.rmSync(f, { force: true }); } catch { /* best effort */ } } }
}
/** Of these paths: the ones whose file on disk is not what the last commit holds. */
const editedSince = (root, paths) => withIndex(async (env) => {
  if (!(await git(["read-tree", "HEAD"], { cwd: root, env })).ok) return new Set(paths);
  const out = new Set();
  for (const c of chunked(paths)) {
    const d = await git(["--literal-pathspecs", "diff", "--name-only", "-z", "--no-renames", "--", ...c], { cwd: root, env });
    for (const p of d.ok ? d.stdout.split("\0").filter(Boolean) : c) out.add(p);
  }
  return out;
});
/** Which of the listed files are only there because of such a save. Settled ones are forgotten. -> Map(path -> { commit, edited }) */
async function lateFiles(root, files) {
  const out = new Map();
  const had = lateAt.get(rootKey(root));
  if (!had) return out;
  const both = new Set(files.filter((f) => f.partial).map((f) => f.path));
  const still = [];
  for (const b of had) {
    const d = await git(["diff", "--cached", "--name-only", "-z", "--no-renames", b.before, "--"], { cwd: root });
    if (!d.ok) { still.push(b); continue; }
    const staged = new Set(d.stdout.split("\0")); // the user staged something here since: that is their work, not a leftover
    const paths = new Set([...b.paths].filter((p) => both.has(p) && !staged.has(p)));
    if (!paths.size) continue;
    const edited = await editedSince(root, [...paths]);
    for (const p of paths) out.set(p, { commit: b.commit, edited: edited.has(p) });
    still.push({ ...b, paths });
  }
  if (still.length) lateAt.set(rootKey(root), still); else lateAt.delete(rootKey(root));
  return out;
}

const lockReason = (f) => (f.folder ? "There is a folder with this name now. Commit this change yourself." : f.conflict ? "This file has an open merge conflict." : f.repo || f.path.endsWith("/") ? "This is a Git project of its own." : f.late ? `${f.late.edited ? "Changed again after it was" : "Already"} saved as ${f.late.commit.slice(0, 10)}. Git's staged list is out of date.` : f.partial ? "You staged only a part of this file. Commit it yourself." : null);
/**
 * -> { root, branch, ref, head, files, total, fingerprint, filesKey, saveBlocked, startBlocked, notice } or null when the folder is no Git project.
 * startBlocked: why no isolated copy is possible at all (no commit yet). notice: a save whose files Git still lists as staged changes.
 * file: { path, state: new|changed|deleted, staged, size, big, secret, locked, reason, ticked }. scan: false only lists paths.
 */
export async function listUncommitted(projectPath, { ownFiles = [], scan = true } = {}) {
  const root = await repoRoot(projectPath);
  if (!root) return null;
  const r = await git(["status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=all"], { cwd: root });
  if (!r.ok) throw fail(errText(r, "git status failed"), 500);
  let mine = new Set();
  if (ownFiles.length) {
    const pre = await git(["rev-parse", "--show-prefix"], { cwd: projectPath });
    if (!pre.ok) throw fail(errText(pre, "git rev-parse failed"), 500);
    mine = new Set(ownFiles.map((f) => pre.stdout.replace(/\r?\n$/, "") + f));
  }
  const ours = (f) => f.state === "new" && !f.staged && f.path.split("/").some((d) => d.toLowerCase() === MANAGED_DIR); // WRK-44: our own checkouts, also when the exclude line is gone
  const all = parseStatus(r.stdout).filter((f) => !mine.has(f.path) && !ours(f)); // and unchanged copies the server wrote itself (docs/production)
  const told = (word) => r.stdout.split("\0").find((l) => l.startsWith(`# branch.${word} `))?.slice(`# branch.${word} `.length) || null; // from the same answer as the files
  const startBlocked = told("oid") === "(initial)" ? NO_COMMIT : null;
  const on = { ref: told("head") && told("head") !== "(detached)" ? `refs/heads/${told("head")}` : null, head: startBlocked ? null : told("oid") };
  const base = { root, ...on, total: all.length, ...keysOf(all, { root, ...on }), startBlocked };
  const late = await lateFiles(root, all);
  const known = all.map((f) => (late.has(f.path) ? { ...f, late: late.get(f.path) } : f));
  if (!scan) return { ...base, files: known };
  const files = known.slice(0, MAX_CHECK_FILES);
  let next = 0;
  const worker = async () => { while (next < files.length) { const i = next++; files[i] = await describe(root, files[i]); } };
  await Promise.all(Array.from({ length: 8 }, worker));
  const br = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root });
  return { ...base, branch: br.ok ? br.stdout.trim() : null, files, saveBlocked: startBlocked || (await saveProblem(root, all)), notice: late.size ? lateWarning(root, [...late.values()].at(-1).commit, [...late.keys()]) : null };
}
async function describe(root, f, { full = false } = {}) {
  let st = null;
  try { st = await fs.promises.lstat(path.join(root, f.path)); } catch { /* deleted */ }
  const size = st?.isFile() ? st.size : 0;
  const big = size > BIG_FILE_BYTES;
  let secret = secretName(f.path) || (big && scanned.get(scanKey(path.join(root, f.path), st)) === true); // a big file is read when it is saved; what was found then stays known
  const tooLarge = !secret && size > GITHUB_MAX_FILE_BYTES && !(await inLfs(root, f.path));
  let unread = false;
  if (!secret && !tooLarge && st?.isFile() && (full || !big)) { try { secret = await holdsSecret(path.join(root, f.path), st); } catch { unread = true; } }
  const reason = secret ? "This looks like a password or key, so it is never saved to Git." : lockReason({ ...f, folder: st?.isDirectory() && !f.repo && !f.path.endsWith("/") }) || (tooLarge ? TOO_LARGE : unread ? "This file cannot be read right now." : null);
  return { path: f.path, state: f.state, staged: f.staged, size, big, secret, locked: Boolean(reason), reason: reason || (big ? (size > GITHUB_MAX_FILE_BYTES ? "Large file, kept in Git LFS. Tick it yourself if you want it saved." : "Larger than 50 MB. GitHub refuses files over 100 MB. Tick it yourself if you want it saved.") : f.staged ? "You already staged this file yourself." : null), ticked: !reason && !big && !f.staged, mtimeMs: st?.mtimeMs ?? null, late: f.late, partial: Boolean(f.partial), conflict: Boolean(f.conflict), repo: Boolean(f.repo) };
}
/** What leaves the server: no internal fields. */
export const checkView = (c) => ({ branch: c.branch, total: c.total, fingerprint: c.fingerprint, saveBlocked: c.saveBlocked, startBlocked: c.startBlocked || null, notice: c.notice || null, files: c.files.map(({ mtimeMs, late, partial, conflict, repo, ...f }) => f) });
/** What an isolated copy would not have. A saved file is in the commit, also while Git still lists it. */
export const missingOf = (list) => list.files.filter((f) => !f.late || f.late.edited).slice(0, MAX_CHECK_FILES).map((f) => ({ path: f.path, state: f.state }));
/** HST-17: may work start with this list? Only when it is empty, or the user's recorded answer was about exactly this list. */
export const coversFiles = (choice, list) => !list.total || (["save", "without"].includes(choice?.choice) && (choice.fingerprint === list.fingerprint || Boolean(choice.filesKey) && choice.filesKey === list.filesKey));

/** The part of a brief that names what is not in a bee's copy. "" = nothing is missing. */
export function missingFilesNote(missing) {
  if (!missing?.length) return "";
  const what = { new: "not in your copy at all", changed: "your copy is an older version", deleted: "deleted by the user, still in your copy" };
  return ["## Files your copy does not have", "The user started this work without these files, because they are not saved in Git yet. Do not recreate or guess them. If you need one, say so in your answer.",
    ...missing.slice(0, NOTE_PATHS).map((f) => `- ${f.path} (${what[f.state] || what.new})`), ...(missing.length > NOTE_PATHS ? [`- and ${missing.length - NOTE_PATHS} more`] : [])].join("\n");
}

// ==== Saving — a local commit of the ticked files only ====
const chunked = (paths, max = 20_000) => {
  const out = [[]];
  let n = 0;
  for (const p of paths) {
    if (n && n + p.length > max) { out.push([]); n = 0; }
    out.at(-1).push(p);
    n += p.length + 3;
  }
  return out;
};
const branchRef = async (root) => { const r = await git(["symbolic-ref", "--quiet", "HEAD"], { cwd: root }); return r.ok ? r.stdout.trim() || null : null; };
const MOVED = "Nothing was saved: another commit was made, or the branch was switched, at the same moment. Check the new list.";
/** The commit this `git commit` made, or null. Git names it itself: a hook or another program may have moved HEAD in the meantime. */
async function madeCommit(root, c, start, subject) {
  const id = c.ok ? /^\[[^\n]* ([0-9a-f]{40})\] /m.exec(c.stdout)?.[1] : null;
  if (id) {
    const full = await git(["rev-parse", "--verify", "--quiet", `${id}^{commit}`], { cwd: root });
    if (full.ok) return full.stdout.trim();
  }
  const [sha, parents, said] = (await git(["log", "-1", "--format=%H%n%P%n%s"], { cwd: root })).stdout.split("\n"); // e.g. stopped by the time limit after the commit was made
  return parents === start && said === subject ? sha : null;
}
/** Bring the staged list up to date for the saved paths only. -> the paths that are still old after a few short waits. */
async function refreshStaged(root, chunks, waits) {
  let left = chunks;
  for (let i = 0; ; i++) {
    const old = [];
    for (const c of left) if (!(await git(["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...c], { cwd: root })).ok) old.push(c);
    left = old;
    if (!left.length || i >= waits.length) return left.flat();
    await sleep(waits[i]);
  }
}
/**
 * Commit exactly `paths` on the checked-out branch. Built in an index of its own, so what the user staged is neither committed nor
 * changed. The project's own hooks run; when one refuses, the branch, the staged work and the files are as they were. The index starts
 * from the commit read first, so a commit of somebody else in between is noticed before and after: the save is then taken back.
 * -> { commit, left, fingerprint, filesKey, warning? }: the files that were not ticked, and the list they make. warning: saved, but the staged list is
 * out of date. Throws { code: "list_changed" } when the folder or the branch is not the one the user saw.
 */
export async function saveTicked(projectPath, o) {
  const { paths } = o;
  if (!Array.isArray(paths) || !paths.length || paths.length > MAX_CHECK_FILES || paths.some((p) => typeof p !== "string")) throw fail("Tick at least one file.", 400);
  const root = await repoRoot(projectPath);
  if (!root) throw fail("not a git repository", 400);
  return withProjectLock(root, () => saveLocked(projectPath, root, o));
}
async function saveLocked(projectPath, root, { paths, fingerprint, message, ownFiles = [], identity = async () => ({ args: [], env: {} }), refreshWaits = REFRESH_WAITS_MS }) {
  const ref = await branchRef(root);
  const before = await headCommit(root);
  const list = await listUncommitted(projectPath, { ownFiles });
  if (!list) throw fail("not a git repository", 400);
  if (list.fingerprint !== fingerprint) throw fail("The files changed since this list was made. Check the new list.", 409, { code: "list_changed" });
  if (list.saveBlocked) throw fail(list.saveBlocked, 409, { code: "save_blocked" });
  if (list.ref !== ref || list.head !== before) throw fail(MOVED, 409, { code: "list_changed" });
  const known = new Map(list.files.map((f) => [f.path, f]));
  const locked = (p, f) => [`${p} cannot be saved: ${f.reason}`, 409, { code: "file_locked" }];
  const want = [...new Set(paths)];
  const picked = [];
  for (const p of want) {
    if (!known.has(p)) throw fail("The files changed since this list was made. Check the new list.", 409, { code: "list_changed" });
    if (known.get(p).locked) throw fail(...locked(p, known.get(p))); // what is locked stays locked, whatever a second look would say
    const f = known.get(p).big ? await describe(root, known.get(p), { full: true }) : known.get(p); // a big file is read completely now
    if (f.locked) throw fail(...locked(p, f));
    picked.push(f);
  }
  const unmoved = async () => (await branchRef(root)) === ref && (await headCommit(root)) === before;
  const chunks = chunked(want);
  const subject = String(message || "Save project files").slice(0, 500);
  return withIndex(async ({ GIT_INDEX_FILE: tmp }) => {
    const env = { GIT_INDEX_FILE: tmp, GIT_LITERAL_PATHSPECS: "1" };
    if (!ref || !before) throw fail(MOVED, 409, { code: "list_changed" });
    const rt = await git(["read-tree", before], { cwd: root, env });
    if (!rt.ok) throw fail(errText(rt, "git read-tree failed"), 500);
    for (const c of chunks) {
      const a = await git(["add", "-A", "--", ...c], { cwd: root, env, timeout: ADD_TIMEOUT_MS });
      if (!a.ok) throw fail(`Nothing was saved. Git could not add the files: ${errText(a, "git add failed")}`);
    }
    // what was approved is what gets committed: the prepared list may hold nothing else, and its contents are read back from Git
    const raw = await git(["diff", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", before, "--"], { cwd: root, env });
    if (!raw.ok) throw fail(`Nothing was saved: ${errText(raw, "the prepared files could not be read")}`);
    const rec = raw.stdout.split("\0"); const ticked = new Set(want); const blobs = [];
    for (let i = 0; i + 1 < rec.length; i += 2) {
      const m = /^:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) ([A-Z])/.exec(rec[i]);
      if (!m || !ticked.has(rec[i + 1])) throw fail(`Nothing was saved: Git would also save ${rec[i + 1]}, and you did not tick it. Commit these files yourself.`, 409, { code: "list_changed" });
      if (m[1] === "160000") throw fail(...locked(rec[i + 1], { reason: "This is a Git project of its own." }));
      if (m[3] !== "D") blobs.push({ path: rec[i + 1], blob: m[2] });
    }
    const [heavy] = await heavyBlobs(root, blobs); // HST-34: what Git holds counts, e.g. when the filter of Git LFS is set up but does nothing
    if (heavy) throw fail(...locked(heavy.path, { reason: TOO_LARGE }));
    const leak = await blobWithSecret(root, blobs);
    if (leak) throw fail(...locked(leak, { reason: "This looks like a password or key, so it is never saved to Git." }));
    for (const f of picked) { // and nothing changed on disk since the user looked
      let st = null;
      try { st = await fs.promises.lstat(path.join(root, f.path)); } catch { /* deleted */ }
      if ((st?.mtimeMs ?? null) !== f.mtimeMs) throw fail(`Nothing was saved: ${f.path} changed just now. Try again.`, 409, { code: "list_changed" });
    }
    const id = await identity(root);
    if (!(await unmoved())) throw fail(MOVED, 409, { code: "list_changed" });
    const c = await git([...id.args, "-c", "core.abbrev=40", "commit", "-m", subject], { cwd: root, env: { ...id.env, GIT_INDEX_FILE: tmp }, timeout: COMMIT_TIMEOUT_MS });
    const made = await madeCommit(root, c, before, subject);
    if (!made) {
      if (!(await unmoved())) throw fail(MOVED, 409, { code: "list_changed" });
      const same = (await git(["diff", "--cached", "--quiet", before, "--"], { cwd: root, env: { GIT_INDEX_FILE: tmp } })).ok;
      throw fail(same ? "Nothing was saved: the ticked files are the same as in Git." : `Nothing was saved. The commit was refused: ${errText(c, "git commit failed")}`, 409, { code: "commit_failed" });
    }
    const [, ...parents] = (await git(["rev-list", "--parents", "-n", "1", made], { cwd: root })).stdout.trim().split(/\s+/);
    if (parents.length !== 1 || parents[0] !== before || !(await git(["merge-base", "--is-ancestor", made, ref], { cwd: root })).ok) {
      // It landed on a commit it does not know, so it would undo that one. Compare-and-swap: a still newer commit is never lost.
      let back = false;
      for (const r of new Set([(await branchRef(root)) || "HEAD", ref])) if (!back && parents[0]) back = (await git(["update-ref", r, parents[0], made], { cwd: root })).ok;
      throw fail(back ? MOVED : `Another commit was made at the same moment, and there is already a newer one on top of the save, so nothing was moved back. Look at commit ${made.slice(0, 10)}: it may undo changes of the commit before it.`, 409, { code: "list_changed" });
    }
    const old = await refreshStaged(root, chunks, refreshWaits); // everything else the user staged stays staged
    if (old.length) lateAt.set(rootKey(root), [...(lateAt.get(rootKey(root)) || []), { before, commit: made, paths: new Set(old) }]);
    const left = list.files.filter((f) => !want.includes(f.path));
    return { commit: made, left, ...keysOf(left, { root, ref, head: made }), ...(old.length ? { warning: lateWarning(root, made, old) } : {}) }; // a file a hook made meanwhile is not in it, so it is asked about again
  });
}

// ==== Open cards — asked once, answered once by the user ====
/**
 * The cards that wait in the chat. They live in memory only: after a restart nothing waits any more, and a paused job asks again.
 * worktrees: createWorktreeManager(); emit(type, data): "file_check" { checkId, projectId, threadId, kind, folder, total, writing, who, again }, the same as
 * "file_check_changed" when a bee starts or stops writing in that folder or another bee joins the card (refresh()), and "file_check_done" { ..., why? }.
 * An answer that arrived in time counts, also when carrying it out takes longer than the card waits.
 */
export function createFileChecks({ worktrees, emit = () => {}, waitMs = FILE_ANSWER_WAIT_MS }) {
  const open = new Map();
  const slim = (c) => ({ checkId: c.id, projectId: c.projectId, threadId: c.threadId, kind: c.kind, folder: c.folder, total: c.total, writing: Boolean(c.busy()), who: c.who(), again: c.again });
  const stateOf = (c) => JSON.stringify([Boolean(c.busy()), c.who()]);
  function settle(c, answer, why = null) {
    if (open.get(c.id) !== c) return;
    open.delete(c.id);
    clearTimeout(c.timer);
    c.signal?.removeEventListener("abort", c.onAbort);
    emit("file_check_done", { checkId: c.id, projectId: c.projectId, threadId: c.threadId, ...(why ? { why, who: c.who() } : {}) });
    c.resolve(answer);
  }
  /**
   * Show the card and wait. -> { choice: "save"|"without", fingerprint, missing } | { choice: "folder"|"cancel"|"timeout"|"stopped" }
   * kind: studio | bees. folder: may the work run in the project folder instead? busy(): a bee edits that folder right now.
   * who(): the names of the bees that wait. again: the list changed after an earlier answer. signal: aborted with "not_needed" when no bee needs a copy any more.
   */
  function ask({ projectId, projectPath, threadId = null, kind = "bees", folder = true, total = 0, busy = () => false, who = () => [], again = false, signal = null }) {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve({ choice: "stopped" });
      const c = { id: `fc_${crypto.randomBytes(8).toString("hex")}`, projectId, projectPath, threadId, kind, folder, total, busy, who, again, signal, resolve, answering: false };
      c.onAbort = () => settle(c, { choice: "stopped" }, signal.reason === "not_needed" ? "not_needed" : null);
      c.state = stateOf(c);
      c.timer = setTimeout(() => { if (c.answering) c.late = true; else settle(c, { choice: "timeout" }); }, waitMs);
      c.timer.unref?.();
      signal?.addEventListener("abort", c.onAbort, { once: true });
      open.set(c.id, c);
      emit("file_check", slim(c));
    });
  }
  /** Called when a writer started or finished, or a bee joined a card: every open card whose facts changed tells the page. No timer asks for it. */
  function refresh() {
    for (const c of open.values()) {
      const now = stateOf(c);
      if (now === c.state) continue;
      c.state = now;
      emit("file_check_changed", slim(c));
    }
  }
  const need = (id) => open.get(id) || (() => { throw fail("This card was already answered.", 404); })();
  const WRITING = "A bee is changing files in this folder right now.";
  /** Every list that leaves for the card says so while a bee writes there: the one it asks for, and the one a refusal carries. */
  const withWriter = (c, list) => { if (list && c.busy() && !list.saveBlocked) list.saveBlocked = WRITING; return list; };
  async function view(id) {
    const c = need(id);
    const list = withWriter(c, await worktrees.checkFiles(c.projectPath));
    return { ...slim(c), check: list ? checkView(list) : { branch: null, total: 0, files: [], fingerprint: "", saveBlocked: null } };
  }
  /** The user's click. A refusal changes nothing and the card stays open. Cancel always works, also while another answer is being carried out. */
  async function answer(id, { choice, paths = [], fingerprint = "" } = {}) {
    const c = need(id);
    if (!FILE_CHOICES.includes(choice) || (choice === "folder" && !c.folder)) throw fail("unknown choice", 400);
    if (choice === "cancel") { settle(c, { choice }); return { ok: true, choice }; }
    if (c.answering) throw fail("This card is being answered.");
    c.answering = true;
    try {
      if (choice === "folder") { settle(c, { choice }); return { ok: true, choice }; }
      if (choice === "save" && c.busy()) throw fail(WRITING, 409, { code: "save_blocked" });
      const { warning, ...done } = await worktrees.chooseFiles(c.projectPath, { choice, paths, fingerprint, message: "Save project files before a Royal-Swarm run" });
      settle(c, done);
      return { ok: true, choice, commit: done.commit || null, left: done.missing.length, ...(warning ? { warning } : {}) };
    } catch (e) {
      withWriter(c, e?.check);
      throw e;
    } finally {
      c.answering = false;
      if (c.late) settle(c, { choice: "timeout" });
    }
  }
  return { ask, view, answer, refresh, list: () => [...open.values()].map(slim), closeAll: () => { for (const c of [...open.values()]) settle(c, { choice: "stopped" }); } };
}
