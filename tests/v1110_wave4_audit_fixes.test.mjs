// v1.1.10 Wave 4: the 12 fixes of the High Council audit. One block per fix, in the order of the audit. Fix 7 is tested in
// tests/v1110_wave1_lock.test.mjs (server) and src-tauri/src/lib.rs (shell). Temp folders and fake runners only; no window, no network.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createCheckpointService, keptSentence, pushCheckpoint, restoreFiles } from "../server/checkpoints.mjs";
import { createCouncilEngine } from "../server/council.mjs";
import { endOpenRecords } from "../server/council_end.mjs";
import { stageOutcome } from "../server/council_stages.mjs";
import { PROVIDER_CATALOG } from "../server/discovery.mjs";
import { revertFiles } from "../server/git_ops.mjs";
import { createGitWorkspace } from "../server/hill_climb.mjs";
import { startServer } from "../server/index.mjs";
import { mediaProblem } from "../server/media_shape.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { captureFrames } from "../server/proof_capture.mjs";
import { buildRouterState, pickForTask } from "../server/router.mjs";
import { createRoyalSky } from "../server/royal_sky.mjs";
import { createSafeJson } from "../server/safe_json_store.mjs";
import { compareSnapshot, createSnapshot, restoreSelectedFiles, rollbackClimbAttempt } from "../server/scoped_snapshots.mjs";
import { StateStore } from "../server/state_store.mjs";
import { withoutPaths } from "../server/studio_reports.mjs";
import { createUpdateGate } from "../server/update_gate.mjs";
import { restoreCardHtml } from "../web/hill_card.js";
import { box, jpegBytes, mp4Bytes } from "./media_fixtures.mjs";
import { tempDir } from "./temp_dirs.mjs";
import { workDir } from "./work_dirs.mjs";

const at = (dir, rel) => path.join(dir, ...rel.split("/"));
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(at(dir, rel)), { recursive: true }); fs.writeFileSync(at(dir, rel), text); };
const read = (dir, rel) => fs.readFileSync(at(dir, rel), "utf8");
const has = (dir, rel) => fs.existsSync(at(dir, rel));
const run = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
function repo(files = {}, dir = tempDir("rsds-w4-git-")) {
  run(dir, "init", "-q"); for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["core.autocrlf", "false"]]) run(dir, "config", k, v);
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  run(dir, "add", "-A"); run(dir, "commit", "-q", "-m", "start", "--allow-empty"); return dir;
}
/** One function of fs fails for the paths `hits` picks, until the returned function is called. */
function broken(name, hits, code) {
  const real = fs[name]; fs[name] = function (p, ...rest) { if (hits(String(p))) throw Object.assign(new Error(`${code}: injected by the test`), { code }); return real.call(this, p, ...rest); };
  return () => { fs[name] = real; };
}

test("1: Royal-Sky starts with a locked settings file: the defaults show, nothing is written, and the saved values come back", () => {
  const dir = tempDir("rsds-w4-sky-"); const file = path.join(dir, "royal_sky.json"); const text = JSON.stringify({ version: 1, speakBack: false, showNumbers: true, workflows: [{ id: "a", name: "Mine", lines: ["wait 1"], createdAt: 1 }] }); fs.writeFileSync(file, text);
  const free = broken("readFileSync", (p) => p === file, "EBUSY"); let sky;
  try {
    sky = createRoyalSky({ dataDir: dir }); const s = sky.snapshot(); assert.deepEqual([s.speakBack, s.showNumbers, s.workflows], [true, false, []]);
    for (const change of [() => sky.settings({ speakBack: false }), () => sky.workflows.save({ name: "New", steps: "wait 2" }), () => sky.workflows.remove("a")]) assert.throws(change, { status: 409, code: "STORE_UNAVAILABLE" });
  } finally { free(); }
  assert.equal(fs.readFileSync(file, "utf8"), text); const s = sky.snapshot(); assert.deepEqual([s.speakBack, s.showNumbers, s.workflows.map((w) => w.name)], [false, true, ["Mine"]]); sky.close();
});

