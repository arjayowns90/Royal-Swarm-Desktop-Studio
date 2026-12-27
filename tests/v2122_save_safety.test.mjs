// v2.12.2 (HST-17): saving project files never undoes a commit of somebody else, never hides a problem, and never saves a secret.
// Synthetic temporary repositories only. Tokens and passwords are made up and put together here.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createWorktreeManager } from "../server/git_worktrees.mjs";
import { BIG_FILE_BYTES, FILES_CODE, checkView, createFileChecks, listUncommitted, saveTicked, secretText, textEncoding, withProjectLock } from "../server/uncommitted_files.mjs";
import { closeAll, git, has, makeRepo, write } from "./v2120_studio_rig.mjs";

const extra = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2122s-")); extra.push(d); return d; };
after(async () => { for (const d of extra) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); await closeAll(); });
const by = (list, p) => list.files.find((f) => f.path === p);
const head = (dir) => git(dir, "rev-parse", "HEAD");
const files = async (dir, ref = "HEAD") => (await git(dir, "ls-tree", "-r", "--name-only", ref)).split("\n");
const save = async (dir, paths, o = {}) => saveTicked(dir, { paths, fingerprint: (await listUncommitted(dir)).fingerprint, message: "Save files", ...o });
const sync = (dir, ...a) => execFileSync("git", a, { cwd: dir, windowsHide: true, stdio: "pipe", encoding: "utf8" }).trim();
/** A commit of "somebody else" that adds other.txt, made without the real staged list or a hook. */
const otherCommit = (dir, name = "other.txt") => {
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: dir, input: "other\n", windowsHide: true, encoding: "utf8" }).trim();
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, ".git", `other-${name}`) }; const g = (...a) => execFileSync("git", a, { cwd: dir, env, windowsHide: true, encoding: "utf8" }).trim();
  g("read-tree", "HEAD"); g("update-index", "--add", "--cacheinfo", `100644,${blob},${name}`);
  const sha = g("commit-tree", g("write-tree"), "-p", g("rev-parse", "HEAD"), "-m", "other work"); g("update-ref", "HEAD", sha); return sha;
};
async function hook(dir, name, body) { const d = tmp(); fs.writeFileSync(path.join(d, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 }); await git(dir, "config", "core.hooksPath", d); }
const changed = (e) => e.code === "list_changed" && e.status === 409;

