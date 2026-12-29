// v1.1.10, wave 1D (HST-35): Undo, Honey Climb, Studio file copies and proof pictures never cost the user a file.
// B-01, B-02, B-03, B-25, B-27, B-33, B-48, B-49, B-50, B-51, B-61. Real Git projects in temporary folders.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { changedFiles, checkpointTree, createCheckpointService, git, keptSentence, pushCheckpoint, restoreFiles, snapshotTree } from "../server/checkpoints.mjs";
import { createGitWorkspace } from "../server/hill_climb.mjs";
import { startServer } from "../server/index.mjs";
import { captureFrames, createCaptureStore, hashFiles } from "../server/proof_capture.mjs";
import { compareSnapshot, createSnapshot, inspectRestoreJournal, restoreSelectedFiles, rollbackClimbAttempt } from "../server/scoped_snapshots.mjs";
import { findConflictMarkers } from "../server/studio.mjs";
import { restoreCardHtml } from "../web/hill_card.js";
import { tempDir } from "./temp_dirs.mjs";
import { workDir } from "./work_dirs.mjs";

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const at = (dir, rel) => path.join(dir, ...rel.split("/"));
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(at(dir, rel)), { recursive: true }); fs.writeFileSync(at(dir, rel), text); };
const read = (dir, rel) => fs.readFileSync(at(dir, rel), "utf8");
const has = (dir, rel) => fs.existsSync(at(dir, rel));
const drop = (dir, rel) => fs.rmSync(at(dir, rel), { recursive: true, force: true });
const run = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
/** A Git project whose settings do not depend on this PC. */
function repo(files = {}, config = {}, base = tempDir("rsds-undo-")) {
  const dir = path.join(base, "project"); fs.mkdirSync(dir);
  run(dir, "init", "-q");
  for (const [k, v] of Object.entries({ "user.name": "t", "user.email": "t@example.invalid", "core.autocrlf": "false", "core.excludesFile": path.join(base, "none"), ...config })) run(dir, "config", k, v);
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  run(dir, "add", "-A"); run(dir, "commit", "-q", "-m", "start", "--allow-empty");
  return dir;
}
/** One bee turn exactly as the app saves it, then its Undo. */
async function turn(dir, change) {
  const service = createCheckpointService(); const begun = await service.begin(dir); assert.ok(begun, "the turn could be saved");
  await change(); const cp = await service.end(begun); assert.ok(cp, "the turn changed something");
  return { cp, undo: (o = {}) => restoreFiles(cp.root, cp.beforeTree, cp.afterTree, { lfPaths: cp.lfPaths ?? null, beganAt: cp.beganAt ?? null, ...o }) };
}
const names = (r) => ({ restored: r.restored.slice().sort(), removed: r.removed.slice().sort(), kept: r.kept.map((k) => `${k.reason}:${k.path}`).sort(), failed: r.failed.map((f) => f.path).sort() });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