describe("2: a scheduled shortcut to the Claude seat never runs a locked Fable model", () => {
  const FABLE = "claude-fable-5-2";
  const state = (model, prio = { fable: "save" }) => buildRouterState({ providers: Object.fromEntries(["claude", "fable", "codex"].map((id) => [id, { id, ...PROVIDER_CATALOG[id], available: true, ...(id === "claude" ? { model } : {}) }])), priorities: prio, order: ["claude", "codex", "fable"], protocol: "full_tilt", safety: {} });
  test("refused with the reason; another model, a free Fable seat and the user's own shortcut are as before", () => {
    for (const task of ["code", "review"]) { const r = pickForTask(task, state(FABLE), { manual: "claude", saveOverride: false }); assert.deepEqual([r.ok, r.blocked], [false, "save"], task); assert.match(r.reason, /the Fable seat is on SAVE.*Allow SAVE override/); }
    for (const [st, o] of [[state("claude-opus-5-6"), { saveOverride: false }], [state(FABLE, {}), { saveOverride: false }], [state(FABLE), { saveOverride: true }], [state(FABLE), {}]]) { const r = pickForTask("code", st, { manual: "claude", ...o }); assert.deepEqual([r.ok, r.providerId], [true, "claude"]); }
  });
  test("the whole way: /o in a scheduled run starts nothing, its own tick and a typed /o do", async () => {
    const dir = tempDir("rsds-w4-save-"); const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared.json") }); store.setProtocol("full_tilt"); const calls = [];
    const orch = new Orchestrator({ store, getRouterState: async () => state(FABLE), runners: { startRun: (o) => { calls.push(o.model || o.provider.model || ""); return { runId: `r${calls.length}`, pid: 0, promise: Promise.resolve({ ok: true, text: "done", steps: [] }), stop() {}, kill() {} }; } }, launchStaggerMs: 0 });
    const th = store.addThread({ title: "t" }); store.setPermission(th.id, "turbo");
    const fable = () => calls.filter((m) => m === FABLE).length; // Queen Bee's closing words run on Opus and are fine
    try {
      await orch.handleMessage(th.id, "/o tidy the notes", { scheduled: true }); assert.equal(fable(), 0, calls.join()); assert.ok(store.getMessages(th.id).some((m) => /would run a Fable model, but the Fable seat is on SAVE/.test(m.text)));
      await orch.handleMessage(th.id, "/o tidy the notes", { scheduled: true, overrideSave: true }); assert.equal(fable(), 1, calls.join());
      await orch.handleMessage(th.id, "/o tidy the notes", { chatText: "/o tidy the notes" }); assert.equal(fable(), 2, calls.join());
    } finally { store.close?.(); }
  });
});

describe("3: a one-round council never stays at \"combining the answers\"", () => {
  test("after a crash the open summary is closed, a finished one stays", () => {
    const r = { summary: { label: "Queen Bee", status: "running", text: "" } }; assert.equal(endOpenRecords(r, "interrupted"), 1); assert.deepEqual([r.summary.status, r.summary.error], ["interrupted", "interrupted"]);
    assert.equal(endOpenRecords({ summary: { status: "done", text: "x" } }, "failed"), 0); assert.equal(endOpenRecords({ summary: null }, "failed"), 0);
  });
  test("Stop while the summary is written", async () => {
    const ac = new AbortController(); const engine = createCouncilEngine({
      runSeat: async () => "my answer", summarize: () => { ac.abort(); return new Promise(() => {}); },
      getProviders: () => Object.fromEntries(["claude", "codex", "fable", "gemini", "gclaude"].map((id) => [id, { id, ...PROVIDER_CATALOG[id], available: true, enabled: true }])),
    });
    const r = await engine.runCouncil({ projectId: "p", topic: "Ship it?", contextText: "x", kind: "fac", signal: ac.signal });
    assert.equal(r.status, "cancelled", JSON.stringify(r).slice(0, 300)); assert.deepEqual([r.summary.status, r.summary.error], ["cancelled", "stopped"]); assert.doesNotMatch(JSON.stringify(engine.getRun(r.runId)), /"running"/);
  });
});

