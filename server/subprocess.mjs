// Zero-flash subprocess helpers (Windows 10 / 11). Every background child process started by the server goes through
// here so no console window (conhost.exe) can ever flash on screen:
//  - windowsHide: true is forced on every spawn / execFile.
//  - npm-style `.cmd` / `.bat` shims that only launch a Node script are resolved to `node <script.js>` directly, so
//    cmd.exe is never spawned for them. cmd.exe /d /s /c is only a fallback for non-Node batch files.
//  - PowerShell always gets -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden.
//  - The server's per-launch ROYALSWARM_ACCESS_TOKEN is stripped from every child environment.
//  - Single exception: launchDesktop() (v1.2.2 chat links) starts GUI launchers only (see GUI_LAUNCHERS).
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { brandEnv, brandEnvNames, dropBrandEnv } from "./brand_names.mjs"; // v1.1.9 (DAT-19)

/**
 * v1.2.4 zero-flash environment for every background child. `AGY_CLI_DISABLE_AUTO_UPDATE=true` (agy honours only "true", never "1") is Antigravity's official
 * switch that stops `agy.exe` from starting its detached `agy.exe --bg-updater`, whose `agy.exe --version` grandchild
 * ran without CREATE_NO_WINDOW and flashed a black console on Windows 10. A value the user set explicitly wins.
 */
export const ZERO_FLASH_ENV = Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
export function withZeroFlashEnv(env) {
  const out = { ...env };
  for (const [k, v] of Object.entries(ZERO_FLASH_ENV)) if (out[k] === undefined) out[k] = v;
  return out;
}

const OWN_SECRETS = Object.freeze(["ACCESS_TOKEN", "SKY_KEY"].flatMap(brandEnvNames));
/** Copy of env without the server's per-launch API access token and Royal-Sky key (any letter case): child processes never see them. */
export function stripAccessToken(env = process.env) {
  const out = { ...env };
  for (const k of Object.keys(out)) if (OWN_SECRETS.includes(k.toUpperCase())) delete out[k];
  return out;
}

/** PowerShell arguments that never show a window or read a profile. extraArgs are appended. */
export function psHiddenArgs(extraArgs = []) {
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", ...extraArgs];
}

/** Quote one argument for a cmd.exe /s /c line. Throws on metacharacters (prompts must go through stdin). */
export function cmdQuote(a) {
  const s = String(a);
  if (/[\r\n"%^&|<>!]/.test(s)) throw new Error("unsafe argument for a .cmd shim (prompts must go through stdin)");
  return /[\s]/.test(s) || s === "" ? `"${s}"` : s;
}

const SHIM_MAX_BYTES = 64 * 1024;

/**
 * Find the Node entry script a npm / pnpm / yarn `.cmd` shim launches. Recognises the common forms:
 *   "%_prog%"  "%dp0%\node_modules\pkg\cli.js" %*
 *   "%~dp0\node.exe"  "%~dp0\..\pkg\bin\cli.js" %*
 *   node  "%~dp0\..\pkg\bin\cli.mjs" %*
 * Returns the absolute script path, or null when the shim does not run a Node script.
 */
export function parseNodeShim(text, shimPath) {
  const s = String(text || "");
  if (!/\bnode(?:\.exe)?\b|%_prog%/i.test(s)) return null;
  const m = /"%~?dp0%?\\?([^"%]+?\.(?:c|m)?js)"/i.exec(s);
  if (!m) return null;
  const rel = m[1].replace(/[\\/]+/g, path.sep);
  return path.resolve(path.dirname(shimPath), rel);
}

const EXE_SHIM_LINE_RE = /^@?"%~?dp0%?\\?([^"%&|<>^!]+?\.exe)"\s+%\*$/i;
/** Every other line npm writes into such a shim. A line that is not here may set something the program needs: then cmd.exe runs the file. */
const SHIM_LINE_RE = /^(?:@?echo off|goto start|:find_dp0|set dp0=%~dp0|exit \/b(?: %errorlevel%)?|:start|@?setlocal|@?endlocal|call :find_dp0)?$/i;
/**
 * v1.1.10: the program an npm shim starts when the package brings a real .exe:  "%dp0%\node_modules\pkg\bin\tool.exe" %*
 * Returns the absolute path, or null for every other batch file (also when it does anything else besides).
 */
