// v1.1.7, wave 2: the production gate has a way back (MTH-10 and its neighbours), findings survive locks, crashes and odd files, and
// Studio works in a project that is only a folder of its repository. Fake CLIs, temporary repositories, a real SQLite database.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";

import { commit as gitCommit } from "../server/git_ops.mjs";
import { LIMIT_KEY, allowsDrawn, decodeText, runDetectors } from "../server/method_checks.mjs";
import { canonicalContract } from "../server/methods.mjs";
import { productionGateOf } from "../server/production_gate.mjs";
import { StateStore } from "../server/state_store.mjs";
import { fitNotes, fitReports, reportLines, withoutPaths } from "../server/studio_reports.mjs";
import { toProjectRel } from "../server/studio_ownership.mjs";
import { STUCK_ALLOW_LABEL, STUCK_LABELS } from "../server/stuck_loop.mjs";
import { execHiddenAsync } from "../server/subprocess.mjs";
import { GITHUB_MAX_FILE_BYTES, listUncommitted, saveTicked } from "../server/uncommitted_files.mjs";
import { createV2Router } from "../server/v2_routes.mjs";
import { auditBatchChanges } from "../server/wave_planner.mjs";
import { T, closeAll, dropAfter, git, json, makeHive, makeRepo, script, until, write } from "./v2120_studio_rig.mjs";

const lfs = (await execHiddenAsync("git", ["lfs", "version"], {})).ok;
const routers = [];
after(() => { for (const r of routers) r.close(); });
after(closeAll);
const texts = (h) => h.messages().map((m) => m.text).join("\n");
const settled = async (h) => { const j = await h.job(); await h.studio.whenDone(j.id); return h.studio.job(j.id); };
const report = (status = "done", summary = "ok", more = {}) => json("DEPT_REPORT", { status, summary, ...more });

