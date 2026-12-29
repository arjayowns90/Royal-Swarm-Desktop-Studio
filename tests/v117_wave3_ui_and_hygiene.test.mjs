// v1.1.7, wave 3: what the user sees while Royal-Swarm works. The thinking row survives a reload, exceptions have a Revoke button while
// the gate is open, a stale button goes away, cards tell the truth after a refusal, and nothing important is cut off at 1080 x 680.
// Fake CLIs, temporary repositories, synthetic data. One headless Chrome page at the end.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { registeredTests } from "../scripts/test_tiers.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import { productionGateOf } from "../server/production_gate.mjs";
import { STUCK_ALLOW_LABEL, STUCK_LABELS, stuckActions, stuckQuestion } from "../server/stuck_loop.mjs";
import { createV2Router } from "../server/v2_routes.mjs";
import { createFileCheckCards, fileCheckHtml, saveLabel } from "../web/file_check_card.js";
import { createStudioCards } from "../web/hill_card.js";
import { createPivotCard, exceptionStripHtml, hasPivotCard, pivotCardHtml } from "../web/pivot_card.js";
import { MIN_CHAT_PX, MIN_CHOICE_PX, choiceCap } from "../web/popover_room.js";
import { T, closeAll, git, makeHive, script, until, write } from "./v2120_studio_rig.mjs";
import { tempDir } from "./temp_dirs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const wait = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const routers = [];
after(() => { for (const r of routers) r.close(); });
after(closeAll);

// ---- a production contract with an open gate
const PILLAR = { id: "world", title: "World art", methodId: "sprites", candidates: [{ id: "sprites", title: "Painted sprites" }, { id: "meshes", title: "Meshes" }], observables: [{ id: "real", text: "Real painted art", level: "must" }, { id: "light", text: "Soft light", level: "should" }] };
const RULE = {
  id: "NO-PRIMITIVE-ART", title: "No drawn stand-ins", type: "ban", enforcedBy: "detector", detector: { id: "literal_token_in_globs", literals: ["draw_rect"], globs: ["**"], tier: "block" },
  exceptions: [{ id: "grey", predicateId: "user_approved_greybox", grantedBy: "user_click", scope: { paths: ["ui/hud/**"] }, expires: ["proof_gate"], requiresInstead: "Look at it", ceiling: "MISSING_ASSET", recordedAs: "temporary" }],
};
const CONTRACT = { pillars: [PILLAR], obligations: [], rules: [RULE] };
function approve(gate, projectId, contract = CONTRACT) {
  const d = gate.saveDraft({ projectId, contract });
  gate.approve({ projectId, revision: d.revision, contractHash: d.contractHash, userInitiated: true });
}
function prove(gate, projectId) {
  gate.recordVerdict(projectId, "world", { integrationHash: "w1", capture: { ok: true, blank: false, hash: "h1", source: "server", integrationHash: "w1" }, critics: [{ maker: "openai", observables: { real: "meets", light: "meets" } }] });
  gate.approveProof({ projectId, pillarId: "world", userInitiated: true });
}
async function openGate(h) {
  const gate = productionGateOf(h.store);
  approve(gate, h.pid);
  prove(gate, h.pid);
  assert.equal(gate.isOpen(h.pid), true);
  if (await git(h.dir, "status", "--porcelain")) { await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "contract"); }
  return gate;
}
/** The real routes, answered like web/api.js answers the page. */
function apiOf(h) {
  let last = null;
  const v2 = createV2Router({ dataDir: h.dataDir, store: h.store, hive: h.hive, orchestrator: () => h.orch, send: (_res, status, body) => { last = { status, data: body }; }, readBody: async (req) => req.body ?? {} });
  routers.push(v2);
  return async (url, body) => {
    try { await v2.handle({ method: body === undefined ? "GET" : "POST", body }, {}, new URL(`http://127.0.0.1${url}`)); } catch (e) { last = { status: e.status || 500, data: { error: e.message, code: e.code } }; }
    if (last.status >= 400) throw Object.assign(new Error(last.data.error), last);
    return last.data;
  };
}
const click = (sel, dataset = {}) => ({ target: { closest: (s) => (s === sel ? { dataset } : null) } });

