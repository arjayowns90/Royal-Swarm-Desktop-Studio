// v1.3.0 phase 2 (MTH-02, MTH-04, MTH-15, HST-32, ACT-01): the four locked contract files, documents the user approves, retired art, the art
// checklist, the question before a merge that deletes checklist pictures, and the Queen's card. Offline: fake CLIs, real Git, real SQLite.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";

import { APP_INDEX_TEXT, appActionEntry, cleanAppActions, createAppActions } from "../server/app_actions.mjs";
import { CHECKLIST_CODE, checklistAnswer, previewDeleted, syncDeleted } from "../server/checklist_sync.mjs";
import { applyMethodUpgrade, artChecklistOf, auditProjectMethods, planArtChecklist, planArtWish, registerMethodsUpgradeRoutes } from "../server/methods_upgrade.mjs";
import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { EXPORT_FILES, MAX_RETIRED_ART, SERVER_CONTRACT_FILES, canonicalContract, hashContract, isProductionDoc, isServerContractFile, renderExports, serializeContract, validateContract } from "../server/methods.mjs";
import { startServer } from "../server/index.mjs";
import { productionGateOf } from "../server/production_gate.mjs";
import * as realRunners from "../server/runners.mjs";
import { StateStore } from "../server/state_store.mjs";
import { MAX_SHARED_FILES, parseQueenDispatch } from "../server/studio.mjs";
import { coveredByGrant } from "../server/studio_ownership.mjs";
import { appActionCardHtml } from "../web/app_action_card.js";
import { checklistDialogHtml, checklistResult } from "../web/checklist_dialog.js";
import { studioSetupHtml } from "../web/studio_setup.js";
import { closeAll, git, has, json, makeHive, makeRepo, script, until, write } from "./v2120_studio_rig.mjs";