// ---- a production contract whose gate is open, so that jobs run and only its detectors speak
const PILLAR = { id: "world", title: "World art", methodId: "sprites", candidates: [{ id: "sprites", title: "Painted sprites" }, { id: "meshes", title: "Meshes" }], observables: [{ id: "real", text: "Real painted art", level: "must" }, { id: "light", text: "Soft light", level: "should" }] };
const hud = { id: "hud", predicateId: "registered_vector_or_hud", grantedBy: "blueprint_approval", scope: { paths: ["ui/hud/**"] }, expires: ["contract_change"], requiresInstead: "Look at it", ceiling: "PASS", recordedAs: "waived" };
const BAN = { id: "NO-RECTS", title: "No drawn stand-ins", type: "ban", enforcedBy: "detector", detector: { id: "literal_token_in_globs", literals: ["draw_rect"], globs: ["**"], tier: "block" }, exceptions: [hud] };
const CONTRACT = { pillars: [PILLAR], obligations: [], rules: [BAN] };
async function openGate(h, contract = CONTRACT) {
  const gate = productionGateOf(h.store); const projectId = h.pid;
  const d = gate.saveDraft({ projectId, contract }); gate.approve({ projectId, revision: d.revision, contractHash: d.contractHash, userInitiated: true });
  for (const p of contract.pillars) {
    gate.recordVerdict(projectId, p.id, { integrationHash: "w1", capture: { ok: true, blank: false, hash: "h1", source: "server", integrationHash: "w1" }, critics: [{ maker: "openai", observables: { real: "meets", light: "meets" } }] });
    gate.approveProof({ projectId, pillarId: p.id, userInitiated: true });
  }
  assert.equal(gate.isOpen(projectId), true, "the gate of this test is open");
  if (await git(h.dir, "status", "--porcelain")) { await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "contract"); }
  return gate;
}
const commit = async (h, files, msg = "files") => { for (const [f, text] of Object.entries(files)) write(h.dir, f, text); await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", msg); };
const debtOf = (gate, h) => gate.status(h.pid).pillars.flatMap((p) => p.debt);
const read = (h, f) => fs.readFileSync(path.join(h.dir, f), "utf8");
const nextJob = (h, old) => until(() => h.studio.jobs(h.pid).find((j) => j.id !== old), "the next job");
/** The Queen briefs UI with these extra fields; the worker does what `work` says. */
const briefed = (entry, o = {}) => script({ to: [{ dept: "UI", brief: "Do UI", ...entry }], ...o });
/** An open finding that closes a proven gate. */
async function withFinding(h, file = "ui/a.gd") {
  const gate = await openGate(h); await commit(h, { [file]: "draw_rect(x)\n" });
  gate.noteDebt(h.pid, gate.checkFiles(h.pid, h.dir, [file]).hits, { checked: [file] }); assert.equal(gate.isOpen(h.pid), false);
  return gate;
}

describe("42. a gate that only open findings closed has a way back", { concurrency: 2 }, () => {
  test("admit() names the file, the line and the reason, and a repair may only touch exactly those files", async () => {
    const h = await makeHive({ run: script() }); const gate = await withFinding(h); const ask = (o) => gate.admit({ projectId: h.pid, kind: "studio_job", ...o });
    const no = ask({}); assert.equal(no.ok, false); assert.equal(no.code, "gate_locked"); assert.match(no.reason, /ui\/a\.gd:1 uses "draw_rect" \(NO-RECTS\)/); assert.doesNotMatch(no.reason, /^Not proven yet/, "the proof itself still counts");
    const yes = ask({ repair: true, paths: ["ui/a.gd"] }); assert.deepEqual([yes.ok, yes.mode, yes.files], [true, "repair", ["ui/a.gd"]]);
    assert.equal(ask({ repair: true, kind: "studio_task", paths: ["ui/a.gd"] }).ok, true); for (const paths of [["ui"], ["ui/b.gd"], ["ui/a.gd", "ui/b.gd"], ["**"], [""]]) assert.equal(ask({ repair: true, kind: "studio_task", paths }).ok, false, paths.join());
    for (const o of [{}, { paths: [] }, { paths: null }]) assert.equal(ask({ repair: true, ...o }).ok, false, "a repair that names no file is none"); assert.deepEqual(gate.repairFiles(h.pid), ["ui/a.gd"]);
  });
  test("every other proof rule still comes first: an unproven part, an edited, an unapproved and an undecided contract", async () => {
    const h = await makeHive({ run: script() }); const gate = await withFinding(h); const ask = () => gate.admit({ projectId: h.pid, kind: "studio_job", repair: true, paths: ["ui/a.gd"] });
    const file = path.join(h.dir, "docs/production/methods.json"); const own = fs.readFileSync(file, "utf8"); fs.writeFileSync(file, own.replace("World art", "World arts")); assert.equal(ask().ok, false); assert.doesNotMatch(ask().reason, /draw_rect/); fs.writeFileSync(file, own); assert.equal(ask().ok, true);
    const two = { ...CONTRACT, pillars: [PILLAR, { ...PILLAR, id: "hero", title: "Hero" }] }; const d = gate.saveDraft({ projectId: h.pid, contract: two }); gate.approve({ projectId: h.pid, revision: d.revision, contractHash: d.contractHash, userInitiated: true });
    gate.noteDebt(h.pid, [{ key: "NO-RECTS|ui/a.gd", ruleId: "NO-RECTS", pillarId: "world", tier: "block", file: "ui/a.gd", line: 1, detail: 'uses "draw_rect"' }]);
    const no = ask(); assert.equal(no.ok, false, "nothing is proven yet"); assert.match(no.reason, /Not proven yet: "World art", "Hero"/); assert.match(no.reason, /ui\/a\.gd:1/, "the file is named here too"); assert.deepEqual(gate.repairFiles(h.pid), []);
  });
  for (const workspace of ["isolated_worktrees", "in_place_checkpointed"]) test(`a repair job fixes the file, a change next to it is refused, and the gate opens (${workspace})`, async () => {
    let n = 0; const h = await makeHive({ workspace, run: briefed({ repair: true }, { worker: (o) => { n++; if (n === 1) write(o.cwd, "ui/extra.txt", "more\n"); write(o.cwd, "ui/a.gd", "real_art(x)\n"); return "done"; } }) }); const gate = await withFinding(h);
    await h.go(); const job = await h.finish(); assert.equal(n, 2, "the try that changed another file failed"); assert.match(h.of("worker")[0].o.prompt, /Files you may change: ui\/a\.gd\./); assert.match(h.of("worker")[0].o.prompt, /ui\/a\.gd:1 uses "draw_rect"/); assert.match(h.of("plan")[0].o.prompt, /REPAIR job[^]*ui\/a\.gd:1/);
    if (workspace === "isolated_worktrees") await h.studio.acceptJob(job.id, "merge", { confirmUnverified: true, confirmQualityUnproven: true, confirmIncomplete: true });
    assert.equal(read(h, "ui/a.gd"), "real_art(x)\n"); assert.equal(fs.existsSync(path.join(h.dir, "ui/extra.txt")), false); assert.deepEqual(debtOf(gate, h), []); assert.equal(gate.isOpen(h.pid), true);
  });
  const two = async (h) => { const gate = await openGate(h); const files = ["ui/a.gd", "ui/b.gd"]; await commit(h, Object.fromEntries(files.map((f) => [f, "draw_rect(x)\n"]))); gate.noteDebt(h.pid, gate.checkFiles(h.pid, h.dir, files).hits, { checked: files }); assert.equal(debtOf(gate, h).length, 2); return gate; };
  const may = (r) => /Files you may change: ([^\n]*?)\.(?:\s|$)/.exec(r.o.prompt)?.[1];
  test("a later task of a repair may not change a file that the task before it settled", async () => {
    let n = 0; const h = await makeHive({ workspace: "in_place_checkpointed", run: briefed({ repair: true }, { plans: { UI: [T("One"), T("Two", { needs: ["One"] })] }, worker: (o, rec) => { n++; write(o.cwd, rec.task === "One" ? "ui/a.gd" : "ui/b.gd", "real_art(x)\n"); return "done"; } }) }); const gate = await two(h);
    await h.go(); await h.finish(); assert.deepEqual(h.of("worker").map(may), ["ui/a.gd, ui/b.gd", "ui/b.gd"]); assert.equal(n, 2); assert.deepEqual(debtOf(gate, h), []); assert.equal(gate.isOpen(h.pid), true);
  });
  test("a repair that goes on after a pause may only change the files that are still open", async () => {
    let go = null; const h = await makeHive({ workspace: "in_place_checkpointed", run: briefed({ repair: true }, { worker: (o) => { if (!go) { go = true; return new Promise((r) => setTimeout(() => r("late"), 60_000).unref()); } write(o.cwd, "ui/b.gd", "real_art(x)\n"); return "done"; } }) }); const gate = await two(h);
    const job = await h.go(); await until(() => go, "the first bee"); h.hive.stopAll("update_hold"); await h.studio.whenDone(job.id); assert.equal(h.studio.job(job.id).status, "parked"); assert.deepEqual(h.spent(job.id).gate.files, ["ui/a.gd", "ui/b.gd"]);
    write(h.dir, "ui/a.gd", "real_art(by hand)\n"); await h.restart(); h.store.setProtocol("full_tilt"); h.studio.resumeJob(job.id, { userInitiated: true }); await h.finish(); assert.equal(may(h.of("worker").at(-1)), "ui/b.gd"); assert.equal(read(h, "ui/a.gd"), "real_art(by hand)\n"); assert.equal(gate.isOpen(h.pid), true);
  });
  test("a repair that is kept on its branch settles nothing in the project", async () => {
    const h = await makeHive({ run: briefed({ repair: true }, { worker: (o) => { write(o.cwd, "ui/a.gd", "real_art(x)\n"); return "done"; } }) }); const gate = await withFinding(h);
    await h.go(); const job = await h.finish(); await h.studio.acceptJob(job.id, "keep"); assert.match(read(h, "ui/a.gd"), /draw_rect/); assert.deepEqual(debtOf(gate, h).map((d) => d.file), ["ui/a.gd"]); assert.equal(gate.isOpen(h.pid), false);
  });
  test("without the wish for a repair nothing starts, the answer names the file, and the Queen is told how to ask", async () => {
    const h = await makeHive({ run: briefed({}) }); await withFinding(h); await h.orch.handleMessage(h.tid, "go"); assert.equal(h.studio.jobs(h.pid).length, 0);
    assert.match(texts(h), /ui\/a\.gd:1 uses "draw_rect"/); assert.match(h.of("queen")[0].o.prompt, /"repair": true/); assert.match(h.of("queen")[0].o.prompt, /ui\/a\.gd/);
  });
  test("a file the user already fixed by hand closes nothing any more when the next job is asked for", async () => {
    const h = await makeHive({ run: briefed({}) }); const gate = await withFinding(h); await commit(h, { "ui/a.gd": "real_art(x)\n" }); await h.go(); await h.finish(); assert.equal(gate.isOpen(h.pid), true);
  });
  test("a department that owns none of the files cannot repair them", async () => {
    const h = await makeHive({ run: script({ to: [{ dept: "Core", brief: "x", repair: true }] }) }); await withFinding(h); await h.orch.handleMessage(h.tid, "go"); assert.equal(h.studio.jobs(h.pid).length, 0); assert.match(texts(h), /ui\/a\.gd/);
  });
  const drawn = (state) => script({ plans: { UI: [T("Draw")] }, worker: (o) => { state.n++; write(o.cwd, "ui/a.gd", state.fix ? "real_art(x)\n" : "draw_rect(x)\n"); return "done"; } });
  test("Checkpointed: a finished bee's drawing gets one card with Allow, and the click settles it without another bee", async () => {
    const state = { n: 0 }; const h = await makeHive({ workspace: "in_place_checkpointed", run: drawn(state) }); const gate = await openGate(h); await h.go(); const job = await h.finish(); assert.equal(gate.isOpen(h.pid), false); assert.equal(job.proofSeal.status, "failed");
    assert.equal(h.cards().length, 1); const card = h.cards()[0]; assert.equal(card.meta.questions.items[0].options.at(-1), STUCK_ALLOW_LABEL); assert.match(card.meta.questions.items[0].question, /ui\/a\.gd/); const bees = state.n;
    await h.click(card, STUCK_ALLOW_LABEL); assert.deepEqual(debtOf(gate, h), []); assert.equal(gate.isOpen(h.pid), true); assert.equal(state.n, bees); assert.equal(h.studio.job(job.id).proofSeal.status, "proven");
    const grants = gate.evaluateGrants(h.pid).filter((g) => g.grantedBy === "user_click"); assert.deepEqual(grants.map((g) => g.scope.paths), [["ui/a.gd"]]);
  });
  test("Checkpointed: Try a Different Approach on that card repairs exactly the file", async () => {
    const state = { n: 0 }; const h = await makeHive({ workspace: "in_place_checkpointed", run: drawn(state) }); const gate = await openGate(h); await h.go(); const job = await h.finish(); state.fix = true;
    await h.click(h.cards()[0], STUCK_LABELS.retry); await h.studio.whenDone(job.id); assert.equal(read(h, "ui/a.gd"), "real_art(x)\n"); assert.equal(h.of("worker").at(-1).o.prompt.includes("Files you may change: ui/a.gd."), true); assert.deepEqual(debtOf(gate, h), []); assert.equal(gate.isOpen(h.pid), true);
  });
});

/** Reading this one file fails, as when another program holds it. Ends with the returned function. */
function lockFile(end) {
  const { readFileSync, createReadStream } = fs; const hit = (p) => String(p).replace(/\\/g, "/").endsWith(end); const busy = () => Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  fs.readFileSync = (p, ...a) => { if (hit(p)) throw busy(); return readFileSync(p, ...a); };
  fs.createReadStream = (p, ...a) => { if (hit(p)) throw busy(); return createReadStream(p, ...a); };
  return () => { fs.readFileSync = readFileSync; fs.createReadStream = createReadStream; };
}
const utf16 = (text, be = false) => { const b = Buffer.from(`\ufeff${text}`, "utf16le"); return be ? b.swap16() : b; };
const raw = (dir, rel, buf) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), buf); };

