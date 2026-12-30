// v1.1.11, wave 1: files, stores, scheduled runs and secrets. Real Git projects, real folder links and real Windows file locks, all in temporary
// folders. No window opens, no network, and every token and key in here is made up.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createCheckpointService, ignoredNow, keptSentence, parentInsideRepo, pushCheckpoint, restoreFiles } from "../server/checkpoints.mjs";
import { revertFiles } from "../server/git_ops.mjs";
import { createAccountStore } from "../server/account_pool.mjs";
import { createPeerProjectRegistry } from "../server/peer_collab.mjs";
import * as leaf from "../server/atomic_file.mjs";
import { readHandoffIndex, writeHandoff } from "../server/handoff.mjs";
import * as state from "../server/state_store.mjs";
import { WorkflowStore } from "../server/workflows.mjs";
import { createGitWorkspace } from "../server/hill_climb.mjs";
import { startServer } from "../server/index.mjs";
import { parseBlindReply } from "../server/blind_review.mjs";
import { HISTORY_MAX, createBrowserStore } from "../server/browser_store.mjs";
import { detectChatStartIntent } from "../server/chat_protocol.mjs";
import { SCAN_WORK_MAX } from "../server/json_scan.mjs";
import { createStreamScrubber, scrubWorkerText } from "../server/keystore.mjs";
import { isBlockedExtension } from "../server/local_open.mjs";
import { applyMethodUpgrade, auditProjectMethods } from "../server/methods_upgrade.mjs";
import { createPluginRegistry } from "../server/plugins.mjs";
import { DEVICE_LAST_SEEN_SAVE_MS, createDeviceTokenStore } from "../server/remote_gateway.mjs";
import { createScheduler } from "../server/scheduler.mjs";
import { createSnapshot } from "../server/scoped_snapshots.mjs";
import { secretText } from "../server/secret_patterns.mjs";
import { OWNED_TMP_RES, writeHygieneState } from "../server/storage_hygiene.mjs";
import { failureSignature, failureTail } from "../server/stuck_loop.mjs";
import { createWebPushConfig } from "../server/v2_routes.mjs";
import { parseFindings } from "../server/visual_critic.mjs";
import { LOAD_RETRY_WAITS_MS, createBrowserData } from "../web/browser_data.js";
import { tempDir } from "./temp_dirs.mjs";

const WIN = process.platform === "win32";
const { writeFileAtomic } = state;
const handoffStore = (dataDir) => ({ dataDir, getThread: (id) => ({ id, title: "T" }), getProject: () => null, getMessages: () => [] });
const at = (dir, rel) => path.join(dir, ...rel.split("/"));
const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(at(dir, rel)), { recursive: true }); fs.writeFileSync(at(dir, rel), text); };
const read = (dir, rel) => fs.readFileSync(at(dir, rel), "utf8");
const has = (dir, rel) => fs.existsSync(at(dir, rel));
const run = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
/** A folder link: a junction on Windows, which needs no special rights. */
const link = (dir, rel, target) => { fs.mkdirSync(path.dirname(at(dir, rel)), { recursive: true }); fs.symlinkSync(target, at(dir, rel), WIN ? "junction" : "dir"); };
const isLink = (dir, rel) => { try { return fs.lstatSync(at(dir, rel)).isSymbolicLink(); } catch { return false; } };
/** A Git project whose settings do not depend on this PC. */
function repo(files = { "a.txt": "a\n" }, config = {}) {
  const dir = path.join(tempDir("rsds-v1111-git-"), "project"); fs.mkdirSync(dir);
  run(dir, "init", "-q", "--template=", "-b", "main");
  for (const [k, v] of Object.entries({ "user.email": "t@example.invalid", "user.name": "T", "core.autocrlf": "false", "commit.gpgsign": "false", "core.excludesFile": "", ...config })) run(dir, "config", k, v);
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  run(dir, "add", "-A"); run(dir, "commit", "-q", "-m", "base");
  return dir;
}
const service = createCheckpointService();
/** The real server without CLIs, timers and helpers. */
const serve = (base = tempDir("rsds-v1111-app-")) => startServer({ port: 0, dataDir: path.join(base, "data"), homeDir: path.join(base, "home"), swarmStatePath: path.join(base, "swarm.json"), discover: async () => ({ at: 1, clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {} }), metricsOptions: { enabled: false }, startScheduler: false, liveSyncOptions: false, workTimerOptions: false, storageHygiene: false, localImageOptions: { allowHostDetect: false } });
/** Another program that has a file open, for real. "None": nobody can read it. "Read": it can be read, but not replaced. free() lets go; the helper also ends when this test process does. */
const lockers = new Set(); after(() => { for (const p of lockers) p.kill(); });
async function hold(file, share) {
  const p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$f=[IO.File]::Open($env:LOCK_FILE,'Open','Read',$env:LOCK_SHARE);[Console]::Out.WriteLine('held');[void][Console]::In.ReadLine();$f.Close()"], { env: { ...process.env, LOCK_FILE: file, LOCK_SHARE: share }, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  lockers.add(p); const gone = new Promise((r) => p.once("exit", r));
  await new Promise((ok, no) => { p.stdout.once("data", ok); p.once("error", no); gone.then(() => no(new Error("the helper could not open the file"))); });
  return async () => { p.stdin.end("\n"); await gone; lockers.delete(p); };
}
const KEYS = ["lfPaths", "crlfPaths", "mixedPaths", "ignoredAtStart"];
/** One turn: what it changed, and the Undo with everything the record remembers. */
async function turn(dir, work) {
  const begun = await service.begin(dir); await new Promise((r) => setTimeout(r, 30)); work();
  const cp = await service.end(begun);
  return { cp, undo: (over = {}) => restoreFiles(cp.root, cp.beforeTree, cp.afterTree, { beganAt: cp.beganAt, ignoredOver: cp.ignoredOver === true, ...Object.fromEntries(KEYS.map((k) => [k, cp[k] ?? null])), ...over }) };
}