const stores = [];
after(async () => { for (const s of stores) { try { s.close?.(); } catch { /* already closed */ } } await closeAll(); });

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
/** A small picture with real content; n makes each one different. */
function art(n = 0, w = 64, h = 36) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(x >= 4 + n * 6 && x < 16 + n * 6 && y > 10 && y < 26 ? [230, 170, 40] : [20 + y, 30 + x, 60], y * (w * 3 + 1) + 1 + x * 3);
  const chunk = (type, data) => { const b = Buffer.concat([Buffer.from(type, "latin1"), data]); let c = 0xffffffff; for (const v of b) c = CRC[(c ^ v) & 255] ^ (c >>> 8); const out = Buffer.alloc(b.length + 8); out.writeUInt32BE(data.length, 0); b.copy(out, 4); out.writeUInt32BE((c ^ 0xffffffff) >>> 0, b.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const ART = ["art/a.png", "art/b.png", "art/c.png"];
const HUD = { id: "NO-STANDIN", title: "No stand-ins", type: "ban", enforcedBy: "critic", exceptions: [{ id: "hud", predicateId: "registered_vector_or_hud", grantedBy: "user_click", scope: { paths: ["ui/hud/**"] }, expires: ["contract_change"], requiresInstead: "Look at it", ceiling: "PASS", recordedAs: "waived" }] };
const LIST = (files = ART, over = {}) => ({ id: "existing_art_assets", pillarId: "world", state: "final", required: true, files, ...over });
const PILLAR = (id = "world") => ({ id, title: `${id} art`, methodId: "sprites", candidates: [{ id: "sprites", title: "Painted sprites" }, { id: "meshes", title: "3D meshes" }], observables: [{ id: "real", text: "Real painted art", level: "must" }], visual: false });
const DRAFT = (over = {}) => ({ pillars: [PILLAR()], obligations: [LIST()], rules: [HUD], ...over });
function approve(gate, pid, draft = DRAFT()) { const d = gate.saveDraft({ projectId: pid, contract: draft }); return gate.approve({ projectId: pid, revision: d.revision, contractHash: d.contractHash, userInitiated: true }); }
/** A game that shows its pictures. */
function paint(dir, files = ART) { files.forEach((f, i) => write(dir, f, art(i))); write(dir, "game.js", files.map((f) => `draw("${f}");`).join("\n")); }
async function rig(draft = DRAFT(), files = ART) {
  const dir = await makeRepo(); paint(dir, files); await git(dir, "add", "-A"); await git(dir, "commit", "-q", "-m", "art");
  const dataDir = path.join(path.dirname(dir), `store-${path.basename(dir)}`); fs.mkdirSync(dataDir);
  const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" }); stores.push(store);
  const pid = store.addProject({ name: "Demo", path: dir }).id; const gate = productionGateOf(store); if (draft) approve(gate, pid, draft);
  const now = () => { const s = gate.status(pid); return { contract: s.contract, revision: s.revision, contractHash: s.contractHash, pillar: s.pillars[0], list: artChecklistOf(s.contract) }; };
  const amend = (wish, over = {}) => { const s = now(); return gate.amendChecklist({ projectId: pid, contract: planArtWish({ projectDir: dir, contract: s.contract, wish }).contract, expectedRevision: s.revision, expectedContractHash: s.contractHash, userInitiated: true, ...over }); };
  return { dir, dataDir, store, pid, gate, now, amend };
}
/** The rig asks about every file that is not in Git; the real app knows its own exports. */
const saveExports = async (dir) => { await git(dir, "add", "docs"); await git(dir, "commit", "-q", "-m", "exports"); };
const code = (c) => (e) => { assert.equal(e.code, c, e.message); return true; };

// ==================================================================================================== the four locked files
describe("four files of docs/production belong to the server, the rest to the project (MTH-02)", { concurrency: 3 }, () => { // every test has folders of its own
  test("one answer for every way to write the path", async () => {
    const dir = await makeRepo();
    for (const f of SERVER_CONTRACT_FILES) {
      write(dir, f, "{}"); const name = f.split("/").at(-1);
      for (const x of [f, f.toUpperCase(), f.replaceAll("/", "\\"), `./${f}`, `${f}.`, `${f} `, `${f}::$DATA`, `${f}:x`, `docs//production/${name}`, `docs/production/../production/${name}`, `docs/production./${name}`]) { assert.equal(isServerContractFile(x), true, x); assert.equal(isServerContractFile(x, dir), true, x); }
      assert.equal(isServerContractFile(path.join(dir, f), dir), true);
    }
    for (const x of ["docs/production/plan.md", "docs/production/notes.txt", "docs/methods.json", "docs/production/sub/methods.json", "docs/production", "", null, 7]) assert.equal(isServerContractFile(x, dir), false, String(x));
  });
  test("a link to the folder and a second name of the file are found as well", async () => {
    const dir = await makeRepo(); write(dir, EXPORT_FILES.methods, "{}"); write(dir, "docs/production/plan.md", "x");
    fs.symlinkSync(path.join(dir, "docs/production"), path.join(dir, "alias"), "junction"); fs.linkSync(path.join(dir, EXPORT_FILES.methods), path.join(dir, "copy.json"));
    assert.equal(isServerContractFile("alias/methods.json", dir), true); assert.equal(isServerContractFile("alias/assets.json", dir), true, "also before it exists"); assert.equal(isServerContractFile("copy.json", dir), true);
    assert.equal(isServerContractFile("alias/plan.md", dir), false);
  });
  test("a path that leaves the project and comes back, and a network path, name the same four files", async () => {
    const dir = await makeRepo(); const name = path.basename(dir); for (const f of SERVER_CONTRACT_FILES) write(dir, f, "{}"); write(dir, "docs/production/plan.md", "x");
    for (const f of SERVER_CONTRACT_FILES) for (const x of [`../${name}/${f}`, `..\\${name}\\${f.replaceAll("/", "\\")}`, `docs/../../${name}/${f}`, `./../${name.toUpperCase()}/${f}`]) assert.equal(isServerContractFile(x, dir), true, x);
    for (const x of [`../other/${EXPORT_FILES.methods}`, `../${EXPORT_FILES.methods}`, `../${name}/docs/production/plan.md`, `../../${EXPORT_FILES.methods}`]) { assert.equal(isServerContractFile(x, dir), false, x); assert.equal(isServerContractFile(x), false, x); }
    // without a folder the end of a full path decides, on a network share as well
    for (const x of ["\\\\server\\share\\MyGame\\docs\\production\\methods.json", "\\\\?\\UNC\\server\\share\\MyGame\\docs\\production\\METHODS.json", "//server/share/MyGame/docs/production/assets.json", "\\\\?\\C:\\MyGame\\docs\\production\\methods.json"]) assert.equal(isServerContractFile(x), true, x);
    assert.equal(isServerContractFile("\\\\server\\share\\MyGame\\docs\\production\\plan.md"), false);
    if (process.platform === "win32") { // a root on a share keeps its server and share: the same words on a drive are another file
      const root = "\\\\server.invalid\\share\\MyGame"; const real = fs.realpathSync.native; fs.realpathSync.native = (p, ...r) => { if (/^[\\/]{2}/.test(String(p))) throw Object.assign(new Error("offline"), { code: "ENOENT" }); return real(p, ...r); }; const stat = fs.statSync; fs.statSync = (p, ...r) => { if (/^[\\/]{2}/.test(String(p))) throw Object.assign(new Error("offline"), { code: "ENOENT" }); return stat(p, ...r); };
      try { for (const x of [`${root}\\docs\\production\\methods.json`, "\\\\?\\UNC\\server.invalid\\share\\MyGame\\docs\\production\\methods.json"]) assert.equal(isServerContractFile(x, root), true, x); assert.equal(isServerContractFile("\\server.invalid\\share\\MyGame\\docs\\production\\methods.json", root), false); } finally { fs.realpathSync.native = real; fs.statSync = stat; }
    }
  });
  test("layers 1 and 2: the detector refuses the four, and a plain document is neither refused nor lost from a repair", async () => {
    const h = await rig(); write(h.dir, "docs/production/plan.md", "# Plan\n"); write(h.dir, "docs/production/METHODS.json", "{}");
    assert.deepEqual(h.gate.checkFiles(h.pid, h.dir, ["docs/production/plan.md"]).hits, []);
    assert.ok(h.gate.checkFiles(h.pid, h.dir, ["docs/production/METHODS.json"]).hits.length);
  });
  for (const seeded of [true, false]) test(`layer 3: merge() and integrate() refuse an edit, a deletion and a rename ${seeded ? "with" : "without"} a seed`, async () => {
    const h = await makeHive({ run: script() }); write(h.dir, "docs/production/plan.md", "plan\n"); const gate = productionGateOf(h.store);
    if (!seeded) for (const f of SERVER_CONTRACT_FILES) write(h.dir, f, `original ${f}\n`);
    await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "documents"); const head = await git(h.dir, "rev-parse", "HEAD");
    if (seeded) approve(gate, h.pid, DRAFT({ obligations: [] }));
    const ownFiles = seeded ? gate.ownFiles(h.pid, h.dir) : []; const wm = seeded ? createWorktreeManager({ dataDir: h.dataDir, productionFiles: () => gate.productionFiles(h.pid), ownFiles: () => ownFiles }) : h.worktrees;
    const into = await wm.create(h.dir, "target"); let n = 0;
    const acts = { edit: (p) => write(p, EXPORT_FILES.methods, "mine\n"), delete: (p) => fs.unlinkSync(path.join(p, EXPORT_FILES.assets)), rename: (p) => fs.renameSync(path.join(p, EXPORT_FILES.readme), path.join(p, "docs/production/other.md")), baseline: (p) => write(p, "docs/production/baseline.json", "mine\n") };
    for (const [what, act] of Object.entries(acts)) {
      const id = `bee_${seeded ? "s" : "n"}${++n}`; const w = await wm.create(h.dir, id); act(w.path); await wm.commitSnapshot(h.dir, id, { message: what });
      await assert.rejects(wm.integrate({ root: h.dir, fromBranch: w.branch, intoBranch: into.branch }), (e) => { assert.equal(e.code, "production_docs_changed", `${what}: ${e.message}`); return e.status === 409; });
      await assert.rejects(wm.merge(h.dir, id, { ownFiles }), code("production_docs_changed"));
    }
    assert.equal(await git(h.dir, "rev-parse", "HEAD"), head);
    const ok = await wm.create(h.dir, "bee_ok"); write(ok.path, "docs/production/plan.md", "better plan\n"); await wm.commitSnapshot(h.dir, "bee_ok", { message: "doc" });
    assert.equal((await wm.integrate({ root: h.dir, fromBranch: ok.branch, intoBranch: into.branch })).merged, true); assert.equal((await wm.merge(h.dir, "bee_ok", { ownFiles })).merged, true);
    assert.equal(fs.readFileSync(path.join(h.dir, "docs/production/plan.md"), "utf8").trim(), "better plan");
  });
  test("layer 4: no grant ever covers the four, not even the folder around them", () => {
    for (const grant of ["docs", "docs/production", EXPORT_FILES.methods]) assert.equal(coveredByGrant(EXPORT_FILES.methods, [grant], { depts: [], sharedPaths: [] }), false, grant);
  });
  test("a closed gate lets exactly the approved .md and .txt documents through", async () => {
    const h = await rig(); const ask = (docs, paths = docs) => h.gate.admit({ projectId: h.pid, kind: "studio_task", docs, paths });
    const ok = ask(["docs/production/plan.md", "docs/production/sub/notes.txt"]); assert.equal(ok.ok, true); assert.equal(ok.mode, "docs");
    for (const [docs, paths] of [[["docs/production/PRODUCTION_METHODS.md"]], [["docs/production/production_methods.MD"]], [["docs/production/data.json"]], [["docs/plan.md"]], [["docs/production/*.md"]], [["docs/production/../../core/x.md"]], [["docs/production/plan.md"], ["docs/production/other.md"]], [["docs/production/plan.md"], [""]], [["docs/production/plan.md"], []], [["docs/production/plan.md", "core/calc.txt"]]])
      assert.equal(ask(docs, paths).ok, false, JSON.stringify([docs, paths]));
    assert.equal(isProductionDoc("docs/production/plan.md", h.dir), true);
    write(h.dir, EXPORT_FILES.methods, "{}"); assert.equal(ask(["docs/production/plan.md"]).ok, false, "an edited contract stops documents too");
  });
});

// ==================================================================================================== sharedFiles
describe("files outside the departments need the user's click (HST-32)", { concurrency: 3 }, () => {
  const WISH = (files) => ({ dept: "UI", brief: "Update the plan", sharedFiles: files });
  test("the dispatch keeps the wish, and the check refuses what may not be asked for", async () => {
    assert.match(JSON.stringify(parseQueenDispatch(json("DEPT_DISPATCH", { departments: [WISH(["docs/a.md"])] }))), /"sharedFiles":\["docs\/a\.md"\]/);
    const h = await makeHive({ run: script() }); const project = h.store.getProject(h.pid); const look = (files, more = []) => h.studio.checkShared(project, [{ needs: [], ...WISH(files) }, ...more]);
    assert.deepEqual(look(["docs/a.md", "docs\\a.md"]).files, ["docs/a.md"]); assert.equal(look(Array.from({ length: MAX_SHARED_FILES }, (_, i) => `docs/${i}.md`)).ok, true);
    for (const bad of [Array.from({ length: MAX_SHARED_FILES + 1 }, (_, i) => `docs/${i}.md`), ["docs/*.md"], ["docs/"], ["../x.md"], ["core/calc.txt"], ["ui/view.txt"], [".git/config"], ...SERVER_CONTRACT_FILES.map((f) => [f.toUpperCase()])]) assert.equal(look(bad).ok, false, bad[0]);
    assert.equal(look(["docs/a.md"], [{ dept: "UI", brief: "Own work", needs: [] }]).ok, false, "never mixed with its own work");
    assert.equal(h.studio.start({ threadId: h.tid, project, entries: [{ needs: [], ...WISH(["docs/a.md"]) }], directiveText: "x" }).code, "shared_approval_needed");
  });
  for (const mode of ["turbo", "review"]) test(`${mode}: one card names the files, nothing starts before the click, and only these files are written`, async () => {
    const h = await makeHive({ run: script({ to: [WISH(["docs/production/plan.md"])], worker: (o) => { write(o.cwd, "docs/production/plan.md", "new plan\n"); return "done"; } }) });
    approve(productionGateOf(h.store), h.pid, { ...DRAFT(), obligations: [] }); await saveExports(h.dir); h.store.updateThread(h.tid, { permissionMode: mode }); await h.orch.handleMessage(h.tid, "go");
    assert.equal(h.studio.jobs(h.pid).length, 0); assert.match(h.store.getThread(h.tid).pendingApproval.summary, /no others:\n- docs\/production\/plan\.md/);
    await h.orch.decide(h.tid, "approve", h.store.getThread(h.tid).pendingApproval.id);
    const j = await h.finish(); assert.equal(j.status, "ready"); assert.equal(h.spent().gate?.mode, "docs"); assert.deepEqual(h.spent().sharedFiles, ["docs/production/plan.md"]);
    const it = h.spent().integration; assert.equal(await h.show("docs/production/plan.md", it.branch), "new plan"); assert.equal(h.of("worker").length, 1);
  });
  test("the Queen and Studio Setup explain it", async () => {
    const h = await makeHive({ run: script() }); await h.go(); const q = h.of("queen")[0].o; const text = `${q.prompt}\n${q.systemPrompt || ""}`;
    for (const w of ["sharedFiles", "methods.json", "assets.json", "PRODUCTION_METHODS.md", "baseline.json"]) assert.ok(text.includes(w), w);
    const ui = fs.readFileSync(new URL("../web/studio_setup.js", import.meta.url), "utf8"); for (const w of ["methods.json", "assets.json", "PRODUCTION_METHODS.md", "baseline.json"]) assert.ok(ui.includes(w), w); assert.equal(typeof studioSetupHtml, "function");
    await h.finish();
  });
});

// ==================================================================================================== retired art
describe("retired art is part of the contract (MTH-15)", () => {
  const say = (over) => validateContract(canonicalContract(DRAFT(over)));
  test("without retired art nothing changes, byte for byte", () => {
    const plain = canonicalContract(DRAFT());
    for (const empty of [[], null, undefined]) { const c = canonicalContract(DRAFT({ retiredArt: empty })); assert.ok(!("retiredArt" in c)); assert.equal(serializeContract(c), serializeContract(plain)); assert.equal(hashContract(c), hashContract(plain)); assert.deepEqual(renderExports(c), renderExports(plain)); }
    assert.doesNotMatch(JSON.stringify(renderExports(plain)), /retired/i);
  });
  test("it is sorted, holds each path once, and has limits", () => {
    assert.deepEqual(canonicalContract(DRAFT({ retiredArt: ["old\\z.png", "art/old/", "ART/OLD", "old/z.png"] })).retiredArt.map((f) => f.toLowerCase()), ["art/old", "old/z.png"]);
    assert.equal(say({ retiredArt: Array.from({ length: MAX_RETIRED_ART }, (_, i) => `old/${i}.png`) }).ok, true);
    for (const bad of [Array.from({ length: MAX_RETIRED_ART + 1 }, (_, i) => `old/${i}.png`), ["**"], ["*"], ["*/x.png"], ["../x.png"], "old", ["art/a.png"], ["art"], ["art/*.png"]]) assert.equal(say({ retiredArt: bad }).ok, false, JSON.stringify(bad).slice(0, 60));
  });
  test("a proposal leaves retired art out before its limits, and a repair keeps good files and never brings retired ones back", async () => {
    const G = (n) => `game/art/${n}.png`; const h = await rig(DRAFT({ obligations: [LIST([G("b"), G("gone")])], retiredArt: [G("a")] }), [G("a"), G("b"), G("c")]);
    write(h.dir, "game/project.godot", "config_version=5\n"); write(h.dir, "game/main.gd", ["a", "b", "c"].map((n) => `var ${n} = load("res://art/${n}.png")`).join("\n"));
    const a = await auditProjectMethods({ projectDir: h.dir, projectId: h.pid, db: h.store, store: h.store });
    assert.deepEqual(a.checklist, { files: [G("b"), G("gone")], retired: [G("a")], missing: [G("gone")] });
    const files = artChecklistOf(a.repair.contract).files; assert.deepEqual(files, [G("b"), G("c")]); assert.deepEqual(a.repair.contract.retiredArt, [G("a")]); assert.match(a.repair.changes.join("\n"), /art\/gone\.png/); assert.equal(a.repair.checklistOnly, true);
    assert.deepEqual(artChecklistOf(a.proposedContract), { files: [G("b"), G("c")], retired: [G("a")] });
  });
  test("the last picture of a project, once retired, is never asked for again, and stays retired", async () => {
    for (const gone of [false, true]) {
      const h = await rig(DRAFT({ obligations: [LIST(["assets/hero.png"])] }), ["assets/hero.png"]); h.amend({ retire: ["assets/hero.png"] }); if (gone) fs.unlinkSync(path.join(h.dir, "assets/hero.png"));
      const look = (askModel = null) => auditProjectMethods({ projectDir: h.dir, projectId: h.pid, db: h.store, store: h.store, askModel }); const asks = (c) => c.obligations.flatMap((o) => o.files);
      const a = await look(); assert.deepEqual(asks(a.proposedContract), []); assert.deepEqual(a.proposedContract.retiredArt, ["assets/hero.png"]);
      for (const forget of [({ proposedContract: { retiredArt: _r, ...c } }) => ({ ...c, obligations: [{ id: "hero_art_asset", pillarId: c.pillars[0].id, state: "missing", required: true, files: ["assets/hero.png"] }] }), ({ proposedContract: { retiredArt: _r, ...c } }) => c]) {
        const m = await look(async (o) => forget(o)); assert.deepEqual(asks(m.proposedContract), [], "a model's own version does not bring it back either"); assert.deepEqual(m.proposedContract.retiredArt, ["assets/hero.png"]);
      }
      const { retiredArt: _r, ...without } = a.proposedContract; const s = h.now(); // an upgrade that left it out keeps it: only Bring Back takes an entry off
      await applyMethodUpgrade({ projectDir: h.dir, projectId: h.pid, db: h.store, store: h.store, proposedContract: without, approvedBy: "user_click", expectedRevision: s.revision, expectedContractHash: s.contractHash });
      assert.deepEqual(h.now().list, { files: [], retired: ["assets/hero.png"] });
    }
  });
  test("retiring everything fills the list again with what the game uses, or drops it", async () => {
    const h = await rig(DRAFT({ obligations: [LIST(["art/a.png"])] })); const { contract } = h.now();
    const p = planArtWish({ projectDir: h.dir, contract, wish: { retire: ["art/a.png"] } }); assert.equal(p.outcome, "refilled"); assert.deepEqual(p.value, { files: ["art/b.png", "art/c.png"], retired: ["art/a.png"] }); assert.equal(p.contract.obligations[0].pillarId, "world");
    const q = planArtWish({ projectDir: h.dir, contract, wish: { retire: ["art"] } }); assert.equal(q.outcome, "dropped"); assert.deepEqual(q.value, { files: [], retired: ["art"] }); assert.deepEqual(q.covers, ["art/b.png", "art/c.png"]);
    assert.deepEqual(planArtWish({ projectDir: h.dir, contract, wish: { retire: ["art/b"] } }).value.retired, ["art/b*"]);
    for (const bad of [{ retire: ["nothing/here"] }, { bring_back: ["art/a.png"] }, { remove: ["art/b.png"] }, { retire: ["**"] }, {}, null, { files: [], retire: [] }, { files: ["core/calc.txt"] }, { other: 1 }]) assert.throws(() => planArtWish({ projectDir: h.dir, contract, wish: bad }), /./, JSON.stringify(bad));
    assert.deepEqual(planArtWish({ projectDir: h.dir, contract: p.contract, wish: p.value }).value, p.value, "the same value makes the same contract");
    // pictures the game does not use are listed, not required: the whole list, given back in, makes exactly that contract
    write(h.dir, "game.js", 'draw("art/a.png");\n'); const loose = planArtWish({ projectDir: h.dir, contract, wish: { retire: ["art/a.png"] } }); assert.equal(loose.contract.obligations[0].required, false);
    for (const wish of [loose.value, loose.state]) assert.equal(serializeContract(planArtWish({ projectDir: h.dir, contract, wish }).contract), serializeContract(loose.contract));
    assert.throws(() => planArtWish({ projectDir: h.dir, contract, wish: { ...loose.state, art: { ...loose.state.art, required: true } } }), code("ERR_PLAN_CHANGED"));
  });
});

// ==================================================================================================== amendChecklist
describe("amendChecklist() changes the list and nothing else (MTH-15)", () => {
  test("proofs, used tries and exceptions go along, and the exception can still be taken back", async () => {
    const h = await rig(); const was = h.now();
    h.store.methodStore.countFix(h.pid, "world", "real", was.revision, "IMPLEMENTATION_FIX");
    const g = h.gate.issueGrant({ projectId: h.pid, ruleId: "NO-STANDIN", predicateId: "registered_vector_or_hud", scope: { paths: ["ui/hud/**"] }, userInitiated: true }); const revoked = h.gate.issueGrant({ projectId: h.pid, ruleId: "NO-STANDIN", predicateId: "registered_vector_or_hud", scope: { paths: ["ui/old/**"] }, userInitiated: true }); h.gate.revokeGrant(revoked.id, { userInitiated: true });
    const rows = () => h.store.db.prepare("SELECT revision, focused_fixes AS n FROM method_attempts WHERE project_id = ? AND observable_id <> ''").all(h.pid).map((r) => [r.revision, r.n]); const before = rows(); assert.ok(before.some(([, n]) => n > 0), "a fix was used");
    const r = h.amend({ retire: ["art/a.png"] }); assert.equal(r.changed, true); assert.equal(r.exported, true); assert.equal(r.revision, was.revision + 1);
    const is = h.now(); assert.deepEqual(is.list, { files: ["art/b.png", "art/c.png"], retired: ["art/a.png"] }); for (const k of ["pillars", "rules"]) assert.deepEqual(is.contract[k], was.contract[k]);
    assert.deepEqual(rows(), before.map(([, n]) => [r.revision, n]), "moved, not copied and not reset");
    const live = h.gate.evaluateGrants(h.pid); assert.deepEqual(live.map((x) => x.id), [g.id]); assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM method_grants WHERE project_id = ?").get(h.pid).n, 2);
    assert.deepEqual(h.gate.takeBack([g.id]), []); assert.deepEqual(h.gate.evaluateGrants(h.pid), []);
    assert.match(fs.readFileSync(path.join(h.dir, EXPORT_FILES.methods), "utf8"), /"retiredArt"/);
  });
  test("a locked gate stays locked, an open one stays open, and an ended exception never comes back", async () => {
    const h = await rig(); h.amend({ retire: ["art/a.png"] }); assert.equal(h.gate.isOpen(h.pid), false); assert.equal(h.now().pillar.state, "locked");
    h.gate.acceptUnproven({ projectId: h.pid, pillarId: "world", userInitiated: true }); assert.equal(h.gate.isOpen(h.pid), true); h.amend({ bring_back: ["art/a.png"] }); assert.equal(h.gate.isOpen(h.pid), true); assert.equal(h.now().pillar.state, "open_accepted_unproven");
    const id = h.gate.evaluateGrants(h.pid).find((g) => g.predicateId === "user_continue_unproven").id; assert.deepEqual(h.gate.takeBack([id]), []); assert.equal(h.gate.isOpen(h.pid), false); h.amend({ retire: ["art/c.png"] }); assert.equal(h.gate.isOpen(h.pid), false);
  });
  test("what was delivered is pruned with the list, and an old file never counts as missing", async () => {
    const h = await rig(); const s = h.now();
    const row = h.store.db.prepare("SELECT details_json FROM method_gates WHERE project_id = ?").get(h.pid); const details = { ...JSON.parse(row?.details_json || "{}"), delivered: { one: { files: ["art/a.png", "art/b.png"], by: "t1" }, two: { files: ["art/a.png"] }, three: { files: ["ART\\A.png", "art/new.png"] } } };
    h.store.db.prepare("UPDATE method_gates SET details_json = ? WHERE project_id = ?").run(JSON.stringify(details), h.pid); h.amend({ remove: ["art/a.png"] });
    const now = JSON.parse(h.store.db.prepare("SELECT details_json FROM method_gates WHERE project_id = ? AND revision = ?").get(h.pid, s.revision + 1).details_json); assert.deepEqual(now.delivered, { one: { files: ["art/b.png"], by: "t1" }, three: { files: ["art/new.png"] } });
  });
  test("it refuses everybody but the user, a stale view, more than the list, a working job and an edited export", async () => {
    const h = await rig(); const s = h.now(); const rev = () => h.now().revision;
    for (const u of [false, undefined, 1, "true"]) assert.throws(() => h.amend({ retire: ["art/a.png"] }, { userInitiated: u }), (e) => e.status === 403);
    for (const over of [{ expectedRevision: s.revision - 1 }, { expectedRevision: undefined }, { expectedContractHash: "x" }, { expectedContractHash: undefined }]) assert.throws(() => h.amend({ retire: ["art/a.png"] }, over), code("ERR_REVISION_MISMATCH"));
    const other = (fn) => { const c = structuredClone(s.contract); fn(c); return () => h.gate.amendChecklist({ projectId: h.pid, contract: c, expectedRevision: s.revision, expectedContractHash: s.contractHash, userInitiated: true }); };
    for (const fn of [(c) => { c.pillars[0].title = "x"; }, (c) => { c.rules = []; }, (c) => { c.pillars[0].observables[0].text = "x"; }, (c) => { c.obligations.push({ ...LIST(["art/b.png"]), id: "hero" }); }]) assert.throws(other(fn), code("not_checklist_only"));
    const real = h.store.studioStore.listJobs; for (const status of ["planning", "working", "reviewing"]) { h.store.studioStore.listJobs = () => [{ status }]; assert.throws(() => h.amend({ retire: ["art/a.png"] }), code("job_running")); } h.store.studioStore.listJobs = () => { throw new Error("locked"); }; assert.throws(() => h.amend({ retire: ["art/a.png"] }), code("job_running")); h.store.studioStore.listJobs = real;
    assert.equal(h.gate.amendChecklist({ projectId: h.pid, contract: s.contract, expectedRevision: s.revision, expectedContractHash: s.contractHash, userInitiated: true }).changed, false); assert.equal(rev(), s.revision);
    write(h.dir, EXPORT_FILES.methods, "{}"); assert.throws(() => h.amend({ retire: ["art/a.png"] }), code("policy_export_drifted")); assert.equal(rev(), s.revision);
  });
  test("an export that was cut off is written again, and an edited one is not", async () => {
    const h = await rig(); const files = Object.values(EXPORT_FILES); const old = new Map(files.map((f) => [f, fs.readFileSync(path.join(h.dir, f))])); h.amend({ retire: ["art/a.png"] }); const fresh = new Map(files.map((f) => [f, fs.readFileSync(path.join(h.dir, f))]));
    for (const [f, b] of old) fs.writeFileSync(path.join(h.dir, f), b); assert.equal(h.gate.status(h.pid).stale ?? false, false); for (const [f, b] of fresh) assert.ok(fs.readFileSync(path.join(h.dir, f)).equals(b), f);
    for (const [f, b] of old) fs.writeFileSync(path.join(h.dir, f), b); fs.writeFileSync(path.join(h.dir, EXPORT_FILES.readme), "my own words"); h.gate.status(h.pid); assert.equal(fs.readFileSync(path.join(h.dir, EXPORT_FILES.readme), "utf8"), "my own words");
  });
  test("an export that fails is told, and the change stands", async () => {
    const h = await rig(); const real = fs.renameSync; let r; fs.renameSync = (a, b) => { if (/docs[\\/]production/.test(String(b))) throw new Error("disk full"); return real(a, b); };
    try { r = h.amend({ retire: ["art/a.png"] }); } finally { fs.renameSync = real; } assert.equal(r.changed, true); assert.equal(r.exported, false); assert.match(r.warning, /disk full/); assert.deepEqual(h.now().list.retired, ["art/a.png"]);
  });
});

// ==================================================================================================== audit & upgrade
describe("Audit & Upgrade: Retire, Bring Back, Remove Missing Files", () => {
  async function served(h) {
    let handle = null; const routes = registerMethodsUpgradeRoutes(null, { store: h.store }); handle = routes?.handle || routes;
    const server = http.createServer(async (req, res) => { const u = new URL(req.url, "http://x"); if (!(await handle(req, res, u))) { res.statusCode = 404; res.end("{}"); } }); await new Promise((r) => server.listen(0, "127.0.0.1", r));
    return { post: async (what, body) => { const r = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/${h.pid}/methods/${what}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; }, close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }) };
  }
  test("the first call only shows, and the click counts for exactly that result", async () => {
    const h = await rig(); const s = h.now(); const web = await served(h); const body = { retire: ["art/a.png"], expectedRevision: s.revision, expectedContractHash: s.contractHash };
    try {
      const a = await web.post("checklist", body); assert.equal(a.status, 200, JSON.stringify(a.body)); assert.equal(a.body.applied, false); assert.deepEqual(a.body.plan.off, ["art/a.png"]); assert.equal(h.now().revision, s.revision);
      assert.equal((await web.post("checklist", { ...body, approvedBy: "user_click" })).body.code, "ERR_PLAN_CHANGED"); assert.equal((await web.post("checklist", { ...body, expectedRevision: 99 })).body.code, "ERR_REVISION_MISMATCH"); assert.equal(h.now().revision, s.revision);
      const b = await web.post("checklist", { ...body, planHash: a.body.planHash, approvedBy: "user_click" }); assert.equal(b.body.applied, true, JSON.stringify(b.body)); assert.deepEqual(h.now().list.retired, ["art/a.png"]);
      fs.unlinkSync(path.join(h.dir, "art/b.png")); const t = h.now(); const miss = { removeMissing: true, expectedRevision: t.revision, expectedContractHash: t.contractHash }; const c = await web.post("checklist", miss); assert.deepEqual(c.body.plan.off, ["art/b.png"]); assert.equal((await web.post("checklist", { ...miss, planHash: c.body.planHash, approvedBy: "user_click" })).body.applied, true); assert.deepEqual(h.now().list, { files: ["art/c.png"], retired: ["art/a.png"] });
      assert.equal((await web.post("upgrade", { proposedContract: h.now().contract, approvedBy: "user_click", expectedRevision: 1, expectedContractHash: "old" })).body.code, "ERR_REVISION_MISMATCH");
    } finally { await web.close(); }
  });
  test("an upgrade that only changes the list keeps the gate, and a stale one writes nothing", async () => {
    const h = await rig(); h.gate.acceptUnproven({ projectId: h.pid, pillarId: "world", userInitiated: true }); const s = h.now(); const next = planArtChecklist({ projectDir: h.dir, contract: s.contract, retired: ["art/a.png"] }).contract;
    const go = (over) => applyMethodUpgrade({ projectDir: h.dir, projectId: h.pid, db: h.store, store: h.store, proposedContract: next, approvedBy: "user_click", expectedRevision: s.revision, expectedContractHash: s.contractHash, ...over });
    await assert.rejects(async () => go({ expectedRevision: 0 }), code("ERR_REVISION_MISMATCH")); assert.equal(h.now().revision, s.revision);
    const r = await go(); assert.equal(r.gateState, "kept"); assert.equal(h.gate.isOpen(h.pid), true);
  });
  test("an upgrade never approves over an edited contract file, and one that changes nothing leaves the gate alone", async () => {
    const h = await rig(); h.gate.acceptUnproven({ projectId: h.pid, pillarId: "world", userInitiated: true }); const s = h.now(); const count = () => h.store.db.prepare("SELECT COUNT(*) AS n FROM method_revisions WHERE project_id = ?").get(h.pid).n; const n = count();
    const go = (proposedContract) => applyMethodUpgrade({ projectDir: h.dir, projectId: h.pid, db: h.store, store: h.store, proposedContract, approvedBy: "user_click", expectedRevision: s.revision, expectedContractHash: s.contractHash });
    const same = await go(s.contract); assert.deepEqual([same.revision, same.contractHash, same.gateState, count()], [s.revision, s.contractHash, "kept", n]); assert.equal(h.gate.isOpen(h.pid), true);
    const real = fs.readFileSync(path.join(h.dir, EXPORT_FILES.methods)); write(h.dir, EXPORT_FILES.methods, "{}"); const next = planArtChecklist({ projectDir: h.dir, contract: s.contract, retired: ["art/a.png"] }).contract;
    for (const c of [next, { ...s.contract, rules: [] }]) { await assert.rejects(go(c), (e) => { assert.equal(e.code, "policy_export_drifted"); assert.match(e.message, /edited outside Royal-Swarm/); return e.status === 409; }); assert.equal(count(), n); assert.equal(fs.readFileSync(path.join(h.dir, EXPORT_FILES.methods), "utf8"), "{}"); }
    fs.writeFileSync(path.join(h.dir, EXPORT_FILES.methods), real); assert.equal(h.gate.isOpen(h.pid), true);
  });
  test("the page keeps what was typed, and only the last audit answers", async () => {
    await import("../web/methods_upgrade.js"); const ui = globalThis.RoyalSwarmMethodsUpgrade; const on = {}; let typed = null; let html = "";
    const root = { get innerHTML() { return html; }, set innerHTML(v) { html = v; typed = null; }, addEventListener: (t, f) => { on[t] = f; }, removeEventListener() {}, setAttribute() {}, contains: () => false, focus() {}, // a repaint makes a new, empty-handed field
      querySelector: (q) => (q === "[data-mu-retire-text]" && /data-mu-retire-text/.test(html) ? { get value() { return typed ?? /data-mu-retire-text value="([^"]*)"/.exec(html)[1]; } } : null) };
    const audits = []; const contract = (n) => ({ detected: {}, inventory: {}, baselineDebt: {}, preservationPlan: {}, proposedContract: { pillars: [], rules: [] }, existingContract: { status: "approved", revision: n, contractHash: `h${n}` }, checklist: { files: [`art/rev${n}.png`], retired: ["art/old"], missing: [] } });
    const api = (url) => (url.endsWith("/audit") ? new Promise((r) => audits.push(r)) : Promise.resolve({ ok: true, applied: false, plan: { off: ["art/rev1.png"], on: [], retire: ["art/rev1.png"], back: [], covers: [], note: "" }, planHash: "ph" })); const tick = () => new Promise((r) => setImmediate(r));
    const old = globalThis.document; globalThis.document = { activeElement: null, body: { appendChild() {} }, createElement: () => root };
    try {
      ui.openAuditUpgradeModal({ projectId: "p", modal: () => ({ back: { firstElementChild: root }, close() {} }), api }); await until(() => audits.length === 1, "the audit", 3000); audits[0](contract(1)); await until(() => /rev1/.test(html), "the list", 3000);
      const click = (name, v = "") => on.click({ target: { closest: (q) => (q === `[data-mu-${name}]` ? { getAttribute: () => v } : null) } }); const shown = () => /data-mu-retire-text value="([^"]*)"/.exec(html)?.[1];
      typed = "art/mack_"; click("retire", "art/rev1.png"); assert.equal(shown(), "art/mack_"); await until(() => /data-mu-ck-plan/.test(html), "the plan", 3000); assert.equal(shown(), "art/mack_"); click("ck-cancel"); assert.equal(shown(), "art/mack_"); typed = "art/mack_2"; click("back", "art/old"); await until(() => /data-mu-ck-plan/.test(html), "the plan", 3000); assert.equal(shown(), "art/mack_2"); click("ck-cancel");
      click("reaudit"); click("reaudit"); await tick(); assert.ok(audits.length >= 2); const late = audits.slice(1); if (late.length === 2) { late[1](contract(3)); await tick(); late[0](contract(2)); } else late[0](contract(3)); await until(() => /rev3/.test(html), "the newest list", 3000); await tick(); assert.doesNotMatch(html, /rev2/);
    } finally { if (old === undefined) delete globalThis.document; else globalThis.document = old; }
  });
  test("the page: every button is named, nothing is raw HTML, and two clicks save", async () => {
    await import("../web/methods_upgrade.js"); const ui = globalThis.RoyalSwarmMethodsUpgrade; const on = {}; const root = { innerHTML: "", addEventListener: (t, f) => { on[t] = f; }, removeEventListener() {}, setAttribute() {}, contains: () => false, querySelector: (q) => (q === "[data-mu-retire-text]" ? { value: "art/mack_" } : null), focus() {} };
    const calls = []; const audit = { detected: {}, inventory: {}, baselineDebt: {}, preservationPlan: {}, proposedContract: { pillars: [], rules: [] }, existingContract: { status: "approved", revision: 3, contractHash: "h3" }, checklist: { files: ["art/<b>.png", "art/gone.png"], retired: ["art/old"], missing: ["art/gone.png"] } };
    const api = async (url, b) => { calls.push([url.split("/").at(-1), b]); return url.endsWith("/audit") ? audit : { ok: true, applied: b.approvedBy === "user_click", plan: { off: ["art/gone.png"], on: [], retire: ["art/mack_*"], back: [], covers: [], note: "" }, planHash: "ph", result: {} }; };
    const old = globalThis.document; globalThis.document = { activeElement: null, body: { appendChild() {} }, createElement: () => root };
    try {
      ui.openAuditUpgradeModal({ projectId: "p", modal: () => ({ back: { firstElementChild: root }, close() {} }), api }); await until(() => /data-mu-checklist/.test(root.innerHTML), "the list", 3000);
      assert.match(root.innerHTML, /art\/&lt;b&gt;\.png/); assert.doesNotMatch(root.innerHTML, /art\/<b>/); for (const w of ["Retire", "Bring Back", "Remove Missing Files (1)", "Not in the project"]) assert.ok(root.innerHTML.includes(w), w); assert.match(root.innerHTML, /Art Checklist \(2 pictures, 1 retired\)/); assert.match(root.innerHTML, /Some of them may be optional/); assert.doesNotMatch(root.innerHTML, /required/i, "an optional list is never called required");
      const click = (name, v = "") => on.click({ target: { closest: (s) => (s === `[data-mu-${name}]` ? { getAttribute: () => v } : null) } });
      click("retire-add"); await until(() => /data-mu-ck-plan/.test(root.innerHTML), "the plan", 3000); assert.match(root.innerHTML, /Nothing is saved yet/); assert.deepEqual(calls.at(-1), ["checklist", { retire: ["art/mack_"], expectedRevision: 3, expectedContractHash: "h3" }]);
      click("ck-apply"); await until(() => calls.filter(([w]) => w === "audit").length === 2, "the second look", 3000); const last = calls.findLast(([w]) => w === "checklist")[1]; assert.equal(last.planHash, "ph"); assert.equal(last.approvedBy, "user_click");
      for (const [name, v, want] of [["retire", "art/gone.png", { retire: ["art/gone.png"] }], ["back", "art/old", { bringBack: ["art/old"] }], ["missing", "", { removeMissing: true }]]) { await until(() => /data-mu-checklist/.test(root.innerHTML) && !/data-mu-ck-plan/.test(root.innerHTML), "the list again", 3000); click(name, v); assert.deepEqual(calls.at(-1)[1], { ...want, expectedRevision: 3, expectedContractHash: "h3" }); await until(() => /data-mu-ck-plan/.test(root.innerHTML), "a plan", 3000); click("ck-cancel"); }
    } finally { if (old === undefined) delete globalThis.document; else globalThis.document = old; }
  });
});