describe("35 and 45. what could not be read is never called clean", { concurrency: 1 }, () => {
  const scan = (root, files, more = {}) => runDetectors({ contract: canonicalContract(CONTRACT), root, files, ...more });
  test("UTF-16 and large scripts are read; missing files and real binaries stay clean", async () => {
    const dir = await makeRepo(); raw(dir, "ui/le.gd", utf16("a\ndraw_rect(x)\n")); raw(dir, "ui/be.gd", utf16("draw_rect(x)\n", true)); write(dir, "ui/big.gd", `draw_rect(x)\n${"#".repeat(1024 * 1024 + 9)}\n`); raw(dir, "ui/bin.gd", Buffer.from([1, 0, 2, 0, 3])); raw(dir, "ui/data.pck", Buffer.from([1, 0, 2]));
    const r = scan(dir, ["ui/le.gd", "ui/be.gd", "ui/big.gd", "ui/bin.gd", "ui/data.pck", "gone/x.gd"]); assert.deepEqual(r.hits.map((h) => [h.file, h.line]), [["ui/le.gd", 2], ["ui/be.gd", 1], ["ui/big.gd", 1]]); assert.equal(r.truncated, false);
    assert.equal(decodeText(utf16("\u4e16", true)), "\u4e16"); assert.equal(decodeText(Buffer.from([0xff, 0xfe, 0x41, 0, 0x42])), "A", "half a sign at the end hides nothing");
  });
  test("a locked and an oversized script are named, the readable ones still count, and an exception answers for its files", async (t) => {
    const dir = await makeRepo(); dropAfter(t, dir); write(dir, "ui/ok.gd", "draw_rect(x)\n"); write(dir, "ui/locked.gd", "draw_rect(x)\n"); write(dir, "ui/locked.bin", "x"); write(dir, "ui/huge.gd", ""); fs.truncateSync(path.join(dir, "ui/huge.gd"), 17 * 1024 * 1024); const files = ["ui/ok.gd", "ui/locked.gd", "ui/huge.gd", "ui/locked.bin"];
    const free = lockFile("locked.gd"); try {
      const r = scan(dir, files); assert.deepEqual(r.blocks.map((b) => b.file), ["ui/ok.gd"]); assert.deepEqual(r.hits.find((h) => h.key === LIMIT_KEY)?.rest, ["ui/locked.gd", "ui/huge.gd"]);
      const grant = { ruleId: "NO-RECTS", predicateId: "registered_vector_or_hud", scope: { paths: ["ui/**"] } }; assert.deepEqual(scan(dir, files, { grants: [grant] }).hits, []);
    } finally { free(); }
    assert.deepEqual(scan(dir, ["ui/locked.gd"]).hits.map((h) => h.key), ["NO-RECTS|ui/locked.gd"], "read once it is free");
  });
  test("a folder that holds more files than are read names every folder it did not look into", async () => {
    const dir = await makeRepo(); for (const d of ["a", "b/deep", "z"]) fs.mkdirSync(path.join(dir, "art", d), { recursive: true }); write(dir, "art/a/x.gd", "draw_rect(x)\n"); write(dir, "art/b/deep/x.gd", "draw_rect(x)\n"); for (let i = 0; i <= 4000; i++) fs.writeFileSync(path.join(dir, "art", "z", `${i}.txt`), "");
    const r = scan(dir, ["art"]); const rest = r.hits.find((h) => h.key === LIMIT_KEY)?.rest || []; assert.ok(["art/a", "art/b"].every((d) => rest.includes(d)), JSON.stringify(rest.slice(0, 5))); assert.equal(r.truncated, true); assert.deepEqual(scan(dir, ["art/a", "art/b"]).hits.map((h) => h.file), ["art/a/x.gd", "art/b/deep/x.gd"], "what was named is found when it is looked at");
  });
  test("Isolated: an old drawing in a UTF-16 script and in one over 1 MB is not blamed on the bee", async () => {
    const pad = "#".repeat(1024 * 1024 + 9); const h = await makeHive({ run: script({ worker: (o) => { raw(o.cwd, "ui/old16.gd", utf16("draw_rect(old)\nadded()\n")); write(o.cwd, "ui/oldbig.gd", `draw_rect(old)\n${pad}\nadded()\n`); return "done"; } }) });
    raw(h.dir, "ui/old16.gd", utf16("draw_rect(old)\n")); write(h.dir, "ui/oldbig.gd", `draw_rect(old)\n${pad}\n`); const gate = await openGate(h); await h.go(); const job = await h.finish();
    assert.equal(h.of("worker").length, 1, "taken over at the first try"); assert.deepEqual(debtOf(gate, h), []); assert.equal(job.proofSeal.status, "proven");
  });
  const left = (o = {}) => script({ plans: { UI: [T("Draw")] }, worker: (x) => { write(x.cwd, "ui/fake.gd", "draw_rect(fake)\n"); write(x.cwd, "ui/lock.gd", "draw_rect(two)\n"); o.then?.(); return { ok: false, text: "", error: "TypeError: boom" }; } });
  test("Checkpointed: one locked file does not switch the check of the others off, and it stays open by name until it was read", async () => {
    let free = null; const h = await makeHive({ workspace: "in_place_checkpointed", run: left({ then: () => { free ||= lockFile("ui/lock.gd"); } }) }); const gate = await openGate(h);
    try { await h.go(); await settled(h); const open = debtOf(gate, h); assert.ok(open.some((d) => d.key === "NO-RECTS|ui/fake.gd"), JSON.stringify(open)); assert.deepEqual(open.find((d) => d.key === LIMIT_KEY)?.rest, ["ui/lock.gd"]); assert.equal(gate.isOpen(h.pid), false); } finally { free?.(); }
    gate.refreshDebt(h.pid, h.dir); assert.deepEqual(debtOf(gate, h).map((d) => d.key).sort(), ["NO-RECTS|ui/fake.gd", "NO-RECTS|ui/lock.gd"]);
  });
  for (const how of ["damaged", "gone"]) test(`Checkpointed: the first copy is ${how}: the job's own folders are compared with the last commit`, async () => {
    let done = false; const spoil = (dir) => { for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) if (e.isFile() && /^snap_.*\.json$/.test(e.name)) { const p = path.join(e.parentPath || e.path, e.name); if (how === "gone") fs.rmSync(p); else fs.writeFileSync(p, "{"); } };
    let h = null; h = await makeHive({ workspace: "in_place_checkpointed", run: left({ then: () => { if (!done) { done = true; spoil(h.dataDir); } } }) }); write(h.dir, "ui/old.gd", "draw_rect(old)\n"); const gate = await openGate(h);
    await h.go(); await settled(h); assert.deepEqual(debtOf(gate, h).map((d) => d.key).sort(), ["NO-RECTS|ui/fake.gd", "NO-RECTS|ui/lock.gd"], "the old drawing is not among them"); fs.rmSync(path.join(h.dir, "ui/fake.gd")); fs.rmSync(path.join(h.dir, "ui/lock.gd")); gate.refreshDebt(h.pid, h.dir); assert.equal(gate.isOpen(h.pid), true, "and it can be settled");
  });
});