// ==================================================================================================== Undo, Discard, Honey Climb
describe("folder links inside the project", { concurrency: 4 }, () => {
  const ART = { "a.txt": "a\n", "assets/hero.png": "HERO", "assets/draft.txt": "DRAFT" };
  test("Undo leaves the real files behind a new link alone, names the link once and is not partial", async () => {
    const dir = repo(ART);
    const t = await turn(dir, () => { link(dir, "public", at(dir, "assets")); put(dir, "a.txt", "bee\n"); put(dir, "top.txt", "new"); put(dir, "deep/er/new.txt", "new"); });
    const r = await t.undo();
    assert.deepEqual([read(dir, "assets/hero.png"), read(dir, "assets/draft.txt")], ["HERO", "DRAFT"]); assert.ok(isLink(dir, "public"), "the link stays");
    assert.deepEqual([r.restored, r.removed.slice().sort(), r.failed, r.partial], [["a.txt"], ["deep/er/new.txt", "top.txt"], [], false], "files at the top and in real folders are undone as before");
    assert.equal(has(dir, "deep"), false);
    if (r.skipped.length) { // Git lists the files behind a junction as new ones
      assert.deepEqual(r.skipped.slice().sort(), ["public/draft.txt", "public/hero.png"]); assert.deepEqual(r.kept, [{ path: "public", reason: "folder_link" }]);
      assert.match(keptSentence(r.kept), /folder links, and links are never followed: public\./);
    }
  });
  test("a tracked folder that became a link is not written through either, and a file whose place a link took is not restored over it", async () => {
    const dir = repo({ ...ART, "docs/hero.png": "DOC", "one": "file\n" });
    const t = await turn(dir, () => { fs.rmSync(at(dir, "docs"), { recursive: true }); link(dir, "docs", at(dir, "assets")); fs.rmSync(at(dir, "one")); link(dir, "one", at(dir, "assets")); });
    const r = await t.undo();
    assert.deepEqual([read(dir, "assets/hero.png"), read(dir, "assets/draft.txt")], ["HERO", "DRAFT"]); assert.ok(r.skipped.includes("docs/hero.png")); assert.equal(r.restored.length, 0);
    assert.deepEqual(r.failed.map((f) => f.path), ["one"]); assert.match(r.failed[0].error, /links are never followed/); assert.equal(r.partial, true, "this one can be tried again once the link is gone");
  });
  test("parentInsideRepo: every folder on the way counts, also a link to the top of the project or to a folder above it", () => {
    const dir = repo(ART); const real = fs.realpathSync.native(dir); const inside = (rel) => parentInsideRepo(real, at(dir, rel));
    link(dir, "l", at(dir, "assets")); link(dir, "loop", dir); link(dir, "up", path.dirname(dir)); link(dir, "assets/in", at(dir, "assets"));
    for (const [rel, want] of [["a.txt", true], ["assets/hero.png", true], ["not/there/yet.txt", true], ["l/hero.png", false], ["l/no/such.txt", false], ["loop/a.txt", false], ["up/project/a.txt", false], ["assets/in/hero.png", false]]) assert.equal(inside(rel), want, rel);
    const way = path.join(path.dirname(dir), "way"); fs.symlinkSync(dir, way, WIN ? "junction" : "dir"); assert.equal(parentInsideRepo(real, path.join(way, "a.txt")), true, "the project itself may be opened through a link");
    const cache = new Map(); for (let i = 0; i < 50; i++) parentInsideRepo(real, at(dir, `assets/${i}.txt`), cache); assert.ok(cache.size <= 2, "the folders are looked at once per pass");
  });
  test("Discard: a new file and a staged new file behind a link are refused before anything is unstaged or deleted", async () => {
    const dir = repo(ART); link(dir, "l", at(dir, "assets")); const listed = run(dir, "status", "--porcelain", "-uall");
    if (/\?\? l\//.test(listed)) {
      await assert.rejects(revertFiles(dir, { paths: ["l/hero.png"] }), (e) => e.status === 409 && /links are never followed/.test(e.message));
      assert.equal(read(dir, "assets/hero.png"), "HERO");
    }
    fs.rmdirSync(at(dir, "l")); put(dir, "l/hero.png", "own"); run(dir, "add", "l/hero.png"); fs.rmSync(at(dir, "l"), { recursive: true }); link(dir, "l", at(dir, "assets"));
    await assert.rejects(revertFiles(dir, { paths: ["l/hero.png"] }), (e) => e.status === 409 && /links are never followed/.test(e.message));
    assert.equal(read(dir, "assets/hero.png"), "HERO"); assert.match(run(dir, "diff", "--cached", "--name-only"), /l\/hero\.png/, "still staged");
    put(dir, "plain.txt", "x"); put(dir, "sub/staged.txt", "x"); run(dir, "add", "sub/staged.txt");
    assert.deepEqual((await revertFiles(dir, { paths: ["plain.txt", "sub/staged.txt"] })).reverted, ["plain.txt", "sub/staged.txt"]); assert.equal(has(dir, "plain.txt") || has(dir, "sub/staged.txt"), false);
  });
  test("Honey Climb: in a folder of its own a link the attempt made goes, only the link; one from before stays and is never followed", async () => {
    const dir = repo(ART); const w = createGitWorkspace({ root: dir, isolated: true }); const start = await w.checkpoint(); await new Promise((r) => setTimeout(r, 30));
    link(dir, "public", at(dir, "assets")); put(dir, "a.txt", "bee\n"); await w.restore(start);
    assert.equal(isLink(dir, "public"), false); assert.deepEqual([read(dir, "assets/hero.png"), read(dir, "a.txt")], ["HERO", "a\n"]);
    link(dir, "old", at(dir, "assets")); await new Promise((r) => setTimeout(r, 30)); const next = await w.checkpoint(); put(dir, "a.txt", "bee\n"); await w.restore(next);
    assert.ok(isLink(dir, "old")); assert.deepEqual([read(dir, "assets/hero.png"), read(dir, "a.txt")], ["HERO", "a\n"]);
  });
  test("the chat of an Undo: a link inside the project is named and never called one that leads outside", async () => {
    const dir = repo(ART); const app = await serve();
    try {
      const pr = app.store.addProject({ name: "links", path: dir }); const th = app.store.addThread({ projectId: pr.id, title: "t" });
      const t = await turn(dir, () => { link(dir, "public", at(dir, "assets")); put(dir, "a.txt", "bee\n"); }); pushCheckpoint(app.store, th.id, t.cp);
      const res = await fetch(`${app.url}/api/threads/${th.id}/checkpoints/${t.cp.checkpointId}/revert`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true }) });
      const body = await res.json(); assert.equal(res.status, 200, JSON.stringify(body)); assert.equal(body.ok, true); assert.equal(read(dir, "assets/hero.png"), "HERO");
      const said = app.store.getMessages(th.id).at(-1).text; assert.doesNotMatch(said, /outside the project/); if (body.skipped.length) assert.match(said, /folder links, and links are never followed: public/);
    } finally { await app.close(); }
  });
});