export function parseExeShim(text, shimPath) {
  let rel = null;
  for (const raw of String(text || "").replace(/^\ufeff/, "").split(/\r?\n/)) {
    const line = raw.trim();
    const m = EXE_SHIM_LINE_RE.exec(line);
    if (m && rel === null) rel = m[1];
    else if (m || !SHIM_LINE_RE.test(line)) return null;
  }
  if (!rel || /^node\.exe$/i.test(rel.split(/[\\/]/).pop())) return null;
  return path.resolve(path.dirname(shimPath), rel.replace(/[\\/]+/g, path.sep));
}

/**
 * Resolve how to launch `file args` without a console window.
 * Returns { file, args, direct, viaCmd, windowsVerbatimArguments? }:
 *  - direct: true  -> a Node `.cmd` shim resolved to { file: node, args: [script, ...args] }, or the .exe an npm shim starts (cmd.exe NEVER spawned)
 *  - viaCmd: true  -> non-Node batch file, run through cmd.exe /d /s /c (verbatim, safely quoted)
 *  - otherwise     -> unchanged (a real .exe or a POSIX binary)
 */
export function resolveDirectCommand(file, args = [], { platform = process.platform, readFile = (p) => fs.readFileSync(p, "utf8"), exists = fs.existsSync, nodePath = process.execPath, comspec = process.env.ComSpec } = {}) {
  const list = Array.isArray(args) ? args.map(String) : [];
  const f = String(file || "");
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(f)) return { file, args: list, direct: false, viaCmd: false };
  let script = null; let exe = null;
  try {
    const text = readFile(f);
    if (typeof text === "string" && text.length <= SHIM_MAX_BYTES) { script = parseNodeShim(text, f); exe = script ? null : parseExeShim(text, f); }
  } catch { script = null; }
  if (script && exists(script)) return { file: nodePath, args: [script, ...list], direct: true, viaCmd: false };
  if (exe && exists(exe)) return { file: exe, args: list, direct: true, viaCmd: false };
  // v1.1.10: only cmd.exe reads these characters. A folder such as "Tom & Jerry" is fine as long as no shell is started.
  if (/[\r\n"%^&|<>!]/.test(f)) throw new Error("unsafe .cmd/.bat path (shell metacharacters not allowed)");
  return {
    file: comspec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${[`"${f}"`, ...list.map(cmdQuote)].join(" ")}"`],
    direct: false, viaCmd: true, windowsVerbatimArguments: true,
  };
}

function hiddenOptions(opts = {}, resolved) {
  const { resolveOptions, execFileImpl, spawnImpl, noHelper, execHelper, reapTree, ...rest } = opts; // eslint-disable-line no-unused-vars
  const env = withZeroFlashEnv(stripAccessToken(rest.env || process.env));
  dropBrandEnv(env, "EXEC_HELPER");
  const out = { ...rest, env, windowsHide: true };
  if (resolved.viaCmd) out.windowsVerbatimArguments = true;
  return out;
}

/**
 * When running inside the Tauri Windows shell, route direct `.exe` spawns through the shell's
 * `--exec-hidden` relay so Windows applies kernel `CREATE_NO_WINDOW` (0x0800_0000) and never
 * creates a flashing ConsoleWindowClass (e.g. for `agy.exe` on Windows 10).
 * v1.2.4: `reapTree: true` adds `--reap-tree`, which makes the relay put the whole tree in a kill-on-close Job Object.
 * It defaults to FALSE and only execHidden() (one-shot probes) turns it on: interactive terminal sessions and bee runs
 * must never force-kill a browser / editor / dev server the user opened from them.
 */
export function wrapWithExecHelper(resolved, opts = {}) {
  const platform = opts.resolveOptions?.platform || process.platform;
  if (platform !== "win32" || opts.noHelper) return resolved;
  // Never rewrite calls when a unit test supplies a mock execFileImpl / spawnImpl without explicitly passing execHelper.
  const helper = opts.execHelper !== undefined
    ? opts.execHelper
    : ((opts.execFileImpl || opts.spawnImpl) ? null : (brandEnv(process.env, "EXEC_HELPER") ?? null));
  if (!helper || resolved.file === helper) return resolved;
  const exists = opts.resolveOptions?.exists || fs.existsSync;
  if (!exists(helper)) return resolved;
  const reap = opts.reapTree === true ? ["--reap-tree"] : [];
  if (resolved.viaCmd) {
    return {
      ...resolved,
      file: helper,
      args: ["--exec-hidden-cmd", ...reap, resolved.file, resolved.args.join(" ")],
      viaCmd: false,
      windowsVerbatimArguments: false,
      viaHelper: true,
    };
  }
  return { ...resolved, file: helper, args: ["--exec-hidden", ...reap, resolved.file, ...resolved.args], viaHelper: true };
}

/**
 * execFile that never flashes a console: windowsHide forced, Node shims run directly, token stripped.
 * One-shot probes only, so the relay always reaps the whole tree (`--reap-tree`) when the command ends.
 */
export function execHidden(file, args = [], opts = {}, cb) {
  if (typeof opts === "function") { cb = opts; opts = {}; }
  const r = wrapWithExecHelper(resolveDirectCommand(file, args, opts.resolveOptions), { ...opts, reapTree: true });
  const impl = opts.execFileImpl || execFile;
  return impl(r.file, r.args, hiddenOptions(opts, r), cb);
}

/** Did a time limit, a cancel or a kill end the command (execFile's error)? Then what it had already printed proves nothing. */
export const wasCut = (err) => Boolean(err) && (err.killed === true || Boolean(err.signal) || err.timedOut === true || ["ETIMEDOUT", "ABORT_ERR"].includes(err.code) || err.name === "AbortError");

/** Promise form of execHidden: resolves { ok, code, stdout, stderr, error, cut? } and never rejects. cut: see wasCut(). */
export function execHiddenAsync(file, args = [], opts = {}) {
  return new Promise((resolve) => {
    try {
      execHidden(file, args, { encoding: "utf8", ...opts }, (err, stdout, stderr) => {
        resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, stdout: String(stdout || ""), stderr: String(stderr || ""), error: err ? String(err.message || err) : null, ...(wasCut(err) ? { cut: true } : {}) });
      });
    } catch (e) { resolve({ ok: false, code: null, stdout: "", stderr: "", error: String(e?.message || e) }); }
  });
}