describe("4: a picture that could not be listed is never cleaned up", () => {
  const OWN = ["shot.png", "shot1.png", "shot2.png"];
  const project = () => { const root = workDir("rsds-w4-shot-"); for (const n of OWN) put(root, `shots/${n}`, `own ${n}`); return { root, out: tempDir("rsds-w4-out-") }; };
  const shoot = ({ root, out }, runCmd) => captureFrames({ pillar: { proof: { capture: { adapter: "command", cmd: process.execPath, args: ["render.mjs"], output: "shots/shot.png", width: 64, height: 64 } } }, cwd: root, outDir: out, toolchain: null, holds: () => [{ predicateId: "capture_ladder_rung", grantedBy: "user_click" }], runCmd });
  for (const [what, name, hits, code] of [["the folder cannot be read", "readdirSync", (p) => path.basename(p) === "shots", "EPERM"], ["one file cannot be looked at", "lstatSync", (p) => path.basename(p) === "shot1.png", "EACCES"], ["the main picture cannot be looked at", "lstatSync", (p) => path.basename(p) === "shot.png", "EIO"]]) test(`${what} (${code}): nothing is started and every picture stays`, async () => {
    const p = project(); let started = 0; let once = 0; const free = broken(name, (f) => hits(f) && once++ === 0, code); // it only fails for the first look: the clean-up would find the files again
    let r; try { r = await shoot(p, async () => { started++; return { ok: true }; }); } finally { free(); }
    assert.equal(once > 0, true); assert.equal(started, 0); assert.equal(r.reason, "capture_failed"); assert.match(r.detail, new RegExp(`${code}.*nothing was started`)); for (const n of OWN) assert.equal(read(p.root, `shots/${n}`), `own ${n}`);
  });
  test("a folder that is not there yet is simply empty", async () => {
    const root = workDir("rsds-w4-shot-"); const r = await shoot({ root, out: tempDir("rsds-w4-out-") }, async () => { put(root, "shots/shot.png", "new"); return { ok: true }; }); assert.equal(r.ok, true, JSON.stringify(r)); assert.deepEqual(r.frames.map((f) => f.buffer.toString()), ["new"]); assert.equal(has(root, "shots/shot.png"), false);
  });
  test("Godot's side files: a folder that cannot be listed ends the capture before the import", async () => {
    const root = workDir("rsds-w4-godot-"); put(root, "project.godot", "config_version=5\n[application]\nrun/main_scene=\"res://level.tscn\"\n"); put(root, "level.tscn", "[gd_scene format=3]\n[node name=\"Level\" type=\"Node2D\"]\n"); put(root, "art/a.png.import", "mine"); put(root, "art/a.png", "x");
    let started = 0; let armed = false; const real = fs.lstatSync; fs.lstatSync = function (p, ...o) { if (path.basename(String(p)) === ".godot") armed = true; return real.call(this, p, ...o); }; // the list is made right after the look at .godot
    const free = broken("readdirSync", (p) => armed && path.basename(p) === "art", "EACCES"); let r;
    try { r = await captureFrames({ pillar: { proof: { capture: { adapter: "godot", scene: "level.tscn" } } }, cwd: root, outDir: tempDir("rsds-w4-out-"), toolchain: { godot: { path: process.execPath } }, runCmd: async () => { started++; return { ok: true }; } }); } finally { free(); fs.lstatSync = real; }
    assert.equal(started, 0); assert.equal(r.reason, "capture_failed", JSON.stringify(r)); assert.match(r.detail, /EACCES.*nothing was started/); assert.equal(read(root, "art/a.png.import"), "mine");
  });
});