describe("53. the thinking row after a reload", () => {
  test("the server names the live phase and its start, and forgets both when the turn is over", async () => {
    const h = await makeHive({ run: script() }); const { orch, tid } = h; const say = (phase, more = {}) => orch.emit("orchestrator", { threadId: tid, phase, ...more });
    say("start"); assert.deepEqual(orch.busyTurns(), [], "no live turn, no row");
    orch.markBusy(tid, 1); const t0 = orch.busyTurns()[0]; assert.equal(t0.threadId, tid); assert.equal(t0.phase, "queen"); assert.ok(Math.abs(Date.now() - t0.startedAt) < 5000);
    await wait(15); say("queen"); assert.deepEqual(orch.busyTurns(), [t0], "the start time stays");
    say("review"); say("queen"); assert.equal(orch.busyTurns()[0].phase, "review", "the Queen's own run inside a review keeps its words"); assert.equal(orch.busyTurns()[0].startedAt, t0.startedAt);
    say("queen_idle"); assert.deepEqual(orch.busyTurns(), [], "only bees work"); assert.deepEqual(orch.busyThreadIds(), [tid]);
    say("start", { direct: true }); assert.equal(orch.busyTurns()[0].phase, "direct"); say("guard_wait"); assert.equal(orch.busyTurns()[0].phase, "direct");
    say("done", { direct: true }); assert.deepEqual(orch.busyTurns(), []); say("start"); orch.markBusy(tid, -1); assert.equal(orch.turnPhase.size, 0, "a turn that ended without a last word leaves nothing behind");
    assert.match(read("server/index.mjs"), /queenTurns: orchestrator\.busyTurns\?\.\(\) \|\| \[\]/);
  });
  test("the page shows that row with the server's time, and a newer event always wins", () => {
    const app = read("web/app.js"); const cut = (a, b) => { const i = app.indexOf(a); const j = app.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return app.slice(i, j); };
    const lab = () => {
      const S = { threadId: "t", busy: new Set(), thinking: new Map(), thinkingSince: new Map(), activity: new Map(), st: { workers: [] } };
      const src = `${cut("function setThinking(", "// ---- v1.2.5 Edit & Resend")}\n${cut("function threadIsBusy(", "function renderStopButton() {")}\nreturn { clearThinking, noteThinking, setThreadBusy, syncBusyFrom, restoreThinking, ask: () => ++busySeq };`;
      const no = () => {}; return { S, ...new Function("S", "renderChat", "renderQueue", "renderChatPanes", "renderStopButton", "renderProtocol", "contextWidget", "setTimeout", "clearTimeout", src)(S, no, no, no, no, no, { paintNudge: no }, () => 1, no) };
    };
    const at = Date.now() - 65_000; const turn = (phase, threadId = "t") => ({ threadId, phase, startedAt: at });
    for (const phase of ["queen", "review", "direct"]) { const l = lab(); const n = l.ask(); l.syncBusyFrom(["t"], n); l.restoreThinking([turn(phase)], n); assert.equal(l.S.thinking.get("t"), phase); assert.equal(l.S.thinkingSince.get("t"), at); const next = l.ask(); l.syncBusyFrom([], next); assert.equal(l.S.thinking.has("t"), false, "the next idle snapshot ends it"); }
    const late = lab(); const old = late.ask(); late.clearThinking("t"); late.syncBusyFrom(["t"], old); late.restoreThinking([turn("queen")], old); assert.equal(late.S.thinking.has("t"), false, "it ended while the snapshot was on its way");
    const idle = lab(); const n = idle.ask(); idle.syncBusyFrom([], n); idle.restoreThinking([turn("queen")], n); assert.equal(idle.S.thinking.size, 0, "not busy, no row");
    const odd = lab(); const m = odd.ask(); odd.syncBusyFrom(["t"], m); odd.restoreThinking([turn("<b>"), null, {}], m); odd.restoreThinking(null, m); assert.equal(odd.S.thinking.size, 0);
    const lost = lab(); const q = lost.ask(); lost.syncBusyFrom(["t"], q); lost.restoreThinking([turn("queen")], q); const later = lost.ask(); lost.syncBusyFrom(["t"], later); lost.restoreThinking([], later); assert.equal(lost.S.thinking.has("t"), false, "queen_idle got lost: only bees work, so the row goes"); assert.equal(lost.S.busy.has("t"), true);
    const newer = lab(); const before = newer.ask(); newer.syncBusyFrom(["t"], before); newer.noteThinking("t", "queen"); newer.restoreThinking([], before); assert.equal(newer.S.thinking.get("t"), "queen", "a turn that began after the snapshot was asked for stays");
    const first = lab(); const a = first.ask(); const b = first.ask(); first.syncBusyFrom(["t"], b); first.restoreThinking([turn("review")], a); assert.equal(first.S.thinking.size, 0, "an older snapshot says nothing");
    assert.match(cut("async function refreshState()", "function resyncAfterReconnect("), /syncBusyFrom\(st\.queenBusy, busySince\);[^\n]*\n\s*restoreThinking\(st\.queenTurns, busySince\);/);
  });
});

