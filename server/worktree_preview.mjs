// v2.0.0 Phase 2 (Pillar #9): auto-port dev-server previews for isolated git worktrees.
//  - Every preview gets a real OS-allocated free loopback port (bind port 0, read it, close) injected as PORT / HOST.
//  - Children are started ONLY through subprocess.mjs spawnHidden (windowsHide forced, argv only, never a shell).
//  - stdout / stderr are scanned for the URL the dev server actually printed (fallback when it ignores PORT); only
//    loopback URLs are ever accepted, so a preview can never point the app at an external host.
//  - Failure, timeout, early exit, stop() and stopAll() always kill the whole process tree: no orphan servers.
//  - Beta-1 Fix 1: the executable must be a known local dev-server launcher (ALLOWED_PREVIEW_COMMANDS); shells, system
//    tools, inline-code flags (node -e, python -c, ...) and shell metacharacters are rejected before anything spawns.
import fs from "node:fs";
import net from "node:net";
import http from "node:http";
import path from "node:path";
import { spawnHidden, execHiddenAsync } from "./subprocess.mjs";
import { ceilingEnv } from "./internal_dirs.mjs"; // HST-36
import { isUncPath } from "./local_open.mjs";

/** Executable basenames (lower-case, without .exe/.cmd/.bat) a preview may launch. Everything else is rejected. */
export const ALLOWED_PREVIEW_COMMANDS = Object.freeze(new Set([
  "npm", "pnpm", "yarn", "bun", "npx", "node", "vite", "next", "astro", "deno", "python", "python3", "uvicorn",
  "cargo", "go", "ruby", "php", "http-server", "serve", "live-server",
]));