/** v1.2.2: the only programs launchDesktop() may start. All are GUI-subsystem binaries: no console window exists. */
export const GUI_LAUNCHERS = Object.freeze(["explorer.exe", "rundll32.exe", "open", "xdg-open"]);

/**
 * v1.2.2 smart chat links: start File Explorer / the default browser / the default app. argv only (never a shell),
 * token stripped from env, file restricted to GUI_LAUNCHERS. windowsHide is deliberately FALSE here: Windows passes
 * the STARTUPINFO SW_HIDE on through ShellExecute, so a hidden launch would open the folder / browser / app invisibly.
 * These are GUI programs, so no console window can flash either way.
 */
export function launchDesktop(file, args = [], { verbatim = false, timeout = 20_000, execFileImpl = execFile } = {}, cb = () => {}) {
  if (!GUI_LAUNCHERS.includes(file)) throw new Error(`not a desktop launcher: ${file}`);
  return execFileImpl(file, args.map(String), { windowsHide: false, windowsVerbatimArguments: Boolean(verbatim), env: stripAccessToken(process.env), timeout }, cb);
}

/** spawn that never flashes a console: windowsHide forced, Node shims run directly, token stripped. No `--reap-tree` by default. */
export function spawnHidden(file, args = [], opts = {}) {
  const r = wrapWithExecHelper(resolveDirectCommand(file, args, opts.resolveOptions), { ...opts, reapTree: opts.reapTree === true });
  const impl = opts.spawnImpl || spawn;
  return impl(r.file, r.args, hiddenOptions(opts, r));
}

/**
 * Nearest folder at or above `dir` that holds a `.git` entry (folder or worktree file), or null. Pure fs checks, so
 * idle non-git projects never spawn git.exe.
 */
