// v2.1.7: docs/DESIGN_RULES.md as data — parser, path / mechanism matching, MANUAL cap, worker prompt injection and the
// fix-bee regression-guard completion gate (server/design_rules.mjs, server/orchestrator.mjs, server/wave_planner.mjs).
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as D from "../server/design_rules.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { cliPromptMaxBytes } from "../server/context_meter.mjs";
import { formatAuditBlock } from "../server/wave_planner.mjs";
import { spawnSync } from "node:child_process";
import { briefMain } from "../scripts/builder_brief.mjs";
import { plainTextProblems } from "../scripts/plain_text_check.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const REAL_DOC = fs.readFileSync(path.join(ROOT, "docs", "DESIGN_RULES.md"), "utf8");

const MINI_DOC = [
  "# Rules", "", "Intro prose is ignored.", "",
  "## Mechanism: Windows & GPU", "",
  "### GPU-01: No popup windows",
  "- Applies-To: src-tauri/**, `web/airspace.js`",
  "- Guard: `gpu_surface:no-popup-hwnd`",
  "- Rule: Never create WS_POPUP windows.",
  "- Safe-Wrapper: DOM menus",
  "",
  "### GPU-00: Gate",
  "- Applies-To: src-tauri/**",
  "- Guard: MANUAL",
  "- Rule: Ask the gate questions.",
  "",
  "## Mechanism: Audio", "",
  "### AUD-01: Event driven",
  "- Applies-To: src-tauri/src/audio_branding.rs",
  "- Guard: audio:event-driven-no-poll",
  "- Rule: No polling timers.",
  "",
  "```", "### FAKE-01: inside a code fence is ignored", "```",
  "## Mechanism: Workers", "",
  "### WRK-01: Stdin prompts",
  "- Applies-To: server/subprocess.mjs, server/runners.mjs",
  "- Guard: workers:prompt-stdin-only",
  "- Rule: Prompts go through stdin.",
].join("\r\n"); // CRLF on purpose: Windows checkouts

const tmpDirs = [];
function projectWith(doc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-rules-"));
  tmpDirs.push(dir);
  if (doc != null) { fs.mkdirSync(path.join(dir, "docs"), { recursive: true }); fs.writeFileSync(path.join(dir, "docs", "DESIGN_RULES.md"), doc); }
  return dir;
}
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

describe("parseDesignRules / validateDesignRules", () => {
  test("parses mechanisms, rule headings and metadata (CRLF, backticks, code fences)", () => {
    const p = D.parseDesignRules(MINI_DOC);
    assert.deepEqual(p.mechanisms.map((m) => m.name), ["Windows & GPU", "Audio", "Workers"]);
    assert.deepEqual(p.rules.map((r) => r.id), ["GPU-01", "GPU-00", "AUD-01", "WRK-01"]);
    const g = p.rules[0];
    assert.equal(g.mechanism, "Windows & GPU");
    assert.deepEqual(g.appliesTo, ["src-tauri/**", "web/airspace.js"]);
    assert.equal(g.guard, "gpu_surface:no-popup-hwnd");
    assert.equal(g.manual, false);
    assert.equal(g.safeWrapper, "DOM menus");
    assert.equal(p.rules[1].manual, true);
    assert.deepEqual(p.errors, []);
    assert.deepEqual(D.validateDesignRules(p), { errors: [], manualCount: 1 });
  });

  test("the real docs/DESIGN_RULES.md follows the contract: 18 mechanisms, unique ids, <= 5 MANUAL", () => {
    const p = D.parseDesignRules(REAL_DOC);
    assert.deepEqual(p.mechanisms.map((m) => m.name), ["Windows & GPU", "Menus & Overlays", "Background Commands", "Model Catalog", "CLI Plugins", "Audio", "Startup & Updates", "Settings", "Workers", "Hive Studio", "Production Methods", "Honey Climb", "Telemetry", "App Actions", "Media Studio", "Royal-Sky", "Artwork Effects", "Data & Isolation"]);
    const v = D.validateDesignRules(p);
    assert.deepEqual(v.errors, []);
    assert.ok(v.manualCount <= D.MANUAL_CAP);
    assert.ok(D.MECHANISM_KEYWORDS["App Actions"]?.length, "a bee working on the cards gets the ACT rules");
    assert.deepEqual(D.matchRules(p, { text: "make the Royal-Sky reticle bigger" }).rules.map((r) => r.id), ["SKY-01", "SKY-02", "SKY-03", "SKY-04"], "a bee working on Royal-Sky gets the SKY rules");
    for (const r of p.rules) assert.ok(r.manual || D.GUARD_ID_RE.test(r.guard), `${r.id} guard id`);
  });

  test("flags missing fields, bad guard ids, duplicates and rules outside a mechanism", () => {
    const doc = [
      "### ORPHAN-1: Outside", "- Applies-To: x", "- Guard: MANUAL", "- Rule: r",
      "## Mechanism: Settings",
      "### SET-01: Ok", "- Applies-To: a", "- Guard: settings:ok", "- Rule: r",
      "### SET-01: Duplicate", "- Applies-To: a", "- Guard: settings:dup", "- Rule: r",
      "### SET-02: No applies", "- Guard: Settings:Bad Id", "- Rule: r",
      "### SET-03: No rule", "- Applies-To: a", "- Guard: settings:x",
      "### not a rule heading",
    ].join("\n");
    const { errors } = D.validateDesignRules(D.parseDesignRules(doc));
    const all = errors.join("\n");
    assert.match(all, /ORPHAN-1 is outside a '## Mechanism:' section/);
    assert.match(all, /SET-01: duplicate rule id/);
    assert.match(all, /SET-02: missing Applies-To/);
    assert.match(all, /SET-02: Guard 'Settings:Bad Id' is not/);
    assert.match(all, /SET-03: missing Rule/);
    assert.match(all, /heading is not '### <RULE-ID>: <Title>'/);
  });

  test("MANUAL cap: 5 is allowed, 6 is an error", () => {
    const doc = (n) => ["## Mechanism: Workers", ...Array.from({ length: n }, (_, i) => `### WRK-${i + 1}: M${i}\n- Applies-To: a\n- Guard: MANUAL\n- Rule: r`)].join("\n");
    assert.deepEqual(D.validateDesignRules(D.parseDesignRules(doc(5))), { errors: [], manualCount: 5 });
    const six = D.validateDesignRules(D.parseDesignRules(doc(6)));
    assert.equal(six.manualCount, 6);
    assert.deepEqual(six.errors, ["6 MANUAL rules (cap 5)"]);
  });
});