// Inline code-execution flags per interpreter. `short` = single-dash letters (also inside clusters like -pe / -Bc),
// `stop` = short flags that take the rest of the cluster as a value, `long` = --flags (also --flag=value),
// `words` = positional sub-commands that evaluate code, `load` (v1.1.10) = flags that load more code before the script. What stands
// behind the script's own name belongs to the script. v1.1.11: `sub` = sub-commands in front of the script, `bare` = flags
// without a value, so the word behind them is the script.
const PYTHON_EVAL = Object.freeze({ short: "c", stop: "WXm", long: [], words: [], bare: /^-[bBdEiIOPqsSuvx]+$/ });
const INLINE_EVAL = Object.freeze({
  node: { short: "ep", stop: "r", long: ["--eval", "--print"], words: [], load: ["-r", "--require", "--import", "--loader", "--experimental-loader"], bare: /^--(?:watch|watch-preserve-output|inspect|inspect-brk|no-warnings|no-deprecation|trace-warnings|trace-deprecation|enable-source-maps|experimental-strip-types|experimental-transform-types|preserve-symlinks|expose-gc|use-system-ca)$/ },
  bun: { short: "ep", stop: "r", long: ["--eval", "--print"], words: [], load: ["-r", "--require", "--import", "--preload"], sub: ["run", "x"], bare: /^--(?:watch|hot|bun|smol|silent|no-clear-screen)$/ },
  deno: { short: "", stop: "", long: ["--eval"], words: ["eval"], load: ["--import", "--preload", "--require"], sub: ["run", "serve", "task"], bare: /^(?:-A|-q|--quiet|--allow-[a-z-]+|--watch|--no-check|--no-prompt|--no-lock|--cached-only|--unstable[a-z-]*)$/ },
  python: PYTHON_EVAL,
  python3: PYTHON_EVAL,
  py: PYTHON_EVAL,
  pythonw: PYTHON_EVAL,
  ruby: { short: "e", stop: "rIx", long: [], words: [] },
  php: { short: "rRBE", stop: "dcnzt", long: [], words: [] },
});
// Spec list plus the cmd.exe separators/expansions (& ^ %) because .cmd shims are run through cmd.exe /c.
// eslint-disable-next-line no-control-regex
const SHELL_META_RE = /&|\||;|`|\$\(|>|<|\^|%|\r|\n|\0/;

/** Lower-case executable basename without a trailing .exe/.cmd/.bat ("tools/NPX.cmd" -> "npx"). */
export function previewCommandName(cmd) {
  return path.win32.basename(String(cmd ?? "").trim()).toLowerCase().replace(/\.(exe|cmd|bat)$/, "");
}

function inlineEvalHit(spec, arg) {
  if (spec.words.includes(arg)) return arg;
  if (arg.startsWith("--")) {
    const name = arg.split("=", 1)[0];
    return spec.long.includes(name) ? name : null;
  }
  const m = /^-([A-Za-z]+)/.exec(arg);
  if (!m) return null;
  for (const ch of m[1]) {
    if (spec.short.includes(ch)) return `-${ch}`;
    if (spec.stop.includes(ch)) return null;
  }
  return null;
}

/** v1.1.10: a flag that loads code in front of the script ("--import data:...", "-r x", "--loader=x"), or an address that is code itself. */
function loadHit(spec, arg, next) {
  if (/^(?:--?[\w-]+=)?data:/i.test(arg)) return "data:";
  const name = arg.startsWith("--") ? arg.split("=", 1)[0].replace(/_/g, "-") : arg.slice(0, 2);
  if (!spec.load?.includes(name)) return null;
  const what = arg.startsWith("--") ? (arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : next) : arg.slice(2) || next;
  return what === "dotenv/config" ? null : name; // the usual way to read a project's .env file: the one module that may load first
}

/**
 * v1.1.10: npm, npx and pnpm can run a line of code themselves: "npx -c <code>", "npm exec --call=<code>", "pnpm exec -c <code>".
 * Their own flags end at "--", and for npx and pnpm at the command they start: "npx vite -c my.config.js" stays allowed.
 */
const RUNNER_WORDS = Object.freeze({ npm: null, npx: [], pnpm: ["exec", "dlx", "x", "run", "run-script"] });
const NO_VALUE_FLAGS = new Set(["-y", "--yes", "--no", "--no-install", "-q", "--quiet", "-s", "--silent", "--prefer-offline", "--prefer-online", "--offline", "--ignore-existing"]);
function runnerCallHit(name, args) {
  if (!Object.hasOwn(RUNNER_WORDS, name)) return null;
  const words = RUNNER_WORDS[name];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return null;
    if (arg.startsWith("-")) {
      const flag = arg.replace(/^-+/, "").split("=", 1)[0];
      if (["c", "cal", "call", "shell-mode"].includes(flag) || (/^-[A-Za-z]{2,4}$/.test(arg) && arg.includes("c"))) return arg.split("=", 1)[0].slice(0, 20);
    } else if (words && !words.includes(arg) && (i === 0 || !args[i - 1].startsWith("-") || NO_VALUE_FLAGS.has(args[i - 1]))) return null;
  }
  return null;
}

// ---- v1.1.11: the shapes a preview command may have. The checks above know the bad flags; these know the good commands, so a
// tool that starts other programs (tsx, a shell, a package from the internet) is refused without being on any list.
/** The only programs npx, exec, dlx and x may start: dev servers, and Node with a script of the project. */
const EXEC_TARGETS = new Set(["vite", "next", "astro", "http-server", "serve", "live-server", "node"]);
const PYTHON_MODULES = new Set(["http.server", "uvicorn", "flask", "gunicorn"]);
/** pnpm, yarn and bun take a bare word for a program too when no script has that name: never a shell or something that runs code or other programs. */
const NEVER_BARE = new Set(["cmd", "powershell", "pwsh", "bash", "sh", "zsh", "dash", "ksh", "fish", "wsl", "tsx", "ts-node", "ts-node-esm", "ts-node-dev", "nodemon", "electron", "vite-node", "babel-node", "swc-node", "esrun", "esno", "jiti", "zx", "coffee",
  "python", "python3", "py", "pythonw", "ruby", "perl", "php", "deno", "cscript", "wscript", "mshta", "rundll32", "npm", "npx", "pnpm", "pnpx", "yarn", "bun", "bunx", "corepack", "concurrently", "cross-env", "cross-env-shell", "env-cmd", "dotenv"]);
const flagsOf = (...names) => new Set(names);
const SCOPE_FLAGS = ["--if-present", "--workspaces", "-ws", "--recursive", "-r", "--parallel", "--stream"];
/** plain = flags without a value, value = flags with any value, dir = flags with a folder inside the project, pkg = flags that name a package to run. */
const RUNNERS = Object.freeze({
  npm: { exec: ["exec", "x"], run: ["run", "run-script"], only: ["start", "test", "t"], plain: flagsOf(...SCOPE_FLAGS), value: flagsOf("-w", "--workspace"), dir: flagsOf("-C", "--prefix"), pkg: flagsOf("-p", "--package") },
  npx: { exec: [], run: [], plain: flagsOf(...SCOPE_FLAGS), value: flagsOf("-w", "--workspace"), dir: flagsOf("--prefix"), pkg: flagsOf("-p", "--package") },
  pnpm: { exec: ["exec", "dlx", "x"], run: ["run", "run-script"], plain: flagsOf(...SCOPE_FLAGS, "-w", "--workspace-root"), value: flagsOf("-F", "--filter"), dir: flagsOf("-C", "--dir"), pkg: flagsOf("--package"),
    never: ["add", "approve-builds", "c", "ci", "config", "create", "deploy", "env", "fetch", "i", "import", "init", "install", "install-test", "it", "link", "ln", "pack", "patch", "patch-commit", "plugin", "publish", "rb", "rebuild", "remove", "rm", "self-update", "set", "setup", "store", "un", "uninstall", "unlink", "up", "update", "upgrade"] },
  yarn: { exec: ["exec", "dlx", "x"], run: ["run"], plain: flagsOf(...SCOPE_FLAGS), value: flagsOf(), dir: flagsOf("--cwd"), pkg: flagsOf("-p", "--package"),
    never: ["add", "autoclean", "cache", "config", "create", "global", "import", "init", "install", "link", "npm", "pack", "patch", "patch-commit", "plugin", "policies", "publish", "rebuild", "remove", "set", "unlink", "unplug", "up", "upgrade", "upgrade-interactive", "workspaces"] },
  bun: { exec: ["x"], run: ["run"], plain: flagsOf(...SCOPE_FLAGS, "--watch", "--hot", "--bun", "--smol", "--no-clear-screen"), value: flagsOf("-F", "--filter", "--port"), dir: flagsOf("--cwd", "--env-file"), pkg: flagsOf(),
    never: ["a", "add", "audit", "build", "c", "create", "exec", "i", "init", "install", "link", "patch", "patch-commit", "pm", "publish", "remove", "repl", "rm", "unlink", "update", "upgrade"] },
});
const notAllowed = (what) => `command not allowed for previews: ${String(what || "(empty)").slice(0, 40)}`;
const badFlag = (arg) => `runner flag not allowed for previews: ${arg.split("=", 1)[0].slice(0, 40)}`;
/** "vite" or "vite@5.4.1": no path ("vite@.."), no address, no archive and no other name for the package. Node only without a version: "node@20" is a package that brings its own Node. */
const isExecTarget = (word) => { const m = /^([a-z-]+)(?:@(?!.*\.(?:tgz|tar|tar\.gz)$)[A-Za-z0-9][\w.~*-]*)?$/i.exec(word); return Boolean(m) && EXEC_TARGETS.has(m[1]) && (m[1] !== "node" || word === "node"); };
/** "python3.12" is Python too. */
const isNeverBare = (word) => { const n = previewCommandName(word); return NEVER_BARE.has(n) || /^pythonw?[\d.]+$/.test(n); };
const isInside = (p) => Boolean(p) && !/^(?:[A-Za-z]:|[\\/~-])/.test(p) && !p.split(/[\\/]/).includes("..");

function runnerShape(name, argv) {
  const r = RUNNERS[name];
  let mode = name === "npx" ? "exec" : null; // exec = the next word is a program, run = it is a script name
  let done = false; // the program or script is known. npm still reads every flag up to "--" itself, the others do not
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      if (done) return null;
      if (mode === "exec") return isExecTarget(argv[i + 1] || "") ? null : notAllowed(argv[i + 1]);
      continue;
    }
    if (arg.startsWith("-")) {
      const flag = arg.split("=", 1)[0];
      if (NO_VALUE_FLAGS.has(flag) || r.plain.has(flag)) continue;
      if (!r.value.has(flag) && !r.dir.has(flag) && !r.pkg.has(flag)) return badFlag(arg);
      const value = arg.includes("=") ? arg.slice(flag.length + 1) : argv[++i] ?? "";
      if (r.dir.has(flag) && !isInside(value)) return badFlag(arg);
      if (r.pkg.has(flag) && !isExecTarget(value)) return notAllowed(value);
      continue;
    }
    if (done) continue;
    if (mode === "exec") { if (!isExecTarget(arg)) return notAllowed(arg); done = true; }
    else if (mode === null && r.exec.includes(arg)) mode = "exec";
    else if (mode === null && r.run.includes(arg)) mode = "run";
    else if (name === "npm") { if (mode === null && !r.only.includes(arg)) return notAllowed(`npm ${arg}`); done = true; }
    else if (name === "yarn" && mode === null && arg === "workspace") i++; // yarn workspace <name> <command>
    else {
      if (isNeverBare(arg) || (mode === null && r.never.includes(arg))) return notAllowed(`${name} ${arg}`);
      done = true;
    }
    if (done && name !== "npm") return null;
  }
  if (mode === "exec" && !done) return notAllowed(""); // npx without a program opens a shell
  return name === "yarn" && !done && mode === null ? notAllowed("yarn install") : null; // that is what a bare yarn does
}

/** python -m <module>: only servers. Everything behind the module or the script is its own. */
function pythonShape(argv) {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("-")) return null;
    if (arg.startsWith("--")) { // v1.1.11: a flag nobody knows may take the next word, and then "-m" behind that word is Python's own
      if (arg === "--check-hash-based-pycs") i++;
      else if (!/^--(?:check-hash-based-pycs=.*|help|version)$/.test(arg)) return badFlag(arg);
      continue;
    }
    const at = arg.slice(1).search(/[mWX]/);
    if (at < 0) continue;
    const value = arg.slice(at + 2) || argv[++i] || "";
    if (arg[at + 1] === "m") return PYTHON_MODULES.has(value) ? null : notAllowed(`python -m ${value}`);
  }
  return null;
}

function denoShape(argv) {
  const at = argv.findIndex((a) => !a.startsWith("-"));
  if (at < 0) return notAllowed("deno without a script");
  if (argv[at] === "task") return null;
  const sub = ["run", "serve"].includes(argv[at]);
  if (!sub && !/^[^:]+\.[cm]?[jt]sx?$/i.test(argv[at])) return notAllowed(`deno ${argv[at]}`);
  const remote = (v) => /^(?:https?|jsr|npm|file|blob):/i.test(v);
  for (const [i, arg] of argv.entries()) {
    if (arg.startsWith("-")) { if (arg.includes("=") && remote(arg.slice(arg.indexOf("=") + 1))) return notAllowed(arg); continue; }
    if (i === at) { if (sub) continue; return null; }
    if (remote(arg) && !(arg.startsWith("npm:") && arg !== "npm:node" && isExecTarget(arg.slice(4)))) return notAllowed(arg);
    const before = argv[i - 1];
    if (!before.startsWith("-") || before.includes("=") || INLINE_EVAL.deno.bare.test(before)) return null; // the script; behind another flag it may be that flag's value
  }
  return null;
}

/** null when the command has one of the known shapes. Servers that are started directly (vite, uvicorn, ...) and Node need no more than the checks above. */
function shapeError(name, argv) {
  if (Object.hasOwn(RUNNERS, name)) return runnerShape(name, argv);
  if (name === "python" || name === "python3") return pythonShape(argv);
  if (name === "deno") return denoShape(argv);
  if (name === "ruby") return argv[0]?.startsWith("-") ? badFlag(argv[0]) : null;
  if (name === "php") {
    for (let i = 0; i < argv.length && argv[i].startsWith("-"); i++) {
      if (/^(?:-[St]|--server|--docroot)$/.test(argv[i])) i++;
      else if (!/^(?:-[St].|--server=|--docroot=)/.test(argv[i])) return badFlag(argv[i]);
    }
    return null;
  }
  if (name !== "cargo" && name !== "go") return null;
  const own = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;
  const config = name === "cargo" && own.find((a) => /^(?:--config(?:=|$)|-Z)/.test(a));
  if (config) return badFlag(config);
  const at = own.findIndex((a) => !a.startsWith("-"));
  if (at >= 0 && own[at] !== "run" && !(name === "cargo" && own[at] === "r")) return notAllowed(`${name} ${own[at]}`);
  if (name === "cargo") return null;
  for (const [i, arg] of own.entries()) {
    if (/^--?(?:exec|toolexec)(?:=|$)/.test(arg) || /-extld\b/.test(arg)) return badFlag(arg);
    if (i <= at || arg.startsWith("-")) continue;
    if (arg.includes("@")) return notAllowed(`go run ${arg}`); // a package from the internet
    if (/^\.|\.go$/.test(arg) || !own[i - 1].startsWith("-")) return null; // the package; what follows belongs to the program
  }
  return null;
}

/** v1.1.11: variables that put code or another program in front of the preview, whoever set them. Compared without case, as Windows does. */
const CODE_ENV = new Set(["NODE_OPTIONS", "NODE_REPL_EXTERNAL_MODULE", "PYTHONSTARTUP", "RUBYOPT", "PERL5OPT", "BUN_OPTIONS"]);
const CODE_CONFIG_RE = /^P?NPM_CONFIG_(?:NODE_OPTIONS|SCRIPT_SHELL|SHELL|SHELL_EMULATOR|CALL|C|USERCONFIG|GLOBALCONFIG|NODE_GYP|GIT|ONLOAD_SCRIPT|INIT_MODULE|EDITOR|BROWSER|VIEWER|PACKAGE|PREFIX|LOCAL_PREFIX|NODE_LOADER|PNPMFILE|GLOBAL_PNPMFILE)$/;
/** -> { env, dropped }: a copy without them, and the names that were left out. */
export function safePreviewEnv(env = {}) {
  const out = {}; const dropped = [];
  for (const [key, value] of Object.entries(env || {})) {
    const name = key.toUpperCase().replace(/-/g, "_");
    if (CODE_ENV.has(name) || CODE_CONFIG_RE.test(name)) dropped.push(key); else out[key] = value;
  }
  return { env: out, dropped };
}

/**
 * Validate a preview launch. Returns null when allowed, otherwise a human-readable reason. Rules: the executable
 * basename must be in ALLOWED_PREVIEW_COMMANDS; no shell metacharacters in cmd or any arg; no inline code-execution
 * flags for node/bun/deno/python/ruby/php — including when a wrapper (npx node -e ..., npm exec -- python -c ...) runs them;
 * and (v1.1.11) one of the known command shapes, see shapeError().
 */
export function validatePreviewCommand(cmd, args = []) {
  if (typeof cmd !== "string" || !cmd.trim()) return "cmd is required";
  if (!Array.isArray(args)) return "args must be an array";
  if (SHELL_META_RE.test(cmd)) return "cmd contains shell metacharacters";
  const name = previewCommandName(cmd);
  if (!ALLOWED_PREVIEW_COMMANDS.has(name)) return `command not allowed for previews: ${name.slice(0, 40) || "(empty)"}`;
  const argv = args.map(String);
  const call = runnerCallHit(name, argv);
  if (call) return `inline code execution flag not allowed for previews: ${call}`;
  let spec = INLINE_EVAL[name] || null;
  let script = false; // the script's own name was seen
  for (const [i, arg] of argv.entries()) {
    if (SHELL_META_RE.test(arg)) return "args contain shell metacharacters";
    if (spec && script) continue; // v1.1.11: "node ./a.js -e x": -e belongs to a.js
    const nestedName = previewCommandName(arg.replace(/^npm:/i, "").replace(/@[\w.~*-]+$/, "")); // "node@20" and "npm:node" are Node too
    const nested = Object.hasOwn(INLINE_EVAL, nestedName) ? INLINE_EVAL[nestedName] : null;
    if (nested && !arg.startsWith("-")) { spec = nested; script = false; continue; }
    const hit = spec && (inlineEvalHit(spec, arg) || loadHit(spec, arg, argv[i + 1]));
    if (hit) return `inline code execution flag not allowed for previews: ${hit}`;
    if (!spec) continue;
    const before = argv[i - 1] || "";
    if (spec === PYTHON_EVAL && (/^-[bBdEiIOPqsSuvx]*m./.test(arg) || /^-[bBdEiIOPqsSuvx]*m$/.test(before))) script = true; // python -m <module> <its own arguments>; not "-Wmodule", where the m belongs to the value of -W
    else if (!arg.startsWith("-") && !spec.sub?.includes(arg) && (!before.startsWith("-") || before === "--" || before.includes("=") || spec.bare?.test(before))) script = true; // behind any other flag it may be that flag's value
  }
  return shapeError(name, argv);
}

/** v2.4: package.json scripts a one-click Preview may run, in preference order (as `npm run <name>`). */
export const PREVIEW_SCRIPT_NAMES = Object.freeze(["dev", "start", "preview", "serve"]);

/**
 * v2.4 Wave C1: pick the preview command for a worktree from its own package.json — `npm run <dev|start|preview|serve>`
 * — and validate it through validatePreviewCommand(). Script BODIES are never read into argv here (npm runs the
 * project's own script). Returns { cmd, args, script } or null when the folder has no usable script.
 */
export function detectPreviewCommand(worktreePath, { readFile = (f) => fs.readFileSync(f, "utf8") } = {}) {
  if (typeof worktreePath !== "string" || !path.isAbsolute(worktreePath) || isUncPath(worktreePath)) return null;
  let pkg;
  try {
    const text = readFile(path.join(worktreePath, "package.json"));
    if (typeof text !== "string" || text.length > 1024 * 1024) return null;
    pkg = JSON.parse(text.replace(/^\uFEFF/, "")); // v1.1.10: some editors save a byte mark; the file itself is not changed
  } catch { return null; }
  const scripts = pkg && typeof pkg === "object" && pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : null;
  if (!scripts) return null;
  for (const name of PREVIEW_SCRIPT_NAMES) {
    if (typeof scripts[name] !== "string" || !scripts[name].trim()) continue;
    const args = ["run", name];
    if (validatePreviewCommand("npm", args) === null) return { cmd: "npm", args, script: name };
  }
  return null;
}

const LOG_LINES = 40;
const LOG_LINE_MAX = 500;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PORT_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** Bind a throwaway server to port 0 on host, read the port the OS picked, close it, return the port. */
export function allocateFreePort({ host = "127.0.0.1" } = {}) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", reject);
    srv.listen({ port: 0, host, exclusive: true }, () => {
      const addr = srv.address();
      const port = addr && typeof addr === "object" ? addr.port : 0;
      srv.close((err) => {
        if (err) return reject(err);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return reject(new Error("could not allocate a free port"));
        resolve(port);
      });
    });
  });
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

function normalizeLoopbackHost(host) {
  const h = String(host || "").toLowerCase();
  if (h === "localhost") return "localhost";
  if (h === "0.0.0.0" || h === "[::]" || h === "127.0.0.1") return "127.0.0.1";
  if (h === "[::1]") return "localhost";
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) && h.split(".").every((n) => Number(n) <= 255)) return h;
  return null;
}

function validPort(p) {
  const n = Number(p);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/**
 * Parse a dev-server log line (Vite, Next.js, Astro, webpack, generic) into a normalized loopback URL
 * `http://127.0.0.1:<port>/` or `http://localhost:<port>/`. 0.0.0.0 / [::] map to 127.0.0.1. External hosts are
 * ignored. Returns null when the text holds no usable loopback URL or "listening on port N" phrase.
 */
