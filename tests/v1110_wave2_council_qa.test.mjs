// v1.1.10 Wave 2, lane 2E: councils and the parallel check. B-13, B-44, B-45 (one list, nothing lost or doubled), B-14 (nobody works on after
// the end), B-42 and B-47 (evidence), B-43 (labels), B-46 (settings). Fake seats, temp folders, a real database.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { endOpenRecords } from "../server/council_end.mjs";
import { changeSize, chosenFiles, workingChange } from "../server/council_evidence.mjs";
import { defaultCouncil, normalizeCouncil, recommendCouncil, resolveCouncil } from "../server/council_presets.mjs";
import { stageOutcome } from "../server/council_stages.mjs";
import { git } from "../server/checkpoints.mjs";
import { mergeFindings, runParallelQa } from "../server/parallel_qa.mjs";
import { createParallelQaService } from "../server/parallel_qa_service.mjs";
import { StateStore } from "../server/state_store.mjs";
import { qaRunHtml } from "../web/council_stages_view.js";
import { councilRunHtml } from "../web/studio_council_view.js";
import { tempDir } from "./temp_dirs.mjs";

const H = ["1", "2", "3"].map((c) => c.repeat(40));
const F = (seat, line, title, more = {}) => ({ seat, lane: "code_check", file: "a.js", line, title, severity: "high", evidence: `${seat} saw it`, ...more });
const titles = (l) => l.map((f) => f.title).sort();

describe("B-13 and B-45: one entry per problem", () => {
  test("two problems of one model stay two, wherever they are and however alike they sound", () => {
    for (const [a, b] of [["Missing null check on user", "Missing await on user save"], ["Crash", "Password is logged before the crash handler"], ["Total ignores the last row", "Total ignores the first row and header"], ["Unused import fs", "Unused import path"]]) {
      const m = mergeFindings([F("opus", 10, a), F("opus", 12, b)]); assert.deepEqual(titles(m), [a, b].sort());
    }
  });
  test("the same words of one model, from two parts or two views, are one", () => {
    const m = mergeFindings([F("opus", 10, "Total ignores the last row", { part: 1 }), F("opus", 10, "total ignores the last row.", { part: 2 })]); assert.equal(m.length, 1); assert.deepEqual(m[0].parts, [1, 2]); assert.equal(m[0].status, "open", "one model alone confirms nothing");
  });
  test("two models may word one problem differently, and a third report cannot pull two of one model together", () => {
    assert.equal(mergeFindings([F("opus", 3, "The total ignores the last row"), F("fable", 5, "Total ignores last row of the table")]).length, 1);
    const m = mergeFindings([F("opus", 10, "Missing null check on user"), F("fable", 11, "Missing check on user save"), F("opus", 12, "Missing await on user save")]); assert.ok(titles(m).includes("Missing await on user save") && titles(m).includes("Missing null check on user"));
  });
  test("half the same words from two models get a second look first", () => { assert.ok(mergeFindings([F("opus", 10, "Missing null check on user"), F("fable", 12, "Missing await on user save")]).every((f) => f.status === "open")); });
  test("a short report in the same words from two models is one confirmed entry", () => {
    for (const t of ["UI is up", "Bug", "x", "Größe 0", "NPE!"]) { const m = mergeFindings([F("opus", 3, t), F("fable", 3, `${t.toLowerCase()}.`)]); assert.deepEqual([m.length, m[0].status, m[0].seats.length], [1, "confirmed", 2], t); }
    assert.equal(mergeFindings([F("opus", 3, "UI is up"), F("fable", 90, "UI is up")]).length, 2, "another place"); assert.equal(mergeFindings([F("opus", 3, "UI is up"), F("fable", 3, "It is ok")]).length, 2, "short words alone are no match"); assert.equal(mergeFindings([F("opus", 3, "!!"), F("fable", 3, "??")]).length, 2);
  });
  test("measured problems are joined by what was measured, as before", () => { const c = { lane: "live_test", title: "cut off", measured: true, target: "control|#a" }; assert.equal(mergeFindings([{ ...c, view: "100" }, { ...c, view: "130" }, { ...c, target: "control|#b" }]).length, 2); });
});