describe("54 and 43. exceptions can be given and taken back", () => {
  const drawn = ["game/scripts/ui/bar.gd", "game/scripts/ui/map/pin.gd"]; const lone = "game/scripts/level_status_hud.gd";
  test("HUD folder: grant, reload, revoke, through the real routes and the real card", async () => {
    const h = await makeHive({ run: script() }); const gate = await openGate(h); const api = apiOf(h); const url = `/api/projects/${h.pid}/production-gate`;
    for (const f of [...drawn, lone]) write(h.dir, f, "draw_rect(x)\n"); const files = [...drawn, lone]; await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "hud");
    gate.noteDebt(h.pid, gate.checkFiles(h.pid, h.dir, files).hits, { checked: files }); const { revision } = gate.status(h.pid);
    const said = []; const page = () => createPivotCard({ api, toast: (t) => said.push(t), confirmBox: async () => true, getContext: () => ({ projectId: h.pid, threadId: h.tid, job: null }), rerender: () => {} });
    let c = page(); await c.load(h.pid); assert.deepEqual(c.ui.view.hudFolders, [{ path: "game/scripts/ui/**", files: 2 }], "the lone HUD file outside such a folder names no folder");
    assert.equal(hasPivotCard(c.ui.view, { threadId: h.tid }), true); assert.match(c.cards(h.tid)[0], /data-pv-hud="game\/scripts\/ui\/\*\*"[^>]*>Allow HUD Folder game\/scripts\/ui\/\*\*</); assert.doesNotMatch(c.cards(h.tid)[0], /level_status_hud/);
    c.onClick(click("[data-pv-hud]", { pvHud: "game/scripts/ui/**" })); await until(() => !c.ui.busy && c.ui.view.exceptions.some((x) => x.revocable), "the exception", 5000); assert.equal(c.ui.error, ""); assert.deepEqual(c.ui.view.hudFolders, []); assert.match(said.at(-1), /Allowed for game\/scripts\/ui\/\*\*/);
    assert.equal(gate.status(h.pid).revision, revision, "the approved contract stays"); assert.deepEqual(gate.status(h.pid).pillars.flatMap((p) => p.debt).map((d) => d.file), [lone]); assert.match(c.cards(h.tid)[0], /Wave 0 Proof Gate/, "still closed by the lone file");
    write(h.dir, lone, "show_real_picture()\n"); gate.refreshDebt(h.pid, h.dir); assert.equal(gate.isOpen(h.pid), true);
    c = page(); await c.load(h.pid); const strip = c.cards(h.tid)[0]; assert.match(strip, /Exceptions You Allowed/); assert.match(strip, /game\/scripts\/ui\/\*\*/); const id = /data-pv-revoke="([^"]+)"/.exec(strip)[1]; assert.match(strip, />Revoke<\/button>/);
    c.onClick(click("[data-pv-revoke]", { pvRevoke: id })); await until(() => !c.ui.busy, "the answer", 5000); assert.deepEqual(c.cards(h.tid), []); assert.match(said.at(-1), /^Exception taken back/); assert.equal(gate.checkFiles(h.pid, h.dir, drawn).hits.length, 2);
    c = page(); await c.load(h.pid); assert.deepEqual(c.cards(h.tid), [], "and it stays away after a reload"); assert.equal((await api(url)).contract.revision, revision);
  });
  test("the strip belongs to the open gate only, names what the user allowed, and shows a refusal", () => {
    const x = { id: "g1", predicateId: "registered_vector_or_hud", about: "a", scope: { paths: ["ui/<b>/**"] }, ceiling: "PASS", grantedBy: "user_click", revocable: true };
    const view = { contract: { approved: true, revision: 1, pillars: [] }, gate: { open: true }, pillars: [], exceptions: [x, { ...x, id: "g2", revocable: false, grantedBy: "blueprint_approval" }] };
    const html = exceptionStripHtml({ view, error: "no <i>" }); assert.equal((html.match(/data-pv-revoke/g) || []).length, 1); assert.doesNotMatch(html, /<b>\/\*\*|<i>/); assert.match(html, /role="alert">no &lt;i&gt;/); assert.match(exceptionStripHtml({ view, busy: "revoke" }), /data-pv-revoke="g1"[^>]* disabled/);
    for (const v of [null, { ...view, gate: { open: false } }, { ...view, contract: { ...view.contract, approved: false } }, { ...view, exceptions: [view.exceptions[1]] }]) assert.equal(exceptionStripHtml({ view: v }), "");
    assert.equal(hasPivotCard(view), false, "an open gate still has no proof card"); assert.equal(pivotCardHtml({ view }), "");
  });
  test("one file, a covered folder, another rule and a file outside a HUD folder offer nothing", async () => {
    const h = await makeHive({ run: script() }); const gate = await openGate(h); const hit = (file, ruleId = RULE.id) => ({ ruleId, file });
    assert.deepEqual(gate.hudFolders(h.pid, [hit("ui/a.gd")]), []); assert.deepEqual(gate.hudFolders(h.pid, [hit("ui/a.gd"), hit("UI/A.gd")].slice(0, 1)), []); assert.deepEqual(gate.hudFolders(h.pid, [hit("ui/a.gd", "OTHER"), hit("ui/b.gd", "OTHER")]), []); assert.deepEqual(gate.hudFolders(h.pid, [hit("src/a_hud.gd"), hit("src/b_hud.gd")]), []);
    const two = [hit("src/hud/a.gd"), hit("src/hud/b.gd")]; assert.deepEqual(gate.hudFolders(h.pid, two), [{ path: "src/hud/**", files: 2 }]); gate.allowHudFolders({ projectId: h.pid, paths: ["src/hud/**"], userInitiated: true }); assert.deepEqual(gate.hudFolders(h.pid, two), []);
  });
});

