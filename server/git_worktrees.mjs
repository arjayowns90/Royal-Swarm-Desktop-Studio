// v1.2.5 Wave 3: isolated git worktrees for parallel writable worker bees.
//
// Each isolated bee gets `git worktree add -b hmd/<workerId> <project>/.royalswarm/wt/<workerId> HEAD`, so parallel bees never overwrite
// each other's files. That folder is left out of Git by .git/info/exclude, so the user's repository never gains untracked files.
// v1.3.0 (WRK-44): the user may choose <parent>/.royalswarm-wt/ instead; <dataDir>/worktrees is only read, for checkouts from before. Work
// that waits is parked: everything is committed on its hmd/* branch and the folder goes. materialize() brings it back.
// Merge-back is an explicit user action: the bee's changes are committed on its own hmd/* branch, conflicts are
// detected up front with `git merge-tree --write-tree` (nothing is touched when they exist), and only a clean merge
// runs `git merge --no-ff` into the branch checked out in the main working tree (which must be clean).
// Removal only ever deletes worktrees inside our own folders and branches named hmd/*.
// Every git call goes through execHiddenAsync (zero console flash on Windows 10, argv only).
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renameWithRetry, writeFileAtomic } from "./atomic_file.mjs";
import { git, repoRoot, headCommit, snapshotTree, diffTrees, changedFiles, isSafeRef, isTreeId } from "./checkpoints.mjs";
import { DOT_TRASH_DIR, MANAGED_DIR, SIBLING_DIR, TRASH_DIR, WT_DIR } from "./internal_dirs.mjs";
import { BASELINE_FILE, EXPORT_FILES, isServerContractFile } from "./methods.mjs";
import { findGitRoot } from "./subprocess.mjs";
import { removeTree } from "./tree_remove.mjs";
import { FILES_CODE, TOO_LARGE_CODE, checkView, coversFiles, heavyStaged, listUncommitted, missingOf, saveTicked, tooLargeOf, withProjectLock } from "./uncommitted_files.mjs";
import { ownedPrefix } from "./temp_owner.mjs";

export const WORKER_ID_RE = /^[A-Za-z0-9][\w-]{0,79}$/;
export const HMD_BRANCH_RE = /^hmd\/[A-Za-z0-9][\w-]{0,79}$/;
export const isWorkerId = (s) => typeof s === "string" && WORKER_ID_RE.test(s);
export const branchFor = (workerId) => `hmd/${workerId}`;
/** v2.9.1: the commit whose production files (docs/production) the server put into a worktree. Outside refs/heads: no branch, never merged. */
export const seedRefFor = (workerId) => `refs/royalswarm/seed/${workerId}`;
/** The same before v1.1.9: still read, and removed as soon as the seed is saved again or dropped. */
const legacySeedRefFor = (workerId) => `refs/hivemind/seed/${workerId}`;
/** v1.3.0: the best tree of a paused Honey Climb. Without a ref, Git may tidy it up while the climb is parked. */
export const keepRefFor = (workerId) => `refs/royalswarm/keep/${workerId}`;
/** Where new checkouts of a project go. There is no third place and no free folder. */
export const WORKTREE_LOCATIONS = Object.freeze(["project", "sibling"]);
/** The chosen place cannot be used: nothing was made, and the message says what to change. */
export const PLACE_CODE = "worktree_place";
/** The longest path most Windows programs can open. */
export const WINDOWS_PATH_LIMIT = 259;
/** Ignored folders every tool builds again by itself, so parking may drop them. Anything else that Git ignores keeps the folder where it is. */
const REBUILT_ANYWHERE = new Set(["node_modules", ".godot", ".import", ".mono", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", ".vite", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".cache", ".gradle"]);
/** The same, but only when Git ignores the whole folder: these are ordinary words, and one file in such a folder may be somebody's own. */
const REBUILT_WHOLE = new Set(["target", "dist", "build", "coverage", "library", "temp", "obj", "bin", "binaries", "intermediate", "deriveddatacache"]);
/** What lies beside such a folder when its tool made it. Without that, "Library" or "bin" is somebody's own folder. */
const unity = (names) => names.includes("assets") && names.includes("projectsettings"); const beside = (re) => (names) => names.some((n) => re.test(n));
const dotnet = beside(/\.(?:sln|slnx|csproj|fsproj|vbproj|vcxproj)$/); const unreal = beside(/\.(?:uproject|uplugin)$/);
const MADE_BESIDE = new Map([["library", unity], ["temp", unity], ["target", beside(/^(?:cargo\.toml|pom\.xml|build\.sbt)$/)], ["obj", dotnet], ["bin", dotnet], ["binaries", unreal], ["intermediate", unreal], ["deriveddatacache", unreal]]);
const SYSTEM_FILES = new Set(["thumbs.db", ".ds_store", "desktop.ini"]);
/** May an entry of "git ls-files --ignored --directory" go with the folder, by its name? onlyHere() also looks at the disk: beside it, and into it. */
export function isRebuildable(entry) {
  const whole = entry.endsWith("/"); const parts = entry.replace(/\/$/, "").toLowerCase().split("/"); const last = parts.at(-1);
  return parts.some((p) => REBUILT_ANYWHERE.has(p)) || (whole ? REBUILT_WHOLE.has(last) : SYSTEM_FILES.has(last));
}
/** The same with the disk: an ordinary name needs its tool beside it. */
function toolMade(cwd, entry) {
  if (!isRebuildable(entry)) return false;
  const made = entry.endsWith("/") ? MADE_BESIDE.get(path.basename(entry).toLowerCase()) : null; if (!made) return true;
  try { return made(fs.readdirSync(path.dirname(path.join(cwd, entry))).map((n) => n.toLowerCase())); } catch { return false; }
}
/** Is there anything but empty folders? What cannot be read counts as something. */
function holdsAnything(p) {
  try { return !fs.lstatSync(p).isDirectory() || fs.readdirSync(p).some((n) => holdsAnything(path.join(p, n))); } catch (e) { return e?.code !== "ENOENT"; }
}
/** Every repository below these folders, whatever the folders are called: a ".git", or a bare one. Links are not followed. -> { inner, unread } */
async function reposBelow(cwd, entries) {
  const inner = []; const unread = []; let todo = [...entries];
  const look = async (rel) => {
    let found; try { found = await fs.promises.readdir(path.join(cwd, rel), { withFileTypes: true }); } catch (e) { if (e?.code !== "ENOENT") unread.push(rel); return []; }
    const names = new Set(found.map((e) => e.name.toLowerCase()));
    if (names.has(".git") || ["head", "objects", "refs"].every((n) => names.has(n))) { inner.push(rel.replace(/\/$/, "")); return []; }
    return found.filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => `${rel.replace(/\/$/, "")}/${e.name}`);
  };
  while (todo.length) todo = [...todo.slice(64), ...(await Promise.all(todo.slice(0, 64).map(look))).flat()];
  return { inner, unread };
}
const CACHEDIR_TAG = "Signature: 8a477f597d28d172789f06886806bc55\n# Working copies of Royal-Swarm's bees. Backup programs may leave this folder out.\n";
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
/** The real path; a part that does not exist (any more) stays as written below its nearest existing folder. */
function realest(p) {
  const rest = []; let at = path.resolve(p);
  for (;;) {
    try { return path.join(fs.realpathSync.native(at), ...rest); } catch { /* try the folder above */ }
    const up = path.dirname(at); if (up === at) return path.resolve(p);
    rest.unshift(path.basename(at)); at = up;
  }
}
const sameReal = (a, b) => samePath(a, b) || samePath(realest(a), realest(b));
/** One real folder on the disk, whatever it is called: a rename keeps this, another folder under the same name has its own. null = a link or no folder. */
const folderId = (dir) => { const st = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false }); return st?.isDirectory() && !st.isSymbolicLink() ? `${st.dev}:${st.ino}` : null; };
/** A folder name as a literal line of an exclude file. */
const ignoreLiteral = (rel) => rel.replace(/[\\*?[\]]/g, "\\$&");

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
 * v1.3.0 projectPaths() -> the folders of all projects; locationOf(projectPath) -> "project" | "sibling"; inUse({ workerId, path }) -> why
 * this checkout may not be parked right now, or null. pathLimit: 0 = no limit.
 */