describe("B-01: Undo keeps what the user's ignore rules covered before the turn", () => {
  test("a bee removes .env from .gitignore: Undo puts .gitignore back and keeps the user's .env", async () => {
    const dir = repo({ ".gitignore": ".env\nbuild/\n", "a.txt": "a\n", "app/.gitignore": "local.json\n", "app/x.txt": "x\n" });
    put(dir, ".env", "SECRET=mine"); put(dir, "build/out.bin", "mine"); put(dir, "app/local.json", "{}"); put(dir, "app/deep/local.json", "{1}");
    const t = await turn(dir, () => { put(dir, ".gitignore", ""); drop(dir, "app/.gitignore"); put(dir, "made.txt", "bee"); });
    const r = await t.undo();
    assert.deepEqual(names(r), { restored: [".gitignore", "app/.gitignore"], removed: ["made.txt"], kept: [".env", "app/deep/local.json", "app/local.json", "build/out.bin"].map((p) => `ignored_before:${p}`), failed: [] });
    assert.equal(r.partial, false);
    assert.equal(read(dir, ".env"), "SECRET=mine"); assert.equal(read(dir, "build/out.bin"), "mine"); assert.equal(read(dir, "app/deep/local.json"), "{1}");
    assert.match(keptSentence(r.kept), /ignore rules already covered them before this turn: .*\.env/);
  });
  test(".git/info/exclude, the user's own ignore file and names with odd characters count too", async () => {
    const base = tempDir("rsds-undo-"); put(base, "mine.ignore", "*.key\n");
    const dir = repo({ ".gitignore": "[[]x[]]*.log\n\u00fcber*\n:odd.txt\n".replace(":odd.txt\n", process.platform === "win32" ? "" : ":odd.txt\n"), "a.txt": "a\n" }, { "core.excludesFile": path.join(base, "mine.ignore").replace(/\\/g, "/") }, base);
    fs.mkdirSync(at(dir, ".git/info"), { recursive: true }); fs.writeFileSync(at(dir, ".git/info/exclude"), "private.txt\n");
    const mine = ["private.txt", "my.key", "[x]1.log", "\u00fcber mich.txt"]; for (const f of mine) put(dir, f, f);
    const t = await turn(dir, () => { put(dir, ".gitignore", "!*\n"); for (const f of mine) run(dir, "add", "-f", "--", f); put(dir, "new.txt", "bee"); });
    const r = await t.undo();
    assert.deepEqual(r.kept.map((k) => k.path).sort(), mine.slice().sort()); assert.deepEqual(r.removed, ["new.txt"]);
    for (const f of mine) assert.equal(read(dir, f), f);
  });
  test("when the old rules cannot be checked no added file is deleted, and Undo can be tried again", async () => {
    const dir = repo({ "a.txt": "a\n" }); const t = await turn(dir, () => { put(dir, "a.txt", "bee\n"); put(dir, "made.txt", "bee"); });
    const real = fs.mkdtempSync; fs.mkdtempSync = (p, ...o) => { if (String(p).includes("hmd-ignore-")) throw new Error("no space left"); return real(p, ...o); };
    let r; try { r = await t.undo(); } finally { fs.mkdtempSync = real; }
    assert.equal(r.partial, true); assert.deepEqual(names(r), { restored: ["a.txt"], removed: [], kept: [], failed: ["made.txt"] }); assert.match(r.failed[0].error, /^not deleted/); assert.ok(has(dir, "made.txt"));
    const again = await t.undo({ onlyPaths: ["made.txt"] }); assert.deepEqual(again.removed, ["made.txt"]); assert.equal(again.partial, false);
  });
});

describe("B-02: a rename that only changes the letter case", () => {
  const sameDisk = (dir) => { put(dir, "case-probe", ""); const same = has(dir, "CASE-PROBE"); drop(dir, "case-probe"); return same; };
  test("file and folder keep their content and get the old spelling back", async (t0) => {
    const dir = repo({ "Readme.md": "text\n", "Src/Main.js": "main\n", "Src/b.js": "b\n" }); if (!sameDisk(dir)) return t0.skip("this disk tells upper and lower case apart");
    run(dir, "config", "core.ignorecase", "false");
    const t = await turn(dir, () => { fs.renameSync(at(dir, "Readme.md"), at(dir, "README.md")); fs.renameSync(at(dir, "Src"), at(dir, "tmp1")); fs.renameSync(at(dir, "tmp1"), at(dir, "src")); fs.renameSync(at(dir, "src/Main.js"), at(dir, "src/main.js")); run(dir, "rm", "-r", "-q", "--cached", "."); });
    const r = await t.undo();
    assert.equal(r.partial, false, JSON.stringify(r.failed)); assert.deepEqual(r.removed, []);
    assert.equal(read(dir, "Readme.md"), "text\n"); assert.equal(read(dir, "Src/Main.js"), "main\n"); assert.equal(read(dir, "Src/b.js"), "b\n");
    assert.deepEqual(fs.readdirSync(dir).filter((n) => /readme|src/i.test(n)).sort(), ["Readme.md", "Src"]); assert.deepEqual(fs.readdirSync(at(dir, "Src")).sort(), ["Main.js", "b.js"]);
  });
  test("when the old name could not be restored the only copy stays, also on a retry", async (t0) => {
    const dir = repo({ "Notes.txt": "old\n" }); if (!sameDisk(dir)) return t0.skip("this disk tells upper and lower case apart");
    run(dir, "config", "core.ignorecase", "false");
    const t = await turn(dir, () => { fs.renameSync(at(dir, "Notes.txt"), at(dir, "notes.txt")); put(dir, "notes.txt", "bee\n"); run(dir, "rm", "-q", "--cached", "Notes.txt"); });
    const broken = async (args, o) => (args.includes("checkout-index") ? { ok: false, code: 1, stdout: "", stderr: "disk error" } : git(args, o));
    for (const onlyPaths of [null, ["notes.txt", "Notes.txt"]]) {
      const r = await t.undo({ runGit: broken, onlyPaths }); assert.equal(r.partial, true); assert.deepEqual(r.removed, []); assert.equal(read(dir, "Notes.txt"), "bee\n");
    }
    const r = await t.undo(); assert.equal(r.partial, false); assert.equal(read(dir, "Notes.txt"), "old\n"); assert.ok(fs.readdirSync(dir).includes("Notes.txt"));
  });
  test("two different files whose names differ only in case are treated as two files", async (t0) => {
    const dir = repo({ "a.txt": "a\n" }); if (sameDisk(dir)) return t0.skip("needs a disk that tells upper and lower case apart");
    const t = await turn(dir, () => { drop(dir, "a.txt"); put(dir, "A.txt", "bee"); });
    const r = await t.undo(); assert.deepEqual(names(r), { restored: ["a.txt"], removed: ["A.txt"], kept: [], failed: [] });
  });
});