describe("57. a stale Allow button goes away", () => {
  test("a real job: the click is refused with a code, and the saved card has lost the button", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("Draw")] }, worker: (o) => { for (const f of ["ui/one.gd", "ui/two.gd"]) write(o.cwd, f, "draw_rect(a)\n"); return "done"; } }) }); const gate = await openGate(h); await h.go(); const job = await h.job(); await h.studio.whenDone(job.id);
    const options = () => h.cards()[0].meta.questions.items[0].options; assert.equal(options().at(-1), STUCK_ALLOW_LABEL); const before = options().slice(0, -1);
    const view = await apiOf(h)(`/api/projects/${h.pid}/production-gate`); assert.equal(view.gate.open, true); assert.deepEqual(view.hudFolders, [{ path: "ui/**", files: 2 }]); assert.match(exceptionStripHtml({ view }), /data-pv-hud="ui\/\*\*"/, "43: a refused job offers its HUD folder while the gate is open");
    approve(gate, h.pid, { ...CONTRACT, obligations: [] });
    await assert.rejects(h.click(h.cards()[0], STUCK_ALLOW_LABEL), (e) => e.status === 409 && e.code === "ERR_REVISION_MISMATCH"); assert.deepEqual(options(), before); assert.match(h.cards()[0].meta.questions.items[0].question, /contract changed since this card was made/); assert.equal(h.cards()[0].meta.questions.status, "pending");
    await assert.rejects(h.click(h.cards()[0], STUCK_ALLOW_LABEL), (e) => e.status === 400, "a second window cannot press it either"); await h.click(h.cards()[0], STUCK_LABELS.leave);
  });
  test("the route sends the code, the words are right, and the page drops the button at once", () => {
    assert.ok(/orchestrator\.respondQuestions\([^]{0,400}?code: e\.code/.test(read("server/index.mjs")), "the route sends the code"); const e = { trigger: "task_exhausted", title: "Draw", tries: 3, contractFiles: null, allowStale: true };
    assert.match(stuckQuestion(e), /"Allow These Exact Files" is gone/); assert.equal(stuckActions(e).length, 4); assert.doesNotMatch(stuckQuestion({ ...e, allowStale: undefined }), /is gone/);
    const app = read("web/app.js"); const at = app.indexOf("function dropStaleOption("); const S = { st: { messages: { t: [{ id: "m", meta: { questions: { status: "pending", action: { kind: "studio_stuck" }, items: [{ question: "q", options: ["Leave It", STUCK_ALLOW_LABEL] }] } } }] } }, choiceDrafts: new Map([["t:m", {}]]) };
    const f = new Function("S", "choiceDraftKey", `${app.slice(at, app.indexOf("function getChoiceDraft(", at))}\nreturn dropStaleOption;`)(S, (a, b) => `${a}:${b}`); f("t", "m", STUCK_ALLOW_LABEL); assert.deepEqual(S.st.messages.t[0].meta.questions.items[0].options, ["Leave It"], "the number keys read this same list"); assert.equal(S.choiceDrafts.size, 0); f("t", "gone", "x");
    assert.match(app, /err\.data\?\.code === "ERR_REVISION_MISMATCH"\) dropStaleOption\(/); assert.match(app.slice(app.indexOf("function choiceDockSig("), app.indexOf("function syncChoiceQueueBadgeInPlace(")), /questions\?\.items/, "a card that lost a button is drawn again");
  });
});