export function parseListeningUrl(text) {
  if (text == null) return null;
  const s = String(text).replace(ANSI_RE, "").slice(0, 4096);
  const urlRe = /\bhttps?:\/\/(\[[0-9a-f:]+\]|[A-Za-z0-9.-]+):(\d{1,5})(?=[/\s"'`)\],;]|$)/gi;
  let m;
  while ((m = urlRe.exec(s))) {
    const host = normalizeLoopbackHost(m[1]);
    const port = validPort(m[2]);
    if (host && port) return `http://${host}:${port}/`;
  }
  const phrase = /\b(?:listening|running|started|serving|ready|available)\b[^\n]{0,60}?\bport\b\s*[:=]?\s*(\d{2,5})\b/i.exec(s);
  if (phrase) {
    const port = validPort(phrase[1]);
    if (port) return `http://127.0.0.1:${port}/`;
  }
  return null;
}

function probeOnce(url, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    let req = null;
    const finish = (v) => { if (done) return; done = true; try { req?.destroy(); } catch { /* ignore */ } resolve(v); };
    try {
      req = http.get(url, { agent: false, timeout: Math.max(50, timeoutMs), headers: { Connection: "close" } }, (res) => {
        const status = res.statusCode || 0;
        res.resume();
        res.on("error", () => {});
        finish({ status });
      });
      req.on("timeout", () => finish({ error: "timeout" }));
      req.on("error", (e) => finish({ error: String(e?.code || e?.message || e) }));
    } catch (e) { finish({ error: String(e?.message || e) }); }
  });
}