describe("B-44: after the fix pass every problem is listed once", () => {
  const diffOf = (n) => `diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n+${n}\n`;
  const BUG = "Total ignores the last row"; const OLD = "Temp folder is never removed";
  const go = (second, { confirm = async () => [], first = [F("opus", 80, OLD)] } = {}) => { let at = -1; return runParallelQa({
    freeze: async () => ({ hash: H[++at], base: H[2], diff: diffOf(at), files: ["a.js"] }), partsOf: async () => [{ index: 1, total: 1, files: ["a.js"] }],
    codeCheck: async ({ frozen }) => ({ hash: frozen.hash, findings: at === 0 ? [F("opus", 3, BUG), F("fable", 3, BUG), ...first] : second }), liveTest: async ({ frozen }) => ({ hash: frozen.hash, findings: [] }), confirm: (x) => confirm({ ...x, at }), fix: async () => ({ ok: true }) }); };
  const list = (s) => s.findings.map((f) => [f.title, f.status]).sort();
  test("an open problem that is reported again is one entry that remembers both looks", async () => {
    const s = await go([F("fable", 81, OLD)]); assert.deepEqual(list(s), [[OLD, "open"], [BUG, "fixed"]]); const f = s.findings.find((x) => x.title === OLD); assert.deepEqual(f.seats.sort(), ["fable", "opus"]); assert.equal(f.evidence.length, 2); assert.equal(new Set(s.findings.map((x) => x.id)).size, 2);
  });
  test("the newer verdict counts: confirmed or ruled out this time", async () => {
    for (const real of [true, false]) { const s = await go([F("opus", 80, OLD)], { confirm: async ({ at, findings }) => (at === 0 ? [] : findings.map((f) => ({ id: f.id, real, reason: "looked" }))) }); assert.deepEqual(list(s), [[OLD, real ? "confirmed" : "not_real"], [BUG, "fixed"]]); }
  });
  test("a really new problem is added, and two old ones never hide behind one new report", async () => {
    const two = [F("opus", 80, "Temp folder is never removed"), F("opus", 82, "Temp file is never closed")]; const s = await go([F("fable", 81, "Temp folder never removed"), F("opus", 200, "Password is written to the log")], { first: two });
    assert.deepEqual(titles(s.findings), [BUG, "Password is written to the log", "Temp file is never closed", "Temp folder never removed"].sort());
  });
});