describe("59 and 60. the card about unsaved files", () => {
  const FILE = { path: "a.txt", state: "new", ticked: true, locked: false, size: 3000 }; const list = (files) => ({ branch: "main", total: files.length, fingerprint: "f", saveBlocked: null, startBlocked: null, notice: null, files });
  const small = list([FILE, { ...FILE, path: "b.bin" }, { ...FILE, path: "c.bin" }]); const grown = (n) => list(small.files.map((f, i) => (i && i <= n ? { ...f, big: true, ticked: false } : f)));
  const press = (choice) => ({ target: { closest: (s) => (s === "[data-fc-card]" ? { dataset: { fcCard: "a" } } : s === "[data-fc-choice]" && choice !== "reload" ? { dataset: { fcChoice: choice } } : s === "[data-fc-reload]" && choice === "reload" ? {} : null) } });
  const page = async (reply) => { const h = { view: small, sent: [] }; h.cards = createFileCheckCards({ api: async (_u, body) => { if (!body) return { check: h.view }; h.sent.push(body); return reply(body); }, toast: () => {}, modal: (html, o) => h.modal(html, o), rerender: () => {} }); h.html = () => h.cards.cards("t", "p").join(""); h.cards.open({ checkId: "a", projectId: "p", threadId: "t", kind: "bees" }); await wait(); return h; };
  test("59: a removed tick is always said, with the number and the reason", async () => {
    const h = await page(); h.view = grown(2); h.cards.onClick(press("reload")); await wait(20); assert.match(h.html(), /2 files grew over 50 MB, so their ticks were removed\. Tick them again yourself if they should be saved\./); assert.doesNotMatch(h.html(), /The list is the same/);
    h.cards.onClick(press("reload")); await wait(20); assert.match(h.html(), /The list is the same\./, "said once"); const e = await page(); e.view = grown(1); e.cards.changed({ checkId: "a" }); await wait(20); assert.match(e.html(), /1 file grew over 50 MB, so its tick was removed\. Tick it again yourself if it should be saved\./);
    const late = await page(() => { throw Object.assign(new Error("The files changed."), { status: 409, data: { check: grown(2) } }); }); late.cards.onClick(press("save")); await wait(20); assert.match(late.html(), /2 files grew over 50 MB/); assert.match(late.html(), /The files changed\./);
    const off = await page(); off.view = list([FILE, { ...FILE, path: "b.bin", locked: true, ticked: false }, small.files[2]]); off.cards.onClick(press("reload")); await wait(20); assert.match(off.html(), /1 file cannot be saved any more, so its tick was removed\./);
  });
  test("60: nothing can be saved, so Save says so and is off, and the other way is the suggested one", () => {
    const check = list([{ ...FILE, path: ".env", locked: true, ticked: false, reason: "secret" }, { ...FILE, path: "big.bin", locked: true, ticked: false }]); const button = (html, c) => new RegExp(`<button[^>]*data-fc-choice="${c}"[^>]*>[^<]*`).exec(html)[0];
    for (const [kind, words] of [["bees", "Start Without Them"], ["studio", "Start Without Them"], ["merge", "Merge and Leave Them"]]) { const html = fileCheckHtml({ id: "x", kind, check }); assert.match(button(html, "save"), /ghost.* disabled>Save to Git: No File Can Be Saved$/); assert.match(button(html, "without"), /primary/); assert.ok(button(html, "without").endsWith(`>${words}`)); assert.doesNotMatch(html, /Saving makes a commit/); }
    assert.equal(saveLabel({ check, ticked: 0, writing: true }), "Save to Git: No File Can Be Saved"); const one = list([...check.files, FILE]); assert.equal(saveLabel({ check: one, ticked: 0 }), "Save to Git: Tick a File First"); assert.match(button(fileCheckHtml({ id: "x", check: one }), "save"), /primary/); assert.doesNotMatch(button(fileCheckHtml({ id: "x", check: one }), "without"), /primary/); assert.doesNotMatch(fileCheckHtml({ id: "x", check: list([]) }), /No File Can Be Saved/);
  });
});