describe("path / mechanism matching", () => {
  test("globs: ** any depth, * one segment, exact files", () => {
    assert.equal(D.pathMatchesGlob("src-tauri/src/lib.rs", "src-tauri/**"), true);
    assert.equal(D.pathMatchesGlob("web/themes/dark.css", "web/**/*.css"), true);
    assert.equal(D.pathMatchesGlob("web/styles.css", "web/**/*.css"), true);
    assert.equal(D.pathMatchesGlob("web/app.js", "web/**/*.css"), false);
    assert.equal(D.pathMatchesGlob("server/subprocess.mjs", "server/*.mjs"), true);
    assert.equal(D.pathMatchesGlob("server/sub/x.mjs", "server/*.mjs"), false);
    assert.equal(D.pathMatchesGlob("server/runners.mjs", "server/subprocess.mjs"), false);
  });

  test("Windows separators, absolute worktree paths, folder claims and bare file names", () => {
    assert.equal(D.pathMatchesGlob("src-tauri\\src\\audio_branding.rs", "src-tauri/src/audio_branding.rs"), true);
    assert.equal(D.pathMatchesGlob("C:\\work\\wt\\w_1\\src-tauri\\src\\lib.rs", "src-tauri/**"), true);
    assert.equal(D.pathMatchesGlob("src-tauri/", "src-tauri/src/lib.rs"), true, "a folder claim covers the files inside");
    assert.equal(D.pathMatchesGlob("web", "web/styles.css"), true);
    assert.equal(D.pathMatchesGlob("airspace.js", "web/airspace.js"), true, "bare file name matches the exact file");
    assert.equal(D.pathMatchesGlob("styles.css", "web/**/*.css"), false, "a bare name never matches a wildcard glob");
    assert.equal(D.pathMatchesGlob("tests/foo.test.mjs", "src-tauri/**"), false);
  });

  test("extractPaths finds relative, absolute and bare code paths, not URLs", () => {
    const got = D.extractPaths("Edit web/airspace.js and C:\\x\\src-tauri\\src\\lib.rs, then check lib.rs. See https://example.com/a/b.");
    assert.ok(got.includes("web/airspace.js"));
    assert.ok(got.some((p) => p.endsWith("src-tauri\\src\\lib.rs")));
    assert.ok(got.includes("lib.rs"));
    assert.ok(!got.some((p) => p.includes("example.com")));
  });

  test("mechanism keywords use word boundaries", () => {
    assert.deepEqual(D.mechanismsForText("Fix the Volume Mixer audio name"), ["Audio"]);
    assert.deepEqual(D.mechanismsForText("tooltip overlaps the button"), ["Menus & Overlays"]);
    assert.deepEqual(D.mechanismsForText("rename the soundtrack variable"), [], "'sound' inside a word does not match");
  });

  test("matchRules: path match picks only that rule; keyword pulls the mechanism; nothing = fallback", () => {
    const p = D.parseDesignRules(MINI_DOC);
    const byPath = D.matchRules(p, { paths: ["server/runners.mjs"], text: "tidy the code" });
    assert.deepEqual(byPath.rules.map((r) => r.id), ["WRK-01"]);
    assert.equal(byPath.mode, "path");
    const byKw = D.matchRules(p, { paths: [], text: "audio sessions show the wrong name" });
    assert.deepEqual(byKw.rules.map((r) => r.id), ["AUD-01"]);
    assert.equal(byKw.mode, "keyword");
    const mixed = D.matchRules(p, { paths: ["src-tauri/src/lib.rs"], text: "and the volume mixer" });
    assert.deepEqual(mixed.rules.map((r) => r.id), ["GPU-01", "GPU-00", "AUD-01"]);
    assert.equal(mixed.mode, "mixed");
    const none = D.matchRules(p, { paths: ["README.md"], text: "fix a typo" });
    assert.deepEqual(none.rules, []);
    assert.equal(none.mode, "fallback");
  });

  test("real doc: a web/styles.css task gets CSS / overlay rules but no audio, background or worker-internal rules", () => {
    const p = D.parseDesignRules(REAL_DOC);
    const ids = D.matchRules(p, { paths: ["web/styles.css"], text: "tighten padding" }).rules.map((r) => r.id);
    assert.ok(ids.includes("GPU-09") && ids.includes("MNU-04") && ids.includes("MNU-05"), ids.join());
    assert.ok(!ids.some((id) => id.startsWith("AUD-") || id.startsWith("BG-") || /^WRK-0[1-7]$/.test(id)), ids.join());
    assert.ok(ids.includes("WRK-08"), "the pre-ship checklist applies to every web change");
  });
});

