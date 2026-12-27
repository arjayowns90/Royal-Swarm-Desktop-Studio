// v2.12.2 (WRK-31, WRK-33): the label of a protocol card, and the folders Git trusts in a Codex run. Temporary repositories only.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execHiddenAsync, withSafeGitDirs } from "../server/subprocess.mjs";
import { permissionTargetProtocol } from "../server/chat_protocol.mjs";
import { permissionCardHtml } from "../web/render_utils.js";

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2122-git-")));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const slash = (p) => p.replace(/\\/g, "/");
const git = async (cwd, args, env = process.env) => execHiddenAsync("git", args, { cwd, env: { ...env, GIT_TERMINAL_PROMPT: "0" } });
const card = (p) => permissionCardHtml({ id: "m1", role: "queen", meta: { permission: { kind: "switch_protocol", status: "pending", label: "Switch", ...p } } });
const added = (env) => Array.from({ length: Number(env.GIT_CONFIG_COUNT || 0) }, (_, i) => [env[`GIT_CONFIG_KEY_${i}`], env[`GIT_CONFIG_VALUE_${i}`]]);

describe("A) the protocol card says what its click does", () => {
  test("the button names the target the server switches to", () => {
    assert.match(card({ protocol: "full_tilt" }), /Switch to Full Tilt &amp; continue|Switch to Full Tilt & continue/); assert.doesNotMatch(card({ protocol: "full_tilt" }), /Switch to Normal/);
    for (const p of [{ protocol: "normal" }, {}, { protocol: "nonsense" }]) { assert.match(card(p), /Switch to Normal/); assert.doesNotMatch(card(p), /Full Tilt &/); }
    for (const p of [{ protocol: "full_tilt" }, { protocol: "normal" }, {}]) assert.equal(permissionTargetProtocol({ kind: "switch_protocol", ...p }) || "normal", p.protocol || "normal", "same rule as the server");
  });
  test("END NOW keeps its own label, and only for the user's own confirmation", () => {
    assert.match(card({ protocol: "end_now", userEndNow: true }), /Stop all bees \(END NOW\)/); assert.doesNotMatch(card({ protocol: "end_now" }), /END NOW/);
  });
  test("an allowed card says what happened; other cards keep their words", () => {
    const done = (p) => card({ status: "allowed", scope: "always", ...p });
    assert.match(done({ protocol: "full_tilt" }), /Switched to Full Tilt/); assert.match(done({}), /Switched to Normal/); assert.match(done({ protocol: "end_now", userEndNow: true }), /All bees stopped \(END NOW\)/);
    for (const p of [{ protocol: "full_tilt" }, {}]) assert.doesNotMatch(done(p), /Allowed for good|Allowed once/);
    assert.match(done({ kind: "web_search" }), /Allowed for good/); assert.match(done({ kind: "web_search", scope: "once" }), /Allowed once/);
    assert.match(card({ protocol: "full_tilt", status: "denied" }), /Denied/); assert.doesNotMatch(card({ protocol: "full_tilt", status: "denied" }), /Switched/);
  });
});

describe("B) Codex trusts exactly the folders of its run", () => {
  const main = path.join(root, "main repo"); const wt = path.join(root, "linked");
  test("a linked worktree: this checkout and its project, forward slashes, no star", async () => {
    fs.mkdirSync(main, { recursive: true }); assert.ok((await git(main, ["init", "-q", "-b", "main"])).ok); fs.writeFileSync(path.join(main, "a.txt"), "a\n");
    for (const a of [["config", "user.name", "Test Bee"], ["config", "user.email", "bee@example.invalid"], ["config", "commit.gpgsign", "false"], ["add", "-A"], ["commit", "-q", "-m", "one"], ["worktree", "add", "-q", wt, "-b", "side"]]) assert.ok((await git(main, a)).ok, a.join(" "));
    fs.mkdirSync(path.join(wt, "sub"));
    const base = { PATH: "x" }; const env = withSafeGitDirs(base, path.join(wt, "sub"), { platform: "win32" });
    assert.deepEqual(added(env), [["safe.directory", slash(wt)], ["safe.directory", slash(main)]]); assert.deepEqual(base, { PATH: "x" }, "the caller's environment is not changed");
    assert.deepEqual(added(withSafeGitDirs(base, main, { platform: "win32" })), [["safe.directory", slash(main)]], "a normal checkout trusts only itself");
  });
  test("existing entries stay, the new ones follow without a gap, nothing is added twice", () => {
    const base = { git_config_count: "1", GIT_CONFIG_KEY_0: "core.quotepath", GIT_CONFIG_VALUE_0: "off", GIT_CONFIG_KEY_1: "stale", GIT_CONFIG_VALUE_1: "stale" };
    const env = withSafeGitDirs(base, wt, { platform: "win32" });
    assert.deepEqual(added(env), [["core.quotepath", "off"], ["safe.directory", slash(wt)], ["safe.directory", slash(main)]]); assert.equal(Object.keys(env).filter((k) => k.toUpperCase() === "GIT_CONFIG_COUNT").length, 1);
    assert.deepEqual(added(withSafeGitDirs(env, wt, { platform: "win32" })), added(env));
  });
  test("left alone: another system, a folder outside Git, a broken count", () => {
    const base = { PATH: "x" }; const plain = path.join(root, "plain"); fs.mkdirSync(plain, { recursive: true });
    assert.equal(withSafeGitDirs(base, wt, { platform: "linux" }), base); assert.equal(withSafeGitDirs(base, plain, { platform: "win32" }), base);
    const broken = { GIT_CONFIG_COUNT: "two" }; assert.equal(withSafeGitDirs(broken, wt, { platform: "win32" }), broken);
  });
  test("the installed Git honors it for these folders and still refuses every other one", async (t) => {
    const other = path.join(root, "other"); fs.mkdirSync(other, { recursive: true }); assert.ok((await git(other, ["init", "-q"])).ok);
    const foreign = { ...process.env, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", GIT_CONFIG_GLOBAL: path.join(root, "none"), GIT_CONFIG_NOSYSTEM: "1" };
    if ((await git(main, ["status"], foreign)).ok) return t.skip("this Git has no switch to act as another owner");
    const env = withSafeGitDirs(foreign, wt, { platform: "win32" });
    assert.ok((await git(wt, ["status"], env)).ok, "worktree"); assert.ok((await git(main, ["status"], env)).ok, "project");
    const no = await git(other, ["status"], env); assert.equal(no.ok, false); assert.match(String(no.stderr || no.error), /dubious ownership/);
  });
});