describe("a commit of somebody else during a save", { concurrency: 4 }, () => {
  test("in between: nothing is saved and the other commit stays", async () => {
    const dir = await makeRepo(); write(dir, "new.txt", "n\n"); let theirs;
    await assert.rejects(save(dir, ["new.txt"], { identity: async () => { theirs = otherCommit(dir); return { args: [], env: {} }; } }), changed);
    assert.equal(await head(dir), theirs); assert.ok((await files(dir)).includes("other.txt")); assert.equal(fs.readFileSync(path.join(dir, "new.txt"), "utf8"), "n\n");
  });
  test("after the last look: the save is taken back to the other commit", async () => {
    const dir = await makeRepo(); write(dir, "new.txt", "n\n"); let theirs;
    // the arguments are read right when `git commit` is called, so this commit lands after the re-check
    const args = { [Symbol.iterator]() { theirs ??= otherCommit(dir); return [][Symbol.iterator](); } };
    await assert.rejects(save(dir, ["new.txt"], { identity: async () => ({ args, env: {} }) }), changed);
    assert.equal(await head(dir), theirs); assert.ok((await files(dir)).includes("other.txt")); assert.ok(!(await files(dir)).includes("new.txt")); assert.equal(has(dir, "new.txt"), true);
  });
  test("taken back only when nothing newer is on top", async () => {
    const dir = await makeRepo(); write(dir, "new.txt", "n\n"); let once = true;
    await hook(dir, "post-commit", "unset GIT_INDEX_FILE\n[ -f .git/once ] && exit 0\ntouch .git/once\ngit commit -q --allow-empty --no-verify -m newest");
    const args = { [Symbol.iterator]() { if (once) { once = false; otherCommit(dir); } return [][Symbol.iterator](); } };
    await assert.rejects(save(dir, ["new.txt"], { identity: async () => ({ args, env: {} }) }), (e) => changed(e) && /nothing was moved back/.test(e.message));
    assert.equal(await git(dir, "log", "-1", "--format=%s"), "newest");
  });
  test("made by a hook of this save: it is never reported as the save", async () => {
    const dir = await makeRepo(); write(dir, "new.txt", "n\n");
    await hook(dir, "pre-commit", "unset GIT_INDEX_FILE\ngit commit -q --allow-empty --no-verify -m 'from the hook'");
    await assert.rejects(save(dir, ["new.txt"]), changed);
    assert.equal(await git(dir, "log", "-1", "--format=%s"), "from the hook"); assert.ok(!(await files(dir)).includes("new.txt")); assert.equal(has(dir, "new.txt"), true);
  });
  test("a hook that commits on top of the save is fine: the answer names the save", async () => {
    const dir = await makeRepo(); write(dir, "new.txt", "n\n"); const start = await head(dir);
    await hook(dir, "post-commit", "[ -f .git/once ] && exit 0\ntouch .git/once\ngit commit -q --allow-empty --no-verify -m 'on top'");
    const r = await save(dir, ["new.txt"]);
    assert.equal(r.commit, await git(dir, "rev-parse", "HEAD~1")); assert.equal(await git(dir, "rev-parse", `${r.commit}^`), start); assert.equal(await git(dir, "status", "--porcelain"), "");
  });
  test("a switched branch: neither branch gets the save", async () => {
    const dir = await makeRepo(); write(dir, "new.txt", "n\n"); const start = await head(dir);
    await assert.rejects(save(dir, ["new.txt"], { identity: async () => { sync(dir, "checkout", "-q", "-b", "side"); return { args: [], env: {} }; } }), changed);
    assert.equal(await git(dir, "rev-parse", "main"), start); assert.equal(await git(dir, "rev-parse", "side"), start);
  });
  test("two saves at once: one is saved, the other must look again; the lock is free afterwards", async () => {
    const dir = await makeRepo(); write(dir, "a.txt", "a\n"); write(dir, "b.txt", "b\n"); const start = await head(dir); const { fingerprint } = await listUncommitted(dir);
    const r = await Promise.allSettled([["a.txt"], ["b.txt"]].map((paths) => saveTicked(dir, { paths, fingerprint, message: "Save" })));
    assert.deepEqual(r.map((x) => x.status).sort(), ["fulfilled", "rejected"]); assert.ok(changed(r.find((x) => x.status === "rejected").reason)); // either one may come first
    assert.equal(await git(dir, "rev-list", "--count", `${start}..HEAD`), "1"); await save(dir, [r[0].status === "rejected" ? "a.txt" : "b.txt"]); assert.equal(await git(dir, "status", "--porcelain"), "");
  });
  test("the lock: one at a time per project, released after an error, other projects do not wait", async () => {
    const log = []; const gate = Promise.withResolvers(); const root = tmp();
    const a = withProjectLock(root, async () => { log.push("a"); await gate.promise; throw new Error("boom"); }); const b = withProjectLock(root, () => { log.push("b"); return 2; });
    await withProjectLock(tmp(), () => log.push("other")); assert.deepEqual(log, ["a", "other"]); gate.resolve(); await assert.rejects(a, /boom/); assert.equal(await b, 2); assert.equal(await withProjectLock(root, () => 3), 3);
  });
  test("a merge waits for a save of the same project", async () => {
    const dir = await makeRepo(); const wt = createWorktreeManager({ dataDir: tmp() }); const w = await wt.create(dir, "w_1"); write(w.path, "bee.txt", "bee\n"); write(dir, "new.txt", "n\n");
    const gate = Promise.withResolvers(); const inside = Promise.withResolvers(); let merged = false;
    const s = save(dir, ["new.txt"], { identity: async () => { inside.resolve(); await gate.promise; return { args: [], env: {} }; } }); await inside.promise;
    const m = wt.merge(dir, "w_1").then((r) => { merged = true; return r; }); await new Promise((r) => setTimeout(r, 300)); assert.equal(merged, false); gate.resolve();
    await s; assert.equal((await m).merged, true); const all = await files(dir); assert.ok(all.includes("new.txt") && all.includes("bee.txt"));
  });
});