describe("prompt injection (resolveDesignRulesForTask + launchWorker)", () => {
  test("block lists each matched rule with its guard / safe wrapper and the guard-runner line", () => {
    const r = D.resolveDesignRulesForTask({ parsed: D.parseDesignRules(MINI_DOC), item: { taskType: "code", task: "change web/airspace.js" } });
    assert.deepEqual(r.ruleIds, ["GPU-01"]);
    assert.equal(r.mode, "path");
    assert.equal(r.block, [
      "## Design rules for this task (auto-selected from docs/DESIGN_RULES.md — follow them before editing)",
      "- GPU-01 No popup windows: Never create WS_POPUP windows. [guard gpu_surface:no-popup-hwnd]",
      "  Safe wrapper: DOM menus",
      "Before finishing: run `node scripts/run_guards.mjs` (must exit 0).",
    ].join("\n"));
  });

  test("fix bees also get the NO_NEW_GUARD_REASON gate line; MANUAL rules are marked", () => {
    const r = D.resolveDesignRulesForTask({ parsed: D.parseDesignRules(MINI_DOC), item: { taskType: "fix", task: "x", owns: ["src-tauri"] } });
    assert.deepEqual(r.ruleIds, ["GPU-01", "GPU-00", "AUD-01"], "a folder claim covers every rule for files inside it");
    assert.match(r.block, /- GPU-00 Gate: Ask the gate questions\. \[manual check\]/);
    assert.match(r.block, /Fix gate: .*NO_NEW_GUARD_REASON: <why>/);
  });

  test("compact fallback when nothing matches; nothing at all for scouts, read-only, non-code tasks or no doc", () => {
    const parsed = D.parseDesignRules(MINI_DOC);
    const fb = D.resolveDesignRulesForTask({ parsed, item: { taskType: "code", task: "update README.md wording" } });
    assert.equal(fb.mode, "fallback");
    assert.deepEqual(fb.ruleIds, []);
    assert.match(fb.block, /No mechanism rule matched your files\. Before touching Windows & GPU, Audio, Workers code/);
    assert.ok(fb.block.split("\n").length <= 3, "fallback stays compact");
    for (const item of [{ taskType: "scout", task: "src-tauri/src/lib.rs" }, { taskType: "code", readOnly: true, task: "src-tauri/src/lib.rs" }, { taskType: "summarize", task: "src-tauri/src/lib.rs" }, { taskType: "code", role: "scout", task: "src-tauri/x" }]) {
      assert.equal(D.resolveDesignRulesForTask({ parsed, item }).block, "", JSON.stringify(item));
    }
    assert.equal(D.resolveDesignRulesForTask({ projectPath: projectWith(null), item: { taskType: "fix", task: "src-tauri/src/lib.rs" } }).block, "");
    assert.equal(D.resolveDesignRulesForTask({ projectPath: null, item: { taskType: "fix", task: "x" } }).block, "");
  });

  test("loads the project's own doc from disk and re-reads it after an edit", () => {
    const dir = projectWith(MINI_DOC);
    assert.deepEqual(D.resolveDesignRulesForTask({ projectPath: dir, item: { taskType: "code", owns: ["server/runners.mjs"] } }).ruleIds, ["WRK-01"]);
    const file = path.join(dir, "docs", "DESIGN_RULES.md");
    fs.writeFileSync(file, MINI_DOC.replace("server/subprocess.mjs, server/runners.mjs", "server/other.mjs, server/more_files_here.mjs"));
    const t = new Date(Date.now() + 5000); fs.utimesSync(file, t, t);
    assert.deepEqual(D.resolveDesignRulesForTask({ projectPath: dir, item: { taskType: "code", owns: ["server/runners.mjs"] } }).ruleIds, []);
  });

  test("the block is hard-capped and keeps its closing lines", () => {
    const many = ["## Mechanism: Workers", ...Array.from({ length: 16 }, (_, i) => `### WRK-${i + 1}: Rule ${i}\n- Applies-To: server/**\n- Guard: workers:c${i}\n- Rule: ${"x".repeat(400)}`)].join("\n");
    const r = D.resolveDesignRulesForTask({ parsed: D.parseDesignRules(many), item: { taskType: "fix", owns: ["server/a.mjs"] } });
    assert.ok(r.block.length <= 4000, `block is ${r.block.length} chars`);
    assert.match(r.block, /…\(more rules in docs\/DESIGN_RULES\.md\)\nBefore finishing: run .*\nFix gate: /);
  });

  test("launchWorker puts the matched rules into the real bee brief (and none for a scout)", () => {
    const dir = projectWith(MINI_DOC);
    const fake = { projectExtraFolders: () => [], grantedFolders: () => [], followups: new Map(), handoffNotesBlock: () => "", steerNotes: new Map(), heavyWorkers: new Set(), runProvider: (o) => o, safeUpsertWorker: () => {}, reportsTooBig: Orchestrator.prototype.reportsTooBig, windowTooSmall: () => null, promptCap: (hint) => cliPromptMaxBytes(hint) };
    const pick = { provider: { id: "claude", runner: "claude" }, providerId: "claude" };
    const run = (item) => Orchestrator.prototype.launchWorker.call(fake, item, pick, { workerId: "w1", threadId: "t1", project: { name: "P", path: dir }, manual: false, heavy: false });
    const coder = run({ taskType: "fix", task: "Fix the session name in src-tauri/src/audio_branding.rs" });
    assert.match(coder.prompt, /## Design rules for this task/);
    assert.match(coder.prompt, /- AUD-01 Event driven: No polling timers\. \[guard audio:event-driven-no-poll\]/);
    assert.match(coder.prompt, /NO_NEW_GUARD_REASON/);
    assert.ok(coder.prompt.indexOf("Fix the session name") < coder.prompt.indexOf("## Design rules"), "rules follow the task text");
    const scout = run({ taskType: "scout", role: "scout", readOnly: true, task: "Read src-tauri/src/audio_branding.rs" });
    assert.doesNotMatch(scout.prompt, /Design rules/);
    const steered = Orchestrator.prototype.runSteered.call(fake, { taskType: "code", task: "edit web/airspace.js" }, pick, { workerId: "w1", threadId: "t1", project: { name: "P", path: dir }, manual: false, heavy: false, previous: null, step: { kind: "followup", text: "also this" } });
    assert.match(steered.prompt, /- GPU-01 No popup windows/, "a fresh steered relaunch keeps its rules");
  });
});

describe("nothing a bee matched disappears without a word", () => {
  const long = (n) => `First sentence of the rule. ${"More detail follows here. ".repeat(Math.ceil(n / 26))}`;
  const rule = (id, applies, { guard = `workers:c-${id.toLowerCase()}`, text = long(900), extra = "" } = {}) => `### ${id}: Title of ${id}\n- Applies-To: ${applies}\n- Guard: ${guard}\n- Rule: ${text}${extra}`;
  const doc = (...rules) => D.parseDesignRules(["## Mechanism: Workers", ...rules].join("\n"));
  const task = (parsed, owns, over = {}) => D.resolveDesignRulesForTask({ parsed, item: { taskType: "code", task: "x", owns }, ...over });
  const lineOf = (block, id) => block.split("\n").find((l) => l.startsWith(`- ${id} `)) || "";
  const CARDS = D.parseBuilderCards(["## Card: ONE", "- Files: server/a.mjs, server/b*.mjs", "- First check.", "- Second check.", "## Card: TWO", "- Files: server/a.mjs", "- Third check.", "## Card: THREE", "- Files: server/a.mjs, server/c.mjs", "- Fourth check."].join("\n"));

  test("the rule of the exact file is there in full, broad rules before it only get a short line", () => {
    const parsed = doc(...[1, 2, 3, 4, 5].map((n) => rule(`WRK-${n}`, "server/**")), rule("WRK-6", "server/a.mjs", { extra: "\n- Safe-Wrapper: `safe()`" }));
    const r = task(parsed, ["server/a.mjs"]);
    assert.ok(r.block.length <= 4000, String(r.block.length));
    assert.deepEqual(r.ruleIds, ["WRK-1", "WRK-2", "WRK-3", "WRK-4", "WRK-5", "WRK-6"]);
    assert.ok(lineOf(r.block, "WRK-6").includes(parsed.rules[5].rule), "full text");
    const short = lineOf(r.block, "WRK-5");
    assert.ok(short.length <= 240 && short.includes("\u2026") && short.includes("[guard workers:c-wrk-5]"), short);
    assert.match(r.block, /Before you edit files of such a rule.*read that rule in full in docs\/DESIGN_RULES\.md/);
    assert.ok(r.block.indexOf("- WRK-1 ") < r.block.indexOf("- WRK-6 "), "document order");
  });

  test("ruleIds holds only what really stands in the block; the rest is named by its ID", () => {
    const parsed = doc(...Array.from({ length: 60 }, (_, i) => rule(`WRK-${i + 1}`, "server/a.mjs")), rule("WRK-99", "server/**", { guard: "MANUAL" }));
    for (const taskType of ["code", "fix"]) {
      const r = D.resolveDesignRulesForTask({ parsed, cards: CARDS, item: { taskType, task: "x", owns: ["server/a.mjs"] } });
      assert.ok(r.block.length <= 4000, String(r.block.length));
      for (const id of r.ruleIds) assert.ok(lineOf(r.block, id), id);
      assert.ok(r.ruleIds.includes("WRK-99") && lineOf(r.block, "WRK-99").includes("[manual check]"), "a MANUAL rule always has its line");
      assert.equal(r.matchedIds.length, 61);
      const more = r.block.split("\n").find((l) => l.includes("(more rules in docs/DESIGN_RULES.md)"));
      assert.ok(more.length <= 340 && /WRK-\d+, WRK-\d+/.test(more) && /\+\d+ more/.test(more), more);
      const named = (more.match(/WRK-\d+/g) || []).length + Number(/\+(\d+) more/.exec(more)[1]);
      assert.equal(named + r.ruleIds.length, 61, "every matched rule is a line, a name or counted");
    }
  });

  test("a rule that does not fit in full is skipped, a later one that fits is still restored", () => {
    const parsed = doc(rule("WRK-1", "server/a.mjs", { text: long(3900) }), rule("WRK-2", "server/a.mjs, server/b.mjs", { text: "Small rule. With a second sentence." }));
    const r = task(parsed, ["server/a.mjs"]);
    assert.ok(lineOf(r.block, "WRK-1").length <= 240);
    assert.ok(lineOf(r.block, "WRK-2").includes("With a second sentence."));
  });

  test("a shortened rule with exceptions says so", () => {
    const r = task(doc(rule("WRK-1", "server/a.mjs", { text: long(4200), extra: "\n- Exceptions: `some_case` (allowed)." })), ["server/a.mjs"]);
    assert.match(lineOf(r.block, "WRK-1"), /\[has exceptions\]/);
  });

  test("a claim that ends in /** or /* counts as the folder", () => {
    const parsed = doc(rule("WRK-1", "server/a.mjs", { text: "Short." }));
    for (const own of ["server/**", "server/*", "server/", "server", "server\\**"]) assert.deepEqual(task(parsed, [own]).ruleIds, ["WRK-1"], own);
    assert.deepEqual(task(parsed, ["web/**"]).ruleIds, []);
  });

  test("cards: at most two, the one with most owned files first, only from a card list that was given", () => {
    const parsed = doc(rule("WRK-1", "server/**", { text: "Short." }));
    const got = (owns, over = {}) => task(parsed, owns, { cards: CARDS, ...over });
    assert.deepEqual(got(["server/a.mjs"]).cardIds, ["ONE", "TWO"], "a tie goes by the order of the page");
    assert.deepEqual(got(["server/a.mjs", "server/c.mjs"]).cardIds, ["THREE", "ONE"]);
    assert.deepEqual(got(["server/x.mjs"]).cardIds, []);
    assert.deepEqual(got([], { item: { taskType: "code", task: "look at server/c.mjs" } }).cardIds, ["THREE"], "a file named in the task counts too");
    assert.match(got(["server/a.mjs"]).block, /Search for every other place that uses the same mechanism\. Report each as fixed or not affected\.\nCard ONE:\n- First check\.\n- Second check\.\nCard TWO:/);
    for (const cards of [undefined, null]) { const r = task(parsed, ["server/a.mjs"], { cards }); assert.deepEqual(r.cardIds, []); assert.doesNotMatch(r.block, /Card |Search for every/); }
  });

  test("the cards of a project are read from its own docs folder; an oversized card never breaks the limit", () => {
    const dir = projectWith(MINI_DOC);
    const own = () => D.resolveDesignRulesForTask({ projectPath: dir, item: { taskType: "code", owns: ["server/runners.mjs"] } });
    assert.deepEqual(own().cardIds, []);
    fs.writeFileSync(path.join(dir, "docs", "BUILDER_CARDS.md"), `## Card: BIG\n- Files: server/runners.mjs\n${Array.from({ length: 9 }, () => `- ${"y".repeat(300)}`).join("\n")}\n`);
    const r = own();
    assert.deepEqual(r.cardIds, ["BIG"]);
    assert.ok(r.block.length < 1500 && r.ruleIds.join() === "WRK-01", String(r.block.length));
  });

  test("the real page keeps its limits, and the key rules of three stores arrive next to their cards", () => {
    const repo = path.resolve(import.meta.dirname, "..");
    assert.deepEqual(D.builderCardProblems(D.loadBuilderCards(repo)), []);
    const real = (own) => D.resolveDesignRulesForTask({ projectPath: repo, item: { taskType: "fix", task: "x", owns: [own] } });
    for (const [file, cards, rules] of [["checkpoints", ["FILES"], ["HST-35"]], ["scheduler", ["STORE", "RUNS"], ["WRK-42", "DAT-21"]], ["browser_store", ["STORE"], ["DAT-07", "DAT-21"]], ["orchestrator", ["RUNS"], []], ["studio", ["RUNS"], []], ["index", [], []], ["workflows", ["STORE", "RUNS"], ["DAT-21"]]]) {
      const r = real(`server/${file}.mjs`);
      assert.deepEqual(r.cardIds, cards, file);
      assert.ok(r.block.length <= 4000, `${file}: ${r.block.length}`);
      for (const id of rules) assert.ok(lineOf(r.block, id) && r.ruleIds.includes(id), `${file} needs ${id}`);
    }
    assert.ok(real("server/**").cardIds.length === 2 && real("server").block.length <= 4000);
  });

  test("v1.3.1: a web bee gets the card WEB, the server cards reach their new files, and server/index.mjs has no card", () => {
    const repo = path.resolve(import.meta.dirname, "..");
    const real = (own) => D.resolveDesignRulesForTask({ projectPath: repo, item: { taskType: "code", task: "x", owns: [own] } });
    const page = D.loadBuilderCards(repo).cards;
    assert.equal(page[0].name, "WEB", "first on the page");
    for (const file of ["web/app.js", "web/royal_sky.js", "web/browser_panel.js"]) {
      const r = real(file);
      assert.deepEqual(r.cardIds, ["WEB"], file);
      const lines = r.block.split("\n");
      assert.ok(lines.includes("Card WEB:"), file);
      for (const b of page[0].bullets) assert.ok(lines.includes(`- ${b}`), `${file}: ${b}`);
      assert.ok(r.block.length <= 4000, `${file}: ${r.block.length}`);
    }
    for (const [file, cards] of [["project_memory", ["TEXT"]], ["royal_sky_dsl", ["TEXT"]], ["rotation_recap", ["TEXT"]], ["smart_compact", ["RUNS", "TEXT"]], ["royal_sky", ["RUNS"]], ["agy_metadata", ["EXEC"]], ["index", []]]) {
      const r = real(`server/${file}.mjs`);
      assert.deepEqual(r.cardIds, cards, file);
      assert.ok(r.block.length <= 4000, `${file}: ${r.block.length}`);
    }
    assert.doesNotMatch(real("server/index.mjs").block, /^Card /m);
  });

  test("v1.3.1: seven cards are allowed and eight are not; the limits for one bee did not grow", () => {
    assert.deepEqual({ ...D.CARD_LIMITS }, { cards: 7, bullets: 6, chars: 700, perBee: 2 });
    const page = (n) => D.parseBuilderCards(Array.from({ length: n }, (_, i) => `## Card: C${i}\n- Files: web/a.js\n- One check.`).join("\n"));
    assert.deepEqual(D.builderCardProblems(page(7)), []);
    assert.deepEqual(D.builderCardProblems(page(8)), ["8 cards (1 to 7)"]);
  });
});

describe("v1.3.1: the resolver names what a brief leaves out", () => {
  const rule = (n, applies, text) => `### WRK-${n}: Title ${n}\n- Applies-To: ${applies}\n- Guard: workers:c${n}\n- Rule: ${text}`;
  const doc = (...rules) => D.parseDesignRules(["## Mechanism: Workers", ...rules].join("\n"));
  const card = (name, ...files) => `## Card: ${name}\n- Files: ${files.join(", ")}\n- Check ${name}.`;
  const cards = D.parseBuilderCards([card("ONE", "server/a.mjs"), card("TWO", "server/a.mjs", "server/b.mjs"), card("THREE", "server/b.mjs", "web/c.js")].join("\n"));
  const get = (owns, parsed, over = {}) => D.resolveDesignRulesForTask({ parsed, cards, item: { taskType: "code", task: "", owns }, ...over });
  const small = doc(rule(1, "server/**, web/**", "Short."));

  test("a third card is named as dropped, in the order of its rank", () => {
    const r = get(["server/a.mjs", "server/b.mjs", "web/c.js"], small);
    assert.deepEqual([r.cardIds, r.droppedCards], [["TWO", "THREE"], ["ONE"]]);
    assert.doesNotMatch(r.block, /ONE/, "the brief itself does not change");
    assert.deepEqual(get(["server/a.mjs"], small).droppedCards, []);
  });

  test("a file without a card is named; a folder that holds a card's file is covered, and no card page names nothing", () => {
    assert.deepEqual(get(["server/a.mjs", "server/x.mjs", "LICENSE"], small).uncoveredFiles, ["server/x.mjs", "LICENSE"]);
    assert.deepEqual(get(["server/**"], small).uncoveredFiles, []);
    assert.deepEqual(get(["server/x.mjs"], small, { cards: null }).uncoveredFiles, []);
    assert.deepEqual(get(["server/x.mjs", "LICENSE", "./server\\x.mjs", "server/x.mjs"], small).uncoveredFiles, ["server/x.mjs", "LICENSE"], "a file that is named twice is listed once");
    assert.deepEqual(get(["docs/*.md", "docs/**"], small).uncoveredFiles, ["docs"], "two patterns of one folder are one folder");
  });

  test("every matched rule is there in full, shortened or dropped, and only one of them", () => {
    const fits = get(["server/a.mjs"], small);
    assert.deepEqual([fits.ruleIds, fits.shortenedRuleIds, fits.droppedRuleIds], [["WRK-1"], [], []]);
    const parsed = doc(...Array.from({ length: 30 }, (_, i) => rule(i + 1, "server/a.mjs", i % 2 ? "Short." : `First. ${"More text here. ".repeat(60)}`)));
    const r = get(["server/a.mjs"], parsed);
    assert.ok(r.block.length <= 4000, String(r.block.length));
    assert.ok(r.shortenedRuleIds.length && r.droppedRuleIds.length);
    assert.deepEqual([...r.ruleIds, ...r.droppedRuleIds].sort(), [...r.matchedIds].sort());
    for (const { id, rule: text } of parsed.rules) {
      const line = r.block.split("\n").find((l) => l.startsWith(`- ${id} `));
      assert.equal(r.droppedRuleIds.includes(id), !line, id);
      if (line) assert.equal(r.shortenedRuleIds.includes(id), !line.includes(text), id);
    }
  });

  test("a task that gets no brief leaves nothing out", () => {
    const r = D.resolveDesignRulesForTask({ parsed: small, cards, item: { taskType: "code", readOnly: true, owns: ["server/a.mjs"] } });
    for (const key of ["droppedCards", "shortenedRuleIds", "droppedRuleIds", "uncoveredFiles"]) assert.deepEqual(r[key], [], key);
  });
});

describe("builder_brief.mjs prints the same brief for a session outside the app", () => {
  const repo = path.resolve(import.meta.dirname, "..");
  const brief = (args) => { let text = ""; let err = ""; const code = briefMain(args, { write: (t) => { text += t; }, warn: (t) => { err += t; } }); return { code, text, err }; };
  const facts = (...owns) => D.resolveDesignRulesForTask({ projectPath: repo, item: { taskType: "code", task: "", owns } });
  const strict = (...owns) => {
    const plain = brief(["--files", ...owns]); const r = brief(["--files", ...owns, "--strict"]);
    assert.equal(plain.code, 0); assert.equal(plain.err, "", "without --strict nothing new is said");
    assert.equal(r.text, plain.text, "the brief is the same with --strict");
    return { ...r, lines: r.err.split("\n"), facts: facts(...owns) };
  };
  test("--strict: a dropped card fails, for several files and for one folder", () => {
    for (const owns of [["web/app.js", "server/scheduler.mjs"], ["server"]]) {
      const r = strict(...owns);
      assert.equal(r.code, 3, owns.join());
      assert.ok(r.facts.droppedCards.length);
      assert.ok(r.lines.some((l) => l.startsWith("FAIL") && l.endsWith(`: ${r.facts.droppedCards.join(", ")}`)), r.err);
    }
  });
  test("--strict: several files fail when rules are shortened, and the message names them", () => {
    const r = strict("server/untar.mjs", "server/image_metrics.mjs");
    assert.deepEqual(r.facts.droppedCards, [], "the rules alone are the reason here");
    assert.ok(r.facts.shortenedRuleIds.length);
    assert.equal(r.code, 3);
    assert.ok(r.lines.some((l) => l.startsWith("FAIL") && l.endsWith(`: ${[...r.facts.shortenedRuleIds, ...r.facts.droppedRuleIds].join(", ")}`)), r.err);
  });
  test("--strict: one large file passes with the whole list of rules to read, also when it is named twice", () => {
    for (const owns of [["server/orchestrator.mjs"], ["server/orchestrator.mjs", "./server\\orchestrator.mjs"]]) {
      const r = strict(...owns);
      assert.equal(r.code, 0, r.err);
      const must = [...r.facts.shortenedRuleIds, ...r.facts.droppedRuleIds];
      assert.ok(must.length > 20);
      assert.ok(r.lines.some((l) => l.startsWith("NOTE") && l.includes("docs/DESIGN_RULES.md") && l.endsWith(`: ${must.join(", ")}`)), r.err);
      assert.doesNotMatch(r.err, /FAIL/);
    }
  });
  test("--strict: a test file next to one source file is no second file: the long list is a NOTE", () => {
    for (const owns of [["server/orchestrator.mjs", "tests/x.test.mjs"], ["tests/a.test.mjs", "./tests\\guards\\b.guard.mjs", "server/orchestrator.mjs"]]) {
      const r = strict(...owns);
      assert.equal(r.code, 0, r.err);
      assert.ok(r.lines.some((l) => l.startsWith("NOTE"))); assert.doesNotMatch(r.err, /FAIL/);
    }
    assert.equal(strict("server/untar.mjs", "server/image_metrics.mjs", "tests/x.test.mjs").code, 3, "two source files still fail");
    assert.equal(strict("server/untar.mjs", "server/tests/x.mjs").code, 3, "only the folder tests/ at the top counts");
  });
  test("--strict: a pattern or a folder is several files", () => {
    for (const own of ["server/orch*.mjs", "server/orchestrator.mj?", "src-tauri/", "src-tauri\\"]) {
      const r = strict(own);
      assert.ok(r.facts.shortenedRuleIds.length + r.facts.droppedRuleIds.length, own);
      assert.equal(r.code, 3, `${own}: ${r.err}`); assert.ok(r.lines.some((l) => l.startsWith("FAIL: several files")), r.err);
    }
    assert.doesNotMatch(strict("tests/**").err, /FAIL: several files/, "tests stay out of the count as a pattern too");
  });
  test("--strict: a file without a card is only a warning", () => {
    const r = strict("docs/FAQ.md", "LICENSE");
    assert.equal(r.code, 0);
    assert.match(r.err, /^WARNING[^\n]*: docs\/FAQ\.md, LICENSE\n$/);
  });
  test("--strict: a wave that fits says nothing, wherever the flag stands", () => {
    assert.deepEqual([strict("server/untar.mjs").code, brief(["--strict", "--files", "docs/FAQ.md"]).code], [0, 0]);
    assert.equal(brief(["--files", "docs/FAQ.md", "--strict", "LICENSE"]).code, 2, "the flag takes no value");
  });
  test("--strict: the program itself ends with 3, the brief on stdout and the reason on stderr", () => {
    const run = (...args) => spawnSync(process.execPath, [path.join(repo, "scripts", "builder_brief.mjs"), ...args], { encoding: "utf8", windowsHide: true, timeout: 30_000 });
    const bad = run("--files", "web/app.js,server/scheduler.mjs", "--strict");
    assert.equal(bad.status, 3, bad.stderr);
    assert.match(bad.stdout, /^## Design rules for this task/); assert.match(bad.stderr, /^FAIL/m); assert.doesNotMatch(bad.stdout, /FAIL/);
  });
  test("the catch log stays out of every prompt", () => {
    const LOG = "CATCH_LOG";
    for (const dir of ["server", "web"]) for (const f of fs.readdirSync(path.join(repo, dir), { recursive: true })) if (/\.(mjs|js)$/.test(f)) assert.ok(!fs.readFileSync(path.join(repo, dir, f), "utf8").includes(LOG), `${dir}/${f}`);
    for (const f of ["docs/DESIGN_RULES.md", "docs/BUILDER_CARDS.md", "AGENTS.md"]) assert.ok(!fs.readFileSync(path.join(repo, f), "utf8").includes(LOG), f);
  });
  test("the catch log: six columns, seven classes, a known origin, a defense in every row, plain text", () => {
    const text = fs.readFileSync(path.join(repo, "docs", "CATCH_LOG.md"), "utf8");
    assert.deepEqual(plainTextProblems("docs/CATCH_LOG.md", text), []);
    assert.doesNotMatch(text, /[A-Za-z]:\\|\/Users\/|%APPDATA%/, "no local paths");
    const rows = text.split("\n").filter((l) => /^\| v\d/.test(l)).map((l) => l.split("|").slice(1, -1).map((c) => c.trim()));
    const count = {};
    for (const r of rows) {
      assert.equal(r.length, 6, r.join("|")); assert.ok(r.every(Boolean), r.join("|"));
      assert.match(r[1], /^R[1-4]$/); assert.match(r[2], /^(first-pass|repair-induced)$/); assert.match(r[3], /^[1-7]$/);
      const key = `${r[0]} ${r[2]}`; count[key] = (count[key] || 0) + 1;
    }
    for (const [k, n] of Object.entries({ "v1.2.0 first-pass": 12, "v1.2.1 first-pass": 9, "v1.2.1 repair-induced": 2, "v1.3.0 first-pass": 14, "v1.3.0 repair-induced": 9, "v1.3.1 first-pass": 6, "v1.3.1 repair-induced": 2 })) assert.equal(count[k], n, k);
  });
  test("same block as the bee gets, for code and fix", () => {
    for (const type of ["code", "fix"]) {
      const { code, text } = brief(["--files", "server/scheduler.mjs,server/plugins.mjs", "--task", "tidy", "--type", type]);
      assert.equal(code, 0);
      assert.equal(text, `${D.resolveDesignRulesForTask({ projectPath: repo, item: { taskType: type, task: "tidy", owns: ["server/scheduler.mjs", "server/plugins.mjs"] } }).block}\n`);
    }
    assert.equal(brief(["--files", "server/a.mjs", "server/b.mjs"]).code, 0, "several files may also be written with spaces");
  });
  test("wrong use explains itself and prints no brief", () => {
    for (const args of [[], ["--files"], ["--files", "a", "--type", "scout"], ["--what"], ["--files", "a", "--task"]]) { const r = brief(args); assert.equal(r.code, 2, args.join(" ")); assert.match(r.text, /usage: node scripts\/builder_brief\.mjs/); }
  });
});

describe("fix-bee completion gate", () => {
  const fix = { taskType: "fix" };
  test("does nothing when the project has no docs/DESIGN_RULES.md", () => {
    const g = D.checkFixGuardGate([{ ok: true, workerId: "a", item: fix, diffStat: { files: ["web/app.js"] } }], { projectPath: projectWith(null) });
    assert.deepEqual(g, { applies: false, gaps: [], waived: [], satisfied: [] });
  });

  test("rules doc or tests/guards/ change = satisfied; NO_NEW_GUARD_REASON = waived; otherwise a gap", () => {
    const dir = projectWith(MINI_DOC);
    const g = D.checkFixGuardGate([
      { ok: true, workerId: "a", name: "Alpha", item: fix, diffStat: { files: [{ status: "M", path: "web/app.js" }] }, text: "fixed it" },
      { ok: true, workerId: "b", name: "Bravo", item: fix, diffStat: { files: ["web/app.js", "tests\\guards\\gpu_css.guard.mjs"] } },
      { ok: true, workerId: "c", name: "Charlie", item: fix, diffStat: { files: ["docs/DESIGN_RULES.md"] } },
      { ok: true, workerId: "d", name: "Delta", item: fix, diffStat: { files: ["web/app.js"] }, text: "done\nNO_NEW_GUARD_REASON: one-off typo in a tooltip label" },
      { ok: true, workerId: "e", name: "Echo", item: fix, text: "NO_NEW_GUARD_REASON: <why>" },
      { ok: true, workerId: "f", name: "Foxtrot", item: fix, text: "end your final report with `NO_NEW_GUARD_REASON: <why>`." },
    ], { projectPath: dir });
    assert.equal(g.applies, true);
    assert.deepEqual(g.satisfied.map((x) => x.workerId), ["b", "c"]);
    assert.deepEqual(g.satisfied[0].files, ["tests/guards/gpu_css.guard.mjs"]);
    assert.deepEqual(g.waived, [{ workerId: "d", name: "Delta", reason: "one-off typo in a tooltip label" }]);
    assert.deepEqual(g.gaps, [{ workerId: "a", name: "Alpha", filesKnown: true }, { workerId: "e", name: "Echo", filesKnown: false }, { workerId: "f", name: "Foxtrot", filesKnown: false }], "an empty / placeholder reason does not count");
  });

  test("only finished, writable fix bees are checked; the batch's files are the fallback", () => {
    const dir = projectWith(MINI_DOC);
    const g = D.checkFixGuardGate([
      { ok: true, workerId: "code", item: { taskType: "code" } },
      { ok: false, workerId: "failed", item: fix },
      { blocked: true, workerId: "blocked", item: fix },
      { ok: true, userStopped: true, workerId: "stopped", item: fix },
      { ok: true, workerId: "ro", item: { taskType: "fix", readOnly: true } },
      { ok: true, workerId: "batch", item: fix },
    ], { projectPath: dir, batchFiles: [{ status: "A", path: "tests/guards/new.guard.mjs" }] });
    assert.deepEqual(g.satisfied.map((x) => x.workerId), ["batch"]);
    assert.deepEqual(g.gaps, []);
  });

  test("formatAuditBlock reports missing regression protection (alone or with overlap flags)", () => {
    const guardGate = { applies: true, gaps: [{ workerId: "a", name: "Alpha", filesKnown: true }], waived: [{ workerId: "d", name: "Delta", reason: "one-off" }], satisfied: [] };
    assert.equal(formatAuditBlock({ overlaps: [], outOfClaim: [], guardGate }), [
      "## Fix regression-guard check (docs/DESIGN_RULES.md)",
      "- MISSING REGRESSION GUARD: fix bee Alpha changed neither docs/DESIGN_RULES.md nor tests/guards/ and gave no NO_NEW_GUARD_REASON: note",
      "- no new guard (Delta): one-off",
    ].join("\n"));
    const both = formatAuditBlock({ overlaps: [{ file: "a.js", workers: [{ name: "X" }, { name: "Y" }] }], outOfClaim: [], guardGate });
    assert.match(both, /^## File overlap & ownership check[\s\S]*- OVERLAP: a\.js edited by X, Y\n## Fix regression-guard check/);
    assert.equal(formatAuditBlock({ overlaps: [], outOfClaim: [] }), "", "nothing to flag = no block");
  });
});
