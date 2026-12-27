// v2.12.2 (HST-17): files that are not in Git. Synthetic temporary repositories and fake CLIs only.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { BIG_FILE_BYTES, FILES_CODE, listUncommitted, saveTicked, secretName, secretText } from "../server/uncommitted_files.mjs";
import { createFileCheckCards, fileCheckHtml, startTicks } from "../web/file_check_card.js";
import { T, closeAll, git, has, json, makeHive, makeRepo, script, until, write } from "./v2120_studio_rig.mjs";

const extra = [];
after(async () => { for (const d of extra) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); await closeAll(); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2122-")); extra.push(d); return d; };
/** Everything a refused save must leave alone. */
const stateOf = async (dir) => [await git(dir, "rev-parse", "HEAD"), await git(dir, "status", "--porcelain=v1", "--untracked-files=all"), await git(dir, "diff", "--cached"), await git(dir, "diff")].join("\n--\n");
const by = (list, p) => list.files.find((f) => f.path === p);
const FAKE_TOKEN = ["ghp", "Ab3d".repeat(9)].join("_"); // built here, so no token-like text is in the repository

describe("the list and the save", { concurrency: 4 }, () => {
  test("lists changed, new, deleted and staged files; secrets are locked, big files start unticked, ignored ones never show", async () => {
    const dir = await makeRepo();
    write(dir, ".gitignore", "build/\n"); await git(dir, "add", "-A"); await git(dir, "commit", "-q", "-m", "ignore");
    write(dir, "ui/view.txt", "changed\n"); write(dir, "ui/new.txt", "new\n"); write(dir, "build/out.txt", "x"); write(dir, ".env", "A=1\n"); write(dir, "notes.txt", `the key is ${FAKE_TOKEN}\n`);
    write(dir, "staged.txt", "s\n"); await git(dir, "add", "staged.txt"); fs.rmSync(path.join(dir, "core/calc.txt"));
    fs.writeFileSync(path.join(dir, "big.bin"), ""); fs.truncateSync(path.join(dir, "big.bin"), BIG_FILE_BYTES + 1);
    const list = await listUncommitted(dir);
    assert.deepEqual(list.files.map((f) => [f.path, f.state, f.ticked, f.locked]), [
      [".env", "new", false, true], ["big.bin", "new", false, false], ["core/calc.txt", "deleted", true, false], ["notes.txt", "new", false, true],
      ["staged.txt", "new", false, false], ["ui/new.txt", "new", true, false], ["ui/view.txt", "changed", true, false]]);
    assert.equal(by(list, "big.bin").big, true); assert.match(by(list, "big.bin").reason, /50 MB/); assert.equal(list.branch, "main"); assert.equal(list.saveBlocked, null);
  });

  test("secret names and token-like text", () => {
    for (const p of [".env", "a/.env.local", "x/id_ed25519", "cert.pem", "k.pfx"]) assert.equal(secretName(p), true, p);
    for (const p of ["src/env.js", "keyboard.js", "docs/token.md"]) assert.equal(secretName(p), false, p);
    assert.equal(secretText(`x ${FAKE_TOKEN}`), true); assert.equal(secretText("const token = getToken(id);"), false);
  });

  test(".env and token-like files cannot be saved, even when a client asks for them", async () => {
    const dir = await makeRepo(); write(dir, ".env", "A=1\n"); write(dir, "ok.txt", "ok\n"); write(dir, "notes.txt", FAKE_TOKEN);
    const before = await stateOf(dir); const { fingerprint } = await listUncommitted(dir);
    for (const p of [".env", "notes.txt"]) await assert.rejects(saveTicked(dir, { paths: ["ok.txt", p], fingerprint, message: "x" }), (e) => e.code === "file_locked" && e.status === 409);
    assert.equal(await stateOf(dir), before);
    const html = fileCheckHtml({ kind: "studio", check: await listUncommitted(dir) });
    assert.match(html, /data-fc-path="\.env"[^>]* disabled/); assert.doesNotMatch(html, /data-fc-path="\.env"[^>]* checked/); assert.match(html, /data-fc-path="ok\.txt" checked/);
    assert.deepEqual([...startTicks(await listUncommitted(dir))], ["ok.txt"]);
  });

  test("only the ticked files are committed; staged work stays exactly as it was", async () => {
    const dir = await makeRepo(); write(dir, "mine.txt", "mine\n"); await git(dir, "add", "mine.txt"); write(dir, "a [1].txt", "a\n"); write(dir, "left.txt", "left\n");
    const staged = await git(dir, "diff", "--cached"); const { fingerprint } = await listUncommitted(dir);
    const r = await saveTicked(dir, { paths: ["a [1].txt"], fingerprint, message: "Save" });
    assert.equal(await git(dir, "show", "--name-only", "--format=", "HEAD"), "a [1].txt"); assert.equal(r.commit, await git(dir, "rev-parse", "HEAD"));
    assert.equal(await git(dir, "diff", "--cached"), staged); assert.deepEqual(r.left.map((f) => f.path), ["left.txt", "mine.txt"]);
    assert.equal((await listUncommitted(dir)).fingerprint, r.fingerprint);
  });

  test("a failing commit hook leaves the branch, the files and the staged work unchanged", async () => {
    const dir = await makeRepo(); const hooks = tmp(); const hook = path.join(hooks, "pre-commit");
    fs.writeFileSync(hook, "#!/bin/sh\necho 'lint says no' >&2\nexit 1\n", { mode: 0o755 }); await git(dir, "config", "core.hooksPath", hooks);
    write(dir, "mine.txt", "mine\n"); await git(dir, "add", "mine.txt"); write(dir, "ui/view.txt", "changed\n"); write(dir, "new.txt", "new\n");
    const before = await stateOf(dir); const { fingerprint } = await listUncommitted(dir);
    await assert.rejects(saveTicked(dir, { paths: ["new.txt", "ui/view.txt"], fingerprint, message: "x" }), (e) => e.code === "commit_failed" && /lint says no/.test(e.message));
    assert.equal(await stateOf(dir), before); assert.equal(fs.readFileSync(path.join(dir, "new.txt"), "utf8"), "new\n");
  });

  test("saving is off on a detached HEAD, mid-merge and mid-rebase", async () => {
    const dir = await makeRepo(); write(dir, "new.txt", "n\n"); const gitDir = path.join(dir, ".git");
    const why = async () => (await listUncommitted(dir)).saveBlocked;
    fs.writeFileSync(path.join(gitDir, "MERGE_HEAD"), `${await git(dir, "rev-parse", "HEAD")}\n`); assert.match(await why(), /merge is in progress/); fs.rmSync(path.join(gitDir, "MERGE_HEAD"));
    fs.mkdirSync(path.join(gitDir, "rebase-merge")); assert.match(await why(), /rebase is in progress/); fs.rmSync(path.join(gitDir, "rebase-merge"), { recursive: true });
    await git(dir, "checkout", "-q", "--detach"); assert.match(await why(), /detached HEAD/);
    const l = await listUncommitted(dir); await assert.rejects(saveTicked(dir, { paths: ["new.txt"], fingerprint: l.fingerprint, message: "x" }), { code: "save_blocked" });
  });
});

describe("worktrees and merge", { concurrency: 4 }, () => {
  test("no worktree without an answer; saved files are in it and the work is merged", async () => {
    const dir = await makeRepo(); const wt = createWorktreeManager({ dataDir: tmp() }); write(dir, "ui/new.txt", "new\n");
    await assert.rejects(wt.create(dir, "w1"), { code: FILES_CODE, status: 409 }); assert.equal((await wt.list(dir)).worktrees.length, 0);
    const { fingerprint } = await wt.checkFiles(dir); const fileChoice = await wt.chooseFiles(dir, { choice: "save", paths: ["ui/new.txt"], fingerprint });
    const w = await wt.create(dir, "w1", { fileChoice }); assert.equal(has(w.cwd, "ui/new.txt"), true); assert.equal(w.missingFiles, undefined);
    write(w.cwd, "ui/new.txt", "new\nbee\n"); const m = await wt.merge(dir, "w1", {}); assert.equal(m.merged, true); assert.equal(fs.readFileSync(path.join(dir, "ui/new.txt"), "utf8"), "new\nbee\n");
  });

  test("an answer only counts for the list the user saw", async () => {
    const dir = await makeRepo(); const wt = createWorktreeManager({ dataDir: tmp() }); write(dir, "a.txt", "a\n");
    const { fingerprint } = await wt.checkFiles(dir); const fileChoice = await wt.chooseFiles(dir, { choice: "without", fingerprint });
    write(dir, "b.txt", "b\n"); // appeared between the click and the start
    await assert.rejects(wt.create(dir, "w1", { fileChoice }), { code: FILES_CODE });
    await assert.rejects(wt.chooseFiles(dir, { choice: "save", paths: ["a.txt"], fingerprint }), (e) => e.code === "list_changed" && e.check.total === 2);
    fs.rmSync(path.join(dir, "b.txt")); const w = await wt.create(dir, "w1", { fileChoice }); assert.deepEqual(w.missingFiles, [{ path: "a.txt", state: "new" }]);
    const again = await wt.create(dir, "w1_r1", { retryOf: "w1" }); assert.deepEqual(again.missingFiles, w.missingFiles);
  });

  test("files added while the bee worked bring up the card at merge; saving or leaving them both finish the merge", async () => {
    for (const choice of ["save", "without"]) {
      const dir = await makeRepo(); const wt = createWorktreeManager({ dataDir: tmp() }); const w = await wt.create(dir, "w1"); write(w.cwd, "ui/bee.txt", "bee\n"); write(dir, "mid.txt", "mid\n");
      let shown = null; const api = async (given) => { try { return await wt.merge(dir, "w1", { fileChoice: given && await wt.chooseFiles(dir, given) }); } catch (e) { throw Object.assign(new Error(e.message), { data: { check: e.check, code: e.code } }); } };
      const root = { addEventListener(type, f) { this[type] = f; }, querySelector: () => null, querySelectorAll: () => [] };
      const cards = createFileCheckCards({ api: null, toast() {}, rerender() {}, modal: (html) => { shown = html; setImmediate(() => root.click({ target: { closest: () => ({ dataset: { fcChoice: choice } }) } })); return { back: { querySelector: () => root }, close() {} }; } });
      const m = await cards.withFileCheck(api, { kind: "merge" });
      assert.match(shown, /data-fc-path="mid\.txt" checked/); assert.match(shown, /Save to Git First, Then Merge/); assert.equal(m.merged, true); assert.equal(has(dir, "ui/bee.txt"), true);
      assert.equal(await git(dir, "status", "--porcelain"), choice === "save" ? "" : "?? mid.txt");
    }
  });

  test("a merge never touches a file that stays open", async () => {
    const dir = await makeRepo(); const wt = createWorktreeManager({ dataDir: tmp() }); const w = await wt.create(dir, "w1"); write(w.cwd, "ui/view.txt", "bee\n"); write(dir, "ui/view.txt", "user\n");
    const { fingerprint } = await wt.checkFiles(dir); const fileChoice = await wt.chooseFiles(dir, { choice: "without", fingerprint }); const before = await stateOf(dir);
    await assert.rejects(wt.merge(dir, "w1", { fileChoice }), (e) => e.status === 409 && e.overlap[0] === "ui/view.txt"); assert.equal(await stateOf(dir), before);
  });
});

const card = (h) => until(() => h.fileChecks.list()[0], "the file card");
const reply = async (h, choice) => { const c = await card(h); const { check } = await h.fileChecks.view(c.checkId); return h.fileChecks.answer(c.checkId, { choice, fingerprint: check.fingerprint, paths: check.files.filter((f) => f.ticked).map((f) => f.path) }); };

describe("Hive Studio asks first", { concurrency: 4 }, () => {
  const seen = []; const run = () => script({ plans: { UI: [T("Work")] }, worker: (o) => { seen.push({ cwd: o.cwd, has: has(o.cwd, "ui/new.txt"), prompt: o.prompt }); write(o.cwd, "ui/bee.txt", "bee\n"); return "done"; } });

  test("save: the worker sees the file, and the finished job is merged", async () => {
    const h = await makeHive({ run: run() }); write(h.dir, "ui/new.txt", "new\n"); write(h.dir, ".env", "A=1\n");
    await h.go(); const c = await card(h); assert.equal(c.kind, "studio"); assert.equal(h.of("worker").length, 0); assert.equal(h.of("plan").length, 0);
    await reply(h, "save"); const job = await h.finish(); const w = seen.find((s) => h.of("worker").some((r) => r.o.cwd === s.cwd)); assert.equal(w.has, true); assert.match(w.prompt, /## Files your copy does not have[^]*- \.env/);
    assert.equal(await git(h.dir, "status", "--porcelain"), "?? .env");
    await assert.rejects(h.studio.acceptJob(job.id, "merge", { confirmUnverified: true, confirmQualityUnproven: true }), (e) => e.code === FILES_CODE && e.check.files[0].locked === true);
    const { fingerprint } = await h.worktrees.checkFiles(h.dir);
    await h.studio.acceptJob(job.id, "merge", { confirmUnverified: true, confirmQualityUnproven: true, fileChoice: { choice: "without", fingerprint } });
    assert.equal(has(h.dir, "ui/bee.txt"), true); assert.equal(has(h.dir, ".env"), true);
  });

  test("without: every brief names the missing file", async () => {
    const h = await makeHive({ run: run() }); write(h.dir, "ui/new.txt", "new\n"); await h.go(); await reply(h, "without"); await h.finish();
    for (const kind of ["plan", "worker", "lead_review", "queen_review"]) assert.match(h.of(kind)[0].o.prompt, /ui\/new\.txt \(not in your copy at all\)/, kind);
    assert.equal(has(h.of("worker")[0].o.cwd, "ui/new.txt"), false);
  });

  test("cancel starts nothing; the project folder switches the job to Checkpointed", async () => {
    const h = await makeHive({ run: run() }); write(h.dir, "ui/new.txt", "new\n"); await h.go(); await reply(h, "cancel"); const job = await h.finish("stopped");
    assert.match(job.reason, /you cancelled it/); assert.equal(h.of("plan").length, 0); assert.deepEqual(await h.branches(), []);
    const g = await makeHive({ run: run() }); write(g.dir, "ui/new.txt", "new\n"); await g.go(); await reply(g, "folder"); await g.finish();
    assert.equal(g.of("worker")[0].o.cwd, g.dir); assert.equal(g.store.getProject(g.pid).studio.workspace, "in_place_checkpointed"); assert.equal(await git(g.dir, "log", "--format=%s"), "initial");
  });

  test("a file that appears after the answer is asked about again", async () => {
    const late = []; const h = await makeHive({ run: script({ plans: { UI: [T("Work")] }, worker: (o) => { late.push(has(o.cwd, "late.txt")); } }) }); write(h.dir, "ui/new.txt", "new\n"); await h.go(); const create = h.worktrees.create; let once = true;
    h.worktrees.create = (...a) => { if (once) { once = false; write(h.dir, "late.txt", "late\n"); } return create(...a); };
    await reply(h, "save"); await until(() => h.events.filter((e) => e.type === "file_check").length === 2, "the second card"); const c = await card(h);
    assert.deepEqual((await h.fileChecks.view(c.checkId)).check.files.map((f) => f.path), ["late.txt"]); await reply(h, "save"); await h.finish();
    assert.equal(late.at(-1), true);
  });
});

describe("plain bees ask with the same card", { concurrency: 4 }, () => {
  const plan = ["One", "Two"].map((n) => ({ name: n, task: `PLAIN ${n}`, taskType: "code", owns: [`ui/${n}.txt`] }));
  const make = async (bees) => { let asked = false; return makeHive({ studio: { enabled: false }, depts: [], run: async (kind, o) => {
    const m = /PLAIN (One|Two)/.exec(o.prompt); if (m && o.cwd && /Isolated git worktree|PLAIN/.test(o.prompt) && asked && !/DISPATCH_PLAN/.test(o.prompt)) { bees.push({ cwd: o.cwd, prompt: o.prompt, has: has(o.cwd, "ui/new.txt") }); write(o.cwd, `ui/${m[1]}.txt`, "bee\n"); return "done"; }
    if (asked) return "REPLY_TO_USER:\nDone."; asked = true; return `REPLY_TO_USER:\nOn it.\n\n${json("DISPATCH_PLAN", plan)}`; } }); };

  test("one card for the batch; both bees start from the saved files", async () => {
    const bees = []; const h = await make(bees); write(h.dir, "ui/new.txt", "new\n"); const turn = h.orch.handleMessage(h.tid, "go"); const c = await card(h);
    assert.equal(c.kind, "bees"); assert.equal(bees.length, 0); await reply(h, "save"); await turn; await until(() => bees.length === 2, "both bees");
    assert.equal(h.events.filter((e) => e.type === "file_check").length, 1); for (const b of bees) { assert.equal(b.has, true); assert.notEqual(b.cwd, h.dir); }
  });
  test("without names the files; cancel starts no bee and changes nothing", async () => {
    const bees = []; const h = await make(bees); write(h.dir, "ui/new.txt", "new\n"); const turn = h.orch.handleMessage(h.tid, "go"); await reply(h, "without"); await turn; await until(() => bees.length === 2, "both bees");
    for (const b of bees) { assert.equal(b.has, false); assert.match(b.prompt, /ui\/new\.txt \(not in your copy at all\)/); }
    const none = []; const g = await make(none); write(g.dir, "ui/new.txt", "new\n"); const before = await stateOf(g.dir); const t2 = g.orch.handleMessage(g.tid, "go"); await reply(g, "cancel"); await t2;
    assert.equal(none.length, 0); assert.equal(await stateOf(g.dir), before); assert.deepEqual(await g.branches(), []);
  });
});