describe("the staged list could not be brought up to date", { concurrency: 4 }, () => {
  const held = (dir) => async () => { fs.writeFileSync(path.join(dir, ".git", "index.lock"), ""); return { args: [], env: {} }; };
  const free = (dir) => fs.rmSync(path.join(dir, ".git", "index.lock"), { force: true });
  test("the save counts, and the answer holds the exact command that repairs only those files", async () => {
    const dir = await makeRepo(); write(dir, "mine.txt", "mine\n"); await git(dir, "add", "mine.txt"); write(dir, "it's new.txt", "n\n"); write(dir, "ui/view.txt", "changed\n"); const staged = await git(dir, "diff", "--cached");
    const r = await save(dir, ["it's new.txt", "ui/view.txt"], { identity: held(dir), refreshWaits: [10, 10] });
    assert.equal(r.commit, await head(dir)); assert.ok((await files(dir)).includes("it's new.txt")); assert.match(r.warning, new RegExp(`saved as ${r.commit.slice(0, 10)}, but Git's staged list is out of date`));
    const list = await listUncommitted(dir); assert.equal(list.notice, r.warning); // the next card repeats it, and does not say "you staged only a part"
    for (const p of ["it's new.txt", "ui/view.txt"]) { assert.equal(by(list, p).locked, true); assert.match(by(list, p).reason, /^Already saved as/); }
    assert.equal(checkView(list).notice, r.warning); assert.equal("late" in checkView(list).files[0], false);
    const wt = createWorktreeManager({ dataDir: tmp() }); const c = await wt.chooseFiles(dir, { choice: "without", fingerprint: list.fingerprint }); assert.deepEqual(c.missing.map((f) => f.path), ["mine.txt"]); // saved = not missing
    write(dir, "ui/view.txt", "changed again\n"); assert.match(by(await listUncommitted(dir), "ui/view.txt").reason, /^Changed again after it was saved as/); write(dir, "ui/view.txt", "changed\n");
    free(dir); const command = r.warning.split("\n").at(-1); assert.match(command, /--literal-pathspecs reset -q -- /);
    const sh = process.platform === "win32" ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]] : ["sh", ["-c", command]]; execFileSync(...sh, { windowsHide: true, timeout: 30_000, stdio: "pipe" });
    assert.equal(await git(dir, "diff", "--cached"), staged); assert.equal(await git(dir, "status", "--porcelain"), "A  mine.txt"); assert.equal((await listUncommitted(dir)).notice, null);
  });
  test("a lock that is gone after a moment leaves no warning", async () => {
    const dir = await makeRepo(); write(dir, "new.txt", "n\n");
    const r = await save(dir, ["new.txt"], { identity: async () => { const id = await held(dir)(); const t = setInterval(() => { if (sync(dir, "log", "-1", "--format=%s") === "Save files") { free(dir); clearInterval(t); } }, 60); return id; }, refreshWaits: [300, 600, 900, 1500] });
    assert.equal(r.warning, undefined); assert.equal(await git(dir, "status", "--porcelain"), "");
  });
  test("the card's answer carries the warning and still says ok", async () => {
    const dir = await makeRepo(); write(dir, "new.txt", "n\n");
    const checks = createFileChecks({ worktrees: { checkFiles: (p) => listUncommitted(p), chooseFiles: async (p, o) => { const r = await saveTicked(p, { ...o, identity: held(dir), refreshWaits: [] }); return { choice: "save", commit: r.commit, fingerprint: r.fingerprint, missing: [], warning: r.warning }; } } });
    const asked = checks.ask({ projectId: "p", projectPath: dir }); const [c] = checks.list(); const { check } = await checks.view(c.checkId);
    const r = await checks.answer(c.checkId, { choice: "save", paths: ["new.txt"], fingerprint: check.fingerprint }); free(dir);
    assert.equal(r.ok, true); assert.match(r.warning, /staged list is out of date/); assert.equal((await asked).choice, "save"); assert.equal("warning" in (await asked), false);
  });
});

