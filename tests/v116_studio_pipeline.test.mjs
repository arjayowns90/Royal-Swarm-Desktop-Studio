// v1.1.6 Studio pipeline: honest unfinished work (HST-30), Queen Bee's questions (HST-31), shared files (HST-32), nothing cut in silence
// (HST-33), files GitHub refuses (HST-34) and the production contract's false alarms (MTH-09). Fake CLIs, temporary repositories, SQLite.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { createWorktreeManager, listedObjects } from "../server/git_worktrees.mjs";
import { LIMIT_KEY, MAX_DRAWN_FILES, TEST_FILE_RE, allowsDrawn, drawnScope, runDetectors } from "../server/method_checks.mjs";
import { canonicalContract } from "../server/methods.mjs";
import { auditProjectMethods } from "../server/methods_upgrade.mjs";
import { productionGateOf } from "../server/production_gate.mjs";
import { studioChecklist } from "../server/step_checklist.mjs";
import { STUCK_ALLOW_LABEL, STUCK_LABELS, stuckQuestion } from "../server/stuck_loop.mjs";
import { parseLeadReply } from "../server/studio.mjs";
import { coveredByGrant, effectiveAuditChanges, ownedInside } from "../server/studio_ownership.mjs";
import { fitNotes, fitReports } from "../server/studio_reports.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";
import { GITHUB_MAX_FILE_BYTES, listUncommitted, readSizes, saveTicked, tooLargeOf } from "../server/uncommitted_files.mjs";
import { auditBatchChanges } from "../server/wave_planner.mjs";
import { applyTicks, createFileCheckCards, startTicks } from "../web/file_check_card.js";
import { acceptSender, createStudioCards, incompleteText, studioChatCards } from "../web/hill_card.js";
import { createPivotCard } from "../web/pivot_card.js";
import { choicePanelHtml } from "../web/render_utils.js";
import { T, closeAll, dropAfter, git, has, json, makeHive, makeRepo, script, until, write } from "./v2120_studio_rig.mjs";

after(closeAll);
const MB = 1024 * 1024;
const texts = (h) => h.messages().map((m) => m.text).join("\n");
const questionCards = (h) => h.messages().filter((m) => m.meta?.questions && !m.meta.questions.action);
const settled = async (h) => { const j = await h.job(); await h.studio.whenDone(j.id); return h.studio.job(j.id); };
const report = (status = "done", summary = "ok", more = {}) => json("DEPT_REPORT", { status, summary, ...more });
const big = (dir, rel, bytes) => { write(dir, rel, ""); fs.truncateSync(path.join(dir, rel), bytes); };
const ASK = { question: "Which colour should the menu have?", options: ["Red", "Blue"] };
/** Is Git LFS on this computer? Without it, the one test that needs it says so and is skipped. */
const lfs = (await execHiddenAsync("git", ["lfs", "version"], {})).ok;
const dispatch = (dept, brief) => json("DEPT_DISPATCH", { departments: [{ dept, brief }] });

// ---- a production contract with an open gate, so that jobs run and only its detectors speak
const PILLAR = { id: "world", title: "World art", methodId: "sprites", candidates: [{ id: "sprites", title: "Painted sprites" }, { id: "meshes", title: "Meshes" }], observables: [{ id: "real", text: "Real painted art", level: "must" }, { id: "light", text: "Soft light", level: "should" }] };
const hud = { id: "hud", predicateId: "registered_vector_or_hud", grantedBy: "blueprint_approval", scope: { paths: ["ui/hud/**"] }, expires: ["contract_change"], requiresInstead: "Look at it", ceiling: "PASS", recordedAs: "waived" };
const BAN = { id: "NO-RECTS", title: "No drawn stand-ins", type: "ban", enforcedBy: "detector", detector: { id: "literal_token_in_globs", literals: ["draw_rect"], globs: ["**"], tier: "block" }, exceptions: [hud] };
const WORDS = { id: "NO-WORDS", title: "No stand-in labels", type: "ban", enforcedBy: "detector", detector: { id: "placeholder_wording_scan", globs: ["**"] }, exceptions: [{ id: "user", predicateId: "user_override_unproven", grantedBy: "user_click", scope: { pillarId: "world" }, expires: ["contract_change"], requiresInstead: "The user accepts it", ceiling: "UNVERIFIED", recordedAs: "accepted_unproven" }] };
const CONTRACT = { pillars: [PILLAR], obligations: [], rules: [BAN, WORDS] };
async function openGate(h, contract = CONTRACT) {
  const gate = productionGateOf(h.store); const projectId = h.pid;
  const d = gate.saveDraft({ projectId, contract }); gate.approve({ projectId, revision: d.revision, contractHash: d.contractHash, userInitiated: true });
  gate.recordVerdict(projectId, "world", { integrationHash: "w1", capture: { ok: true, blank: false, hash: "h1", source: "server", integrationHash: "w1" }, critics: [{ maker: "openai", observables: { real: "meets", light: "meets" } }] });
  gate.approveProof({ projectId, pillarId: "world", userInitiated: true });
  assert.equal(gate.isOpen(projectId), true, "the gate of this test is open");
  if (await git(h.dir, "status", "--porcelain")) { await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "contract"); } // or the job waits for the card about unsaved files
  return gate;
}
const grantsOf = (h) => productionGateOf(h.store).evaluateGrants(h.pid).filter((g) => g.predicateId === "registered_vector_or_hud" && g.grantedBy !== "blueprint_approval");

describe("1. Queen Bee's questions (HST-31)", { concurrency: 3 }, () => {
  test("a question from her review becomes one card, after the job is closed", async () => {
    const h = await makeHive({ run: script({ over: { queen_review: () => `REPLY_TO_USER:\nDone.\n\n${json("USER_QUESTIONS", [ASK])}` } }) });
    await h.go(); await h.finish();
    const cards = questionCards(h); assert.equal(cards.length, 1); assert.equal(cards[0].meta.questions.items[0].question, ASK.question);
    const all = h.messages(); assert.ok(all.indexOf(cards[0]) > all.findIndex((m) => /^Studio job finished/.test(m.text)), "the card is the last thing the user reads");
  });
  test("a question holds the extra work back, says so, and spends no round", async () => {
    let reviews = 0;
    const h = await makeHive({ run: script({ over: { queen_review: () => { reviews++; return `REPLY_TO_USER:\nWait.\n\n${json("USER_QUESTIONS", [ASK])}\n\n${dispatch("UI", "Do more")}`; } } }) });
    await h.go(); await h.finish();
    assert.equal(reviews, 1); assert.equal(h.of("plan").length, 1, "no second plan"); assert.equal(questionCards(h).length, 1);
    assert.equal((texts(h).match(/asked you a question, so the extra work she wants from UI was not started/g) || []).length, 1);
  });
  test("without a question the extra work still starts", async () => {
    let reviews = 0;
    const h = await makeHive({ run: script({ over: { queen_review: () => (++reviews === 1 ? `REPLY_TO_USER:\nMore.\n\n${dispatch("UI", "Do more")}` : "REPLY_TO_USER:\nDone.") } }) });
    await h.go(); await h.finish(); assert.equal(h.of("plan").length, 2); assert.equal(questionCards(h).length, 0);
  });
  test("a failed job with changes still asks, a stopped job never does", async () => {
    const ask = () => `REPLY_TO_USER:\nHm.\n\n${json("USER_QUESTIONS", [ASK])}`;
    const bad = await makeHive({ run: script({ worker: () => ({ ok: false, text: "", error: "TypeError: boom" }), over: { lead_review: () => report("blocked", "It failed"), queen_review: ask } }) });
    await bad.go(); await bad.finish("failed"); assert.equal(questionCards(bad).length, bad.of("queen_review").length ? 1 : 0);
    const held = await makeHive({ run: script({ over: { queen_review: () => new Promise((r) => setTimeout(() => r(ask()), 60_000).unref()) } }) });
    const job = await held.go(); await until(() => held.of("queen_review").length, "the review"); await held.studio.stopJob(job.id); await held.studio.whenDone(job.id);
    assert.equal(held.studio.job(job.id).status, "stopped"); assert.equal(questionCards(held).length, 0);
  });
  test("a question from the review of one failed plain bee arrives once", async () => {
    let asked = false; let reviews = 0;
    const h = await makeHive({ studio: { enabled: false }, depts: [], run: async (_kind, o) => {
      if (/PLAIN (One|Two)/.test(o.prompt) && !/DISPATCH_PLAN/.test(o.prompt)) { if (/PLAIN One/.test(o.prompt)) return { ok: false, text: "", error: "TypeError: boom" }; await new Promise((r) => setTimeout(r, 600)); return "done"; }
      if (asked) return ++reviews === 1 ? `REPLY_TO_USER:\nOne bee failed.\n\n${json("USER_QUESTIONS", [ASK])}` : "REPLY_TO_USER:\nAll seen.";
      asked = true; return `REPLY_TO_USER:\nOn it.\n\n${json("DISPATCH_PLAN", ["One", "Two"].map((n) => ({ name: n, task: `PLAIN ${n}`, taskType: "read", owns: [] })))}`;
    } });
    await h.orch.handleMessage(h.tid, "go"); assert.equal(reviews, 2, "one for the failed bee, one for the batch"); assert.equal(questionCards(h).length, 1);
  });
});