describe("B-14: when a run ends, nobody works on", () => {
  const working = () => ({ seatStates: { a: { status: "running" }, b: { status: "done" }, c: { status: "skipped", error: "off" } }, rounds: [{ outputs: [{ seat: "a", status: "running" }, { seat: "b", status: "done" }] }], qa: { status: "running", rounds: [{ checkers: [{ id: "live", status: "running" }, { id: "code_1", status: "done" }] }], fix: { status: "running", findings: ["f1"] } } });
  test("everything open is closed, everything else stays", () => {
    const r = working(); assert.equal(endOpenRecords(r, "cancelled", "stopped"), 5); assert.doesNotMatch(JSON.stringify(r), /"running"/); assert.equal(r.seatStates.b.status, "done"); assert.equal(r.seatStates.c.error, "off"); assert.equal(r.qa.fix.reason, "stopped"); assert.equal(endOpenRecords(r, "failed"), 0);
    for (const x of [null, "x", {}, { seatStates: 1, rounds: {}, qa: 3 }, { rounds: [null, { outputs: [null] }], seatStates: { a: null }, qa: { rounds: [null], fix: null } }]) assert.equal(endOpenRecords(x, "failed"), 0);
  });
  test("an app that closed in the middle shows Interrupted after the restart, never Working", () => {
    const dir = tempDir("rsds-w2e-"); const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json"), storage: "sqlite" });
    try {
      const rows = store.studioStore; const save = (id, status, result) => rows.saveCouncilRun({ id, projectId: "p", topic: "t", status, result }); save("council_a", "running", working()); save("council_b", "done", working()); save("council_c", "running", null);
      assert.equal(rows.pauseActiveJobsOnBoot().councils, 2); const run = rows.getCouncilRun("council_a"); assert.equal(run.status, "interrupted"); assert.equal(run.result.seatStates.a.status, "interrupted"); assert.equal(run.result.qa.rounds[0].checkers[0].status, "interrupted");
      assert.equal(rows.getCouncilRun("council_b").result.seatStates.a.status, "running", "a run that had ended is not touched"); assert.equal(rows.getCouncilRun("council_c").status, "interrupted");
      const html = `${qaRunHtml(run)}${councilRunHtml({ ...run, result: { ...run.result, seats: [{ id: "a", label: "A" }] } })}`; assert.doesNotMatch(html, /Working|>working/); assert.match(html, /Interrupted/); assert.match(html, /Fix pass: stopped before it was finished/);
    } finally { store.close?.(); }
  });
  test("Stop during the live test and during the fix pass closes every checker, and a late answer changes nothing", async () => {
    const dir = tempDir("rsds-w2e-git-"); const g = async (...a) => { const r = await git(a, { cwd: dir }); assert.ok(r.ok, r.stderr); }; fs.writeFileSync(path.join(dir, "a.js"), "one\n");
    await g("init", "-q", "-b", "main"); for (const [k, v] of [["user.name", "Test Bee"], ["user.email", "bee@example.invalid"], ["commit.gpgsign", "false"]]) await g("config", k, v); await g("add", "-A"); await g("commit", "-q", "-m", "one"); fs.writeFileSync(path.join(dir, "a.js"), "two\n"); await g("commit", "-q", "-a", "-m", "two");
    for (const where of ["live", "fix"]) {
      const saves = []; const seat = { id: "opus", provider: "claude", model: "m", label: "Opus", effort: null }; const ac = new AbortController(); let late; let turnLate; let reached; const at = new Promise((r) => { reached = r; });
      const hang = () => { reached(); return new Promise((_, no) => ac.signal.addEventListener("abort", () => no(new Error("aborted")), { once: true })); };
      const plan = { seats: [seat, { ...seat, id: "fable" }], out: [], rounds: 1, turns: 2, name: "HC", short: "HC", problem: null };
      const svc = createParallelQaService({
        engine: { plan: () => plan, room: () => 200_000, saveRun: (r) => { saves.push(structuredClone(r)); } }, queenSeat: () => ({ providerId: "claude" }), providersNow: () => ({ claude: { id: "claude", label: "Claude", runner: "claude" } }), heavySlot: async () => ({ ok: true, release() {} }), browserShot: async () => null, recentBuilders: async () => [],
        studio: { fixFindings: hang, frozenSource: async () => ({ cwd: dir, base: null, canFix: true }), jobBuilders: () => [] }, turn: () => new Promise((r) => { turnLate = r; }),
        liveLane: (o) => ({ run: async ({ copy }) => { late = () => o.onUpdate({ round: 1, late: true }); o.seatTurn({ seat, prompt: "x", cwd: dir, task: "t" }).catch(() => {}); o.onUpdate({ round: 1 }); return where === "live" ? hang() : { hash: copy.hash, findings: [{ title: "cut off", measured: true, target: "control|#a" }] }; }, close: async () => {} }),
      });
      const job = { id: "job_1" }; const prep = await svc.prepare({ project: { path: dir, id: "p" }, job, builtBy: [] });
      const started = svc.start({ o: { kind: "hc", topic: "check", source: "manual", fixOnce: true }, project: { id: "p", path: dir }, threadId: null, job, prep, c: { ac }, checkPart: async () => ({ ok: true, targetHash: prep.frozen.hash, seats: plan.seats, rounds: [{ round: 1, outputs: plan.seats.map((s) => ({ seat: s.id, status: "done", text: "```qa-findings\n[]\n```" })) }] }) });
      await at; assert.match(JSON.stringify(saves.at(-1).result.qa), /"status":"running"/); ac.abort(); const run = await started.done;
      assert.equal(run.status, "cancelled", where); assert.doesNotMatch(JSON.stringify(run.result), /"running"/); if (where === "fix") assert.equal(run.result.qa.fix.status, "cancelled"); else assert.equal(run.result.qa.rounds[0].checkers.find((c) => c.lane === "live_test").status, "cancelled");
      const before = JSON.stringify(run); const count = saves.length; late(); turnLate({ ok: true }); await new Promise((r) => setTimeout(r, 10)); assert.equal(JSON.stringify(run), before); assert.equal(saves.length, count);
    }
  });
});