describe("ignored files and line ends", { concurrency: 4 }, () => {
  test("a folder that ignored itself keeps its files when the turn removed its ignore file", async () => {
    const dir = repo(); put(dir, "cache/.gitignore", "*\n"); put(dir, "cache/user.db", "USER DATA");
    const t = await turn(dir, () => { fs.rmSync(at(dir, "cache/.gitignore")); put(dir, "made.txt", "bee"); });
    assert.deepEqual(t.cp.ignoredAtStart, ["cache/user.db"], "only what this turn's new files need is remembered");
    const r = await t.undo(); assert.equal(read(dir, "cache/user.db"), "USER DATA"); assert.deepEqual([r.removed, r.kept, r.partial], [["made.txt"], [{ path: "cache/user.db", reason: "ignored_before" }], false]);
  });
  test("when the list was too long, a file younger than the turn still goes and an older one is kept and named", async () => {
    const dir = repo(); for (let i = 0; i < 6; i++) put(dir, `c${i}/.gitignore`, "*\n"); put(dir, "c0/user.db", "USER DATA");
    assert.deepEqual(await ignoredNow(dir, { entries: 2, chars: 1000 }).then((x) => [x.paths.length, x.over]), [2, true]); assert.equal((await ignoredNow(dir)).over, false);
    await new Promise((r) => setTimeout(r, 40)); const t = await turn(dir, () => { fs.rmSync(at(dir, "c0/.gitignore")); put(dir, "made.txt", "bee"); });
    const r = await t.undo({ ignoredAtStart: null, ignoredOver: true }); assert.equal(read(dir, "c0/user.db"), "USER DATA"); assert.deepEqual([r.removed, r.kept, r.partial], [["made.txt"], [{ path: "c0/user.db", reason: "ignored_unknown" }], false]);
    assert.match(keptSentence(r.kept), /not sure that this turn made them: c0\/user\.db/);
  });
  const CRLF = "one\r\ntwo\r\n"; const LF = "one\ntwo\n"; const MIXED = "one\r\ntwo\nthree\r\n";
  test("autocrlf = input: a CRLF file comes back byte for byte, LF stays LF, and a mixed file is named", async () => {
    const files = { "win.txt": CRLF, "gone.txt": CRLF, "unix.txt": LF, "mix.txt": MIXED }; const dir = repo(files, { "core.autocrlf": "input" });
    const t = await turn(dir, () => { for (const f of ["win.txt", "unix.txt", "mix.txt"]) put(dir, f, "bee\n"); fs.rmSync(at(dir, "gone.txt")); });
    assert.deepEqual([t.cp.crlfPaths.slice().sort(), t.cp.mixedPaths], [["gone.txt", "win.txt"], ["mix.txt"]]);
    const r = await t.undo(); assert.deepEqual([read(dir, "win.txt"), read(dir, "gone.txt"), read(dir, "unix.txt")], [CRLF, CRLF, LF]);
    assert.deepEqual([r.restored.length, r.partial, r.kept], [4, false, [{ path: "mix.txt", reason: "line_endings" }]]); assert.match(keptSentence(r.kept), /two kinds mixed: mix\.txt/);
  });
  test("a rule in .gitattributes does not change what the user had, and where Git changes nothing every file comes back exactly", async () => {
    const dir = repo({ ".gitattributes": "*.sh text eol=lf\n", "run.sh": CRLF, "win.txt": CRLF }, { "core.autocrlf": "input" });
    const t = await turn(dir, () => { put(dir, "run.sh", "bee\n"); put(dir, "win.txt", "bee\n"); }); await t.undo(); assert.deepEqual([read(dir, "run.sh"), read(dir, "win.txt")], [CRLF, CRLF]);
    const raw = repo({ "win.txt": CRLF, "mix.txt": MIXED, "unix.txt": LF }); const u = await turn(raw, () => { for (const f of ["win.txt", "mix.txt", "unix.txt"]) put(raw, f, "bee\n"); });
    const r = await u.undo(); assert.deepEqual([read(raw, "win.txt"), read(raw, "mix.txt"), read(raw, "unix.txt"), r.kept], [CRLF, MIXED, LF, []]);
  });
  const RULES = "*.sh text eol=lf\n*.bat text eol=crlf\n"; const EOLS = { "a.sh": CRLF, "b.sh": LF, "a.bat": LF, "b.bat": CRLF, "c.txt": CRLF, "d.txt": LF, "gone.sh": CRLF };
  for (const autocrlf of ["true", "input", "false"]) for (const at0 of ["", "sub/"]) test(`autocrlf = ${autocrlf}, rules in ${at0 || "the top folder"}: every file comes back byte for byte, and so does the Undo of the Undo`, async () => {
    const files = Object.fromEntries(Object.entries(EOLS).map(([k, v]) => [at0 + k, v])); const dir = repo({ [`${at0}.gitattributes`]: RULES, ...files }, { "core.autocrlf": autocrlf });
    const names = Object.keys(files); const now = () => Object.fromEntries(names.map((f) => [f, read(dir, f)]));
    const t = await turn(dir, () => { for (const f of names) put(dir, f, "bee\n"); fs.rmSync(at(dir, `${at0}gone.sh`)); });
    assert.deepEqual([t.cp.crlfPaths.slice().sort(), t.cp.lfPaths.slice().sort()], [names.filter((f) => files[f] === CRLF).sort(), names.filter((f) => files[f] === LF).sort()], "what is really on the disk");
    const again = await service.begin(dir); const r = await t.undo(); assert.deepEqual([now(), r.partial, r.kept, r.restored.length], [files, false, [], names.length]);
    const u = await service.end(again); await restoreFiles(u.root, u.beforeTree, u.afterTree, { beganAt: u.beganAt, lfPaths: u.lfPaths, crlfPaths: u.crlfPaths }); assert.equal(has(dir, `${at0}gone.sh`), false); for (const f of names.filter((x) => !/gone/.test(x))) assert.equal(read(dir, f), "bee\n", f);
    assert.deepEqual(fs.readdirSync(at(dir, at0 || "."), { recursive: true }).filter((n) => /\.tmp-/.test(String(n))), []);
  });
  test("Honey Climb keeps them too, and line ends that cannot be put back are a failure that Undo names", async () => {
    const dir = repo({ ".gitattributes": RULES, "a.sh": CRLF, "a.bat": LF }, { "core.autocrlf": "true" }); const ws = createGitWorkspace({ root: dir }); const tree = await ws.checkpoint(); put(dir, "a.sh", "bee\n"); put(dir, "a.bat", "bee\n"); await ws.restore(tree); assert.deepEqual([read(dir, "a.sh"), read(dir, "a.bat")], [CRLF, LF]);
    const t = await turn(dir, () => { put(dir, "a.sh", "bee\n"); put(dir, "a.bat", "bee\n"); }); const real = fs.renameSync; fs.renameSync = (from, to) => { if (path.basename(String(to)) === "a.sh") throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); return real(from, to); };
    let r; try { r = await t.undo(); } finally { fs.renameSync = real; } assert.deepEqual([r.restored, r.partial, r.failed.map((f) => f.path)], [["a.bat"], true, ["a.sh"]]); assert.match(r.failed[0].error, /line ends could not be put back \(ENOSPC\)/);
    const r2 = await t.undo({ onlyPaths: ["a.sh"] }); assert.deepEqual([r2.partial, read(dir, "a.sh")], [false, CRLF], "and the next try works");
  });
  test("a first line right on the 64 KB sample boundary still keeps its CRLF and LF line ends on Undo", async () => {
    const longCrlf = `${"x".repeat(65535)}\r\nsecond\r\n`;
    const longLf = `${"y".repeat(65535)}\nsecond\n`;
    const dir = repo({ ".gitattributes": RULES, "long.sh": longCrlf, "long.bat": longLf }, { "core.autocrlf": "true" });
    const t = await turn(dir, () => { put(dir, "long.sh", "bee\n"); put(dir, "long.bat", "bee\n"); });
    assert.ok(t.cp.crlfPaths.includes("long.sh"), "long CRLF recorded past 64 KB boundary");
    assert.ok(t.cp.lfPaths.includes("long.bat"), "long LF recorded past 64 KB boundary");
    const r = await t.undo();
    assert.deepEqual([r.partial, read(dir, "long.sh"), read(dir, "long.bat")], [false, longCrlf, longLf]);
  });
});

// ==================================================================================================== stores
const page = (n) => `https://site.example/${n}`;
const saved = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "browser_data.json"), "utf8"));
const refused = (f) => assert.throws(f, (e) => e.status === 409 && e.storeUnavailable !== false && !/[A-Za-z]:[\\/]/.test(e.publicMessage || e.message), f.toString());
/** A browser file with one of everything; ids are those of the file. */
function browserDir() {
  const dir = tempDir("rsds-v1111-br-"); const s = createBrowserStore({ dataDir: dir, debounceMs: 60_000 });
  s.addBookmark({ url: page("kept"), title: "Kept" }); s.recordHistory({ url: page("old"), title: "Old" }); s.recordDownload({ id: "d1", name: "a.zip", url: page("a.zip"), state: "done" }); s.flush();
  const doc = saved(dir); doc.history[0].visitCount = 4; doc.history[0].visitedAt = 1000; doc.settings.homepage = doc.settings.newTabUrl = page(""); fs.writeFileSync(path.join(dir, "browser_data.json"), JSON.stringify(doc)); return dir;
}
const changes = (s, d) => [() => s.addBookmark({ url: page("refused"), title: "x" }), () => s.updateBookmark(d.bookmarks[0].id, { title: "refused" }), () => s.deleteBookmark(d.bookmarks[0].id), () => s.importBookmarks(`<A HREF="${page("refused")}">x</A>`), () => s.mergeUnifiedImport({ bookmarks: [{ url: page("refused"), title: "x" }] }), () => s.deleteHistory({ all: true }), () => s.deleteDownloads({ id: "d1" }), () => s.setGoogleProfile({ signedIn: true, name: "refused" }), () => s.updateSettings({ showBookmarksBar: true })];