describe("secrets", () => {
  const V = ["hunter", "2024x"].join(""); const LONG = ["9f8a7b6c", "5d4e3f2a", "1b0c"].join("");
  test("unquoted YAML values are found", () => {
    for (const t of [`password: ${V}`, `db:\n  password: ${V}\n`, `  - api_key: ${LONG}`, `api_key: ${LONG} # prod`, `API-KEY: ${LONG}\r\nx: 1`, `db_password: ${V}`, `client_secret: ${LONG}`, `aws_secret_access_key: ${LONG}`, `secret_key_base: ${LONG}`, `"password": ${V}`, `passwd: p@ss#wrd`]) assert.equal(secretText(t), true, t.slice(0, 14));
  });
  test("placeholders, types, prose, code and references are not", () => {
    for (const t of ["password: string", "password: string;", "password?: string", "password: varchar255", "password: changeme", "password: <your-password>", "password: ${DB_PASSWORD}", "password: $DB_PASSWORD1", "password: ********", "password: !vault abc123", "password: null", "password: required!",
      "The password: ask your admin2 for it", "Password: must contain 8 characters", "apiKey: getKey()", "apiKey: getKey(1)", "apiKey: config.keys.main1", "api_key: process.env.KEY_2", "secret: my-app-secret-2", "secretName: db-creds-12345678", "api_key: OPENAI_API_KEY_V2", "api_key: https://example.invalid/key1234", "private_key: ./certs/server1.pem", "password_file: /run/secrets/db1", "api_key: sha256", "password:", "token_count: 123456789012"]) assert.equal(secretText(t), false, t);
    for (const t of [`const a = {\n  password: value1,\n  apiKey: key1234567890a,\n}`, "password: Password1", `  secret: Secret12345678`]) assert.equal(secretText(t, { code: true }), false, t);
  });
  test("a source file with typed fields can be ticked, a YAML file with a password cannot; UTF-16 without a mark is read", async () => {
    const dir = await makeRepo(); const t = `db:\n  password: ${V}\n`; const pad = "# notes\n".repeat(20);
    write(dir, "types.ts", "interface A {\n  password: string\n  apiKey: Key1234567890abc\n}\n"); write(dir, "conf.yml", t);
    fs.writeFileSync(path.join(dir, "le.txt"), Buffer.from(pad + t, "utf16le")); const be = Buffer.from(pad + t, "utf16le"); be.swap16(); fs.writeFileSync(path.join(dir, "be.txt"), be); fs.writeFileSync(path.join(dir, "be-odd.txt"), Buffer.concat([be, Buffer.from([0])]));
    fs.writeFileSync(path.join(dir, "le-ok.txt"), Buffer.from("just a note\n", "utf16le")); fs.writeFileSync(path.join(dir, "pic.bin"), Buffer.from([0x89, 0x50, 0, 0, 0, 13, 0, 0, 0, 0, 1, 2, 0, 3, 0, 0]));
    const l = await listUncommitted(dir); assert.deepEqual(l.files.map((f) => [f.path, f.locked]), [["be-odd.txt", true], ["be.txt", true], ["conf.yml", true], ["le-ok.txt", false], ["le.txt", true], ["pic.bin", false], ["types.ts", false]]);
    assert.equal(textEncoding(Buffer.from("plain")), "utf8"); assert.equal(textEncoding(Buffer.alloc(64)), null);
  });
  test("in a file over 50 MB: refused when it is saved, and locked in the next list", async () => {
    const dir = await makeRepo(); const f = path.join(dir, "big.log"); const fd = fs.openSync(f, "w");
    try {
      const line = Buffer.alloc(1 << 20, "a log line\n"); for (let n = 0; n <= BIG_FILE_BYTES; n += line.length) fs.writeSync(fd, line); fs.writeSync(fd, `\ntoken ${["ghp", "Ab3d".repeat(9)].join("_")}\n`); fs.closeSync(fd);
      const start = await head(dir); const l = await listUncommitted(dir); assert.equal(by(l, "big.log").locked, false); assert.equal(by(l, "big.log").ticked, false);
      await assert.rejects(save(dir, ["big.log"]), (e) => e.code === "file_locked" && /password or key/.test(e.message)); assert.equal(await head(dir), start); assert.equal(by(await listUncommitted(dir), "big.log").locked, true);
    } finally { fs.rmSync(f, { force: true }); }
  });
});

