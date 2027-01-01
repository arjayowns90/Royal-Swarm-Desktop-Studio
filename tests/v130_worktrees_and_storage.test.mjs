// v1.3.0 Phase 1 (WRK-44, HST-36, DAT-22): checkouts inside the project, park and materialize, Settings › Storage, and no temp folder left behind.
// Offline: throwaway repositories in the temp folder, no model and no network.
import test, { after, describe } from "node:test";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { git } from "../server/checkpoints.mjs";
import { createWorktreeManager, isRebuildable, keepRefFor, PLACE_CODE, projectHash, seedRefFor } from "../server/git_worktrees.mjs";
import { ceilingEnv, RSDS_INTERNAL_SKIP_DIRS, worktreeCeiling } from "../server/internal_dirs.mjs";
import { removeTree, removeTreeSync } from "../server/tree_remove.mjs";
import { listUncommitted, withProjectLock } from "../server/uncommitted_files.mjs";
import { projectFiles } from "../server/project_files.mjs";
import { scanOwnedFiles } from "../server/scoped_snapshots.mjs";
import { scanWindowCalls } from "../server/godot_capture.mjs";
import { auditProjectMethods } from "../server/methods_upgrade.mjs";
import { scanRepoForSuggestions } from "../server/studio_ownership.mjs";
import { assertContainedReadableFile, resolveVizFile } from "../server/local_open.mjs";
import { validateInstall } from "../server/local_image.mjs";
import { openTestTemp, ownedPrefix, ownerAlive, ownerOf, ownStart, RUNTIME_PREFIXES, sweepRuntimeTemp, sweepTestRoots, writeOwner } from "../server/temp_owner.mjs";
import { createWorktreeKeeper } from "../server/worktree_keeper.mjs";
import { createWorktreeStorage } from "../server/worktree_storage.mjs";
import { copiesResultHtml, mountStoragePanel, workingCopiesHtml } from "../web/storage_panel.js";
import { startDemo } from "../scripts/demo_server.mjs";
import { closeAll, makeHive, script, until, write } from "./v2120_studio_rig.mjs";

after(closeAll);
const WIN = process.platform === "win32";
function tmp(t, tag = "x") {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `rsds-v130-${tag}-`)));
  t.after(() => removeTreeSync(dir));
  return dir;
}
const put = (dir, rel, text) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
async function g(cwd, ...args) { const r = await git(args, { cwd }); assert.ok(r.ok, `git ${args.join(" ")}: ${r.stderr || r.error}`); return r.stdout.trim(); }
async function repoIn(dir, files = { "a.txt": "one\n" }) {
  fs.mkdirSync(dir, { recursive: true });
  await g(dir, "init", "-q", "-b", "main");
  await g(dir, "config", "user.name", "T"); await g(dir, "config", "user.email", "t@example.invalid"); await g(dir, "config", "core.autocrlf", "false");
  for (const [f, x] of Object.entries(files)) put(dir, f, x);
  await g(dir, "add", "-A"); await g(dir, "commit", "-q", "-m", "first");
  return dir;
}
async function rig(t, opts = {}) {
  const home = tmp(t); const repo = await repoIn(path.join(home, "game"), opts.files); const data = path.join(home, "data"); fs.mkdirSync(data);
  const wm = createWorktreeManager({ dataDir: data, projectPaths: () => [repo], ...opts.manager });
  return { home, repo, data, wm };
}
const registered = async (repo) => (await g(repo, "worktree", "list", "--porcelain")).split("\n").filter((l) => l.startsWith("worktree ")).length;
const legacyCopy = async (r, id) => { const dir = path.join(r.data, "worktrees", projectHash(r.repo), id); await g(r.repo, "worktree", "add", "-q", "-b", `hmd/${id}`, dir); return dir; };

