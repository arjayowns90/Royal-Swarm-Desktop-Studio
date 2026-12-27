// v1.0.0 (STU-05): runs the real macros of src-tauri/nsis/hooks.nsh in small throwaway installers. Every name, registry key
// and folder is a test-only one, so an installed Hivemind Desktop or Royal-Swarm Desktop Studio is never seen or changed.
// Needs the NSIS that the Tauri CLI downloads for a release build; without it findNsis() is null and the tests skip.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const ROOT = path.join(import.meta.dirname, "..");
const HOOKS = path.join(ROOT, "src-tauri", "nsis", "hooks.nsh");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findNsis(env = process.env) {
  if (process.platform !== "win32" || !env.LOCALAPPDATA) return null;
  const base = path.join(env.LOCALAPPDATA, "tauri");
  const exe = path.join(base, "NSIS", "makensis.exe");
  let plugins = [path.join(base, "NSIS", "Plugins", "x86-unicode", "additional")];
  try { plugins = [...fs.readdirSync(path.join(base, "NSIS-plugins")).map((n) => path.join(base, "NSIS-plugins", n, "Plugins", "x86-unicode")), ...plugins]; } catch { /* an older CLI */ }
  const plugin = plugins.find((d) => fs.existsSync(path.join(d, "nsis_tauri_utils.dll")));
  return fs.existsSync(exe) && plugin ? { exe, plugin } : null;
}

