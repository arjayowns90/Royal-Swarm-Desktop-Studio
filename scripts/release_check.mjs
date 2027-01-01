#!/usr/bin/env node
// WRK-43: the full test pass every release needs, patches included.
//   npm run release:check     on a clean, committed tree, with nothing else heavy running
//
// It deletes the old receipt, runs the whole test:all and cargo test, and only when both passed and the tree is still the same writes
// .git/rsds-test-receipt.json. scripts/publish_release.mjs refuses to publish without a receipt for exactly the files of HEAD. The receipt
// lies inside .git, so it never makes the tree dirty. It prevents mistakes, not a forged file, and it says nothing about the installer:
// run npm run release:build right after it. Node built-ins only: the guard judges this file as the scanned text has it.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const RECEIPT_NAME = "rsds-test-receipt.json";
export const RECEIPT_VERSION = 1;
/** Fewest mutation cases tests/guards_mutation.test.mjs may hold. Only ever raised. A long account name adds one more case on some PCs. */
export const MUTATION_CASE_FLOOR = 1887;
export const RELEASE_TIERS = Object.freeze(["fast", "integration", "browser"]);
/** What a full pass is. No filter, no tier left out. */
export const RELEASE_RUNS = Object.freeze({
  testAll: Object.freeze({ command: "node", args: Object.freeze(["scripts/test_tiers.mjs", "all"]), cwd: ".", limitMs: 90 * 60_000 }),
  cargo: Object.freeze({ command: "cargo", args: Object.freeze(["test", "--locked"]), cwd: "src-tauri", limitMs: 45 * 60_000 }),
});

const repoRoot = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const gitRunner = (root) => (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, maxBuffer: 8 * 1024 * 1024 }).trim();
const TREE_RE = /^[0-9a-f]{40,64}$/;

/** { tree, clean, gitDir } of the repository. tree = the id of the exact content of HEAD, so the same files committed again stay valid. */
export function treeState(git) {
  return { tree: git(["rev-parse", "HEAD^{tree}"]), clean: git(["status", "--porcelain"]) === "", gitDir: git(["rev-parse", "--absolute-git-dir"]) };
}

/** Everything that is wrong with a receipt for this tree. An empty list = this exact content passed everything. */
export function receiptProblems(receipt, { tree, clean } = {}) {
  const out = [];
  if (clean !== true) out.push("the working tree is not clean, so the tests did not run on what would be published");
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return [...out, "there is no readable test receipt"];
  if (receipt.version !== RECEIPT_VERSION) out.push("the receipt has another format");
  if (receipt.ok !== true) out.push("the receipt does not record a full pass");
  if (!TREE_RE.test(String(tree || "")) || receipt.tree !== tree) out.push("the receipt belongs to other files than HEAD");
  for (const t of RELEASE_TIERS) if (receipt.testAll?.tiers?.[t] !== "passed") out.push(`test:all: the ${t} tier did not pass`);
  if (receipt.testAll?.ok !== true) out.push("test:all did not pass");
  if (receipt.cargo?.ok !== true || !(receipt.cargo?.passed > 0)) out.push("cargo test did not pass");
  if (!Number.isInteger(receipt.mutationCases) || receipt.mutationCases < MUTATION_CASE_FLOOR) out.push(`the guard mutation run had ${receipt.mutationCases ?? "no"} cases, at least ${MUTATION_CASE_FLOOR} are needed`);
  if (!Number.isFinite(Date.parse(receipt.finishedAt))) out.push("the receipt has no finish time");
  return out;
}

/** The check of publish_release.mjs, always with its own look at the tree. Returns { ok, errors }; never throws. */
export function testReceiptPreflight({ root = repoRoot(), git = gitRunner(root) } = {}) {
  let state;
  try { state = treeState(git); } catch (e) { return { ok: false, errors: [`git could not name the files of HEAD: ${String(e?.stderr || e?.message || e).trim().split("\n")[0]}`] }; }
  let receipt = null;
  try { receipt = JSON.parse(fs.readFileSync(path.join(state.gitDir, RECEIPT_NAME), "utf8")); } catch { /* missing or damaged: named below */ }
  const errors = receiptProblems(receipt, state);
  return { ok: errors.length === 0, errors };
}