describe("36. a crash after the end of a job loses no finding", { concurrency: 2 }, () => {
  const draws = (how, state) => script({ plans: { UI: [T("Draw")] }, worker: (o) => { write(o.cwd, "ui/fake.gd", "draw_rect(fake)\n"); state.wrote = true; return how === "failed" ? { ok: false, text: "", error: "TypeError: boom" } : new Promise((r) => setTimeout(() => r("late"), 60_000).unref()); }, over: { lead_review: () => report("blocked", "It failed") } });
  /** Every write of a job row: what it said about the status and the mark, and whether the finding was already saved then. */
  const watch = (h, gate) => { const db = h.rows(); const { updateJob } = db; const seen = []; db.updateJob = (id, patch) => { seen.push({ status: patch.status, mark: patch.spent?.pendingLeftDebt, debt: debtOf(gate, h).length }); return updateJob(id, patch); }; return seen; };
  for (const how of ["stopped", "paused, then stopped"]) test(`the mark is written together with the final status and goes only when the finding is saved (${how})`, async () => {
    const state = {}; const h = await makeHive({ workspace: "in_place_checkpointed", run: draws(how, state) }); const gate = await openGate(h); const seen = watch(h, gate); const job = await h.go(); await until(() => state.wrote, "the edit");
    if (how !== "stopped") { h.hive.stopAll("update_hold"); await h.studio.whenDone(job.id); assert.equal(h.studio.job(job.id).status, "parked"); assert.equal(h.spent(job.id).pendingLeftDebt, undefined, "a paused job goes on later"); }
    await h.studio.stopJob(job.id); await h.studio.whenDone(job.id); const end = seen.findIndex((x) => x.status === "stopped"); assert.ok(end >= 0); assert.equal(seen[end].mark, true, "one write"); const clear = seen.findIndex((x, i) => i > end && x.mark === false); assert.ok(clear > end); assert.ok(seen[clear].debt > 0, "saved first");
    assert.deepEqual(debtOf(gate, h).map((d) => d.key), ["NO-RECTS|ui/fake.gd"]);
  });
  test("the app died before the look: nothing that writes may start, and the next start of the app finishes it", async () => {
    const state = {}; const h = await makeHive({ workspace: "in_place_checkpointed", run: draws("stopped", state) }); const gate = await openGate(h); const job = await h.go(); await until(() => state.wrote, "the edit"); await h.studio.stopJob(job.id); await h.studio.whenDone(job.id); assert.equal(debtOf(gate, h).length, 1);
    gate.noteDebt(h.pid, [], { checked: ["ui/fake.gd"] }); assert.equal(gate.isOpen(h.pid), true); h.rows().updateJob(job.id, { spent: { ...h.spent(job.id), pendingLeftDebt: true } }); // as the killed app left it
    const ask = (o = {}) => gate.admit({ projectId: h.pid, kind: "studio_job", ...o }); assert.deepEqual([ask().ok, ask().code], [false, "left_unchecked"]); assert.equal(ask({ items: [{ readOnly: true }] }).ok, true); assert.equal(ask({ manual: true }).ok, true);
    assert.equal(h.studio.boot(), undefined, "boot() waits for nothing"); await h.studio.leftChecksDone(); assert.deepEqual(debtOf(gate, h).map((d) => d.key), ["NO-RECTS|ui/fake.gd"]); assert.equal(h.spent(job.id).pendingLeftDebt, false); assert.equal(ask().code, "gate_locked");
  });
  test("a look that fails keeps the mark, and asking for the next job tries again", async () => {
    const state = {}; const h = await makeHive({ workspace: "in_place_checkpointed", run: draws("failed", state) }); const gate = await openGate(h); const { noteDebt } = gate; gate.noteDebt = () => { throw new Error("database is locked"); };
    await h.go(); const job = await h.finish(); assert.equal(h.spent(job.id).pendingLeftDebt, true, "also when the job ends with work to look at"); await h.studio.acceptJob(job.id, "keep"); gate.noteDebt = noteDebt; await h.orch.handleMessage(h.tid, "again"); assert.equal(h.studio.jobs(h.pid).length, 1); assert.match(texts(h), /still being checked against the production contract/);
    await h.studio.leftChecksDone(); assert.equal(h.spent(job.id).pendingLeftDebt, false); assert.equal(debtOf(gate, h).length, 1);
  });
});

/** The real v2 route with the services of this hive, without a socket. */
function apiOf(h) {
  let last = null; const v2 = createV2Router({ dataDir: h.dataDir, store: h.store, hive: h.hive, orchestrator: () => h.orch, send: (_res, status, body) => { last = { status, json: body }; }, readBody: async (req) => req.body ?? {} });
  routers.push(v2);
  return async (method, p, body) => { try { await v2.handle({ method, body }, {}, new URL(`http://127.0.0.1${p}`)); return last; } catch (e) { return { status: e.status || 500, json: { error: e.message, code: e.code } }; } };
}

describe("37. an expired Resume answers only when the leftovers are saved", { concurrency: 1 }, () => {
  test("the 409 comes after the finding is in the gate", async () => {
    const state = {}; const h = await makeHive({ workspace: "in_place_checkpointed", run: script({ plans: { UI: [T("Draw")] }, worker: (o) => { write(o.cwd, "ui/fake.gd", "draw_rect(fake)\n"); state.wrote = true; return new Promise((r) => setTimeout(() => r("late"), 60_000).unref()); } }) });
    const gate = await openGate(h); const job = await h.go(); await until(() => state.wrote, "the edit"); h.hive.stopAll("update_hold"); await h.studio.whenDone(job.id); assert.equal(h.studio.job(job.id).status, "parked"); assert.deepEqual(debtOf(gate, h), []);
    h.rows().updateJob(job.id, { spent: { ...h.spent(job.id), activeMs: 1e12 } });
    const r = await apiOf(h)("POST", `/api/v2/studio/jobs/${job.id}/resume`, {}); assert.equal(r.status, 409, JSON.stringify(r)); assert.deepEqual(debtOf(gate, h).map((d) => d.key), ["NO-RECTS|ui/fake.gd"], "already saved when the answer arrives"); assert.equal(h.spent(job.id).pendingLeftDebt, false);
  });
});