describe("61. Merge after a refusal", () => {
  const rig = (reply, { yes = [true] } = {}) => {
    const r = { job: { id: "job_1", status: "ready", workspace: "isolated_worktrees", waxSeal: { status: "passed" } }, calls: 0, reloads: 0, said: [], drawn: [], go: null }; const answers = [...yes];
    r.cards = createStudioCards({ api: async () => { r.calls++; return reply(r); }, toast: (t, o) => r.said.push([t, o]), confirmBox: async () => answers.shift() ?? false, getContext: () => ({ projectId: "p", threadId: "t", enabled: true, job: r.job, departments: [] }), rerender: () => r.drawn.push(r.cards.ui.busy), refresh: () => { r.refreshed = true; }, reload: () => new Promise((done) => { r.reloads++; r.go = done; }) });
    r.press = () => r.cards.onClick(click("[data-job-accept]", { jobId: "job_1", jobAccept: "merge" })); return r;
  };
  const refuse = (code) => { throw Object.assign(new Error("The branch moved."), { status: 409, data: { code } }); };
  test("stale or conflict: the buttons stay off until the new state is there, and a second click sends nothing", async () => {
    const r = rig(() => refuse("conflict"), { yes: [true, true] }); r.press(); await until(() => r.go, "the reload", 3000); assert.equal(r.cards.ui.busy, "job:job_1"); r.press(); await wait(20); assert.equal(r.calls, 1);
    r.go(); await until(() => !r.cards.ui.busy, "the end", 3000); assert.equal(r.reloads, 1); assert.equal(r.cards.ui.errors["job:job_1"], "The branch moved."); assert.deepEqual(r.said, [], "the card itself says it");
  });
  test("the job is gone meanwhile: the reason is said, not lost with the card", async () => {
    const r = rig(() => refuse("closed")); r.press(); await until(() => r.go, "the reload", 3000); r.job = { ...r.job, status: "accepted" }; r.go(); await until(() => !r.cards.ui.busy, "the end", 3000); assert.deepEqual(r.said.map(([t, o]) => [t, o.error]), [["The branch moved.", true]]);
  });
  test("a no in the middle of the questions refreshes too, and says nothing was merged by saying nothing", async () => {
    const r = rig(() => refuse("job_incomplete"), { yes: [true, false] }); r.press(); await until(() => r.go, "the reload", 3000); r.go(); await until(() => !r.cards.ui.busy, "the end", 3000); assert.equal(r.calls, 1); assert.deepEqual(r.said, []); assert.equal(r.cards.ui.errors["job:job_1"], undefined);
  });
  test("the proof card reads the gate again after a refusal", async () => {
    const view = (id) => ({ contract: { revision: 1, approved: true, resolved: true, pillars: [{ ...PILLAR }] }, gate: { open: false }, job: { id, status: "ready", threadId: "t", isolated: true }, waxSeal: { status: "passed" }, exceptions: [], pillars: [{ id: "world", title: "World art", open: false, verdict: "UNVERIFIED" }] }); let now = view("job_1"); let sent = 0;
    const c = createPivotCard({ api: async (u, body) => { if (!body) return now; sent++; now = { ...view("job_1"), job: null }; return refuse("closed"); }, toast: () => {}, confirmBox: async () => true, getContext: () => ({ projectId: "p", threadId: "t", job: null }), rerender: () => {} }); await c.load("p"); assert.match(c.cards("t")[0], /data-pv-merge/);
    c.onClick(click("[data-pv-merge]")); await until(() => sent && !c.ui.busy, "the answer", 3000); assert.equal(sent, 1); assert.doesNotMatch(c.cards("t")[0], /data-pv-merge/); assert.match(c.cards("t")[0], /The branch moved\./);
  });
});

test("55: the panel takes three fifths of the chat at most, and 96 px of chat always stay", () => {
  assert.equal(choiceCap(500), 300); assert.equal(choiceCap(246), MIN_CHOICE_PX); assert.equal(choiceCap(180), 84); assert.equal(choiceCap(200), 104); assert.equal(choiceCap(NaN), MIN_CHOICE_PX); assert.equal(choiceCap(0), MIN_CHOICE_PX);
  for (let room = 144; room <= 1200; room++) assert.ok(room - choiceCap(room) >= MIN_CHAT_PX, String(room));
});

