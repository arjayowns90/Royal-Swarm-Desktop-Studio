// v1.1.10, wave 1F: the Git buttons of the Diffs panel. #9 (names that start with "-"), B-54, B-55, B-56 (a project without a commit).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { uncommittedDiff } from "../server/checkpoints.mjs";
import { commit, revertFiles, stageFiles, unstageFiles } from "../server/git_ops.mjs";
import { tempDir } from "./temp_dirs.mjs";

const put = (dir, rel, text) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), "utf8");
const run = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
const status = (dir) => run(dir, "-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "-uall").split("\0").filter(Boolean).sort();
function repo(files = {}, { start = true, format = null } = {}) {
  const dir = tempDir("rsds-git-"); run(dir, "init", "-q", ...(format ? [`--object-format=${format}`] : []));
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["core.autocrlf", "false"]]) run(dir, "config", k, v);
  for (const [rel, text] of Object.entries(files)) put(dir, rel, text);
  if (start) { run(dir, "add", "-A"); run(dir, "commit", "-q", "-m", "start", "--allow-empty"); }
  return dir;
}

describe("#9: a file name is only ever a file name", () => {
  const NAMES = ["-draft.md", "--all", "-f", "a & b.txt", "\u00fcber.txt", "[a].txt", ...(process.platform === "win32" ? [] : [":(glob)x", "*.txt"])];
  test("stage, unstage, discard and commit work for every odd name and touch no other file", async () => {
    const dir = repo({ ...Object.fromEntries(NAMES.map((n) => [n, "old\n"])), "a.txt": "other\n", "x": "other\n" }); put(dir, "a.txt", "mine\n"); put(dir, "new.txt", "mine\n");
    for (const n of NAMES) {
      put(dir, n, "new\n"); await stageFiles(dir, { paths: [n] }); assert.ok(status(dir).includes(`M  ${n}`), n); assert.deepEqual(status(dir).filter((s) => /^[^ ?]/.test(s)), [`M  ${n}`], n);
      await unstageFiles(dir, { paths: [n] }); assert.ok(status(dir).includes(` M ${n}`), n);
      await revertFiles(dir, { paths: [n] }); assert.equal(read(dir, n), "old\n", n);
    }
    assert.deepEqual(status(dir), [" M a.txt", "?? new.txt"]);
    put(dir, "-new.md", "x\n"); assert.match((await uncommittedDiff(dir, { file: "-new.md" })).diff, /\+x/); await commit(dir, { message: "one", paths: ["-new.md"] }); assert.match(run(dir, "show", "--name-only", "--format="), /^-new\.md$/m);
    put(dir, "-gone.md", "x"); await revertFiles(dir, { paths: ["-gone.md"] }); assert.equal(fs.existsSync(path.join(dir, "-gone.md")), false);
  });
  test("a name without a file is refused with 400 and is never read as an option", async () => {
    const dir = repo({ "a.txt": "a\n" }); put(dir, "a.txt", "mine\n"); put(dir, "b.txt", "mine\n"); const was = status(dir);
    for (const [fn, name] of [[stageFiles, "--all"], [stageFiles, "-A"], [revertFiles, "-f"], [revertFiles, "--force"]]) await assert.rejects(fn(dir, { paths: [name] }), (e) => e.status === 400 && /invalid file path/.test(e.message), name);
    for (const bad of ["../x", "/x", "C:/x", ".git/config", "", 7]) for (const fn of [stageFiles, unstageFiles, revertFiles]) await assert.rejects(fn(dir, { paths: [bad] }), { status: 400 });
    assert.deepEqual(status(dir), was); assert.equal(read(dir, "a.txt"), "mine\n");
  });
});

describe("B-54: a project without a commit", () => {
  test("Unstage works, also for a file edited after staging, and the file stays", async () => {
    const dir = repo({ "x.txt": "one\n", "-y.txt": "two\n", "z.txt": "three\n" }, { start: false }); run(dir, "add", "-A"); put(dir, "x.txt", "one\nmore\n"); fs.rmSync(path.join(dir, "z.txt"));
    await unstageFiles(dir, { paths: ["x.txt", "-y.txt", "z.txt"] }); assert.deepEqual(status(dir), ["?? -y.txt", "?? x.txt"]); assert.equal(read(dir, "x.txt"), "one\nmore\n"); assert.equal(read(dir, "-y.txt"), "two\n");
  });
  test("a Git failure is an error, not a success", async () => {
    const dir = repo({ "x.txt": "one\n" }, { start: false }); run(dir, "add", "-A"); fs.writeFileSync(path.join(dir, ".git", "index.lock"), "");
    await assert.rejects(unstageFiles(dir, { paths: ["x.txt"] }), { status: 500 }); assert.deepEqual(status(dir), ["A  x.txt"]);
    fs.rmSync(path.join(dir, ".git", "index.lock")); await assert.rejects(unstageFiles(dir, { paths: ["none.txt"] }), { status: 400 });
  });
  test("Discard says that there is no earlier version and changes nothing", async () => {
    const dir = repo({ "x.txt": "one\n" }, { start: false }); run(dir, "add", "-A"); put(dir, "x.txt", "two\n"); put(dir, "new.txt", "only copy\n"); const was = status(dir);
    for (const paths of [["x.txt"], ["new.txt"], ["new.txt", "x.txt"]]) await assert.rejects(revertFiles(dir, { paths }), (e) => e.status === 409 && /no earlier version/.test(e.message) && /Nothing was changed/.test(e.message));
    assert.deepEqual(status(dir), was); assert.equal(read(dir, "x.txt"), "two\n"); assert.equal(read(dir, "new.txt"), "only copy\n");
  });
});