describe("39, 38 and 34. what an open finding is measured with, and what ends it", { concurrency: 2 }, () => {
  test("39: a file over a limit has no measure, so its old words count as new until it was looked at; its own row still speaks for itself", async () => {
    const h = await makeHive({ run: script() }); const gate = await openGate(h); await commit(h, { "ui/old.gd": "draw_rect(old)\n", "ui/kept.gd": "draw_rect(kept)\n" }); const before = { readBefore: (f) => read(h, f) }; const look = () => gate.checkFiles(h.pid, h.dir, ["ui/old.gd", "ui/kept.gd"], before).hits.map((x) => x.file);
    assert.deepEqual(look(), [], "old words of files that were there before the job");
    gate.noteDebt(h.pid, [{ key: LIMIT_KEY, ruleId: "MTH-09", pillarId: "world", tier: "block", file: "ui/OLD.gd", rest: ["ui/OLD.gd"], detail: "1 file was not checked" }]); assert.deepEqual(look(), ["ui/old.gd"], "it was never looked at"); gate.refreshDebt(h.pid, h.dir); assert.deepEqual(debtOf(gate, h).map((d) => d.key), ["NO-RECTS|ui/old.gd"]);
  });
  const over = (files, more = {}) => ({ key: "MTH-04|world|assets", ruleId: "MTH-04", pillarId: "world", tier: "block", file: files[0], files, line: null, detail: "too many new art files", ...more });
  const budget = (gate, h, n) => gate.amendProofBudget({ projectId: h.pid, pillarId: "world", revision: gate.status(h.pid).revision, maxLaunches: 6, maxNewAssets: n, userInitiated: true });
  test("38: no look at a file ends a debt about the number of new art files; fewer files or a bigger budget does", async () => {
    const h = await makeHive({ run: script() }); const gate = await openGate(h); budget(gate, h, 1); await commit(h, { "ui/a.png": "a", "ui/b.png": "b", "ui/c.png": "c" }); const all = ["ui/a.png", "ui/b.png", "ui/c.png"];
    gate.noteDebt(h.pid, [over(all)], { checked: all }); gate.noteDebt(h.pid, [], { checked: all }); gate.refreshDebt(h.pid, h.dir); assert.deepEqual(debtOf(gate, h).map((d) => [d.key, d.files]), [["MTH-04|world|assets", all]], "three are more than one"); assert.deepEqual(gate.repairFiles(h.pid).sort(), all);
    fs.rmSync(path.join(h.dir, "ui/a.png")); gate.refreshDebt(h.pid, h.dir); assert.deepEqual(debtOf(gate, h)[0].files, ["ui/b.png", "ui/c.png"]); budget(gate, h, 2); assert.deepEqual(debtOf(gate, h), []); assert.equal(gate.isOpen(h.pid), true);
    assert.throws(() => budget(gate, h, 1), /already used 2/, "they count as used now");
  });
  test("38: a row from before v1.1.7 names no list: it ends when its file is gone or the budget was raised", async () => {
    const old = () => over(["ui/a.png"], { files: undefined }); const h = await makeHive({ run: script() }); const gate = await openGate(h); await commit(h, { "ui/a.png": "a" }); gate.noteDebt(h.pid, [old()], { checked: ["ui/a.png"] }); gate.refreshDebt(h.pid, h.dir); assert.equal(debtOf(gate, h).length, 1);
    budget(gate, h, 24); assert.deepEqual(debtOf(gate, h), []); gate.noteDebt(h.pid, [old()], { checked: ["ui/a.png"] }); fs.rmSync(path.join(h.dir, "ui/a.png")); gate.refreshDebt(h.pid, h.dir); assert.deepEqual(debtOf(gate, h), []);
  });
  test("38: an art file that cannot be looked at right now is not a deleted one", async () => {
    const h = await makeHive({ run: script() }); const gate = await openGate(h); budget(gate, h, 1); const all = ["ui/a.png", "ui/b.png"]; await commit(h, { "ui/a.png": "a", "ui/b.png": "b" }); gate.noteDebt(h.pid, [over(all)], { checked: all }); const { statSync } = fs;
    for (const code of ["EACCES", "EPERM", "EBUSY", "EIO"]) { fs.statSync = (p, ...a) => { if (String(p).endsWith(".png")) throw Object.assign(new Error(code), { code }); return statSync(p, ...a); }; try { gate.refreshDebt(h.pid, h.dir); assert.deepEqual(debtOf(gate, h).map((d) => d.files), [all], code); } finally { fs.statSync = statSync; } }
    gate.noteDebt(h.pid, [], { checked: all }); gate.noteDebt(h.pid, [over(["ui/a.png"], { key: "MTH-04|world|assets", files: undefined })]); fs.statSync = (p, ...a) => { if (String(p).endsWith(".png")) throw Object.assign(new Error("EPERM"), { code: "EPERM" }); return statSync(p, ...a); }; try { gate.refreshDebt(h.pid, h.dir); assert.equal(debtOf(gate, h).length, 1, "a row from before v1.1.7 as well"); } finally { fs.statSync = statSync; }
    for (const f of all) fs.rmSync(path.join(h.dir, f)); gate.refreshDebt(h.pid, h.dir); assert.deepEqual(debtOf(gate, h), [], "really gone");
  });
  for (const how of ["done", "failed"]) test(`34: a drawing outside the job's folders closes the gate as unclear and is never put back (${how})`, async () => {
    const h = await makeHive({ workspace: "in_place_checkpointed", run: script({ plans: { UI: [T("Draw")] }, worker: (o) => { write(o.cwd, "core/side.gd", "draw_rect(side)\n"); write(o.cwd, "core/old.gd", "draw_rect(old)\nmore()\n"); write(o.cwd, "ui/ok.txt", "ok\n"); return how === "done" ? "done" : { ok: false, text: "", error: "TypeError: boom" }; } }) });
    write(h.dir, "core/old.gd", "draw_rect(old)\n"); const gate = await openGate(h); await h.go(); await settled(h);
    assert.deepEqual(debtOf(gate, h).map((d) => [d.key, d.tier]), [["NO-RECTS|core/side.gd", "flag"]], "the drawing of the last commit is not blamed"); assert.equal(gate.isOpen(h.pid), false); assert.match(read(h, "core/side.gd"), /draw_rect/); assert.match(texts(h) + h.of("queen_review").map((r) => r.o.prompt).join(""), /core\/side\.gd/);
    gate.refreshDebt(h.pid, h.dir); assert.equal(debtOf(gate, h)[0].tier, "flag", "a second look does not say who made it"); fs.rmSync(path.join(h.dir, "core/side.gd")); gate.refreshDebt(h.pid, h.dir); assert.equal(gate.isOpen(h.pid), true);
  });
  test("34: an unclear finding never makes a blocking one weaker", async () => {
    const h = await makeHive({ run: script() }); const gate = await withFinding(h); const [hit] = gate.checkFiles(h.pid, h.dir, ["ui/a.gd"]).hits; gate.noteDebt(h.pid, [{ ...hit, tier: "flag", outside: true }]); assert.equal(debtOf(gate, h)[0].tier, "block"); assert.equal(debtOf(gate, h)[0].outside, undefined);
  });
});

describe("33. a project that is a folder of its repository", { concurrency: 2 }, () => {
  const sub = async (o) => { const h = await makeHive(o); await commit(h, { "game/ui/view.txt": "one\n", "game/core/calc.txt": "calc\n", "game/package.json": "{}\n" }); h.store.getProject(h.pid).path = path.join(h.dir, "game"); return h; };
  test("the bee's own files are its own, another department's are not, and a file beside the project belongs to nobody", async () => {
    let n = 0; const h = await sub({ run: script({ worker: (o) => { n++; if (n === 1) write(o.cwd, "core/calc.txt", "mine\n"); if (n === 2) write(o.cwd, "../outside.txt", "x\n"); write(o.cwd, "ui/new.txt", "new\n"); return "done"; } }) });
    await h.go(); const job = await h.finish(); assert.equal(n, 3); const tries = h.of("worker").map((r) => r.o.prompt); assert.match(tries[1], /does not own: core\/calc\.txt \(owned by Core\)/); assert.match(tries[2], /does not own: \.\.\/outside\.txt/);
    assert.equal(await h.show("game/ui/new.txt", job.integrationRef), "new"); await h.studio.acceptJob(job.id, "merge", { confirmUnverified: true }); assert.equal(read(h, "game/ui/new.txt"), "new\n");
  });
  test("a file the task was told to leave alone is found under its name in the project", async () => {
    let n = 0; const h = await sub({ run: script({ plans: { UI: [T("Edit", { leaveAlone: ["ui/view.txt"] })] }, worker: (o) => { n++; write(o.cwd, n === 1 ? "ui/view.txt" : "ui/b.txt", "x\n"); return "done"; } }) }); await h.go(); await h.finish(); assert.equal(n, 2); assert.match(h.of("worker")[1].o.prompt, /told to leave alone: ui\/view\.txt/);
  });
  test("names, old names and the check after a batch", () => {
    const wt = { path: path.resolve("/r"), cwd: path.resolve("/r/game") }; assert.equal(toProjectRel(wt, "game/ui/a.gd"), "ui/a.gd"); assert.equal(toProjectRel(wt, "lib/a.gd"), "../lib/a.gd"); assert.deepEqual(toProjectRel(wt, { status: "R", path: "game/ui/b.gd", from: "game/core/a.gd" }), { status: "R", path: "ui/b.gd", from: "core/a.gd" }); assert.equal(toProjectRel({ path: wt.path, cwd: wt.path }, "a"), "a"); assert.equal(toProjectRel(null, "a"), "a");
    const studio = { departments: [{ id: "a", name: "A", owns: ["ui"] }, { id: "b", name: "B", owns: ["core"] }], sharedPaths: [] }; const bad = (files) => auditBatchChanges([{ ok: true, workerId: "w", name: "Bee", worktree: wt, item: { deptId: "a", owns: ["ui"] }, diffStat: { files } }], { studio });
    assert.deepEqual([bad(["game/ui/a.gd"]).ownerViolations, bad(["game/ui/a.gd"]).outOfClaim], [[], []]); assert.equal(bad([{ path: "game/ui/b.gd", from: "game/core/a.gd" }]).ownerViolations[0].violations[0].path, "core/a.gd"); assert.equal(bad(["lib/a.gd"]).ownerViolations.length, 1);
  });
});