describe("2. nothing is cut or dropped in silence (HST-33)", { concurrency: 3 }, () => {
  test("a Lead's reply: what goes over a limit is named", () => {
    const r = parseLeadReply([json("DEPT_DISPATCH", { tasks: Array.from({ length: 10 }, (_, i) => T(`Task ${i + 1}`)) }), report("done", "x".repeat(47_000)),
      json("SHARED_FILE_REQUEST", Array.from({ length: 10 }, (_, i) => ({ paths: [`f${i}.txt`], task: `Edit ${i}` })).concat([{ paths: [], task: "nowhere" }]))].join("\n\n"));
    assert.equal(r.tasks.length, 8); assert.equal(r.sharedRequests.length, 8); assert.equal(r.report.summary.length, 47_000, "a long report arrives whole");
    const told = r.dropped.join("\n"); for (const re of [/Task 9, Task 10/, /Edit 8 \(f8\.txt\), Edit 9 \(f9\.txt\)/, /1 shared file request\(s\) named no path/]) assert.match(told, re);
    assert.deepEqual(parseLeadReply(report("done", "short")).dropped, []);
    const cut = parseLeadReply(report("done", `START${"y".repeat(60_000)}END`)); assert.match(cut.report.summary, /^START[^]*Truncated at \d+\/60008 chars[^]*END$/); assert.match(cut.dropped[0], /48000 characters/);
    const many = parseLeadReply(json("SHARED_FILE_REQUEST", { paths: Array.from({ length: 42 }, (_, i) => `a${i}.txt`), task: "x" })); assert.equal(many.sharedRequests[0].paths.length, 40); assert.match(many.dropped[0], /a40\.txt, a41\.txt/);
    const memo = parseLeadReply(report("done", "ok", { memory: [{ kind: "rule", text: "z".repeat(1200) }] })); assert.equal(memo.report.memory[0].text.length, 1000); assert.match(memo.dropped[0], /memory entry is longer than 1000 characters/);
  });
  test("a report over 4,000 characters reaches the Queen and the job record whole", async () => {
    const body = `BEGIN ${"word ".repeat(2400)}FINISH`;
    const h = await makeHive({ run: script({ over: { lead_review: () => report("done", body) } }) }); await h.go(); await h.finish();
    assert.ok(h.of("queen_review")[0].o.prompt.includes(body)); assert.equal(Object.values(h.spent().reports)[0].summary, body);
  });
  test("a small CLI: the review fits in bytes, every cut is marked, and the rules after the reports stay", async () => {
    const h = await makeHive({ run: script({ to: ["UI", "Core"], over: { lead_review: (_o, rec) => report("done", `${rec.dept}-BEGIN ${"\u00e9\u4e16".repeat(9000)} ${rec.dept}-END`) } }) });
    const cap = 60_000; h.orch.queenPromptBytes = () => cap;
    await h.go(); await h.finish(); const { prompt } = h.of("queen_review")[0].o;
    assert.ok(Buffer.byteLength(prompt, "utf8") <= cap, `${Buffer.byteLength(prompt, "utf8")} bytes`); assert.ok(prompt.isWellFormed());
    for (const d of ["UI", "Core"]) for (const end of ["BEGIN", "END"]) assert.ok(prompt.includes(`${d}-${end}`), `${d}-${end}`);
    assert.equal((prompt.match(/\[Truncated at \d+\/\d+ chars\]/g) || []).length, 2); assert.match(prompt, /append one DEPT_DISPATCH/); assert.match(prompt, /If you need an answer of the user first/);
  });
  test("a file request done by another department: the asking Lead reads that bee's whole answer, also after a restart", async () => {
    let asks = 0; let h = null; const long = Array.from({ length: 60 }, (_, i) => `Line ${i} of the answer.`).join("\n");
    h = await makeHive({ run: script({ worker: async (o, rec) => { if (rec.dept !== "Core") return undefined; write(o.cwd, "core/calc.txt", "changed\n"); await until(() => h.tasks().some((t) => t.status === "done"), "the other bee"); h.store.setProtocol("wind_down"); return long; },
      over: { plan: (_o, rec) => `${json("DEPT_DISPATCH", { tasks: [T(`Improve ${rec.dept}`)] })}\n\n${rec.dept === "UI" && !asks++ ? json("SHARED_FILE_REQUEST", { paths: ["core/calc.txt"], task: "Change calc" }) : ""}` } }) });
    await h.go(); const { id } = await h.finish("parked"); assert.equal(h.of("lead_review").length, 0, "nothing was reviewed before the restart"); await h.restart(); h.store.setProtocol("full_tilt"); h.studio.resumeJob(id, { userInitiated: true });
    const job = await h.finish(); assert.equal(await h.show("core/calc.txt", job.integrationRef), "changed");
    const seen = h.of("lead_review").filter((r) => r.dept === "UI").map((r) => r.o.prompt).join("\n"); assert.match(seen, /Line 0 of the answer\.\n\s*Line 1 of/); assert.match(seen, /Line 59 of the answer/);
  });
  test("several departments fail: each one is named with its reason", async () => {
    const h = await makeHive({ run: script({ to: ["UI", "Core"], worker: () => ({ ok: false, text: "", error: "TypeError: boom" }), over: { lead_review: (_o, rec) => report("blocked", `${rec.dept} has no compiler`) } }) });
    await h.go(); await h.finish("failed"); const line = h.messages().find((m) => /^Studio job failed/.test(m.text)).text;
    assert.match(line, /UI: UI has no compiler/); assert.match(line, /Core: Core has no compiler/);
  });
  test("what a Lead asked for and did not get stands in its next round and in the Queen's notes", async () => {
    const h = await makeHive({ run: script({ plans: { UI: Array.from({ length: 10 }, (_, i) => T(`Job ${i + 1}`)) } }) }); await h.go(); await h.finish();
    assert.equal(h.of("worker").length, 8); for (const kind of ["lead_review", "queen_review"]) assert.match(h.of(kind)[0].o.prompt, /only the first 8 tasks of one plan count[^\n]*Job 9, Job 10/, kind);
    assert.match(h.of("lead_review")[0].o.prompt, /Not carried out as you asked:/);
  });
});

describe("3. files outside a department's folders (HST-32)", { concurrency: 3 }, () => {
  const config = { departments: [{ id: "a", owns: ["ui"] }, { id: "b", owns: ["shared/core"] }], sharedPaths: ["package.json"] };
  const judge = (file, grants, opts) => { const v = effectiveAuditChanges([file], "a", config).violations[0]; return v ? coveredByGrant(v, grants, opts) : "allowed"; };
  test("a folder grant covers what lies in it, and never another department's folder inside it", () => {
    assert.equal(judge("shared/deep/x.txt", ["shared"]), true); assert.equal(judge("shared/x.txt", ["shared/x.txt"]), true); assert.equal(judge("shared/core/x.txt", ["shared"]), false, "another department owns it");
    assert.equal(judge("sharedness/x.txt", ["shared"]), false, "a name that only starts the same"); assert.equal(judge("shared/y.txt", ["shared/x.txt"]), false); assert.equal(judge("shared/x.txt", []), false);
    for (const g of ["**", "shared/*", ".", "", "../shared", "/"]) assert.equal(judge("shared/x.txt", [g]), false, `"${g}" opens nothing`);
    assert.deepEqual(ownedInside("shared", config), [{ path: "shared/core", deptIds: ["b"] }]);
  });
  const asking = (request, o = {}) => { let asked = false; return script({ ...o, over: { plan: (_x, rec) => `${json("DEPT_DISPATCH", { tasks: [T(`Improve ${rec.dept}`)] })}\n\n${asked ? "" : ((asked = true), json("SHARED_FILE_REQUEST", request))}`, ...o.over } }); };
  const requestTask = (h) => h.tasks().find((t) => /request \d/.test(JSON.parse(t.brief || "{}").name || t.name || ""));
  test("a folder is asked for: a new file deep inside it is accepted", async () => {
    const h = await makeHive({ run: asking({ paths: ["shared"], task: "Add the table" }, { worker: (o) => { if (!/Add the table/.test(o.prompt)) return undefined; write(o.cwd, "shared/deep/table.txt", "t\n"); return "done"; } }) });
    await h.go(); const job = await h.finish(); assert.equal(await h.show("shared/deep/table.txt", job.integrationRef), "t"); assert.equal(h.tasks().every((t) => t.status === "done"), true);
  });
  test("a folder with another department inside: the bee is told, and a change there fails", async () => {
    const h = await makeHive({ depts: ["UI"], run: asking({ paths: ["shared"], task: "Add the table" }, { worker: (o) => { if (!/Add the table/.test(o.prompt)) return undefined; write(o.cwd, "shared/engine/table.txt", "t\n"); return "done"; } }) });
    h.studio.createDept({ projectId: h.pid, name: "Engine", owns: ["shared/engine"] });
    await h.go(); const job = await settled(h); const bee = h.of("worker").find((r) => /Add the table/.test(r.o.prompt)); assert.match(bee.o.prompt, /Off limits, because other departments own them: shared\/engine/);
    assert.ok(h.tasks().some((t) => t.status === "failed")); if (job.integrationRef) await assert.rejects(h.show("shared/engine/table.txt", job.integrationRef));
  });
  test("a request that needs no edit is settled in one try and leaves nothing open", async () => {
    const h = await makeHive({ run: asking({ paths: ["core/calc.txt"], task: "Add a field" }, { worker: (o) => (/Add a field/.test(o.prompt) ? "It is already there." : undefined) }) });
    await h.go(); const job = await h.finish(); const tries = h.of("worker").filter((r) => /Add a field/.test(r.o.prompt)); assert.equal(tries.length, 1, "asked once");
    const t = h.tasks().find((x) => x.status === "blocked"); assert.match(t.summary, /^No file was changed: it may already have been right\. The bee said: It is already there/); assert.equal(job.incomplete, undefined); assert.equal(h.cards().length, 0);
    assert.match(h.of("lead_review").filter((r) => r.dept === "UI").at(-1).o.prompt, /changed no file/);
  });
  test("a wildcard and a path outside the project are refused by name", async () => {
    const h = await makeHive({ run: asking([{ paths: ["core/*.txt"], task: "All of it" }, { paths: ["../secret.txt"], task: "Out" }]) }); await h.go(); await h.finish();
    const seen = h.of("lead_review")[0].o.prompt; assert.match(seen, /request for "core\/\*\.txt" was not started/); assert.match(seen, /request for "\.\.\/secret\.txt" was not started/); assert.equal(requestTask(h), undefined);
  });
});

