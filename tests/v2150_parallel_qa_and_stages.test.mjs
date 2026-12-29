// v2.14.0 + v2.15.0: the extra council stages (Stuck bug, Look and design, After release) and "Check and live test": one frozen
// commit for everybody, parts below 250 KB, one heavy window, one list of problems, the clip check, contact sheets, the messy pack.
// Seats are mocks: no CLI starts and no quota is used. Pages open in one hidden test browser. All data lies in the temp folder.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { closeAll, json, makeHive, script, T, until, write } from "./v2120_studio_rig.mjs";
import { git } from "../server/checkpoints.mjs";
import { CLIP_VIEWS, clipReport, findClips } from "../server/clip_check.mjs";
import { createContactSheet, gridOf, parseDetails, SHEET_MAX_DETAILS } from "../server/contact_sheet.mjs";
import { COUNCIL_STAGES, defaultCouncil, resolveCouncil } from "../server/council_presets.mjs";
import { createCouncilService } from "../server/council_service.mjs";
import { stageOutcome } from "../server/council_stages.mjs";
import { howToShow, parseSteps } from "../server/live_test.mjs";
import { assertTempFolder, createMessyPack, MESSY_NOW, MESSY_SCENARIOS } from "../server/messy_test_pack.mjs";
import { assertSameHash, chunkDiff, freezeCommit, mergeFindings, parseFindings, QA_CHUNK_MAX_BYTES, runParallelQa, sharesOneHash, splitByFile } from "../server/parallel_qa.mjs";
import { StateStore } from "../server/state_store.mjs";
import { STUCK_LABELS } from "../server/stuck_loop.mjs";
import { loadUsageCache } from "../server/telemetry.mjs";
import { isToolDenied } from "../server/tool_denied.mjs";
import { findBrowser } from "../scripts/boot_probe.mjs";
import { withTestPage } from "../scripts/clip_check.mjs";
import { contactSheetHtml, createContactSheets } from "../web/contact_sheet.js";
import { FORM_STAGES, qaRunHtml, STAGE_NAMES, stageInput } from "../web/council_stages_view.js";
import { councilStartCardHtml } from "../web/council_start.js";
import { councilRunHtml, councilViewHtml } from "../web/studio_council_view.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2150-")));
let seq = 0;
const tmp = (name) => { const d = path.join(root, `${name}-${++seq}`); fs.mkdirSync(d, { recursive: true }); return d; };
after(async () => { await closeAll(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }); });

