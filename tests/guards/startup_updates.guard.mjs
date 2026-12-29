// Mechanism: Startup & Updates — hidden launch, silent updates, safe installers, bounded reveal
// (docs/DESIGN_RULES.md STU-01..STU-05).
import { blockAfter, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "startup_updates",
  mechanism: "Startup & Updates",
  rules: [
    "startup_updates:server-spawn-hidden",
    "startup_updates:installer-silent",
    "startup_updates:installer-no-recursive-delete",
    "startup_updates:reveal-gate-bounded",
    "startup_updates:old-app-replaced",
  ],
};

const LIB = "src-tauri/src/lib.rs";
const fnBody = (code, name) => { const i = code.search(new RegExp(`\\bfn ${name}\\b`)); return i < 0 ? "" : blockAfter(code, i); };
/** NSIS source without `;` / `#` comment lines. */
const nsisCode = (s) => String(s).split(/\r?\n/).filter((l) => !/^\s*[;#]/.test(l)).join("\n");

export async function run(ctx) {
  const lib = ctx.rust(LIB) || "";
  const out = [];

  const srv = [];
  if (!/const CREATE_NO_WINDOW: u32 = 0x0800_0000;/.test(lib)) srv.push(`${LIB}: CREATE_NO_WINDOW constant missing`);
  const spawns = [...lib.matchAll(/Command::new\(\s*node\s*\)/g)];
  if (!spawns.length) srv.push(`${LIB}: backend server spawn (Command::new(node)) not found`);
  for (const m of spawns) if (!/\.creation_flags\(\s*CREATE_NO_WINDOW\s*\)/.test(lib.slice(m.index, m.index + 1500))) srv.push(`${LIB}:${lib.slice(0, m.index).split("\n").length}: server spawn without CREATE_NO_WINDOW`);
  out.push(verdict("startup_updates:server-spawn-hidden", srv));

  const inst = [];
  const run = fnBody(lib, "run_installer_silently");
  if (!run) inst.push(`${LIB}: fn run_installer_silently missing`);
  else {
    if (!/"\/S"/.test(run)) inst.push(`${LIB}: the update installer must run with /S`);
    if (!/\.creation_flags\(\s*CREATE_NO_WINDOW\s*\)/.test(run)) inst.push(`${LIB}: the update installer must run with CREATE_NO_WINDOW`);
    if (!/INSTALL_TIMEOUT/.test(run)) inst.push(`${LIB}: the update installer wait must be bounded by INSTALL_TIMEOUT`);
  }
  if (!/\.envs\(\s*handoff::HANDOFF_ARGS_ENV\.map\(\|name\| \(name, webview_args\(\)\)\)\s*\)/.test(fnBody(lib, "handoff_to_new_version"))) inst.push(`${LIB}: handoff_to_new_version must pass webview_args() through HANDOFF_ARGS_ENV`);
  out.push(verdict("startup_updates:installer-silent", inst));

  const nsis = ctx.list({ under: "src-tauri/nsis", ext: [".nsh", ".nsi"] });
  const del = [];
  if (!nsis.length) del.push("src-tauri/nsis: no installer scripts found");
  for (const { rel, text } of nsis) {
    const c = nsisCode(text);
    if (/\bRMDir\s+(?:\/REBOOTOK\s+)?\/r\b/i.test(c)) del.push(`${rel}: recursive RMDir /r`);
    if (/\bDelete\s+[^\n]*\*/i.test(c)) del.push(`${rel}: wildcard Delete`);
    for (const line of c.split("\n").filter((l) => /RoyalSwarmDesktop|\$APPDATA[^\n]*Hivemind|HivemindDesktop\\/i.test(l))) {
      if (/\b(RMDir|Delete|DeleteRegKey)\b/i.test(line)) del.push(`${rel}: deletes the user's data: ${line.trim().slice(0, 100)}`);
    }
  }
  out.push(verdict("startup_updates:installer-no-recursive-delete", del, `${nsis.length} NSIS scripts clean`));

  // STU-05 (v1.0.0): the setup replaces the older app and opens the new one
  const HK = "src-tauri/nsis/hooks.nsh"; const hooks = nsisCode(ctx.text(HK) || "");
  const macro = (name) => new RegExp(`!macro ${name}\\b([\\s\\S]*?)\\n!macroend`).exec(hooks)?.[1] || "";
  const retire = macro("HMD_RETIRE_OLD_APP"); const post = macro("NSIS_HOOK_POSTINSTALL"); const stop = macro("HMD_STOP_OLD_APP");
  const at = (s) => retire.indexOf(s); const old = [];
  if (!/HMD_OLD_PRODUCT "Hivemind Desktop"/.test(hooks) || !/HMD_OLD_EXE "hivemind-desktop\.exe"/.test(hooks) || !/HMD_OLD_RUN_VALUE "HivemindDesktop"/.test(hooks)) old.push(`${HK}: the names of the older app are missing`);
  if (!/ReadRegStr \$R1 HKCU "\$\{HMD_UNINSTALL_KEY\}\\\$\{HMD_OLD_PRODUCT\}" "InstallLocation"/.test(retire)) old.push(`${HK}: its folder must come from its Uninstall entry`);
  if (!/KillProcessCurrentUser "\$\{HMD_OLD_EXE\}"/.test(stop) || at("HMD_STOP_OLD_APP ${STOPPED}") < 0 || at("${If} ${STOPPED} = 1") < at("HMD_STOP_OLD_APP ${STOPPED}") || ["WriteRegStr", "DeleteReg", "  Delete ", "ExecWait"].some((x) => at("${If} ${STOPPED} = 1") > at(x))) old.push(`${HK}: the older app must be stopped before anything of it changes`);
  if (!/ExecWait [^\n]+ \$R3\s+\$\{If\} \$\{Errors\}\s+\$\{OrIf\} \$R3 <> 0\s+StrCpy \$R5 0/.test(retire) || !/\$\{If\} \$R5 = 1\s+Delete "\$R1\\uninstall\.exe"/.test(retire) || !/\$\{If\} \$R2 = 1\s+Delete [\s\S]*?\$\{If\} \$R5 = 1\s+DeleteRegKey HKCU/.test(retire) || (retire.match(/Delete "\$R1\\uninstall\.exe"/g) || []).length !== 1) old.push(`${HK}: after a failed uninstall its uninstaller and registry entry must stay`);
  const loop = retire.indexOf("${Do}\n", at("ExecWait"));
  if (loop < 0 || at('FindFirst $R2 $R3 "$R1\\${HMD_OLD_EXE}.*.old"') < loop || at('Delete "$R1\\${HMD_OLD_EXE}.old"') < loop || at("Call HmdDirHasContent") < loop) old.push(`${HK}: exes renamed aside must be tried again, and a folder with other files must not be waited for`);
  if (!/HMD_DIR_OF_UNINSTALLER \$R1 \$R2/.test(retire) || at("HMD_DIR_OF_UNINSTALLER") > at('"$LOCALAPPDATA')) old.push(`${HK}: without InstallLocation the folder must come from UninstallString`);
  if (/HMDHANDOFF/.test(retire + post + stop)) old.push(`${HK}: the older start screen must be stopped too (no exception for /HMDHANDOFF)`);
  const value = /const VALUE_NAME: &str = "([^"]+)";/.exec(lib)?.[1];
  if (!value || !hooks.includes(`!define HMD_RUN_VALUE "${value}"`) || at('"${HMD_RUN_VALUE}"') < 0 || at('ReadRegStr $R3 HKCU "${HMD_RUN_KEY}" "${HMD_OLD_RUN_VALUE}"') > at("ExecWait")) old.push(`${HK}: Start with Windows must be read before the uninstaller runs and written under the value of the shell`);
  if (!/\$\{If\} \$R1 != \$INSTDIR\s+\$\{AndIf\} \$\{FileExists\} "\$R1\\uninstall\.exe"\s+StrCpy \$R3 1\s+ClearErrors\s+ExecWait '"\$R1\\uninstall\.exe" \/S _\?=\$R1' \$R3/.test(retire) || (hooks.match(/\b(?:ExecWait|ExecShell|ExecShellWait|nsExec|ExecDos|Exec)\b/g) || []).length !== 1) old.push(`${HK}: only the older app's own uninstaller may run, silently, and never in the folder of this app`);
  if (!/\$\{If\} \$R0 = 1\s+\$\{AndIf\} \$R4 = 1\s/.test(post) || !/HMD_RETIRE_OLD_APP \$R0 \$R4/.test(post) || !/\$\{If\} \$\{Silent\}/.test(post) || !/"\/NORUN"/.test(post) || !/RunAsUser "\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe"/.test(post) || post.indexOf("HMD_RETIRE_OLD_APP") > post.indexOf("RunAsUser")) old.push(`${HK}: a silent install that replaced the older app must open the new one, and only when the older one was stopped`);
  out.push(verdict("startup_updates:old-app-replaced", old));

  const gate = ctx.text("web/reveal_gate.js") || "";
  const rg = [];
  if (!gate) rg.push("web/reveal_gate.js: missing");
  else {
    if (!/Promise\.allSettled\(/.test(gate)) rg.push("web/reveal_gate.js: panels must be awaited with Promise.allSettled (one failure never aborts launch)");
    if (!/Promise\.race\(/.test(gate) || !/deadline/i.test(gate)) rg.push("web/reveal_gate.js: the gate must race a hard deadline (launch never hangs)");
  }
  out.push(verdict("startup_updates:reveal-gate-bounded", rg));
  return out;
}
