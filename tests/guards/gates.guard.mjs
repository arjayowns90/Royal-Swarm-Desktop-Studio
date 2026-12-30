// Mechanism: Workers — every check / test / build / release / CI gate runs the design-rule guard suite and stops on
// a non-zero exit (docs/DESIGN_RULES.md WRK-09). Pure text checks on the shared index, so a gate can never silently
// stop invoking scripts/run_guards.mjs.
import fs from "node:fs";
import path from "node:path";
import { PLAIN_TEXT_DOCS, plainTextProblems } from "../../scripts/plain_text_check.mjs";
import { hasSeriesShowcase, screenshotRefs } from "../../scripts/readme_gallery.mjs";
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "gates",
  mechanism: "Workers",
  rules: ["gates:run-guards-wired", "gates:release-readme-gallery", "gates:github-page-plain-text", "gates:release-paths-stripped", "gates:release-test-receipt"],
};

const RUNNER = "scripts/run_guards.mjs";
const RUN_GUARDS_CMD = /\bnode\s+(?:\.\/)?scripts\/run_guards\.mjs\b/;
/** `const g = runGuardsGate(…); if (g !== 0) process.exit(g);` — the gate call plus a stop with its status. Index or -1. */
function gateCallIndex(src) {
  const m = /const\s+([A-Za-z_$][\w$]*)\s*=\s*runGuardsGate\s*\([^)]*\)\s*;\s*if\s*\(\s*\1\s*!==?\s*0\s*\)\s*process\.exit\(\s*\1\s*\)/.exec(src);
  return m ? m.index : -1;
}
/** Same-length copy of a `{ … }` block where nested blocks and strings are blanked: what is left always runs with it. */
function topLevel(block) {
  let out = "";
  for (let i = 0; i < block.length; i++) {
    const ch = block[i];
    let end = -1;
    if (i > 0 && ch === "{") end = matchParen(block, i, ["{", "}"]);
    else if (ch === "\"" || ch === "'" || ch === "`") for (end = i + 1; end < block.length && block[end] !== ch; end++) if (block[end] === "\\") end++;
    if (end <= i) { out += ch; continue; }
    out += `${ch}${" ".repeat(end - i - 1)}${block[end] ?? ""}`;
    i = end;
  }
  return out;
}
const importsGate = (src) => /import\s*\{[^}]*\brunGuardsGate\b[^}]*\}\s*from\s*["']\.\/run_guards\.mjs["']/.test(src);

/** WRK-43: publishing needs a full test pass on exactly the files of HEAD. The rules of the receipt are judged by what the scanned text does. */
async function testReceipt(ctx, publishPath) {
  const RC = "scripts/release_check.mjs"; const PR = "scripts/publish_release.mjs"; const MT = "tests/guards_mutation.test.mjs"; const p = [];
  const pub = stripJsComments(ctx.text(PR) || "");
  if (!/import\s*\{[^}]*\btestReceiptPreflight\b[^}]*\}\s*from\s*["']\.\/release_check\.mjs["']/.test(pub)) p.push(`${PR}: must import testReceiptPreflight from ./release_check.mjs`);
  const at = topLevel(publishPath).search(/(?<=[;{}]\s*)const\s+receipt\s*=\s*testReceiptPreflight\s*\(/);
  const stop = at < 0 ? null : /^const\s+receipt\s*=\s*testReceiptPreflight\(\)\s*;\s*if\s*\(\s*!receipt\.ok\s*\)\s*(?=\{)/.exec(publishPath.slice(at));
  if (!stop) p.push(`${PR}: main() must always call testReceiptPreflight(), outside any condition (also with --skip-git-check), and test !receipt.ok right after it`);
  else {
    const branch = topLevel(blockAfter(publishPath, at + stop[0].length));
    if (/\breturn\b|\bprocess\.exit\(\s*0?\s*\)/.test(branch) || !/(?<=[;{}]\s*)process\.exit\(\s*1\s*\)/.test(branch)) p.push(`${PR}: a refused receipt must always end with process.exit(1)`);
    const guard = gateCallIndex(publishPath); const git = publishPath.search(/\bgitPreflight\s*\(/); const hub = publishPath.search(/\b(?:gh|listAllReleases|deleteRelease|uploadWithRetry)\s*\(/);
    if (guard < 0 || git < 0 || at < guard || at < git || (hub >= 0 && hub < at)) p.push(`${PR}: the receipt is checked after the guards and the git preflight, and before the first GitHub call`);
  }
  if (ctx.json("package.json")?.scripts?.["release:check"] !== `node ${RC}`) p.push(`package.json: 'release:check' must run node ${RC}`);
  try {
    const M = await import(`data:text/javascript;base64,${Buffer.from(ctx.text(RC) || "", "utf8").toString("base64")}`);
    if (M.RELEASE_RUNS.testAll.args.join(" ") !== "scripts/test_tiers.mjs all" || M.RELEASE_RUNS.cargo.args.join(" ") !== "test --locked") p.push(`${RC}: a full pass is the unfiltered test:all and cargo test --locked`);
    const tree = "a".repeat(40); const here = { tree, clean: true };
    const good = { version: M.RECEIPT_VERSION, ok: true, tree, testAll: { ok: true, tiers: { fast: "passed", integration: "passed", browser: "passed" } }, cargo: { ok: true, passed: 1 }, mutationCases: M.MUTATION_CASE_FLOOR, finishedAt: "2026-01-01T00:00:00Z" };
    if (M.receiptProblems(good, here).length) p.push(`${RC}: a complete receipt for this tree must be accepted`);
    const bad = [["a missing receipt", null], ["a failed pass", { ...good, ok: false }], ["other files", { ...good, tree: "b".repeat(40) }], ["a missing tier", { ...good, testAll: { ok: true, tiers: { fast: "passed", integration: "passed" } } }], ["a failed test:all", { ...good, testAll: { ...good.testAll, ok: false } }],
      ["no Rust tests", { ...good, cargo: { ok: true, passed: 0 } }], ["failed Rust tests", { ...good, cargo: { ok: false, passed: 1 } }], ["too few mutation cases", { ...good, mutationCases: M.MUTATION_CASE_FLOOR - 1 }]];
    for (const [what, r] of bad) if (!M.receiptProblems(r, here).length) p.push(`${RC}: receiptProblems() must refuse ${what}`);
    if (!M.receiptProblems(good, { ...here, clean: false }).length) p.push(`${RC}: receiptProblems() must refuse a tree with changed files`);
    const asked = []; const state = M.treeState((args) => { asked.push(args.join(" ")); return ""; });
    if (state.clean !== true || !asked.includes("rev-parse HEAD^{tree}") || !asked.includes("status --porcelain")) p.push(`${RC}: the receipt is tied to HEAD^{tree} and a clean tree`);
    const cases = (ctx.text(MT) || "").match(/^    \["[a-z0-9_]+:/gm)?.length || 0;
    if (!(M.MUTATION_CASE_FLOOR >= cases) || !/\n    assert\.ok\(cases\.length >= MUTATION_CASE_FLOOR,/.test(ctx.text(MT) || "")) p.push(`${RC}, ${MT}: MUTATION_CASE_FLOOR must cover all ${cases} listed cases, and the test must hold it`);
  } catch (e) { p.push(`${RC}: self-test failed: ${e?.message || e}`); }
  const order = blockAfter(stripJsComments(ctx.text(RC) || ""), (stripJsComments(ctx.text(RC) || "")).indexOf("} = {}) {", (stripJsComments(ctx.text(RC) || "")).indexOf("export async function runReleaseCheck(")) + 8);
  const gone = order.indexOf("fs.rmSync(file, { force: true });"); const ran = order.indexOf("await run(");
  if (gone < 0 || ran < gone) p.push(`${RC}: the old receipt is deleted before the first test starts`);
  return p;
}

/** WRK-39 (v1.0.0): a release is built by one script that takes the builder's own folders out of the program and checks it. */
function releasePaths(ctx) {
  const BR = "scripts/build_release.mjs"; const src = ctx.text(BR) || ""; const bad = [];
  if (ctx.json("package.json")?.scripts?.["release:build"] !== `node ${BR}`) bad.push("package.json: release:build must run the release script");
  if (!/npm run release:build/.test(ctx.text("AGENTS.md") || "")) bad.push("AGENTS.md: the release build command is missing");
  if (!/`--remap-path-prefix=\$\{from\}=\$\{to\}`/.test(src) || !/\[\[home, "home"\], \[env\.CARGO_HOME \|\| [^\]]+, "cargo"\], \[env\.RUSTUP_HOME \|\| [^\]]+, "rustup"\], \[root, "rsds"\]\]/.test(src)) bad.push(`${BR}: home, Cargo, rustup and the repository must all be remapped`);
  if (!/TAURI_CLI, "build"\], \{ env: releaseEnv\(\) \}/.test(src)) bad.push(`${BR}: the build must run with releaseEnv()`);
  if (src.lastIndexOf("\n  scan();") < src.indexOf("fs.renameSync(path.join(NSIS_OUT") || !/if \(bad\) throw new Error/.test(src)) bad.push(`${BR}: the finished files must be scanned, and one hit must fail the build`);
  if (!/fileLeaks\(rel, fs\.readFileSync\(f\), \{ emails \}\)/.test(src) || !/const found = commitLeaks\(log\);/.test(src) || !/import \{ SECRET_TEXT \} from "\.\.\/server\/uncommitted_files\.mjs";/.test(src) || !/"a user folder"/.test(src) || !/"a mail address"/.test(src)) bad.push(`${BR}: the scan must cover folders, mail addresses, keys and the commits`);
  const cli = (t) => /@tauri-apps\/cli@(\d+\.\d+\.\d+)/.exec(t || "")?.[1];
  if (!cli(src) || cli(src) !== cli(ctx.text(".github/workflows/release.yml"))) bad.push(`${BR}: must pin the same Tauri CLI as .github/workflows/release.yml (the installer template fits that one)`);
  if (/[A-Za-z]:[\\/]+(?:Users|GitHub)/i.test(src)) bad.push(`${BR}: contains a path of one PC`);
  return bad;
}

export async function run(ctx) {
  const bad = [];

  // 1. the shared gate helper: hidden child process, status propagated
  const runner = ctx.text(RUNNER);
  const fnAt = runner == null ? -1 : runner.search(/export\s+function\s+runGuardsGate\s*\(/);
  const fnOpen = fnAt < 0 ? -1 : runner.indexOf("(", fnAt);
  const fnClose = fnOpen < 0 ? -1 : matchParen(runner, fnOpen);
  const helper = fnClose < 0 ? "" : blockAfter(runner, fnClose);
  if (runner == null) bad.push(`${RUNNER}: missing`);
  else if (fnAt < 0) bad.push(`${RUNNER}: must export runGuardsGate() (the shared gate helper)`);
  else {
    if (!/spawnSync\(\s*process\.execPath/.test(helper) || !/windowsHide\s*:\s*true/.test(helper)) bad.push(`${RUNNER}: runGuardsGate() must run the suite with spawnSync(process.execPath, …, { windowsHide: true })`);
    if (/\bshell\s*:/.test(helper)) bad.push(`${RUNNER}: runGuardsGate() must not use a shell`);
    if (!/return\s+status\b/.test(helper) || !/\?\?\s*1/.test(helper)) bad.push(`${RUNNER}: runGuardsGate() must return the child's exit status (1 on error / signal)`);
  }

  // 2. local check script: gate before any other work
  const check = ctx.text("scripts/check.mjs");
  if (check == null) bad.push("scripts/check.mjs: missing");
  else {
    const src = stripJsComments(check);
    const at = gateCallIndex(src);
    const work = src.search(/\bexecFileSync\s*\(|\bwalk\s*\(\s*["']/);
    if (!importsGate(src) || at < 0) bad.push("scripts/check.mjs: must call runGuardsGate() from ./run_guards.mjs and process.exit() with its non-zero status");
    else if (work >= 0 && work < at) bad.push("scripts/check.mjs: runGuardsGate() must run before the syntax / TDZ checks");
  }

  // 3. release gate: publish path of publish_release.mjs, before any git / GitHub call (--audit-only stays read-only)
  const pub = ctx.text("scripts/publish_release.mjs");
  let publishPath = ""; // body of main() without the read-only --audit-only branch
  if (pub == null) bad.push("scripts/publish_release.mjs: missing");
  else {
    const src = stripJsComments(pub).replace(/\r\n/g, "\n");
    const mainAt = src.search(/(?:^|\n)(?:async\s+)?function\s+main\s*\(/);
    const mainOpen = mainAt < 0 ? -1 : src.indexOf("(", mainAt);
    const mainClose = mainOpen < 0 ? -1 : matchParen(src, mainOpen);
    let body = mainClose < 0 ? "" : blockAfter(src, mainClose);
    const audit = body.search(/if\s*\(\s*cfg\.auditOnly\s*\)/);
    if (audit >= 0) { const blk = blockAfter(body, audit); const s = body.indexOf(blk, audit); if (s >= 0) body = body.slice(0, audit) + body.slice(s + blk.length); }
    publishPath = body;
    const at = gateCallIndex(body);
    const firstCall = body.search(/\b(?:gh|listAllReleases|deleteRelease|uploadWithRetry|gitPreflight)\s*\(/);
    if (!importsGate(src) || at < 0) bad.push("scripts/publish_release.mjs: main() must call runGuardsGate() and process.exit() with its non-zero status on the publish path");
    else if (firstCall >= 0 && firstCall < at) bad.push("scripts/publish_release.mjs: runGuardsGate() must run before any git preflight or GitHub call");
  }

  // 4. npm scripts: test / check / every build script runs the guards first
  const pkg = ctx.json("package.json");
  const scripts = pkg?.scripts || {};
  if (!pkg) bad.push("package.json: missing or invalid JSON");
  else {
    const gated = (name) => RUN_GUARDS_CMD.test(scripts[`pre${name}`] || "") || RUN_GUARDS_CMD.test(String(scripts[name] || "").split("&&")[0]);
    if (scripts.test && !gated("test")) bad.push("package.json: scripts.pretest must run node scripts/run_guards.mjs");
    if (scripts.check && !/scripts\/check\.mjs/.test(scripts.check) && !gated("check")) bad.push("package.json: scripts.check must run scripts/check.mjs (which gates on the guards)");
    for (const [name, cmd] of Object.entries(scripts)) {
      if (name.startsWith("pre") || name.startsWith("post")) continue;
      if (/\bcargo\s+build\b|\btauri\s+build\b|\bmakensis\b/.test(String(cmd)) && !gated(name)) bad.push(`package.json: build script '${name}' needs a 'pre${name}' (or leading) node scripts/run_guards.mjs`);
    }
  }

  // 5. Tauri build hook: `tauri build` (local release builds + CI preview bundles) runs the guards first
  const conf = ctx.json("src-tauri/tauri.conf.json");
  const hook = conf?.build?.beforeBuildCommand;
  const hookCmd = typeof hook === "string" ? hook : hook?.script;
  if (!conf) bad.push("src-tauri/tauri.conf.json: missing or invalid JSON");
  else if (!RUN_GUARDS_CMD.test(String(hookCmd || "").split("&&")[0])) bad.push("src-tauri/tauri.conf.json: build.beforeBuildCommand must start with node scripts/run_guards.mjs");

  // 6. CI: the main workflow runs the guards; any workflow that compiles without the Tauri hook runs them too
  const workflows = ctx.list({ under: ".github/workflows", ext: [".yml", ".yaml"] });
  if (!workflows.length) {
    bad.push(".github/workflows: no workflow files found to run node scripts/run_guards.mjs");
  } else {
    const ci = workflows.find((w) => /\/ci\.ya?ml$/.test(w.rel));
    if (!ci) bad.push(".github/workflows: no ci.yml found to run node scripts/run_guards.mjs");
    for (const { rel, text } of workflows) {
      const runsGuards = workflowRunsGuards(text);
      if (ci && rel === ci.rel && !runsGuards) bad.push(`${rel}: must have a 'run: node scripts/run_guards.mjs' step`);
      else if (/\bcargo\s+build\b|\bmakensis\b/.test(text) && !runsGuards) bad.push(`${rel}: builds without the Tauri hook, so it needs a 'run: node scripts/run_guards.mjs' step`);
    }
  }

  // 7. v2.4.5 test tiers: every npm test:* script goes through scripts/test_tiers.mjs (or a gated command), which fails
  //    on unregistered suites and gates on the guards before running any tier; the browser tier runs one file at a time
  const TIERS = "scripts/test_tiers.mjs";
  const tierScripts = Object.entries(scripts).filter(([name]) => /^test:/.test(name));
  const tierGated = (name) => RUN_GUARDS_CMD.test(scripts[`pre${name}`] || "") || RUN_GUARDS_CMD.test(String(scripts[name] || "").split("&&")[0]);
  for (const [name, cmd] of tierScripts) {
    if (!/\bnode\s+(?:\.\/)?scripts\/test_tiers\.mjs\b/.test(String(cmd)) && !tierGated(name)) bad.push(`package.json: '${name}' must run node ${TIERS} (which gates on the guards) or start with node scripts/run_guards.mjs`);
  }
  const tiersSrc = ctx.text(TIERS);
  if (tierScripts.length && tiersSrc == null) bad.push(`${TIERS}: missing (package.json test:* scripts need it)`);
  else if (tiersSrc != null) {
    const src = stripJsComments(tiersSrc);
    const at = gateCallIndex(src);
    const run = src.search(/spawnSync\(\s*process\.execPath\s*,\s*\[\s*["']--test["']/);
    if (!importsGate(src) || at < 0) bad.push(`${TIERS}: must call runGuardsGate() from ./run_guards.mjs and process.exit() with its non-zero status`);
    else if (run < 0 || run < at) bad.push(`${TIERS}: runGuardsGate() must run before node --test starts a tier`);
    const reg = src.search(/\bregistrationProblems\s*\(\s*\)/);
    if (reg < 0 || (run >= 0 && reg > run)) bad.push(`${TIERS}: must fail on unregistered / missing test files (registrationProblems()) before running a tier`);
    const speed = src.search(/\bconst speed = guardSpeedGate\(\);\s*if \(!speed\.ok\) \{/); // v1.1.7: the 2,000 ms budget is timed with nothing else running
    if (speed < at || (run >= 0 && speed > run)) bad.push(`${TIERS}: guardSpeedGate() must stop a slow guard suite after the gate and before a tier starts`);
    const slow = src.search(/\bif \(!speed\.ok\) \{/); // it really ends the run: exit is the last thing the block does, and no condition stands before it
    const stop = slow < 0 ? "" : blockAfter(src, slow);
    if (!/;\s*process\.exit\(\s*[1-9]\d*\s*\);?\s*\}$/.test(stop) || /\b(?:if|while|for|return|function)\b|=>/.test(stop.replace(/"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`/g, ""))) bad.push(`${TIERS}: a slow or failing guard suite must end the tier with process.exit(1)`);
    const timing = blockAfter(src, src.indexOf(") {", src.search(/export function guardSpeedGate\(/)));
    const fails = timing.search(/if \(!r\.ok\) return \{ ok: false,/); const fast = timing.search(/if \(r\.ms < budgetMs\) return \{ ok: true,/);
    if (fails < 0 || fast < fails) bad.push(`${TIERS}: guardSpeedGate() must fail at once when a guard run ends with an error; only a slow run that passed is timed again`);
    if (!/tier\s*===\s*["']browser["']\s*\?\s*1\b/.test(src)) bad.push(`${TIERS}: the browser tier must run with --test-concurrency=1`);
    // v2.4.5 (Astra P2): one shell-free full-suite runner, and real network listeners classified as integration
    if (!/"all"/.test(src) || !/\bnode\s+(?:\.\/)?scripts\/test_tiers\.mjs\s+all\b/.test(String(scripts["test:all"] || ""))) bad.push(`package.json: 'test:all' must run node ${TIERS} all (spawnSync argument arrays, no cmd.exe 8,191-char limit)`);
    if (/shell\s*:\s*true/.test(src)) bad.push(`${TIERS}: tiers must spawn node with an argument array, never through a shell`);
    if (!/create\[A-Za-z\]\*Server/.test(src)) bad.push(`${TIERS}: INTEGRATION_TEST_RE must classify suites that start real listeners (create*Server()) as integration`);
  }

  // 8. WRK-20: README screenshots stay synced with feature releases and publish_release.mjs enforces readmeGalleryPreflight()
  const gal = [];
  const readme = ctx.text("README.md");
  if (readme == null) gal.push("README.md: missing");
  else {
    const refs = screenshotRefs(readme); const exists = (rel) => fs.existsSync(path.join(ctx.root, rel));
    if (!refs.length) gal.push("README.md: must include docs/screenshots/* gallery images");
    for (const rel of refs) if (!exists(rel)) gal.push(`README.md: referenced screenshot missing on disk: ${rel}`);
    const ver = /^(\d+)\.(\d+)\.\d+/.exec(String(pkg?.version || ""));
    if (ver) {
      const series = `v${ver[1]}.${ver[2]}`;
      if (!hasSeriesShowcase(readme, series, exists)) gal.push(`README.md: missing a ${series} section (heading + screenshot) for current package.json version ${pkg.version}`);
    }
  }
  if (pub != null) {
    const pubSrc = stripJsComments(pub);
    if (!/export\s+function\s+readmeGalleryPreflight\s*\(/.test(pubSrc) || !/readmeGalleryPreflight\s*\(\s*\{\s*tag:\s*cfg\.tag\s*\}\s*\)/.test(pubSrc)) {
      gal.push("scripts/publish_release.mjs: must export and call readmeGalleryPreflight({ tag: cfg.tag }) before publishing");
    }
    if (!/if \(!hasSeriesShowcase\(readme, minorSeries, exists\)\)/.test(pubSrc)) gal.push("scripts/publish_release.mjs: readmeGalleryPreflight() must look for the screenshot inside the vX.Y section (hasSeriesShowcase)");
  }

  // 9. WRK-28: no emoji or icon characters on the GitHub page, and publish_release.mjs checks the release notes the same way
  // (the index reads files as UTF-8 text: a wrong encoding shows up as U+FFFD or NUL, which the checker refuses)
  const plain = [];
  for (const rel of PLAIN_TEXT_DOCS) {
    const text = ctx.text(rel);
    if (text == null) plain.push(`${rel}: missing`);
    else plain.push(...plainTextProblems(rel, text));
  }
  if (pub != null) {
    const pubCode = stripJsComments(pub);
    // the call must be a plain statement of main() itself: not inside an if, a try, a callback or a helper
    const mainTop = topLevel(publishPath);
    const callAt = mainTop.search(/(?<=[;{}]\s*)const\s+plain\s*=\s*plainTextPreflight\s*\(/);
    const stop = callAt < 0 ? null : /^const\s+plain\s*=\s*plainTextPreflight\(\s*\{\s*title\s*,\s*notes:\s*body\s*\}\s*\)\s*;\s*if\s*\(\s*!plain\.ok\s*\)\s*(?=\{)/.exec(publishPath.slice(callAt));
    const failBranch = stop ? topLevel(blockAfter(publishPath, callAt + stop[0].length)) : "";
    const firstCall = publishPath.search(/\b(?:gh|listAllReleases|deleteRelease|uploadWithRetry|gitPreflight|execFileSync|spawnSync)\s*\(/);
    const skipAt = publishPath.search(/if\s*\(\s*cfg\.skipGitCheck\s*\)/);
    if (!stop) plain.push("scripts/publish_release.mjs: main() must always call plainTextPreflight({ title, notes: body }), outside any condition, and test !plain.ok right after it");
    else if ((firstCall >= 0 && firstCall < callAt) || (skipAt >= 0 && skipAt < callAt)) plain.push("scripts/publish_release.mjs: plainTextPreflight() must run before --skip-git-check, git preflight and any GitHub call");
    if (stop && /\breturn\b|\bprocess\.exit\(\s*0?\s*\)/.test(publishPath.slice(0, callAt))) plain.push("scripts/publish_release.mjs: main() must not leave the publish path before plainTextPreflight()");
    if (stop && (/\breturn\b|\bprocess\.exit\(\s*0?\s*\)/.test(failBranch) || !/(?<=[;{}]\s*)(?:process\.exit\(\s*1\s*\)|throw\b)/.test(failBranch))) plain.push("scripts/publish_release.mjs: a failed plainTextPreflight() must always process.exit(1) or throw");
    const fnAt = pubCode.search(/export\s+function\s+plainTextPreflight\s*\(/);
    const fnClose = fnAt < 0 ? -1 : matchParen(pubCode, pubCode.indexOf("(", fnAt));
    const fn = fnClose < 0 ? "" : blockAfter(pubCode, fnClose);
    if (!/import\s*\{[^}]*\bplainTextProblems\b[^}]*\}\s*from\s*["']\.\/plain_text_check\.mjs["']/.test(pubCode)
      || !/plainTextProblems\("release title", title\)/.test(fn) || !/plainTextProblems\("release notes", notes\)/.test(fn)
      || !/of PLAIN_TEXT_DOCS\)/.test(fn) || !/plainTextProblems\(rel, text\)/.test(fn)
      || (fn.match(/\breturn\b/g) || []).length !== 1 || !/return\s*\{\s*ok:\s*errors\.length === 0\s*,\s*errors\s*\}/.test(fn)) {
      plain.push("scripts/publish_release.mjs: plainTextPreflight() must check the title, the notes and every PLAIN_TEXT_DOCS file with plainTextProblems() from ./plain_text_check.mjs, and return { ok: errors.length === 0, errors }");
    }
  }

  return [
    verdict("gates:run-guards-wired", bad),
    verdict("gates:release-readme-gallery", gal),
    verdict("gates:release-paths-stripped", releasePaths(ctx)),
    verdict("gates:release-test-receipt", await testReceipt(ctx, publishPath)),
    verdict("gates:github-page-plain-text", plain, `${PLAIN_TEXT_DOCS.length} files without emoji`),
  ];
}

/** True when a shell command line actually executes `node scripts/run_guards.mjs` (not commented out or `echo ...`). */
function lineExecutesGuards(rawLine) {
  const trimmed = String(rawLine || "").trim();
  if (!trimmed || trimmed.startsWith("#")) return false;
  return trimmed.split(/&&|;/).some((seg) => /^node\s+(?:\.\/)?scripts\/run_guards\.mjs(?:\s|$)/.test(seg.trim()));
}

/** O(N) line-by-line YAML `run:` scanner (zero catastrophic regex backtracking on multi-line workflows). */
function workflowRunsGuards(text) {
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^([ \t]*)(?:-[ \t]+)?run:[ \t]*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const baseIndent = m[1].length + (lines[i].trimStart().startsWith("-") ? 2 : 0);
    const rest = m[2].trim();
    if (lineExecutesGuards(rest)) return true;
    if (!rest || /^[|>]/.test(rest)) {
      for (let j = i + 1; j < lines.length; j++) {
        const ln = lines[j];
        if (!ln.trim()) continue;
        const ind = ln.length - ln.trimStart().length;
        if (ind <= baseIndent) break;
        if (lineExecutesGuards(ln)) return true;
      }
    }
  }
  return false;
}