describe("B-42 and B-47: the evidence", () => {
  test("a big new file is a big change, and what nobody could read is never small", async () => {
    const dir = tempDir("rsds-w2e-size-"); const g = async (...a) => { const r = await git(a, { cwd: dir }); assert.ok(r.ok, r.stderr); }; fs.writeFileSync(path.join(dir, "a.js"), "1\n");
    await g("init", "-q"); await g("config", "user.name", "Test Bee"); await g("config", "user.email", "bee@example.invalid"); await g("add", "-A"); await g("commit", "-q", "-m", "i"); const size = async () => changeSize(await workingChange(dir)); const kind = (s) => recommendCouncil({ stage: "code_check", text: "check it", ...s }).kind; const put = (f, t) => fs.writeFileSync(path.join(dir, f), t);
    put("new.js", "one\n\ntwo\ndiff --git is only a word\nthree\n"); let s = await size(); assert.deepEqual(s.lines, 4); const small = kind(s);
    put("new.js", Array.from({ length: 3000 }, (_, i) => `export const v${i} = ${i};`).join("\n")); s = await size(); assert.equal(s.lines, 3000); assert.notEqual(kind(s), small);
    put("new.js", "x\n"); for (const [f, t] of [["big.txt", "a\n".repeat(300_000)], ["pic.bin", Buffer.from([0, 1, 2, 0, 0, 255])], [".env", "A=1\n"]]) { put(f, t); assert.ok((await size()).lines > 200, f); assert.notEqual(kind(await size()), small, f); fs.rmSync(path.join(dir, f)); }
    assert.deepEqual(changeSize("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n c"), { files: 1, lines: 2 }); assert.deepEqual(changeSize(""), { files: 0, lines: 0 });
  });
  test("..notes.txt is a file of the project, ../x is not", () => {
    const up = tempDir("rsds-w2e-dots-"); const dir = path.join(up, "proj"); fs.mkdirSync(path.join(dir, "..odd"), { recursive: true }); fs.writeFileSync(path.join(dir, "..notes.txt"), "hello"); fs.writeFileSync(path.join(dir, "..odd", "a.txt"), "in"); fs.writeFileSync(path.join(up, "x.txt"), "out");
    assert.match(chosenFiles(dir, ["..notes.txt"]), /^FILE \.\.notes\.txt\nhello$/); assert.match(chosenFiles(dir, ["..odd/a.txt"]), /in$/); for (const f of ["../x.txt", "..odd/../../x.txt", path.join(up, "x.txt"), ".", "..", "..odd"]) assert.throws(() => chosenFiles(dir, [f]), f);
  });
});

test("B-43: labels in bold, underlined or numbered lines are read, and each field ends at the next label", () => {
  const pick = (t) => stageOutcome("look_and_design", { finalText: t }).recommendation; const want = { choice: "Mockup 2", why: "clear button" };
  for (const t of ["RECOMMENDED: Mockup 2 | WHY: clear button", "**RECOMMENDED:** Mockup 2 | **WHY:** clear button", "**RECOMMENDED**: Mockup 2 | **WHY**: clear button", "1. RECOMMENDED: Mockup 2 | WHY: clear button", "2) **RECOMMENDED:** **Mockup 2** **WHY:** clear button", "- __RECOMMENDED:__ Mockup 2 | __WHY__: clear button", "> 1. *RECOMMENDED:* Mockup 2 WHY : clear button", "### RECOMMENDED : Mockup 2 | WHY : clear button"]) assert.deepEqual(pick(t), want, t);
  const checks = (t) => stageOutcome("after_release", { finalText: t }).checks; const one = { slipped: "lost line", evidence: "__init__.py: 3 | 4", check: "save test" };
  for (const t of ["SLIPPED: lost line | EVIDENCE: __init__.py: 3 | 4 | CHECK: save test", "1. **SLIPPED:** lost line | **EVIDENCE:** __init__.py: 3 | 4 | **CHECK:** save test"]) assert.deepEqual(checks(t), [one], t);
  assert.equal(checks("1. SLIPPED: a | EVIDENCE: b | CHECK: c\n2. SLIPPED: d | EVIDENCE: e | CHECK: f\nNothing SLIPPED: here").length, 2); assert.deepEqual(checks("SLIPPED: a | EVIDENCE: b | CHECK:"), []); assert.equal(pick("The choice was RECOMMENDED: nowhere"), null);
});

test("B-46: only a CLI that really exists can sit", () => {
  const with_ = (provider) => { const c = defaultCouncil(); c.presets.hc.seats = [{ id: "a", provider, model: "", effort: "high" }, { id: "b", provider: "codex", model: "gpt-6.3-astra", effort: "high" }]; return c; };
  for (const id of ["constructor", "toString", "valueOf", "hasOwnProperty"]) {
    if (/^[a-z][a-z0-9_-]*$/.test(id)) assert.throws(() => normalizeCouncil(with_(id), { strict: true }), /no known CLI/, id);
    const loose = normalizeCouncil(with_(id)); const r = resolveCouncil({ kind: "hc", council: loose, providers: { codex: { id: "codex", runner: "codex", available: true } } }); assert.equal(r.seats.some((s) => s.provider === id), false, id);
  }
  assert.equal(normalizeCouncil(with_("claude"), { strict: true }).presets.hc.seats[0].provider, "claude");
});