describe("special projects", { concurrency: 4 }, () => {
  test("no commit yet: saving and starting without the files are refused with the reason", async () => {
    const dir = tmp(); await git(dir, "init", "-q", "-b", "main"); write(dir, "a.txt", "a\n"); const wt = createWorktreeManager({ dataDir: tmp() });
    const l = await wt.checkFiles(dir); assert.match(l.startBlocked, /no commit yet/); assert.equal(l.saveBlocked, l.startBlocked); assert.equal(checkView(l).startBlocked, l.startBlocked);
    await assert.rejects(wt.chooseFiles(dir, { choice: "save", paths: ["a.txt"], fingerprint: l.fingerprint, message: "x" }), (e) => e.code === "save_blocked" && /no commit yet/.test(e.message));
    await assert.rejects(wt.chooseFiles(dir, { choice: "without", fingerprint: l.fingerprint }), (e) => e.code === "no_commit" && e.status === 409); assert.equal(has(dir, "a.txt"), true);
  });
  test("a partly staged file is locked, and saving another file leaves both of its versions alone", async () => {
    const dir = await makeRepo(); write(dir, "ui/view.txt", "staged\n"); await git(dir, "add", "ui/view.txt"); write(dir, "ui/view.txt", "staged\nmore\n"); write(dir, "new.txt", "n\n");
    const l = await listUncommitted(dir); assert.equal(by(l, "ui/view.txt").locked, true); assert.match(by(l, "ui/view.txt").reason, /part of/); await assert.rejects(save(dir, ["ui/view.txt"]), { code: "file_locked" });
    await save(dir, ["new.txt"]); assert.equal(await git(dir, "show", ":ui/view.txt"), "staged"); assert.equal(fs.readFileSync(path.join(dir, "ui/view.txt"), "utf8"), "staged\nmore\n"); assert.equal(await git(dir, "status", "--porcelain"), "MM ui/view.txt");
  });
  test("a submodule and a nested repository are locked, the rest can be saved", async () => {
    const dir = await makeRepo(); const inner = await makeRepo(); await git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", inner, "sub"); await git(dir, "commit", "-q", "-m", "submodule");
    write(dir, "sub/ui/view.txt", "changed inside\n"); const nested = path.join(dir, "nested"); fs.cpSync(inner, nested, { recursive: true }); write(dir, "new.txt", "n\n");
    const l = await listUncommitted(dir); const locked = l.files.filter((f) => f.locked); assert.deepEqual(locked.map((f) => f.path.replace(/\/$/, "")), ["nested", "sub"]); for (const f of locked) assert.match(f.reason, /Git project of its own/);
    await assert.rejects(save(dir, [locked[0].path]), { code: "file_locked" }); await save(dir, ["new.txt"]); assert.ok((await files(dir)).includes("new.txt")); assert.equal(has(dir, "nested/ui/view.txt"), true); assert.equal((await listUncommitted(dir)).total, 2);
  });
  test("a rename shows as one deleted and one new file; both together are saved as the rename", async () => {
    const dir = await makeRepo(); fs.renameSync(path.join(dir, "ui/view.txt"), path.join(dir, "ui/moved.txt"));
    const l = await listUncommitted(dir); assert.deepEqual(l.files.map((f) => [f.path, f.state, f.ticked]), [["ui/moved.txt", "new", true], ["ui/view.txt", "deleted", true]]);
    await save(dir, ["ui/moved.txt", "ui/view.txt"]); assert.match(await git(dir, "show", "-M", "--name-status", "--format=", "HEAD"), /^R100\s+ui\/view\.txt\s+ui\/moved\.txt$/); assert.equal(await git(dir, "status", "--porcelain"), "");
    await git(dir, "mv", "core/calc.txt", "core/sum.txt"); const s = await listUncommitted(dir); assert.deepEqual(s.files.map((f) => [f.path, f.staged, f.ticked]), [["core/calc.txt", true, false], ["core/sum.txt", true, false]]);
    await save(dir, ["core/calc.txt", "core/sum.txt"]); assert.equal(await git(dir, "status", "--porcelain"), "");
  });
  test("a project in a subfolder: files of the whole repository count, saving and the bee's folder work", async () => {
    const dir = await makeRepo(); const sub = path.join(dir, "ui"); write(dir, "ui/new.txt", "n\n"); write(dir, "core/else.txt", "e\n"); const wt = createWorktreeManager({ dataDir: tmp() });
    const l = await wt.checkFiles(sub); assert.deepEqual(l.files.map((f) => f.path), ["core/else.txt", "ui/new.txt"]); await assert.rejects(wt.create(sub, "w_1"), { code: FILES_CODE });
    const fileChoice = await wt.chooseFiles(sub, { choice: "save", paths: ["ui/new.txt"], fingerprint: l.fingerprint, message: "Save" }); assert.deepEqual(fileChoice.missing.map((f) => f.path), ["core/else.txt"]);
    const w = await wt.create(sub, "w_1", { fileChoice }); assert.equal(path.basename(w.cwd), "ui"); assert.equal(has(w.cwd, "new.txt"), true); assert.equal(has(w.path, "core/else.txt"), false);
    write(w.cwd, "bee.txt", "bee\n"); const again = await wt.checkFiles(sub); assert.equal((await wt.merge(sub, "w_1", { fileChoice: { choice: "without", fingerprint: again.fingerprint } })).merged, true); assert.equal(has(dir, "ui/bee.txt"), true); assert.equal(has(dir, "core/else.txt"), true);
  });
});