describe("browser data while another program holds the file", { skip: !WIN && "a Windows file lock" }, () => {
  test("held since the start: every list and every change answers 409, and nothing that was refused happens later", async () => {
    const dir = browserDir(); const file = path.join(dir, "browser_data.json"); const before = saved(dir); const free = await hold(file, "None"); let s;
    try {
      s = createBrowserStore({ dataDir: dir, debounceMs: 60_000 });
      for (const f of [...changes(s, before), () => s.getBookmarks(), () => s.getHistory(), () => s.getDownloads(), () => s.getSettings(), () => s.getGoogleProfile()]) refused(f);
      assert.doesNotThrow(() => s.recordHistory({ url: page("old"), title: "Old" })); assert.doesNotThrow(() => s.recordDownload({ id: "d2", name: "b.zip", url: page("b.zip"), state: "done" }));
    } finally { await free(); }
    s.flush(); const now = saved(dir);
    assert.deepEqual([now.bookmarks, now.settings, now.googleProfile], [before.bookmarks, before.settings, before.googleProfile], "no refused change was made later"); assert.deepEqual(s.getBookmarks().bookmarks, before.bookmarks);
    assert.deepEqual(now.history.map((h) => [h.id, h.visitCount]), [[before.history[0].id, 5]], "the visit counts on the saved row, with its id"); assert.deepEqual(now.downloads.map((d) => d.id).sort(), ["d1", "d2"]);
    const r = s.deleteHistory({ all: true }); assert.deepEqual([r.removed, r.remaining], [1, 0]);
  });
  test("progress that waits keeps the size, the name and the start of the download, and a long wait does not grow without end", async () => {
    const dir = browserDir(); const file = path.join(dir, "browser_data.json"); const free = await hold(file, "None"); let s; const realNow = Date.now; let began;
    try {
      s = createBrowserStore({ dataDir: dir, debounceMs: 60_000 }); const tell = (o) => s.recordDownload({ id: "d9", name: "big.zip", state: "progress", ...o });
      began = realNow(); Date.now = () => began; tell({ url: page("big.zip"), path: "C:\\dl\\big.zip", totalBytes: 5000, receivedBytes: 100, dangerous: true }); Date.now = () => began + 5000; tell({ receivedBytes: 900 }); tell({}); Date.now = realNow;
      for (let i = 0; i < HISTORY_MAX + 200; i++) s.recordHistory({ url: page(`v${i}`), title: "v", visitedAt: 2000 + i });
    } finally { Date.now = realNow; await free(); }
    s.flush(); const now = saved(dir); const d = now.downloads.find((x) => x.id === "d9");
    assert.deepEqual([d.totalBytes, d.receivedBytes, d.url, d.path, d.dangerous, d.startedAt], [5000, 900, page("big.zip"), "C:\\dl\\big.zip", true, began], "the download outlived the oldest visits");
    assert.equal(now.history.length, HISTORY_MAX); assert.equal(now.history[0].url, page(`v${HISTORY_MAX + 199}`)); assert.equal(now.history.some((h) => h.url === page("old")), true, "HISTORY_MAX - 1 visits were kept, so the saved row still fits");
  });
  test("held after the start: a change that cannot be saved is not in the lists either, and a later one does not carry it along", async () => {
    const dir = browserDir(); const s = createBrowserStore({ dataDir: dir, debounceMs: 60_000 }); const before = saved(dir); const free = await hold(path.join(dir, "browser_data.json"), "Read");
    try { for (const f of changes(s, before)) refused(f); assert.deepEqual([s.getBookmarks().bookmarks, s.getHistory().items], [before.bookmarks, before.history]); } finally { await free(); }
    s.addBookmark({ url: page("after"), title: "After" }); s.flush(); const now = saved(dir); assert.deepEqual(now.bookmarks.map((b) => b.url), [page("kept"), page("after")]); assert.deepEqual([now.history, now.settings], [before.history, before.settings]);
    assert.deepEqual(fs.readdirSync(dir).filter((n) => /tmp/.test(n)), []);
  });
  test("over HTTP: 409, the code STORE_UNAVAILABLE and no path of this PC, for the lists, a change and the scheduled tasks", async () => {
    const base = tempDir("rsds-v1111-http-"); const data = path.join(base, "data"); fs.mkdirSync(data); fs.copyFileSync(path.join(browserDir(), "browser_data.json"), path.join(data, "browser_data.json")); fs.writeFileSync(path.join(data, "scheduled_tasks.json"), "[]");
    const frees = await Promise.all(["browser_data.json", "scheduled_tasks.json"].map((n) => hold(path.join(data, n), "None"))); let app;
    try {
      app = await serve(base); const ask = async (method, p, body) => { const r = await fetch(app.url + p, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }); return [r.status, await r.json()]; };
      const tries = [["GET", "/api/browser-data/bookmarks"], ["GET", "/api/browser-data/history?limit=5"], ["POST", "/api/browser-data/bookmarks", { url: page("x"), title: "x" }], ["POST", "/api/scheduled", { title: "T", prompt: "p", schedule: { kind: "interval", everyMinutes: 5 } }]];
      for (const t of tries) { const [status, body] = await ask(...t); assert.deepEqual([status, body.code], [409, "STORE_UNAVAILABLE"], `${t[1]}: ${JSON.stringify(body)}`); assert.doesNotMatch(JSON.stringify(body), /[A-Za-z]:(?:\\|\/)|rsds-v1111/); }
      await Promise.all(frees.splice(0).map((f) => f())); const [status, body] = await ask("GET", "/api/browser-data/bookmarks"); assert.equal(status, 200); assert.deepEqual(body.bookmarks.map((b) => b.url), [page("kept")]);
    } finally { await Promise.all(frees.map((f) => f())); await app?.close(); }
  });
});

for (const [why, broken] of [["the server answers 409", () => Object.assign(new Error("busy"), { status: 409, data: { code: "STORE_UNAVAILABLE" } })], ["the connection is lost", () => new TypeError("Failed to fetch")], ["the server has an error", () => Object.assign(new Error("oops"), { status: 500 })]]) for (const list of ["history", "bookmarks", "downloads", "settings"]) test(`the browser page keeps what it shows while ${why} for ${list}, and asks again by itself`, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const el = () => ({ hidden: true, innerHTML: "", dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], contains: () => false });
  const parts = new Map(); const root = { ...el(), querySelector: (s) => parts.get(s) || parts.set(s, el()).get(s) }; const bar = root.querySelector(".br-bbar");
  let mode = "ok"; let asked = 0; let applied = 0; const answer = (p) => (/bookmarks/.test(p) ? { bookmarks: [{ id: "1", url: page("kept"), title: "Kept page", folder: "" }], folders: [] } : /settings/.test(p) ? { settings: { showBookmarksBar: true } } : { items: [] });
  const api = async (p) => { asked++; if (mode === "busy" && p.includes(`/${list}`)) throw broken(); return answer(p); }; const native = { calls: 0, async invoke() { native.calls++; } };
  const old = globalThis.document; globalThis.document = { ...el(), body: el() };
  try {
    const d = createBrowserData(root, { api, native, withToken: (x) => x, esc: String, toast() {}, getTabs: () => [], getActiveTab: () => null, onSettingsApplied: () => { applied++; } });
    await d.loadAll(); assert.match(bar.innerHTML, /Kept page/); assert.deepEqual([asked, applied], [4, 1]); const shown = bar.innerHTML;
    mode = "busy"; await d.loadAll(); assert.equal(bar.innerHTML, shown, "nothing goes blank"); assert.deepEqual([asked, applied, native.calls], [8, 1, 1]);
    for (const [i, ms] of LOAD_RETRY_WAITS_MS.entries()) { t.mock.timers.tick(ms - 1); await settle(); assert.equal(asked, 8 + 4 * i, "not too early"); t.mock.timers.tick(1); await settle(); assert.equal(asked, 12 + 4 * i); assert.equal(bar.innerHTML, shown); }
    t.mock.timers.tick(600_000); await settle(); assert.equal(asked, 28, "and then no more");
    await d.loadAll(); mode = "ok"; t.mock.timers.tick(LOAD_RETRY_WAITS_MS[0]); await settle(); assert.deepEqual([asked, applied, native.calls], [36, 2, 2], "back to normal by itself");
    mode = "busy"; const n = createBrowserData(root, { api, native, withToken: (x) => x, esc: String, toast() {}, getTabs: () => [], getActiveTab: () => null, onSettingsApplied: () => { applied++; } }); await n.loadAll(); assert.deepEqual([n.loaded, applied, native.calls], [false, 2, 2], "at the very start no defaults go to the native browser");
  } finally { globalThis.document = old; }
});