// ==================================================================================================== the merge question
describe("a merge that deletes checklist art asks first", { concurrency: 3 }, () => {
  async function ready({ workspace = "isolated_worktrees", drop = "art/a.png", list = ART } = {}) {
    const h = await makeHive({ workspace, depts: ["Art"], run: script({ to: ["Art"], worker: (o) => { fs.unlinkSync(path.join(o.cwd, drop)); write(o.cwd, "art/note.txt", "x\n"); return "done"; } }) });
    paint(h.dir); await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "art"); const gate = productionGateOf(h.store); approve(gate, h.pid, DRAFT({ obligations: [LIST(list)] })); gate.acceptUnproven({ projectId: h.pid, pillarId: "world", userInitiated: true }); await saveExports(h.dir);
    const list2 = () => artChecklistOf(gate.status(h.pid).contract); await h.go(); const j = await h.finish(); return { h, gate, j, list: list2 };
  }
  const ask = async (h, j, action, answer = null) => { try { return { done: await h.studio.acceptWithChecklist(j.id, action, { checklist: answer, confirmQualityUnproven: true, confirmUnverified: true, confirmIncomplete: true }) }; } catch (e) { if (e.code !== CHECKLIST_CODE) throw e; return { ask: e.checklist }; } };
  test("the question names the files, Merge & Update changes the list after the merge", async () => {
    const { h, gate, j, list } = await ready(); const q = (await ask(h, j, "merge")).ask; assert.deepEqual(q.files, ["art/a.png"]); assert.equal(q.left, 2); assert.equal(has(h.dir, "art/a.png"), true); assert.deepEqual(list().files, ART);
    assert.ok((await ask(h, j, "merge", { choice: "update", token: "old" })).ask, "a token of other work does not count");
    const r = await ask(h, j, "merge", { choice: "update", token: q.token }); assert.equal(r.done.checklist.updated, true, JSON.stringify(r)); assert.equal(has(h.dir, "art/a.png"), false); assert.deepEqual(list(), { files: ["art/b.png", "art/c.png"], retired: [] }); assert.equal(gate.status(h.pid).stale ?? false, false);
  });
  test("Merge Only merges and leaves the list, and work without checklist art asks nothing", async () => {
    const { h, j, list } = await ready(); const q = (await ask(h, j, "merge")).ask; const r = await ask(h, j, "merge", { choice: "merge_only", token: q.token }); assert.ok(r.done); assert.equal(has(h.dir, "art/a.png"), false); assert.deepEqual(list().files, ART);
    const other = await ready({ list: ["art/b.png"] }); assert.ok((await ask(other.h, other.j, "merge")).done); assert.deepEqual(other.list().files, ["art/b.png"]);
  });
  test("Checkpointed: the same question before the work is kept", async () => {
    const { h, j, list } = await ready({ workspace: "in_place_checkpointed" }); const q = (await ask(h, j, "keep")).ask; assert.equal(q.action, "accept"); assert.deepEqual(q.files, ["art/a.png"]);
    const r = await ask(h, j, "keep", { choice: "update", token: q.token }); assert.equal(r.done.checklist.updated, true); assert.deepEqual(list().files, ["art/b.png", "art/c.png"]);
  });
  const unread = (e) => { assert.equal(e.status, 409); assert.equal(e.code, "checklist_unread", e.message); assert.match(e.message, /art checklist/); return true; };
  const yes = { confirmQualityUnproven: true, confirmUnverified: true, confirmIncomplete: true };
  test("what cannot be read stops the merge, and nothing has changed", async () => {
    const { h, j, list, gate } = await ready(); const head = await git(h.dir, "rev-parse", "HEAD"); const real = h.worktrees.deletedFiles;
    h.worktrees.deletedFiles = async () => { throw new Error("git diff failed"); };
    try { for (const checklist of [null, { choice: "merge_only", token: "x" }]) await assert.rejects(h.studio.acceptWithChecklist(j.id, "merge", { ...yes, checklist }), unread); } finally { h.worktrees.deletedFiles = real; }
    const status = gate.status; gate.status = (...a) => { if (new Error().stack.includes("previewDeleted")) throw new Error("locked"); return status(...a); }; try { await assert.rejects(h.studio.acceptWithChecklist(j.id, "merge", { ...yes }), unread); } finally { gate.status = status; }
    assert.equal(await git(h.dir, "rev-parse", "HEAD"), head); assert.equal(has(h.dir, "art/a.png"), true); assert.deepEqual(list().files, ART); assert.equal((await h.job()).status, "ready");
    const q = (await ask(h, j, "merge")).ask; assert.ok((await ask(h, j, "merge", { choice: "merge_only", token: q.token })).done, "it works again as soon as it can be read");
  });
  test("Checkpointed: what cannot be read stops the accept", async () => {
    const { h, j, list } = await ready({ workspace: "in_place_checkpointed" }); const { snapshotId } = h.spent(j.id); const saved = fs.readdirSync(h.dataDir, { recursive: true }).map((f) => path.join(h.dataDir, String(f))).find((f) => path.basename(f) === `${snapshotId}.json`); assert.ok(saved, "the saved state is on the disk");
    fs.renameSync(saved, `${saved}-away`); await assert.rejects(h.studio.acceptWithChecklist(j.id, "keep", { ...yes }), unread); fs.renameSync(`${saved}-away`, saved); assert.equal((await h.job()).status, "ready"); assert.deepEqual(list().files, ART);
  });
  test("the click counts for exactly these files and this contract, looked at once more right before the merge", async () => {
    for (const [what, meanwhile] of Object.entries({
      "another picture is deleted": async ({ h }) => { fs.unlinkSync(path.join(h.spent().integration.path, "art/b.png")); },
      "the contract changes": async ({ h, gate, list }) => { const s = gate.status(h.pid); gate.amendChecklist({ projectId: h.pid, contract: planArtWish({ projectDir: h.dir, contract: s.contract, wish: { retire: ["art/c.png"] } }).contract, expectedRevision: s.revision, expectedContractHash: s.contractHash, userInitiated: true }); assert.ok(list()); },
    })) for (const choice of ["update", "merge_only"]) {
      const r = await ready(); const { h, j } = r; const q = (await ask(h, j, "merge")).ask; const head = await git(h.dir, "rev-parse", "HEAD"); const real = h.worktrees.merge; let moved = null;
      h.worktrees.merge = async (...a) => { await meanwhile(r); moved = JSON.stringify(r.list()); return real(...a); }; let again; try { again = await ask(h, j, "merge", { choice, token: q.token }); } finally { h.worktrees.merge = real; }
      assert.ok(again.ask, `${what}, ${choice}: it asks again`); assert.equal(await git(h.dir, "rev-parse", "HEAD"), head, what); assert.equal(has(h.dir, "art/a.png"), true); assert.equal(JSON.stringify(r.list()), moved, "the list did not follow");
    }
  });
  test("a deletion nobody approved, a file that is back and a changed contract never touch the list", async () => {
    const h = await rig(); const see = () => previewDeleted({ gate: h.gate, projectId: h.pid, deleted: ["ART\\a.png"], scanDir: h.dir }); const sync = (seen) => syncDeleted({ gate: h.gate, projectId: h.pid, projectDir: h.dir, seen });
    assert.equal(previewDeleted({ gate: h.gate, projectId: h.pid, deleted: ["core/calc.txt"], scanDir: h.dir }), null); assert.equal(checklistAnswer(null, null), null);
    const seen = see(); assert.throws(() => checklistAnswer(seen, null), code(CHECKLIST_CODE)); assert.throws(() => checklistAnswer(seen, { choice: "yes", token: seen.token }), code(CHECKLIST_CODE));
    assert.equal(sync(seen).updated, false, "the file is still there"); fs.unlinkSync(path.join(h.dir, "art/a.png")); h.gate.status(h.pid); assert.deepEqual(h.now().list.files, ART, "a file that is gone retires nothing by itself");
    h.amend({ retire: ["art/c.png"] }); const late = sync(seen); assert.equal(late.updated, false); assert.match(late.warning, /contract changed/); assert.equal(sync(see()).updated, true); assert.deepEqual(h.now().list, { files: ["art/b.png"], retired: ["art/c.png"] });
  });
  test("the dialog lists every file, escapes names, and a cancel is its own button", () => {
    const html = checklistDialogHtml({ action: "merge", files: ["art/<i>.png", "art/z.png"], left: 0, added: ["art/new.png"], note: "It is filled again." });
    for (const w of ["art/&lt;i&gt;.png", "art/z.png", "art/new.png", "It is filled again.", "Merge &amp; Update Checklist", "Merge Only", "Cancel", 'aria-modal="true"']) assert.ok(html.includes(w), w); assert.match(checklistDialogHtml({ action: "accept", files: ["a.png"] }), /Accept Only/);
    assert.equal(checklistResult({ updated: false, warning: "no" }).error, true); assert.equal(checklistResult(null), null);
  });
});