/**
 * Poll url with http.get until any response with status < 500 arrives. `url` may also be a function returning the
 * current URL (used by the preview manager when the dev server prints a different port). Never rejects.
 * Resolves { ok: true, status, url } or { ok: false, reason: "timeout" | "aborted" | "invalid url" }.
 */
export function waitForHttpReady(url, { timeoutMs = 15000, intervalMs = 200, signal } = {}) {
  const current = typeof url === "function" ? url : () => url;
  return new Promise((resolve) => {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    let timer = null;
    let settled = false;
    const settle = (v) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      resolve(v);
    };
    const onAbort = () => settle({ ok: false, reason: "aborted" });
    if (signal?.aborted) return settle({ ok: false, reason: "aborted" });
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const tick = async () => {
      timer = null;
      if (settled) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return settle({ ok: false, reason: "timeout" });
      const u = current();
      let parsed = null;
      try { parsed = new URL(u); } catch { /* invalid */ }
      if (!parsed || parsed.protocol !== "http:") return settle({ ok: false, reason: "invalid url" });
      const r = await probeOnce(u, Math.min(2000, remaining));
      if (settled) return;
      if (r.status && r.status < 500) return settle({ ok: true, status: r.status, url: u });
      const wait = Math.min(Math.max(10, intervalMs), Math.max(0, deadline - Date.now()));
      if (wait <= 0 && Date.now() >= deadline) return settle({ ok: false, reason: "timeout" });
      timer = setTimeout(tick, wait);
    };
    tick();
  });
}