const sh = (cwd, ...a) => execFileSync("git", ["-c", "user.name=Test Bee", "-c", "user.email=bee@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...a], { cwd, windowsHide: true, encoding: "utf8", timeout: 20_000 }).trim();
function repo(files, { branch = "main" } = {}) {
  const dir = tmp("repo"); sh(dir, "init", "-q", "-b", branch);
  for (const [f, t] of Object.entries(files)) write(dir, f, t);
  sh(dir, "add", "-A"); sh(dir, "commit", "-q", "-m", "first"); return dir;
}
const commit = (dir, files, message = "next") => { for (const [f, t] of Object.entries(files)) write(dir, f, t); sh(dir, "add", "-A"); sh(dir, "commit", "-q", "-m", message); return sh(dir, "rev-parse", "HEAD"); };
const CRC = Array.from({ length: 256 }, (_, i) => { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function png(shade = 90, w = 32, h = 20) {
  const chunk = (type, d) => { const b = Buffer.concat([Buffer.from(type, "latin1"), d]); let c = 0xffffffff; for (const v of b) c = CRC[(c ^ v) & 255] ^ (c >>> 8); const out = Buffer.alloc(b.length + 8); out.writeUInt32BE(d.length, 0); b.copy(out, 4); out.writeUInt32BE((c ^ 0xffffffff) >>> 0, b.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(Buffer.alloc((w * 3 + 1) * h, shade).map((v, i) => (i % (w * 3 + 1) ? v : 0)))), chunk("IEND", Buffer.alloc(0))]);
}
const block = (name, v) => `Notes.\n\n\`\`\`${name}\n${JSON.stringify(v)}\n\`\`\``;
const found = (...f) => block("qa-findings", f);

const PROVIDERS = () => ({
  fable: { id: "fable", label: "Claude CLI Fable", cli: "claude", runner: "claude", model: "claude-fable-5-2", quotaGroup: "claude", available: true },
  claude: { id: "claude", label: "Claude CLI", cli: "claude", runner: "claude", model: "claude-opus-5-6", quotaGroup: "claude", available: true },
  codex: { id: "codex", label: "Codex CLI", cli: "codex", runner: "codex", model: "gpt-6.3-astra", quotaGroup: "codex", available: true },
  gemini: { id: "gemini", label: "Gemini", cli: "agy", runner: "agy", model: "gemini-4-neon", quotaGroup: "gemini", available: true },
});
/** The real council service over mock seats. answer(call) -> text or a result. */
function service({ dir, answer, job = null, studio = {}, ...deps }) {
  const calls = []; const dataDir = tmp("data");
  const store = { state: { settings: { council: defaultCouncil() }, workers: [] }, getProject: (id) => (id === "p1" ? { id, path: dir } : null), getThread: () => null, getProtocol: () => "normal", recordDetachedUsage() {} };
  const orch = { quotaExcluded: () => [], updateHold: null, queenSlot: () => ({ effort: "high" }), runJobSeat: async (o) => { const call = { ...o, files: fs.readdirSync(o.cwd) }; calls.push(call); const r = await answer(call); return typeof r === "string" ? { ok: true, text: r, workerId: "w" } : { workerId: "w", ...r }; } };
  const svc = createCouncilService({ store, orch: () => orch, emit: () => {}, queenSeat: () => ({ providerId: "claude", model: "claude-opus-5-6" }), routerState: async () => ({}), providersNow: deps.providersNow || PROVIDERS, dataDir, ...deps,
    studio: { auditTarget: () => job, jobBuilders: () => [{ provider: "claude", model: "claude-opus-5-6" }], linkCouncil() {}, changed() {}, integrationHead: async () => null, ...studio } });
  return { svc, calls, dataDir, done: async (o) => { const r = await svc.run({ projectId: "p1", topic: "Is it good?", kind: "fac", ...o }); await svc.whenDone("p1"); return svc.get(r.id); } };
}

describe("v2.14.0: Stuck bug", () => {
  test("the button on the stuck card opens a council with the failed tries; its answer is a brief on that card, and only the next click starts work", async () => {
    const council = []; let bad = true;
    const h = await makeHive({ run: async (kind, o, rec) => {
      if (/STAGE: STUCK BUG|combine these answers|Fast Action Council answered/i.test(o.prompt)) { council.push(o); return "NEW-BRIEF: the cache in ui/view.txt:2 is stale. Clear it first."; }
      return script({ plans: { UI: [T("Bad"), T("Good")] }, worker: (w, r) => (r.task === "Bad" && bad ? { ok: false, text: "", error: "TypeError: cannot read x", steps: [{ type: "tool", name: "edit", detail: "ui/view.txt" }] } : undefined) })(kind, o, rec);
    } });
    await h.go(); const job = await h.finish(); const [card] = h.cards(); const entry = Object.values(h.spent(job.id).stuck)[0];
    assert.deepEqual(card.meta.questions.items[0].options, [STUCK_LABELS.investigate, "Ask a Council", STUCK_LABELS.retry, STUCK_LABELS.leave]);
    const n = h.runners.log.length; const r = await h.click(card, "Ask a Council");
    assert.equal(r.action, "council"); assert.equal(r.council.stage, "stuck_bug"); assert.equal(h.cards()[0].meta.questions.status, "pending", "the stuck card stays"); assert.equal(h.runners.log.length, n, "the click alone starts nothing");
    const run = await h.hive.council.run({ ...r.council, kind: "fac" }); await h.hive.council.whenDone(h.pid);
    const open = h.hive.council.get(run.id); assert.equal(open.status, "needs_user_decision"); assert.ok(open.result.openPoints.some((x) => x.kind === "not_signed"), "one round has no sign-off"); assert.match(h.cards()[0].meta.questions.items[0].question, /^(?![\s\S]*A council wrote)/, "no brief before the user accepts it"); h.hive.council.decide(run.id, { choice: "accept" });
    const saved = h.hive.council.get(run.id); assert.equal(saved.result.outcome.kind, "brief"); assert.equal(saved.result.outcome.autoStart, false);
    assert.ok(council.length >= 3); assert.ok(council.every((o) => o.readOnly === true));
    for (const want of [/Try 1/, /Try 3|Try 2/, /TypeError: cannot read x/, /Last tools:\n\s+- edit: ui\/view\.txt/, /<<<USER_DIRECTIVE/]) assert.match(council[0].prompt, want);
    const now = h.cards(); assert.equal(now.length, 1); assert.match(now[0].meta.questions.items[0].question, /A council wrote a new brief/); assert.deepEqual(now[0].meta.questions.items[0].options, [STUCK_LABELS.investigate, STUCK_LABELS.retry, STUCK_LABELS.leave]);
    assert.equal(h.of("worker").length, h.runners.log.slice(0, n).filter((x) => x.kind === "worker").length, "no bee was started by the brief"); assert.equal(h.studio.job(job.id).status, "ready"); assert.equal(h.spent(job.id).stuck[entry.id].settled, null);
    bad = false; await h.click(now[0], STUCK_LABELS.retry); await h.studio.whenDone(job.id); assert.match(h.of("worker").at(-1).o.prompt, /new brief of a council[\s\S]*NEW-BRIEF/);
  });
  test("a rejected answer leaves no brief, and a made-up card id is refused", async () => {
    const saved = []; const dir = repo({ "a.txt": "a\n" });
    const h = service({ dir, answer: (c) => (c.name === "x" ? "" : /Fast Action Council answered/.test(c.prompt) ? { ok: false, text: "half", error: "cut" } : "An idea"), studio: { stuckEvidence: async (p, j) => { if (j !== "j1") throw Object.assign(new Error("unknown stuck task"), { status: 404 }); return { text: "Try 1\nError: boom", cwd: dir }; }, saveStuckBrief: (...a) => saved.push(a) } });
    await assert.rejects(h.svc.run({ projectId: "p1", topic: "x", stage: "stuck_bug", jobId: "nope", stuckId: "s" }), (e) => e.status === 404); assert.equal(h.calls.length, 0);
    const run = await h.done({ stage: "stuck_bug", jobId: "j1", stuckId: "s1" }); assert.equal(run.status, "needs_user_decision"); assert.deepEqual(saved, []);
    h.svc.decide(run.id, { choice: "reject" }); assert.deepEqual(saved, []);
  });
});

describe("v2.14.0: Look and design", () => {
  const pictures = ["mockups/a.png", "mockups/b.png"];
  const dir = () => { const d = tmp("look"); for (const [i, p] of pictures.entries()) write(d, p, png(60 + i * 90)); return d; };
  test("every seat gets the real pictures and the brief, and the result names one choice", async () => {
    const d = dir();
    const h = service({ dir: d, answer: (c) => (/STAGE: LOOK AND DESIGN/.test(c.prompt) ? "Mockup 2 is clearer." : "RECOMMENDED: Mockup 2 | WHY: the main button is easy to find\nAll seats agree.") });
    const run = await h.done({ stage: "look_and_design", pictures, contextText: "A calm start page" });
    const seats = h.calls.filter((c) => /STAGE: LOOK/.test(c.prompt)); assert.equal(seats.length, 4);
    for (const c of seats) { assert.deepEqual(c.files, ["mockup_1.png", "mockup_2.png"]); assert.match(c.prompt, /mockup_1\.png, from mockups\/a\.png, sha256/); assert.match(c.prompt, /A calm start page/); assert.match(c.prompt, /No code is written yet/); assert.equal(c.readOnly, true); }
    assert.equal(fs.existsSync(seats[0].cwd), false, "the picture folder is gone again");
    assert.equal(run.status, "done"); assert.deepEqual(run.result.outcome.recommendation, { choice: "Mockup 2", why: "the main button is easy to find" }); assert.equal(run.result.outcome.autoStart, false);
    assert.match(councilRunHtml(run), /data-council-recommendation>Mockup 2</);
  });
  test("a model that cannot open pictures sits out with the reason, and one that says so is missing, never an opinion", async () => {
    const providersNow = () => { const p = PROVIDERS(); p.gemini = { ...p.gemini, runner: "qwen" }; return p; };
    const h = service({ dir: dir(), providersNow, answer: (c) => (c.provider.id === "fable" ? "PICTURES_NOT_READABLE" : /STAGE: LOOK/.test(c.prompt) ? "B" : "RECOMMENDED: B | WHY: clear") });
    const est = await h.svc.estimate({ projectId: "p1", topic: "x", stage: "look_and_design", pictures }); assert.match(councilStartCardHtml({ estimate: est }), /Gemini 4 Neon cannot sit: cannot read pictures in read-only mode/); assert.equal(est.cards.fac.turns, 3);
    const run = await h.done({ stage: "look_and_design", pictures });
    assert.deepEqual([run.result.seatStates.neon.status, run.result.seatStates.neon.error], ["skipped", "cannot read pictures in read-only mode"]); assert.equal(run.result.seatStates.fable.status, "failed"); assert.match(run.result.seatStates.fable.error, /could not read the pictures/);
    assert.equal(h.calls.some((c) => c.provider.id === "gemini"), false); assert.equal(run.status, "needs_user_decision"); assert.match(run.result.openPoints[0].text, /missing/);
  });
  test("no picture, a text file with a picture's name and a path outside are refused before any spend; two choices are no choice", async () => {
    const d = dir(); write(d, "fake.png", "not a picture at all, only text"); const h = service({ dir: d, answer: () => "x" }); const go = (p) => h.svc.run({ projectId: "p1", topic: "x", stage: "look_and_design", pictures: p });
    await assert.rejects(go([]), /needs the mockup pictures/); await assert.rejects(go(["fake.png"]), /not a PNG/); await assert.rejects(go(["../../x.png"]), /not found/); assert.equal(h.calls.length, 0);
    assert.equal(stageOutcome("look_and_design", { finalText: "RECOMMENDED: A | WHY: x\nRECOMMENDED: B | WHY: y" }).recommendation, null);
    const run = await h.done({ stage: "look_and_design", pictures }); assert.equal(run.status, "needs_user_decision"); assert.match(run.result.openPoints.at(-1).text, /one single recommended choice/);
  });
});

describe("v2.14.0: After release", () => {
  test("it reads the release's changes and the bugs since, proposes one check per bug and changes no file", async () => {
    const dir = repo({ "app.txt": "one\n" }); sh(dir, "tag", "v1.0.0"); commit(dir, { "save.txt": "RELEASED-LINE\n" }, "Add saving"); sh(dir, "tag", "v1.1.0"); commit(dir, { "save.txt": "fixed\n" }, "Fix: saving loses the last line");
    const h = service({ dir, answer: (c) => (/STAGE: AFTER RELEASE/.test(c.prompt) ? "Nothing tested saving." : "SLIPPED: Saving loses the last line | EVIDENCE: save.txt | CHECK: a test that saves and loads two lines\nSLIPPED: Slow start | EVIDENCE: user report | CHECK: a start-time limit in the boot test") });
    const run = await h.done({ stage: "after_release", bugs: "Slow start on old PCs" });
    for (const want of [/RELEASE v1\.1\.0/, /compared with v1\.0\.0/, /Add saving/, /RELEASED-LINE/, /Slow start on old PCs/, /Fix: saving loses the last line/]) assert.match(h.calls[0].prompt, want);
    assert.equal(run.status, "done"); assert.deepEqual(run.result.outcome.checks.map((c) => c.check), ["a test that saves and loads two lines", "a start-time limit in the boot test"]); assert.equal(run.result.outcome.autoEdit, false);
    assert.ok(h.calls.every((c) => c.readOnly === true)); assert.equal(sh(dir, "status", "--porcelain"), ""); assert.match(councilRunHtml(run), /These are proposals\. No file was changed/);
  });
  test("no tag, an unknown release and no known bug are said in plain words", async () => {
    const dir = repo({ "a.txt": "a\n" }); const h = service({ dir, answer: () => "x" }); const go = (o) => h.svc.run({ projectId: "p1", topic: "x", stage: "after_release", ...o });
    await assert.rejects(go({}), /no release tag/); await assert.rejects(go({ release: "v9" }), /not a tag or commit/); await assert.rejects(go({ release: "HEAD" }), /No bug is known/); assert.equal(h.calls.length, 0);
  });
});

describe("v2.15.0: one frozen commit, in parts", () => {
  test("a commit that arrives later changes nothing, unsaved files are counted, secrets stay out", async () => {
    const dir = repo({ "a.txt": "one\n" }); const first = sh(dir, "rev-parse", "HEAD"); const hash = commit(dir, { "a.txt": "two\n", ".env": "KEY=1\n", "ä name.txt": "x\n" }); write(dir, "a.txt", "not saved\n"); write(dir, "new.txt", "n\n");
    const f = await freezeCommit({ cwd: dir, git, secretName: (n) => n === ".env" }); assert.deepEqual([f.hash, f.base, f.uncommitted], [hash, first, 2]); assert.deepEqual(f.files.sort(), ["a.txt", "ä name.txt"]); assert.deepEqual(f.skipped, [".env"]); assert.doesNotMatch(f.diff, /not saved|KEY=1/);
    commit(dir, { "later.txt": "x\n" }); assert.equal(f.hash, hash);
    await assert.rejects(freezeCommit({ cwd: tmp("nogit"), git }), /no saved commit/); await assert.rejects(freezeCommit({ cwd: dir, git, base: "--evil" }), /not a commit/);
    const branch = repo({ "a.txt": "a\n" }); const main = sh(branch, "rev-parse", "HEAD"); sh(branch, "checkout", "-q", "-b", "work"); commit(branch, { "b.txt": "b\n" }); commit(branch, { "c.txt": "c\n" }); const w = await freezeCommit({ cwd: branch, git }); assert.equal(w.base, main); assert.deepEqual(w.files, ["b.txt", "c.txt"]);
    assert.deepEqual((await freezeCommit({ cwd: repo({ "only.txt": "1\n" }), git })).files, ["only.txt"], "the very first commit");
  });
  test("parts end at file borders and stay below 250,000 UTF-8 bytes; nothing is lost, also not in a file bigger than a part", () => {
    const file = (n, lines, ch = "é") => `diff --git a/${n} b/${n}\n--- a/${n}\n+++ b/${n}\n@@ -0,0 +1,${lines} @@\n${Array.from({ length: lines }, (_, i) => `+${i} ${ch.repeat(60)}\n`).join("")}`;
    const small = Array.from({ length: 12 }, (_, i) => file(`src/f${i}.js`, 600)); const huge = file("src/huge.js", 6000); const long = `diff --git a/min.js b/min.js\n--- a/min.js\n+++ b/min.js\n@@ -1 +1 @@\n+${"€".repeat(120_000)}\n`; const diff = [...small, huge, long].join("");
    assert.equal(splitByFile(diff).map((f) => f.text).join(""), diff);
    const parts = chunkDiff({ hash: "a".repeat(40), diff });
    assert.ok(parts.every((p) => Buffer.byteLength(p.text, "utf8") === p.bytes && p.bytes < QA_CHUNK_MAX_BYTES && p.text.startsWith(`Frozen commit ${"a".repeat(40)}. Part ${p.index} of ${parts.length}`)));
    for (const [i, s] of small.entries()) assert.equal(parts.filter((p) => p.text.includes(s)).length, 1, `file ${i} is whole, in one part`);
    const all = parts.map((p) => p.text).join(""); for (let i = 0; i < 6000; i += 499) assert.ok(all.includes(`+${i} ${"é".repeat(60)}\n`)); assert.equal((all.match(/€/g) || []).length, 120_000);
    assert.ok(chunkDiff({ hash: "a".repeat(40), diff, maxBytes: 100_000 }).every((p) => p.bytes < 100_000), "a tighter model gets smaller parts"); assert.deepEqual(chunkDiff({ hash: "a".repeat(40), diff, only: new Set(["src/f3.js"]) }).map((p) => p.files), [["src/f3.js"]]);
  });
});

describe("v2.15.0: the flow of a parallel check", () => {
  const H = ["1", "2", "3"].map((c) => c.repeat(40)); const diffOf = (n) => ["a.js", "b.js"].map((f) => `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n+${f === "a.js" ? n : "same"}\n`).join("");
  /** script: code(round, part), live(round) -> findings or a result; every call is logged. */
  function flow({ code = () => [], live = () => [], ...over } = {}) {
    let at = -1; let round = 0; const log = [];
    const res = (hash, r) => (Array.isArray(r) ? { hash, findings: r } : { hash, findings: [], ...r });
    return { log, run: () => runParallelQa({
      freeze: async () => { at++; round++; return { hash: H[at], base: H[2], diff: diffOf(at), files: ["a.js", "b.js"] }; },
      partsOf: async (f, { only = null }) => [["a.js"], ["b.js"]].map((files, i) => ({ index: i + 1, total: 2, files })).filter((p) => !only || p.files.some((x) => only.has(x))),
      codeCheck: async ({ frozen, part }) => { log.push(`code ${part.files} @${frozen.hash[0]}`); return res(frozen.hash, code(round, part)); },
      liveTest: async ({ frozen, again }) => { log.push(`live @${frozen.hash[0]}${again ? ` ${JSON.stringify(again)}` : ""}`); return res(frozen.hash, live(round)); }, ...over }) };
  }
  const data = { seat: "opus", file: "a.js", line: 3, title: "The total ignores the last row", severity: "high", evidence: "loop ends at length - 1" }; const clip = { title: 'Control "Save" is cut off by 12 px at the right', measured: true, target: "control|#save", view: "100", step: "Start page", severity: "high", evidence: "12 px" };
  test("both halves run at the same time on one hash, and their problems become one list without duplicates", async () => {
    let both = 0; let busy = 0; const slow = async (r) => { busy++; both = Math.max(both, busy); await new Promise((x) => setTimeout(x, 20)); busy--; return r; };
    const h = flow({ codeCheck: ({ frozen, part }) => slow({ hash: frozen.hash, findings: part.index === 1 ? [data, { ...data, seat: "fable", line: 5, title: "Total ignores last row of the table" }] : [] }), liveTest: ({ frozen }) => slow({ hash: frozen.hash, findings: [clip, { ...clip, view: "130" }, { ...clip, view: "narrow" }] }) });
    const s = await h.run(); assert.equal(both, 2); assert.equal(s.status, "problems"); assert.equal(s.rounds.length, 1); assert.ok(sharesOneHash(s.rounds[0])); assert.deepEqual([...new Set(s.rounds[0].checkers.map((c) => c.hash))], [H[0]]); assert.equal(s.rounds[0].checkers.length, 3);
    assert.deepEqual(s.findings.map((f) => [f.status, f.lanes.join(), f.views.length, f.seats.length]), [["confirmed", "code_check", 0, 2], ["confirmed", "live_test", 3, 0]]); assert.equal(s.next.autoStart, false); assert.match(s.next.brief, /a\.js:3/);
  });
  test("a checker that looked at another commit fails, and what it found is not used", async () => {
    const s = await flow({ liveTest: async () => ({ hash: H[1], findings: [clip] }) }).run(); const live = s.rounds[0].checkers.find((c) => c.lane === "live_test");
    assert.equal(live.status, "failed"); assert.match(live.error, /not at the frozen commit/); assert.equal(live.hash, H[0]); assert.deepEqual(s.findings, []); assert.equal(s.status, "incomplete", "a check that broke off is never clean"); assert.throws(() => assertSameHash({}, { hash: H[0] }), /unknown version/);
  });
  test("a problem of one model is checked by another; what nobody could check stays open", async () => {
    const f = (id, title) => ({ seat: "opus", file: id, title, severity: "low", evidence: "" }); const asked = [];
    const s = await flow({ code: (r, p) => (p.index === 1 ? [f("a.js", "Real leak"), f("a.js", "Imagined crash"), f("a.js", "Unclear naming")] : []), confirm: async ({ findings }) => { asked.push(...findings.map((x) => x.title)); const id = (t) => findings.find((x) => x.title === t).id; return [{ id: id("Real leak"), real: true, reason: "yes" }, { id: id("Imagined crash"), real: false, reason: "guarded" }]; } }).run();
    assert.equal(asked.length, 3); assert.deepEqual(Object.fromEntries(s.findings.map((x) => [x.title, x.status])), { "Real leak": "confirmed", "Imagined crash": "not_real", "Unclear naming": "open" });
  });
  test("one fix pass, then only what failed runs again on the new commit", async () => {
    let fixes = 0; const h = flow({ code: (r, p) => (r === 1 && p.index === 1 ? [data, { ...data, seat: "fable" }] : []), live: (r) => (r === 1 ? [clip] : []), fix: async ({ findings }) => { fixes++; assert.equal(findings.length, 2); return { ok: true }; } }); const s = await h.run();
    assert.equal(fixes, 1); assert.deepEqual(h.log.sort(), ["code a.js @1", "code a.js @2", "code b.js @1", "live @1", 'live @2 {"steps":["Start page"],"seats":false}']); assert.equal(s.status, "clean"); assert.deepEqual(s.findings.map((f) => f.status), ["fixed", "fixed"]); assert.ok(s.rounds.every(sharesOneHash)); assert.deepEqual(s.rounds.map((r) => r.hash), [H[0], H[1]]);
  });
  test("what the fix left over asks the user; a second pass never starts by itself; a fix that changed nothing is said", async () => {
    let fixes = 0; const h = flow({ live: () => [clip], fix: async () => { fixes++; return { ok: true }; } }); const s = await h.run(); assert.equal(fixes, 1); assert.equal(s.status, "needs_user"); assert.equal(s.next.kind, "second_fix"); assert.equal(h.log.filter((x) => x.startsWith("code")).length, 2, "the code check had nothing and does not run again");
    const f = { hash: H[0], base: H[2], diff: diffOf(0) }; const same = await flow({ live: () => [clip], freeze: async () => f, fix: async () => ({ ok: true }) }).run(); assert.equal(same.fix.status, "failed"); assert.match(same.fix.reason, /changed nothing/); assert.equal(same.rounds.length, 1);
    let n = 0; const undone = await flow({ live: () => [clip], freeze: async () => { if (n++) throw new Error("there is no change left"); return f; }, fix: async () => ({ ok: true }) }).run(); assert.equal(undone.fix.status, "failed"); assert.match(undone.fix.reason, /there is no change left/); assert.equal(undone.findings.length, 1, "the list of the first run is kept");
    const no = await flow({ live: () => [clip] }).run(); assert.equal(no.fix, null); assert.equal(no.status, "problems");
  });
  test("an unreadable list is not an empty one, and different problems in one file stay apart", () => {
    assert.equal(parseFindings("I found nothing."), null); assert.deepEqual(parseFindings(found()), []); assert.equal(parseFindings(found({ title: "x", file: ".\\src\\a.js", line: -4, severity: "HUGE" }))[0].severity, "medium");
    assert.equal(mergeFindings([{ ...data, lane: "code_check" }, { ...data, lane: "code_check", seat: "neon", line: 90, title: "Password is written to the log" }]).length, 2);
  });
});

// ---- the parts below use ONE hidden test browser ----
const BROWSER = findBrowser();
const PAGE = ({ cut = 0, last = "length", note = "" } = {}) => ({
  "index.html": `<!doctype html><html lang="en"><meta charset="utf-8"><title>Shop</title><style>body{margin:20px;font:16px sans-serif}.card{width:300px;height:60px;overflow:hidden;position:relative;border:0}#save{position:absolute;left:${200 + cut}px;top:10px;width:100px;height:30px;padding:0;border:0}#more{display:none}</style><main><section class="card"><button id="save">Save</button></section><button id="open" onclick="document.getElementById('more').style.display='block'">Show total</button><p id="more"></p></main><script src="totals.js"></script><script>document.getElementById("more").textContent = "Total " + total([1, 2, 3]);</script></html>\n`,
  "totals.js": `${note}function total(rows) {\n  let sum = 0;\n  for (let i = 0; i < rows.${last}; i++) sum += rows[i];\n  return sum;\n}\n`,
});
describe("v2.15.0: in a real hidden browser", { skip: BROWSER ? false : "no Chrome / Edge found" }, () => {
  let page; let quit; let gone; let queue = Promise.resolve();
  const alone = (fn) => { const p = queue.then(fn); queue = p.catch(() => {}); return p; }; // one page after the other
  before(async () => { await new Promise((ok, no) => { gone = withTestPage((p) => new Promise((r) => { page = p; quit = r; ok(); }), { timeoutMs: 170_000 }); gone.catch(no); }); });
  after(async () => { quit?.(); await gone; });
  const measure = (html) => alone(async () => { const f = path.join(tmp("page"), "p.html"); fs.writeFileSync(f, html); const by = {}; for (const v of CLIP_VIEWS) { await page.view(v); await page.open(pathToFileURL(f).href); by[v.id] = await page.measure(); } return clipReport(by); });

  test("the clip check fails on a planted 12 px clip at 100%, at 130% and in a narrow window, and passes without it", async () => {
    const bad = await measure(PAGE({ cut: 12 })["index.html"]); assert.equal(bad.ok, false); assert.deepEqual(bad.clips.map((c) => [c.view, c.selector, c.sides.right]), [["100", "#save", 12], ["130", "#save", 12], ["narrow", "#save", 12]]);
    assert.deepEqual([(await measure(PAGE()["index.html"])).ok, (await measure(PAGE({ cut: 1 })["index.html"])).ok, (await measure(PAGE({ cut: 2 })["index.html"])).ok], [true, true, false], "1 px is fine, 2 px is not");
    const only = await measure(`<!doctype html><style>body{margin:0}#x{position:absolute;left:1000px;width:200px}</style><button id="x">Far right</button><p style="height:3000px">long page</p>`); assert.deepEqual([...new Set(only.clips.map((c) => `${c.view} ${c.by}`))], ["130 window"], "a layout that only breaks at 130% is caught there");
    assert.equal(only.ok, false); const text = await measure(`<!doctype html><div style="width:60px;overflow:hidden;white-space:nowrap" id="t">A label that is far too long</div><div style="width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Another label with dots</div>`); assert.deepEqual([...new Set(text.clips.map((c) => `${c.kind} ${c.selector}`))], ["text #t"], "cut text counts, an ellipsis is on purpose");
    assert.equal(clipReport({ 100: { width: 1, height: 1, items: [] } }).ok, false, "a view that was not measured is never a pass"); assert.deepEqual(findClips(null), []);
  });

  test("code check and live test on ONE commit find the planted 12 px clip AND the planted data bug, fix them once and check only them again", async () => {
    const dir = repo(PAGE()); const base = sh(dir, "rev-parse", "HEAD"); const planted = commit(dir, PAGE({ cut: 12, last: "length - 1" })); write(dir, "scratch.txt", "not saved\n");
    let windows = 0; let most = 0; let slots = 0; let codeWhileLive = false; let held = false; const urls = []; let fixes = 0; const seen = { copies: new Set(), hashes: new Set(), sheets: [] };
    const heavySlot = async () => { assert.equal(held, false, "one heavy window at a time"); held = true; slots++; return { ok: true, release: () => { held = false; } }; };
    const browserShot = ({ url }) => { assert.equal(held, true, "pictures only with the slot"); windows++; most = Math.max(most, windows); urls.push(url); return alone(async () => { await page.view(CLIP_VIEWS[0]); await page.open(url); return page.shot(); }).finally(() => { windows--; }); };
    const answer = async (c) => {
      for (const m of c.prompt.matchAll(/\b[0-9a-f]{40}\b/g)) seen.hashes.add(m[0]);
      if (c.task === "Choose what to test") { const n = Number(/^(\d+)\. button "Show total"/m.exec(c.prompt)[1]); assert.ok(c.files.includes("index.html")); return block("qa-steps", [{ name: "Total shown", click: n }]); }
      if (c.task === "Look at the contact sheet") { assert.deepEqual(c.files, ["contact_sheet.png"]); return block("qa-details", [4, 1, 2, 3, 99]); }
      if (c.task === "Write the test notes" || c.task === "Judge the live test") { seen.sheets.push(c.files); return found(); }
      if (c.task === "Check reported problems") return block("qa-verdicts", [...c.prompt.matchAll(/^\[([^\]]+)\]/gm)].map((m) => ({ id: m[1], real: true, reason: "the loop stops one row early" })));
      if (/Fast Action Council answered/.test(c.prompt)) return "One bug.";
      codeWhileLive ||= held || windows > 0; await new Promise((r) => setTimeout(r, 400)); codeWhileLive ||= held || windows > 0; seen.copies.add(c.cwd);
      return c.provider.id === "codex" && fs.readFileSync(path.join(c.cwd, "totals.js"), "utf8").includes("length - 1") ? found({ title: "The total leaves out the last row", file: "totals.js", line: 3, severity: "high", evidence: "rows.length - 1" }) : found();
    };
    const job = { id: "job1", projectId: "p1", directiveId: null, status: "ready" };
    const h = service({ dir, answer, job, heavySlot, browserShot, studio: { frozenSource: async () => ({ cwd: dir, base, canFix: true }), fixFindings: async (id, o) => { fixes++; assert.equal(o.userInitiated, true); assert.equal(o.hash, planted); assert.equal(o.findings.length, 2); fs.rmSync(path.join(dir, "scratch.txt")); commit(dir, PAGE({ note: "// every row counts\n" }), "fix"); return { ok: true }; }, offerFindings: () => assert.fail("nothing is left") } });
    const ask = { projectId: "p1", source: "studio_job", targetHash: "job1", stage: "live_test", topic: "Does the shop page work?" };
    const est = await h.svc.estimate(ask); const html = councilStartCardHtml({ estimate: est, input: ask, topic: ask.topic }); assert.match(html, new RegExp(`Frozen commit ${planted.slice(0, 10)}`)); assert.match(html, /1 unsaved file is not part of it/); assert.match(html, /data-council-fix/); assert.equal(h.calls.length, 0, "the card costs nothing");
    const run = await h.done({ ...ask, fixOnce: true }); const qa = run.result.qa; assert.equal(run.status, "done", JSON.stringify([run.result.message, run.result.openPoints, qa.live.map((l) => l.problems)]));
    const [one, two] = qa.rounds; const fixed = sh(dir, "rev-parse", "HEAD");
    assert.equal(qa.rounds.length, 2); assert.deepEqual([...new Set(one.checkers.map((c) => c.hash))], [planted]); assert.deepEqual([...new Set(one.checkers.map((c) => c.lane))].sort(), ["code_check", "live_test"]); assert.deepEqual([...new Set(two.checkers.map((c) => c.hash))], [fixed]);
    for (const x of seen.hashes) assert.ok([planted, fixed, base].includes(x), x); assert.ok(codeWhileLive, "both halves ran at the same time"); assert.equal(most, 1); assert.equal(held, false);
    const clip = qa.findings.find((f) => f.measured); const data = qa.findings.find((f) => f.file === "totals.js"); assert.equal(qa.findings.length, 2, JSON.stringify(qa.findings.map((f) => f.title))); assert.match(clip.title, /"Save" is cut off by 12 px at the right/); assert.deepEqual([...clip.views].sort(), ["100", "130", "narrow"]); assert.ok(data); assert.deepEqual(qa.findings.map((f) => f.status), ["fixed", "fixed"]); assert.equal(fixes, 1);
    const live = qa.live[0]; assert.deepEqual(live.steps, ["Start page", "Total shown"]); assert.equal(live.shots.length, 6); assert.deepEqual(live.opened, [4, 1, 2]); assert.deepEqual(live.refused, [3]); assert.ok(seen.sheets.length >= 3); for (const f of seen.sheets) assert.deepEqual(f, ["contact_sheet.png", "picture_01.png", "picture_02.png", "picture_04.png"]);
    assert.ok([...seen.copies].every((c) => c !== dir && !fs.existsSync(c)), "the seats read a copy, and it is gone"); assert.equal(h.calls.some((c) => c.readOnly !== true), false); assert.ok(h.calls.filter((c) => c.stage !== "live").every((c) => c.task !== "Check the code" || c.provider.id !== "claude"));
    assert.equal(h.svc.picture(run.id, 1, "sheet").subarray(1, 4).toString(), "PNG"); assert.equal(h.svc.picture(run.id, 1, "6").subarray(1, 4).toString(), "PNG"); assert.equal(h.svc.picture(run.id, 1, "7"), null); assert.equal(h.svc.picture("../x", 1, "sheet"), null);
    const view = qaRunHtml(run, { pictureUrl: (id, r, n) => `/api/v2/council/pictures/${id}?round=${r}&n=${n}` }); assert.match(view, /0 of 6 originals loaded/); assert.match(view, /Queen Bee opened 3 of 3: 4, 1, 2/); assert.equal((view.match(/data-qa-finding="fixed"/g) || []).length, 2);
    assert.ok(slots >= 3); assert.ok(urls.every((u) => u.startsWith("http://127.0.0.1:")));
  });
});

describe("v2.15.0: contact sheets", () => {
  test("pictures are numbered 1 to N; three different originals at most, whatever is asked", () => {
    const s = createContactSheet(Array.from({ length: 7 }, (_, i) => ({ label: `View <${i + 1}>`, buffer: png(i * 30) }))); assert.deepEqual(s.grid, { cols: 3, rows: 3 }); assert.deepEqual([1, 2, 5, 30].map((n) => gridOf(n)), [{ cols: 1, rows: 1 }, { cols: 2, rows: 1 }, { cols: 3, rows: 2 }, { cols: 6, rows: 5 }]);
    const html = s.html(); assert.deepEqual([...html.matchAll(/<figcaption>(\d+)</g)].map((m) => Number(m[1])), [1, 2, 3, 4, 5, 6, 7]); assert.doesNotMatch(html, /View <1>/);
    assert.equal(SHEET_MAX_DETAILS, 3); assert.deepEqual(s.details([2, 2, 5]).pictures.map((p) => p.n), [2, 5]); const more = s.details([5, 7, 1, 99]); assert.deepEqual([more.pictures.map((p) => p.n), more.refused, more.left], [[5, 7], [1], 0]); assert.deepEqual(s.count(), { total: 7, opened: 3, left: 0 });
    assert.throws(() => createContactSheet([{ label: "x", buffer: Buffer.from("this is only some plain text") }]), /not a readable picture/); assert.throws(() => createContactSheet([]), /no pictures/); assert.deepEqual(parseDetails(block("qa-details", [3, "x", 7])), [3, 7]); assert.equal(parseDetails("three and seven"), null);
  });
  test("the app shows one picture for the whole grid, counts live, and loads originals only on a click", () => {
    const live = { round: 1, grid: { cols: 2, rows: 2 }, sheet: true, opened: [2], shots: [1, 2, 3].map((n) => ({ n, label: `Shot ${n}` })) }; let draws = 0; const sheets = createContactSheets({ rerender: () => draws++ }); const html = () => contactSheetHtml(live, { key: "k", view: sheets.view("k"), urlOf: (w) => `/p/${w}` });
    const click = (sel, dataset) => sheets.onClick({ target: { closest: (q) => (q === sel ? { dataset } : null) } });
    assert.deepEqual([...new Set(html().match(/\/p\/\w+/g))], ["/p/sheet"]); assert.match(html(), /0 of 3 originals loaded/); assert.match(html(), /Queen Bee opened 1 of 3: 2/); assert.match(html(), />Load originals</);
    assert.equal(click("[data-sheet-open]", { sheet: "k", sheetOpen: "2" }), true); assert.match(html(), /0 of 3 originals loaded/, "asked for is not loaded"); assert.deepEqual(html().match(/<img src="[^"]+"/g), ['<img src="/p/2"']); const arrive = (n, ok = true) => sheets.settled({ dataset: { sheet: "k", sheetImg: String(n) } }, ok); arrive(2); assert.match(html(), /1 of 3 originals loaded/);
    click("[data-sheet-open]", { sheet: "k", sheetOpen: "2" }); assert.match(html(), /0 of 3/); click("[data-sheet-all]", { sheetAll: "k" }); for (const n of [1, 2, 3]) arrive(n); assert.match(html(), /3 of 3 originals loaded/); assert.match(html(), /disabled>Load originals/); assert.equal(draws, 3); assert.equal(click("x", {}), false);
  });
});

describe("v2.15.0: the messy test pack", () => {
  test("all six situations are there, only below the temp folder, and the same every time", async () => {
    const parent = tmp("messy"); const p = await createMessyPack({ parent }); const q = await createMessyPack({ parent }); const s = p.scenarios;
    try {
      assert.deepEqual(Object.keys(s).sort(), MESSY_SCENARIOS.map((x) => x.id).sort()); assert.equal(MESSY_SCENARIOS.length, 6); assert.equal(s.unsaved_files.commit, q.scenarios.unsaved_files.commit, "the same commit both times");
      const temp = fs.realpathSync.native(os.tmpdir()).toLowerCase(); for (const v of Object.values(p.env)) if (v !== undefined) assert.ok(v.toLowerCase().startsWith(p.dir.toLowerCase()) && v.toLowerCase().startsWith(temp), v); assert.equal(p.env.ROYALSWARM_ACCESS_TOKEN, undefined); assert.deepEqual(fs.readdirSync(parent).length, 2);
      const cache = loadUsageCache(s.stale_usage.file, MESSY_NOW); assert.ok(JSON.stringify(cache).includes("97") || cache === null || typeof cache === "object"); assert.match(fs.readFileSync(s.stale_usage.file, "utf8"), /"weeklyPct":\s*97/);
      const store = new StateStore({ dataDir: p.dataDir, swarmStatePath: p.env.CLI_SWARM_STATE, storage: "sqlite" });
      try { const chat = store.getMessages(s.compacted_chat.threadId); assert.equal(chat[0].meta.compacted, true); assert.equal(chat.length, 2); assert.equal(store.studioStore.getJob(s.compacted_chat.jobId).status, "ready"); const cards = store.getMessages(s.second_question.threadId).filter((m) => m.meta?.questions?.status === "pending"); assert.equal(cards.length, 1); } finally { store.close(); }
      assert.ok(s.long_path.length > 260); assert.equal(fs.readFileSync(s.long_path.file, "utf8"), "still readable\n");
      const st = sh(p.projectDir, "-c", "core.longpaths=true", "status", "--porcelain", "-uall"); assert.match(st, /^\s?M notes\.txt/m); assert.match(st, /\?\? "src\/brand new\.txt"/);
      const blocked = JSON.parse(fs.readFileSync(s.blocked_read.file, "utf8")); assert.equal(isToolDenied(blocked), true); assert.equal(blocked.runner, "agy");
      const typing = JSON.parse(fs.readFileSync(s.second_question.file, "utf8")); assert.deepEqual(typing.steps.map((x) => x.do), ["type", "arrive", "type"]);
    } finally { p.cleanup(); q.cleanup(); }
    assert.deepEqual(fs.readdirSync(parent), []);
  });
  test("a folder outside temp is refused and nothing is written there", async () => {
    const before = fs.readdirSync(REPO); assert.throws(() => assertTempFolder(path.parse(REPO).root), /only works in the temp folder/); assert.throws(() => assertTempFolder(os.homedir()), /only works in the temp folder/);
    await assert.rejects(createMessyPack({ parent: os.homedir() }), /only works in the temp folder/); assert.deepEqual(fs.readdirSync(REPO), before);
  });
});

describe("v2.15.0: a real Studio job", () => {
  test("its own branch is frozen, one fix pass runs there, and what is left waits on a card for a click", async () => {
    const h = await makeHive({ depts: ["UI"], run: script({ plans: { UI: [T("Page")] } }) }); await h.go(); const job = await h.finish(); const mainHead = sh(h.dir, "rev-parse", "HEAD");
    const src = await h.studio.frozenSource(job.id); const f = await freezeCommit({ cwd: src.cwd, git, base: src.base }); assert.equal(src.canFix, true); assert.notEqual(src.cwd, h.dir); assert.deepEqual(f.files, ["ui/Page.txt"]);
    const findings = [{ id: "f1", title: "The page is empty", file: "ui/Page.txt", line: 1, evidence: [{ text: "one line only" }], status: "confirmed" }]; const workers = h.of("worker").length;
    await assert.rejects(h.studio.fixFindings(job.id, { findings, hash: f.hash }), (e) => e.status === 403); assert.equal(h.of("worker").length, workers);
    assert.deepEqual(await h.studio.fixFindings(job.id, { findings, hash: f.hash, userInitiated: true }), { ok: true }); assert.match(h.runners.log.slice(-6).map((r) => r.o.prompt).join("\n"), /Fix these confirmed problems of commit/); assert.equal(h.cards().length, 0, "the agreed pass asks nothing");
    const n = h.runners.log.length; h.studio.offerFindings(job.id, { findings, hash: f.hash }); const [card] = h.cards(); assert.match(card.meta.questions.items[0].question, /The page is empty|confirmed problem/); assert.ok(!card.meta.questions.items[0].options.includes("Ask a Council")); await new Promise((r) => setTimeout(r, 100)); assert.equal(h.runners.log.length, n, "a second pass needs a click");
    assert.equal(sh(h.dir, "rev-parse", "HEAD"), mainHead, "the user's own branch did not move");
  });
});

describe("v2.15.0: form, live-test start and skill", () => {
  test("six stages; the form offers five and sends only what its stage needs", () => {
    assert.deepEqual([...COUNCIL_STAGES].sort(), Object.keys(STAGE_NAMES).sort()); assert.deepEqual(COUNCIL_STAGES.filter((s) => !FORM_STAGES.some(([id]) => id === s)), ["stuck_bug"]);
    const f = { files: "a.md\n", pictures: " m/a.png \n\nm/b.png", release: " v1 ", bugs: "x", topic: "T" }; assert.deepEqual(stageInput("look_and_design", f), { files: ["a.md"], pictures: ["m/a.png", "m/b.png"], contextText: "T" }); assert.deepEqual(stageInput("after_release", f), { release: "v1", bugs: "x" }); assert.deepEqual(stageInput("live_test", f), {});
    const view = councilViewHtml({ form: { stage: "look_and_design" }, runs: [] }); for (const [, label] of FORM_STAGES) assert.ok(view.includes(label), label);
    const live = resolveCouncil({ kind: "fac", stage: "live_test", council: defaultCouncil(), providers: PROVIDERS() }); assert.ok(live.seats.some((s) => s.provider === "codex"), "Astra drives");
  });
  test("a copy that cannot be shown says why; a driver can only choose what is on the page or in the copy", () => {
    const d = tmp("show"); assert.throws(() => howToShow(d), /nothing to show/); write(d, "package.json", JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "1" } })); assert.throws(() => howToShow(d), /not installed in the test copy/);
    const s = tmp("static"); write(s, "public/index.html", "x"); assert.equal(howToShow(s).dir, path.join(s, "public"));
    const controls = [{ n: 1, tag: "button", text: "Go", selector: "#go" }]; assert.deepEqual(parseSteps(block("qa-steps", [{ click: 1 }, { click: 9 }, { open: "https://example.com" }, { open: "//example.com" }, { name: "P", open: "/p" }]), controls), [{ name: "Go", open: "/", click: "#go" }, { name: "P", open: "/p", click: null }]); assert.equal(parseSteps("nothing", controls), null);
  });
  test("the burst skill stands on the motion check and is free of emoji, like every new file", () => {
    const skill = fs.readFileSync(path.join(REPO, "docs", "skills", "burst-visual-verify", "SKILL.md"), "utf8"); assert.match(skill, /^---\nname: burst-visual-verify\ndescription: \S/); for (const w of ["MTH-06", "server/motion_check.mjs", "scripts/clip_check.mjs", "MNU-14", "at most three"]) assert.ok(skill.includes(w), w);
    for (const f of ["docs/skills/burst-visual-verify/SKILL.md", "server/parallel_qa.mjs", "server/parallel_qa_service.mjs", "server/live_test.mjs", "server/live_harness.mjs", "server/contact_sheet.mjs", "server/clip_check.mjs", "server/messy_test_pack.mjs", "server/council_stages.mjs", "server/council_stage_evidence.mjs", "web/contact_sheet.js", "web/council_stages_view.js"]) assert.doesNotMatch(fs.readFileSync(path.join(REPO, f), "utf8"), /\p{Extended_Pictographic}/u, f);
  });
});