describe("5: what lies in a nested Git project is never written or deleted by an Undo", () => {
  const nest = (dir, rel) => { fs.mkdirSync(at(dir, rel), { recursive: true }); run(at(dir, rel), "init", "-q"); };
  const bare = (dir, rel) => fs.rmSync(at(dir, `${rel}/.git`), { recursive: true, force: true });
  async function turn(dir, change) { const s = createCheckpointService(); const b = await s.begin(dir); await change(); const cp = await s.end(b); assert.ok(cp); return { cp, undo: (nested) => restoreFiles(cp.root, cp.beforeTree, cp.afterTree, { beganAt: cp.beganAt, nested }) }; }
  test("left out before the turn, an ordinary folder after it: the user's files in it stay", async () => {
    const dir = repo({ "a.txt": "a\n" }); nest(dir, "vendor/lib"); put(dir, "vendor/lib/mine.txt", "mine"); put(dir, "vendor/lib/deep/x.txt", "mine too");
    const t = await turn(dir, () => { bare(dir, "vendor/lib"); put(dir, "b.txt", "bee"); }); assert.deepEqual(t.cp.omitted, ["vendor/lib"]);
    const r = await t.undo(t.cp.omitted); assert.deepEqual([r.removed, r.restored, r.kept, r.partial], [["b.txt"], [], [{ path: "vendor/lib", reason: "nested_repo" }], false]);
    assert.equal(read(dir, "vendor/lib/mine.txt"), "mine"); assert.equal(read(dir, "vendor/lib/deep/x.txt"), "mine too"); assert.match(keptSentence(r.kept), /Git projects of their own: vendor\/lib\./);
  });
  test("an ordinary folder in the turn, a Git project now: its files are not written over, with or without a commit", async () => {
    for (const commit of [false, true]) {
      const dir = repo({ "lib/a.txt": "old\n", "b.txt": "b\n" }); const t = await turn(dir, () => { put(dir, "lib/a.txt", "bee\n"); put(dir, "b.txt", "bee\n"); }); nest(dir, "lib"); if (commit) { run(at(dir, "lib"), "add", "-A"); run(at(dir, "lib"), "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "x"); } put(dir, "lib/a.txt", "newest\n");
      const r = await t.undo(commit ? [] : ["lib"]); assert.deepEqual([r.restored, r.kept], [["b.txt"], [{ path: "lib", reason: "nested_repo" }]]); assert.equal(read(dir, "lib/a.txt"), "newest\n");
    }
  });
  test("a Git project with commits that lost its .git in the turn keeps its files too, and names that only start alike are not protected", async () => {
    const dir = repo({ "a.txt": "a\n" }); nest(dir, "lib"); put(dir, "lib/x.txt", "work"); run(at(dir, "lib"), "add", "-A"); run(at(dir, "lib"), "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "x"); run(dir, "add", "-A"); run(dir, "commit", "-q", "-m", "lib");
    const t = await turn(dir, () => { bare(dir, "lib"); run(dir, "rm", "-q", "--cached", "lib"); put(dir, "library/b.txt", "bee"); }); const r = await t.undo([]); assert.deepEqual([r.removed, r.kept], [["library/b.txt"], [{ path: "lib", reason: "nested_repo" }]]); assert.equal(read(dir, "lib/x.txt"), "work");
  });
  test("a committed Git project added during the turn and later replaced by a regular file is not deleted by Undo", async () => {
    const dir = repo({ "a.txt": "a\n" });
    const t = await turn(dir, () => { nest(dir, "vendor"); put(dir, "vendor/x.txt", "v"); run(at(dir, "vendor"), "add", "-A"); run(at(dir, "vendor"), "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "v"); put(dir, "b.txt", "bee"); });
    fs.rmSync(at(dir, "vendor"), { recursive: true, force: true }); put(dir, "vendor", "my replacement file");
    const r = await t.undo([]); assert.deepEqual([r.removed, r.kept], [["b.txt"], [{ path: "vendor", reason: "nested_repo" }]]); assert.equal(read(dir, "vendor"), "my replacement file");
  });
  test("Honey Climb keeps them as well, and says why the folder is not exactly as before", async () => {
    const dir = repo({ "a.txt": "a\n" }); nest(dir, "lib"); put(dir, "lib/mine.txt", "mine"); const ws = createGitWorkspace({ root: dir }); const tree = await ws.checkpoint(); bare(dir, "lib"); put(dir, "a.txt", "try\n");
    await assert.rejects(ws.restore(tree), /could not be restored completely\. Kept, because they are Git projects of their own: lib$/); assert.equal(read(dir, "lib/mine.txt"), "mine"); assert.equal(read(dir, "a.txt"), "a\n");
  });
  test("the Undo button passes on what both checkpoints and the look right before it left out", async () => {
    const base = tempDir("rsds-w4-app-"); const dir = repo({ "a.txt": "a\n", "now/n.txt": "old\n" }, workDir("rsds-w4-undo-")); nest(dir, "lib"); put(dir, "lib/mine.txt", "mine");
    const app = await startServer({ port: 0, dataDir: path.join(base, "data"), homeDir: path.join(base, "home"), swarmStatePath: path.join(base, "swarm.json"), discover: async () => ({ at: 1, clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {} }), metricsOptions: { enabled: false }, startScheduler: false, liveSyncOptions: false, workTimerOptions: false, storageHygiene: false, localImageOptions: { allowHostDetect: false } });
    try {
      const post = async (p, body) => { const r = await fetch(app.url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); const j = await r.json(); assert.ok(r.ok, JSON.stringify(j)); return j; };
      const pr = await post("/api/projects", { name: "undo", path: dir }); const th = await post("/api/threads", { projectId: pr.id, title: "t" });
      const t = await turn(dir, () => { bare(dir, "lib"); put(dir, "a.txt", "bee\n"); put(dir, "now/n.txt", "bee\n"); }); pushCheckpoint(app.store, th.id, t.cp); nest(dir, "now"); put(dir, "now/n.txt", "newest\n");
      const r = await post(`/api/threads/${th.id}/checkpoints/${t.cp.checkpointId}/revert`, { confirm: true });
      assert.deepEqual(r.kept.map((k) => k.path).sort(), ["lib", "now"]); assert.deepEqual([read(dir, "a.txt"), read(dir, "lib/mine.txt"), read(dir, "now/n.txt")], ["a\n", "mine", "newest\n"]); assert.match(app.store.getMessages(th.id).at(-1).text, /Git projects of their own: /);
    } finally { await app.close(); }
  });
});

describe("6: discarding a staged deletion never writes over a newer file", () => {
  const status = (dir) => run(dir, "status", "--porcelain=v1", "-z", "-uall").split("\0").filter(Boolean).sort();
  test("a new file with the old name, ignored or not, and a link stay; once it is gone the old file comes back", async (t) => {
    for (const kind of ["file", "ignored", "link"]) {
      const dir = repo({ "a.txt": "old\n", "b.txt": "b\n" }); run(dir, "rm", "-q", "a.txt"); if (kind === "ignored") fs.writeFileSync(path.join(dir, ".git", "info", "exclude"), "a.txt\n");
      if (kind === "link") { try { fs.symlinkSync(at(dir, "b.txt"), at(dir, "a.txt"), "file"); } catch { t.diagnostic("this account may not create file links"); continue; } } else put(dir, "a.txt", "only copy\n");
      const was = status(dir); await assert.rejects(revertFiles(dir, { paths: ["a.txt"] }), (e) => e.status === 409 && /a newer file with the same name is in its place now/.test(e.message), kind); assert.deepEqual(status(dir), was); assert.equal(read(dir, "a.txt"), kind === "link" ? "b\n" : "only copy\n");
      fs.rmSync(at(dir, "a.txt")); await revertFiles(dir, { paths: ["a.txt"] }); assert.equal(read(dir, "a.txt"), "old\n"); assert.deepEqual(status(dir), []);
    }
  });
});

test("8: the log about a damaged file holds no piece of it", () => {
  const SECRET = "sk-ant-SECRET-1234567890"; let numbered = 0;
  for (const text of [SECRET, `{"apiKey":"${SECRET}"`, `{"apiKey":"${SECRET}",}`, `{"apiKey": ${SECRET}}`, `["${SECRET}" x]`, `${"[1,".repeat(40)}"${SECRET}" ${SECRET}`, `{"k":"${SECRET} in JSON at position 77"x`, `"${SECRET}"`, `{"a":"${SECRET}"}`]) {
    const dir = tempDir("rsds-w4-log-"); const file = path.join(dir, "keys.json"); fs.writeFileSync(file, text); const lines = [];
    createSafeJson({ file, what: "Your keys", decode: (j) => { if (!Array.isArray(j)) throw new Error(`unexpected ${JSON.stringify(j)}`); return j; }, adopt: () => {}, write: () => {}, log: (l) => lines.push(l) });
    assert.equal(lines.length, 1, text); assert.doesNotMatch(lines[0], /SECRET|sk-ant|1234567890|apiKey/); assert.match(lines[0], /^\[storage\] keys\.json is damaged \((?:bad JSON(?: near position \d+)?|not the expected shape)\)\. A copy is in backups\/\.$/); if (/position \d/.test(lines[0])) numbered++;
  }
  assert.ok(numbered > 0, "the place is named when the engine tells it");
});

describe("9: a link that is gone is a change, and what took its place is never removed", () => {
  const junction = (target, link) => fs.symlinkSync(target, link, "junction"); const list = (d) => d.changedInOwns.map((c) => `${c.status}:${c.relPath}${c.link ? ":link" : ""}${c.wasLink ? ":wasLink" : ""}`);
  async function studio({ old = false } = {}) {
    const dataDir = tempDir("rsds-w4-snap-data-"); const root = tempDir("rsds-w4-snap-"); const away = tempDir("rsds-w4-away-"); put(away, "theirs.txt", "theirs"); put(root, "src/a.txt", "A"); put(root, "docs/r.md", "R"); for (const l of ["src/gone", "src/file", "src/folder", "src/same", "docs/gone", "docs/folder"]) junction(away, at(root, l));
    const s = await createSnapshot({ dataDir, projectPath: root, owns: ["src"] }); assert.equal(s.ok, true, s.message);
    if (old) { const m = JSON.parse(fs.readFileSync(s.manifestPath, "utf8")); delete m.links; m.skipped.push({ relPath: "src/node_modules/x", reason: "link" }); m.outside = m.outside.filter((x) => x[1] !== "link"); fs.writeFileSync(s.manifestPath, JSON.stringify(m)); }
    for (const l of ["src/gone", "src/file", "src/folder", "docs/gone", "docs/folder"]) fs.unlinkSync(at(root, l)); put(root, "src/file", "new file"); put(root, "src/folder/n.txt", "new"); put(root, "docs/folder/n.txt", "new");
    return { dataDir, root, away, id: s.snapshotId, diff: () => compareSnapshot({ dataDir, snapshotId: s.snapshotId }) };
  }
  for (const old of [false, true]) test(`deleted, replaced by a file, replaced by a folder${old ? " (copies of an older version)" : ""}`, async () => {
    const p = await studio({ old }); const d = await p.diff(); assert.equal(d.ok, true); assert.deepEqual(list(d), ["modified:src/file:wasLink", "deleted:src/folder:wasLink", "added:src/folder/n.txt", "deleted:src/gone:wasLink"]);
    if (!old) { assert.match(d.changedInOwns[0].beforeHash, /^[a-f0-9]{64}$/); assert.deepEqual(d.outsideChanges.map((c) => `${c.status}:${c.relPath}`), ["deleted:docs/folder", "added:docs/folder/n.txt", "deleted:docs/gone"]); }
    const paths = d.changedInOwns.map((c) => c.relPath); const r = await restoreSelectedFiles({ dataDir: p.dataDir, snapshotId: p.id, selectedPaths: paths, expectedHashes: Object.fromEntries(d.changedInOwns.map((c) => [c.relPath, c.afterHash])) });
    assert.equal(r.status, "partial"); assert.deepEqual(r.restored, []); assert.deepEqual(r.skipped.map((s) => [s.relPath, s.reason]), paths.map((x) => [x, "link"])); assert.equal(read(p.root, "src/file"), "new file"); assert.equal(read(p.root, "src/folder/n.txt"), "new"); assert.deepEqual(fs.readdirSync(p.away), ["theirs.txt"]);
  });
  test("a climb that removed a link is not rolled back by itself, and the card says what was there", async () => {
    const p = await studio(); const d = await p.diff(); const r = await rollbackClimbAttempt({ dataDir: p.dataDir, snapshotId: p.id, handsOffConsent: true, namedFiles: ["src/file"], expectedHashes: { "src/file": d.changedInOwns[0].afterHash } }); assert.equal(r.parked, true); assert.equal(read(p.root, "src/file"), "new file");
    const html = restoreCardHtml({ snapshotId: "s", open: true, diff: d }); assert.match(html, /src\/gone<\/code><small>a link to another place → deleted/);
  });
});

describe("10: long lines without an end cost time by their length, not by its square", () => {
  const url = (m) => pathToFileURL(path.join(import.meta.dirname, "..", "server", m)).href;
  /** Best of 5 at n and at 8n, in a child with a hard stop. Linear is 8 times, quadratic 64. */
  function growth(module, body, n) {
    const code = `const M = await import(${JSON.stringify(url(module))}); const run = ${body}; const time = (k) => { let best = Infinity; for (let i = 0; i < 5; i++) { const t = performance.now(); run(M, k); best = Math.min(best, performance.now() - t); } return best; }; time(${n}); console.log(JSON.stringify([time(${n}), time(${8 * n})])); process.exit(0);`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 20_000, windowsHide: true }); assert.equal(r.error, undefined, `stopped by the hard limit: ${r.error?.message}`); assert.equal(r.status, 0, r.stderr.slice(-600)); return JSON.parse(r.stdout.trim().split("\n").at(-1));
  }
  const PATHS = ["'\"C:/' + 'a'.repeat(k)", "'\"C:/' + 'a/'.repeat(k / 2)", "'\"C:/'.repeat(k / 4)", "'\"\\\\\\\\'.repeat(k / 3)", "'C:/Users/' + 'a '.repeat(k / 2)", "'C:' + '/'.repeat(k)", "\"'<home>\" + 'b c'.repeat(k / 3) + '\"'"];
  const FIELDS = ["'RECOMMENDED: a' + ' '.repeat(k) + 'b'", "'RECOMMENDED:' + ' '.repeat(k)", "'RECOMMENDED: a' + ' |'.repeat(k / 2) + 'b'", "'RECOMMENDED: ' + '| A'.repeat(k / 3)", "'RECOMMENDED: a |' + ' '.repeat(k) + 'WHY ' + ' '.repeat(k)", "'RECOMMENDED: ' + 'WHY '.repeat(k / 4)"];
  for (const [name, module, call, texts] of [["withoutPaths", "studio_reports.mjs", "M.withoutPaths(t)", PATHS], ["council labels", "council_stages.mjs", "M.stageOutcome('look_and_design', { finalText: t })", FIELDS]]) test(`${name}: 8,000 characters take a few milliseconds, 64,000 about 8 times as long`, () => {
    for (const text of texts) { const [small, big] = growth(module, `(M, k) => { const t = ${text}; ${call}; }`, 8000); assert.ok(small < 15, `${text}: ${small.toFixed(1)} ms`); assert.ok(big < 20 || big / small < 24, `${text}: ${small.toFixed(1)} ms -> ${big.toFixed(1)} ms`); }
  });
  test("the answers are what they were", () => {
    const W = (...p) => p.join("\\");
    for (const [t, want] of [[`open "${W("C:", "a b", "c.txt")}" now`, 'open "c.txt" now'], [`'${W("D:", "x", "y z.gd").replaceAll("\\", "/")}'`, "'y z.gd'"], [`"${W("", "", "?", "C:", "x", "y.txt")}"`, '"y.txt"'], [`"${W("", "", "nas", "share", "f.txt")}"`, '"f.txt"'], ['"C:/"', '""'], ['"C:/one"', '"one"'], ['"C:/dir/"', '""'], [`"C:/a' and "${W("D:", "b", "c").replaceAll("\\", "/")}"`, `"C:/a' and "c"`], ['"C:/a\n/b"', '"C:/a\n/b"'], ['"a/b/c"', '"a/b/c"'], ['"C:/a/$&" "C:/b/$1"', '"$&" "$1"']]) assert.equal(withoutPaths(t), want, t);
    const pick = (t) => stageOutcome("look_and_design", { finalText: t }).recommendation;
    for (const [t, want] of [["RECOMMENDED: a | b | WHY: c", ["a | b", "c"]], ["RECOMMENDED:  a  |  WHY:  c  |", ["a", "c"]], ["RECOMMENDED: a WHY: c", ["a", "c"]], ["RECOMMENDED: a | COST: 5 | WHY: c | NOTE: d", ["a", "c"]], ["RECOMMENDED: a", ["a", ""]], ["RECOMMENDED: a | WHY:", ["a", ""]]]) assert.deepEqual([pick(t).choice, pick(t).why], want, t); assert.equal(pick("RECOMMENDED: | WHY: c"), null);
  });
});

describe("11: two triggers for one update install once", () => {
  function rig() {
    let end; const log = []; const s = { working: 1, installs: 0, log };
    const orchestrator = { workingCount: () => s.working, updateTeardownCount: () => 1, setUpdateHold() {}, updateTeardown: () => new Promise((r) => { end = r; }), captureUpdateResume: () => { log.push("capture"); return { threads: [] }; }, haltForUpdate: async () => { log.push("halt"); await new Promise((r) => setTimeout(r, 5)); return {}; }, resumeAfterUpdate() {} };
    const store = { getProtocol: () => "normal", setUpdateResume() {}, takeUpdateResume() {} }; const installer = { preflight: () => ({ latest: "9.9.9" }), busy: () => false, progress: () => ({}), cancel() {}, install() { s.installs++; } };
    s.gate = createUpdateGate({ orchestrator, store, installer, defer: (fn) => fn() }); s.end = (r) => end(r); return s;
  }
  test("Restart now twice, and Restart now together with the last bee that finishes", async () => {
    for (const second of [(s) => s.gate.restartNow(), (s) => { s.working = 0; s.gate.check(); }]) {
      const s = rig(); s.gate.request(); const both = [s.gate.restartNow(), second(s)]; s.end({ ok: true }); await Promise.all(both); await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual([s.installs, s.log], [1, ["capture", "halt"]]); assert.equal(s.gate.view().phase, "installing");
    }
  });
  test("Cancel in the moment the teardown ends still wins", async () => { const s = rig(); s.gate.request(); const p = s.gate.restartNow(); s.end({ ok: true }); s.gate.cancel(); await p; assert.deepEqual([s.installs, s.log.includes("halt"), s.gate.view().phase], [0, false, "idle"]); });
});

describe("12: a film needs its pictures, and a file of nothing but tiny parts ends", () => {
  const moov = box("moov", box("mvhd", Buffer.alloc(100))); const moof = box("moof", Buffer.alloc(40)); const mdat = box("mdat", Buffer.alloc(50)); const open = Buffer.concat([Buffer.from([0, 0, 0, 0]), Buffer.from("mdat"), Buffer.alloc(30)]);
  const problem = (parts, mime = "video/mp4") => mediaProblem(Buffer.concat(parts), mime);
  test("an empty mdat, or a moof without one, holds no picture or sound", () => {
    for (const mime of ["video/mp4", "video/quicktime", "audio/mp4"]) for (const parts of [[moov, box("mdat")], [box("mdat"), moov], [moov, moof], [moov, moof, box("mdat")], [moov, open.subarray(0, 8)]]) assert.equal(problem(parts, mime), "it holds no picture or sound");
    const wide = Buffer.alloc(16); wide.writeUInt32BE(1); wide.write("mdat", 4); wide.writeBigUInt64BE(16n, 8); assert.equal(problem([moov, wide]), "it holds no picture or sound");
    for (const parts of [[moov, mdat], [moov, moof, mdat, moof, mdat], [moov, box("mdat"), mdat], [moov, open], [moov, moof, open]]) assert.equal(problem(parts), null); assert.equal(mediaProblem(mp4Bytes(1), "video/mp4"), null);
  });
  test("more than a million parts are refused in PNG and JPEG", () => {
    const part = Buffer.alloc(12); part.write("teXt", 4); const ihdr = Buffer.alloc(25); ihdr.writeUInt32BE(13); ihdr.write("IHDR", 4); ihdr.writeUInt32BE(1, 8); ihdr.writeUInt32BE(1, 12); ihdr[16] = 8; ihdr[17] = 2;
    const png = (n) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]), ihdr, Buffer.alloc(12 * n, part)]); assert.equal(mediaProblem(png(1_000_002), "image/png"), "it is damaged"); assert.equal(mediaProblem(png(1000), "image/png"), "it ends too early");
    const jpeg = jpegBytes(); const filled = (n) => Buffer.concat([jpeg.subarray(0, 2), Buffer.alloc(n), jpeg.subarray(2)]); assert.equal(mediaProblem(filled(1_000_002), "image/jpeg"), "it is damaged"); assert.equal(mediaProblem(filled(1000), "image/jpeg"), null);
  });
});