/** The numbers of a test:all output: { tiers: { fast: "passed" | "failed" }, mutationCases }. */
export function readTestAll(text) {
  const plain = String(text || "").replace(/\u001b\[[0-9;]*m/g, "");
  const last = plain.split(/\r?\n/).filter((l) => l.startsWith("test:all: ") && l.includes("fast ")).at(-1) || "";
  const tiers = Object.fromEntries(RELEASE_TIERS.map((t) => [t, new RegExp(`\\b${t} passed\\b`).test(last) ? "passed" : "failed"]));
  const cases = /\bmutation cases: (\d{1,9})\b/.exec(plain);
  return { tiers, mutationCases: cases ? Number(cases[1]) : null };
}

/** How many Rust tests passed. */
export const readCargo = (text) => [...String(text || "").matchAll(/^test result: ok\. (\d{1,9}) passed;/gm)].reduce((n, m) => n + Number(m[1]), 0);

/** Run one command, show its output as it comes and keep it. The whole process tree ends at the time limit. */
function runShown({ command, args, cwd, limitMs }, root) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const child = spawn(command === "node" ? process.execPath : command, args, { cwd: path.join(root, cwd), windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ROYALSWARM_SILENT_TTS: "1" } });
    let output = "";
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 15_000 });
      child.kill("SIGKILL");
    }, limitMs);
    for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) from.setEncoding("utf8").on("data", (d) => { output += d; to.write(d); });
    const done = (status) => { clearTimeout(timer); resolve({ status: late ? 1 : status, output, ms: Math.round(performance.now() - t0) }); };
    child.on("error", (e) => { output += `\n${e.message}`; done(1); });
    child.on("close", (code) => done(code ?? 1));
  });
}

/** The whole check. Returns { ok, errors, file, receipt }; the receipt exists on the disk only when ok. */
export async function runReleaseCheck({ root = repoRoot(), git = gitRunner(root), run = (job) => runShown(job, root), now = Date.now, log = console.log } = {}) {
  const before = treeState(git);
  const file = path.join(before.gitDir, RECEIPT_NAME);
  fs.rmSync(file, { force: true }); // first: whatever happens from here on, the old pass counts no more
  const stop = (...errors) => ({ ok: false, errors, file, receipt: null });
  if (!before.clean) return stop("the working tree is not clean; commit first");
  log("release:check 1/2: test:all");
  const tests = await run(RELEASE_RUNS.testAll);
  const seen = readTestAll(tests.output);
  if (tests.status !== 0) return stop(`test:all failed (exit ${tests.status})`);
  log("release:check 2/2: cargo test");
  const cargo = await run(RELEASE_RUNS.cargo);
  if (cargo.status !== 0) return stop(`cargo test failed (exit ${cargo.status})`);
  const after = treeState(git);
  if (after.tree !== before.tree) return stop("HEAD changed while the tests ran; run the check again");
  const receipt = {
    version: RECEIPT_VERSION, ok: true, tree: before.tree,
    testAll: { ok: true, tiers: seen.tiers, ms: tests.ms }, cargo: { ok: true, passed: readCargo(cargo.output), ms: cargo.ms },
    mutationCases: seen.mutationCases, finishedAt: new Date(now()).toISOString(), node: process.version,
  };
  const errors = receiptProblems(receipt, after);
  if (errors.length) return stop(...errors);
  const tmp = `${file}.tmp`;
  try { fs.writeFileSync(tmp, `${JSON.stringify(receipt, null, 2)}\n`); fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, { force: true }); }
  return { ok: true, errors: [], file, receipt };
}

/** A pass that leaves its temp folder behind is no pass (DAT-22): leftover = what close() of the temp folder says, null = it is gone. The receipt goes, too. */
export function withCleanup(r, leftover) {
  if (!leftover) return r;
  fs.rmSync(r.file, { force: true });
  return { ...r, ok: false, errors: [...r.errors, leftover], receipt: null };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const { openTestTemp } = await import("../server/temp_owner.mjs"); // here, not at the top: the guard loads this file without its neighbours
  const temp = openTestTemp(); // DAT-22: this process owns it, so it also goes after a time limit ended everything below
  let r; let leftover = null;
  try { r = await runReleaseCheck(); } finally { leftover = temp.close(); }
  r = withCleanup(r, leftover);
  if (r.ok) console.log(`\nrelease:check OK: ${r.receipt.mutationCases} mutation cases, ${r.receipt.cargo.passed} Rust tests, tree ${r.receipt.tree.slice(0, 12)}. Next: npm run release:build`);
  else console.error(`\nrelease:check FAILED, there is no receipt:\n- ${r.errors.join("\n- ")}`);
  process.exitCode = r.ok ? 0 : 1;
}
