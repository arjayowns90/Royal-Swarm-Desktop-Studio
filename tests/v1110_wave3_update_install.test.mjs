// v1.1.10 Wave 3, update and setup: D4 (where the new version goes), U1 (nothing still runs when it starts) and U2 (which version is newer).
// The D4 tests compile the two real functions of installer.nsi into a silent stand-in that writes one text file. Every name, key and folder
// is a test-only one, so an installed Royal-Swarm Desktop Studio is never seen or changed. Without Tauri's NSIS they skip.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Orchestrator } from "../server/orchestrator.mjs";
import { buildRouterState } from "../server/router.mjs";
import { StateStore } from "../server/state_store.mjs";
import { createUpdateGate } from "../server/update_gate.mjs";
import { compareVersions } from "../server/updater.mjs";
import { findNsis } from "./nsis_harness.mjs";
import { tempDir } from "./temp_dirs.mjs";

const SCRIPT = fs.readFileSync(path.join(import.meta.dirname, "..", "src-tauri", "nsis", "installer.nsi"), "utf8").replace(/\r\n/g, "\n");
const nsisFunction = (name) => { const m = new RegExp(`^Function ${name}\\n[\\s\\S]*?^FunctionEnd\\n`, "m").exec(SCRIPT); assert.ok(m, `installer.nsi has ${name}`); return m[0]; };
const nsis = findNsis();

describe("D4: a silent update goes where the app is, or nowhere", { skip: !nsis && "needs the NSIS of the Tauri CLI", timeout: 120_000 }, () => {
  const id = `RsdsW3Dir${process.pid}`; const exe = `${id.toLowerCase()}-app`; let root; let setup; let n = 0;
  const reg = (...args) => spawnSync("reg.exe", args, { encoding: "utf8", timeout: 10_000, windowsHide: true });
  const put = (sub, name, value) => assert.equal(reg("add", `HKCU\\Software\\${id}\\${sub}`, ...(name ? ["/v", name] : ["/ve"]), "/t", "REG_SZ", "/d", value, "/f").status, 0);
  const wipe = () => reg("delete", `HKCU\\Software\\${id}`, "/f");
  before(() => {
    root = tempDir("rsds-w3-nsis-"); setup = path.join(root, "w3place.exe"); const file = path.join(root, "setup.nsi");
    fs.writeFileSync(file, `\uFEFFUnicode true
RequestExecutionLevel user
SilentInstall silent
!include LogicLib.nsh
!include FileFunc.nsh
!define PRODUCTNAME "${id}"
!define MAINBINARYNAME "${exe}"
!define MANUPRODUCTKEY "Software\\${id}\\Setup"
!define UNINSTKEY "Software\\${id}\\Uninstall"
Name "t"
OutFile "w3place.exe"
InstallDir "placeholder"
Var CmdLineInstallDir
Var PreviousInstallDir
Function .onInit
  \${If} $INSTDIR != "placeholder"
    StrCpy $CmdLineInstallDir $INSTDIR
  \${Else}
    StrCpy $INSTDIR "${path.join(root, "default")}"
  \${EndIf}
  Call RestorePreviousInstallLocation
FunctionEnd
${nsisFunction("ConfirmPreviousInstallDir")}${nsisFunction("RestorePreviousInstallLocation")}Section
  FileOpen $0 "$EXEDIR\\chosen.txt" w
  FileWriteUTF16LE $0 "$INSTDIR"
  FileClose $0
SectionEnd
`, "utf8");
    const r = spawnSync(nsis.exe, ["/V2", "/WX", file], { cwd: root, encoding: "utf8", timeout: 60_000, windowsHide: true }); assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  });
  after(wipe);
  /** An install folder: `parts` of ["uninstall.exe", the renamed exe]. */
  const folder = (name, parts = ["uninstall.exe"]) => { const d = path.join(root, name); fs.mkdirSync(d, { recursive: true }); for (const p of parts) fs.writeFileSync(path.join(d, p), ""); return d; };
  const run = (args) => { const out = path.join(root, "chosen.txt"); fs.rmSync(out, { force: true }); const r = spawnSync(setup, args, { cwd: root, timeout: 30_000, windowsHide: true, windowsVerbatimArguments: true }); return { code: r.status, dir: fs.existsSync(out) ? fs.readFileSync(out, "utf16le") : null }; };
  const HANDOFF = ["/S", "/UPDATE", "/HMDHANDOFF"]; const scene = (name) => `${++n} ${name}`; const none = { code: 2, dir: null };

  test("/D= wins, then the folder the setup remembered, then the Uninstall entry", () => {
    wipe(); const [cmd, key, entry] = [path.join(root, "from command line"), folder(scene("key")), folder(scene("entry with spaces"))];
    put("Uninstall", "DisplayName", id); put("Uninstall", "InstallLocation", `"${entry}"`); assert.deepEqual(run(HANDOFF), { code: 0, dir: entry }, "the quoted path of the entry");
    put("Setup", "", key); assert.deepEqual(run(HANDOFF), { code: 0, dir: key }); assert.deepEqual(run([...HANDOFF, `/D=${cmd}`]), { code: 0, dir: cmd });
    fs.rmSync(path.join(key, "uninstall.exe")); assert.deepEqual(run(HANDOFF), { code: 0, dir: entry }, "the app is no longer in the remembered folder");
    put("Uninstall", "InstallLocation", `${entry}\\`); assert.equal(run(HANDOFF).dir, entry, "a backslash at the end");
  });
  test("an entry of another program, a relative path and a missing folder are not believed", () => {
    wipe(); const other = folder(scene("other")); put("Uninstall", "DisplayName", "Some Other App"); put("Uninstall", "InstallLocation", other); assert.deepEqual(run(HANDOFF), none);
    put("Uninstall", "DisplayName", id); assert.equal(run(HANDOFF).dir, other); for (const bad of [path.basename(other), `C:${path.basename(other)}`, path.join(root, "gone"), " "]) { put("Uninstall", "InstallLocation", bad); assert.deepEqual(run(HANDOFF), none, bad); }
  });
  test("nothing known: the handoff ends with an error and writes nothing, unless the running app lies in the default folder", () => {
    wipe(); const def = path.join(root, "default"); assert.deepEqual(run(HANDOFF), none); assert.equal(fs.existsSync(def), false);
    folder("default"); assert.deepEqual(run(HANDOFF), none, "an app, but not the one that has just renamed itself"); folder("default", [`${exe}.exe.1234.old`]); assert.deepEqual(run(HANDOFF), { code: 0, dir: def }); fs.rmSync(def, { recursive: true });
  });
  test("a setup that a person starts still offers the folder of last time, or the default one", () => {
    wipe(); assert.deepEqual(run(["/S"]), { code: 0, dir: path.join(root, "default") }); const gone = path.join(root, "uninstalled before"); put("Setup", "", gone); assert.deepEqual(run(["/S"]), { code: 0, dir: gone }); assert.deepEqual(run(HANDOFF), none);
  });
});