/** Build the stand-ins once: an older app with its own setup, and a new setup that runs the real hook. */
export function buildHarness(nsis, root) {
  const id = `RsdsHookTest${process.pid}`;
  const key = `Software\\${id}`;
  const names = { product: `${id} Old`, oldExe: `${id.toLowerCase()}-old.exe`, newExe: `${id.toLowerCase()}-new.exe`, key };
  const desktop = path.join(root, "desktop");
  const programs = path.join(root, "programs");
  const build = path.join(root, "build");
  for (const d of [desktop, programs, build]) fs.mkdirSync(d, { recursive: true });
  const make = (name, text) => {
    const file = path.join(build, name);
    fs.writeFileSync(file, `\uFEFFUnicode true\nRequestExecutionLevel user\nSilentInstall silent\n${text}`, "utf8");
    const r = spawnSync(nsis.exe, ["/V2", file], { cwd: build, encoding: "utf8", timeout: 60_000, windowsHide: true });
    if (r.status !== 0) throw new Error(`makensis ${name}: ${r.stdout}${r.stderr}`);
  };
  fs.copyFileSync(path.join(process.env.SystemRoot || "C:\\Windows", "System32", "PING.EXE"), path.join(build, names.oldExe)); // any program that runs for a while and can be renamed meanwhile
  make("new_app.nsi", `Name "b"\nOutFile "${names.newExe}"\nSection\nFileOpen $0 "$EXEDIR\\started.txt" w\nFileClose $0\nSectionEnd\n`);
  const defines = `!define HMD_OLD_PRODUCT "${names.product}"\n!define HMD_OLD_EXE "${names.oldExe}"\n!define HMD_OLD_SETUP_KEY "${key}\\Setup"\n!define HMD_OLD_RUN_VALUE "OldRun"\n`
    + `!define HMD_RUN_KEY "${key}\\Run"\n!define HMD_UNINSTALL_KEY "${key}\\Uninstall"\n!define HMD_DESKTOP_DIR "${desktop}"\n!define HMD_PROGRAMS_DIR "${programs}"\n`;
  make("old_setup.nsi", `${defines}Name "o"\nOutFile "old_setup.exe"
Section
  SetOutPath "$INSTDIR\\server"
  FileOpen $0 "$INSTDIR\\server\\index.mjs" w
  FileClose $0
  SetOutPath "$INSTDIR\\web"
  FileOpen $0 "$INSTDIR\\web\\browser_tab_groups.js" w ; from an earlier version: its uninstaller does not know it
  FileClose $0
  SetOutPath "$INSTDIR"
  File "${names.oldExe}"
  WriteUninstaller "$INSTDIR\\uninstall.exe"
  CreateShortcut "\${HMD_DESKTOP_DIR}\\\${HMD_OLD_PRODUCT}.lnk" "$INSTDIR\\\${HMD_OLD_EXE}"
  CreateShortcut "\${HMD_PROGRAMS_DIR}\\\${HMD_OLD_PRODUCT}.lnk" "$INSTDIR\\\${HMD_OLD_EXE}"
  WriteRegStr HKCU "\${HMD_UNINSTALL_KEY}\\\${HMD_OLD_PRODUCT}" "InstallLocation" "$\\"$INSTDIR$\\""
  WriteRegStr HKCU "\${HMD_UNINSTALL_KEY}\\\${HMD_OLD_PRODUCT}" "UninstallString" "$\\"$INSTDIR\\uninstall.exe$\\""
  WriteRegStr HKCU "\${HMD_OLD_SETUP_KEY}\\\${HMD_OLD_PRODUCT}" "" "$INSTDIR"
SectionEnd
Section Uninstall
  IfFileExists "$INSTDIR\\fail.txt" 0 +3
  SetErrorLevel 5
  Quit
  Delete "$INSTDIR\\server\\index.mjs"
  RMDir "$INSTDIR\\server"
  Delete "$INSTDIR\\\${HMD_OLD_EXE}"
  RMDir "$INSTDIR\\web"
  Delete "$INSTDIR\\uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegValue HKCU "\${HMD_RUN_KEY}" "\${HMD_OLD_RUN_VALUE}"
SectionEnd
`);
  // the second one runs the same hooks, but its kill does nothing: an older app that cannot be stopped
  const noKill = path.join(build, "hooks_nokill.nsh"); const real = fs.readFileSync(HOOKS, "utf8");
  if (!real.includes("::KillProcessCurrentUser")) throw new Error("hooks.nsh no longer stops the older app");
  fs.writeFileSync(noKill, real.replaceAll("::KillProcessCurrentUser", "::FindProcessCurrentUser"), "utf8");
  for (const [out, hooks] of [["new_setup", HOOKS], ["new_setup_nokill", noKill]]) make(`${out}.nsi`, `!addplugindir "${nsis.plugin}"\n!include MUI2.nsh\n!include FileFunc.nsh\n!include LogicLib.nsh\n${defines}!define INSTALLMODE "currentUser"\n!define MAINBINARYNAME "${names.newExe.replace(/\.exe$/, "")}"
!include "${hooks}"\nName "n"\nOutFile "${out}.exe"\nVar PassiveMode\n!insertmacro HMD_DIR_CONTENT_FN
Section
  SetOutPath "$INSTDIR"
  File "${names.newExe}"
  !insertmacro NSIS_HOOK_POSTINSTALL
SectionEnd
`);

  const run = (exe, args) => spawnSync(path.join(build, exe), args, { cwd: build, timeout: 60_000, windowsHide: true, windowsVerbatimArguments: true });
  const reg = (...args) => spawnSync("reg.exe", args, { encoding: "utf8", timeout: 10_000, windowsHide: true });
  const running = () => spawnSync("tasklist.exe", ["/FI", `IMAGENAME eq ${names.oldExe}`, "/NH"], { encoding: "utf8", timeout: 20_000, windowsHide: true }).stdout.toLowerCase().includes(names.oldExe);
  return {
    names, desktop, programs, running,
    installOld: (dir) => run("old_setup.exe", ["/S", `/D=${dir}`]),
    installNew: (dir, args = ["/S"], { kill = true } = {}) => run(kill ? "new_setup.exe" : "new_setup_nokill.exe", [...args, `/D=${dir}`]),
    /** Keeps a program file locked for about `seconds` by running it. */
    hold: (file, seconds) => spawn(file, ["-n", String(seconds + 1), "127.0.0.1"], { stdio: "ignore", windowsHide: true }).unref(),
    dropLocation: () => reg("delete", `HKCU\\${key}\\Uninstall\\${names.product}`, "/v", "InstallLocation", "/f"),
    dropSetupKey: () => reg("delete", `HKCU\\${key}\\Setup`, "/f"),
    setUninstallString: (value) => reg("add", `HKCU\\${key}\\Uninstall\\${names.product}`, "/v", "UninstallString", "/t", "REG_SZ", "/d", value, "/f"),
    startOld: async (dir) => {
      const child = spawn(path.join(dir, names.oldExe), ["-n", "60", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
      child.unref();
      await sleep(600);
      return child;
    },
    /** Did the new app start within `ms`? */
    started: async (dir, ms = 5000) => {
      for (const until = Date.now() + ms; Date.now() < until; await sleep(100)) if (fs.existsSync(path.join(dir, "started.txt"))) return true;
      return false;
    },
    setRun: (name, value) => reg("add", `HKCU\\${key}\\Run`, "/v", name, "/t", "REG_SZ", "/d", value, "/f"),
    getRun: (name) => /REG_SZ\s+(.*?)\s*$/m.exec(reg("query", `HKCU\\${key}\\Run`, "/v", name).stdout)?.[1] ?? null,
    hasKey: (sub) => reg("query", `HKCU\\${key}\\${sub}`).status === 0,
    reset: () => {
      spawnSync("taskkill.exe", ["/F", "/IM", names.oldExe], { timeout: 10_000, windowsHide: true, stdio: "ignore" });
      reg("delete", `HKCU\\${key}`, "/f");
    },
  };
}