describe("changes to the browser data", () => {
  test("a bookmark moved onto another one is refused with 409 and changes nothing; two equal old ones can still be renamed", () => {
    const s = createBrowserStore({ dataDir: tempDir("rsds-v1111-bm-") }); const a = s.addBookmark({ url: page(1), title: "A" }); const b = s.addBookmark({ url: page(2), title: "B" });
    assert.throws(() => s.updateBookmark(b.id, { url: page(1), title: "Z" }), (e) => e.status === 409 && e.code === "BOOKMARK_DUPLICATE"); assert.deepEqual(s.getBookmarks().bookmarks.map((x) => [x.url, x.title]), [[page(1), "A"], [page(2), "B"]]);
    assert.equal(s.updateBookmark(a.id, { title: "A2" }).title, "A2"); assert.equal(s.updateBookmark(b.id, { url: page(1), folder: "F" }).folder, "F");
  });
});

// ==================================================================================================== files that are written through a temporary one
describe("no temporary file is left behind when a save fails", () => {
  const names = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).filter((n) => /tmp/i.test(path.basename(n)));
  /** The last step (or the write itself) fails as on a full disk, only for this file. */
  const failing = async (step, target, work) => {
    const real = { rename: fs.renameSync, open: fs.openSync, sync: fs.fsyncSync, write: fs.writeFileSync }; const full = () => { throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }); }; const mine = (p) => typeof p === "string" && path.basename(p).startsWith(target); let fd = null; let hits = 0;
    if (step === "rename") fs.renameSync = (from, to) => (mine(to) ? (hits++, full()) : real.rename(from, to));
    else { fs.openSync = (p, ...a) => { const n = real.open(p, ...a); if (mine(p)) fd = n; return n; }; fs.fsyncSync = (n) => (n === fd ? (hits++, full()) : real.sync(n)); fs.writeFileSync = (p, ...a) => { real.write(p, ...a); if (mine(p)) { hits++; full(); } }; }
    try { return await work(); } finally { fs.renameSync = real.rename; fs.openSync = real.open; fs.fsyncSync = real.sync; fs.writeFileSync = real.write; assert.ok(hits > 0, `${target} ${step}: the failure was reached`); }
  };
  const SITES = {
    "remote_devices.json": async (dir) => { const s = createDeviceTokenStore({ dataDir: dir }); return () => s.issue({ label: "Phone" }); },
    "remote_web_push.json": async (dir) => { const s = createWebPushConfig(dir); return () => s.update({ enabled: true }); },
    "plugins.json": async (dir) => { const s = createPluginRegistry({ dataDir: dir }); return () => s.installFromManifest({ id: "one-two", name: "P", version: "1.0.0", type: "panel", description: "", entry: "index.html", permissions: [] }, { "index.html": "<p>hi</p>" }); },
    "accounts.json": async (dir) => { const s = createAccountStore({ dataDir: dir }); return () => s.setPolicy("claude", { tosAcknowledged: true }); },
    "peer_shares.json": async (dir) => { const s = createPeerProjectRegistry({ dataDir: dir }); return () => s.createInvite({ projectId: "p1" }); },
    "workflows.json": async (dir) => { const s = new WorkflowStore({ dataDir: dir }); return () => s.create({ name: "W", steps: [{ prompt: "x" }] }); },
    "storage_hygiene.json": async (dir) => () => writeHygieneState(dir, { autoCleanBackups: true }),
    "latest.json": async (dir) => () => writeHandoff(handoffStore(dir), "t1"),
    "browser_data.json": async (dir) => { const s = createBrowserStore({ dataDir: dir }); return () => s.addBookmark({ url: page("x"), title: "x" }); },
  };
  for (const [name, make] of Object.entries(SITES)) for (const step of ["rename", "write"]) test(`${name}, ${step}`, async () => {
    const dir = tempDir("rsds-v1111-tmp-"); const act = await make(dir); await assert.rejects(failing(step, name, async () => act())); assert.deepEqual(names(dir), []); assert.equal(has(dir, name), false);
  });
  test("a handoff list that is only locked stays as it is; a missing or damaged one is made again", () => {
    const dir = tempDir("rsds-v1111-ho-"); const list = path.join(dir, "handoff", "latest.json"); const store = handoffStore(dir); writeHandoff(store, "t1"); const rows = JSON.parse(fs.readFileSync(list, "utf8")); rows.push({ threadId: "t2", path: "x" }); fs.writeFileSync(list, JSON.stringify(rows));
    const real = fs.readFileSync; fs.readFileSync = (p, ...a) => { if (String(p) === list) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); return real(p, ...a); };
    let r; try { r = writeHandoff(store, "t1"); } finally { fs.readFileSync = real; }
    assert.ok(r.ok && fs.existsSync(r.path), "the file of the chat itself is written"); assert.deepEqual(JSON.parse(fs.readFileSync(list, "utf8")).map((x) => x.threadId), ["t1", "t2"]);
    for (const bad of ["{ half", "{}"]) { fs.writeFileSync(list, bad); writeHandoff(store, "t1"); assert.deepEqual(readHandoffIndex(dir).map((x) => x.threadId), ["t1"], bad); }
  });
  test("one writer for every module: the leaf imports node modules only, and the old import path still works", () => {
    const src = fs.readFileSync(new URL("../server/atomic_file.mjs", import.meta.url), "utf8"); const from = [...src.matchAll(/\bfrom\s+"([^"]+)"|\bimport\s*\(?\s*"([^"]+)"/g)].map((m) => m[1] || m[2]);
    assert.deepEqual(from.filter((x) => !["node:fs", "node:path", "node:crypto"].includes(x)), []);
    for (const n of ["RENAME_RETRY_CODES", "renameWithRetry", "writeFileAtomic", "writeJsonAtomic"]) assert.equal(state[n], leaf[n], n);
  });
  test("a disk that takes only a part of each write still gets the whole file, and one that takes nothing leaves the old file", () => {
    const dir = tempDir("rsds-v1111-part-"); const file = path.join(dir, "state.json"); const real = fs.writeSync; const text = JSON.stringify({ s: "\u00e4\u6f22\u{1f600}".repeat(400) }); let calls = 0;
    const partly = (n, work) => { fs.writeSync = (fd, b, off, len, ...a) => { calls++; if (!Buffer.isBuffer(b)) return real(fd, String(b).slice(0, 7)); return n ? real(fd, b, off || 0, Math.min(n, len ?? b.length), ...a) : 0; }; try { return work(); } finally { fs.writeSync = real; } };
    partly(7, () => writeFileAtomic(file, text)); assert.equal(fs.readFileSync(file, "utf8"), text); assert.ok(calls > 100, "it was written in parts");
    const bytes = Buffer.from([0, 255, 13, 10, 200, 1, 2, 3, 4, 5]); partly(3, () => writeFileAtomic(path.join(dir, "b.bin"), bytes)); assert.deepEqual(fs.readFileSync(path.join(dir, "b.bin")), bytes); writeFileAtomic(path.join(dir, "c.bin"), new Uint8Array(bytes)); assert.deepEqual(fs.readFileSync(path.join(dir, "c.bin")), bytes); writeFileAtomic(path.join(dir, "empty"), ""); assert.equal(fs.statSync(path.join(dir, "empty")).size, 0);
    assert.throws(() => partly(0, () => writeFileAtomic(file, "new")), /could not be written completely/); assert.throws(() => writeFileAtomic(file, undefined), TypeError); assert.equal(fs.readFileSync(file, "utf8"), text); assert.deepEqual(names(dir), []);
  });
  test("no other file of the server ignores how much one write really wrote", () => {
    const dir = new URL("../server/", import.meta.url); const bad = [];
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".mjs"))) for (const line of fs.readFileSync(new URL(f, dir), "utf8").split("\n")) if (/\bwriteSync\((?!2,)/.test(line) && !/const n = fs\.writeSync\(fd, buf, offset, buf\.length - offset\);/.test(line)) bad.push(`${f}: ${line.trim()}`);
    assert.deepEqual(bad, []);
  });
  test("the ad blocker, over HTTP", async () => {
    const base = tempDir("rsds-v1111-ab-"); const app = await serve(base);
    try { for (const step of ["rename", "write"]) { const r = await failing(step, "adblock.json", () => fetch(`${app.url}/api/v2/adblock/toggle`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"enabled":true}' })); assert.ok(r.status >= 400, String(r.status)); assert.deepEqual(names(path.join(base, "data")).filter((n) => /adblock/.test(n)), []); } } finally { await app.close(); }
  });
  test("the production files of a project: the export and the baseline; and the list of a Studio copy", async () => {
    const base = tempDir("rsds-v1111-pm-"); const app = await serve(base);
    try {
      const dir = tempDir("rsds-v1111-pd-"); put(dir, "package.json", '{"name":"x","version":"1.0.0"}'); put(dir, "src/index.js", "export const a = 1;\n"); const pr = app.store.addProject({ name: "p", path: dir });
      const audit = await auditProjectMethods({ projectDir: dir, projectId: pr.id, db: app.store });
      for (const target of ["methods.json", "baseline.json"]) for (const step of ["rename", "write"]) {
        await assert.rejects(failing(step, target, () => applyMethodUpgrade({ projectDir: dir, projectId: pr.id, db: app.store, proposedContract: audit.proposedContract, baselineDebt: audit.baselineDebt, approvedBy: "user_click", createCheckpoint: async () => ({ ok: true }) })), /ENOSPC/, `${target} ${step}`);
        assert.deepEqual(names(dir), [], `${target} ${step}`);
      }
      const dataDir = tempDir("rsds-v1111-sn-"); const real = fs.renameSync; let hits = 0; fs.renameSync = (from, to) => { if (/\.json$/.test(String(to)) && String(to).startsWith(path.resolve(dataDir))) { hits++; throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); } return real(from, to); };
      let s; try { s = await createSnapshot({ dataDir, projectPath: dir, owns: ["src"] }).catch((e) => ({ ok: false, message: e.message })); } finally { fs.renameSync = real; }
      assert.equal(s.ok, false); assert.ok(hits > 0); assert.deepEqual(names(dataDir), []);
    } finally { await app.close(); }
  });
  test("the clean-up knows the leftovers of older versions by their exact names, and no other file", () => {
    const own = (n) => OWNED_TMP_RES.some((re) => re.test(n));
    for (const n of ["remote_web_push.json.4120.0a1b2c3d.tmp", "plugins.json.4120.1766000000000.tmp", "adblock.json.4120.tmp"]) assert.ok(own(n), n);
    for (const n of ["my.tmp", "notes.json.4120.tmp", "my-adblock.json.4120.tmp", "adblock.json.4120.tmp.bak", "plugins.json", "adblock.json", "plugins.json.x.tmp", "remote_web_push.json.4120.zzzzzzzz.tmp"]) assert.equal(own(n), false, n);
  });
});