describe("B-27, B-61: line endings come back as they were", () => {
  const LF = "one\ntwo\n"; const CRLF = "one\r\ntwo\r\n";
  const files = { "lf.txt": LF, "crlf.txt": CRLF, "gone.txt": LF, "same.txt": LF };
  const change = (dir) => { put(dir, "lf.txt", "bee\n"); put(dir, "crlf.txt", "bee\r\n"); drop(dir, "gone.txt"); };
  for (const [what, config, extra] of [["core.autocrlf=true", { "core.autocrlf": "true" }, {}], ["core.eol=crlf with text=auto", { "core.eol": "crlf" }, { ".gitattributes": "* text=auto\n" }]]) {
    test(`${what}: Undo, Undo again and Undo once more are exact to the byte`, async () => {
      const dir = repo({ ...files, ...extra }, config); const t = await turn(dir, () => change(dir));
      assert.deepEqual(t.cp.lfPaths.slice().sort(), ["gone.txt", "lf.txt"], "only changed files are remembered");
      const service = createCheckpointService(); const begun = await service.begin(dir);
      const r = await t.undo(); assert.equal(r.partial, false);
      assert.deepEqual([read(dir, "lf.txt"), read(dir, "crlf.txt"), read(dir, "gone.txt"), read(dir, "same.txt")], [LF, CRLF, LF, LF]);
      const undo = await service.end(begun); await restoreFiles(undo.root, undo.beforeTree, undo.afterTree, { lfPaths: undo.lfPaths, beganAt: undo.beganAt });
      assert.deepEqual([read(dir, "lf.txt"), read(dir, "crlf.txt"), has(dir, "gone.txt")], ["bee\n", "bee\r\n", false]);
    });
  }
  test("Honey Climb puts a rejected try back with the same line endings", async () => {
    const dir = repo(files, { "core.autocrlf": "true" }); const ws = createGitWorkspace({ root: dir }); const tree = await ws.checkpoint(); change(dir); await ws.restore(tree);
    assert.deepEqual([read(dir, "lf.txt"), read(dir, "crlf.txt"), read(dir, "gone.txt")], [LF, CRLF, LF]);
  });
  test("* text eol=crlf in .gitattributes still wins, and a project without conversion remembers nothing", async () => {
    const dir = repo({ ".gitattributes": "*.bat text eol=crlf\n", "run.bat": CRLF }, { "core.autocrlf": "true" }); const t = await turn(dir, () => put(dir, "run.bat", "bee\r\n")); await t.undo(); assert.equal(read(dir, "run.bat"), CRLF);
    const plain = repo({ "a.txt": LF }); const p = await turn(plain, () => put(plain, "a.txt", "bee\n")); assert.equal(p.cp.lfPaths, undefined); await p.undo(); assert.equal(read(plain, "a.txt"), LF);
  });
  test("a record from an older version still works", async () => {
    const dir = repo(files, { "core.autocrlf": "true" }); const t = await turn(dir, () => put(dir, "lf.txt", "bee\n")); const r = await t.undo({ lfPaths: null, beganAt: null });
    assert.deepEqual(r.restored, ["lf.txt"]); assert.equal(read(dir, "lf.txt"), LF, "the file on disk decides");
  });
});

