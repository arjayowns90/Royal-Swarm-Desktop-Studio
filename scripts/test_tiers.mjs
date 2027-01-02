// v2.4.5 test tiers. `npm test` (package.json scripts.test) stays the ONE registry of every suite; this script splits
// that exact list into three disjoint tiers by what each file really does, so no suite can fall between tiers:
//   browser      - launches headless Chrome / Edge (findBrowser() / openCdpPage()); always --test-concurrency=1 so the
//                  image-row / CDP suites never race each other
//   integration  - real HTTP / peer-sync / remote-gateway listeners (create*Server(), .listen()), SQLite, StateStore /
//                  Orchestrator on disk, child processes
//   fast         - guards, static source checks and pure unit tests
// Usage: node scripts/test_tiers.mjs <fast|integration|browser|all> [--list]   |   node scripts/test_tiers.mjs --check
// `all` (npm run test:all) is the safe full-suite runner: one guard gate, then fast, integration and the serial browser
// tier, each started through spawnSync() with an argument ARRAY (no cmd.exe, so no 8,191-character command-line limit
// however many suites are registered); it runs every tier and exits non-zero when any tier failed.
// Every run first fails on any tests/*.test.mjs missing from scripts.test (or a registered file that does not exist),
// then gates on node scripts/run_guards.mjs (WRK-09) before running the tier.
// v1.1.7: right after that gate, and before any test starts, guardSpeedGate() times the guard suite on its own. The
// 2,000 ms budget can only be measured fairly here: inside a tier up to 7 other test files share the processor.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openTestTemp } from "../server/temp_owner.mjs";
import { runGuardsGate, TIME_BUDGET_MS } from "./run_guards.mjs";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TIERS = Object.freeze(["fast", "integration", "browser"]);
/** Every CLI mode: one tier, or `all` (every tier in TIERS order after a single guard gate). */
export const RUN_MODES = Object.freeze([...TIERS, "all"]);
export const BROWSER_TEST_RE = /\bfindBrowser\s*\(|\bopenCdpPage\s*\(|\bwithTestPage\s*\(/;
export const INTEGRATION_TEST_RE = /\bcreate[A-Za-z]*Server\s*\(|\.listen\s*\(|\bstartServer\s*\(|\bstartDemo\s*\(|["']node:sqlite["']|\bnew StateStore\s*\(|\bnew Orchestrator\s*\(|\bcreateServer\s*\(|\bspawn(?:Sync)?\s*\(|\bexecFile(?:Sync)?\s*\(|\bopenDatabase\s*\(|\bmakeHive\s*\(|\bv2120_studio_rig\b/;

/** One fresh, hidden guard run with nothing else going on: { ok, ms } (wall clock, the start of node included). */
function timedGuardRun() {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [path.join(REPO_ROOT, "scripts", "run_guards.mjs"), "--json"], { cwd: REPO_ROOT, stdio: "ignore", windowsHide: true, timeout: 60_000 });
  return { ok: !r.error && r.status === 0, ms: performance.now() - t0 };
}

/**
 * The real speed budget of the guard suite (WRK-09): up to `tries` runs one after another, and one passing run under
 * the budget is enough, so a single busy moment on the PC is no failure. A run that ends with an error is a real guard error: it is
 * never tried again, and failed is true. Returns { ok, times, budgetMs }.
 */
export function guardSpeedGate({ run = timedGuardRun, tries = 3, budgetMs = TIME_BUDGET_MS } = {}) {
  const times = [];
  for (let i = 0; i < tries; i++) {
    const r = run();
    times.push(Math.round(r.ms));
    if (!r.ok) return { ok: false, failed: true, times, budgetMs };
    if (r.ms < budgetMs) return { ok: true, times, budgetMs };
  }
  return { ok: false, times, budgetMs };
}

/** The test files registered in package.json scripts.test, in their registered order. */
export function registeredTests(root = REPO_ROOT) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  return String(pkg.scripts?.test || "").split(/\s+/).filter((a) => /^tests\/[^\s]+\.test\.mjs$/.test(a));
}

/** { unregistered, missing }: tests/*.test.mjs not in scripts.test, and registered files that do not exist. */
export function registrationProblems(root = REPO_ROOT) {
  const reg = registeredTests(root);
  const set = new Set(reg);
  const onDisk = fs.readdirSync(path.join(root, "tests")).filter((f) => f.endsWith(".test.mjs")).map((f) => `tests/${f}`);
  return { unregistered: onDisk.filter((f) => !set.has(f)).sort(), missing: reg.filter((f) => !fs.existsSync(path.join(root, f))) };
}

/**
 * Guard suites always run in the fast tier: they only mention spawn() / StateStore as mutation fixtures, and they are
 * the regression net every tier must keep (WRK-04..WRK-09).
 */
export const FAST_TIER_PINNED = Object.freeze(["tests/guards_mutation.test.mjs", "tests/design_rule_resolver.test.mjs", "tests/v131_gpu_design_rules.test.mjs"]);

/**
 * v2.5.0: explicitly reviewed non-guard suites that construct a JSON-mode StateStore / Orchestrator in a temp dir with
 * in-memory fake runners (no SQLite, no listener, no child process), so they stay in the fast tier by name — never by
 * dodging INTEGRATION_TEST_RE with constructor tricks. A browser marker still wins.
 */
export const FAST_TIER_ALLOWLIST = Object.freeze(["tests/v250_extensions_reach.test.mjs"]);

/** Pure: the tier of one test file from its source text (pinned guard suites are always "fast"). */
export function classifyTest(src, file = "") {
  const rel = String(file).replace(/\\/g, "/");
  if (FAST_TIER_PINNED.includes(rel)) return "fast";
  const s = String(src || "");
  if (BROWSER_TEST_RE.test(s)) return "browser";
  if (FAST_TIER_ALLOWLIST.includes(rel)) return "fast";
  if (INTEGRATION_TEST_RE.test(s)) return "integration";
  return "fast";
}

/** { fast, integration, browser } - disjoint lists whose union is exactly registeredTests(). */
export function tierFiles(root = REPO_ROOT) {
  const out = { fast: [], integration: [], browser: [] };
  for (const f of registeredTests(root)) out[classifyTest(fs.readFileSync(path.join(root, f), "utf8"), f)].push(f);
  return out;
}

/** The exit code of a run: the tests' own failure first. A temp folder that could not be deleted fails a run that passed (DAT-22). */
export const runExitCode = (results, leftover, mode) => (mode === "all" ? (results.some(([, s]) => s !== 0) ? 1 : 0) : results[0][1]) || (leftover ? 1 : 0);

export function tierConcurrency(tier) {
  return tier === "browser" ? 1 : Math.max(2, Math.min(os.availableParallelism?.() || 4, tier === "integration" ? 4 : 8));
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const args = process.argv.slice(2);
  const tier = args.find((a) => !a.startsWith("--"));
  const { unregistered, missing } = registrationProblems();
  if (unregistered.length || missing.length) {
    for (const f of unregistered) console.error(`test tiers: ${f} is not registered in package.json scripts.test`);
    for (const f of missing) console.error(`test tiers: ${f} is registered in package.json scripts.test but does not exist`);
    process.exit(1);
  }
  const tiers = tierFiles();
  if (args.includes("--check")) {
    console.log(`test tiers OK: ${TIERS.map((t) => `${t} ${tiers[t].length}`).join(", ")} (${registeredTests().length} registered, 0 unregistered)`);
    process.exit(0);
  }
  if (!RUN_MODES.includes(tier)) { console.error(`usage: node scripts/test_tiers.mjs <${RUN_MODES.join("|")}> [--list] | --check`); process.exit(2); }
  const modeTiers = tier === "all" ? TIERS : [tier];
  if (args.includes("--list")) { console.log(modeTiers.flatMap((t) => tiers[t]).join("\n")); process.exit(0); }
  const gate = runGuardsGate({ label: `test:${tier}` });
  if (gate !== 0) process.exit(gate);
  const speed = guardSpeedGate();
  if (!speed.ok) {
    console.error(speed.failed ? `test:${tier}: BLOCKED - a guard run on its own ended with an error; run node scripts/run_guards.mjs to see it`
      : `test:${tier}: BLOCKED - no guard run on its own passed in under ${speed.budgetMs} ms (${speed.times.join(", ")} ms); make the guards faster, never raise the budget`);
    process.exit(1);
  }
  // argument array straight to node (never a shell), so the full registered list never hits cmd.exe's length limit
  const runTier = (t) => {
    if (!tiers[t].length) return 0; // an empty tier must not fall back to node --test's default discovery
    const r = spawnSync(process.execPath, ["--test", `--test-concurrency=${tierConcurrency(t)}`, ...tiers[t]], { cwd: REPO_ROOT, stdio: "inherit", windowsHide: true });
    return r.error ? 1 : (r.status ?? 1);
  };
  const temp = openTestTemp(); // DAT-22: every tier runs in one temp folder of this process, which goes whatever happened in it
  let results; let leftover = null;
  try {
    results = modeTiers.map((t) => {
      if (tier === "all") console.log(`\n=== test:all -> ${t} (${tiers[t].length} files, --test-concurrency=${tierConcurrency(t)}) ===`);
      return [t, runTier(t)];
    });
  } finally { leftover = temp.close(); }
  if (leftover) console.error(`\ntest:${tier}: FAILED - ${leftover}`);
  if (tier !== "all") process.exit(runExitCode(results, leftover, tier));
  console.log(`\ntest:all: ${results.map(([t, s]) => `${t} ${s === 0 ? "passed" : `FAILED (exit ${s})`}`).join(", ")}`);
  process.exit(runExitCode(results, leftover, tier));
}