test("a paired phone stays let in when its last-seen time cannot be saved, with one try per minute", () => {
  let t = 1_000_000_000; const dir = tempDir("rsds-v1111-ph-"); const s = createDeviceTokenStore({ dataDir: dir, now: () => t }); const { token, deviceId } = s.issue({ label: "Phone" });
  const real = fs.renameSync; let tries = 0; let calls = 0; fs.renameSync = (from, to) => { if (path.basename(String(to)) === "remote_devices.json") { calls++; throw Object.assign(new Error("EPERM"), { code: "EPERM" }); } return real(from, to); };
  try {
    for (let i = 0; i < 12; i++) { const c = calls; t += 5000; assert.equal(s.verify(token)?.deviceId, deviceId); if (calls > c) tries++; } assert.equal(tries, 1, "one save in this minute");
    t += DEVICE_LAST_SEEN_SAVE_MS; const c = calls; assert.ok(s.verify(token)); assert.ok(calls > c, "tried again");
  } finally { fs.renameSync = real; }
  t += 2 * DEVICE_LAST_SEEN_SAVE_MS; assert.ok(s.verify(token)); assert.equal(JSON.parse(read(dir, "remote_devices.json")).devices[0].lastSeenAt, t); assert.equal(s.verify("not-a-token-of-anybody"), null);
});

test("15 more kinds of files that run something are never opened from a chat, however they are written", () => {
  for (const x of ["pyc", "pyo", "pyzw", "wsb", "searchconnector-ms", "xlam", "xla", "xltm", "dotm", "ppam", "potm", "ppsm", "sldm", "iqy", "slk"]) for (const n of [`a.${x}`, `A.${x.toUpperCase()}`, `a.${x}.`, `a.txt.${x} `]) assert.ok(isBlockedExtension(n), n);
  for (const n of ["a.py.txt", "a.xlsx", "a.docx", "a.pptx", "a.png", "slk", "a.csv"]) assert.equal(isBlockedExtension(n), false, n);
});