describe("4. the production contract (MTH-09)", { concurrency: 3 }, () => {
  const contract = canonicalContract(CONTRACT);
  const scan = (dir, files, before = null, more = {}) => runDetectors({ contract, root: dir, files, ...(before ? { readBefore: (f) => before[f] } : {}), ...more });
  const folder = async (files) => { const dir = await makeRepo(); for (const [f, t] of Object.entries(files)) write(dir, f, t); return dir; };
  test("an old finding is known by its line: moved or indented it stays old, a swapped or a second one is new", async () => {
    const old = "func a():\n\tdraw_rect(box, RED)\n"; const now = (text) => folder({ "ui/a.gd": text }).then((d) => scan(d, ["ui/a.gd"], { "ui/a.gd": old }));
    const moved = await now(`# one more line\nvar x = 1\nfunc a():\n\t\tdraw_rect(box,  RED)\n`); assert.equal(moved.blocks.length, 0); assert.equal(moved.inherited.length, 1);
    const swapped = await now("func a():\n\tdraw_rect(other, BLUE)\n"); assert.equal(swapped.blocks.length, 1); assert.equal(swapped.blocks[0].line, 2);
    const twice = await now(`${old}\tdraw_rect(box, RED)\n`); assert.equal(twice.blocks.length, 1, "the same line once more is new");
    const fresh = await folder({ "ui/b.gd": old }); assert.equal(scan(fresh, ["ui/b.gd"], {}).blocks.length, 1, "a file that did not exist"); assert.equal(scan(fresh, ["ui/b.gd"]).blocks.length, 1, "no memory: strict");
  });
  test("test files are skipped, unless a rule names them", async () => {
    const files = ["tests/a.gd", "ui/b.test.js", "ui/__tests__/c.js", "test_d.py"]; const dir = await folder(Object.fromEntries([...files, "ui/contest.gd"].map((f) => [f, "draw_rect(x)\n"])));
    assert.deepEqual(scan(dir, [...files, "ui/contest.gd"]).blocks.map((b) => b.file), ["ui/contest.gd"]);
    const own = canonicalContract({ ...CONTRACT, rules: [{ ...BAN, detector: { ...BAN.detector, globs: ["tests/**"] } }] }); assert.equal(runDetectors({ contract: own, root: dir, files: ["tests/a.gd"] }).blocks.length, 1);
  });
  test("an ordinary noun only counts where it is drawn as a label", async () => {
    const dir = await folder({ "a.gd": 'var kind = "ITEM"\nvar x = "FOOD"\n', "b.gd": 'draw_string(font, "FOOD")\n', "c.gd": 'draw_string(font, "ITEM")\n', "d.gd": "var t = PLACEHOLDER\n" }); const r = scan(dir, ["a.gd", "b.gd", "c.gd", "d.gd"]);
    assert.deepEqual(r.hits.map((x) => [x.file, x.tier]), [["b.gd", "block"], ["c.gd", "flag"], ["d.gd", "flag"]]);
  });
  test("a debt cannot be washed out by a later job that starts from the changed file", async () => {
    const h = await makeHive({ run: script() }); const gate = await openGate(h); const f = "ui/a.gd"; const old = "draw_rect(old)\n";
    write(h.dir, f, `${old}draw_rect(added)\n`); const first = gate.checkFiles(h.pid, h.dir, [f], { readBefore: () => old }); assert.equal(first.blocks.length, 1); gate.noteDebt(h.pid, first.hits, { checked: [f] });
    const later = gate.checkFiles(h.pid, h.dir, [f], { readBefore: () => fs.readFileSync(path.join(h.dir, f), "utf8") }); assert.equal(later.hits.length, 1, "the debt keeps its own measure"); gate.noteDebt(h.pid, later.hits, { checked: [f] });
    assert.equal(gate.checkFiles(h.pid, h.dir, [f], { readBefore: () => fs.readFileSync(path.join(h.dir, f), "utf8") }).hits.length, 1);
    write(h.dir, f, old); assert.equal(gate.checkFiles(h.pid, h.dir, [f], { readBefore: () => old }).hits.length, 0, "back to what was old: paid");
  });
  test("a real job: old drawings in a touched file cost no try, a new one does", async () => {
    let n = 0; let clean = true;
    const h = await makeHive({ run: script({ plans: { UI: [T("Edit")] }, worker: (o) => { n++; const f = path.join(o.cwd, "ui/menu.gd"); fs.writeFileSync(f, `var n = ${n}\n${fs.readFileSync(f, "utf8")}${clean || n > 1 ? "" : "draw_rect(fresh)\n"}`); return "done"; } }) });
    write(h.dir, "ui/menu.gd", "draw_rect(old)\n"); await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "menu"); await openGate(h);
    await h.go(); const job = await h.finish(); assert.equal(n, 1); assert.match(h.of("queen_review")[0].o.prompt, /already there before this job, so not counted as new: ui\/menu\.gd/); await h.studio.acceptJob(job.id, "keep");
    clean = false; n = 0; await h.orch.handleMessage(h.tid, "again"); const next = await until(() => h.studio.jobs(h.pid).find((j) => j.id !== job.id), "the next job"); await h.studio.whenDone(next.id);
    assert.equal(n, 2, "the added one was refused once"); assert.match(h.of("worker").at(-1).o.prompt, /Fix every one of these: ui\/menu\.gd:\d+ uses "draw_rect"/);
  });
  const drawing = (files, state) => script({ plans: { UI: [T("Draw")] }, worker: (o) => { state.n++; for (const f of files) write(o.cwd, f, `draw_rect(a${state.n})\n`); return "done"; } });
  test("Allow These Exact Files: the exact files are allowed, everything else is not, and the work goes on", async () => {
    const state = { n: 0 }; const files = ["ui/one.gd", "ui/two.gd"]; const h = await makeHive({ run: drawing(files, state) }); const gate = await openGate(h);
    await h.go(); const job = await settled(h); const card = h.cards()[0]; const item = card.meta.questions.items[0]; assert.equal(item.options.at(-1), STUCK_ALLOW_LABEL, "the last button: key 1 never grants anything"); assert.equal(item.options.filter((x) => x === STUCK_ALLOW_LABEL).length, 1); assert.match(choicePanelHtml(card), /Allow These Exact Files<small class="choice-opt-hint">The named files may draw shapes/); assert.match(item.question, /refused shapes or labels drawn in code in 2 files/);
    const list = h.messages().find((m) => /refused shapes or labels drawn in code in these files:/.test(m.text)); for (const f of files) assert.ok(list.text.includes(`- ${f}`)); assert.ok(h.messages().indexOf(list) < h.messages().findIndex((m) => m.id === card.id), "read first, then decide");
    await h.click(card, STUCK_ALLOW_LABEL); const last = h.studio.jobs(h.pid)[0]; await h.studio.whenDone(last.id); await h.studio.whenDone(job.id);
    const grants = grantsOf(h); assert.equal(grants.length, 1); assert.equal(grants[0].ruleId, "NO-RECTS"); assert.deepEqual([...grants[0].scope.paths].sort(), files);
    write(h.dir, "ui/three.gd", "draw_rect(x)\n"); write(h.dir, "ui/one.gd", "draw_rect(x)\n"); assert.deepEqual(gate.checkFiles(h.pid, h.dir, ["ui/one.gd", "ui/three.gd"]).blocks.map((b) => b.file), ["ui/three.gd"]);
    assert.ok(h.studio.jobs(h.pid).some((j) => j.status === "ready" && !j.incomplete)); assert.match(texts(h), /You allowed shapes and labels drawn in code in exactly these files:\n- ui\/one\.gd\n- ui\/two\.gd/);
  });
  test("the retry cannot start: the new exception is taken back", async () => {
    const state = { n: 0 }; const h = await makeHive({ run: drawing(["ui/one.gd"], state) }); const gate = await openGate(h); await h.go(); await settled(h); const tries = state.n; const made = []; const { allowDrawnFiles } = gate; gate.allowDrawnFiles = (o) => { const g = allowDrawnFiles(o); made.push(...g); return g; };
    h.store.updateProject(h.pid, { studio: { enabled: false } });
    await Promise.allSettled([h.click(h.cards()[0], STUCK_ALLOW_LABEL)]); assert.equal(made.length, 1, "it was issued first"); assert.equal(state.n, tries, "nothing ran"); assert.deepEqual(grantsOf(h), []);
  });
  test("over 40 files: no button, also with a common folder; other failures: no button", async () => {
    const many = (dir) => Array.from({ length: 41 }, (_, i) => ({ ruleId: "NO-RECTS", file: `${dir(i)}/f${i}.gd` }));
    assert.equal(MAX_DRAWN_FILES, 40); assert.equal(drawnScope(many(() => "ui/art")), null, "never a folder instead"); assert.equal(drawnScope(many((i) => (i % 2 ? "a" : "b"))), null); assert.equal(drawnScope([]), null);
    const forty = many(() => "ui").slice(0, 40); assert.deepEqual(drawnScope([...forty, forty[0]]), { files: forty.map((b) => b.file) }, "the same file twice is one file, and nothing but files comes back");
    const h = await makeHive({ run: script({ worker: () => ({ ok: false, text: "", error: "TypeError: boom" }) }) }); await h.go(); await settled(h);
    assert.ok(h.cards().length); assert.equal(JSON.stringify(h.cards()[0].meta.questions.items).includes(STUCK_ALLOW_LABEL), false); assert.ok(JSON.stringify(h.cards()[0].meta.questions.items).includes(STUCK_LABELS.retry));
  });
  test("the new job is cancelled at the card about unsaved files: no bee started, so the exception goes too", async () => {
    const state = { n: 0 }; const run = drawing(["ui/one.gd"], state); const h = await makeHive({ run: (kind, o, rec) => (kind === "lead_review" ? report("blocked", "It failed") : run(kind, o, rec)) }); await openGate(h);
    await h.go(); const old = await h.finish("failed"); const tries = state.n; write(h.dir, "notes.txt", "mine\n"); await h.click(h.cards()[0], STUCK_ALLOW_LABEL); assert.equal(grantsOf(h).length, 1);
    const card = await until(() => h.fileChecks.list()[0], "the file card"); await h.fileChecks.answer(card.checkId, { choice: "cancel" }); const next = h.studio.jobs(h.pid).find((j) => j.id !== old.id); await h.studio.whenDone(next.id);
    assert.equal(h.studio.job(next.id).status, "stopped"); assert.equal(state.n, tries); assert.deepEqual(grantsOf(h), []); assert.match(texts(h), /No bee that could use it started, so the exception for shapes and labels drawn in code was taken back/);
  });
  test("a file name no exception can hold gets no button", () => {
    assert.equal(drawnScope([{ file: "app/[id]/page.tsx" }]), null); assert.equal(drawnScope([{ file: "Assets/@UI/Hud.cs" }]), null); for (const f of ["ui/*.gd", "ui/**", "ui/a?.gd", "../a.gd", "-/-"]) assert.equal(drawnScope([{ file: "ui/ok.gd" }, { file: f }]), null, f); assert.deepEqual(drawnScope([{ file: "ui/my hud (1).gd" }]).files, ["ui/my hud (1).gd"]);
  });
  test("Checkpointed: a stand-in left in a shared file by a bee that was cut off is still new after Resume", async () => {
    let h = null; let n = 0; let asked = false; h = await makeHive({ workspace: "in_place_checkpointed", run: script({ worker: (o) => { if (!/Draw the bar/.test(o.prompt)) return undefined; const f = path.join(o.cwd, "lib/bar.gd"); if (++n === 1) { fs.appendFileSync(f, "draw_rect(fake)\n"); h.store.setProtocol("wind_down"); return { ok: false, text: "", error: "TypeError: boom" }; } fs.appendFileSync(f, "# touched\n"); return "done"; },
      over: { plan: (_o, rec) => `${json("DEPT_DISPATCH", { tasks: [T(`Improve ${rec.dept}`)] })}\n\n${asked ? "" : ((asked = true), json("SHARED_FILE_REQUEST", { paths: ["lib/bar.gd"], task: "Draw the bar" }))}` } }) });
    write(h.dir, "lib/bar.gd", "draw_rect(old)\n"); await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "bar"); const gate = await openGate(h);
    await h.go(); const { id } = await h.finish("parked"); await h.restart(); h.store.setProtocol("full_tilt"); h.studio.resumeJob(id, { userInitiated: true }); await h.studio.whenDone(id);
    assert.ok(n >= 2, "the task went on"); assert.match(fs.readFileSync(path.join(h.dir, "lib/bar.gd"), "utf8"), /fake/); const debt = gate.status(h.pid).pillars.flatMap((p) => p.debt || []); assert.ok(JSON.stringify(gate.status(h.pid)).includes("lib/bar.gd"), `the stand-in is an open finding: ${JSON.stringify(debt)}`);
  });
  test("only the user can allow it, and one that fails halfway leaves nothing", async () => {
    const h = await makeHive({ run: script() }); const gate = await openGate(h); const blocks = [{ ruleId: "NO-RECTS", file: "ui/a.gd" }, { ruleId: "NO-WORDS", file: "ui/b.gd" }]; const { revision } = gate.drawnFiles(h.pid, blocks);
    assert.throws(() => gate.allowDrawnFiles({ projectId: h.pid, blocks, revision }), (e) => e.status === 403);
    assert.deepEqual(gate.allowDrawnFiles({ projectId: h.pid, blocks, revision, userInitiated: true }).map((g) => g.ruleId), ["NO-RECTS", "MTH-05"], "a rule without that exception goes through the built-in one");
    for (const g of grantsOf(h)) gate.revokeGrant(g.id, { userInitiated: true });
    assert.throws(() => gate.allowDrawnFiles({ projectId: h.pid, blocks: [blocks[0], { ruleId: "NO-WORDS", file: "../x.gd" }], revision, userInitiated: true })); assert.deepEqual(grantsOf(h), []);
  });
});