export function findGitRoot(dir, { exists = fs.existsSync } = {}) {
  if (!dir || typeof dir !== "string") return null;
  let cur = path.resolve(dir);
  if (!exists(cur)) return null;
  for (let i = 0; i < 64; i++) {
    if (exists(path.join(cur, ".git"))) return cur;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
  return null;
}

// ==== Git in the Codex sandbox — trust exactly the folders of this run (WRK-31) ====
/** One folder as a safe.directory value: the real path with forward slashes. null = it could mean more than this one folder. */
function safeDirValue(dir) {
  let real = dir;
  try { real = fs.realpathSync.native(dir); } catch { /* compared as it is */ }
  const v = real.replace(/\\/g, "/");
  if (!v || v.includes("*") || /[\r\n\0]/.test(v)) return null;
  return v.startsWith("//") ? `%(prefix)/${v}` : v; // Git reads a network folder only in this form
}

/** The main checkout a linked worktree belongs to (from its `.git` file), or null for a normal checkout or a submodule. */
function mainRootOfWorktree(root) {
  try {
    const dot = path.join(root, ".git");
    if (!fs.statSync(dot).isFile()) return null;
    const gitDir = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dot, "utf8"))?.[1];
    if (!gitDir) return null;
    const abs = path.resolve(root, gitDir);
    const common = path.resolve(abs, fs.readFileSync(path.join(abs, "commondir"), "utf8").trim());
    return path.basename(common).toLowerCase() === ".git" ? path.dirname(common) : null;
  } catch { return null; }
}

/**
 * v2.12.2 (WRK-31): Codex runs commands on Windows as its own sandbox account, so Git calls the user's repository "dubious"
 * and stops with exit code 128. This trusts exactly two folders, for this one process: the checkout the run works in and, for
 * a linked worktree, the project it belongs to. Never "*", and no config file or file owner is touched. Entries that are
 * already in the environment stay; the new ones follow them without a gap. A broken GIT_CONFIG_COUNT is left as it is.
 */
export function withSafeGitDirs(env, cwd, { platform = process.platform } = {}) {
  const root = platform === "win32" ? findGitRoot(cwd) : null;
  if (!root) return env;
  const read = (name) => { const k = Object.keys(env).find((x) => x.toUpperCase() === name); return k === undefined ? undefined : env[k]; };
  const raw = String(read("GIT_CONFIG_COUNT") ?? "").trim();
  if (raw && !/^\d{1,4}$/.test(raw)) return env;
  let n = Number(raw || 0);
  const known = new Set();
  for (let i = 0; i < n; i++) if (String(read(`GIT_CONFIG_KEY_${i}`)).toLowerCase() === "safe.directory") known.add(read(`GIT_CONFIG_VALUE_${i}`));
  const out = { ...env };
  for (const k of Object.keys(out)) if (k.toUpperCase() === "GIT_CONFIG_COUNT") delete out[k];
  for (const dir of [root, mainRootOfWorktree(root)]) {
    const value = dir && safeDirValue(dir);
    if (!value || known.has(value)) continue;
    known.add(value);
    for (const k of Object.keys(out)) if ([`GIT_CONFIG_KEY_${n}`, `GIT_CONFIG_VALUE_${n}`].includes(k.toUpperCase())) delete out[k]; // a leftover above the old count
    out[`GIT_CONFIG_KEY_${n}`] = "safe.directory";
    out[`GIT_CONFIG_VALUE_${n}`] = value;
    n++;
  }
  if (n || raw) out.GIT_CONFIG_COUNT = String(n);
  return out;
}

/**
 * v2.12.2 (WRK-31): a user can tell Codex to drop every variable with KEY in its name. Then GIT_CONFIG_KEY_n is gone, its value
 * and the count are left, and Git stops at every command. Codex applies `set` after that filter, so only these names are put
 * back; a -c with a full path adds to the user's own policy and replaces nothing in it. The last argument stays "-" (stdin).
 */
export function withCodexGitKeys(args, env) {
  const keys = Object.keys(env).filter((k) => /^GIT_CONFIG_KEY_\d+$/.test(k) && Number(k.slice(15)) < Number(env.GIT_CONFIG_COUNT) && env[k] === "safe.directory");
  return keys.length ? [...args.slice(0, -1), ...keys.flatMap((k) => ["-c", `shell_environment_policy.set.${k}="safe.directory"`]), ...args.slice(-1)] : args;
}