describe("40 and 51. files over 100 MB", { concurrency: 1 }, () => {
  const huge = (dir, rel) => { write(dir, rel, ""); fs.truncateSync(path.join(dir, rel), GITHUB_MAX_FILE_BYTES + 1); };
  test("the job's branch never gets one: it is named, nothing is committed, and the job goes on when it is gone", async (t) => {
    const h = await makeHive({ run: script() }); dropAfter(t, h.dir); const w = h.worktrees; const wt = await w.create(h.dir, "job-x"); const head = await git(wt.path, "rev-parse", "HEAD"); huge(wt.path, "build/out.pck"); write(wt.path, "ui/ok.txt", "ok\n");
    const save = () => w.commitSnapshot(h.dir, "job-x", "Studio integration", { refuseLarge: true }); await assert.rejects(save(), (e) => e.status === 409 && e.code === "file_too_large" && /build\/out\.pck \(101 MB\)/.test(e.message) && !/[A-Z]:[\\/]/.test(e.message)); assert.equal(await git(wt.path, "rev-parse", "HEAD"), head); assert.equal(await git(wt.path, "diff", "--cached", "--name-only"), ""); assert.ok(fs.existsSync(path.join(wt.path, "build/out.pck")), "nothing is deleted");
    fs.rmSync(path.join(wt.path, "build/out.pck")); assert.equal((await save()).committed, true);
  });
  test("a reading bee leaves a build in the job's folder: the seal names it, and after it is deleted the job is merged", async (t) => {
    const h = await makeHive({ run: script({ plans: { UI: [T("Edit"), T("Look", { needs: ["Edit"], taskType: "audit", readOnly: true })] }, worker: (o, rec) => { if (rec.task !== "Look") return undefined; huge(o.cwd, "build/out.pck"); return "looked"; } }) }); dropAfter(t, h.dir);
    await h.go(); const job = await settled(h); assert.match(JSON.stringify(h.studio.job(job.id).waxSeal), /build\/out\.pck/); const it = h.spent(job.id).integration; assert.equal(await git(it.path, "log", "--all", "--oneline", "--", "build/out.pck"), ""); fs.rmSync(path.join(it.path, "build/out.pck"));
    await h.studio.sealJob(job.id); assert.equal(await h.show("ui/Edit.txt", it.branch), "Edit");
  });
  /** Git's settings of this PC (they may start the real Git LFS) are left out while such a test runs. */
  const ownFilters = (t) => { for (const [k, v] of [["GIT_CONFIG_GLOBAL", path.join(os.tmpdir(), "rsds-no-such-gitconfig")], ["GIT_CONFIG_NOSYSTEM", "1"]]) { const was = process.env[k]; process.env[k] = v; t.after(() => { if (was === undefined) delete process.env[k]; else process.env[k] = was; }); } };
  test("a Git LFS filter that hands the file on as it is keeps nothing: no way to commit takes it", async (t) => {
    ownFilters(t);
    const h = await makeHive({ run: script() }); dropAfter(t, h.dir); const w = h.worktrees; for (const [k, v] of [["clean", "cat"], ["smudge", "cat"]]) await git(h.dir, "config", `filter.lfs.${k}`, v); await commit(h, { ".gitattributes": "*.pck filter=lfs -text\n" }); const head = () => git(h.dir, "rev-parse", "HEAD"); const was = await head(); const tooBig = (e) => e.status === 409 && ["file_too_large", "file_locked"].includes(e.code) && /build\/out\.pck/.test(e.message);
    huge(h.dir, "build/out.pck"); const list = await listUncommitted(h.dir); await assert.rejects(saveTicked(h.dir, { paths: ["build/out.pck"], fingerprint: list.fingerprint }), tooBig, "the file card"); await assert.rejects(gitCommit(h.dir, { message: "x", stageAll: true }), tooBig, "the Git panel"); assert.equal(await head(), was); await git(h.dir, "reset", "-q"); fs.rmSync(path.join(h.dir, "build"), { recursive: true });
    const wt = await w.create(h.dir, "job-p"); huge(wt.path, "build/out.pck"); await assert.rejects(w.commitSnapshot(h.dir, "job-p", "x", { refuseLarge: true }), tooBig, "the branch of a job"); await assert.rejects(w.merge(h.dir, "job-p", {}), (e) => e.status === 409, "a merge"); assert.equal(await head(), was); assert.equal(await git(h.dir, "log", "--all", "--oneline", "--", "build/out.pck"), "");
  });
  test("a filter that stores half a file or a made-up pointer is no Git LFS either", async (t) => {
    ownFilters(t);
    const h = await makeHive({ run: script() }); dropAfter(t, h.dir); await commit(h, { ".gitattributes": "*.pck filter=lfs -text\n" }); const wt = await h.worktrees.create(h.dir, "job-q"); huge(wt.path, "out.pck"); const save = () => h.worktrees.commitSnapshot(h.dir, "job-q", "x", { refuseLarge: true });
    for (const clean of ["echo not-a-pointer", "head -c 50"]) { await git(h.dir, "config", "filter.lfs.clean", clean); await assert.rejects(save(), (e) => e.code === "file_too_large", clean); }
  });
  test("a real Git LFS file is small in Git, so the branch takes it", { skip: !lfs && "Git LFS is not installed here" }, async (t) => {
    const h = await makeHive({ run: script() }); dropAfter(t, h.dir); for (const [k, v] of [["clean", "git-lfs clean -- %f"], ["smudge", "git-lfs smudge -- %f"], ["process", "git-lfs filter-process"], ["required", "true"]]) await git(h.dir, "config", `filter.lfs.${k}`, v);
    await commit(h, { ".gitattributes": "*.pck filter=lfs diff=lfs merge=lfs -text\n" }); const wt = await h.worktrees.create(h.dir, "job-l"); huge(wt.path, "build/out.pck"); assert.equal((await h.worktrees.commitSnapshot(h.dir, "job-l", "x", { refuseLarge: true })).committed, true); assert.ok(Number(await git(wt.path, "cat-file", "-s", "HEAD:build/out.pck")) < 1000);
  });
});