describe("working copies and temp folders", { concurrency: 4 }, () => { // every test has folders of its own
// ------------------------------------------------------------------------------------------------ places (WRK-44)

test("WRK-44: a new copy lies in <project>/.royalswarm/wt, is left out of Git and carries the marker files", async (t) => {
  const { repo, data, wm } = await rig(t);
  const wt = await wm.create(repo, "w1");
  assert.equal(wt.path, path.join(repo, ".royalswarm", "wt", "w1"));
  assert.equal(await g(repo, "status", "--porcelain"), "", "the project shows no new files");
  assert.ok(fs.existsSync(path.join(repo, ".royalswarm", ".gdignore")));
  assert.match(fs.readFileSync(path.join(repo, ".royalswarm", "CACHEDIR.TAG"), "utf8"), /^Signature: 8a477f597d28d172789f06886806bc55/);
  const lines = () => fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8").split("\n").filter((l) => l === "/.royalswarm/").length;
  assert.equal(lines(), 1);
  await wm.create(repo, "w2");
  assert.equal(lines(), 1, "the line is written once");
  assert.ok(!fs.existsSync(path.join(data, "worktrees")), "nothing in the data folder");
});

test("WRK-44: beside the project, and never inside another repository", async (t) => {
  const { home, repo, wm } = await rig(t, { manager: { locationOf: () => "sibling" } });
  const wt = await wm.create(repo, "w1");
  assert.equal(wt.path, path.join(home, ".royalswarm-wt", projectHash(repo), "w1"));
  assert.ok(!fs.existsSync(path.join(repo, ".royalswarm")));
  put(wt.path, "b.txt", "b\n");
  assert.equal((await wm.park(repo, "w1")).parked, true);
  assert.equal((await wm.materialize(repo, "w1")).path, wt.path);
  const outer = await repoIn(path.join(home, "outer")); const inner = await repoIn(path.join(outer, "inner"));
  await assert.rejects(wm.create(inner, "w2"), (e) => e.code === PLACE_CODE && /another Git repository/.test(e.message));
});

test("WRK-44: a place that cannot hold the copy is refused with a reason, and nothing is made anywhere", async (t) => {
  await t.test("the longest path", async (t2) => {
    const deep = `${"d".repeat(60)}/${"e".repeat(60)}/file.txt`;
    const { repo, data, wm } = await rig(t2, { files: { [deep]: "x\n" }, manager: { pathLimit: 150 } });
    await assert.rejects(wm.create(repo, "w1"), (e) => e.code === PLACE_CODE && /longest path would have \d+ characters/.test(e.message));
    assert.ok(!fs.existsSync(path.join(repo, ".royalswarm")) && !fs.existsSync(path.join(data, "worktrees")));
    await g(repo, "config", "core.longpaths", "true");
    assert.ok(await wm.create(repo, "w1"), "the user's own Git setting allows it");
  });
  await t.test("tracked files under .royalswarm", async (t2) => {
    const { repo, wm } = await rig(t2, { files: { "a.txt": "a\n", ".royalswarm/mine.txt": "m\n" } });
    await assert.rejects(wm.create(repo, "w1"), (e) => e.code === PLACE_CODE && /already tracks/.test(e.message));
  });
  for (const at of [".royalswarm", ".royalswarm/wt", ".royalswarm/trash"]) {
    await t.test(`a link at ${at}`, async (t2) => {
      const { home, repo, data, wm } = await rig(t2);
      const away = path.join(home, "away"); put(away, "keep.txt", "k");
      fs.mkdirSync(path.dirname(path.join(repo, at)), { recursive: true });
      fs.symlinkSync(away, path.join(repo, at), "junction");
      await assert.rejects(wm.create(repo, "w1"), (e) => e.code === PLACE_CODE && /is a link/.test(e.message));
      assert.deepEqual(fs.readdirSync(away), ["keep.txt"]);
      assert.ok(!fs.existsSync(path.join(data, "worktrees")));
    });
  }
  await t.test("a .gitignore rule that brings it back", async (t2) => {
    const { repo, wm } = await rig(t2, { files: { ".gitignore": "!/.royalswarm/\n" } });
    await assert.rejects(wm.create(repo, "w1"), (e) => e.code === PLACE_CODE && /gitignore/.test(e.message));
  });
});

test("WRK-44: a project in a sub-folder keeps its checkouts in that folder, and runs in the same sub-folder", async (t) => {
  const { repo, data } = await rig(t, { files: { "sub [x]/a.txt": "a\n", "top.txt": "t\n" } });
  const sub = path.join(repo, "sub [x]"); const wm = createWorktreeManager({ dataDir: data, projectPaths: () => [sub] });
  const wt = await wm.create(sub, "w1");
  assert.equal(wt.path, path.join(sub, ".royalswarm", "wt", "w1")); assert.equal(wt.cwd, path.join(wt.path, "sub [x]"));
  assert.equal(await g(repo, "status", "--porcelain"), "");
  put(wt.cwd, "a.txt", "changed\n"); await wm.park(sub, "w1");
  const back = await wm.materialize(sub, "w1");
  assert.equal(back.cwd, wt.cwd); assert.equal(fs.readFileSync(path.join(back.cwd, "a.txt"), "utf8"), "changed\n");
});

// ------------------------------------------------------------------------------------------------ containment (HST-36)

test("HST-36: a checkout with a broken .git link never reaches the project around it", async (t) => {
  const { repo, wm } = await rig(t);
  const wt = await wm.create(repo, "w1"); const other = await wm.create(repo, "w2"); put(other.path, "b.txt", "b\n"); await wm.commitSnapshot(repo, "w2");
  const head = await g(repo, "rev-parse", "HEAD");
  put(wt.path, "a.txt", "bee\n"); fs.rmSync(path.join(wt.path, ".git"));
  const seenRepo = await git(["rev-parse", "--show-toplevel"], { cwd: wt.path });
  assert.equal(seenRepo.ok, false, "Git stops at the folder of the checkouts");
  put(repo, "user.txt", "the user's own\n");
  for (const call of [() => wm.commitSnapshot(repo, "w1"), () => wm.park(repo, "w1"), () => wm.syncSeed(repo, "w1"), () => wm.merge(repo, "w1"),
    () => wm.integrate({ root: repo, fromBranch: "hmd/w2", intoBranch: "hmd/w1" }), () => wm.integrate({ root: repo, fromBranch: "hmd/w1", intoBranch: "hmd/w2" })]) await assert.rejects(call, `${call}`);
  assert.equal(await g(repo, "rev-parse", "HEAD"), head); assert.equal(await g(repo, "status", "--porcelain"), "?? user.txt");
  assert.equal(fs.readFileSync(path.join(wt.path, "a.txt"), "utf8"), "bee\n", "the bee's file is still there");
  assert.equal((await wm.removeSafe(repo, "w1")).preserved, true, "nothing that cannot be looked at is removed by itself");
  await wm.remove(repo, "w1"); // the user's own Discard: only this folder and this branch
  assert.ok(!fs.existsSync(wt.path)); assert.equal(await g(repo, "rev-parse", "HEAD"), head); assert.equal(await g(repo, "status", "--porcelain"), "?? user.txt");
});

/** What the copy of a bee holds must be there, byte for byte, after every call that could have removed it. */
const offBranch = {
  "another branch": async (dir) => { await g(dir, "checkout", "-q", "-b", "my-own"); },
  "a detached HEAD": async (dir) => { await g(dir, "checkout", "-q", "--detach"); },
  "the middle of a rebase": async (dir, repo) => {
    put(dir, "a.txt", "bee\n"); await g(dir, "commit", "-q", "-am", "bee"); put(repo, "a.txt", "main\n"); await g(repo, "commit", "-q", "-am", "main");
    assert.equal((await git(["rebase", "main"], { cwd: dir })).ok, false, "the rebase stops at a conflict");
  },
};
for (const [what, leave] of Object.entries(offBranch)) {
  test(`HST-36: a copy on ${what} is a real copy: listed as such, and never removed or parked`, async (t) => {
    const { repo, wm } = await rig(t); const wt = await wm.create(repo, "w1"); await leave(wt.path, repo); put(wt.path, "open.txt", "not saved anywhere\n");
    const there = () => { assert.equal(fs.readFileSync(path.join(wt.path, "open.txt"), "utf8"), "not saved anywhere\n"); };
    const all = (await wm.list(repo, { includeParked: true })).worktrees; assert.equal(all.length, 1, JSON.stringify(all));
    assert.deepEqual([all[0].workerId, all[0].offBranch, Boolean(all[0].parked), all[0].path && path.resolve(all[0].path)], ["w1", true, false, wt.path]); there();
    const ds = await wm.diffStat(repo, "w1"); assert.equal(ds.empty, false); assert.ok(ds.files.some((x) => (x.path || x) === "open.txt"), JSON.stringify(ds)); there();
    for (const o of [{}, { forceDiscard: true }]) { const r = await wm.removeSafe(repo, "w1", o); assert.deepEqual([r.removed, r.preserved], [false, true], JSON.stringify(r)); there(); }
    for (const call of [() => wm.remove(repo, "w1"), () => wm.park(repo, "w1"), () => wm.merge(repo, "w1", { removeAfter: true }), () => wm.materialize(repo, "w1")]) { await assert.rejects(call, (e) => e.status === 409, `${call}`); there(); }
    assert.deepEqual((await wm.pruneClean(repo, { failedOrStoppedIds: new Set(["w1"]) })).pruned, []); there();
    assert.ok((await git(["rev-parse", "--verify", "--quiet", "refs/heads/hmd/w1"], { cwd: repo })).ok, "its branch is still there"); assert.equal(await registered(repo), 2);
  });
}

for (const [what, leave] of Object.entries(offBranch)) {
  test(`HST-36: a copy on ${what} that also lost its .git link is still refused as off_branch, and kept`, async (t) => {
    const { repo, wm } = await rig(t); const wt = await wm.create(repo, "w1"); await leave(wt.path, repo); const open = put(wt.path, "open.txt", "not saved anywhere\n"); fs.rmSync(path.join(wt.path, ".git"));
    await assert.rejects(wm.remove(repo, "w1"), (e) => e.status === 409 && e.code === "off_branch"); assert.equal(fs.readFileSync(open, "utf8"), "not saved anywhere\n");
    const r = await wm.removeSafe(repo, "w1", { forceDiscard: true }); assert.deepEqual([r.removed, r.preserved, r.code], [false, true, "off_branch"]); assert.deepEqual((await wm.pruneClean(repo, { failedOrStoppedIds: new Set(["w1"]) })).pruned, []);
    assert.equal(fs.readFileSync(open, "utf8"), "not saved anywhere\n"); assert.ok((await git(["rev-parse", "--verify", "--quiet", "refs/heads/hmd/w1"], { cwd: repo })).ok); assert.equal(await registered(repo), 2);
  });
}

test("HST-36: remove() deletes a folder only with proof that it is this bee's own copy", async (t) => {
  await t.test("a .git in it that leads somewhere else: the folder is somebody's, although Git lists the path", async (t2) => {
    const { repo, wm } = await rig(t2);
    for (const [id, make] of [["w1", (dir) => put(dir, ".git", "gitdir: ../../../elsewhere\n")], ["w2", (dir) => put(dir, ".git/config", "[core]\n")]]) {
      const wt = await wm.create(repo, id); removeTreeSync(wt.path); const mine = put(wt.path, "mine.txt", "mine\n"); make(wt.path);
      await assert.rejects(wm.remove(repo, id), (e) => e.status === 409 && e.code === "not_ours", id); assert.equal((await wm.removeSafe(repo, id, { forceDiscard: true })).preserved, true, id);
      assert.equal(fs.readFileSync(mine, "utf8"), "mine\n", id); assert.ok((await git(["rev-parse", "--verify", "--quiet", `refs/heads/hmd/${id}`], { cwd: repo })).ok, id);
    }
  });
  await t.test("somebody's folder with the name of a parked bee", async (t2) => {
    const { repo, wm } = await rig(t2); const wt = await wm.create(repo, "w1"); put(wt.path, "b.txt", "b\n"); await wm.park(repo, "w1"); const mine = put(wt.path, "mine.txt", "mine\n");
    await assert.rejects(wm.remove(repo, "w1"), (e) => e.status === 409 && e.code === "not_ours"); assert.equal((await wm.removeSafe(repo, "w1", { forceDiscard: true })).preserved, true);
    assert.equal(fs.readFileSync(mine, "utf8"), "mine\n"); assert.equal(await g(repo, "show", "hmd/w1:b.txt"), "b", "a refusal changes nothing, the branch included");
  });
  await t.test("a whole repository of the user's, and a worktree that was moved there", async (t2) => {
    const { home, repo, wm } = await rig(t2); const at = (id) => path.join(repo, ".royalswarm", "wt", id); await wm.create(repo, "w0");
    await repoIn(at("w1")); const moved = path.join(home, "moved"); await g(repo, "worktree", "add", "-q", "-b", "users-own", moved); put(moved, "open.txt", "open\n"); fs.renameSync(moved, at("w2"));
    for (const id of ["w1", "w2"]) { await assert.rejects(wm.remove(repo, id), (e) => e.status === 409, id); assert.ok(fs.existsSync(path.join(at(id), ".git")), id); }
    assert.equal(fs.readFileSync(path.join(at("w2"), "open.txt"), "utf8"), "open\n");
  });
  await t.test("the folder of the copies is a link to another place", async (t2) => {
    const { home, repo, wm } = await rig(t2); const wt = await wm.create(repo, "w1"); await wm.park(repo, "w1"); const base = path.dirname(wt.path);
    const away = path.join(home, "away"); const mine = put(away, "w1/mine.txt", "mine\n"); fs.rmdirSync(base); fs.symlinkSync(away, base, "junction");
    await assert.rejects(wm.remove(repo, "w1"), (e) => [403, 409].includes(e.status)); assert.equal(fs.readFileSync(mine, "utf8"), "mine\n");
  });
  await t.test("the folder of the copies became a link to the copies of another project", async (t2) => {
    const a = await rig(t2); const b = await repoIn(path.join(a.home, "other")); const wm = createWorktreeManager({ dataDir: a.data, projectPaths: () => [a.repo, b] });
    const own = await wm.create(a.repo, "w1"); await wm.park(a.repo, "w1"); const theirs = await wm.create(b, "w1"); put(theirs.path, "open.txt", "open\n");
    fs.rmdirSync(path.dirname(own.path)); fs.symlinkSync(path.dirname(theirs.path), path.dirname(own.path), "junction");
    await assert.rejects(wm.remove(a.repo, "w1"), (e) => [403, 409].includes(e.status)); assert.equal(fs.readFileSync(path.join(theirs.path, "open.txt"), "utf8"), "open\n"); assert.equal(await registered(b), 2);
  });
  await t.test("a copy Git forgot still goes: its own link proves it", async (t2) => {
    const { repo, wm } = await rig(t2); const wt = await wm.create(repo, "w1"); fs.rmSync(path.join(repo, ".git", "worktrees", "w1"), { recursive: true });
    assert.equal(await registered(repo), 1); assert.equal((await wm.removeSafe(repo, "w1")).preserved, true, "nothing looks into it by itself"); await wm.remove(repo, "w1"); assert.ok(!fs.existsSync(wt.path));
  });
  await t.test("a removal that failed halfway can be tried again", { skip: !WIN && "only Windows holds open files" }, async (t2) => {
    const { repo, wm } = await rig(t2); const wt = await wm.create(repo, "w1"); const c = spawn(process.execPath, ["-e", "console.log(1);setInterval(()=>{},1000)"], { cwd: wt.path, windowsHide: true }); await new Promise((r) => c.stdout.once("data", r));
    try { await assert.rejects(wm.remove(repo, "w1")); } finally { const ended = new Promise((r) => c.once("exit", r)); c.kill("SIGKILL"); await ended; }
    assert.ok(fs.existsSync(wt.path), "a program that runs in a folder keeps it");
    await wm.remove(repo, "w1"); assert.ok(!fs.existsSync(wt.path)); assert.deepEqual((await wm.list(repo, { includeParked: true })).worktrees, []);
  });
});

test("WRK-10: what only a copy has is never removed by itself", async (t) => {
  const { repo, wm } = await rig(t, { files: { "a.txt": "a\n", ".gitignore": "*.key\nbuild/\nnode_modules/\n" } });
  const key = await wm.create(repo, "w1"); put(key.path, "my.key", "k"); const inner = await wm.create(repo, "w2"); await repoIn(path.join(inner.path, "build", "sub")); const plain = await wm.create(repo, "w3"); put(plain.path, "node_modules/x/i.js", "1"); put(plain.path, "build/out.bin", "x");
  for (const wt of [key, inner]) { const r = await wm.removeSafe(repo, path.basename(wt.path)); assert.equal(r.preserved, true, JSON.stringify(r)); assert.ok(fs.existsSync(wt.path)); }
  assert.deepEqual((await wm.pruneClean(repo)).pruned, ["w3"], "what a tool builds again goes"); assert.ok(fs.existsSync(path.join(key.path, "my.key")) && fs.existsSync(path.join(inner.path, "build", "sub", ".git")));
});

test("HST-36: the ceiling is set for managed folders only, and keeps a value the user has", () => {
  const wt = path.join(path.resolve("/p"), ".royalswarm", "wt"); const hash = "0123456789ab";
  assert.equal(worktreeCeiling(path.join(wt, "w1", "src")), wt);
  assert.equal(worktreeCeiling(path.join(path.resolve("/p"), ".royalswarm-wt", hash, "w1")), path.join(path.resolve("/p"), ".royalswarm-wt", hash));
  assert.equal(worktreeCeiling(path.join(path.resolve("/d"), "worktrees", hash, "w1")), path.join(path.resolve("/d"), "worktrees", hash));
  assert.equal(worktreeCeiling(path.resolve("/p/src")), null); assert.deepEqual(ceilingEnv(path.resolve("/p/src"), {}), {});
  assert.deepEqual(ceilingEnv(path.join(wt, "w1"), { git_ceiling_directories: "X" }), { git_ceiling_directories: `${wt}${path.delimiter}X` });
});

// ------------------------------------------------------------------------------------------------ park and materialize

test("park: everything is on the branch, only this one entry goes, and materialize brings it back", async (t) => {
  const { repo, wm } = await rig(t, { files: { "a.txt": "one\n", ".gitignore": "node_modules/\n" } });
  const wt = await wm.create(repo, "w1"); await wm.create(repo, "w2");
  const gone = path.join(path.dirname(repo), "moved-away"); await g(repo, "worktree", "add", "-q", "-b", "users-own", gone); fs.renameSync(gone, `${gone}2`); // a prune of the whole repository would drop this one
  put(wt.path, "new.txt", "new\n"); put(wt.path, "node_modules/x/i.js", "1"); fs.chmodSync(path.join(wt.path, "node_modules/x/i.js"), 0o444);
  const before = await registered(repo);
  const r = await wm.park(repo, "w1");
  assert.equal(r.parked, true); assert.equal(r.left, undefined);
  assert.ok(!fs.existsSync(wt.path) && fs.readdirSync(path.join(repo, ".royalswarm", "trash")).length === 0);
  assert.equal(await registered(repo), before - 1);
  assert.deepEqual((await wm.list(repo)).worktrees.map((w) => w.workerId), ["w2"]);
  const all = (await wm.list(repo, { includeParked: true })).worktrees;
  assert.deepEqual(all.map((w) => [w.workerId, Boolean(w.parked)]), [["w2", false], ["w1", true]]);
  assert.equal((await wm.park(repo, "w1")).already, true);
  const back = await wm.materialize(repo, "w1");
  assert.equal(back.materialized, true); assert.equal(back.path, wt.path);
  assert.equal(fs.readFileSync(path.join(back.path, "new.txt"), "utf8"), "new\n"); assert.equal(await g(back.path, "rev-parse", "HEAD"), r.head);
  assert.equal((await wm.materialize(repo, "w1")).materialized, false);
});

test("park: a program with an open file keeps the whole folder in place", { skip: !WIN && "only Windows holds open folders" }, async (t) => {
  const { repo, wm } = await rig(t);
  const wt = await wm.create(repo, "w1"); put(wt.path, "b.txt", "b\n");
  const fd = fs.openSync(path.join(wt.path, "b.txt"), "r");
  try { await assert.rejects(wm.park(repo, "w1"), (e) => e.code === "folder_locked"); } finally { fs.closeSync(fd); }
  assert.ok(fs.existsSync(path.join(wt.path, "a.txt")) && fs.existsSync(path.join(wt.path, ".git"))); assert.equal(await registered(repo), 2);
  assert.equal((await wm.park(repo, "w1")).parked, true);
});

test("park: what Git ignores and nobody can rebuild, another repository inside, and a copy in use all stay", async (t) => {
  let busy = null;
  const { repo, wm } = await rig(t, { files: { ".gitignore": "*.key\nbuild/\n" }, manager: { inUse: () => busy } });
  const wt = await wm.create(repo, "w1");
  const mine = put(wt.path, "my.key", "k"); put(wt.path, "build/out.bin", "x");
  await assert.rejects(wm.park(repo, "w1"), (e) => e.code === "ignored_files" && e.files.length === 1 && e.files[0] === "my.key");
  fs.rmSync(mine); busy = "its preview is running";
  await assert.rejects(wm.park(repo, "w1"), (e) => e.code === "in_use" && /preview/.test(e.message));
  busy = null; await repoIn(path.join(wt.path, "inner"));
  await assert.rejects(wm.park(repo, "w1"), (e) => ["nested_repo", "ignored_files"].includes(e.code));
  assert.ok(fs.existsSync(path.join(wt.path, "inner", "a.txt")));
  assert.equal(isRebuildable("node_modules/"), true); assert.equal(isRebuildable("build/"), true); assert.equal(isRebuildable("build/mine.txt"), false); assert.equal(isRebuildable("save.dat"), false);
});

test("park: a repository inside an ignored folder keeps the copy, whatever the folder is called", async (t) => {
  const { repo, wm } = await rig(t, { files: { ".gitignore": "build/\n.cache/\nnode_modules/\n" } });
  const cases = [["build/subrepo", repoIn], [".cache/deep/er/sub", repoIn], ["node_modules/linked", async (dir) => put(dir, ".git", "gitdir: ../elsewhere\n")], ["build/bare.git", async (dir) => { fs.mkdirSync(dir, { recursive: true }); await g(dir, "init", "-q", "--bare"); }]];
  for (const [i, [rel, make]] of cases.entries()) {
    const wt = await wm.create(repo, `w${i}`); const dir = path.join(wt.path, rel); await make(dir);
    await assert.rejects(wm.park(repo, `w${i}`), (e) => e.code === "nested_repo" && e.files.some((f) => f.replace(/\/$/, "") === rel), rel); assert.ok(fs.readdirSync(dir).length > 0, rel);
  }
});

test("park: a folder with an ordinary name only goes where its tool made it", async (t) => {
  const { repo, wm } = await rig(t, { files: { ".gitignore": "Library/\nTemp/\ntarget/\nbin/\nobj/\nIntermediate/\n" } });
  for (const [i, name] of ["Library", "Temp", "target", "bin", "obj", "Intermediate"].entries()) {
    const wt = await wm.create(repo, `w${i}`); put(wt.path, `${name}/mine.txt`, "m"); await assert.rejects(wm.park(repo, `w${i}`), (e) => e.code === "ignored_files" && e.files[0] === `${name}/`, name); assert.ok(fs.existsSync(path.join(wt.path, name, "mine.txt")));
  }
  const unity = await wm.create(repo, "u1"); put(unity.path, "Assets/a.cs", "a"); put(unity.path, "ProjectSettings/p.asset", "p"); put(unity.path, "Library/x.bin", "x"); put(unity.path, "crate/Cargo.toml", "[package]\n"); put(unity.path, "crate/target/o.bin", "o"); fs.mkdirSync(path.join(unity.path, "bin/empty"), { recursive: true });
  assert.equal((await wm.park(repo, "u1")).parked, true);
});

test("park: a project that holds the lock uses parkUnlocked, and the best tree of a climb gets a ref", async (t) => {
  const { repo, wm } = await rig(t);
  const wt = await wm.create(repo, "w1"); put(wt.path, "best.txt", "best\n"); const best = await wm.commitSnapshot(repo, "w1");
  const tree = await g(repo, "rev-parse", "hmd/w1^{tree}"); put(wt.path, "best.txt", "worse\n"); assert.ok(best);
  const r = await withProjectLock(repo, () => wm.parkUnlocked(repo, "w1", { bestTree: tree }));
  assert.equal(r.parked, true); assert.equal(await g(repo, "rev-parse", keepRefFor("w1")), tree);
  await g(repo, "reflog", "expire", "--expire=now", "--all"); await g(repo, "gc", "-q", "--prune=now");
  const back = await wm.materialize(repo, "w1");
  await wm.resetToTree({ worktreePath: back.path, tree, expectedBranch: "hmd/w1", message: "best" });
  assert.equal(fs.readFileSync(path.join(back.path, "best.txt"), "utf8"), "best\n");
  await wm.removeSafe(repo, "w1", { forceDiscard: true });
  assert.equal((await git(["rev-parse", "--verify", "--quiet", keepRefFor("w1")], { cwd: repo })).ok, false, "the ref goes with the work");
});

test("merge: exactly the commit that was checked goes in, also when somebody moves the branch in the last moment", async (t) => {
  for (const [what, pending] of [["committed work", false], ["work that merge() commits itself", true]]) await t.test(what, async (t2) => {
    const { repo, wm } = await rig(t2); const wt = await wm.create(repo, "w1"); put(wt.path, "good.txt", "good\n"); if (!pending) await wm.commitSnapshot(repo, "w1");
    let checked = null; const asked = [];
    const r = await wm.merge(repo, "w1", { removeAfter: true, recheck: async ({ files }) => { asked.push(files); checked = await g(wt.path, "rev-parse", "HEAD"); fs.rmSync(path.join(wt.path, "a.txt")); put(wt.path, "late.txt", "late\n"); await g(wt.path, "add", "-A"); await g(wt.path, "commit", "-q", "-m", "late"); } });
    assert.equal(r.merged, true); assert.deepEqual(asked, [[]], "the question named no deleted file");
    assert.equal(await g(repo, "rev-parse", "HEAD^2"), checked, "the second parent is the checked commit"); assert.equal(fs.readFileSync(path.join(repo, "good.txt"), "utf8"), "good\n"); assert.ok(fs.existsSync(path.join(repo, "a.txt")) && !fs.existsSync(path.join(repo, "late.txt")), "what came later is not merged unseen");
    assert.equal(r.cleanedUp, undefined); assert.equal(await g(repo, "show", "hmd/w1:late.txt"), "late", "and it is not thrown away with the copy");
  });
  await t.test("a parked branch", async (t2) => {
    const { repo, wm } = await rig(t2); const wt = await wm.create(repo, "w1"); put(wt.path, "good.txt", "good\n"); const { head } = await wm.park(repo, "w1"); const late = await g(repo, "commit-tree", `${head}^{tree}`, "-p", head, "-m", "late");
    await wm.merge(repo, "w1", { removeAfter: true, recheck: async () => { await g(repo, "update-ref", "refs/heads/hmd/w1", late); } }); assert.equal(await g(repo, "rev-parse", "HEAD^2"), head); assert.equal(await g(repo, "rev-parse", "hmd/w1"), late);
  });
  await t.test("a merge that is called off leaves a commit of somebody else on the branch", async (t2) => {
    const { repo, wm } = await rig(t2); const wt = await wm.create(repo, "w1"); put(wt.path, "good.txt", "good\n"); const before = await g(repo, "rev-parse", "HEAD");
    await assert.rejects(wm.merge(repo, "w1", { recheck: async () => { put(wt.path, "late.txt", "late\n"); await g(wt.path, "add", "-A"); await g(wt.path, "commit", "-q", "-m", "late"); throw new Error("no"); } }), /^Error: no$/);
    assert.equal(await g(repo, "rev-parse", "HEAD"), before); assert.equal(await g(repo, "show", "hmd/w1:late.txt"), "late");
  });
});

test("a parked branch: diff, diffStat, merge, remove and removeSafe work without a folder", async (t) => {
  const { repo, wm } = await rig(t);
  for (const id of ["w1", "w2", "w3"]) { const wt = await wm.create(repo, id); put(wt.path, `${id}.txt`, `${id}\n`); await wm.park(repo, id); }
  assert.match(JSON.stringify(await wm.diff(repo, "w1")), /w1\.txt/);
  assert.match(JSON.stringify(await wm.diffStat(repo, "w1")), /w1\.txt/);
  const m = await wm.merge(repo, "w1", { removeAfter: true });
  assert.equal(m.merged ?? m.ok, true, JSON.stringify(m)); assert.equal(fs.readFileSync(path.join(repo, "w1.txt"), "utf8"), "w1\n");
  const kept = await wm.removeSafe(repo, "w2"); assert.ok(!kept.removed, JSON.stringify(kept));
  await wm.remove(repo, "w3");
  assert.deepEqual((await wm.list(repo, { includeParked: true })).worktrees.map((w) => w.workerId), ["w2"]);
  assert.ok(!fs.existsSync(path.join(repo, ".royalswarm", "wt", "w1")));
});

test("materialize keeps the seed ref, and a folder that vanished counts as parked", async (t) => {
  const { repo, wm } = await rig(t);
  const wt = await wm.create(repo, "w1"); await g(repo, "update-ref", seedRefFor("w1"), "HEAD"); const seed = await g(repo, "rev-parse", seedRefFor("w1"));
  put(wt.path, "b.txt", "b\n"); await wm.commitSnapshot(repo, "w1"); removeTreeSync(wt.path);
  const back = await wm.materialize(repo, "w1");
  assert.equal(fs.readFileSync(path.join(back.path, "b.txt"), "utf8"), "b\n"); assert.equal(await g(repo, "rev-parse", seedRefFor("w1")), seed);
  await assert.rejects(wm.materialize(repo, "nope"), /gone/);
});

test("checkouts of older versions in the data folder can be parked in place, and come back inside the project", async (t) => {
  const r = await rig(t); const dir = await legacyCopy(r, "w1"); put(dir, "b.txt", "b\n");
  assert.equal((await r.wm.list(r.repo)).worktrees[0].kind, "legacy");
  await r.wm.park(r.repo, "w1"); assert.ok(!fs.existsSync(dir));
  const back = await r.wm.materialize(r.repo, "w1");
  assert.equal(back.path, path.join(r.repo, ".royalswarm", "wt", "w1")); assert.equal(fs.readFileSync(path.join(back.path, "b.txt"), "utf8"), "b\n");
});

// ------------------------------------------------------------------------------------------------ deleting and walking

test("DAT-22: read-only files go, and a junction only loses its link", async (t) => {
  const home = tmp(t);
  for (const [name, del] of [["sync", removeTreeSync], ["async", removeTree]]) {
    const away = path.join(home, `away-${name}`); put(away, "keep.txt", "k"); fs.chmodSync(path.join(away, "keep.txt"), 0o444);
    const dir = path.join(home, name); fs.chmodSync(put(dir, "deep/ro.txt", "r"), 0o444); fs.symlinkSync(away, path.join(dir, "deep", "link"), "junction");
    await del(dir); assert.ok(!fs.existsSync(dir)); assert.ok(fs.existsSync(path.join(away, "keep.txt")));
    assert.equal(fs.statSync(path.join(away, "keep.txt")).mode & 0o200, 0, "the file behind the link keeps its mark");
    fs.symlinkSync(away, dir, "junction"); await del(dir); assert.ok(!fs.existsSync(dir) && fs.existsSync(path.join(away, "keep.txt")));
  }
});

test("HST-36: no walker of the project goes into Royal-Swarm's own folders, and our copies are no open files", async (t) => {
  const { repo, wm } = await rig(t, { files: { "project.godot": "[application]\n", "art/a.gd": "extends Node\n" } });
  const wt = await wm.create(repo, "w1"); put(wt.path, "art/only_in_copy.gd", "func f():\n\tDisplayServer.window_set_mode(3)\n\tdraw_rect(x)\n"); put(repo, ".royalswarm-wt/0123456789ab/w9/only_in_copy.gd", "DisplayServer.window_set_mode(3)\n");
  assert.deepEqual([...RSDS_INTERNAL_SKIP_DIRS], [".royalswarm", ".royalswarm-wt"]);
  const seen = { files: await projectFiles({ path: repo }), owned: (await scanOwnedFiles(repo, [""]).catch(() => null))?.files?.map((f) => f.relPath) ?? [], windows: scanWindowCalls(repo), suggestions: scanRepoForSuggestions(repo), methods: await auditProjectMethods({ projectDir: repo }) };
  assert.ok(seen.files.includes("art/a.gd"));
  for (const [who, what] of Object.entries(seen)) assert.doesNotMatch(JSON.stringify(what), /only_in_copy|royalswarm-wt/, who);
  const src = fs.readFileSync(new URL("../server/proof_capture.mjs", import.meta.url), "utf8"); assert.match(src, /SIDE_SKIP = new Set\(\[[^\]]*\.\.\.RSDS_INTERNAL_SKIP_DIRS\]\)/, "Godot's side files");
  fs.writeFileSync(path.join(repo, ".git", "info", "exclude"), ""); fs.rmSync(path.join(repo, ".royalswarm-wt"), { recursive: true });
  assert.equal((await listUncommitted(repo)).total, 0, "also when the user emptied the exclude file");
});

test("HST-36: files in a copy are read by their own strict rule in every place, and nothing breaks while no copy exists", async (t) => {
  const { home, repo, data, wm } = await rig(t); const dirs = [path.join(data, "worktrees"), ...wm.managedDirs()]; put(repo, "b.html", "<p>b</p>");
  const read = (f) => assertContainedReadableFile(f, { allowedRoots: [repo], worktreesDir: dirs });
  assert.equal(read(path.join(repo, "a.txt")), path.join(repo, "a.txt")); // .royalswarm is not there yet
  const wt = await wm.create(repo, "w1").catch(() => null) || await (async () => { fs.rmSync(path.join(repo, "b.html")); return wm.create(repo, "w1"); })();
  const page = put(wt.path, "page.html", "<p>x</p>"); const secret = put(home, "secret.html", "s"); fs.symlinkSync(home, path.join(wt.path, "out"), "junction");
  assert.equal(read(page), page); assert.equal(resolveVizFile(page, { roots: [repo], worktreesDir: dirs }), page); assert.ok(fs.existsSync(secret));
  assert.throws(() => read(path.join(wt.path, "out", "secret.html")), (e) => e.status === 403);
  assert.throws(() => read(path.join(wt.path, ".git")), (e) => [403, 415].includes(e.status), "the strict rule of a copy, not the one of the project around it");
  // a link in the project that leads into a copy: the strict rule counts for what it leads to
  put(wt.path, ".env", "S=1"); put(wt.path, ".aws/page.html", "<p>k</p>"); put(wt.path, "notes.html", "<p>n</p>"); fs.symlinkSync(wt.path, path.join(repo, "into"), "junction"); const into = (f) => path.join(repo, "into", f);
  for (const f of [".env", ".git", ".aws/page.html"]) assert.throws(() => read(into(f)), (e) => e.status === 403, f);
  assert.throws(() => resolveVizFile(into(".aws/page.html"), { roots: [repo], worktreesDir: dirs }), (e) => e.status === 403);
  assert.equal(resolveVizFile(into("notes.html"), { roots: [repo], worktreesDir: dirs }), fs.realpathSync.native(path.join(wt.path, "notes.html")), "a page of a copy can still be shown");
  fs.rmdirSync(path.join(wt.path, "out")); const tool = path.join(home, ".royalswarm-wt", "tool"); fs.mkdirSync(tool, { recursive: true });
  assert.match(validateInstall(tool, { blockedRoots: wm.managedDirs() }).error, /bees can write to/);
});

// ------------------------------------------------------------------------------------------------ who puts away, and when

test("the keeper: half an hour without use, never in use, never a copy of an older version, and a refusal is remembered", async (t) => {
  let clock = 1_000_000; let busy = null; const r = await rig(t, { files: { ".gitignore": "*.key\n" } }); const { repo, wm } = r;
  await wm.create(repo, "w1"); const keeps = await wm.create(repo, "w2"); put(keeps.path, "my.key", "k"); await legacyCopy(r, "w3");
  const k = createWorktreeKeeper({ worktrees: wm, now: () => clock, inUse: ({ workerId }) => (workerId === "w1" ? busy : null) });
  assert.deepEqual(await k.sweepIdle([repo]), []); clock += 31 * 60_000; busy = "its preview is running"; const first = await k.sweepIdle([repo]);
  assert.deepEqual(first.map((x) => [x.workerId, x.parked, x.code]), [["w2", false, "ignored_files"]]); assert.match(k.whyStays("w2"), /my\.key/);
  busy = null; clock += 29 * 60_000; assert.deepEqual(await k.sweepIdle([repo]), [], "the clock starts again after the last use");
  clock += 2 * 60_000; assert.deepEqual((await k.sweepIdle([repo])).filter((x) => x.parked).map((x) => x.workerId), ["w1"]);
  clock += 90 * 60_000; await k.sweepIdle([repo]); assert.deepEqual((await wm.list(repo)).worktrees.map((w) => w.workerId).sort(), ["w2", "w3"]);
  assert.ok(fs.existsSync((await k.open(repo, { ownerId: "w1", path: "gone" })).path)); assert.equal(await k.open(repo, { ownerId: "nope" }), null);
});

test("a finished bee's copy is parked when its turn is over, and Merge still works", async (t) => {
  const { repo, wm } = await rig(t); const { Orchestrator } = await import("../server/orchestrator.mjs"); const wt = await wm.create(repo, "w1"); put(wt.path, "b.txt", "b\n");
  const o = Object.create(Orchestrator.prototype); Object.assign(o, { worktrees: wm, parking: new Set(), turns: new Map() });
  const turn = { threadId: "t", parkable: new Map([["w1", repo]]) }; o.turns.set("t", new Set([turn])); o.endTurn(turn); await Promise.all([...o.parking]);
  assert.ok(!fs.existsSync(wt.path)); assert.equal((await wm.merge(repo, "w1", { removeAfter: true })).merged, true); assert.equal(fs.readFileSync(path.join(repo, "b.txt"), "utf8"), "b\n");
});

const gone = (h) => h.worktrees.list(h.dir).then((l) => l.worktrees.length === 0);
test("Studio: a ready job keeps its folder; parked by hand it can be sealed, kept with its plan ticks, and is put away again", async () => {
  const h = await makeHive({ run: script() }); write(h.dir, "planned.md", "# Plan\n\n## Wave 1\n- [ ] Build the view\n"); await g(h.dir, "add", "-A"); await g(h.dir, "commit", "-q", "-m", "plan");
  await h.go(); const job = await h.finish(); const folder = h.spent().integration.path; assert.ok(fs.existsSync(folder)); const owner = `studio_${job.id}`;
  await h.worktrees.park(h.dir, owner); assert.ok(!fs.existsSync(folder)); assert.match(await h.studio.integrationHead(job.id), /^[0-9a-f]{40}$/);
  assert.match((await h.studio.jobEvidence(job.id)).changes, /Improve_UI/, "a council still reads the change");
  await h.worktrees.park(h.dir, owner); assert.equal((await h.studio.sealJob(job.id)).status, "passed");
  await h.worktrees.park(h.dir, owner); h.rows().savePlanTick({ projectId: h.pid, jobId: job.id, items: [{ op: "tick", match: "Build the view" }] });
  await h.studio.acceptJob(job.id, "keep"); await h.hive.keeper.settled();
  assert.match(await h.show("planned.md", job.integrationRef), /- \[x\] Build the view/); assert.equal(h.rows().listPlanTicks(job.id)[0].status, "on_branch");
  assert.ok(await gone(h), "kept: the branch stays, the folder goes"); assert.match(fs.readFileSync(path.join(h.dir, "planned.md"), "utf8"), /- \[ \]/);
});

test("Studio: a job that waits is resumed from its branch; a stopped one is put away and can still be merged by hand", async () => {
  let first = true; let h = null;
  h = await makeHive({ run: script({ plans: { UI: [T2("One"), T2("Two", ["One"])] }, worker: (o, rec) => { if (rec.task === "One" && first) { first = false; h.store.setProtocol("wind_down"); } return undefined; } }) });
  await h.go(); const { id } = await h.finish("parked"); const { path: folder } = h.spent(id).integration;
  assert.equal(h.hive.worktreeInUse({ workerId: `studio_${id}`, path: folder }), null);
  await h.worktrees.park(h.dir, `studio_${id}`); assert.ok(!fs.existsSync(folder)); h.store.setProtocol("full_tilt"); await h.studio.wake(id); h.studio.resumeJob(id, { userInitiated: true });
  assert.match(h.hive.worktreeInUse({ workerId: `studio_${id}`, path: folder }), /running/);
  const job = await h.finish(); assert.match(await h.show("ui/One.txt", job.integrationRef), /One/); assert.match(await h.show("ui/Two.txt", job.integrationRef), /Two/);
  const s = await makeHive({ run: script({ worker: () => new Promise(() => {}) }) }); await s.go(); await until(() => s.of("worker").length, "the bee"); const j = await s.job();
  await s.studio.stopJob(j.id); await s.studio.whenDone(j.id); await until(async () => { await s.hive.keeper.settled(); return gone(s); }, "the folders of the stopped job");
});
const T2 = (task, needs = []) => ({ name: task, task, taskType: "code", needs });

test("Honey Climb: parked while it waits, its best tree survives Git's tidy-up, and Resume goes on from there", async () => {
  let n = 0; const climb = (o) => { if (++n === 1) { write(o.cwd, "ui/score.txt", "3\n"); return "ok"; } if (n === 2) return new Promise(() => {}); write(o.cwd, "ui/score.txt", "7\n"); return "ok"; };
  const telemetry = { get providers() { const at = Date.now(); const u = { fiveHPct: 5, weeklyPct: 5, fiveHAt: at, weeklyAt: at }; return { claude: u, codex: u, gemini: u }; } };
  const h = await makeHive({ run: (kind, o, rec) => (/Improve one measured result/.test(o.prompt) ? climb(o) : script()(kind, o, rec)), studio: { honeyClimbEnabled: true }, telemetry });
  write(h.dir, "ui/score.txt", "1\n"); write(h.dir, "bench.mjs", 'import fs from "node:fs"; console.log("score: " + fs.readFileSync("ui/score.txt", "utf8").trim());\n'); await g(h.dir, "add", "-A"); await g(h.dir, "commit", "-q", "-m", "bench");
  const hc = h.hive.honeyClimb; const spec = { goal: "Raise the benchmark score to 5 points", kind: "numeric", owns: ["ui"], guards: [{ cmd: "node", args: ["check.mjs"] }], verifier: { cmd: "node", args: ["bench.mjs"], regex: "score: (\\S+)", direction: "higher", target: 5 }, limits: { attempts: 4 } };
  const run = await hc.propose({ projectId: h.pid, threadId: h.tid, deptId: h.ids.UI, spec }); const id = run.runId; const owner = h.rows().getHillRun(id).spent.worktree.ownerId;
  assert.match(h.hive.worktreeInUse({ workerId: owner, path: "x" }), /Arm click/);
  await hc.arm({ runId: id, spec: run.proposal.spec, revisionHash: run.proposal.revisionHash, handsOffConsent: true, namedFiles: run.proposal.spec.owns });
  await until(() => n === 2, "the second attempt"); await h.hive.stopAll("shutdown"); await hc.whenDone(id); h.hive.registry.unregister(id); h.rows().updateHillRun(id, { status: "paused_on_restart" });
  const { spent } = h.rows().getHillRun(id); write(spent.worktree.cwd, "ui/score.txt", "half\n"); assert.equal(h.hive.worktreeInUse({ workerId: owner, path: "x" }), null);
  assert.equal((await h.hive.keeper.putAway(h.dir, owner)).parked, true); assert.equal(await g(h.dir, "rev-parse", keepRefFor(owner)), spent.state.best);
  await g(h.dir, "reflog", "expire", "--expire=now", "--all"); await g(h.dir, "gc", "-q", "--prune=now");
  await hc.decide(id, "continue"); await hc.whenDone(id); const v = hc.get(id); assert.equal(v.status, "done", v.reason); assert.equal(await h.show("ui/score.txt", v.branch), "7");
  await h.hive.keeper.settled(); assert.ok(await gone(h), "over: only the branch stays");
});

// ------------------------------------------------------------------------------------------------ Settings › Storage

test("Storage: the preview only reads, and a click parks the copies of older versions that may go", async (t) => {
  const r = await rig(t, { files: { ".gitignore": "*.key\n" } }); const { home, repo, data, wm } = r; const tmpDir = path.join(home, "temp"); fs.mkdirSync(tmpDir);
  const done = await legacyCopy(r, "w_done"); put(done, "work.txt", "work\n"); const paused = await legacyCopy(r, "studio_j1"); const ready = await legacyCopy(r, "studio_j2"); const live = await legacyCopy(r, "w_live"); const keyed = await legacyCopy(r, "w_key"); put(keyed, "my.key", "k");
  const orphan = path.join(data, "worktrees", "abcdefabcdef", "w_lost"); put(orphan, "x.txt", "x"); await wm.create(repo, "w_new"); await wm.create(repo, "w_old"); await wm.park(repo, "w_old");
  const jobs = { j1: { status: "parked" }, j2: { status: "ready" } };
  const store = { state: { projects: [{ id: "p1", name: "Game", path: repo }] }, studioStore: { getJob: (id) => jobs[id], getHillRun: () => null }, getWorker: (id) => (id === "w_live" ? { status: "working", task: "Busy" } : { status: "done", task: `Task ${id}` }) };
  const s = createWorktreeStorage({ dataDir: data, store, worktrees: wm, tmpDir });
  const p = await s.preview(); const act = Object.fromEntries(p.legacy.items.map((i) => [i.workerId, i.action]));
  assert.deepEqual(act, { w_done: "park", studio_j1: "skip", studio_j2: "park", w_live: "skip", w_key: "park", w_lost: "report" });
  assert.deepEqual([p.projects[0].location, p.projects[0].copies.map((c) => c.branch), p.projects[0].parked], ["project", ["hmd/w_new"], 1]); assert.ok(p.projects[0].bytes > 0 && p.legacy.parkBytes > 0);
  for (const d of [done, paused, ready, live, keyed, orphan]) assert.ok(fs.existsSync(d), "a preview changes nothing");
  await assert.rejects(s.parkLegacy({ planId: p.planId }), (e) => e.status === 400); await assert.rejects(s.parkLegacy({ planId: "wplan_x", confirm: true }), (e) => e.status === 409);
  const out = await s.parkLegacy({ planId: p.planId, confirm: true });
  assert.equal(out.parked, 2); assert.deepEqual(out.stayed.map((x) => x.label), ["Task w_key"]); assert.match(out.stayed[0].why, /my\.key/); await assert.rejects(s.parkLegacy({ planId: p.planId, confirm: true }), (e) => e.status === 409, "one click, one run");
  assert.deepEqual([done, ready, paused, live, keyed, orphan].map((d) => fs.existsSync(d)), [false, false, true, true, true, true]); assert.equal(await g(repo, "show", "hmd/w_done:work.txt"), "work");
  const html = workingCopiesHtml(await s.preview()); for (const re of [/Park in place/, /paused\. Resume or stop it first/, /No project in Royal-Swarm knows this copy/, /Inside the project/, /Beside the project/]) assert.match(html, re);
  assert.match(workingCopiesHtml({ projects: [{ id: "x", name: "<b>", copies: [], folders: {} }] }), /&lt;b&gt;/); assert.match(copiesResultHtml(out), /Parked 2 copies/); assert.match(copiesResultHtml({ removed: 1, freedBytes: 0 }), /Deleted 1 folder/);
});

test("Storage: old test folders go with a click; a live one, a fresh one and a link stay", async (t) => {
  const { home, repo, data, wm } = await rig(t); const tmpDir = path.join(home, "temp"); const old = new Date(Date.now() - 5 * 3_600_000);
  const rig0 = (name, { owner = null, at = old } = {}) => { const d = path.join(tmpDir, name); put(d, "big.bin", "x".repeat(2048)); if (owner) fs.writeFileSync(path.join(d, ".rsds-owner.json"), JSON.stringify(owner)); fs.utimesSync(path.join(d, "big.bin"), at, at); fs.utimesSync(d, at, at); return d; };
  const none = rig0("hmd-v2120-studio-AAAAAA"); const torn = rig0("hmd-v2120-studio-FFFFFF", { owner: { pid: "x" } }); const dead = rig0("hmd-v2120-studio-BBBBBB", { owner: { pid: process.pid, startedAt: 1 }, at: new Date() }); const live = rig0("hmd-v2120-studio-CCCCCC", { owner: { pid: process.pid, startedAt: ownStart() } }); const fresh = rig0("hmd-v2120-studio-DDDDDD", { at: new Date() }); const other = rig0("hmd-v2120-studio-notours1");
  fs.symlinkSync(home, path.join(tmpDir, "hmd-v2120-studio-EEEEEE"), "junction");
  const s = createWorktreeStorage({ dataDir: data, store: { state: { projects: [{ id: "p", name: "G", path: repo }] }, getWorker: () => null }, worktrees: wm, tmpDir });
  const p = await s.preview(); assert.deepEqual([p.temp.count, p.temp.skipped], [1, 4], "a folder that names no owner is somebody's until shown otherwise, however old it is"); const out = await s.cleanTemp({ planId: p.planId, confirm: true });
  assert.equal(out.removed, 1); assert.deepEqual([dead, none, torn, live, fresh, other, repo].map((d) => fs.existsSync(d)), [false, true, true, true, true, true, true]);
});

test("Storage: a copy that was put away in the meantime is not counted as freed", async (t) => {
  const r = await rig(t); const { repo, data, wm } = r; for (const id of ["w_one", "w_two"]) put(await legacyCopy(r, id), "b.txt", "b".repeat(5000));
  const s = createWorktreeStorage({ dataDir: data, store: { state: { projects: [{ id: "p", name: "G", path: repo }] }, getWorker: () => null }, worktrees: wm, tmpDir: path.join(r.home, "none") });
  const p = await s.preview(); assert.equal(p.legacy.parkCount, 2); await wm.park(repo, "w_one"); const out = await s.parkLegacy({ planId: p.planId, confirm: true });
  assert.deepEqual([out.parked, out.freedBytes, out.stayed], [1, p.legacy.items.find((i) => i.workerId === "w_two").bytes, []]);
});

// ------------------------------------------------------------------------------------------------ temp folders (DAT-22)

test("the real server: preview, confirmation, one click per preview, the place setting, and a parked copy comes back for its preview", async (t) => {
  const demo = await startDemo({ port: 0, tmpRoot: tmp(t), serverOptions: { requireAuth: false } });
  try {
    const call = async (url, body) => { const r = await fetch(demo.url + url, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
    const dir = demo.app.store.getProject(demo.projectId).path;
    if (!fs.existsSync(path.join(dir, ".git"))) await g(dir, "init", "-q");
    await g(dir, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "base");
    const old = path.join(demo.dataDir, "worktrees", projectHash(dir), "w_old"); await g(dir, "worktree", "add", "-q", "-b", "hmd/w_old", old); put(old, "work.txt", "done\n");
    const url = "/api/storage/worktrees";
    const first = await call(url);
    assert.equal(first.status, 200); assert.equal(first.legacy.parkCount, 1); assert.ok(fs.existsSync(old), "a look changes nothing");
    assert.equal((await call(`${url}/park-legacy`, { planId: first.planId })).status, 400, "no confirmation");
    assert.equal((await call(`${url}/park-legacy`, { planId: "wplan_other", confirm: true })).status, 409);
    const done = await call(`${url}/park-legacy`, { planId: first.planId, confirm: true });
    assert.deepEqual([done.status, done.parked, done.stayed], [200, 1, []]); assert.ok(!fs.existsSync(old)); assert.equal(await g(dir, "show", "hmd/w_old:work.txt"), "done");
    assert.equal((await call(`${url}/park-legacy`, { planId: first.planId, confirm: true })).status, 409, "a preview is good for one click");
    assert.ok((await call(`/api/projects/${demo.projectId}/update`, { worktreeLocation: "C:/anywhere" })).status >= 400); assert.equal((await call(url)).projects.find((p) => p.id === demo.projectId).location, "project");
    const r = await call("/api/v2/previews/start", { projectId: demo.projectId, workerId: "w_old" });
    assert.equal(r.status, 400); assert.match(JSON.stringify(r), /script found/, "only the missing start script stops it");
    assert.ok(fs.existsSync(path.join(dir, ".royalswarm", "wt", "w_old", "work.txt")), "made again inside the project, not in the data folder");
  } finally { await demo.close(); }
});

test("DAT-22: an owner is a process id and its start time; only a dead one frees a folder", async (t) => {
  const home = tmp(t); const mk = (name, owner) => { const d = path.join(home, name); put(d, "deep/f.txt", "x"); fs.chmodSync(path.join(d, "deep/f.txt"), 0o444); if (owner) put(d, ".rsds-owner.json", JSON.stringify(owner)); return d; };
  assert.equal(ownerAlive({ pid: 5, startedAt: 1 }, { alive: () => false }), false); assert.equal(ownerAlive({ pid: 5, startedAt: 1 }, { alive: () => true, start: () => 9_000_000 }), false, "the id was given to another program"); assert.equal(ownerAlive({ pid: 5, startedAt: 1 }, { alive: () => true, start: () => null }), true, "no answer keeps the folder");
  const dead = mk("rsds-test-a", { pid: 5, startedAt: 1 }); const mine = mk("rsds-test-b", { pid: process.pid, startedAt: ownStart() }); const none = mk("rsds-test-c"); const strange = mk("somebody-else", { pid: 5, startedAt: 1 });
  const r = sweepTestRoots({ parent: home, isAlive: (o) => o.pid === process.pid }); assert.deepEqual(r.removed, [dead]); assert.deepEqual([mine, none, strange].map((d) => fs.existsSync(d)), [true, true, true]);
});

test("DAT-22: one temp folder per test run, for everything it starts, and it goes even when a test was killed", async (t) => {
  const home = tmp(t); const env = { ...process.env, TEMP: home, TMP: home }; delete env.RSDS_TEST_TMP; const url = (f) => JSON.stringify(new URL(`../${f}`, import.meta.url).href);
  const code = `import { openTestTemp } from ${url("server/temp_owner.mjs")}; import { spawn } from "node:child_process"; import os from "node:os"; import fs from "node:fs"; import path from "node:path";
    const t = openTestTemp(); const inner = openTestTemp(); if (inner.dir !== t.dir || os.tmpdir() !== t.dir) process.exit(3); inner.close();
    const c = spawn(process.execPath, ["-e", "const fs=require('fs'),p=require('path').join(require('os').tmpdir(),'left');fs.mkdirSync(p);fs.writeFileSync(p+'/ro.bin','x');fs.chmodSync(p+'/ro.bin',0o444);console.log(p);setInterval(()=>{},1000)"], { windowsHide: true });
    const left = await new Promise((r) => c.stdout.once("data", (d) => r(String(d).trim()))); const ended = new Promise((r) => c.once("exit", r)); c.kill("SIGKILL"); await ended;
    const inside = path.dirname(left) === t.dir; const error = t.close(); console.log(JSON.stringify({ inside, error, gone: !fs.existsSync(t.dir), back: os.tmpdir() !== t.dir }));`;
  const out = await new Promise((resolve) => { const c = spawn(process.execPath, ["--input-type=module", "-e", code], { env, windowsHide: true }); let s = ""; c.stdout.on("data", (d) => { s += d; }); c.stderr.on("data", (d) => { s += d; }); c.once("close", () => resolve(s.trim())); });
  assert.deepEqual(JSON.parse(out.split("\n").at(-1)), { inside: true, error: null, gone: true, back: true }, out); assert.deepEqual(fs.readdirSync(home), []);
  for (const f of ["scripts/release_check.mjs", "scripts/test_tiers.mjs"]) assert.match(fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8"), /const temp = openTestTemp\(\);[^]*?finally \{ leftover = temp\.close\(\); \}/, f);
  assert.equal(typeof openTestTemp, "function"); const d = path.join(home, "o"); fs.mkdirSync(d); writeOwner(d); assert.deepEqual(ownerOf(d), { pid: process.pid, startedAt: ownStart() });
});

test("DAT-22: a run whose temp folder stays behind is no pass, and its receipt goes", async (t) => {
  const home = tmp(t); const env = { ...process.env, TEMP: home, TMP: home }; delete env.RSDS_TEST_TMP; const url = (f) => JSON.stringify(new URL(`../${f}`, import.meta.url).href); const file = path.join(home, "receipt.json"); fs.writeFileSync(file, "{}");
  const code = `import { openTestTemp } from ${url("server/temp_owner.mjs")}; import { withCleanup } from ${url("scripts/release_check.mjs")}; import { runExitCode } from ${url("scripts/test_tiers.mjs")}; import { spawn } from "node:child_process"; import fs from "node:fs";
    const t = openTestTemp({ log: () => {} }); const c = spawn(process.execPath, ["-e", "console.log(1);setInterval(()=>{},1000)"], { cwd: t.dir, windowsHide: true }); await new Promise((r) => c.stdout.once("data", r)); const ended = new Promise((r) => c.once("exit", r));
    let left = null; try { left = t.close(); } finally { c.kill("SIGKILL"); await ended; } const stuck = left ?? "test temp: kept"; const pass = { ok: true, errors: [], file: ${JSON.stringify(file)}, receipt: {} }; const green = [["fast", 0], ["browser", 0]];
    console.log(JSON.stringify({ really: process.platform !== "win32" || /could not be deleted/.test(left), clean: withCleanup(pass, null) === pass, r: withCleanup(pass, stuck).ok, why: withCleanup(pass, stuck).errors.length, codes: [runExitCode(green, null, "all"), runExitCode(green, stuck, "all"), runExitCode([["fast", 0]], stuck, "fast"), runExitCode([["fast", 7]], stuck, "fast"), runExitCode([["fast", 0]], null, "fast")], gone: !fs.existsSync(${JSON.stringify(file)}) })); fs.rmSync(t.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });`;
  const out = await new Promise((resolve) => { const c = spawn(process.execPath, ["--input-type=module", "-e", code], { env, windowsHide: true }); let s = ""; c.stdout.on("data", (d) => { s += d; }); c.stderr.on("data", (d) => { s += d; }); c.once("close", () => resolve(s.trim())); });
  assert.deepEqual(JSON.parse(out.split("\n").at(-1)), { really: true, clean: true, r: false, why: 1, codes: [0, 1, 1, 7, 0], gone: true }, out);
});

test("DAT-22: the app deletes its own leftovers at the start: exact names, dead owners, never a link", async (t) => {
  const home = tmp(t); const away = path.join(home, "away"); put(away, "keep.txt", "k"); const logs = [];
  for (const p of RUNTIME_PREFIXES) put(home, `${p}111-abcDEF/x/y.txt`, "x"); put(home, "hmd-idx-111-0a1b2c", "index"); put(home, "hmd-idx-111-0a1b2c.lock", "");
  const stay = ["hmd-qa-222-abcDEF", "hmd-qa-abcDEF", "hmd-other-111-abcDEF", `${ownedPrefix("hmd-qa-")}abcDEF`]; for (const n of stay) put(home, `${n}/f.txt`, "x"); fs.symlinkSync(away, path.join(home, "hmd-seed-111-link12"), "junction");
  const r = await sweepRuntimeTemp({ parent: home, alive: (pid) => pid !== 111, log: (m) => logs.push(m) });
  assert.deepEqual([r.removed, r.failed, logs], [RUNTIME_PREFIXES.length + 2, 0, []]); assert.deepEqual(fs.readdirSync(home).sort(), [...stay, "away", "hmd-seed-111-link12"].sort()); assert.ok(fs.existsSync(path.join(away, "keep.txt")));
});
});

describe("one at a time: these stand in for a system call that fails", () => {
test("finishParks: a park cut off by a crash is finished, in both halves", async (t) => {
  const { repo, wm } = await rig(t);
  const a = await wm.create(repo, "w1"); await wm.create(repo, "w2"); put(a.path, "late.txt", "late\n");
  const trash = path.join(repo, ".royalswarm", "trash"); fs.mkdirSync(trash);
  await cutAfterRename(repo, a.path, "w1"); // stopped right after the rename
  assert.ok((await cutOff(wm, repo, "w2")).left); assert.ok(fs.existsSync(path.join(trash, "w2"))); // stopped while the trash was deleted
  const r = await wm.finishParks(repo);
  assert.deepEqual(r, { removed: 1, parked: 1, left: 0 });
  assert.deepEqual(fs.readdirSync(trash), []); assert.equal(await g(repo, "show", "hmd/w1:late.txt"), "late");
});
/** The state right after the rename of a park: the receipt is written, the folder lies in the trash, and Git still lists the old place. */
async function cutAfterRename(repo, from, id, over = {}) {
  const trash = path.join(repo, ".royalswarm", "trash"); fs.mkdirSync(trash, { recursive: true }); const st = fs.lstatSync(from, { bigint: true }); const real = fs.realpathSync.native(repo);
  const note = { v: 1, app: "royal-swarm", repo: real, project: real, workerId: id, from, entry: id, branch: `hmd/${id}`, commit: await g(repo, "rev-parse", `hmd/${id}`), folder: `${st.dev}:${st.ino}`, createdAt: 1, ...over };
  if (over.none !== true) fs.writeFileSync(path.join(trash, `${id}.parked.json`), JSON.stringify(note));
  fs.renameSync(from, path.join(trash, id));
}
test("finishParks: without a valid receipt a folder is neither brought back nor deleted, although its .git link leads to our list", async (t) => {
  const { repo, wm } = await rig(t); const trash = path.join(repo, ".royalswarm", "trash"); const bad = { w1: { none: true }, w2: { repo: path.join(repo, "other") }, w3: { folder: "1:1" }, w4: { entry: "w9" }, w5: { commit: null } };
  for (const [id, over] of Object.entries(bad)) { const wt = await wm.create(repo, id); put(wt.path, "late.txt", `${id}\n`); await cutAfterRename(repo, wt.path, id, over); }
  const before = fs.readdirSync(trash).sort(); const listed = await registered(repo); assert.deepEqual(await wm.finishParks(repo), { removed: 0, parked: 0, left: 0 });
  assert.deepEqual(fs.readdirSync(trash).sort(), before); assert.equal(await registered(repo), listed);
  for (const id of Object.keys(bad)) { assert.equal(fs.readFileSync(path.join(trash, id, "late.txt"), "utf8"), `${id}\n`); assert.ok(fs.existsSync(path.join(trash, id, ".git")), id); assert.ok(!fs.existsSync(path.join(repo, ".royalswarm", "wt", id)), id); }
});
/** A park whose last step, deleting the copy in the trash, does not work. */
async function cutOff(wm, repo, id) {
  const rm = fs.promises.rm; fs.promises.rm = async (p, o) => { if (new RegExp(`trash[\\\\/]${id}$`).test(String(p))) throw Object.assign(new Error("held"), { code: "EBUSY" }); return rm(p, o); };
  try { return await wm.park(repo, id); } finally { fs.promises.rm = rm; }
}

test("finishParks: only a folder with its own receipt is deleted from the trash", async (t) => {
  const { repo, wm } = await rig(t); const trash = path.join(repo, ".royalswarm", "trash"); const left = (n) => fs.existsSync(path.join(trash, n));
  for (const id of ["w1", "w2", "w3", "w4"]) { const wt = await wm.create(repo, id); put(wt.path, `${id}.txt`, id); assert.ok((await cutOff(wm, repo, id)).left); }
  put(trash, "archive/mine.txt", "mine\n"); put(trash, "w9/mine.txt", "mine\n"); // the user's own
  removeTreeSync(path.join(trash, "w2")); put(trash, "w2/mine.txt", "mine\n"); // another folder under the same name
  await g(repo, "branch", "-f", "hmd/w3", "main"); // the saved commit is not on the branch any more
  const note = fs.readdirSync(trash).find((n) => n.startsWith("w4") && n.endsWith(".json")); const r4 = JSON.parse(fs.readFileSync(path.join(trash, note), "utf8")); fs.writeFileSync(path.join(trash, note), JSON.stringify({ ...r4, repo: path.join(repo, "other") }));
  assert.equal((await wm.finishParks(repo)).removed, 1); assert.deepEqual(["w1", "archive", "w9", "w2", "w3", "w4"].map(left), [false, true, true, true, true, true]); assert.equal(fs.readFileSync(path.join(trash, "w2/mine.txt"), "utf8"), "mine\n");
  const wt = await wm.create(repo, "archive"); put(wt.path, "b.txt", "b\n"); assert.equal((await wm.park(repo, "archive")).parked, true); assert.equal(fs.readFileSync(path.join(trash, "archive/mine.txt"), "utf8"), "mine\n", "a park does not clear it away either");
});

/** Settings › Storage on a stand-in page: every element exists once by its selector, and every request waits for the test. */
function storagePage() {
  const els = new Map(); const calls = []; const node = () => ({ dataset: {}, innerHTML: "", hidden: false, focus() {}, addEventListener() {}, style: {} });
  const host = { isConnected: true, innerHTML: "", querySelectorAll: () => [], querySelector: (q) => { if (!els.has(q)) els.set(q, node()); return els.get(q); } };
  const api = (url, body) => new Promise((resolve, reject) => calls.push({ url, body, resolve, reject }));
  const open = (part) => calls.filter((c) => c.url.includes(part) && !c.done); const answer = async (c, value) => { c.done = true; if (value instanceof Error) c.reject(value); else c.resolve(value); await new Promise((r) => setImmediate(r)); };
  return { host, api, open, answer, body: () => host.querySelector("[data-wc-body]"), at: (q) => host.querySelector(q) };
}
const copiesOf = (name, location = "project") => ({ planId: `p_${name}`, projects: [{ id: "g", name, location, copies: [], folders: {}, bytes: 0, parked: 0 }], legacy: { items: [] }, temp: {} });
const chosen = (html) => /<input[^>]*value="(\w+)"[^>]*checked/.exec(html)?.[1];

test("Storage: the last question wins: a slow older answer never replaces a newer one, nor a place that was just chosen", async () => {
  const p = storagePage(); mountStoragePanel(p.host, { api: p.api, toast() {} }); const tick = () => new Promise((r) => setImmediate(r)); const again = async () => { p.at("[data-wc-refresh]").onclick(); await tick(); }; await tick();
  const [first] = p.open("/worktrees"); await again(); const second = p.open("/worktrees").at(-1); assert.notEqual(first, second);
  await p.answer(second, copiesOf("NEWER")); await p.answer(first, copiesOf("OLDER")); assert.match(p.body().innerHTML, /NEWER/); assert.doesNotMatch(p.body().innerHTML, /OLDER/);
  // a place is chosen while a list is being measured: the older list is not shown, and the one shown has the choice
  const toggle = (value) => (p.body().onchange({ target: { dataset: { wcLoc: "g" }, value } }), tick()); await again(); const slow = p.open("/worktrees").at(-1); await toggle("sibling"); await p.answer(p.open("/update")[0], { ok: true });
  await p.answer(slow, copiesOf("STALE", "project")); assert.doesNotMatch(p.body().innerHTML, /STALE/); assert.equal(chosen(p.body().innerHTML), "sibling");
  // measured again while the choice is being saved: the question waits for the save, so no answer with the old place ever shows
  for (const answer of [{ ok: true }, new Error("not saved")]) {
    await toggle("project"); const saving = p.open("/update").at(-1); await again(); assert.equal(p.open("/worktrees").length, 0, "nothing is measured before the place is saved"); assert.equal(chosen(p.body().innerHTML), undefined);
    await p.answer(saving, answer); assert.equal(p.open("/worktrees").length, 1, "then exactly once"); await p.answer(p.open("/worktrees")[0], copiesOf("FRESH", "project")); assert.match(p.body().innerHTML, /FRESH/); assert.equal(chosen(p.body().innerHTML), "project");
  }
  // two quick choices reach the server one after the other, in the order they were made
  toggle("sibling"); await toggle("project"); assert.equal(p.open("/update").length, 1); await p.answer(p.open("/update")[0], { ok: true }); assert.deepEqual(p.open("/update").map((c) => c.body.worktreeLocation), ["project"]);
  // the summary above it works the same way
  p.at("[data-st-preview]").onclick(); const [s1, s2] = p.open("/summary"); await p.answer(s2, { error: "the new one" }); await p.answer(s1, { error: "the old one" }); assert.match(p.at("[data-st-summary]").innerHTML, /the new one/);
});

test("DAT-22: a folder that cannot be looked at is not \"already gone\"", async (t) => {
  const dir = path.join(tmp(t), "x"); put(dir, "f.txt", "f"); const lstat = fs.promises.lstat; const lstatSync = fs.lstatSync;
  for (const code of ["EACCES", "EBUSY", "EPERM"]) {
    fs.promises.lstat = async () => { throw Object.assign(new Error("no"), { code }); }; try { await assert.rejects(removeTree(dir), (e) => e.code === code); } finally { fs.promises.lstat = lstat; }
    fs.lstatSync = () => { throw Object.assign(new Error("no"), { code }); }; try { assert.throws(() => removeTreeSync(dir), (e) => e.code === code); } finally { fs.lstatSync = lstatSync; }
    assert.ok(fs.existsSync(path.join(dir, "f.txt")));
  }
  await removeTree(path.join(dir, "not-there")); removeTreeSync(path.join(dir, "not-there"));
});
});