describe("5. unfinished work is never called proven or complete (HST-30)", { concurrency: 3 }, () => {
  const half = (o = {}) => script({ plans: { UI: [T("Good"), T("Bad")] }, worker: (_o, rec) => (rec.task === "Bad" ? { ok: false, text: "", error: "TypeError: boom" } : undefined), over: { lead_review: () => report("done", "fine"), ...o } });
  test("a lost task: the job names it, the seal is not proven, and merging asks for its own yes", async () => {
    const h = await makeHive({ run: half() }); await openGate(h); await h.go(); const job = await h.finish();
    assert.equal(job.incomplete.count, 1); assert.equal(job.incomplete.tasks[0].name, "Bad"); assert.equal(job.proofSeal.status, "unverified"); assert.equal(job.proofSeal.incomplete, true); assert.match(job.proofSeal.summary, /^Not complete: "Bad" in UI/);
    assert.match(texts(h), /Studio job finished, but not complete: "Bad" in UI/); assert.match(h.of("queen_review")[0].o.prompt, /## Not finished\n"Bad" in UI/);
    const yes = { confirmUnverified: true, confirmQualityUnproven: true }; await assert.rejects(h.studio.acceptJob(job.id, "merge", yes), (e) => e.status === 409 && e.code === "job_incomplete" && e.openWork.lost.length === 1);
    assert.equal(has(h.dir, "ui/Good.txt"), false); await h.studio.acceptJob(job.id, "merge", { ...yes, confirmIncomplete: true }); assert.equal(has(h.dir, "ui/Good.txt"), true); assert.equal(h.studio.job(job.id).status, "merged");
  });
  test("the same answer after a restart, and Keep needs no extra yes", async () => {
    const h = await makeHive({ run: half() }); await h.go(); const job = await h.finish(); assert.equal(job.incomplete.count, 1); await h.restart(); assert.deepEqual(h.studio.job(job.id).incomplete, job.incomplete); await h.studio.acceptJob(job.id, "keep");
  });
  test("a department whose Lead is blocked counts, and a finished job stays proven", async () => {
    const h = await makeHive({ run: script({ to: ["UI", "Core"], over: { lead_review: (_o, rec) => (rec.dept === "Core" ? report("blocked", "No compiler") : undefined) } }) }); await openGate(h);
    await h.go(); const job = await h.finish(); assert.deepEqual(job.incomplete.depts, [{ dept: "Core", status: "blocked" }]); assert.equal(job.proofSeal.status, "unverified");
    const ok = await makeHive({ run: script() }); await openGate(ok); await ok.go(); const fine = await ok.finish(); assert.equal(fine.incomplete, undefined); assert.equal(fine.proofSeal.status, "proven"); await ok.studio.acceptJob(fine.id, "merge", { confirmUnverified: true });
  });
  test("a task that a finished one replaced is not open any more", async () => {
    let n = 0; const h = await makeHive({ run: half({ lead_review: () => (++n === 1 ? `${report("rework", "again")}\n\n${json("DEPT_DISPATCH", { tasks: [T("Bad again", { replaces: ["Bad"] })] })}` : report("done", "fine")) }) });
    await h.go(); assert.equal((await h.finish()).incomplete, undefined);
  });
  test("a stuck task stays open when Queen Bee sends the department another round", async () => {
    let reviews = 0; const h = await makeHive({ run: script({ plans: { UI: [T("Bad")] }, worker: (_o, rec) => (rec.task === "Bad" ? { ok: false, text: "", error: "TypeError: boom" } : undefined),
      over: { plan: (o) => (/Do more/.test(o.prompt) ? json("DEPT_DISPATCH", { tasks: [T("Other work")] }) : json("DEPT_DISPATCH", { tasks: [T("Good"), T("Bad")] })), lead_review: () => report("done", "fine"), queen_review: () => (++reviews === 1 ? `REPLY_TO_USER:\nMore.\n\n${dispatch("UI", "Do more")}` : "REPLY_TO_USER:\nDone.") } }) });
    await openGate(h); await h.go(); const job = await h.finish(); assert.equal(h.tasks(2).length, 2, "two Lead rounds"); assert.deepEqual(job.incomplete?.tasks.map((t) => t.name), ["Bad"]); assert.equal(job.proofSeal.status, "unverified");
  });
  test("a picture without a free generator is told, and blocks no merge", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("Good"), T("Hero picture", { taskType: "image_gen" })] } }), router: { enabled: { gemini: false } } }); await openGate(h); await h.go(); const job = await h.finish();
    assert.deepEqual(h.tasks().map((t) => t.status).sort(), ["blocked_asset", "done"]); assert.equal(job.incomplete, undefined);
    assert.equal(job.proofSeal.status, "proven", "it says the same as the card and the merge"); assert.match(job.proofSeal.summary, /Still waiting for a picture generator: "Hero picture" in UI/); const { prompt } = h.of("queen_review")[0].o; assert.match(prompt, /## Waiting for a picture generator\n"Hero picture" in UI/); assert.doesNotMatch(prompt, /## Not finished/);
    await h.studio.acceptJob(job.id, "merge", { confirmUnverified: true }); assert.equal(h.studio.job(job.id).status, "merged");
  });
  test("the checklist step stays open, and the same step is finished when the job goes on", () => {
    const cl = { steps: [{ text: "One", status: "in_progress" }, { text: "Two", status: "pending" }] }; const open = studioChecklist(cl, "ready", { incomplete: true }); assert.deepEqual(open.steps.map((s) => s.status), ["failed", "pending"]);
    assert.deepEqual(studioChecklist(open, "ready").steps.map((s) => s.status), ["done", "pending"]); assert.deepEqual(studioChecklist(cl, "ready").steps.map((s) => s.status), ["done", "pending"]);
  });
  test("both cards say what is open and send the extra yes", async () => {
    const incomplete = { depts: [{ dept: "Core", status: "blocked" }], tasks: [{ dept: "UI", name: "Bad", status: "failed" }], count: 2 }; const said = 'Core (blocked), "Bad" in UI (failed)'; assert.equal(incompleteText(incomplete), said); assert.equal(incompleteText(undefined), "");
    const job = { id: "job_1", status: "ready", threadId: "t1", workspace: "isolated_worktrees", isolated: true, waxSeal: { status: "passed" }, incomplete, proofSeal: { status: "unverified", incomplete: true, summary: "x" }, pollenTotal: 2, pollenDone: 1, launchesUsed: 3 };
    const html = studioChatCards({ enabled: true, job, threadId: "t1" }).join(""); assert.match(html, /hs-chip bad">Not complete</); assert.ok(html.includes("Not finished"));
    const calls = []; const asked = []; const deps = { api: async (url, body) => { calls.push([url, body]); return {}; }, toast: () => {}, confirmBox: async (o) => { asked.push(o); return true; }, rerender: () => {} };
    const click = async (card, sel, dataset) => { card.onClick({ target: { closest: (s) => (s === sel ? { dataset } : null) } }); await new Promise((r) => setTimeout(r, 20)); };
    await click(createStudioCards({ ...deps, getContext: () => ({ projectId: "p", threadId: "t1", job }) }), "[data-job-accept]", { jobId: "job_1", jobAccept: "merge" });
    assert.match(asked[0].text, /This job is not complete, and only the finished part is merged/); assert.ok(asked[0].text.includes(said)); assert.deepEqual(calls.find(([u]) => u.endsWith("/accept"))[1], { action: "merge", confirmIncomplete: true });
    calls.length = 0; const pillar = { id: "world", title: "World art", open: false, verdict: "UNVERIFIED", methodId: "sprites" }; const view = { contract: { revision: 1, resolved: true, pillars: [PILLAR] }, gate: { open: false, mode: "locked" }, pillars: [pillar], exceptions: [], job, waxSeal: job.waxSeal };
    const pivot = createPivotCard({ ...deps, api: async (url, body) => { calls.push([url, body]); return view; }, getContext: () => ({ projectId: "p", threadId: "t1", job }) }); await pivot.load("p");
    await click(pivot, "[data-pv-merge]", {}); assert.ok(asked[1].text.includes(said)); assert.deepEqual(calls.find(([u]) => u.endsWith("/accept"))[1], { action: "merge", confirmQualityUnproven: true, confirmIncomplete: true });
  });
});