describe("41 and 43. drawn things only, by file or by HUD folder", { concurrency: 2 }, () => {
  const other = { ...hud, predicateId: "user_approved_greybox", id: "grey", grantedBy: "user_click", ceiling: "MISSING_ASSET", recordedAs: "temporary", expires: ["proof_gate"] }; const ban = (id, literals, exceptions = []) => ({ ...BAN, id, title: id, detector: { ...BAN.detector, literals }, exceptions });
  test("41: only known drawing calls and stand-in words are drawn, whatever the rule is called", () => {
    for (const w of ["draw_rect", "draw_circle(", "draw_colored_polygon", "CreatePrimitive", "Debug.DrawLine", "DrawDebugSphere", "PLACEHOLDER"]) assert.equal(allowsDrawn(ban("NO-PRIMITIVE-ART", [w])), true, w);
    for (const w of ["eval", "http://", "draw_rectangle_secret"]) { assert.equal(allowsDrawn(ban("NO-PRIMITIVE-ART", ["draw_rect", w])), false, w); assert.equal(allowsDrawn(ban("NO-PLACEHOLDER-WORDS", [w])), false, w); } assert.equal(allowsDrawn(ban("NO-PRIMITIVE-ART", [])), true); assert.equal(allowsDrawn(ban("MINE", ["eval"], [hud])), true, "its own exception still counts");
  });
  test("41: an exception for HUD folders lifts no ban of another word", async () => {
    const dir = await makeRepo(); write(dir, "ui/a.gd", "draw_rect(x)\neval(y)\n"); const grants = [{ ruleId: "MTH-05", predicateId: "registered_vector_or_hud", scope: { paths: ["ui/**"] } }]; const contract = canonicalContract({ ...CONTRACT, rules: [ban("NO-PRIMITIVE-ART", ["draw_rect"]), ban("NO-PLACEHOLDER-WORDS", ["eval"])] });
    assert.deepEqual(runDetectors({ contract, root: dir, files: ["ui/a.gd"], grants }).hits.map((x) => x.ruleId), ["NO-PLACEHOLDER-WORDS"]);
  });
  test("43: one click allows a HUD folder, the server fills in the rules, the contract stays, and it can be taken back", async () => {
    const h = await makeHive({ run: script() }); const rules = [ban("NO-PRIMITIVE-ART", ["draw_rect"], [other]), ban("NO-EVAL", ["eval"], [other])]; const gate = await openGate(h, { ...CONTRACT, rules }); await commit(h, { "game/scripts/ui/bar.gd": "draw_rect(x)\n", "game/scripts/level_status_hud.gd": "draw_rect(x)\n", "game/scripts/ui/e.gd": "eval(x)\n" });
    const files = ["game/scripts/ui/bar.gd", "game/scripts/level_status_hud.gd", "game/scripts/ui/e.gd"]; gate.noteDebt(h.pid, gate.checkFiles(h.pid, h.dir, files).hits, { checked: files }); assert.equal(debtOf(gate, h).length, 3); const call = apiOf(h); const post = (action, body) => call("POST", `/api/projects/${h.pid}/production-gate/${action}`, body); const { revision } = gate.status(h.pid); const ask = { predicateId: "registered_vector_or_hud", paths: ["game/scripts/ui/**"], revision };
    const r = await post("grant-exception", ask); assert.equal(r.status, 200, JSON.stringify(r)); const g = gate.evaluateGrants(h.pid).find((x) => x.id === (r.json.grantId ?? r.json.result?.grantId)); assert.deepEqual([g.evidence.rules, g.grantedBy, g.scope.paths], [["NO-PRIMITIVE-ART"], "user_click", ["game/scripts/ui/**"]]); assert.equal(gate.status(h.pid).revision, revision);
    assert.deepEqual(debtOf(gate, h).map((d) => d.file).sort(), ["game/scripts/level_status_hud.gd", "game/scripts/ui/e.gd"]); const again = await post("grant-exception", ask); assert.equal(again.json.grantId, r.json.grantId, "a second click makes no copy");
    assert.equal((await post("grant-exception", { ...ask, revision: revision + 1 })).status, 409); assert.equal((await post("grant-exception", { ...ask, rules: ["NO-EVAL"] })).status, 400); assert.equal((await post("grant-exception", { ...ask, paths: ["**"] })).status, 400); assert.throws(() => gate.allowHudFolders({ projectId: h.pid, paths: ["game/ui/**"] }), (e) => e.status === 403);
    assert.equal((await post("revoke-exception", { grantId: g.id })).status, 200); assert.equal(gate.checkFiles(h.pid, h.dir, ["game/scripts/ui/bar.gd"]).hits.length, 1);
  });
  test("43: without a rule about drawn things there is nothing to allow", async () => {
    const h = await makeHive({ run: script() }); const gate = await openGate(h, { ...CONTRACT, rules: [ban("NO-EVAL", ["eval"], [other])] }); const r = await apiOf(h)("POST", `/api/projects/${h.pid}/production-gate/grant-exception`, { predicateId: "registered_vector_or_hud", paths: ["ui/**"] }); assert.equal(r.status, 409); assert.equal(gate.evaluateGrants(h.pid).filter((g) => g.grantedBy === "user_click").length, 0);
  });
});

describe("44 and 46. words the player sees, and words in a comment", { concurrency: 4 }, () => {
  const words = { pillars: [PILLAR], obligations: [], rules: [{ id: "NO-PLACEHOLDER-WORDS", title: "No stand-ins", type: "ban", enforcedBy: "detector", detector: { id: "placeholder_wording_scan", globs: ["**"], tier: "block" }, exceptions: [] }] };
  /** Every line with a finding. A file has one finding per rule, the first one, so that line's word is taken out and the file read again. */
  const lines = async (contract, file, text) => {
    const dir = await makeRepo(); const rows = text.split("\n"); const out = [];
    for (;;) { write(dir, file, rows.join("\n")); const [hit] = runDetectors({ contract: canonicalContract(contract), root: dir, files: [file] }).hits; if (!hit) return out; assert.ok(!out.includes(hit.line)); out.push(hit.line); rows[hit.line - 1] = rows[hit.line - 1].replace(/FOOD|draw_rect/g, "fine"); }
  };
  test("44: a label by assignment, by a setter, in a scene, on a page, and in a call over several lines", async () => {
    const W = '"FOOD"'; const gd = [`$Label.text = ${W}`, `label.set_text(${W})`, `box.append_text(${W})`, `if label.text == ${W}: pass`, `var kind = names[${W}]`, "draw_string(font, pos,", `\t${W},`, "\tcolor)", `var after = ${W}`, `label.text = "a" # ${W}`]; assert.deepEqual(await lines(words, "ui/a.gd", gd.join("\n")), [1, 2, 3, 7]);
    assert.deepEqual(await lines(words, "ui/a.tscn", `[node name="L" type="Label"]\ntext = ${W}\nmetadata/x = ${W}\n`), [2]); assert.deepEqual(await lines(words, "ui/a.js", `el.textContent = ${W};\nel.innerText = ${W};\nif (el.textContent === ${W}) go();\n`), [1, 2]);
  });
  test("44: a call inside the text does not end it", async () => {
    const W = '"FOOD"'; assert.deepEqual(await lines(words, "ui/a.gd", [`label.text = str(hp) + ${W}`, `label.text = tr("a", f(b)) + (" " + ${W})`, `label.set_text(str(hp) + ${W})`, `go(label.text, str(a)); kind = ${W}`, `if ok(label.text): kind = ${W}`].join("\n")), [1, 2, 3]);
  });
  test("46: code behind a comment in the same line counts", async () => {
    const make = { ...CONTRACT, rules: [{ ...BAN, detector: { ...BAN.detector, literals: ["CreatePrimitive"] } }] }; const dir = await makeRepo(); const line = "/* UI */ GameObject.CreatePrimitive(PrimitiveType.Cube);"; const look = (text, more = {}) => { write(dir, "ui/A.cs", text); return runDetectors({ contract: canonicalContract(make), root: dir, files: ["ui/A.cs"], ...more }).hits.map((x) => x.line); };
    assert.deepEqual(look(`go();\n${line}\n`), [2]); assert.deepEqual(look("/* GameObject.CreatePrimitive(PrimitiveType.Cube); */\n// CreatePrimitive\n/* a\n * CreatePrimitive\n */ go();\n"), []); assert.deepEqual(look("/* a\n b */ GameObject.CreatePrimitive(x);\n"), [2]);
    assert.deepEqual(look(`added();\n${line}\n`, { readBefore: () => `${line}\n` }), [], "known by its whole line"); assert.deepEqual(look(`${line}\n`, { readBefore: () => `${line.replace("UI", "HUD")}\n` }), [1]); assert.deepEqual(await lines(words, "ui/a.js", '/* a */ el.textContent = "FOOD";\n'), [1]);
  });
  test("46: a word behind a comment sign does not count, a comment sign inside quotes hides nothing", async () => {
    assert.deepEqual(await lines(CONTRACT, "ui/a.gd", 'go() # draw_rect(x)\nvar c = "#fff"; draw_rect(c)\nvar d = \'#\' ; go() # draw_rect\n'), [2]); assert.deepEqual(await lines(CONTRACT, "ui/a.js", 'go(); // draw_rect(x)\nconst u = "http://x"; draw_rect(u);\n/* draw_rect\n draw_rect */ go();\nconst t = `//`; draw_rect(t);\n'), [2, 5]);
    assert.deepEqual(await lines(CONTRACT, "ui/b.js", "/* never closed\ndraw_rect(x)\n"), [2], "in doubt the word counts"); assert.deepEqual(await lines(CONTRACT, "ui/c.lua", "go() -- draw_rect\ndraw_rect(x)\n"), [2]);
  });
  test("46: a finding is still known by its whole line, so what was old before this version stays old", async () => {
    const dir = await makeRepo(); write(dir, "ui/a.gd", "added()\ndraw_rect(x) # bar\n"); const look = (before) => runDetectors({ contract: canonicalContract(CONTRACT), root: dir, files: ["ui/a.gd"], readBefore: () => before }).hits.length;
    assert.equal(look("draw_rect(x) # bar\n"), 0); assert.equal(look("draw_rect(x)\n"), 1, "the comment is part of the line");
  });
});

