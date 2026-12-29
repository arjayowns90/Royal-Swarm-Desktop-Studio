// v1.1.10, wave 1A: the test base itself. A demo that cannot start leaves nothing behind (BUG-02), and test projects get a folder the
// app accepts without any change to the app's own rule (BUG-03). BUG-01, BUG-04 and BUG-07 are tested in the files they are about.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sensitiveFolderReason } from "../server/state_store.mjs";
import { tempDir } from "./temp_dirs.mjs";
import { workDir, workFolderProblem, workParents } from "./work_dirs.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** Runs the code in its own node, so a handle that stays open shows up as a run that never ends. */
function child(code, env = {}) {
  const e = { ...process.env, ...env }; delete e.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: ROOT, env: e, encoding: "utf8", windowsHide: true, timeout: 60_000 });
}
const demoUrl = JSON.stringify(pathToFileURL(path.join(ROOT, "scripts", "demo_server.mjs")).href);

test("BUG-02: a demo whose seeding fails closes its server, removes its folder and gives the first error", () => {
  const bad = path.join(tempDir("rsds-demo-"), ".gemini"); fs.mkdirSync(bad); // the app refuses projects in here, after the server is up
  const r = child(`import { startDemo } from ${demoUrl}; try { await startDemo({ tmpRoot: ${JSON.stringify(bad)} }); console.log("started"); } catch (e) { console.log("ERR " + e.message); }`);
  assert.equal(r.error, undefined, "the process ended by itself"); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ERR project folder not allowed \(a credential folder\)/); assert.deepEqual(fs.readdirSync(bad), []);
});

test("BUG-02: a demo whose server cannot start removes its folder too, and a good one still closes cleanly", () => {
  const root = workDir("rsds-demo-");
  const r = child(`import net from "node:net"; import { startDemo } from ${demoUrl};
    const s = net.createServer(); await new Promise((r) => s.listen(0, "127.0.0.1", r));
    try { await startDemo({ port: s.address().port, tmpRoot: ${JSON.stringify(root)} }); console.log("started"); } catch (e) { console.log("ERR " + e.code); }
    s.close(); const d = await startDemo({ tmpRoot: ${JSON.stringify(root)} }); console.log("OK " + Boolean(d.projectId && d.threadId && d.projectDir)); await d.close();`);
  assert.equal(r.error, undefined, "the process ended by itself"); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ERR EADDRINUSE/); assert.match(r.stdout, /OK true/); assert.deepEqual(fs.readdirSync(root), []);
});

test("BUG-03: the helper skips protected parents, never weakens the rule and never removes a parent", () => {
  const root = workDir("rsds-parents-"); const locked = path.join(root, ".gemini"); const fine = path.join(root, "fine"); fs.mkdirSync(locked); fs.mkdirSync(fine);
  assert.match(sensitiveFolderReason(path.join(locked, "app")), /credential/); assert.match(workFolderProblem(path.join(locked, "app")), /credential/);
  const made = workDir("p-", { parents: [locked, path.join(root, "AppData", "Local"), path.join(root, "missing"), fine] });
  assert.equal(path.dirname(made), fine); assert.deepEqual(fs.readdirSync(locked), []); assert.equal(sensitiveFolderReason(path.join(made, "planned.md"), { extra: true, main: made }), null);
  assert.throws(() => workDir("p-", { parents: [locked] }), /RSDS_TEST_WORK_ROOT/);
  assert.equal(workParents({ RSDS_TEST_WORK_ROOT: fine })[0], fine);
});