// ---- one headless page at the smallest window the app allows for daily work. HMD_W3_SHOTS=<folder> also saves full-window pictures.
const BROWSER = findBrowser();
describe("1080 x 680 in headless Chrome", { skip: BROWSER ? false : "no Chrome / Edge found", timeout: 120_000 }, () => {
  let demo; let page; let store; let orch; let tid;
  const ev = (s) => page.evaluate(s); const frames = () => ev("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
  const shot = async (name) => { if (process.env.HMD_W3_SHOTS) await page.screenshot(path.join(process.env.HMD_W3_SHOTS, `${name}.png`)); };
  const box = (sel) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? { l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height } : null; })()`);
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true } }); ({ orchestrator: orch, store } = demo.app); tid = store.addThread({ title: "Wave three", projectId: demo.projectId }).id; store.addMessage(tid, { role: "user", text: "Plan the release." });
    page = await openCdpPage(`${demo.url}/?noReveal=1#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1080, height: 680, browserPath: BROWSER }); await page.openThread(tid);
  });
  after(async () => { const removed = await page?.close(); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(path.dirname(demo?.dataDir || "")); assert.notEqual(removed, false, "temp Chrome profile removed"); });

  test("53: a reload in the middle of a turn brings the row and its time back, and the end clears it", async () => {
    orch.markBusy(tid, 1); orch.emit("orchestrator", { threadId: tid, phase: "review" }); orch.turnPhase.get(tid).startedAt -= 65_000; await page.openThread(tid); await page.waitFor(`/^1m/.test(document.querySelector("#chatList [data-typing-time]")?.textContent || "")`, 5000);
    assert.equal(await ev(`document.querySelector("#chatList .typing-label").textContent`), "Queen Bee is reviewing worker results"); await shot("53_thinking_after_reload"); orch.emit("orchestrator", { threadId: tid, phase: "done", ok: true }); orch.markBusy(tid, -1); await page.waitFor(`!document.querySelector("#chatList [data-typing]")`, 5000);
  });
  test("54: the strip shows in the chat, and Revoke takes the exception back", async () => {
    const gate = productionGateOf(store); approve(gate, demo.projectId); prove(gate, demo.projectId); gate.allowHudFolders({ projectId: demo.projectId, paths: ["game/scripts/ui/**"], userInitiated: true }); assert.equal(gate.isOpen(demo.projectId), true);
    await page.openThread(tid); await page.waitFor(`!!document.querySelector("#chatList .pv-strip [data-pv-revoke]")`, 8000); await frames(); await shot("54_exception_strip"); const s = await box("#chatList .pv-strip"); assert.ok(s.h < 90, JSON.stringify(s));
    const b = await box("#chatList [data-pv-revoke]"); await page.click(b.l + b.w / 2, b.t + b.h / 2); await page.waitFor(`!document.querySelector("#chatList .pv-strip")`, 5000); assert.equal(gate.evaluateGrants(demo.projectId).filter((g) => g.grantedBy === "user_click").length, 0);
  });
  test("62: Set up is there, on top, and opens the setup", async () => {
    const at = await ev(`(() => { const b = document.querySelector("#studioSetup"); const r = b.getBoundingClientRect(); const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return { density: b.closest(".dpanel").dataset.density, w: r.width, h: r.height, right: r.right, cut: b.scrollWidth > b.clientWidth + 1, hit: b.contains(top), rows: new Set([...document.querySelectorAll('.dpanel[data-panel="protocol"] .proto > *')].filter((x) => x.offsetHeight).map((x) => Math.round((x.getBoundingClientRect().top + x.getBoundingClientRect().bottom) / 8))).size }; })()`);
    await shot("62_setup_button"); assert.ok(at.hit && !at.cut && at.w > 30 && at.h >= 20 && at.right <= 1080, JSON.stringify(at)); const b = await box("#studioSetup"); await page.click(b.l + b.w / 2, b.t + b.h / 2); await page.waitFor(`!!document.querySelector(".hs-setup")`, 5000);
    await page.S("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await page.waitFor(`!document.querySelector(".hs-setup")`, 5000);
  });
  test("62: at wider sizes the button is there too, and the names of the modes stay whole", async () => {
    for (const w of [1200, 1240, 1280, 1320, 1440]) {
      await page.viewport(w, 760); await wait(400); await frames();
      const m = await ev(`(() => { const b = document.querySelector("#studioSetup"); const r = b.getBoundingClientRect(); return { hit: b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)), w: r.width, cut: [...document.querySelectorAll('.dpanel[data-panel="protocol"] .proto-row .lbl')].filter((x) => { const g = document.createRange(); g.selectNodeContents(x); x.style.textOverflow = "clip"; const need = g.getBoundingClientRect().width; x.style.textOverflow = ""; return x.offsetWidth && need > x.getBoundingClientRect().width + 0.02; }).map((x) => x.textContent) }; })()`); // whole pixels hide a cut of 0.1 px, and that already draws "..."
      assert.ok(m.hit && m.w >= 20, JSON.stringify(m)); assert.deepEqual(m.cut, [], `${w}`);
    }
  });
  test("58: every percent of Live Usage is whole, at three window widths", async () => {
    for (const [w, h] of [[1440, 900], [1240, 760], [1080, 680]]) {
      await page.viewport(w, h); await wait(400); await frames();
      const m = await ev(`(() => { const row = document.querySelector("#uHead .u-chips"); const o = row.getBoundingClientRect(); return { n: row.children.length, cut: [...row.querySelectorAll(".u-chip")].filter((c) => { const r = c.getBoundingClientRect(); return r.width > 0 && (r.left < o.left - 1 || r.right > o.right + 1 || c.scrollWidth > c.clientWidth + 1); }).map((c) => c.textContent) }; })()`);
      await shot(`58_usage_${w}`); assert.ok(m.n > 1, JSON.stringify(m)); assert.deepEqual(m.cut, [], `${w}`);
    }
  });
  test("55: a long question leaves the chat, its buttons and the chat box in view; only the answers scroll", async () => {
    orch.offerQuestions(tid, [{ question: "How should we roll out the update? ".repeat(6).trim(), multiSelect: true, options: Array.from({ length: 6 }, (_, i) => `Option ${i + 1}: ${"a longer explanation of this choice ".repeat(4)}`) }]); await page.waitFor(`!!document.querySelector("#choiceDock .choice-panel")`, 8000); await wait(150); await frames();
    const m = await ev(`(() => { const q = (s) => document.querySelector(s); const p = q("#choiceDock .choice-panel"); const o = q("#choiceDock .choice-opts"); const inside = (s) => { const r = q(s).getBoundingClientRect(); const e = p.getBoundingClientRect(); return r.height > 0 && r.top >= e.top - 1 && r.bottom <= e.bottom + 1; }; return { cap: getComputedStyle(p).maxHeight, h: p.offsetHeight, panelScrolls: p.scrollHeight > p.clientHeight + 1, optsScroll: o.scrollHeight > o.clientHeight + 1, optsH: o.clientHeight, chat: q("#chatScroll").clientHeight, view: q("#view-chat").clientHeight, parts: ["[data-choice-collapse]", "[data-choice-dismiss]", ".choice-other", "[data-choice-primary]"].filter((s) => !inside("#choiceDock " + s)), composer: q("#composer").getBoundingClientRect().bottom }; })()`);
    await shot("55_choice_panel"); assert.deepEqual(m.parts, [], JSON.stringify(m)); assert.ok(m.optsScroll && !m.panelScrolls && m.optsH >= 40 && m.chat >= 60 && m.composer <= 680, JSON.stringify(m));
    await ev(`document.querySelector("#choiceDock .choice-panel").focus(); true`); for (const type of ["keyDown", "keyUp"]) await page.S("Input.dispatchKeyEvent", { type, key: "6", code: "Digit6", windowsVirtualKeyCode: 54, ...(type === "keyDown" ? { text: "6" } : {}) });
    const k = await ev(`(() => { const b = document.activeElement; const o = b.closest(".choice-opts")?.getBoundingClientRect(); const r = b.getBoundingClientRect(); return { idx: b.dataset.choiceIndex, seen: Boolean(o) && r.bottom <= o.bottom + 1 && r.top >= o.top - 1 || r.height > o?.height }; })()`); assert.deepEqual(k, { idx: "5", seen: true });
    await ev(`document.querySelector("#choiceDock [data-choice-collapse]").click(); true`); assert.ok((await box("#choiceDock .choice-panel")).h < 50);
  });
  test("56: a long error is whole and inside the window; the pill over a page stays one line", async () => {
    const say = (over) => ev(`import("/api.js").then((m) => { document.body.dataset.browserVisible = "${over ? 1 : 0}"; m.toast("The merge stopped because a file of this job was changed in your project folder. ".repeat(4), { error: true, ms: 60000 }); const e = document.querySelector("#toast"); const r = e.getBoundingClientRect(); const out = { t: r.top, l: r.left, r: r.right, b: r.bottom, h: r.height, cut: e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1 }; delete document.body.dataset.browserVisible; return out; })`);
    const a = await say(false); await shot("56_error_toast"); assert.ok(a.t >= 0 && a.l >= 0 && a.r <= 1080 && a.b <= 680 && a.h > 40 && !a.cut, JSON.stringify(a)); const over = await say(true); assert.ok(over.t < 10 && over.h < 32, JSON.stringify(over)); assert.deepEqual(page.errors, []);
  });
});