describe("B-55: discarding a staged deletion", () => {
  test("the file comes back and nothing is staged any more, also below a folder that is gone", async () => {
    const dir = repo({ "a.txt": "a\n", "deep/er/b.txt": "b\n" }); run(dir, "rm", "-q", "a.txt", "deep/er/b.txt"); assert.deepEqual(status(dir), ["D  a.txt", "D  deep/er/b.txt"]);
    await revertFiles(dir, { paths: ["a.txt", "deep/er/b.txt"] }); assert.deepEqual(status(dir), []); assert.equal(read(dir, "a.txt"), "a\n"); assert.equal(read(dir, "deep/er/b.txt"), "b\n");
  });
  test("when the file cannot be written what is staged stays as it was", async () => {
    const dir = repo({ "a.txt": "a\n" }); run(dir, "rm", "-q", "a.txt"); const blob = run(dir, "rev-parse", "HEAD:a.txt").trim(); const at = path.join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2));
    fs.renameSync(at, `${at}.away`); await assert.rejects(revertFiles(dir, { paths: ["a.txt"] }), { status: 500 }); fs.renameSync(`${at}.away`, at);
    assert.deepEqual(status(dir), ["D  a.txt"]); await revertFiles(dir, { paths: ["a.txt"] }); assert.deepEqual(status(dir), []); assert.equal(read(dir, "a.txt"), "a\n");
  });
  test("a folder or file that took the place is never deleted, staged or not", async () => {
    for (const staged of [true, false]) {
      const dir = repo({ "a": "a\n", "b/c.txt": "c\n" }); if (staged) run(dir, "rm", "-q", "-r", "a", "b"); else for (const n of ["a", "b"]) fs.rmSync(path.join(dir, n), { recursive: true }); put(dir, "a/mine.txt", "mine"); put(dir, "b", "mine too"); const was = status(dir);
      for (const n of ["a", "b/c.txt"]) await assert.rejects(revertFiles(dir, { paths: [n] }), (e) => e.status === 409 && /in its place now/.test(e.message), `${n} ${staged}`);
      assert.deepEqual(status(dir), was); assert.equal(read(dir, "a/mine.txt"), "mine"); assert.equal(read(dir, "b"), "mine too");
      fs.rmSync(path.join(dir, "a/mine.txt")); await revertFiles(dir, { paths: ["a"] }); assert.equal(read(dir, "a"), "a\n");
    }
  });
});

describe("B-56: the uncommitted view without a commit", () => {
  for (const format of ["sha1", "sha256"]) test(`staged files, later edits and new files show once each (${format})`, async () => {
    const dir = repo({ "staged.txt": "one\n", "edited.txt": "one\n" }, { start: false, format }); run(dir, "add", "-A"); put(dir, "edited.txt", "one\ntwo\n"); put(dir, "new.txt", "three\n");
    const d = await uncommittedDiff(dir); assert.deepEqual(d.files.map((f) => `${f.status} ${f.path}`).sort(), ["? new.txt", "A edited.txt", "A staged.txt"]);
    assert.match(d.diff, /b\/edited\.txt[\s\S]*\+one\n\+two/); assert.equal(d.diff.split("+++ b/edited.txt").length, 2); assert.match(d.diff, /\+three/);
    const s = await uncommittedDiff(dir, { staged: true }); assert.deepEqual(s.files.map((f) => f.path).sort(), ["edited.txt", "staged.txt"]); assert.doesNotMatch(s.diff, /two|three/);
    const one = await uncommittedDiff(dir, { file: "edited.txt" }); assert.deepEqual(one.files.map((f) => f.path), ["edited.txt"]); assert.match(one.diff, /\+two/);
  });
  test("with a commit it is as before", async () => {
    const dir = repo({ "a.txt": "a\n" }); put(dir, "a.txt", "b\n"); run(dir, "add", "-A"); put(dir, "a.txt", "c\n"); const d = await uncommittedDiff(dir); assert.match(d.diff, /-a\n\+c/); assert.deepEqual(d.files, [{ status: "M", path: "a.txt" }]);
  });
});