test("D4: the shell passes no /D= of its own, and the template asks before it writes", () => {
  const rust = fs.readdirSync(path.join(import.meta.dirname, "..", "src-tauri", "src")).filter((f) => f.endsWith(".rs")).map((f) => fs.readFileSync(path.join(import.meta.dirname, "..", "src-tauri", "src", f), "utf8").replace(/\/\/.*$/gm, "")).join("\n"); assert.doesNotMatch(rust, /"\/D=/);
  const body = nsisFunction("RestorePreviousInstallLocation"); assert.ok(body.indexOf("$CmdLineInstallDir") < body.indexOf("${MANUPRODUCTKEY}") && body.indexOf("${MANUPRODUCTKEY}") < body.indexOf('"InstallLocation"') && body.indexOf('"InstallLocation"') < body.indexOf("SetErrorLevel 2"));
});

describe("U1: the installer starts only when everything it would kill is gone", () => {
  const PROVIDERS = { codex: { id: "codex", label: "Codex", tier: "flagship", runner: "codex", binPath: "fake", capabilities: ["code"], quotaGroup: "codex", defaultPrio: "burn", available: true } };
  const until = async (fn, what) => { for (const end = Date.now() + 5000; Date.now() < end; await new Promise((r) => setTimeout(r, 5))) if (fn()) return; throw new Error(`never happened: ${what}`); };
  /** A real store, orchestrator and gate, with a media job that is over only when the test says so. */
  function rig({ jobs = 1, stop = async () => {}, teardownMs = 5000, localImage = null, bees = 0 } = {}) {
    const dataDir = tempDir("rsds-w3-gate-"); const store = new StateStore({ dataDir, storage: "json", swarmStatePath: path.join(dataDir, "s.json") });
    const orch = new Orchestrator({ store, getRouterState: async () => buildRouterState({ providers: PROVIDERS, order: ["codex"], protocol: "normal", safety: store.getSafety() }), runners: { startRun: () => { throw new Error("no run here"); }, stopRun: async () => ({ ok: true }) }, launchStaggerMs: 0 });
    const s = { jobs, bees, stops: [], installs: 0, events: [], orch, store }; orch.jobRegistry = { activeCount: () => s.jobs, stopAll: (why) => { s.stops.push(why); return stop(s); } }; if (localImage) orch.localImage = localImage; orch.workingCount = () => s.bees;
    const installer = { preflight: () => ({ latest: "9.9.9" }), busy: () => false, progress: () => ({ stage: "downloading" }), cancel() {}, install() { s.installs++; s.jobsAtInstall = orch.updateTeardownCount(); return { stage: "downloading" }; } };
    s.gate = createUpdateGate({ orchestrator: orch, store, installer, emit: (v) => s.events.push(v), teardownMs }); return s;
  }
  test("a batch that needs a moment to stop is waited for", async () => {
    const s = rig(); const r = s.gate.request(); assert.equal(r.stage, "pending"); await new Promise((d) => setTimeout(d, 150)); assert.deepEqual([s.installs, s.stops, s.gate.view().phase], [0, ["update_hold"], "waiting"]);
    s.jobs = 0; await until(() => s.installs, "the install"); assert.equal(s.jobsAtInstall, 0); assert.equal(s.gate.view().phase, "installing");
  });
  test("a stop that has not answered yet counts as running, also when no job is listed any more", async () => {
    let done; const s = rig({ stop: () => new Promise((r) => { done = r; }) }); s.gate.request(); s.jobs = 0; await new Promise((d) => setTimeout(d, 150)); assert.equal(s.installs, 0); done(); await until(() => s.installs, "the install");
  });
  test("a local picture counts as well", async () => {
    let busy = 1; const s = rig({ jobs: 0, localImage: { running: () => busy, cancelAll: () => {} } }); assert.equal(s.gate.request().stage, "pending"); await new Promise((d) => setTimeout(d, 120)); assert.equal(s.installs, 0); busy = 0; await until(() => s.installs, "the install");
  });
  test("a stop that fails, or never ends, means no update: the reason is shown and new work may start again", async () => {
    for (const [opts, why] of [[{ stop: async () => { throw new Error("the render is stuck"); } }, /the render is stuck/], [{ stop: () => { throw new Error("at once"); } }, /at once/], [{ teardownMs: 120 }, /did not stop within/], [{ stop: () => new Promise(() => {}), jobs: 1, teardownMs: 120 }, /did not stop within/]]) {
      const s = rig(opts); s.gate.request(); await until(() => s.gate.view().phase === "idle", String(why)); assert.equal(s.installs, 0); assert.match(s.gate.view().error, why); assert.match(s.events.at(-1).error, why); assert.equal(s.orch.updateHold, null); assert.equal(s.store.peekUpdateResume(), null);
    }
  });
  test("Restart now waits too, and says 409 when a job does not stop", async () => {
    let s = rig({ bees: 1 }); s.gate.request(); const p = s.gate.restartNow(); await new Promise((d) => setTimeout(d, 120)); assert.equal(s.installs, 0); s.jobs = 0; await p; assert.deepEqual([s.installs, s.jobsAtInstall], [1, 0]);
    s = rig({ bees: 1, teardownMs: 100 }); s.gate.request(); await assert.rejects(s.gate.restartNow(), (e) => e.status === 409 && /did not stop/.test(e.message)); assert.equal(s.installs, 0);
  });
  test("Cancel ends the wait, and the late end of the job starts nothing", async () => {
    const s = rig(); s.gate.request(); await new Promise((d) => setTimeout(d, 60)); assert.equal(s.gate.cancel().phase, "idle"); assert.equal(s.gate.view().error, null); s.jobs = 0; await new Promise((d) => setTimeout(d, 150)); assert.deepEqual([s.installs, s.orch.updateHold], [0, null]);
    s.jobs = 1; s.gate.request(); s.jobs = 0; await until(() => s.installs, "a second try works"); assert.equal(s.installs, 1);
  });
  test("with nothing running the update starts at once, as before; workingCount() still counts only bees", () => {
    const s = rig({ jobs: 0 }); assert.equal(s.gate.request().stage, "downloading"); assert.equal(s.installs, 1);
    const orch = rig({ jobs: 3 }).orch; delete orch.workingCount; assert.deepEqual([orch.workingCount(), orch.updateTeardownCount()], [0, 3]);
  });
});

describe("U2: versions are compared as whole numbers of any length", () => {
  const order = ["1.0.0-2", "1.0.0-10", "1.0.0-9007199254740992", "1.0.0-9007199254740993", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0", "1.0.2", "1.0.10", "1.9007199254740992.0", "1.9007199254740993.0", "2.0.0"];
  test("every pair of a sorted list, both ways round", () => { for (const [i, a] of order.entries()) for (const [j, b] of order.entries()) assert.equal(Math.sign(compareVersions(a, b)), Math.sign(i - j), `${a} and ${b}`); });
  test("a v in front and build data change nothing", () => { assert.equal(Math.sign(compareVersions("v1.1.10", "1.1.9")), 1); assert.equal(Math.sign(compareVersions("1.1.10+a", "1.1.10+b")), 0); });
});