describe("47 to 50 and 52. reports, words and paths", { concurrency: 2 }, () => {
  const size = (s) => Buffer.byteLength(s, "utf8"); const wide = "\u4e16".repeat(4000);
  test("47: only notices that are in the prompt count as read", async () => {
    const seen = []; fitNotes(["old ".repeat(30), "new"], { room: 80, onShown: (l) => seen.push(l) }); fitNotes(["a"], { onShown: (l) => seen.push(l) }); assert.equal(seen.length, 2); assert.deepEqual(seen, [["new"], ["a"]]);
    const N = 45; let asked = false; const paths = Array.from({ length: N }, (_, i) => `core/${i}*.txt`); const h = await makeHive({ run: script({ to: ["UI", "Core"], over: { plan: (_o, rec) => `${json("DEPT_DISPATCH", { tasks: [T(`Improve ${rec.dept}`)] })}\n\n${asked ? "" : ((asked = true), json("SHARED_FILE_REQUEST", { paths, task: "All" }))}` } }) });
    await h.go(); const job = await h.finish(); const prompt = h.of("queen_review").at(-1).o.prompt; const open = h.spent(job.id).told || []; for (const x of open.filter((y) => y.queen)) assert.ok(prompt.includes(x.note.slice(0, 60)), x.note); for (const x of open.filter((y) => !y.queen)) assert.equal(prompt.includes(x.note), false, x.note);
  });
  test("47: the notes never take more than their room: nothing at all without any", () => {
    for (const room of [0, -5]) { const seen = []; assert.equal(fitNotes(["a", "b"], { room, onShown: (l) => seen.push(...l) }), ""); assert.deepEqual(seen, [], "nothing was shown, so nothing counts as read"); }
    for (let room = 1; room < 120; room += 7) assert.ok(size(fitNotes(["old ".repeat(30), "b"], { room })) <= room, String(room)); assert.match(fitNotes(["old ".repeat(30), "old ".repeat(30)], { room: 60 }), /2 older notes are not shown/);
  });
  test("48: a hard cap, and one line with name and status per department", () => {
    const items = Array.from({ length: 12 }, (_, i) => ({ name: `Dept ${i}`, status: i ? "done" : "failed", head: `### Dept ${i} (d${i}): done`, body: wide, end: "" })); for (const room of [0, 10, 200, 420, 900, 5000, 40_000]) assert.ok(size(fitReports(items, { room })) <= room, String(room));
    const t = fitReports(items, { room: 420 }); for (const x of items) assert.ok(t.includes(`- ${x.name}: ${x.status}`), x.name); assert.equal(fitReports(items, { room: 0 }), ""); assert.ok(size(reportLines(items)) < 420);
  });
  test("49: a sign of two halves is never cut in the middle", async () => {
    const face = "\u{1F41D}"; for (const f of ["studio", "stuck_loop", "council", "blind_review", "tool_denied", "parallel_qa", "live_test", "fresh_start"]) { const src = fs.readFileSync(new URL(`../server/${f}.mjs`, import.meta.url), "utf8"); const m = /^const oneLine = (.+);$/m.exec(src.replace(/\r/g, "")); const oneLine = Function(`return ${m[1]}`)(); for (const n of [4, 5, 6, 7]) assert.ok(oneLine(face.repeat(9), n).isWellFormed(), `${f} ${n}`); assert.equal(oneLine("abcdef", 4), "abc\u2026"); }
  });
  test("50: no full path of the Windows account leaves in a message", () => {
    const at = (...parts) => ["C:", "Users", ...parts].join("\\"); const home = os.homedir(); const p = path.join(home, "AppData", "Local", "x y", "a.gd"); for (const s of [`EPERM: not permitted, open '${p}'`, `EBUSY: "${p.replace(/\\/g, "/")}" is busy`, `read ${p} failed`, `open '${at("Some Body", "a b", "c.gd")}'`, `at ${at("Someone", "x.gd")}:1`, `read ${at("Some Other Body", "x.gd")} failed`, `read ${at("Some Body", "b", "x.gd").replace(/\\/g, "/")} failed`]) { const t = withoutPaths(s); assert.doesNotMatch(t, /Users[\\/]|Some/i, t); assert.match(t, /\.gd/); assert.equal(t.toLowerCase().includes(home.toLowerCase()), false); }
    assert.equal(withoutPaths(`read ${at("Some Other Body", "a", "x.gd")} failed`), "read <home>\\a\\x.gd failed"); assert.equal(withoutPaths(`the folder ${at("Someone")} is full`), "the folder <home> is full");
    const game = ["D:", "Games", "My Game"].join("\\"); assert.equal(withoutPaths(`open '${game}\\ui\\a.gd'`, game), "open '<project>\\ui\\a.gd'"); assert.equal(withoutPaths("ui/a.gd: line 3"), "ui/a.gd: line 3");
  });
  test("52: a plan file in the main Antigravity folder is fine; an extra folder, a protected folder and a link out are not", (t) => {
    const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "rs-home-"))); t.after(() => fs.rmSync(home, { recursive: true, force: true })); const real = os.homedir; os.homedir = () => home; syncBuiltinESMExports(); t.after(() => { os.homedir = real; syncBuiltinESMExports(); });
    const at = (...p) => path.join(home, ".gemini", "antigravity", "scratch", ...p); for (const f of [at("game", "planned.md"), at("game", "docs", "planned.md"), at("game", ".ssh", "planned.md"), at("other", "planned.md"), path.join(home, ".gemini", "planned.md")]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, "- [ ] a\n"); }
    const plan = (f, roots, main) => StateStore.prototype.normalizePlannedPath.call({ dataDir: path.join(home, "data") }, f, roots, { main }); const main = at("game"); assert.equal(plan(at("game", "planned.md"), [main], main), at("game", "planned.md")); assert.equal(plan(at("game", "docs", "planned.md"), [main], main), at("game", "docs", "planned.md"));
    const no = (f, roots, m = main) => assert.throws(() => plan(f, roots, m), (e) => e.status === 400, f); no(at("other", "planned.md"), [main, at("other")]); no(at("game", ".ssh", "planned.md"), [main]); no(path.join(home, ".gemini", "planned.md"), [path.join(home, ".gemini")], path.join(home, ".gemini")); no(at("game", "planned.md"), [main], null);
    fs.symlinkSync(at("other"), at("game", "link"), "junction"); no(at("game", "link", "planned.md"), [main]); no(at("game", "link", "planned.md"), [main, at("other")]);
  });
});