/** Default tree kill: hidden `taskkill /T /F` on Windows (no console flash), process-group SIGKILL elsewhere. */
export async function killPreviewTree(pid) {
  if (!pid) return { ok: false, error: "no pid" };
  if (process.platform === "win32") {
    const r = await execHiddenAsync("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 10_000 });
    return { ok: r.ok, error: r.ok ? null : (r.stderr || r.error || "").trim().slice(0, 200) };
  }
  let ok = false;
  try { process.kill(-pid, "SIGKILL"); ok = true; } catch { /* no group */ }
  try { process.kill(pid, "SIGKILL"); ok = true; } catch { /* gone */ }
  return { ok, error: null };
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve(true);
    const t = setTimeout(() => resolve(false), timeoutMs);
    t.unref?.();
    child.once("exit", () => { clearTimeout(t); resolve(true); });
  });
}

/**
 * Preview manager. spawnImpl(file, args, opts) defaults to spawnHidden; killImpl(pid) defaults to killPreviewTree.
 */
export function createPreviewManager({ spawnImpl = spawnHidden, killImpl = killPreviewTree, allocatePort = allocateFreePort, maxPreviews = 6 } = {}) {
  const active = new Map();

  const snapshot = (r) => ({
    id: r.id, worktreePath: r.worktreePath, url: r.url, port: r.port, pid: r.pid,
    status: r.status, startedAt: r.startedAt, logs: r.logs.slice(),
  });

  function pushLog(rec, line) {
    const l = String(line).replace(ANSI_RE, "").replace(/\s+$/, "");
    if (!l) return;
    rec.logs.push(l.length > LOG_LINE_MAX ? l.slice(0, LOG_LINE_MAX) : l);
    if (rec.logs.length > LOG_LINES) rec.logs.splice(0, rec.logs.length - LOG_LINES);
    if (!rec.urlFromLog) {
      const u = parseListeningUrl(l);
      if (u) { rec.url = u; rec.urlFromLog = true; }
    }
  }

  function attachStream(rec, stream) {
    if (!stream) return;
    let buf = "";
    stream.setEncoding?.("utf8");
    stream.on("data", (chunk) => {
      buf += String(chunk);
      const parts = buf.split(/\r?\n|\r/);
      buf = parts.pop() || "";
      if (buf.length > 8192) { parts.push(buf); buf = ""; }
      for (const p of parts) pushLog(rec, p);
    });
    stream.on("end", () => { if (buf) pushLog(rec, buf); buf = ""; });
    stream.on("error", () => {});
  }

  async function teardown(rec) {
    rec.stopping = true;
    const child = rec.child;
    if (child && child.exitCode === null && child.signalCode === null && rec.pid) {
      try { await killImpl(rec.pid); } catch { /* ignore */ }
      await waitForExit(child, 5000);
    }
    for (const s of [child?.stdin, child?.stdout, child?.stderr]) { try { s?.destroy(); } catch { /* ignore */ } }
    if (active.get(rec.id) === rec) active.delete(rec.id);
  }

  async function start({ id, worktreePath, cmd, args = [], env = {}, portEnvVar = "PORT", readyTimeoutMs = 15000 } = {}) {
    if (typeof id !== "string" || !ID_RE.test(id)) throw new Error("invalid preview id");
    if (typeof worktreePath !== "string" || !worktreePath.trim()) throw new Error("worktreePath is required");
    if (isUncPath(worktreePath)) throw new Error("UNC worktree paths are not allowed");
    if (typeof cmd !== "string" || !cmd.trim()) throw new Error("cmd is required");
    if (!Array.isArray(args)) throw new Error("args must be an array");
    const cmdError = validatePreviewCommand(cmd, args);
    if (cmdError) throw new Error(cmdError);
    if (typeof portEnvVar !== "string" || !PORT_ENV_RE.test(portEnvVar)) throw new Error("invalid portEnvVar");
    if (active.has(id)) throw new Error(`preview already running: ${id}`);
    if (active.size >= maxPreviews) throw new Error(`too many previews (max ${maxPreviews})`);

    const rec = {
      id, worktreePath, url: null, port: null, pid: null, status: "starting",
      startedAt: new Date().toISOString(), logs: [], child: null, urlFromLog: false, stopping: false, exited: false,
    };
    active.set(id, rec); // reserve the slot before any await so cap / duplicate checks hold under concurrency
    const fail = async (reason) => {
      rec.status = "failed";
      if (reason) pushLog(rec, `[preview] ${reason}`);
      await teardown(rec);
      return { ...snapshot(rec), reason };
    };

    try { rec.port = await allocatePort(); } catch (e) { return fail(`port allocation failed: ${e?.message || e}`); }
    if (rec.stopping) return { ...snapshot(rec), status: "failed", reason: "stopped" }; // v1.1.10: Stop came while the port was looked for, and its slot is free already
    rec.url = `http://127.0.0.1:${rec.port}/`;
    const { env: cleanEnv, dropped } = safePreviewEnv({ ...process.env, ...env });
    if (dropped.length) pushLog(rec, `[preview] ignored env: ${[...new Set(dropped)].join(", ")}`); // names only, never a value
    const childEnv = { ...cleanEnv, ...ceilingEnv(worktreePath, cleanEnv), [portEnvVar]: String(rec.port), HOST: "127.0.0.1" };
    const spawnOpts = { cwd: worktreePath, env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true };
    if (process.platform !== "win32") spawnOpts.detached = true; // own process group so the tree can be killed

    // v1.1.11: Windows starts no bare "npm" without a shell: find the real file (npm.cmd) on PATH first. Only its name is checked
    // again, because its folder may hold any character ("Tom & Jerry"). A test's own spawnImpl still gets what was asked for.
    let file = cmd;
    if (spawnImpl === spawnHidden) {
      try {
        const { resolveExecutable } = await import("./hill_verify.mjs");
        file = resolveExecutable(cmd, { cwd: worktreePath, env: childEnv });
      } catch (e) { return fail(`command not found: ${previewCommandName(cmd)} (${e?.message || e})`); }
      if (rec.stopping) return { ...snapshot(rec), status: "failed", reason: "stopped" };
      if (!file) return fail(`command not found: ${previewCommandName(cmd)}`);
      if (file !== process.execPath && !ALLOWED_PREVIEW_COMMANDS.has(previewCommandName(file))) return fail(notAllowed(previewCommandName(file)));
    }

    const ac = new AbortController();
    let child;
    try { child = spawnImpl(file, args.map(String), spawnOpts); } catch (e) { return fail(`spawn failed: ${e?.message || e}`); }
    rec.child = child;
    rec.pid = child?.pid ?? null;
    let exitReason = null;
    child.on?.("error", (e) => { exitReason = `process error: ${e?.message || e}`; rec.exited = true; ac.abort(); });
    child.on?.("exit", (code, sig) => {
      rec.exited = true;
      exitReason = exitReason || `process exited (${sig || code})`;
      ac.abort();
      if (!rec.stopping && rec.status === "ready") { rec.status = "exited"; if (active.get(id) === rec) active.delete(id); }
    });
    attachStream(rec, child.stdout);
    attachStream(rec, child.stderr);

    const r = await waitForHttpReady(() => rec.url, { timeoutMs: readyTimeoutMs, signal: ac.signal });
    if (rec.stopping) return { ...snapshot(rec), status: "failed", reason: "stopped" };
    if (!r.ok) return fail(r.reason === "aborted" ? (exitReason || "aborted") : `not ready: ${r.reason}`);
    if (rec.exited) return fail(exitReason || "process exited");
    rec.url = r.url;
    rec.status = "ready";
    return { id, url: rec.url, port: rec.port, pid: rec.pid, status: rec.status, startedAt: rec.startedAt };
  }

  async function stop(id) {
    const rec = active.get(id);
    if (!rec) return { ok: true, stopped: false };
    active.delete(id);
    await teardown(rec);
    rec.status = "stopped";
    return { ok: true, stopped: true };
  }

  async function stopAll() {
    const ids = [...active.keys()];
    const results = await Promise.all(ids.map((id) => stop(id)));
    return { ok: true, stopped: results.filter((r) => r.stopped).length };
  }

  return {
    start, stop, stopAll,
    list: () => [...active.values()].map(snapshot),
    get: (id) => { const r = active.get(id); return r ? snapshot(r) : null; },
  };
}