// ==================================================================================================== scheduled runs
describe("a scheduled run is paid once", () => {
  const MIN = 60_000; const T0 = Date.UTC(2027, 0, 4, 12, 0, 0);
  const rig = (task, o = {}) => {
    const c = { now: T0, ran: 0, errors: [], dir: o.dir || tempDir("rsds-v1111-sch-") }; c.file = path.join(c.dir, "scheduled_tasks.json"); if (task) fs.writeFileSync(c.file, JSON.stringify([].concat(task).map((x) => ({ id: "t1", title: "Nightly", prompt: "go", target: "", permissionMode: "inherit", projectId: null, enabled: true, history: [], runCount: 0, updatedAt: T0 - MIN, ...x }))));
    const threads = []; const store = { state: { threads }, getProject: () => null, getProtocol: () => "normal", addThread: (x) => { const t = { id: `th${threads.length}`, ...x }; threads.push(t); return t; }, updateThread: (id, p) => Object.assign(threads.find((t) => t.id === id), p), setPermission() {}, addMessage() {} };
    c.open = () => { c.s = createScheduler({ store, dataDir: c.dir, clock: () => c.now, staggerMs: 0, emit: (type, e) => { if (type === "error") c.errors.push(e.error); }, orchestrator: { handleMessage: async () => { c.ran++; await o.during?.(c); return { ok: true }; } } }); return c; };
    c.disk = () => JSON.parse(fs.readFileSync(c.file, "utf8")); return c.open();
  };
  const EVERY = { schedule: { kind: "interval", everyMinutes: 5 }, nextRunAt: T0 - 1000 }; const ONCE = { schedule: { kind: "once", runAt: T0 - 1000 }, nextRunAt: T0 - 1000 };
  const noPath = (c) => { for (const e of c.errors) assert.doesNotMatch(e, /[A-Za-z]:[\\/]|rsds-v1111/); };
  test("a file that cannot be replaced: ten looks start nothing and say so once; after that it runs once", { skip: !WIN && "a Windows file lock" }, async () => {
    const c = rig(EVERY); const free = await hold(c.file, "Read");
    try { for (let i = 0; i < 10; i++) { c.now += 15_000; await c.s.tick(); } assert.equal(c.ran, 0); assert.equal(c.errors.length, 1, c.errors.join("\n")); assert.match(c.errors[0], /"Nightly" was not started/); noPath(c); } finally { await free(); }
    await c.s.tick(); await c.s.tick(); assert.equal(c.ran, 1); const [t] = c.disk(); assert.deepEqual([t.lastStatus, t.runCount, t.history.length, "claimedDueAt" in t], ["done", 1, 1, false]); assert.ok(t.nextRunAt > c.now);
  });
  test("a file that is held from the start: nothing runs, nothing is lost, and nothing is written over", { skip: !WIN && "a Windows file lock" }, async () => {
    const c = rig(EVERY); const before = c.disk(); const free = await hold(c.file, "None"); const d = rig(null, { dir: c.dir });
    try { for (let i = 0; i < 10; i++) await d.s.tick().catch(() => {}); assert.equal(d.ran, 0); } finally { await free(); }
    assert.deepEqual(c.disk(), before); await d.s.tick(); assert.equal(d.ran, 1);
  });
  for (const [kind, task] of [["interval", EVERY], ["once", ONCE]]) test(`the file is taken while the run goes on (${kind}): one paid run, its result is shown and saved later`, { skip: !WIN && "a Windows file lock" }, async () => {
    let free; const c = rig(task, { during: async (x) => { free ??= await hold(x.file, "Read"); } });
    try {
      await c.s.tick(); assert.equal(c.ran, 1); assert.equal(c.disk()[0].claimedDueAt, T0 - 1000, "the claim is on the disk"); for (let i = 0; i < 10; i++) { c.now += MIN; await c.s.tick(); }
      assert.equal(c.ran, 1); assert.equal(c.errors.length, 1, c.errors.join("\n")); assert.match(c.errors[0], /ran, but its result is not saved yet/); noPath(c); assert.deepEqual([c.s.list()[0].lastStatus, c.s.list()[0].runCount], ["done", 1]);
      assert.throws(() => c.s.update("t1", { title: "Edited" }), (e) => e.status === 409 || e.storeUnavailable === true);
    } finally { await free?.(); }
    c.s.update("t1", { title: "Edited" }); const [t] = c.disk(); assert.deepEqual([t.title, t.lastStatus, t.runCount, "claimedDueAt" in t], ["Edited", "done", 1, false]); assert.equal(t.enabled, kind === "interval");
    c.now += 6 * MIN; await c.s.tick(); assert.equal(c.ran, kind === "interval" ? 2 : 1);
  });
  test("two tasks wait for the file at the same time: both results are saved, and an edit of one keeps both", async () => {
    const c = rig([{ ...EVERY }, { ...EVERY, id: "t2", title: "Second" }]); const real = fs.renameSync; let block = false;
    fs.renameSync = (from, to) => { if (block && String(to).endsWith("scheduled_tasks.json")) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); return real(from, to); };
    try { const run = c.s.tick(); await new Promise((r) => setImmediate(r)); block = true; await run; } finally { fs.renameSync = real; }
    const ran = c.ran; c.s.update("t2", { title: "Renamed" }); await c.s.tick(); assert.equal(c.ran, 2, `${ran} before`); assert.deepEqual(c.disk().map((t) => [t.title, t.runCount, t.lastStatus]), [["Nightly", 1, "done"], ["Renamed", 1, "done"]]);
  });
  test("the app was closed in the middle of a run: it is reported once and never run again by itself", async () => {
    for (const [task, on] of [[{ schedule: ONCE.schedule, nextRunAt: null, claimedDueAt: T0 - 1000 }, false], [{ schedule: EVERY.schedule, nextRunAt: T0 + 4 * MIN, claimedDueAt: T0 - 1000 }, true]]) {
      const c = rig(task); await c.s.tick(); await c.s.tick(); assert.equal(c.ran, 0); assert.equal(c.errors.length, 1); assert.match(c.errors[0], /cut off/);
      const [t] = c.disk(); assert.deepEqual([t.enabled, t.lastStatus, t.history.length, "claimedDueAt" in t], [on, "failed", 1, false]); assert.match(t.lastError, /closed before the result/);
      c.open(); await c.s.tick(); assert.equal(c.errors.length, 1, "once"); c.now -= 60 * MIN; await c.s.tick(); assert.equal(c.ran, 0, "not when the clock goes back either"); c.now += 66 * MIN; await c.s.tick(); assert.equal(c.ran, on ? 1 : 0);
    }
  });
  test("Run Now before its time needs no claim, and the planned time still comes", async () => {
    const c = rig({ schedule: { kind: "once", runAt: T0 + 60 * MIN }, nextRunAt: T0 + 60 * MIN }); await c.s.run("t1"); assert.deepEqual([c.ran, c.disk()[0].nextRunAt, c.disk()[0].enabled], [1, T0 + 60 * MIN, true]); c.now += 61 * MIN; await c.s.tick(); await c.s.tick(); assert.equal(c.ran, 2);
  });
});

// ==================================================================================================== secrets
const j = (...p) => p.join("");
const TOKENS = {
  gitlab: j("glp", "at-", "aB3dE5gH7jK9mN1pQ3sT"), slack: j("xo", "xb-", "123456789012-abcdefABCDEF"), "slack app": j("xa", "pp-1-", "A0123456789-abcdef"), npm: j("np", "m_", "aB3dE5gH7jK9mN1pQ3sT5vW7xY9zA1cD3eF5"), huggingface: j("h", "f_", "aBcDeFgHiJkLmNoPqRsTuVwXyZaBcDeFgH"),
  aws: j("AK", "IA", "Q7WERTYU2OPASDFG"), stripe: j("sk", "_live_", "9aB8cD7eF6gH5iJ4kL"), openai: j("s", "k-", "proj-aB3dE5gH7jK9mN1pQ3sT5vW7"), jwt: j("ey", "JhbGciOiJIUzI1NiJ9", ".ey", "JzdWIiOiIxMjM0NTY3ODkwIn0", ".dozjgNryP4J3jVmNHl0w5N"), github: j("gh", "p_", "aB3dE5gH7jK9mN1pQ3sT5vW7xY9zA1cD3eF5"), google: j("AI", "za", "SyA1bC3dE5fG7hI9jK1lM3nO5pQ7rS9tU1v"),
};
const E = "\u001b"; const B = "\\"; // the real sign, and one backslash
const FORMS = { colour: (t) => `${E}[32m${t}${E}[0m`, "two colours": (t) => `${E}[1;38;5;208m${E}[K${t}${E}[m`, "u001b": (t) => `${B}u001b[31m${t}${B}u001b[0m`, "x1b": (t) => `${B}x1b[1m${t}${B}x1b[0m`, "033": (t) => `${B}033[1;33m${t}${B}033[0m`, "json line": (t) => `{"o":"done${B}n${t}${B}nend"}`, "json tab": (t) => `{"o":"done${B}t${t}${B}r${B}nend"}`, "twice in json": (t) => `done${B}${B}n${t}${B}${B}n` };
const stream = (parts, soft = false) => { const s = createStreamScrubber(scrubWorkerText); let out = ""; for (const p of parts) { out += s.push(p); if (soft) out += s.softFlush(); } return out + s.flush(); };
const pieces = (t, n) => t.match(new RegExp(`[\\s\\S]{1,${n}}`, "g"));

describe("keys behind colour codes and escaped line ends", () => {
  for (const [kind, token] of Object.entries(TOKENS)) test(kind, () => {
    for (const [form, put] of Object.entries(FORMS)) {
      const text = `log ${put(token)} after`; const want = `log ${put("[redacted]")} after`; assert.equal(scrubWorkerText(text), want, form); assert.equal(secretText(put(token)), true, `${form}: Git saving refuses it`);
      for (const n of [1, 2, 7]) for (const soft of [false, true]) assert.equal(stream(pieces(text, n), soft), want, `${form}, pieces of ${n}, soft ${soft}`);
      for (let i = 1; i < text.length; i++) assert.equal(stream([text.slice(0, i), text.slice(i)], true), want, `${form}, cut at ${i}`);
    }
  });
  test("a Bearer token and an npm line behind them as well", () => {
    const t = "aB3dE5gH7jK9mN1pQ3sT5vW7"; for (const [form, put] of Object.entries(FORMS)) for (const head of ["Bearer ", j("_auth", "Token=")]) { const text = `x ${put(head + t)} y`; assert.equal(scrubWorkerText(text).includes(t), false, form); for (const n of [1, 7]) assert.equal(stream(pieces(text, n), true).includes(t), false, `${form}, pieces of ${n}`); }
  });
  test("ordinary words with colours, paths and prose stay, in one piece and in many", () => {
    for (const t of [`${E}[32mok${E}[0m all well`, `C:${B}new${B}task-list${B}risk-assessment-for-the-whole-team-in-2027`, `"a${B}nb${B}tc"`, "task-management-and-risk-analysis", `${B}u001b[1mbold${B}u001b[0m`, `ends with ${B}`, `ends with ${E}[3`]) { assert.equal(scrubWorkerText(t), t); for (const n of [1, 3]) assert.equal(stream(pieces(t, n), true), t); }
  });
  test("the tail of a failed check hides a coloured key, and its colours are gone", () => {
    const t = failureTail({ stderr: `${E}[31mError:${E}[0m key ${E}[1m${TOKENS.gitlab}${E}[0m refused` }); assert.equal(t, "Error: key [redacted] refused");
    assert.equal(failureTail({ stderr: `split ${TOKENS.gitlab.slice(0, 9)}${E}[1m${TOKENS.gitlab.slice(9)}` }), "split [redacted]", "a colour in the middle of a key does not save it");
  });
});