export function createWorktreeManager({ dataDir, productionFiles = null, ownFiles: ownFilesOf = () => [], projectPaths = () => [], locationOf = () => "project", inUse = () => null, pathLimit = process.platform === "win32" ? WINDOWS_PATH_LIMIT : 0 }) {
  if (!dataDir) throw new Error("dataDir required");

  // ------------------------------------------------------------------------------------------------ where checkouts lie (WRK-44)

  const seen = new Set(); // project folders this manager worked for
  const knownProjects = () => [...new Set([...projectPaths().filter((p) => typeof p === "string" && p).map((p) => path.resolve(p)), ...seen])];
  /** The three places a checkout of this project can lie in. `home` is the folder of ours that holds the place. */
  function placesOf(projectPath, root) {
    const own = path.join(path.resolve(projectPath), MANAGED_DIR); const beside = path.join(path.dirname(path.resolve(root)), SIBLING_DIR); const old = path.join(dataDir, "worktrees", projectHash(root));
    return [
      { kind: "project", home: own, wt: path.join(own, WT_DIR), trash: path.join(own, TRASH_DIR) },
      { kind: "sibling", home: beside, wt: path.join(beside, projectHash(root)), trash: path.join(beside, projectHash(root), DOT_TRASH_DIR) },
      { kind: "legacy", home: path.join(dataDir, "worktrees"), wt: old, trash: path.join(old, DOT_TRASH_DIR) },
    ];
  }
  /** HST-36: every folder of ours in or beside a project that can hold checkouts, also one that does not exist yet. For whoever reads or refuses files there. */
  const managedDirs = () => [...new Set(knownProjects().flatMap((p) => { const root = findGitRoot(p); return [path.join(p, MANAGED_DIR), ...(root ? [path.join(path.dirname(path.resolve(root)), SIBLING_DIR)] : [])]; }))];
  /** Where a new checkout of this project goes: never the data folder. */
  const placeFor = (projectPath, root) => placesOf(projectPath, root).find((p) => p.kind === (locationOf(path.resolve(projectPath)) === "sibling" ? "sibling" : "project"));
  const baseDir = (projectPath) => placeFor(projectPath, findGitRoot(projectPath) || projectPath).wt;
  /** The place a folder lies directly in, or null. */
  const placeAt = (dir, projectPath, root) => placesOf(projectPath, root).find((p) => sameReal(path.dirname(dir), p.wt)) || null;
  /** The real base folder an existing checkout may lie in, and how deep below it: { base, depth } or null. The names above it are never links. */
  function baseOf(real) {
    const old = realest(path.join(dataDir, "worktrees"));
    if (isInside(real, old)) return { base: old, depth: 2 };
    for (const p of knownProjects()) {
      const own = path.join(realest(p), MANAGED_DIR, WT_DIR);
      if (samePath(path.dirname(real), own)) return { base: own, depth: 1 };
      const root = findGitRoot(p); if (!root) continue;
      for (const r of new Set([path.resolve(root), realest(root)])) { const beside = path.join(path.dirname(realest(root)), SIBLING_DIR, projectHash(r)); if (samePath(path.dirname(real), beside)) return { base: beside, depth: 1 }; }
    }
    return null;
  }
  const noPlace = (why, { sibling = false } = {}) => fail(`No isolated copy was made: ${why}${sibling ? " You can also choose \"Beside the project\" in Settings › Storage." : ""}`, 409, { code: PLACE_CODE });
  /** A folder of ours that exists must be a real folder: a link there would send the whole copy somewhere else. */
  function refuseLinks(place) {
    for (const dir of new Set([place.home, place.wt, place.trash])) {
      const st = fs.lstatSync(dir, { throwIfNoEntry: false }); if (!st) continue;
      if (st.isSymbolicLink() || !st.isDirectory() || !samePath(realest(dir), path.join(realest(path.dirname(dir)), path.basename(dir)))) throw noPlace(`${dir} is a link or not a folder. Remove it and try again.`);
    }
  }
  /** Everything that must be true before `git worktree add`: no link, nothing tracked there, left out of Git, and every path fits. Makes the folders. */
  async function preparePlace(projectPath, root, tree, workerId) {
    const place = placeFor(projectPath, root); const sibling = place.kind === "project";
    refuseLinks(place);
    const dir = path.join(place.wt, workerId);
    if (pathLimit) {
      const listed = await git(["ls-tree", "-r", "-z", "--name-only", "--full-tree", tree], { cwd: root, maxBuffer: 256 * 1024 * 1024 });
      if (!listed.ok) throw noPlace("Git could not list the files of this project.");
      const longest = listed.stdout.split("\0").reduce((a, b) => (b.length > a.length ? b : a), "");
      const length = dir.length + 1 + longest.length;
      const allowed = length <= pathLimit || (await git(["config", "--type=bool", "--get", "core.longpaths"], { cwd: root })).stdout?.trim() === "true"; // the user's own setting says this PC can take them
      if (!allowed) throw noPlace(`the longest path would have ${length} characters, and Windows programs stop at ${pathLimit}: ${longest.slice(0, 200)}. Move the project to a shorter folder.`, { sibling });
    }
    if (place.kind === "project") {
      const rel = `${await prefixOf(projectPath)}${MANAGED_DIR}`;
      const tracked = await git(["ls-files", "-z", "--", `:(top,literal,icase)${rel}`], { cwd: root });
      if (!tracked.ok || tracked.stdout) throw noPlace(tracked.ok ? `Git already tracks files in ${rel}, which is Royal-Swarm's own folder. Take them out of Git first.` : "Git could not be asked about Royal-Swarm's own folder.", { sibling });
      const ignored = async () => (await git(["check-ignore", "-q", "--", `${rel}/${WT_DIR}/probe`], { cwd: root })).ok;
      if (!(await ignored())) {
        const at = await git(["rev-parse", "--git-path", "info/exclude"], { cwd: root });
        if (!at.ok || !at.stdout.trim()) throw noPlace("Git did not name its exclude file.", { sibling });
        const file = path.resolve(root, at.stdout.replace(/\r?\n$/, "")); const line = `/${ignoreLiteral(rel)}/`;
        let text = ""; try { text = fs.readFileSync(file, "utf8"); } catch (e) { if (e?.code !== "ENOENT") throw noPlace(`${file} could not be read.`, { sibling }); }
        try { writeFileAtomic(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${line}\n`); } catch (e) { throw noPlace(`${file} could not be written (${e?.code || "error"}).`, { sibling }); }
        if (!(await ignored())) throw noPlace(`a rule in .gitignore brings ${rel} back into Git. Remove that rule.`, { sibling });
      }
    } else {
      const around = await repoRoot(path.dirname(root));
      if (around) throw noPlace(`the folder beside the project belongs to another Git repository (${around}). Choose "Inside the project" in Settings › Storage.`);
    }
    try {
      fs.mkdirSync(place.wt, { recursive: true });
      refuseLinks(place);
      for (const [name, text] of [[".gdignore", ""], ["CACHEDIR.TAG", CACHEDIR_TAG]]) { const f = path.join(place.home, name); if (!fs.existsSync(f)) writeFileAtomic(f, text); }
    } catch (e) { throw e?.code === PLACE_CODE ? e : noPlace(`${place.wt} could not be made (${e?.code || "error"}).`, { sibling }); }
    return { place, dir };
  }
  /** A project inside a sub-folder of the repository runs in the same sub-folder of its checkout. */
  function cwdIn(dir, root, projectPath) {
    const rel = path.relative(realest(root), realest(projectPath));
    const cwd = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? path.join(dir, rel) : dir;
    return fs.existsSync(cwd) ? cwd : dir;
  }
  const listedBy = async (root) => { const r = await git(["worktree", "list", "--porcelain"], { cwd: root }); if (!r.ok) throw fail(errText(r, "git worktree list failed"), 500); return parseWorktreeList(r.stdout); };
  /** Where Git keeps its own entry of each checkout of this repository. */
  const adminDir = async (root) => path.join(path.resolve(root, must(await git(["rev-parse", "--git-common-dir"], { cwd: root }), "git rev-parse failed").replace(/\r?\n$/, "")), "worktrees");
  /** The entry the .git file of a folder leads to, when it is one of this repository; it may be gone. */
  function entryOf(dir, admin) {
    try {
      const f = path.join(dir, ".git"); if (!fs.lstatSync(f).isFile()) return null;
      const to = path.resolve(dir, /^gitdir: (.+?)\r?\n?$/.exec(fs.readFileSync(f, "utf8"))[1]); return sameReal(path.dirname(to), admin) ? to : null;
    } catch { return null; }
  }

  // ---- notes beside a folder that is on its way out (WRK-44). A name proves nothing: only a note about exactly this folder lets anything delete it.
  const PARKED = ".parked.json"; const DISCARD = ".discard.json";
  const noteData = (projectPath, root, { workerId, from, entry, commit = null, dir }) => ({ v: 1, app: "royal-swarm", repo: realest(root), project: realest(projectPath), workerId, from, entry, branch: branchFor(workerId), commit, folder: folderId(dir), createdAt: Date.now() });
  const dropNote = (file) => { try { fs.rmSync(file, { force: true }); } catch { /* the next start looks again */ } };
  /** A note that is about this repository, this place and the bee it names, or null. */
  function noteAt(file, root, place) {
    let n; try { n = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
    return n?.v === 1 && n.app === "royal-swarm" && isWorkerId(n.workerId) && n.branch === branchFor(n.workerId) && typeof n.repo === "string" && samePath(n.repo, realest(root)) && typeof n.from === "string" && sameReal(n.from, path.join(place.wt, n.workerId)) ? n : null;
  }
  const aboutFolder = (n, dir) => Boolean(n?.folder) && n.folder === folderId(dir);
  /** The note of an entry in the trash that may be deleted: it is about exactly this folder, and what was saved is on the branch. Else null. */
  async function parkedNote(root, place, entry) {
    const dir = path.join(place.trash, entry); const n = noteAt(`${dir}${PARKED}`, root, place);
    if (!n || n.entry !== entry || !aboutFolder(n, dir) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(n.commit || "")) return null;
    return (await git(["merge-base", "--is-ancestor", n.commit, `refs/heads/${n.branch}`], { cwd: root })).ok ? n : null;
  }
  async function dropEntry(place, entry) { const dir = path.join(place.trash, entry); fs.rmSync(path.join(dir, ".git"), { force: true }); await removeTree(dir); dropNote(`${dir}${PARKED}`); }
  /** Folders with the name of this bee in our places that Git does not list. */
  const straysOf = (projectPath, root, workerId) => placesOf(projectPath, root).map((place) => ({ place, dir: path.join(place.wt, workerId) })).filter((x) => fs.lstatSync(x.dir, { throwIfNoEntry: false }));
  /** HST-36: such a folder is this bee's old copy only with proof: no link on the way, unknown to Git, and its own .git file or our note says so. */
  async function proveStray(root, { place, dir }, workerId) {
    const no = (why) => fail(`Nothing was removed: ${dir} ${why}. Look into it and move or delete it yourself.`, 409, { code: "not_ours", path: dir });
    try { refuseLinks(place); } catch { throw no("is reached through a link"); }
    if (!folderId(dir) || !samePath(realest(dir), path.join(realest(place.wt), workerId))) throw no("is a link or not a folder");
    if ((await listedBy(root)).some((w) => sameReal(w.path, dir) || isInside(realest(w.path), realest(dir)))) throw no("holds a checkout Git still lists");
    const entry = entryOf(dir, await adminDir(root));
    if (entry ? fs.existsSync(entry) : !aboutFolder(noteAt(path.join(place.trash, `${workerId}${DISCARD}`), root, place), dir)) throw no("is not known to be a copy of this bee");
  }

  /**
   * HST-36: a copy Git lists, but whose .git link is broken, so nothing inside it can be asked. It is this bee's only when it lies exactly where this
   * project puts the copy of this bee, no link leads there, Git lists that place for this bee's branch, and no .git in it leads somewhere else.
   */
  async function proveUnlinked(root, wt, projectPath, workerId) {
    const no = (why) => fail(`Nothing was removed: ${wt.path} ${why}. Look into it and move or delete it yourself.`, 409, { code: "not_ours", path: wt.path });
    const place = placeAt(wt.path, projectPath, root); if (!place) throw no("does not lie in a folder of Royal-Swarm");
    try { refuseLinks(place); } catch { throw no("is reached through a link"); }
    if (!folderId(wt.path) || !samePath(realest(wt.path), path.join(realest(place.wt), workerId))) throw no("is a link or not a folder");
    if (!(await listedBy(root)).some((w) => sameReal(w.path, wt.path) && w.branch === branchFor(workerId))) throw no("is not listed as the copy of this bee");
    if (fs.lstatSync(path.join(wt.path, ".git"), { throwIfNoEntry: false }) && !entryOf(wt.path, await adminDir(root))) throw no("belongs to another Git repository");
  }

  /** Take exactly this one entry out of Git's list. Its folder is gone already; no other entry is looked at. */
  async function unregister(root, dir) {
    const entries = async () => (await listedBy(root)).filter((w) => sameReal(w.path, dir));
    for (const w of await entries()) {
      if (fs.existsSync(w.path)) return false;
      if (w.locked) await git(["worktree", "unlock", w.path], { cwd: root });
      await git(["worktree", "remove", w.path], { cwd: root });
    }
    return (await entries()).length === 0;
  }
  // v2.6.0: worktrees of a live or parked Studio job (its integration branch starts out empty, which pruneClean() would
  // otherwise read as "nothing in it, delete").
  const held = new Set();
  const hold = (workerId) => { if (isWorkerId(workerId)) held.add(workerId); };
  const release = (workerId) => held.delete(workerId);

  const needRoot = async (projectPath) => {
    const root = await repoRoot(projectPath);
    if (!root) throw fail("not a git repository");
    seen.add(path.resolve(projectPath));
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
    const prefix = await prefixOf(projectPath); const entries = new Map(); const tmp = fs.mkdtempSync(path.join(os.tmpdir(), ownedPrefix("hmd-seed-")));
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
  /**
   * MTH-02: the four contract files a branch added, edited, renamed or deleted on its own, whatever their spelling. Measured from the commit where it left
   * the target, so what changed on the target meanwhile is never blamed on a bee. What a seed put there is the server's own. Also right without a seed:
   * a project that commits its exports gets none.
   */
  async function contractEdits(root, prefix, seed, target, candidate) {
    const mb = await git(["merge-base", target, candidate], { cwd: root });
    if (!mb.ok || !mb.stdout.trim()) throw fail("the commit this worktree started from could not be found", 409);
    const edited = async (from) => must(await git(["diff", "--name-only", "-z", "--no-renames", from, candidate, "--"], { cwd: root, maxBuffer: 256 * 1024 * 1024 }), "git diff failed").split("\0")
      .filter((f) => f.toLowerCase().startsWith(prefix.toLowerCase()) && isServerContractFile(f.slice(prefix.length)));
    const files = await edited(mb.stdout.trim());
    if (!seed) return files;
    const own = await edited(seed.commit);
    // on top of its seed every difference is the branch's own, also a deletion the older commit cannot show; a branch that was reset below it simply has no copy
    return (await git(["merge-base", "--is-ancestor", seed.commit, candidate], { cwd: root })).ok ? own : own.filter((f) => files.includes(f));
  }
  const contractRefusal = (what, files) => fail(`refusing to ${what}: only Royal-Swarm writes the production contract, and this branch changed ${files.join(", ")}`, 409, { code: "production_docs_changed", files });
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
    const { root, wt } = await find(projectPath, workerId); if (!wt || wt.parked) throw fail("unknown worktree", 404);
    await ownWorktree(wt.path, wt.branch); // HST-36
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

  /**
   * Our worktrees for this project: [{ workerId, path, branch, head, kind }]. Only real checkouts, unless includeParked also asks for the
   * hmd/* branches without a folder ({ path: null, parked: true }). A folder of ours that somebody switched to another branch or commit is still
   * a real checkout: { offBranch: true, onBranch }, with the branch it belongs to. Nothing but the user's own Git changes or removes that one.
   */
  async function list(projectPath, { includeParked = false } = {}) {
    const root = await repoRoot(projectPath);
    if (!root) return { root: null, worktrees: [], noGit: true };
    seen.add(path.resolve(projectPath));
    const all = await listedBy(root);
    const worktrees = all
      .map((w) => ({ w, workerId: path.basename(w.path), kind: placeAt(w.path, projectPath, root)?.kind || null }))
      .filter((x) => x.kind && isWorkerId(x.workerId))
      .map(({ w, workerId, kind }) => ({ workerId, path: w.path, branch: branchFor(workerId), head: w.head || null, prunable: Boolean(w.prunable), kind, ...(w.branch === branchFor(workerId) ? {} : { offBranch: true, onBranch: w.branch || null }) }));
    if (!includeParked) return { root, worktrees };
    const refs = await git(["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/hmd/"], { cwd: root });
    if (!refs.ok) throw fail(errText(refs, "git for-each-ref failed"), 500);
    const out = new Set([...all.map((w) => w.branch), ...worktrees.map((w) => w.branch)]); // also a checkout somebody else made of such a branch: it is no parked one
    const parked = refs.stdout.split(/\r?\n/).filter(Boolean).map((l) => l.split(" ")).filter(([b]) => HMD_BRANCH_RE.test(b) && !out.has(b)).map(([b, head]) => ({ workerId: b.slice(4), path: null, branch: b, head, prunable: false, kind: null, parked: true }));
    return { root, worktrees: [...worktrees, ...parked] };
  }

  /** One of ours, parked ones included: { root, wt }. A folder that vanished without park() counts as parked: what was committed is still there. */
  async function find(projectPath, workerId) {
    if (!isWorkerId(workerId)) throw fail("invalid worker id");
    const { root, worktrees } = await list(projectPath, { includeParked: true });
    if (!root) throw fail("not a git repository");
    const wt = worktrees.find((w) => w.workerId === workerId) || null;
    return { root, wt: wt && !wt.parked && !fs.existsSync(wt.path) ? { ...wt, path: null, lost: wt.path, parked: true } : wt };
  }
  /** What a worktree holds right now, and the folder to ask Git in. A parked one is its branch, asked about from the main folder. */
  async function contentOf(root, wt) {
    if (!wt.parked) return { ...(await snapshotTree(wt.path)), cwd: wt.path };
    const r = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${wt.branch}^{tree}`], { cwd: root });
    return r.ok && r.stdout.trim() ? { ok: true, tree: r.stdout.trim(), root, cwd: root } : { ok: false, error: "the branch could not be read", cwd: root };
  }
  const tipOf = async (root, wt) => { const r = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${wt.branch}^{commit}`], { cwd: root }); return r.ok ? r.stdout.trim() || null : null; };

  /**
   * Create an isolated worktree for one bee. Returns { path, cwd, branch, base, baseCommit, root, projectHash } or
   * null (non-git folder / repo without commits / git failure): callers then simply run in the project folder.
   * v1.3.0: optional `baseRef` (e.g. an unmerged Round 1 `hmd/*` branch or commit) bases Round 2 off Round 1's work.
   * v2.9.1: the branch may start one commit later, with the production files; baseCommit stays the commit the work is based on.
   * v2.12.2 (HST-17): throws { code: "uncommitted_files" } when the project holds files that are not in Git and `fileChoice` (the
   * record of chooseFiles()) is not about exactly that list. v1.3.0: throws { code: PLACE_CODE } with a plain reason when the chosen place
   * cannot hold a copy; it never goes somewhere else instead. Work on top of an hmd/* branch and `retryOf` (another try of a bee that
   * already started) go on with the answer their first start had. missingFiles = what the folder does not have.
   */
  async function create(projectPath, workerId, { baseRef = null, fileChoice = null, retryOf = null, retryMissing = [] } = {}) {
    if (!isWorkerId(workerId)) return null;
    const root = await repoRoot(projectPath);
    if (!root) return null;
    seen.add(path.resolve(projectPath));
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
    if (placesOf(projectPath, root).some((p) => fs.existsSync(path.join(p.wt, workerId)))) return null;
    const branch = branchFor(workerId);
    // v1.2.26 audit R2: a `worktree add` that failed AFTER git had created the branch + folder + worktree entry (a
    // failing post-checkout hook, a checkout error on an unwritable path, a timeout) returned null and leaked all
    // three: nobody records a null worktree, so nothing ever removed them, and the same worker id could never get a
    // worktree again. Now a failed add rolls back what IT created (never a pre-existing branch or foreign folder).
    const branchRef = `refs/heads/${branch}`;
    if ((await git(["rev-parse", "--verify", "--quiet", branchRef], { cwd: root })).ok) return null; // stale branch: never reuse / clobber
    let plan; try { plan = await planSeed(projectPath, root, baseCommit, baseRef); } catch { return null; } // nothing exists yet
    const { dir } = await preparePlace(projectPath, root, plan.start, workerId);
    let r = await git(["-c", "core.longpaths=true", "worktree", "add", "-b", branch, dir, plan.start], { cwd: root });
    if (r.ok) { if (plan.seed) { try { await saveSeed(root, workerId, plan.seed); } catch { r = { ok: false }; } } else await dropSeed(root, workerId); } // never an old seed of the same name
    if (!r.ok) {
      try {
        await git(["worktree", "remove", "--force", "--force", dir], { cwd: root });
        await removeTree(dir);
        await unregister(root, dir);
        if ((await git(["rev-parse", "--verify", "--quiet", branchRef], { cwd: root })).ok) await git(["branch", "-D", branch], { cwd: root });
      } catch { /* best effort */ }
      return null;
    }
    if (missingFiles.length) missingAt.set(branch, missingFiles);
    return { path: dir, cwd: cwdIn(dir, root, projectPath), branch, base: baseLabel || (sb.ok ? sb.stdout.trim() : null), baseCommit, root, projectHash: projectHash(root), createdAt: Date.now(), ...(missingFiles.length ? { missingFiles } : {}) };
  }

  /**
   * v2.6.0: commit a worktree's changes are measured from. Default: where its branch left the main checkout's HEAD.
   * With baseRef (a Studio worker forked off the job's integration branch) it is where the branch left THAT ref, so a
   * worker is never blamed for the other departments' work it started from. An unknown baseRef throws (never a silent
   * fallback to HEAD, which would report a wrong diff). strict: an unknown checkout HEAD or merge-base throws as well
   * (WRK-10). Measured from the branch's own tip, committed work would look like "no changes" and be cleaned away.
   */
  async function forkPointOf(root, wt, baseRef = null, { strict = false } = {}) {
    const tip = (wt.offBranch && wt.head) || wt.branch; // what its folder stands on
    if (baseRef) {
      const mb = await git(["merge-base", await resolveCommit(root, baseRef), tip], { cwd: root });
      if (!mb.ok || !mb.stdout.trim()) throw fail("the base of this worktree could not be found", 409);
      return mb.stdout.trim();
    }
    const mainHead = await headCommit(root);
    const mb = mainHead ? await git(["merge-base", mainHead, tip], { cwd: root }) : { ok: false };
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
    const snap = await contentOf(root, wt);
    if (!snap.ok) throw fail(snap.error || "snapshot failed", 500);
    const files = await changedFiles(snap.cwd, forkPoint, snap.tree);
    let stat = "";
    if (files.length) {
      const st = await git(["diff", "--stat", "--no-color", "--no-ext-diff", forkPoint, snap.tree, "--"], { cwd: snap.cwd });
      if (st.ok) stat = st.stdout.trim();
    }
    return { workerId, branch: wt.branch, path: wt.path, files, stat, empty: files.length === 0 && !wt.offBranch, ...(wt.parked ? { parked: true } : {}), ...(wt.offBranch ? { offBranch: true } : {}) };
  }

  /**
   * Commit pending worktree changes onto its own hmd/* branch (with fallback identity), e.g. before Round 2 branches off it.
   * refuseLarge (HST-34): for the branch of a whole job. A file GitHub refuses would stay in its history for good, so nothing is committed and
   * the file is named; it stays in the folder, and everything committed before is as it was.
   */
  async function commitSnapshot(projectPath, workerId, message = "", { refuseLarge = false } = {}) {
    const { root, wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    if (!HMD_BRANCH_RE.test(wt.branch)) throw fail("refusing: not an hmd/* branch", 403);
    if (wt.parked) return { committed: false, branch: wt.branch, head: await tipOf(root, wt) }; // everything is on the branch already
    await ownWorktree(wt.path, wt.branch); // HST-36: without its .git link, "git add" would work in the user's own project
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
    const snap = await contentOf(root, wt);
    if (!snap.ok) throw fail(snap.error || "snapshot failed", 500);
    const files = await changedFiles(snap.cwd, forkPoint, snap.tree);
    return { workerId, branch: wt.branch, path: wt.path, files, ...(wt.parked ? { parked: true } : {}), ...(await diffTrees(snap.cwd, forkPoint, snap.tree, { secrets })) };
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
   * v1.3.0: a parked branch is merged without its folder; every check is the same. recheck({ files, cwd }) is the caller's last word, asked behind the
   * project lock right before the merge: files = what exactly this commit deletes in the project. When it throws, nothing was merged.
   * The tip of the branch is read once. Every check and `git merge` get that one commit id, so a commit that somebody adds meanwhile is never merged
   * unseen: it stays on the branch, and then removeAfter and the rollback leave the branch alone.
   * Handed out only behind withProjectLock(), so it never runs beside a save of the same project (see the end of this file).
   */
  async function merge(projectPath, workerId, { message = "", removeAfter = false, ownFiles = [], fileChoice = null, recheck = null } = {}) {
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
    if (!wt.parked) await ownWorktree(wt.path, wt.branch); // HST-36
    const origHead = await tipOf(root, wt);
    if (!origHead) throw fail("the branch of this worktree could not be read", 409);
    const origTreeR = await git(["rev-parse", `${origHead}^{tree}`], { cwd: root });
    const snap = await contentOf(root, wt);
    if (!snap.ok) throw fail(snap.error || "snapshot failed in the worktree", 500);
    const hasPending = !origTreeR.ok || snap.tree !== origTreeR.stdout.trim();
    const id = await commitIdentity(root);
    let candidate = origHead;
    if (hasPending) {
      const ct = await git([...id.args, "commit-tree", snap.tree, "-p", origHead, "-m", `Royal-Swarm worker ${workerId}`], { cwd: root, env: id.env });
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
    const edits = await contractEdits(root, seed?.prefix ?? await prefixOf(projectPath), seed, "HEAD", candidate);
    if (edits.length) throw contractRefusal("merge", edits);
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
      await ownWorktree(wt.path, wt.branch); // HST-36: again, right before the first change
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
    let tip = origHead; // the one commit that is merged
    const rollBack = async () => { if (committedInWorktree && (await tipOf(root, wt)) === tip) await git(["reset", "--mixed", origHead], { cwd: await ownWorktree(wt.path, wt.branch) }); };
    if (hasPending) tip = must(await git(["rev-parse", "--verify", "--quiet", `refs/heads/${wt.branch}^{commit}`], { cwd: root }), "the commit of this worktree could not be read").trim();
    let what = tip;
    try {
      if (strip) {
        if ((await strip(tip)) !== strip.tree) throw fail("the worktree changed while it was being merged. Try again.", 409);
        what = await strip.commit(tip);
      }
      const is = hasPending ? await git(["rev-parse", `${tip}^{tree}`, `${tip}^@`], { cwd: root }) : null;
      if (is && (!is.ok || is.stdout.trim().split(/\s+/).join() !== [snap.tree, origHead].join())) { // not the work looked at above: a commit hook changed it, or somebody committed meanwhile
        await refuseTooLarge(root, "HEAD", what, "merge");
        const late = await contractEdits(root, seed?.prefix ?? await prefixOf(projectPath), seed, "HEAD", tip);
        if (late.length) throw contractRefusal("merge", late);
      }
    } catch (e) { await rollBack(); throw e; }
    const at = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: root });
    if (!at.ok || at.stdout.trim() !== into.stdout.trim()) { // everything above was checked for the other branch
      await rollBack();
      throw fail(`nothing was merged: the main folder is no longer on ${into.stdout.trim()}. Try again.`, 409);
    }
    if (recheck) { try { await recheck(await deletedBy(projectPath, root, wt, what, what)); } catch (e) { await rollBack(); throw e; } }
    const m = await git([...id.args, "merge", "--no-ff", "--no-edit", "-m", msg, what], { cwd: root, env: id.env });
    if (!m.ok) {
      await git(["merge", "--abort"], { cwd: root });
      await rollBack();
      throw fail(`merge failed: ${errText(m, "git merge failed")}`, 409);
    }
    const head = await headCommit(root);
    let cleanedUp = false;
    if (removeAfter && (await tipOf(root, wt)) === tip) { // a later commit is on no other branch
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
      if (active.has(w.workerId) || held.has(w.workerId) || w.offBranch) { kept.push(w.workerId); continue; }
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
          if (shouldRemove && (await onlyCopy(w.path))) shouldRemove = false;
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

  /**
   * Remove the worktree folder and delete its hmd/* branch (never any other branch, never outside our folders). Also a parked one. HST-36: what is
   * deleted is what ownWorktree(), proveUnlinked() or proveStray() proved to be this bee's copy in this project; otherwise this throws and nothing
   * has changed. A copy on another branch or commit is refused first, whatever state its .git link is in: Git's own list says where it stands.
   */
  async function remove(projectPath, workerId) {
    const root = await needRoot(projectPath);
    if (!isWorkerId(workerId)) throw fail("invalid worker id");
    const branch = branchFor(workerId);
    if (!HMD_BRANCH_RE.test(branch)) throw fail("refusing: not an hmd/* branch", 403);
    const { wt } = await find(projectPath, workerId);
    let removedWorktree = false;
    if (wt?.offBranch) throw offBranch(wt.path, wt.branch);
    if (wt && !wt.parked) {
      try { await ownWorktree(wt.path, wt.branch); } catch (e) { if (e.code !== "no_git_link") throw e; await proveUnlinked(root, wt, projectPath, workerId); } // no Git call runs inside it
      // v1.2.26 audit R2: a single --force refuses a LOCKED worktree, and `worktree prune` keeps locked entries, so the
      // hmd/* branch stayed checked out there and `branch -D` failed: remove leaked the entry + branch. Double force.
      const r = await git(["worktree", "remove", "--force", "--force", wt.path], { cwd: root });
      removedWorktree = r.ok;
      if (!r.ok && fs.existsSync(wt.path)) {
        try { await removeTree(wt.path); } catch (e) { // Git may have dropped the entry and the .git file already: the note is what proves the rest next time
          const place = placeAt(wt.path, projectPath, root);
          try { refuseLinks(place); fs.mkdirSync(place.trash, { recursive: true }); writeFileAtomic(path.join(place.trash, `${workerId}${DISCARD}`), JSON.stringify(noteData(projectPath, root, { workerId, from: wt.path, entry: null, dir: wt.path }))); } catch { /* then the next try says what to do */ }
          throw e;
        }
        removedWorktree = true;
      }
      await unregister(root, wt.path);
    } else {
      const strays = straysOf(projectPath, root, workerId); // a folder Git does not know any more
      for (const x of strays) await proveStray(root, x, workerId);
      if (wt?.lost) await unregister(root, wt.lost);
      for (const x of strays) { await proveStray(root, x, workerId); await removeTree(x.dir); removedWorktree = true; }
    }
    for (const place of placesOf(projectPath, root)) { // what an earlier park of this bee could not delete, while the branch can still prove it
      dropNote(path.join(place.trash, `${workerId}${DISCARD}`));
      let names = []; try { refuseLinks(place); names = fs.readdirSync(place.trash); } catch { continue; }
      for (const entry of names.filter((n) => n.endsWith(PARKED)).map((n) => n.slice(0, -PARKED.length))) { try { if ((await parkedNote(root, place, entry))?.workerId === workerId) await dropEntry(place, entry); } catch { /* it stays */ } }
    }
    const exists = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: root });
    let deletedBranch = false;
    if (exists.ok) deletedBranch = (await git(["branch", "-D", branch], { cwd: root })).ok;
    if (deletedBranch || !exists.ok) { missingAt.delete(branch); await dropSeed(root, workerId); await git(["update-ref", "-d", keepRefFor(workerId)], { cwd: root }); }
    return { ok: true, workerId, branch, removedWorktree, deletedBranch };
  }

  /**
   * v2.2.1 (WRK-10): Safe worktree removal wrapper. Inspects `diffStat()` first and REFUSES to remove any non-empty
   * or uninspectable worktree unless `forceDiscard: true` is explicitly passed. Only verified-empty or already-merged
   * clean worktrees are removed automatically. v2.6.0: with baseRef, "empty" and "merged" are measured against that ref
   * (a Studio worker already integrated into its job's branch may go; the job's branch itself is still unmerged).
   * v1.3.0: what Git does not show counts as well: ignored files and repositories that exist only in this folder keep it. A folder on another
   * branch, or one that is not provably ours, stays even with forceDiscard.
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
            merged = (wt.parked || (await isClean(wt.path))) && (await git(["merge-base", "--is-ancestor", branchFor(workerId), baseRef ? await resolveCommit(root, baseRef) : "HEAD"], { cwd: root })).ok;
          }
        } catch { merged = false; }
        if (!merged) return { ok: false, removed: false, preserved: true, reason: "worktree has unmerged edits — preserved", files: ds.files };
      }
      let only;
      try { const { root, wt } = await find(projectPath, workerId); only = wt && !wt.parked ? await onlyCopy(wt.path) : straysOf(projectPath, root, workerId).length ? "a folder with its name holds something Git does not know" : null; } catch { only = "its folder could not be looked through"; }
      if (only) return { ok: false, removed: false, preserved: true, reason: `${only} — preserved` };
    }
    try { return { ...(await remove(projectPath, workerId)), removed: true, preserved: false }; } catch (e) {
      if (!["off_branch", "not_ours"].includes(e?.code)) throw e;
      return { ok: false, removed: false, preserved: true, reason: e.message, code: e.code };
    }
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

  const offBranch = (dir, branch) => fail(`refusing: the worktree is not on ${branch}. Somebody switched its folder (${dir}), so it may hold work of its own. Switch it back with Git first`, 409, { code: "off_branch" });
  /** One of OUR worktrees by folder: directly in one of the places of baseOf(), a real git top level, on its own hmd/* branch. */
  async function ownWorktree(worktreePath, expectedBranch) {
    if (typeof expectedBranch !== "string" || !HMD_BRANCH_RE.test(expectedBranch)) throw fail("refusing: not an hmd/* branch", 403);
    if (typeof worktreePath !== "string" || !worktreePath || !path.isAbsolute(worktreePath)) throw fail("refusing: invalid worktree path", 403);
    let real;
    try { real = fs.realpathSync.native(worktreePath); } catch { throw fail("unknown worktree", 404); }
    // exactly <base>/<workerId> (or <dataDir>/worktrees/<projectHash>/<workerId>), after resolving links: never a parent, a sub-folder or a linked folder
    const { base, depth } = baseOf(real) || {};
    if (!base || !isInside(real, base) || path.relative(base, real).split(path.sep).length !== depth) throw fail("refusing: worktree outside the Royal-Swarm folders", 403);
    if (branchFor(path.basename(real)) !== expectedBranch) throw fail("refusing: that worktree belongs to another branch", 403);
    // all three names of ours on the way are real folders: a link there leads to the copy of another project, which looks just as right
    for (let i = 0, at = path.resolve(worktreePath); i < 3; i++, at = path.dirname(at)) if (!folderId(at)) throw fail(`refusing: ${at} is a link`, 403);
    // a folder whose .git link is gone would make git climb into whatever repository contains it
    const top = await git(["rev-parse", "--show-toplevel"], { cwd: real });
    let topReal = null;
    try { topReal = top.ok ? fs.realpathSync.native(top.stdout.trim()) : null; } catch { topReal = null; }
    if (!topReal || !samePath(topReal, real)) throw fail("refusing: that folder is not a git worktree of its own", 409, { code: "no_git_link" });
    const head = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: real });
    if (!head.ok || head.stdout.trim() !== expectedBranch) throw offBranch(real, expectedBranch);
    return real;
  }

  const isClean = async (cwd) => {
    const r = await git(["status", "--porcelain=v1", "--untracked-files=all"], { cwd });
    if (!r.ok) throw fail(errText(r, "git status failed"), 500);
    return !r.stdout.trim();
  };

  /**
   * MTH-15: the files of the project that this worktree deleted, uncommitted deletions included, as paths in the project folder. Nothing is written
   * but loose Git objects. cwd: its project folder while it has one. -> { files, cwd }
   */
  async function deletedFiles(projectPath, workerId) {
    const { root, wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    const snap = await contentOf(root, wt);
    if (!snap.ok) throw fail(snap.error || "the worktree could not be read", 500);
    return deletedBy(projectPath, root, wt, snap.tree);
  }
  /** The same for one exact commit or tree. tip: the commit it belongs to, when the caller has read it already. */
  async function deletedBy(projectPath, root, wt, tree, tip = null) {
    const prefix = await prefixOf(projectPath);
    const base = must(await git(["merge-base", "HEAD", tip || (await tipOf(root, wt)) || wt.branch], { cwd: root }), "the commit this worktree started from could not be found").trim();
    const out = must(await git(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=D", base, tree, "--"], { cwd: root, maxBuffer: 256 * 1024 * 1024 }), "git diff failed");
    return { files: out.split("\0").filter((f) => f && f.toLowerCase().startsWith(prefix.toLowerCase())).map((f) => f.slice(prefix.length)), cwd: wt.parked ? null : path.join(wt.path, prefix) };
  }

  /**
   * v2.6.0 Studio: merge one of our hmd/* branches into another one, inside the target's own worktree. The user's
   * checkout and branches are never touched. Both sides must be committed (commitSnapshot() first); a conflict throws
   * 409 with { conflicts } before anything changes. Returns { merged, nothingToMerge?, from, into, before, commit }.
   */
  async function integrate({ fromBranch, intoBranch, root: projectPath } = {}) {
    for (const b of [fromBranch, intoBranch]) if (typeof b !== "string" || !HMD_BRANCH_RE.test(b)) throw fail("refusing: not an hmd/* branch", 403);
    if (fromBranch === intoBranch) throw fail("refusing: a branch cannot be merged into itself");
    const { root, wt: from } = await find(projectPath, fromBranch.slice(4));
    const { wt: into } = await find(projectPath, intoBranch.slice(4));
    if (!from || !into || into.parked) throw fail(`unknown worktree for ${from ? intoBranch : fromBranch}`, 404);
    const cwd = await ownWorktree(into.path, intoBranch);
    if (!(await isClean(cwd))) throw fail(`refusing to integrate: ${intoBranch} has uncommitted changes`, 409);
    if (!from.parked && !(await isClean(await ownWorktree(from.path, fromBranch)))) throw fail(`refusing to integrate: ${fromBranch} has uncommitted changes`, 409);
    const before = await headCommit(cwd);
    const candidate = await resolveCommit(root, fromBranch);
    if ((await git(["merge-base", "--is-ancestor", candidate, before], { cwd })).ok) return { merged: false, nothingToMerge: true, from: fromBranch, into: intoBranch, before, commit: before };
    await refuseTooLarge(cwd, before, candidate, "integration"); // HST-34
    const seed = await seedOf(root, fromBranch.slice(4)); // MTH-02: checked here as well, so a changed copy never reaches the job's own branch
    const edits = await contractEdits(cwd, seed?.prefix ?? await prefixOf(projectPath), seed, before, candidate);
    if (edits.length) throw contractRefusal("integrate", edits);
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

  // ------------------------------------------------------------------------------------------------ park and materialize (WRK-44)

  /** What would be lost with the folder although it is committed: ignored files nobody can rebuild, and repositories inside it. */
  async function onlyHere(cwd) {
    const r = await git(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { cwd, maxBuffer: 256 * 1024 * 1024 }); // Git's own idea of "empty" leaves out a folder with a broken repository in it
    if (!r.ok) throw fail(errText(r, "git ls-files failed"), 500);
    const links = await git(["ls-files", "-z", "--stage"], { cwd, maxBuffer: 256 * 1024 * 1024 });
    if (!links.ok) throw fail(errText(links, "git ls-files failed"), 500);
    const inner = links.stdout.split("\0").filter((l) => l.startsWith("160000 ")).map((l) => l.slice(l.indexOf("\t") + 1)).filter((p) => fs.existsSync(path.join(cwd, p, ".git")));
    const all = r.stdout.split("\0").filter(Boolean); const ignored = all.filter((e) => !toolMade(cwd, e) && holdsAnything(path.join(cwd, e)));
    const below = await reposBelow(cwd, all.filter((e) => e.endsWith("/") && !ignored.includes(e))); // never skipped for a name: a clone in build/ is somebody's work
    return { ignored, inner: [...inner, ...below.inner], unread: below.unread };
  }
  /** The same as one short reason, or null when nothing would be lost. */
  async function onlyCopy(cwd) {
    const { ignored, inner, unread } = await onlyHere(cwd);
    return ignored.length ? `Git ignores files in it that exist nowhere else: ${ignored.slice(0, 5).join(", ")}` : inner.length ? `it holds another Git repository: ${inner.slice(0, 5).join(", ")}` : unread.length ? `a folder in it could not be read: ${unread[0]}` : null;
  }
  /**
   * Put a checkout away: everything is committed on its branch, then the folder goes. A refusal or a failure at any step leaves the folder as
   * it was: it is renamed first (one file that is open somewhere stops that), and only the copy in the trash is ever deleted.
   * bestTree: the best tree of a paused Honey Climb, kept by a ref of its own. Code that already runs inside withProjectLock() calls this one;
   * everybody else calls park(). -> { parked, already?, workerId, branch, head, left? }
   */
  async function parkUnlocked(projectPath, workerId, { message = "", bestTree = null } = {}) {
    const { root, wt } = await find(projectPath, workerId);
    if (!wt) throw fail("unknown worktree", 404);
    if (bestTree !== null && !isTreeId(bestTree)) throw fail("refusing: a full tree id is required");
    const keepBest = async () => { if (bestTree) must(await git(["update-ref", keepRefFor(workerId), bestTree], { cwd: root }), "the best result of this climb could not be kept"); };
    if (wt.parked) {
      await keepBest();
      if (wt.lost) await unregister(root, wt.lost);
      return { parked: true, already: true, workerId, branch: wt.branch, head: await tipOf(root, wt) };
    }
    const busy = inUse({ workerId, path: wt.path, branch: wt.branch });
    if (busy) throw fail(`This copy stays where it is: ${busy}`, 409, { code: "in_use" });
    const cwd = await ownWorktree(wt.path, wt.branch);
    const place = placeAt(wt.path, projectPath, root);
    refuseLinks(place);
    const { head } = await commitSnapshot(projectPath, workerId, message || `Royal-Swarm worker ${workerId}: parked`, { refuseLarge: true });
    if (!head || head !== (await tipOf(root, wt)) || !(await isClean(cwd))) throw fail("This copy stays where it is: its work could not be saved completely on its branch", 409, { code: "not_saved" });
    const { ignored, inner, unread } = await onlyHere(cwd);
    if (ignored.length) throw fail(`This copy stays where it is: Git ignores files in it that exist nowhere else: ${ignored.slice(0, 8).join(", ")}${ignored.length > 8 ? ` and ${ignored.length - 8} more` : ""}`, 409, { code: "ignored_files", files: ignored.slice(0, 50) });
    if (inner.length) throw fail(`This copy stays where it is: it holds another Git repository: ${inner.slice(0, 5).join(", ")}`, 409, { code: "nested_repo", files: inner.slice(0, 50) });
    if (unread.length) throw fail(`This copy stays where it is: a folder in it could not be read, so nobody knows what is in there: ${unread.slice(0, 5).join(", ")}`, 409, { code: "unreadable", files: unread.slice(0, 50) });
    await keepBest();
    fs.mkdirSync(place.trash, { recursive: true });
    if (await parkedNote(root, place, workerId)) { try { await dropEntry(place, workerId); } catch { /* still held: this one gets another name */ } } // left by an earlier park of the same copy
    const taken = (p) => Boolean(fs.lstatSync(p, { throwIfNoEntry: false })); let trash = path.join(place.trash, workerId);
    while (taken(trash) || taken(`${trash}${PARKED}`)) trash = path.join(place.trash, `${workerId.slice(0, 70)}_${crypto.randomBytes(3).toString("hex")}`); // whatever lies there is not ours to delete
    const note = `${trash}${PARKED}`;
    try { writeFileAtomic(note, JSON.stringify(noteData(projectPath, root, { workerId, from: wt.path, entry: path.basename(trash), commit: head, dir: wt.path }))); } catch (e) { throw fail(`This copy stays where it is: ${note} could not be written (${e?.code || "error"})`, 409, { code: "not_noted" }); }
    const late = inUse({ workerId, path: wt.path, branch: wt.branch }); // nothing is awaited from here to the rename
    if (late) { dropNote(note); throw fail(`This copy stays where it is: ${late}`, 409, { code: "in_use" }); }
    try { renameWithRetry(wt.path, trash, { retries: 3 }); } catch (e) { dropNote(note); throw fail(`This copy stays where it is: a program still has a file in it open (${e?.code || "error"}). Nothing was lost. Close it and try again.`, 409, { code: "folder_locked" }); }
    let gone = false; let why = null;
    try { gone = (await tipOf(root, wt)) === head && (await unregister(root, wt.path)); } catch (e) { why = e; }
    if (!gone) {
      renameWithRetry(trash, wt.path); dropNote(note);
      throw fail(`This copy stays where it is: Git could not take it off its list${why ? ` (${String(why.message).slice(0, 200)})` : ""}`, 409, { code: "not_unregistered" });
    }
    if ((await tipOf(root, wt)) !== head) { // cannot happen, and if it does this folder is the only good copy: the dot keeps every clean-up away
      fs.renameSync(trash, `${trash}.keep`); dropNote(note);
      throw fail(`The branch ${wt.branch} changed while its copy was put away. The copy is in ${trash}.keep`, 500);
    }
    let left = null;
    try { fs.rmSync(path.join(trash, ".git"), { force: true }); await removeTree(trash); dropNote(note); } catch (e) { left = String(e?.code || e?.message || e); } // finishParks() tries again
    return { parked: true, workerId, branch: wt.branch, head, ...(left ? { left } : {}) };
  }

  /** Give a parked branch its checkout back, in the place chosen for the project. Commits, branch and seed stay as they are. -> { path, cwd, branch, root, materialized } */
  async function materializeUnlocked(projectPath, workerId) {
    const { root, wt } = await find(projectPath, workerId);
    if (!wt) throw fail("The branch of this work is gone, so its folder cannot be made again", 404);
    if (!wt.parked) { await ownWorktree(wt.path, wt.branch); return { path: wt.path, cwd: cwdIn(wt.path, root, projectPath), branch: wt.branch, root, materialized: false }; }
    if (wt.lost) await unregister(root, wt.lost);
    const head = await tipOf(root, wt);
    const { dir } = await preparePlace(projectPath, root, head, workerId);
    if (fs.existsSync(dir)) throw fail(`The folder of this work cannot be made again: ${dir} is in the way`, 409);
    const r = await git(["-c", "core.longpaths=true", "worktree", "add", dir, wt.branch], { cwd: root, timeout: 10 * 60_000 });
    let why = r.ok ? null : errText(r, "git worktree add failed");
    if (!why) { try { await ownWorktree(dir, wt.branch); if ((await headCommit(dir)) !== head) why = "it does not stand on its branch"; } catch (e) { why = e.message; } }
    if (why) { // the branch stays: only what this call made goes again
      try { await removeTree(dir); await unregister(root, dir); } catch { /* the next try names it */ }
      throw fail(`The folder of this work could not be made again: ${why}`, 409);
    }
    return { path: dir, cwd: cwdIn(dir, root, projectPath), branch: wt.branch, root, materialized: true };
  }

  /**
   * Finish what a crash or an open file left of earlier parks. Nothing happens to a folder without a note that proves it (parkedNote()): park()
   * writes that note before its rename, so a folder without one is somebody's, whatever its name or its .git link says. With it, a copy Git still
   * lists was stopped right after the rename and goes back to its place, to be parked again with every check; any other one is deleted.
   * -> { removed, parked, left }
   */
  async function finishParksUnlocked(projectPath, root) {
    const out = { removed: 0, parked: 0, left: 0 };
    const r = await git(["worktree", "list", "--porcelain"], { cwd: root }); if (!r.ok) return out;
    const listed = parseWorktreeList(r.stdout); const admin = await adminDir(root);
    for (const p of placesOf(projectPath, root)) {
      let names = []; try { refuseLinks(p); names = fs.readdirSync(p.trash, { withFileTypes: true }); } catch { continue; }
      for (const e of names) {
        const dir = path.join(p.trash, e.name);
        if (e.isFile() && e.name.endsWith(PARKED)) { const gone = dir.slice(0, -PARKED.length); if (!fs.existsSync(gone) && noteAt(dir, root, p)) dropNote(dir); continue; }
        if (e.isFile() && e.name.endsWith(DISCARD)) { const n = noteAt(dir, root, p); if (n && !fs.existsSync(n.from)) dropNote(dir); continue; }
        if (!e.isDirectory() || e.isSymbolicLink() || !isWorkerId(e.name)) continue;
        try {
          const note = await parkedNote(root, p, e.name); if (!note) continue;
          const id = note.workerId; const at = path.join(p.wt, id);
          const entry = entryOf(dir, admin); let back = null; try { back = entry && path.dirname(fs.readFileSync(path.join(entry, "gitdir"), "utf8").trim()); } catch { /* not listed any more */ }
          if (back && sameReal(back, at) && !fs.existsSync(at) && listed.some((w) => sameReal(w.path, at))) { // Git itself says whose folder this is
            fs.renameSync(dir, at); dropNote(`${dir}${PARKED}`);
            await parkUnlocked(projectPath, id); out.parked++; continue;
          }
          await dropEntry(p, e.name); out.removed++;
        } catch { out.left++; }
      }
    }
    return out;
  }

  /** A reader needs no lock. When the folder was put away in the middle of it, the same question is asked once more, of the branch. */
  const steady = (fn) => async (projectPath, workerId, ...rest) => {
    try { return await fn(projectPath, workerId, ...rest); } catch (e) {
      const now = await find(projectPath, workerId).catch(() => null);
      if (!now?.wt?.parked) throw e;
      return fn(projectPath, workerId, ...rest);
    }
  };
  const lockOf = async (projectPath) => (await repoRoot(projectPath)) || String(projectPath || "");
  const park = async (projectPath, ...rest) => withProjectLock(await lockOf(projectPath), () => parkUnlocked(projectPath, ...rest));
  const materialize = async (projectPath, workerId) => withProjectLock(await lockOf(projectPath), () => materializeUnlocked(projectPath, workerId));
  const finishParks = async (projectPath) => { const root = await repoRoot(projectPath); return root ? withProjectLock(root, () => finishParksUnlocked(projectPath, root)) : { removed: 0, left: 0 }; };
  const lockedMerge = async (projectPath, ...rest) => withProjectLock(await lockOf(projectPath), () => merge(projectPath, ...rest));

  return { baseDir, checkFiles, chooseFiles, list, find, create, diff: steady(diff), diffStat: steady(diffStat), diffBase, deletedFiles, syncSeed, commitSnapshot, merge: lockedMerge, remove, removeSafe, pruneClean, integrate, resetTo, resetToTree, park, parkUnlocked, materialize, finishParks, placesOf, managedDirs, knownProjects, ownWorktree, hold, release, isHeld: (workerId) => held.has(workerId) };
}