describe("65. tests clean up after themselves", () => {
  // v1.1.10 (BUG-04): deleting one single file is no clean-up. Only the removal of a whole folder counts.
  const leaks = (t) => /\bmkdtemp(?:Sync)?\(/.test(t) && !/\brmDirRetry\(|\btempDirs\(|\brm(?:Sync)?\([^\n]*\brecursive:\s*true/.test(t);
  test("every registered test file that makes a temp folder also removes one", () => {
    assert.deepEqual(registeredTests(ROOT).filter((f) => leaks(read(f))), []);
    assert.equal(leaks('fs.mkdtempSync(a); fs.rmSync(file);'), true); assert.equal(leaks('fs.mkdtempSync(a); fs.rmSync(dir, { recursive: true, force: true });'), false);
  });
  test("the usage bar tests leave none of their folders behind", () => {
    const own = tempDir("rsds-hygiene-"); const env = { ...process.env, TEMP: own, TMP: own, TMPDIR: own }; delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ["--test", path.join(ROOT, "tests", "v1234_usage_bars.test.mjs")], { cwd: ROOT, env, windowsHide: true, timeout: 120_000, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout?.slice(-2000)); assert.deepEqual(fs.readdirSync(own).filter((n) => n.startsWith("hm-v1234-")), []);
  });
});