describe("B-33, B-50: Git projects inside the project", () => {
  test("an empty nested Git project no longer switches Undo off, and is named", async () => {
    const dir = repo({ "a.txt": "a\n" }); fs.mkdirSync(at(dir, "vendor/empty lib"), { recursive: true }); run(at(dir, "vendor/empty lib"), "init", "-q"); put(dir, "vendor/empty lib/mine.txt", "mine");
    assert.equal((await snapshotTree(dir)).ok, false, "a bee's work is never saved with a folder missing");
    const s = await checkpointTree(dir); assert.equal(s.ok, true); assert.deepEqual(s.omitted, ["vendor/empty lib"]);
    const t = await turn(dir, () => put(dir, "a.txt", "bee\n")); assert.deepEqual(t.cp.omitted, ["vendor/empty lib"]);
    const r = await t.undo(); assert.deepEqual(r.restored, ["a.txt"]); assert.equal(read(dir, "vendor/empty lib/mine.txt"), "mine");
    const ws = createGitWorkspace({ root: dir }); const tree = await ws.checkpoint(); put(dir, "a.txt", "try\n"); await ws.restore(tree); assert.equal(read(dir, "a.txt"), "a\n");
  });
  test("a nested project with commits that the turn made is kept and reported", async () => {
    const dir = repo({ "a.txt": "a\n" });
    const t = await turn(dir, () => { fs.mkdirSync(at(dir, "lib")); run(at(dir, "lib"), "init", "-q"); put(dir, "lib/x.txt", "work"); run(at(dir, "lib"), "add", "-A"); run(at(dir, "lib"), "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "x"); put(dir, "b.txt", "bee"); });
    const r = await t.undo(); assert.deepEqual(names(r), { restored: [], removed: ["b.txt"], kept: ["nested_repo:lib"], failed: [] }); assert.equal(r.partial, false);
    assert.equal(read(dir, "lib/x.txt"), "work"); assert.ok(has(dir, "lib/.git")); assert.match(keptSentence(r.kept), /Git projects of their own: lib/);
  });
});

describe("B-49, B-51: folders", () => {
  test("a folder that took a file's place is only replaced when every file in it is the turn's", async () => {
    const dir = repo({ ".gitignore": "*.log\n", "note": "text\n" });
    const t = await turn(dir, () => { drop(dir, "note"); put(dir, "note/bee.txt", "bee"); });
    put(dir, "note/mine.log", "mine");
    const r = await t.undo(); assert.equal(r.partial, true); assert.deepEqual(r.failed.map((f) => f.path), ["note"]); assert.match(r.failed[0].error, /now holds note\/mine\.log/); assert.equal(read(dir, "note/mine.log"), "mine");
    drop(dir, "note/mine.log"); const again = await t.undo({ onlyPaths: ["note"] }); assert.equal(again.partial, false); assert.equal(read(dir, "note"), "text\n");
  });
  test("only empty folders made by the turn are removed; without the time of the turn it is as before", async () => {
    const make = async () => { const dir = repo({ "a.txt": "a\n" }); fs.mkdirSync(at(dir, "mine/empty"), { recursive: true }); await pause(30); return { dir, t: await turn(dir, () => { put(dir, "mine/empty/bee.txt", "x"); put(dir, "fresh/deep/bee.txt", "x"); }) }; };
    const [a, b] = await Promise.all([make(), make()]);
    await a.t.undo(); assert.ok(has(a.dir, "mine/empty"), "it was there before the turn"); assert.ok(!has(a.dir, "fresh"));
    await b.t.undo({ beganAt: null }); assert.ok(!has(b.dir, "mine")); assert.ok(!has(b.dir, "fresh"));
  });
});

test("the Undo button says in the chat what it kept, and kept files do not make it partial", async () => {
  const base = tempDir("rsds-undo-app-"); const dir = repo({ ".gitignore": ".env\n", "a.txt": "a\n" }, {}, workDir("rsds-undo-"));
  const app = await startServer({ port: 0, dataDir: path.join(base, "data"), homeDir: path.join(base, "home"), swarmStatePath: path.join(base, "swarm.json"), discover: async () => ({ at: 1, clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {} }), metricsOptions: { enabled: false }, startScheduler: false, liveSyncOptions: false, workTimerOptions: false, storageHygiene: false, localImageOptions: { allowHostDetect: false } });
  try {
    const post = async (p, body) => { const r = await fetch(app.url + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); const j = await r.json(); assert.ok(r.ok, JSON.stringify(j)); return j; };
    const pr = await post("/api/projects", { name: "undo", path: dir }); const th = await post("/api/threads", { projectId: pr.id, title: "t" });
    put(dir, ".env", "SECRET=mine"); const t = await turn(dir, () => { put(dir, ".gitignore", ""); put(dir, "b.txt", "bee"); }); pushCheckpoint(app.store, th.id, t.cp);
    const r = await post(`/api/threads/${th.id}/checkpoints/${t.cp.checkpointId}/revert`, { confirm: true });
    assert.equal(r.ok, true); assert.deepEqual(r.kept, [{ path: ".env", reason: "ignored_before" }]); assert.equal(read(dir, ".env"), "SECRET=mine"); assert.ok(!has(dir, "b.txt"));
    assert.match(app.store.getMessages(th.id).at(-1).text, /Kept, because your ignore rules already covered them before this turn: \.env\./); assert.ok(app.store.getThread(th.id).checkpoints.find((c) => c.checkpointId === t.cp.checkpointId).revertedAt);
    await post(`/api/threads/${th.id}/checkpoints/${r.undoCheckpoint.checkpointId}/revert`, { confirm: true }); assert.equal(read(dir, "b.txt"), "bee", "Undo again"); assert.equal(read(dir, ".gitignore"), "");
  } finally { await app.close(); }
});

// ================================================================================================ Studio file copies
async function studio(files = { "src/a.txt": "A", "src/b.txt": "B", "src/deep/c.txt": "C", "docs/r.md": "R" }, before = () => {}) {
  const dataDir = tempDir("rsds-snap-data-"); const root = tempDir("rsds-snap-"); const away = tempDir("rsds-snap-away-"); put(away, "secret.txt", "theirs");
  for (const [rel, text] of Object.entries(files)) put(root, rel, text);
  before(root, away); const s = await createSnapshot({ dataDir, projectPath: root, owns: ["src"] }); assert.equal(s.ok, true, s.message);
  const diff = () => compareSnapshot({ dataDir, snapshotId: s.snapshotId });
  const restore = async (selectedPaths, hashes = null) => restoreSelectedFiles({ dataDir, snapshotId: s.snapshotId, selectedPaths, expectedHashes: hashes || Object.fromEntries((await diff()).changedInOwns.map((c) => [c.relPath, c.afterHash])) });
  return { dataDir, root, away, id: s.snapshotId, manifest: s.manifestPath, diff, restore };
}
const junction = (target, link) => fs.symlinkSync(target, link, "junction");
const list = (d) => d.changedInOwns.map((c) => `${c.status}:${c.relPath}${c.link ? ":link" : ""}`);

describe("B-25: new links are changes, and are never followed", () => {
  test("a new junction is listed inside and outside the folders, and only the link itself is removed", async () => {
    const p = await studio(); junction(p.away, at(p.root, "src/out")); junction(p.away, at(p.root, "docs/out")); junction(p.away, at(p.root, "src/node_modules"));
    const d = await p.diff(); assert.equal(d.ok, true); assert.deepEqual(list(d), ["added:src/out:link"]); assert.match(d.changedInOwns[0].afterHash, /^[a-f0-9]{64}$/); assert.deepEqual(d.outsideChanges, [{ relPath: "docs/out", status: "added" }]);
    assert.doesNotMatch(JSON.stringify(d), /secret/); assert.ok(!JSON.stringify(d).includes(path.basename(p.away)), "the place itself is not shown");
    const r = await p.restore(["src/out"]); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(fs.existsSync(at(p.root, "src/out")), false); assert.equal(read(p.away, "secret.txt"), "theirs");
    assert.deepEqual(list(await p.diff()), []);
  });
  test("a link that points somewhere else now is a change, but it cannot be put back; an unchanged one is no change", async () => {
    const other = tempDir("rsds-snap-other-"); const p = await studio(undefined, (root, away) => { junction(away, at(root, "src/old")); junction(away, at(root, "src/same")); });
    assert.deepEqual(list(await p.diff()), []); fs.unlinkSync(at(p.root, "src/old")); junction(other, at(p.root, "src/old"));
    assert.deepEqual(list(await p.diff()), ["modified:src/old:link"]); const r = await p.restore(["src/old"]); assert.equal(r.skipped[0].reason, "link"); assert.ok(fs.lstatSync(at(p.root, "src/old")).isSymbolicLink());
  });
  test("a link in the place of a saved folder or file: the saved files come back, the other place is untouched", async () => {
    const p = await studio(); drop(p.root, "src/deep"); put(p.away, "c.txt", "theirs too"); junction(p.away, at(p.root, "src/deep")); drop(p.root, "src/b.txt"); junction(p.away, at(p.root, "src/b.txt"));
    const d = await p.diff(); assert.deepEqual(list(d), ["modified:src/b.txt:link", "added:src/deep:link", "deleted:src/deep/c.txt"]);
    const alone = await p.restore(["src/deep/c.txt"]); assert.equal(alone.skipped[0].reason, "link"); assert.equal(read(p.away, "c.txt"), "theirs too");
    const r = await p.restore(["src/deep/c.txt", "src/deep", "src/b.txt"]); assert.equal(r.ok, true, JSON.stringify(r)); assert.deepEqual(r.restored.map((x) => x.relPath), ["src/deep/c.txt", "src/deep", "src/b.txt"]);
    assert.equal(read(p.root, "src/deep/c.txt"), "C"); assert.equal(read(p.root, "src/b.txt"), "B"); assert.deepEqual(fs.readdirSync(p.away).sort(), ["c.txt", "secret.txt"]); assert.equal(read(p.away, "c.txt"), "theirs too");
    assert.equal((await inspectRestoreJournal({ journalPath: r.journalPath })).status, "complete");
  });
  test("a link that was swapped after the review is a conflict and stays", async () => {
    const p = await studio(); const other = tempDir("rsds-snap-other-"); junction(p.away, at(p.root, "src/out")); const hashes = { "src/out": (await p.diff()).changedInOwns[0].afterHash };
    fs.unlinkSync(at(p.root, "src/out")); junction(other, at(p.root, "src/out")); const r = await p.restore(["src/out"], hashes); assert.equal(r.skipped[0].conflict, true); assert.ok(fs.lstatSync(at(p.root, "src/out")).isSymbolicLink());
  });
  test("copies saved by an older version report only links whose name is new", async () => {
    const p = await studio(undefined, (root, away) => { junction(away, at(root, "src/old")); junction(away, at(root, "docs/old")); }); const m = JSON.parse(fs.readFileSync(p.manifest, "utf8")); delete m.links; m.outside = m.outside.filter((x) => x[1] !== "link"); fs.writeFileSync(p.manifest, JSON.stringify(m));
    junction(p.away, at(p.root, "src/new")); const d = await p.diff(); assert.deepEqual(list(d), ["added:src/new:link"]); assert.deepEqual(d.outsideChanges, []);
  });
  test("a climb whose try left a link anywhere else is not rolled back by itself", async () => {
    const p = await studio(); put(p.root, "src/a.txt", "try"); junction(p.away, at(p.root, "src/out"));
    const r = await rollbackClimbAttempt({ dataDir: p.dataDir, snapshotId: p.id, handsOffConsent: true, namedFiles: ["src/a.txt"], expectedHashes: { "src/a.txt": sha("try") } }); assert.equal(r.reason, "changes_outside_named_files"); assert.deepEqual(r.paths, ["src/out"]); assert.equal(read(p.root, "src/a.txt"), "try");
  });
  test("the work hash and the conflict check look at the link, not through it", (t) => {
    const root = tempDir("rsds-link-"); const away = tempDir("rsds-link-away-"); put(away, "x.txt", "<<<<<<< a\n1\n=======\n2\n>>>>>>> b\n");
    try { fs.symlinkSync(at(away, "x.txt"), at(root, "x.txt"), "file"); } catch { return t.skip("this account may not create file links"); }
    const one = hashFiles(root, ["x.txt"]); put(away, "x.txt", "<<<<<<< c\n1\n=======\n2\n>>>>>>> d\n"); assert.equal(hashFiles(root, ["x.txt"]), one); assert.deepEqual(findConflictMarkers(root, ["x.txt"]), []);
  });
});

describe("B-48: a file and a folder that swapped places", () => {
  test("a folder in a file's place: refused with the reason while it holds something else, then restored", async () => {
    const p = await studio(); drop(p.root, "src/b.txt"); put(p.root, "src/b.txt/bee/one.txt", "1"); put(p.root, "src/b.txt/two.txt", "2"); fs.mkdirSync(at(p.root, "src/b.txt/empty/deeper"), { recursive: true });
    assert.deepEqual(list(await p.diff()), ["deleted:src/b.txt", "added:src/b.txt/bee/one.txt", "added:src/b.txt/two.txt"]);
    const part = await p.restore(["src/b.txt", "src/b.txt/two.txt"]); assert.equal(part.status, "partial"); assert.deepEqual(part.skipped, [{ relPath: "src/b.txt", conflict: false, reason: "folder_in_the_way", path: "src/b.txt/bee/one.txt" }]); assert.equal(read(p.root, "src/b.txt/bee/one.txt"), "1");
    const r = await p.restore(["src/b.txt", "src/b.txt/bee/one.txt"]); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(read(p.root, "src/b.txt"), "B"); assert.deepEqual(list(await p.diff()), []);
  });
  test("the card says in plain words why a file did not go back, and shows a link as a link", () => {
    const html = restoreCardHtml({ snapshotId: "s", open: true, diff: { changedInOwns: [{ relPath: "src/out", status: "added", link: true, afterHash: "x" }] }, result: { restored: [], skipped: [{ relPath: "a", reason: "folder_in_the_way", path: "a/<b>.txt" }, { relPath: "c/d", reason: "file_in_the_way" }, { relPath: "e", reason: "link" }] } });
    assert.match(html, /holds a\/&lt;b&gt;\.txt/); assert.match(html, /a file is where its folder was/); assert.match(html, /links are never followed/); assert.match(html, /a link to another place \(not opened\)/); assert.doesNotMatch(html, /in_the_way/);
  });
  test("a file edited after the review stays, and so does the folder around it", async () => {
    const p = await studio(); drop(p.root, "src/b.txt"); put(p.root, "src/b.txt/one.txt", "1"); const hashes = Object.fromEntries((await p.diff()).changedInOwns.map((c) => [c.relPath, c.afterHash])); put(p.root, "src/b.txt/one.txt", "mine");
    const r = await p.restore(["src/b.txt", "src/b.txt/one.txt"], hashes); assert.deepEqual(r.skipped.map((s) => [s.relPath, s.reason]), [["src/b.txt", "folder_in_the_way"], ["src/b.txt/one.txt", "hash_mismatch"]]); assert.equal(read(p.root, "src/b.txt/one.txt"), "mine");
  });
  test("build files and links in the folder count as something else", async () => {
    const p = await studio(); drop(p.root, "src/b.txt"); put(p.root, "src/b.txt/Saved/x.log", "x"); assert.equal((await p.restore(["src/b.txt"])).skipped[0].path, "src/b.txt/Saved/x.log");
    drop(p.root, "src/b.txt/Saved"); junction(p.away, at(p.root, "src/b.txt/out")); assert.equal((await p.restore(["src/b.txt"])).skipped[0].path, "src/b.txt/out"); assert.equal(read(p.away, "secret.txt"), "theirs");
  });
  test("a file in a folder's place goes first, so the files of the folder can come back", async () => {
    const p = await studio(); drop(p.root, "src/deep"); put(p.root, "src/deep", "bee"); assert.deepEqual((await p.restore(["src/deep/c.txt"])).skipped.map((s) => s.reason), ["file_in_the_way"]);
    const r = await p.restore(["src/deep/c.txt", "src/deep"]); assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(read(p.root, "src/deep/c.txt"), "C");
  });
});

// ================================================================================================ proof pictures
describe("B-03: the project's own pictures survive a proof run", () => {
  const PNG = (n) => Buffer.from(`\x89PNG own picture ${n}`, "latin1");
  function project(own) { const root = workDir("rsds-shot-"); const out = tempDir("rsds-shot-out-"); fs.mkdirSync(at(root, "shots")); for (const n of own) fs.writeFileSync(at(root, `shots/${n}`), PNG(n)); fs.writeFileSync(at(root, "shots/other1.png"), PNG("other")); return { root, out }; }
  const shoot = ({ root, out }, runCmd, signal = null) => captureFrames({ pillar: { proof: { capture: { adapter: "command", cmd: process.execPath, args: ["render.mjs"], output: "shots/shot.png", width: 64, height: 64 } } }, cwd: root, outDir: out, toolchain: null, holds: () => [{ predicateId: "capture_ladder_rung", grantedBy: "user_click" }], runCmd, signal });
  const intact = ({ root }, own) => { assert.deepEqual(fs.readdirSync(at(root, "shots")).sort(), [...own, "other1.png"].sort()); for (const n of own) assert.deepEqual(fs.readFileSync(at(root, `shots/${n}`)), PNG(n), n); };
  const OWN = ["shot.png", "shot1.png", "shot0002.png"];
  test("the exact picture and its numbered siblings all come back, and the pictures of the run go", async () => {
    const p = project(OWN); let seen = null;
    const r = await shoot(p, async () => { seen = fs.readdirSync(at(p.root, "shots")); for (const n of ["shot.png", "shot1.png", "shot7.png"]) fs.writeFileSync(at(p.root, `shots/${n}`), "new"); return { ok: true }; });
    assert.equal(r.ok, true, JSON.stringify(r)); assert.deepEqual(seen, ["other1.png"], "nothing old can pass as new"); assert.deepEqual(r.frames.map((f) => f.buffer.toString()), ["new"]); intact(p, OWN);
  });
  test("a failed, stopped or crashing command changes nothing either", async () => {
    const ended = new AbortController(); ended.abort();
    for (const [cmd, signal] of [[async () => ({ ok: false, error: "exit 1" })], [async () => ({ ok: true }), ended.signal], [async () => { throw new Error("boom"); }]]) { const p = project(OWN); const r = await shoot(p, cmd, signal || null); assert.equal(r.ok, false); intact(p, OWN); }
  });
  test("a picture that cannot be set aside: nothing is started, and the ones already moved go back", async () => {
    const p = project(OWN); let started = 0; let n = 0; const real = fs.renameSync; fs.renameSync = (a, b) => { if (String(b).includes("kept_files") && ++n === 2) throw Object.assign(new Error("in use"), { code: "EBUSY" }); return real(a, b); };
    let r; try { r = await shoot(p, async () => { started++; return { ok: true }; }); } finally { fs.renameSync = real; }
    assert.equal(started, 0); assert.equal(r.reason, "capture_failed"); assert.match(r.detail, /could not be set aside/); intact(p, OWN);
  });
  test("another drive: checked copies there and back, with the same dates", async () => {
    const p = project(OWN); const when = fs.statSync(at(p.root, "shots/shot.png")).mtimeMs; const real = fs.renameSync; fs.renameSync = (a, b) => { if (path.dirname(a) !== path.dirname(b)) throw Object.assign(new Error("other drive"), { code: "EXDEV" }); return real(a, b); };
    try { const r = await shoot(p, async () => { fs.writeFileSync(at(p.root, "shots/shot.png"), "new"); return { ok: true }; }); assert.equal(r.ok, true); } finally { fs.renameSync = real; }
    intact(p, OWN); assert.ok(Math.abs(fs.statSync(at(p.root, "shots/shot.png")).mtimeMs - when) < 5); assert.deepEqual(fs.readdirSync(at(p.out, "kept_files")), []);
  });
  test("one that cannot go back costs no other one, is named, and its copy outlives every clean-up", async () => {
    const dataDir = tempDir("rsds-shot-data-"); const store = createCaptureStore({ dataDir }); const slot = store.create("p1"); const p = { ...project(OWN), out: slot.raw }; const real = fs.renameSync;
    fs.renameSync = (a, b) => { if (String(a).includes("kept_files") && path.basename(b) === "shot1.png") throw Object.assign(new Error("in use"), { code: "EBUSY" }); return real(a, b); };
    let r; try { r = await shoot(p, async () => ({ ok: true })); } finally { fs.renameSync = real; }
    assert.equal(r.reason, "restore_failed"); assert.deepEqual(r.keptFiles, ["shot1.png"]); assert.match(r.detail, /shot1\.png/); intact(p, ["shot.png", "shot0002.png"]);
    store.drop(slot); store.dropRaw(slot); for (let i = 0; i < 60; i++) store.create("p1"); store.prune("p1"); assert.deepEqual(fs.readFileSync(path.join(slot.raw, "kept_files", "shot1.png")), PNG("shot1.png"));
    const clean = store.create("p1"); store.drop(clean); assert.equal(fs.existsSync(clean.dir), false, "a folder without such a copy still goes");
  });
  test("a command that turns the folder into a link: nothing outside the project is deleted or written", async () => {
    const p = project(OWN); const away = tempDir("rsds-shot-away-"); fs.writeFileSync(path.join(away, "shot.png"), "theirs");
    const r = await shoot(p, async () => { drop(p.root, "shots"); junction(away, at(p.root, "shots")); return { ok: true }; });
    assert.equal(r.reason, "restore_failed"); assert.deepEqual(fs.readdirSync(away), ["shot.png"]); assert.equal(fs.readFileSync(path.join(away, "shot.png"), "utf8"), "theirs"); assert.deepEqual(fs.readdirSync(path.join(p.out, "kept_files")).sort(), OWN.slice().sort());
  });
});