// ==================================================================================================== the Queen's card
describe("art_checklist: the Queen proposes, one click applies (ACT-01)", () => {
  async function card() {
    const h = await rig(); const thread = h.store.addThread({ projectId: h.pid, title: "Chat" }); const calls = [];
    const act = createAppActions({
      store: h.store, gate: () => h.gate, artChecklistOf, artPlan: (pid, contract, wish) => planArtWish({ projectDir: h.dir, contract, wish }),
      apply: { checklistArt: ({ projectId, value, revision, contractHash, userInitiated }) => { calls.push(userInitiated); return h.gate.amendChecklist({ projectId, contract: planArtWish({ projectDir: h.dir, contract: h.now().contract, wish: value }).contract, expectedRevision: revision, expectedContractHash: contractHash, userInitiated }); } },
    }); stores.push(act);
    const offer = (value) => { act.offer(thread.id, cleanAppActions([{ action: "art_checklist", value }])); return structuredClone(h.store.getMessages(thread.id).findLast((m) => m.meta?.appAction)); };
    return { ...h, act, calls, offer, click: (m) => act.respond({ threadId: thread.id, messageId: m.id, actionId: m.meta.appAction.actionId, decision: "apply" }), view: (m) => h.store.getMessages(thread.id).find((x) => x.id === m.id).meta.appAction };
  }
  test("the entry is a confirm card of the project without Undo, and contract approval stays with its panel", () => {
    const e = appActionEntry("art_checklist"); assert.deepEqual([e.tier, e.scope, e.undo], ["confirm", "project", false]); assert.equal(appActionEntry("contract_approval").tier, "panel"); assert.ok(Buffer.byteLength(APP_INDEX_TEXT) < 600);
  });
  test("the card shows every file, nothing changes before the click, and what it reads back is what it applied", async () => {
    const c = await card(); const m = c.offer({ retire: ["art/a.png"] }); const a = m.meta.appAction; assert.equal(a.state, "pending"); assert.deepEqual(c.now().list.retired, []); assert.match(appActionCardHtml(m), /art\/a\.png/); assert.match(a.effect, /No file is deleted/);
    await c.click(m); await until(() => c.view(m).state !== "applying", "the card"); assert.equal(c.view(m).state, "applied", JSON.stringify(c.view(m))); assert.deepEqual(c.calls, [true]); assert.deepEqual(c.now().list, { files: ["art/b.png", "art/c.png"], retired: ["art/a.png"] });
  });
  test("a card whose list ends up not required says so and applies exactly that", async () => {
    const c = await card(); c.amend({ remove: ["art/b.png", "art/c.png"] }); write(c.dir, "game.js", 'draw("art/a.png");\n'); const m = c.offer({ retire: ["art/a.png"] }); assert.match(m.meta.appAction.after, /not required/, JSON.stringify(m.meta.appAction));
    await c.click(m); await until(() => c.view(m).state !== "applying", "the card"); assert.equal(c.view(m).state, "applied", JSON.stringify(c.view(m)));
    const o = c.now().contract.obligations; assert.deepEqual(o.map((x) => [x.id, x.required, x.files]), [["existing_art_assets", false, ["art/b.png", "art/c.png"]]]); assert.deepEqual(c.now().list.retired, ["art/a.png"]);
  });
  test("a card made for an older contract changes nothing", async () => {
    const c = await card(); const m = c.offer({ retire: ["art/a.png"] }); c.amend({ retire: ["art/b.png"] }); const rev = c.now().revision; const r = await c.click(m); assert.equal(r.status, 409); assert.match(JSON.stringify(c.view(m)), /changed since the card was made/); assert.notEqual(c.view(m).actionId, m.meta.appAction.actionId, "a new look needs a new click"); assert.equal(c.now().revision, rev); assert.deepEqual(c.calls, []);
  });
  test("the Queen's live line has counts and no path (ACT-04)", async () => {
    const c = await card(); const e = appActionEntry("art_checklist"); const line = e.show(c.now().list); assert.match(line, /3 pictures required, 0 retired/); assert.doesNotMatch(line, /art\//);
  });
});

// ==================================================================================================== the real server
describe("the real routes", () => {
  test("a card's click and a bee's merge both change the checklist through the server", async () => {
    const dir = await makeRepo(); paint(dir); await git(dir, "add", "-A"); await git(dir, "commit", "-q", "-m", "art"); const dataDir = `${dir}-server`; fs.mkdirSync(dataDir); const TOKEN = "test-checklist-token-1234";
    const app = await startServer({ port: 0, dataDir, homeDir: dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), requireAuth: true, accessToken: TOKEN, runners: { ...realRunners, startRun: () => { throw new Error("no run in this test"); }, killAll: async () => [], stopRun: async () => ({ ok: true }) }, discover: async () => ({ at: Date.now(), providers: {} }), startScheduler: false, liveSyncOptions: false, workTimerOptions: false });
    try {
      const call = async (route, body) => { const r = await fetch(`${app.url}${route}`, { method: "POST", headers: { "content-type": "application/json", "x-royalswarm-token": TOKEN }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
      const pid = app.store.addProject({ name: "Demo", path: dir }).id; const gate = productionGateOf(app.store); approve(gate, pid); const list = () => artChecklistOf(gate.status(pid).contract);
      const tid = app.store.addThread({ projectId: pid, title: "Chat" }).id; app.appActions.offer(tid, cleanAppActions([{ action: "art_checklist", value: { retire: ["art/a.png"] } }])); const m = app.store.getMessages(tid).findLast((x) => x.meta?.appAction);
      const r = await call("/api/app-actions/respond", { threadId: tid, messageId: m.id, actionId: m.meta.appAction.actionId, decision: "apply" }); assert.equal(r.status, 200, JSON.stringify(r)); assert.deepEqual(list(), { files: ["art/b.png", "art/c.png"], retired: ["art/a.png"] });
      const wm = createWorktreeManager({ dataDir, productionFiles: () => gate.productionFiles(pid), ownFiles: () => gate.ownFiles(pid, dir) }); const w = await wm.create(dir, "w_bee1"); fs.unlinkSync(path.join(w.path, "art/b.png"));
      const read = app.worktrees.deletedFiles; app.worktrees.deletedFiles = async () => { throw new Error("no answer"); }; const blind = await call(`/api/projects/${pid}/worktrees/w_bee1/merge`, { confirm: true }); app.worktrees.deletedFiles = read; assert.deepEqual([blind.status, blind.body.code], [409, "checklist_unread"], JSON.stringify(blind)); assert.equal(has(dir, "art/b.png"), true); assert.ok(fs.existsSync(w.path));
      const merge = (extra = {}) => call(`/api/projects/${pid}/worktrees/w_bee1/merge`, { confirm: true, ...extra });
      const q = await merge(); assert.equal(q.status, 409, JSON.stringify(q)); assert.equal(q.body.code, CHECKLIST_CODE); assert.deepEqual(q.body.checklist.files, ["art/b.png"]); assert.equal(has(dir, "art/b.png"), true);
      const done = await merge({ checklist: { choice: "update", token: q.body.checklist.token } }); assert.equal(done.status, 200, JSON.stringify(done)); assert.equal(done.body.checklist.updated, true); assert.equal(has(dir, "art/b.png"), false); assert.deepEqual(list(), { files: ["art/c.png"], retired: ["art/a.png"] });
    } finally { await app.close(); }
  });
});