describe("6. files GitHub refuses (HST-34)", { concurrency: 2 }, () => {
  const by = (list, p) => list.files.find((f) => f.path === p);
  test("60 MB: the box for all files leaves it alone, and a tick by hand saves it", async (t) => {
    const dir = await makeRepo(); dropAfter(t, dir); big(dir, "movie.bin", 60 * MB); write(dir, "note.txt", "n\n"); const check = await listUncommitted(dir); const f = by(check, "movie.bin"); assert.deepEqual([f.big, f.locked, f.ticked], [true, false, false]);
    const boxes = [{ dataset: { fcAll: "" } }, ...check.files.map((x) => ({ dataset: { fcPath: x.path } }))];
    const root = { dataset: { fcCard: "c1" }, contains: () => false, querySelectorAll: (s) => (s === "[data-fc-path]" ? boxes.slice(1) : []), querySelector: (s) => (s === "[data-fc-all]" ? boxes[0] : null) }; for (const b of boxes) b.closest = () => root;
    const cards = createFileCheckCards({ api: async () => ({ check }), toast: () => {}, modal: () => {}, rerender: () => {} }); cards.open({ checkId: "c1", projectId: "p", threadId: "t", kind: "studio", folder: true, total: 2, writing: false, who: [], again: false });
    await until(() => cards.onChange({ target: Object.assign(boxes[0], { checked: true }) }), "the list", 3000); const ticked = () => boxes.slice(1).filter((b) => b.checked).map((b) => b.dataset.fcPath);
    assert.deepEqual(ticked(), ["note.txt"]); assert.equal(boxes[0].checked, true, "the box counts what it can tick");
    const movie = boxes.find((b) => b.dataset.fcPath === "movie.bin"); cards.onChange({ target: Object.assign(movie, { checked: true }) }); assert.deepEqual(ticked().sort(), ["movie.bin", "note.txt"]); cards.onChange({ target: Object.assign(boxes[0], { checked: false }) }); assert.deepEqual(ticked(), ["movie.bin"], "a tick by hand stays"); assert.equal(boxes[0].indeterminate, true);
    const r = await saveTicked(dir, { paths: ["movie.bin"], fingerprint: check.fingerprint }); assert.ok(r.commit); assert.deepEqual([...startTicks(check)], ["note.txt"]); assert.equal(typeof applyTicks, "function");
  });
  test("over 100 MB: locked with a reason, refused when saved anyway; exactly 100 MB is fine", async (t) => {
    const dir = await makeRepo(); dropAfter(t, dir); big(dir, "huge.bin", GITHUB_MAX_FILE_BYTES + 1); big(dir, "edge.bin", GITHUB_MAX_FILE_BYTES); const check = await listUncommitted(dir);
    assert.equal(by(check, "huge.bin").locked, true); assert.match(by(check, "huge.bin").reason, /Larger than 100 MB\. GitHub refuses it/); assert.equal(by(check, "edge.bin").locked, false);
    const head = await git(dir, "rev-parse", "HEAD"); await assert.rejects(saveTicked(dir, { paths: ["huge.bin"], fingerprint: check.fingerprint }), (e) => e.code === "file_locked" && /100 MB/.test(e.message)); assert.equal(await git(dir, "rev-parse", "HEAD"), head);
  });
  test("marked for Git LFS while LFS is not set up: Git would hold the whole file, so the save is refused", async (t) => {
    const dir = await makeRepo(); dropAfter(t, dir); for (const k of ["process", "clean", "smudge"]) await git(dir, "config", `filter.lfs.${k}`, ""); await git(dir, "config", "filter.lfs.required", "false");
    write(dir, ".gitattributes", "*.bin filter=lfs -text\n"); big(dir, "huge.bin", GITHUB_MAX_FILE_BYTES + 1); const check = await listUncommitted(dir); assert.equal(by(check, "huge.bin").locked, true, "a line in .gitattributes alone keeps nothing"); assert.doesNotMatch(by(check, "huge.bin").reason, /kept in Git LFS/);
    const head = await git(dir, "rev-parse", "HEAD"); await assert.rejects(saveTicked(dir, { paths: [".gitattributes", "huge.bin"], fingerprint: check.fingerprint }), (e) => e.code === "file_locked" && /huge\.bin cannot be saved: Larger than 100 MB/.test(e.message)); assert.equal(await git(dir, "rev-parse", "HEAD"), head);
  });
  test("with Git LFS: the file is saved, and a branch with it is merged", { skip: !lfs && "Git LFS is not installed here" }, async (t) => {
    const h = await makeHive({ run: script() }); dropAfter(t, h.dir); for (const [k, v] of [["clean", "git-lfs clean -- %f"], ["smudge", "git-lfs smudge -- %f"], ["process", "git-lfs filter-process"], ["required", "true"]]) await git(h.dir, "config", `filter.lfs.${k}`, v); await git(h.dir, "config", "core.hooksPath", path.join(h.dir, ".git", "hooks")); /* Git LFS writes its own hooks there */ write(h.dir, ".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n"); big(h.dir, "huge.bin", GITHUB_MAX_FILE_BYTES + 1);
    const check = await listUncommitted(h.dir); assert.equal(by(check, "huge.bin").locked, false); assert.match(by(check, "huge.bin").reason, /Git LFS/); await saveTicked(h.dir, { paths: [".gitattributes", "huge.bin"], fingerprint: check.fingerprint }); assert.ok(Number(await git(h.dir, "cat-file", "-s", "HEAD:huge.bin")) < 1000);
    const wt = await h.worktrees.create(h.dir, "bee-lfs"); big(wt.path, "ui/other.bin", GITHUB_MAX_FILE_BYTES + 5); assert.equal((await h.worktrees.merge(h.dir, "bee-lfs")).merged, true); assert.equal(fs.statSync(path.join(h.dir, "ui/other.bin")).size, GITHUB_MAX_FILE_BYTES + 5);
  });
  test("merge and integrate refuse it, also when a later commit deleted it again, and change nothing", async (t) => {
    const h = await makeHive({ run: script() }); dropAfter(t, h.dir); const w = h.worktrees; const head = await git(h.dir, "rev-parse", "HEAD"); const refused = (e) => e.status === 409 && e.code === "file_too_large" && e.files[0].path === "ui/huge.bin" && /Nothing was merged/.test(e.message) && !/filter-branch|filter-repo|rewrite/i.test(e.message);
    const open = await w.create(h.dir, "bee-open"); big(open.path, "ui/huge.bin", GITHUB_MAX_FILE_BYTES + 1); await assert.rejects(w.merge(h.dir, "bee-open"), refused); assert.equal(await git(open.path, "rev-parse", "HEAD"), head, "the bee's own branch is as it was");
    const gone = await w.create(h.dir, "bee-gone"); big(gone.path, "ui/huge.bin", GITHUB_MAX_FILE_BYTES + 1); await w.commitSnapshot(h.dir, "bee-gone", "add"); fs.rmSync(path.join(gone.path, "ui/huge.bin")); write(gone.path, "ui/ok.txt", "ok\n"); await w.commitSnapshot(h.dir, "bee-gone", "delete");
    await assert.rejects(w.merge(h.dir, "bee-gone"), refused); assert.equal(await git(h.dir, "rev-parse", "HEAD"), head); assert.equal(await git(h.dir, "status", "--porcelain"), "");
    const target = await w.create(h.dir, "bee-into"); const before = await git(target.path, "rev-parse", "HEAD"); await assert.rejects(w.integrate({ fromBranch: gone.branch, intoBranch: target.branch, root: h.dir }), refused); assert.equal(await git(target.path, "rev-parse", "HEAD"), before);
  });
  test("a Studio bee that makes such a file is told why, and its next try starts without it", async (t) => {
    let n = 0; const h = await makeHive({ run: script({ plans: { UI: [T("Movie")] }, worker: (o) => { if (++n === 1) big(o.cwd, "ui/huge.bin", GITHUB_MAX_FILE_BYTES + 1); else write(o.cwd, "ui/ok.txt", "ok\n"); return "done"; } }) }); dropAfter(t, h.dir);
    await h.go(); const job = await h.finish(); assert.equal(n, 2); assert.match(h.of("worker")[1].o.prompt, /larger than 100 MB, and GitHub refuses such files: ui\/huge\.bin \(101 MB\)/); await assert.rejects(h.show("ui/huge.bin", job.integrationRef));
    await h.studio.acceptJob(job.id, "merge", { confirmUnverified: true }); assert.equal(has(h.dir, "ui/ok.txt"), true);
    const objects = (await git(h.dir, "rev-list", "--objects", "HEAD")).split("\n").map((l) => /^(\S+) (.+)$/.exec(l)).filter(Boolean).map((m) => ({ blob: m[1], path: m[2] })); assert.deepEqual(await tooLargeOf(h.dir, objects), []);
  });
  test("sizes that cannot be read refuse the merge instead of waving it through", async () => {
    const dir = await makeRepo(); await assert.rejects(tooLargeOf(dir, [{ path: "x", blob: "0".repeat(40) }]), /size of every file/); assert.equal(typeof createWorktreeManager, "function");
  });
});