describe("a private key with something before each line", () => {
  const BODY = Array.from({ length: 5 }, (_, i) => `${j("MIIE", "vQIBADANBgkqhkiG9w0BAQEF")}${i}${"aB3+/xYz".repeat(4)}`); const TAIL = "Zm9vYg==";
  const lines = [j("-----BEGIN RSA PRIVATE", " KEY-----"), ...BODY, TAIL, j("-----END RSA PRIVATE", " KEY-----")]; const headed = [lines[0], "Proc-Type: 4,ENCRYPTED", "DEK-Info: AES-256-CBC,0A1B2C3D", "", ...lines.slice(1)];
  const PRE = {
    "file:line:": (l, i) => `keys/server.pem:${i + 1}:${l}`, "file:": (l) => `server.pem:${l}`, "file-line-": (l, i) => `server.pem-${i + 1}-${l}`, "drive:file:line:": (l, i) => `${j("D", ":")}${B}k${B}server.pem:${i + 1}:${l}`, "container": (l) => `web-1  | ${l}`, "iso time": (l) => `2027-01-04T12:00:00.123456789Z ${l}`, "[time]": (l) => `[2027-01-04 12:00:00] ${l}`,
    "clock": (l) => `12:00:01 ${l}`, "colours": (l) => `${E}[32m${l}${E}[0m`, "coloured search": (l, i) => `${E}[35mserver.pem${E}[m${E}[36m:${E}[m${E}[32m${i + 1}${E}[m${E}[36m:${E}[m${l}`, "container and time": (l) => `web-1  | 2027-01-04T12:00:00Z ${l}`, "+ of a difference": (l) => `+${l}`,
  };
  for (const [name, pre] of Object.entries(PRE)) test(name, () => {
    for (const [what, all] of [["plain", lines], ["with a head", headed]]) for (const nl of ["\n", "\r\n", `${B}n`]) {
      const text = `before${nl}${all.map(pre).join(nl)}${nl}plain words stay`; for (const [how, out] of [["whole", scrubWorkerText(text)], ["7", stream(pieces(text, 7), true)], ["1", stream(pieces(text, 1))]]) {
        for (const secret of [...BODY.map((b) => b.slice(6, 40)), TAIL, "aB3+"]) assert.equal(out.includes(secret), false, `${what}, ${how}: ${out}`); assert.ok(out.startsWith("before") && out.endsWith("plain words stay"), out); assert.ok(out.includes("[redacted]"));
      }
    }
  });
  test("a mere mention hides no line after it", () => {
    for (const next of ["error: failed", "web-1  | started", "12:00:01 done", "server.pem:12: the file was not found", "note: see README.md for the rest"]) { const t = `${lines[0]} is how it starts\n${next}\nlast`; assert.equal(scrubWorkerText(t), `[redacted] is how it starts\n${next}\nlast`); const u = `${lines[0]}\n${next}\nlast words here`; assert.ok(scrubWorkerText(u).includes(next), next); }
  });
});

// ==================================================================================================== texts that took minutes
describe("long odd texts take a moment", () => {
  const LIMIT = 1500; // generous for a busy PC: before v1.1.11 each took from many seconds to minutes
  const quick = (name, f) => { const a = performance.now(); const r = f(); const ms = performance.now() - a; assert.ok(ms < LIMIT, `${name}: ${Math.round(ms)} ms`); return r; };
  const N = 200_000;
  test("secretText: many secret words, long names and long values, and nothing on a long line is skipped", () => {
    for (const [n, t] of Object.entries({ words: "secret".repeat(N / 6), dotted: "secret.".repeat(N / 7), dashes: `${"-password".repeat(N / 9)} x`, spaces: `secret${" ".repeat(N)}x`, name: "a".repeat(N), equals: `${"secret=".repeat(N / 7)}!`, colours: `${E}[32m`.repeat(N / 5) })) { quick(n, () => secretText(t)); quick(`${n}, scrub`, () => scrubWorkerText(t)); }
    assert.equal(secretText(`${"x ".repeat(N / 2)} my_password = "${j("hunter2", "2024xyz")}"`), true); assert.equal(secretText(`db_password: ${j("hunter2", "2024x")}`), true); assert.equal(secretText(`${"n".repeat(100)}_api_key = ${j("a1b2c3d4", "e5f6a7b8")}`), true);
  });
  test("a private key with very long lines", () => {
    const head = j("-----BEGIN PRIVATE", " KEY-----\n"); for (const [n, t] of Object.entries({ spaces: `${" ".repeat(N)}x`, "inner spaces": `A${" ".repeat(N)}x`, "4096": `${"A".repeat(4095)} ${"a:".repeat(2000)}`, dashes: "a-1".repeat(N / 3), names: "a:".repeat(N / 2), escapes: `${B}t`.repeat(N / 2), many: `${"a:1:".repeat(30)}x\n`.repeat(N / 120) })) quick(n, () => scrubWorkerText(head + t + "\nend"));
  });
  test("the signature of a failure keeps its value, and a long dotted name costs nothing", () => {
    quick("dots", () => failureSignature({ check: "t", text: `${"a.".repeat(N / 2)}\nError: x` })); quick("dashes", () => failureSignature({ check: "t", text: `a${"-".repeat(N)}\nError: x` }));
    const one = (place) => failureSignature({ check: "npm test", text: `Error: broken\n    at run (${place})` }); assert.equal(one("src/app.js:12:5"), one("src/app.js:99:1")); assert.notEqual(one("src/app.js:12:5"), one("src/other.js:12:5")); assert.equal(one("node:internal/x.js:1:2"), one("node:other/y.js:1:2"));
  });
  test("chat orders: a pasted log of empty lines is read in full and quickly", () => {
    for (const sign of ["\r", " ", "\u2028", "\t"]) quick(JSON.stringify(sign), () => detectChatStartIntent(`${sign.repeat(N)}x`)); assert.deepEqual(detectChatStartIntent(`${"\r\n".repeat(100)}proceed`), detectChatStartIntent("proceed")); assert.deepEqual(detectChatStartIntent("  > proceed"), detectChatStartIntent(""));
  });
  test("a reviewer's answer full of open braces is not readable, and never an approval", () => {
    const packet = { shown: "", directive: "x" }; const pass = '{"verdict":"pass","findings":[]}'; const seen = JSON.stringify({ findings: [{ observableId: "a", status: "meets", evidence: "output" }] }); const look = (t) => parseFindings(t, [{ id: "a", level: "must", text: "x" }], ["output"]);
    for (const [n, t] of Object.entries({ open: "{".repeat(N), closed: `${"{".repeat(N)}}`, nested: `${'{"a":'.repeat(N / 5)}1${"}".repeat(N / 5)}`, strings: '{"'.repeat(N / 2) })) { assert.equal(quick(n, () => parseBlindReply(t, packet)).ok, false, n); assert.equal(quick(`${n}, picture`, () => look(t)).ok, false, n); }
    const heavy = `${"{ ".repeat(Math.ceil(SCAN_WORK_MAX / N) * 2)}${" ".repeat(N)}`; assert.equal(quick("budget", () => parseBlindReply(`${pass}${heavy}}`, packet)).ok, false, "even with a pass before it"); assert.equal(quick("budget, picture", () => look(`${heavy}${seen}`)).ok, false);
    assert.equal(parseBlindReply(`I looked at { and {{ too.\n${pass}`, packet).ok, true); assert.equal(look(`{ not this } ${seen} {`).ok, true);
  });
});