describe("7. the button that allows drawn files, and what it leaves behind (MTH-09)", { concurrency: 3 }, () => {
  const draw = (files, state) => script({ plans: { UI: [T("Draw")] }, worker: (o) => { state.n++; for (const f of files) write(o.cwd, f, `draw_rect(a${state.n})\ndraw_circle(b${state.n})\n`); return "done"; } });
  const custom = (id, literals, exceptions = WORDS.exceptions) => ({ ...BAN, id, title: id, detector: { ...BAN.detector, literals }, exceptions });
  const spentOf = (h, id) => h.rows().getJob(id).spent;
  test("the exception for drawn shapes under MTH-05 never excuses a flat picture or a forbidden kind of file", async () => {
    const dir = await makeRepo(); write(dir, "ui/a.gd", "draw_rect(x)\nvar t = PLACEHOLDER\n"); write(dir, "ui/b.svg", "<svg/>");
    fs.writeFileSync(path.join(dir, "ui/c.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
    const rules = [BAN, WORDS, { id: "NO-FLAT", detector: { id: "flat_or_tiny_image", globs: ["**"] } }, { id: "NO-SVG", detector: { id: "forbidden_file_kind", extensions: [".svg"], globs: ["**"] } }]; const files = ["ui/a.gd", "ui/b.svg", "ui/c.png"];
    const grant = { id: "g1", ruleId: "MTH-05", predicateId: "registered_vector_or_hud", scope: { paths: ["ui/**"] } }; const scan = (over) => runDetectors({ contract: { rules }, root: dir, files, grants: over ? [{ ...grant, ...over }] : [] });
    assert.deepEqual(scan().hits.map((x) => x.ruleId).sort(), ["NO-FLAT", "NO-RECTS", "NO-SVG", "NO-WORDS"]);
    const r = scan({}); assert.deepEqual(r.hits.map((x) => x.ruleId).sort(), ["NO-FLAT", "NO-SVG"], "still refused"); assert.deepEqual(r.waived.map((x) => x.ruleId).sort(), ["NO-RECTS", "NO-WORDS"]);
    assert.deepEqual(scan({ evidence: { rules: ["NO-WORDS"] } }).waived.map((x) => x.ruleId), ["NO-WORDS"], "only the rule that refused the file");
  });
  test("a ban the user wrote about something else gets no button, alone or together with drawn shapes", async () => {
    const state = { n: 0 }; const h = await makeHive({ run: draw(["ui/one.gd"], state) }); const gate = await openGate(h, { ...CONTRACT, rules: [BAN, custom("NO-CIRCLES", ["draw_circle"])] });
    await h.go(); await settled(h); const { items } = h.cards()[0].meta.questions; assert.equal(items[0].options.includes(STUCK_ALLOW_LABEL), false);
    const other = { ruleId: "NO-CIRCLES", file: "ui/one.gd" }; const ok = { ruleId: "NO-RECTS", file: "ui/one.gd" }; assert.equal(gate.drawnFiles(h.pid, [other]), null); assert.equal(gate.drawnFiles(h.pid, [ok, other]), null); const { revision } = gate.drawnFiles(h.pid, [ok]);
    assert.throws(() => gate.allowDrawnFiles({ projectId: h.pid, blocks: [ok, other], revision, userInitiated: true }), (e) => e.status === 400); assert.deepEqual(grantsOf(h), []);
    for (const id of ["NO-PRIMITIVE-ART", "NO-PLACEHOLDER-WORDS"]) { assert.equal(allowsDrawn(custom(id, ["draw_rect("], [])), true, id); assert.equal(allowsDrawn(custom(id, [], [])), true, id); assert.equal(allowsDrawn(custom(id, ["x"], [])), false, `${id}: a word that draws nothing`); } assert.equal(allowsDrawn(WORDS), true); assert.equal(allowsDrawn(BAN), true); assert.equal(allowsDrawn(custom("NO-CIRCLES", ["x"])), false); assert.equal(allowsDrawn(undefined), false);
  });
  test("the contract changed after the card was made: the click is refused and nothing starts", async () => {
    const state = { n: 0 }; const h = await makeHive({ run: draw(["ui/one.gd"], state) }); const gate = await openGate(h); await h.go(); await settled(h); const tries = state.n;
    const d = gate.saveDraft({ projectId: h.pid, contract: { ...CONTRACT, rules: [BAN] } }); gate.approve({ projectId: h.pid, revision: d.revision, contractHash: d.contractHash, userInitiated: true });
    await assert.rejects(h.click(h.cards()[0], STUCK_ALLOW_LABEL), (e) => e.status === 409 && /changed since this card was made/.test(e.message)); assert.deepEqual(grantsOf(h), []); assert.equal(state.n, tries); assert.equal(h.studio.jobs(h.pid).length, 1);
  });
  test("one file refused by two rules is one file, on the card and in the list", async () => {
    const state = { n: 0 }; const files = ["ui/one.gd", "ui/two.gd"]; const h = await makeHive({ run: draw(files, state) }); await openGate(h, { ...CONTRACT, rules: [BAN, custom("NO-CIRCLES", ["draw_circle"], [hud])] });
    await h.go(); await settled(h); assert.match(h.cards()[0].meta.questions.items[0].question, /drawn in code in 2 files/); const lists = h.messages().filter((m) => /in these files:/.test(m.text)); assert.equal(lists.length, 1); for (const f of files) assert.equal(lists[0].text.split(`- ${f}`).length - 1, 1, f);
    assert.match(stuckQuestion({ trigger: "task_exhausted", title: "x", contractFiles: [{ ruleId: "A", file: "ui/one.gd" }, { ruleId: "B", file: "ui/one.gd" }] }), /drawn in code in ui\/one\.gd\./);
    const entry = { id: "stk_same", trigger: "task_exhausted", title: "x", contractFiles: files.map((file) => ({ ruleId: "A", file })) }; const ask = () => h.orch.offerStudioAction({ threadId: h.tid, jobId: "job_x", entry, intro: "THE LIST" });
    assert.ok(ask()); assert.equal(ask(), null, "this card is already there"); assert.equal(h.messages().filter((m) => m.text === "THE LIST").length, 1, "no list without its card");
  });
  test("the exception cannot be taken back: the user is told the truth, it is not forgotten, and the next start tries again", async () => {
    const state = { n: 0 }; const h = await makeHive({ run: draw(["ui/one.gd"], state) }); await openGate(h); await h.go(); const job = await settled(h); const card = h.cards()[0]; const db = h.store.methodStore; const { revokeGrant } = db;
    h.store.updateProject(h.pid, { studio: { enabled: false } }); db.revokeGrant = () => { throw new Error("database is locked"); };
    await assert.rejects(h.click(card, STUCK_ALLOW_LABEL), /could not be taken back and still counts/); assert.equal(grantsOf(h).length, 1); const note = spentOf(h, job.id).allowedFiles; assert.deepEqual(note.map((a) => [a.ids, a.failed]), [[grantsOf(h).map((g) => g.id), true]]);
    h.studio.boot(); assert.equal(spentOf(h, job.id).allowedFiles.length, 1, "still not possible: the note stays"); db.revokeGrant = revokeGrant;
    h.studio.boot(); assert.deepEqual(grantsOf(h), []); assert.equal(spentOf(h, job.id).allowedFiles, null); assert.equal((texts(h).match(/was taken back/g) || []).length, 1);
  });
  for (const how of ["fails", "is stopped"]) test(`only a Lead ran, and the new job ${how}: the exception goes, and it was saved before anything started`, async () => {
    const state = { n: 0 }; const run = draw(["ui/one.gd"], state); let plans = 0; let seen = null; let h = null;
    h = await makeHive({ run: (kind, o, rec) => { if (kind === "lead_review") return report("blocked", "It failed"); if (kind !== "plan" || ++plans === 1) return run(kind, o, rec);
      const j = h.studio.jobs(h.pid)[0]; seen = [spentOf(h, j.id).allowedFiles, grantsOf(h).map((g) => g.id)]; return how === "fails" ? report("blocked", "No plan") : new Promise((r) => setTimeout(() => r("late"), 60_000).unref()); } });
    await openGate(h); await h.go(); const old = await h.finish("failed"); const tries = state.n; await h.click(h.cards()[0], STUCK_ALLOW_LABEL); await until(() => seen, "the Lead of the new job");
    assert.equal(seen[1].length, 1); assert.deepEqual(seen[0], [{ ids: seen[1], writers: 0 }]); const next = h.studio.jobs(h.pid).find((j) => j.id !== old.id); if (how === "is stopped") await h.studio.stopJob(next.id); await h.studio.whenDone(next.id);
    assert.equal(state.n, tries, "no worker ran"); assert.deepEqual(grantsOf(h), []); assert.equal(spentOf(h, next.id).allowedFiles, null); assert.match(texts(h), /No bee that could use it started, so the exception/);
  });
  test("a worker did start: the exception stays, and the chat promises no opened gate", async () => {
    const state = { n: 0 }; const h = await makeHive({ run: draw(["ui/one.gd"], state) }); await openGate(h); await h.go(); const job = await settled(h); assert.ok(spentOf(h, job.id).writers >= 1);
    await h.click(h.cards()[0], STUCK_ALLOW_LABEL); await h.studio.whenDone(h.studio.jobs(h.pid)[0].id); assert.equal(grantsOf(h).length, 1); assert.match(texts(h), /It proves nothing and does not open a locked proof gate/); assert.doesNotMatch(texts(h), /was taken back/);
  });
  test("Checkpointed: what a failed or a stopped bee left is still an open debt when the next job touches the file", async () => {
    const f = "ui/bar.gd"; const debtOf = (gate, h) => gate.status(h.pid).pillars.flatMap((p) => p.debt || []);
    for (const how of ["fails", "is stopped"]) {
      let second = false; let wrote = false;
      const h = await makeHive({ workspace: "in_place_checkpointed", run: script({ plans: { UI: [T("Bar")] }, worker: (o) => { const p = path.join(o.cwd, f); if (second) { fs.appendFileSync(p, "# touched\n"); return "done"; } if (!wrote) fs.appendFileSync(p, "draw_rect(fake)\n"); wrote = true; return how === "fails" ? { ok: false, text: "", error: "TypeError: boom" } : new Promise((r) => setTimeout(() => r("late"), 60_000).unref()); } }) });
      write(h.dir, f, "draw_rect(old)\n"); await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "bar"); const gate = await openGate(h);
      const job = await h.go(); if (how === "is stopped") { await until(() => wrote, "the edit"); await h.studio.stopJob(job.id); } await h.studio.whenDone(job.id);
      assert.match(fs.readFileSync(path.join(h.dir, f), "utf8"), /old\)\ndraw_rect\(fake\)/, "the edit was left"); const open = debtOf(gate, h); assert.deepEqual(open.map((d) => [d.key, d.tier]), [["NO-RECTS|ui/bar.gd", "block"]], how); assert.equal(gate.isOpen(h.pid), false);
      if (h.studio.job(job.id).status === "ready") await h.studio.acceptJob(job.id, "keep"); gate.acceptUnproven({ projectId: h.pid, pillarId: "world", userInitiated: true }); second = true; // the user goes on without the proof
      await h.orch.handleMessage(h.tid, "again"); const next = await until(() => h.studio.jobs(h.pid).find((j) => j.id !== job.id), "the next job"); await h.studio.whenDone(next.id);
      assert.match(fs.readFileSync(path.join(h.dir, f), "utf8"), /# touched/, "job 2 changed the file"); assert.deepEqual(debtOf(gate, h).map((d) => d.key), ["NO-RECTS|ui/bar.gd"], `${how}: not taken for old`);
      write(h.dir, f, "draw_rect(old)\n# touched\n"); gate.refreshDebt(h.pid, h.dir); assert.deepEqual(debtOf(gate, h), [], "the measure is the file before job 1");
    }
  });
});

describe("8. limits that hide nothing (MTH-09, HST-33, HST-34)", { concurrency: 3 }, () => {
  test("over 200 unclear findings never hide a clear one, and what is not listed stays open by name", async () => {
    const dir = await makeRepo(); const flags = Array.from({ length: 230 }, (_, i) => `ui/f${String(i).padStart(3, "0")}.gd`); for (const f of flags) write(dir, f, "var t = PLACEHOLDER\n"); write(dir, "ui/z.gd", "draw_rect(x)\n");
    const r = runDetectors({ contract: canonicalContract({ ...CONTRACT, rules: [WORDS, BAN] }), root: dir, files: [...flags, "ui/z.gd"] }); assert.deepEqual(r.blocks.map((b) => b.file), ["ui/z.gd"]); assert.equal(r.truncated, true);
    assert.deepEqual(r.hits.find((x) => x.key === LIMIT_KEY).rest, flags.slice(200)); assert.deepEqual(r.dropped, flags.slice(200)); assert.equal(runDetectors({ contract: canonicalContract(CONTRACT), root: dir, files: ["ui/z.gd"] }).truncated, false);
  });
  test("a full debt list drops no clear finding, and a file nobody looked at is never called clean", async () => {
    const h = await makeHive({ run: script() }); const gate = await openGate(h); const debt = () => gate.status(h.pid).pillars[0].debt; const row = (tier) => (_, i) => ({ key: `${tier}|${i}`, ruleId: "R", tier, file: `ui/${tier}${i}.gd`, detail: "x" });
    const blocks = Array.from({ length: 230 }, row("block")); gate.noteDebt(h.pid, [...blocks, ...Array.from({ length: 260 }, row("flag"))]); assert.equal(debt().filter((d) => d.tier === "block").length, 230); assert.equal(debt().filter((d) => d.tier === "flag" && d.key !== LIMIT_KEY).length, 200);
    assert.deepEqual([...debt().find((d) => d.key === LIMIT_KEY).rest].sort(), Array.from({ length: 60 }, (_, i) => `ui/flag${i}.gd`).sort(), "the ones without a row are still named");
    write(h.dir, "ui/late.gd", "draw_rect(x)\n"); const many = [...Array.from({ length: 4000 }, (_, i) => `gone/${i}.gd`), "ui/late.gd"]; const r = gate.checkFiles(h.pid, h.dir, many); assert.equal(r.truncated, true); assert.equal(r.blocks.length, 0, "it was beyond the limit");
    gate.noteDebt(h.pid, [{ key: "NO-RECTS|ui/late.gd", ruleId: "NO-RECTS", tier: "block", file: "ui/late.gd", detail: "x" }]); gate.noteDebt(h.pid, r.hits, { checked: many }); assert.ok(debt().some((d) => d.key === "NO-RECTS|ui/late.gd"), "not looked at, so not settled"); assert.ok(debt().find((d) => d.key === LIMIT_KEY).rest.includes("ui/late.gd"));
    write(h.dir, "ui/late.gd", "# clean\n"); gate.refreshDebt(h.pid, h.dir); assert.deepEqual(debt(), [], "every file was looked at again, and none has a finding"); assert.equal(gate.isOpen(h.pid), true);
  });
  test("test files are known in every folder", () => {
    for (const f of ["game/test_inventory.py", "test_a.gd", "a/b/test_c.js", "x/tests/y.gd", "a.spec.ts"]) assert.equal(TEST_FILE_RE.test(f), true, f); for (const f of ["game/contest_a.py", "game/latest_news.gd", "ui/test.gd"]) assert.equal(TEST_FILE_RE.test(f), false, f);
  });
  test("notes and reports fit their bytes, and say what is missing", () => {
    const size = (s) => Buffer.byteLength(s, "utf8"); const notes = Array.from({ length: 45 }, (_, i) => `N${i} ${"\u4e16\u754c".repeat(400)}`);
    for (const room of [400, 3000, 20_000]) { const t = fitNotes(notes, { room }); assert.ok(size(t) <= room, `${size(t)} of ${room}`); assert.ok(t.isWellFormed()); assert.match(t, /older notes are not shown/); }
    assert.ok(fitNotes(notes, { room: 20_000 }).includes("N44 "), "the newest ones stay"); assert.match(fitNotes(notes, { room: 20_000 }), /long notes are shortened/); assert.equal(fitNotes([]), ""); assert.equal(fitNotes(["one"]), "\n## Notes\n- one");
    const items = Array.from({ length: 8 }, (_, i) => ({ head: `### D${i}`, body: "\u4e16".repeat(9000), end: "" })); for (const room of [300, 2500, 30_000]) { const t = fitReports(items, { room }); assert.ok(size(t) <= room, `${size(t)} of ${room}`); assert.match(t, /Truncated at|no room for this report|more departments are not shown/); }
  });
  for (const cap of [48_000, 60_000]) test(`a CLI with room for ${cap / 1000} KB: 40 long notes and long reports, and her rules stay whole`, async () => {
    const wide = "\u4e16\u754c".repeat(30); const paths = Array.from({ length: 40 }, (_, i) => `core/${i}${wide}*.txt`); let asked = false;
    const h = await makeHive({ run: script({ to: ["UI", "Core"], over: { plan: (_o, rec) => `${json("DEPT_DISPATCH", { tasks: [T(`Improve ${rec.dept}`)] })}\n\n${asked ? "" : ((asked = true), json("SHARED_FILE_REQUEST", { paths, task: "All" }))}`, lead_review: (_o, rec) => report("done", `${rec.dept}-BEGIN ${wide.repeat(300)} ${rec.dept}-END`) } }) });
    h.orch.queenPromptBytes = () => cap; await h.go(); await h.finish(); const { prompt } = h.of("queen_review")[0].o; assert.ok(Buffer.byteLength(prompt, "utf8") <= cap, `${Buffer.byteLength(prompt, "utf8")} bytes`); assert.ok(prompt.isWellFormed());
    for (const re of [/append one DEPT_DISPATCH/, /If you need an answer of the user first, send USER_QUESTIONS and no DEPT_DISPATCH\. The user gets the question card when this job is closed, and nothing starts while a question is open\./, /older notes are not shown/, /UI-BEGIN/, /Core-BEGIN/, /\[Truncated at \d+\/\d+ chars\]/]) assert.match(prompt, re);
  });
  test("what a Lead must still be told survives a pause and a restart, for the Lead and for Queen Bee", async () => {
    let h = null; let first = true; h = await makeHive({ run: script({ plans: { UI: Array.from({ length: 10 }, (_, i) => T(`Job ${i + 1}`)) }, worker: () => { if (first) { first = false; h.store.setProtocol("wind_down"); } return undefined; } }) });
    await h.go(); const { id } = await h.finish("parked"); assert.equal(h.of("lead_review").length, 0); assert.equal(h.spent(id).told.length, 1); await h.restart(); h.store.setProtocol("full_tilt"); h.studio.resumeJob(id, { userInitiated: true }); await h.finish();
    for (const kind of ["lead_review", "queen_review"]) assert.match(h.of(kind)[0].o.prompt, /only the first 8 tasks of one plan count[^\n]*Job 9, Job 10/, kind); assert.deepEqual(h.spent(id).told, [], "both have read it");
  });
  test("a small file that grew over 50 MB loses its automatic tick, and a tick made by hand while it was big stays", async (t) => {
    const dir = await makeRepo(); dropAfter(t, dir); write(dir, "movie.bin", "small"); write(dir, "note.txt", "n\n"); let check = await listUncommitted(dir); const saved = [];
    const cards = createFileCheckCards({ api: async (_url, body) => (body ? (saved.push([...body.paths].sort()), Promise.reject(new Error("not now"))) : { check }), toast: () => {}, modal: () => {}, rerender: () => {} }); cards.open({ checkId: "c1", projectId: "p", threadId: "t", kind: "studio", folder: true, total: 2 });
    const root = { dataset: { fcCard: "c1" }, contains: () => false, querySelectorAll: () => [], querySelector: () => null }; const html = () => cards.cards("t").join(""); const at = (data) => ({ dataset: data, closest: (s) => (s === "[data-fc-card]" ? root : s === "[data-fc-choice]" && data.fcChoice ? { dataset: data } : s === "[data-fc-reload]" && data.fcReload !== undefined ? {} : null) });
    const save = async () => { const n = saved.length; cards.onClick({ target: at({ fcChoice: "save" }) }); await until(() => saved.length > n && /not now/.test(html()), "the answer", 3000); return saved.at(-1); }; const again = async () => { check = await listUncommitted(dir); cards.onClick({ target: at({ fcReload: "" }) }); await until(() => /Checked at/.test(html()), "the new list", 3000); };
    await until(() => html().includes("movie.bin"), "the list", 3000); assert.deepEqual(await save(), ["movie.bin", "note.txt"], "both were ticked by themselves");
    big(dir, "movie.bin", 60 * MB); await again(); assert.equal(check.files.find((f) => f.path === "movie.bin").big, true); assert.deepEqual(await save(), ["note.txt"]); await again(); assert.deepEqual(await save(), ["note.txt"], "and it stays without one");
    cards.onChange({ target: Object.assign(at({ fcPath: "movie.bin" }), { checked: true }) }); await again(); assert.deepEqual(await save(), ["movie.bin", "note.txt"], "ticked by hand");
  });
  test("Git's list of objects: odd names are kept whole, and anything unreadable stops the merge", async () => {
    const id = "a".repeat(40); const names = ["x\u2028y.bin", "x\u2029y.bin", "x\ry.bin", "with space.bin"]; assert.deepEqual(listedObjects(`${id}\r\n${names.map((n) => `${id} ${n}`).join("\n")}\n`).map((o) => o.path), [id, ...names]); assert.deepEqual(listedObjects(""), []);
    for (const bad of ["oops", `${id.slice(1)} a.bin`, `${id}\nfatal: broken`, ` ${id} a`]) assert.throws(() => listedObjects(bad), /cannot be read/, JSON.stringify(bad));
    assert.equal(readSizes(`${id} blob 7\n`, 0, [id]).get(id).size, 7); assert.throws(() => readSizes(`${id} blob 7\n`, 1, [id]), /stopped with an error/); assert.throws(() => readSizes(`${id} blob 7\n`, null, [id])); assert.throws(() => readSizes(`${id} missing\n`, 0, [id]), /size of every file/);
    const none = path.join(await makeRepo(), "..", "no-repo"); fs.mkdirSync(none, { recursive: true }); await assert.rejects(tooLargeOf(none, [{ path: "x", blob: id }]));
    const h = await makeHive({ run: script() }); const w = await h.worktrees.create(h.dir, "bee-odd"); big(w.path, "ui/x\u2028y.bin", GITHUB_MAX_FILE_BYTES + 1); await assert.rejects(h.worktrees.merge(h.dir, "bee-odd"), (e) => e.code === "file_too_large" && e.files[0].path === "ui/x\u2028y.bin");
  });
  test("Merge: a question the card did not know is asked in the server's words, once each, and the merge goes on", async () => {
    const refuse = (code) => Object.assign(new Error(`Because of ${code}`), { status: 409, data: { code } }); const flags = { seal_unverified: "confirmUnverified", quality_unproven: "confirmQualityUnproven", job_incomplete: "confirmIncomplete" };
    const rig = (order, yes = true) => { const calls = []; const asked = []; const api = async (url, body) => { calls.push({ ...body }); assert.match(url, /\/jobs\/job_1\/accept$/); const code = order.find((c) => body[flags[c]] !== true); if (code) throw refuse(code); return { ok: true }; }; return { calls, asked, api, confirmBox: async (o) => { asked.push(o.text); return yes; } }; };
    const all = Object.keys(flags); const a = rig(all); const send = acceptSender({ api: a.api, confirmBox: a.confirmBox, jobId: "job_1", body: { action: "merge" } }); assert.deepEqual(await send(null), { ok: true }); assert.deepEqual(a.asked, all.map((c) => `Because of ${c}`)); assert.deepEqual(a.calls.at(-1), { action: "merge", confirmUnverified: true, confirmQualityUnproven: true, confirmIncomplete: true });
    await send({ choice: "save" }); assert.equal(a.asked.length, 3, "not asked twice when the files come in between"); assert.deepEqual(a.calls.at(-1).fileChoice, { choice: "save" });
    const no = rig(["job_incomplete"], false); assert.equal(await acceptSender({ ...no, jobId: "job_1", body: { action: "merge" } })(null), null); assert.equal(no.calls.length, 1, "no means no");
    const odd = async () => { throw refuse("merge_conflict"); }; await assert.rejects(acceptSender({ api: odd, confirmBox: a.confirmBox, jobId: "job_1", body: { action: "merge" } })(null), /merge_conflict/); const loop = async () => { throw refuse("job_incomplete"); }; await assert.rejects(acceptSender({ api: loop, confirmBox: async () => true, jobId: "job_1", body: { action: "merge" } })(null), /job_incomplete/, "never asks in a circle");
    const c = rig(["quality_unproven", "job_incomplete"]); const job = { id: "job_1", status: "ready", threadId: "t1", workspace: "isolated_worktrees", isolated: true, waxSeal: { status: "passed" }, proofSeal: { status: "proven" } }; const said = []; const card = createStudioCards({ api: c.api, confirmBox: c.confirmBox, toast: (t) => said.push(t), rerender: () => {}, getContext: () => ({ projectId: "p", threadId: "t1", job }) });
    card.onClick({ target: { closest: (s) => (s === "[data-job-accept]" ? { dataset: { jobId: "job_1", jobAccept: "merge" } } : null) } }); await until(() => said.length, "the merge", 3000); assert.equal(c.asked.length, 3, "the card's own question, then the two new ones"); assert.deepEqual(c.calls.at(-1), { action: "merge", confirmQualityUnproven: true, confirmIncomplete: true }); assert.match(said[0], /Job merged/);
  });
  test("an audit of a game in a subfolder: its own HUD folders are in the proposal", async () => {
    const dir = await makeRepo(); write(dir, "game/project.godot", "[application]\n"); write(dir, "game/ui/hud.gd", "extends Control\nfunc _draw():\n\tdraw_rect(bar, RED)\n"); write(dir, "game/world.gd", "func _draw():\n\tdraw_rect(tree, GREEN)\n");
    const { proposedContract, validation } = await auditProjectMethods({ projectDir: dir, toolchain: {} }); assert.equal(validation.ok, true); const paths = proposedContract.rules.flatMap((r) => r.exceptions || []).find((e) => e.id === "registered-hud").scope.paths;
    for (const p of ["ui/**", "game/ui/**", "game/hud/**", "game/scripts/ui/**", "game/src/ui/**"]) assert.ok(paths.includes(p), p); assert.equal(paths.some((p) => ["**", "game/**"].includes(p)), false);
    const flat = await makeRepo(); write(flat, "project.godot", "[application]\n"); const own = (await auditProjectMethods({ projectDir: flat, toolchain: {} })).proposedContract.rules.flatMap((r) => r.exceptions || []).find((e) => e.id === "registered-hud").scope.paths; assert.deepEqual(own, ["ui/**", "hud/**", "scripts/ui/**", "src/ui/**"]);
  });
  test("the check after a batch knows folder grants, and keeps other departments' folders closed", () => {
    const studio = { departments: [{ id: "a", name: "A", owns: ["ui"] }, { id: "b", name: "B", owns: ["shared/core"] }], sharedPaths: ["package.json"] };
    const bad = (files, sharedGrants) => auditBatchChanges([{ ok: true, workerId: "w1", name: "Bee", item: { deptId: "a", owns: ["ui"], sharedGrants }, diffStat: { files } }], { studio }).ownerViolations.flatMap((v) => v.violations.map((x) => x.path));
    assert.deepEqual(bad(["ui/a.txt", "shared/deep/b.txt", "package.json"], ["shared", "package.json"]), []); assert.deepEqual(bad(["shared/deep/b.txt", "shared/core/c.txt"], ["shared"]), ["shared/core/c.txt"]); assert.deepEqual(bad(["shared/deep/b.txt"], []), ["shared/deep/b.txt"]); assert.deepEqual(bad(["shared/deep/b.txt"], ["**"]), ["shared/deep/b.txt"]);
  });
  test("a job that only reads delivers the question of its review", async () => {
    const h = await makeHive({ run: script({ to: [{ dept: "UI", brief: "Audit UI", readOnly: true }], plans: { UI: [T("Look", { taskType: "audit", readOnly: true })] }, worker: () => "Nothing is wrong.", over: { queen_review: () => `REPLY_TO_USER:\nRead.\n\n${json("USER_QUESTIONS", [ASK])}` } }) });
    await h.go(); const job = await settled(h); assert.equal(job.readOnlyJob, true); assert.equal(questionCards(h).length, 1); assert.equal(questionCards(h)[0].meta.questions.items[0].question, ASK.question); assert.equal(h.messages().at(-1).id, questionCards(h)[0].id, "after everything else");
  });
  test("a paused job asks nothing, and delivers its question once after Resume and a restart", async () => {
    let h = null; let first = true; h = await makeHive({ run: script({ worker: () => { if (first) { first = false; h.store.setProtocol("wind_down"); } return undefined; }, over: { queen_review: () => `REPLY_TO_USER:\nDone.\n\n${json("USER_QUESTIONS", [ASK])}` } }) });
    await h.go(); const { id } = await h.finish("parked"); assert.equal(questionCards(h).length, 0); await h.restart(); assert.equal(questionCards(h).length, 0); h.store.setProtocol("full_tilt"); h.studio.resumeJob(id, { userInitiated: true }); await h.finish(); assert.equal(questionCards(h).length, 1);
  });
});

test("everything at once: eight departments, one lost task, a shared folder, a long report and a question", async () => {
  const names = ["UI", "Core", "Audio", "Maps", "Net", "Story", "Tools", "Shop"]; const long = `BEGIN ${"word ".repeat(1500)}FINISH`; let asked = false;
  const h = await makeHive({ depts: names, slots: 8, run: script({ to: names, worker: (o, rec) => { if (rec.dept === "Net") return { ok: false, text: "", error: "TypeError: boom" }; if (/Add the table/.test(o.prompt)) { write(o.cwd, "shared/deep/table.txt", "t\n"); return "done"; } return undefined; },
    over: { plan: (_o, rec) => `${json("DEPT_DISPATCH", { tasks: [T(`Improve ${rec.dept}`)] })}\n\n${rec.dept === "Shop" && !asked ? ((asked = true), json("SHARED_FILE_REQUEST", { paths: ["shared"], task: "Add the table" })) : ""}`, lead_review: (_o, rec) => report("done", `${rec.dept} ${long}`), queen_review: () => `REPLY_TO_USER:\nDone.\n\n${json("USER_QUESTIONS", [ASK])}` } }) });
  h.orch.queenPromptBytes = () => 90_000; await h.go(); const job = await h.finish();
  assert.deepEqual(job.incomplete.tasks.map((t) => t.dept), ["Net"]); assert.equal(await h.show("shared/deep/table.txt", job.integrationRef), "t"); for (const n of names.filter((x) => x !== "Net")) assert.equal(await h.show(`${n.toLowerCase()}/Improve_${n}.txt`, job.integrationRef), `Improve ${n}`);
  const { prompt } = h.of("queen_review")[0].o; assert.ok(Buffer.byteLength(prompt) <= 90_000); for (const n of names) assert.ok(prompt.includes(`${n} BEGIN`), n); assert.equal(questionCards(h).length, 1);
  await assert.rejects(h.studio.acceptJob(job.id, "merge", { confirmUnverified: true }), (e) => e.code === "job_incomplete");
});
