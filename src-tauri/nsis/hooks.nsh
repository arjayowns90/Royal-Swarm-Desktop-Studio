; Royal-Swarm Desktop Studio - NSIS installer hooks (wired via bundle.windows.nsis.installerHooks in tauri.conf.json).
;
; Adds two wizard pages right before the Finish page: "Select Installed AI CLIs" and (v1.2.3) "Import Chats from Other
; CLIs". Installed CLIs are detected with
; read-only checks only (IfFileExists / SearchPath / FindFirst, plus v1.2.3 EnumRegKey / ReadRegStr over the Windows
; Uninstall keys and the MSIX/AppX package repository: zero child processes, zero console windows) and pre-checked.
; On Next the choice is written to %APPDATA%\RoyalSwarmDesktop\installer_preset.json (the app's data folder, see
; defaultDataDir() in server/state_store.mjs). The CLI page stores CLI ids only - never user names - and the file is applied
; once on first launch (then marked "applied": true).
; v1.2.3: the chat page adds the chat folders the user confirmed (or browsed to) as "chatImport"; those are the only
; paths ever written. v1.2.8: those folders also seed the app's read-only Live Folder Sync (managed later in Settings). The JSON is written as UTF-16LE with a BOM so non-ASCII folder names survive intact, and every
; path goes through HmdJsonEscape (backslash -> \\, quote -> \") so Windows paths always produce valid JSON.
;
; Pure ASCII on purpose (no charset ambiguity in makensis). Standard headers are guarded so re-including them after
; Tauri's installer.nsi (which already pulls in LogicLib via x64.nsh) never produces duplicate-include warnings.

!ifndef LOGICLIB
  !include LogicLib.nsh
!endif
!ifndef NSDIALOGS_INCLUDED
  !include nsDialogs.nsh
!endif

; ---- helpers (macro definitions only; nothing is emitted until they are inserted) ----

; OUT = 1 when FILE exists.
!macro HMD_DETECT_FILE OUT FILE
  ${If} ${FileExists} "${FILE}"
    StrCpy ${OUT} 1
  ${EndIf}
!macroend

; OUT = 1 when EXE is found on PATH (SearchPath sets the error flag when it is not).
!macro HMD_DETECT_PATH OUT EXE
  ClearErrors
  SearchPath $R9 "${EXE}"
  ${IfNot} ${Errors}
    StrCpy ${OUT} 1
  ${EndIf}
!macroend

; One checkbox; detected CLIs are pre-checked and tagged "(detected)".
!macro HMD_CHECKBOX VAR DET X Y W LABEL
  ${If} ${DET} == 1
    ${NSD_CreateCheckbox} ${X} ${Y} ${W} 12u "${LABEL} (detected)"
    Pop ${VAR}
    ${NSD_Check} ${VAR}
  ${Else}
    ${NSD_CreateCheckbox} ${X} ${Y} ${W} 12u "${LABEL}"
    Pop ${VAR}
  ${EndIf}
!macroend

; Append "ID" to the JSON array body in VAR_JSON when CB is checked (comma only between items).
!macro HMD_APPEND_JSON VAR_JSON CB ID
  ${NSD_GetState} ${CB} $R0
  ${If} $R0 == ${BST_CHECKED}
    ${If} ${VAR_JSON} != ""
      StrCpy ${VAR_JSON} "${VAR_JSON},"
    ${EndIf}
    StrCpy ${VAR_JSON} '${VAR_JSON}"${ID}"'
  ${EndIf}
!macroend

; Append "ID" to the JSON array body in $HmdJson when VAR is checked (comma only between items).
!macro HMD_APPEND_CLI VAR ID
  !insertmacro HMD_APPEND_JSON $HmdJson ${VAR} "${ID}"
!macroend

; OUT = 1 when the folder DIR exists (read-only IfFileExists on DIR\*.*).
!macro HMD_DETECT_DIR OUT DIR
  StrCpy ${OUT} 0
  ${If} ${FileExists} "${DIR}\*.*"
    StrCpy ${OUT} 1
  ${EndIf}
!macroend

; One "Import Chats" row: checkbox + status label + Browse... button, then the editable folder path underneath.
; Detected folders are pre-checked and pre-filled; otherwise the status says "Failed to locate your files".
!macro HMD_IMPORT_ROW CB ST BT TX DET DIR Y TY LABEL ONBROWSE
  ${NSD_CreateCheckbox} 0 ${Y} 112u 12u "${LABEL}"
  Pop ${CB}
  ${NSD_CreateLabel} 116u ${Y} 120u 12u ""
  Pop ${ST}
  ${NSD_CreateBrowseButton} 240u ${Y} 60u 13u "Browse..."
  Pop ${BT}
  ${NSD_OnClick} ${BT} ${ONBROWSE}
  ${If} ${DET} == 1
    ${NSD_CreateText} 0 ${TY} 100% 12u "${DIR}"
    Pop ${TX}
    ${NSD_Check} ${CB}
    ${NSD_SetText} ${ST} "Found - ready to sync"
  ${Else}
    ${NSD_CreateText} 0 ${TY} 100% 12u ""
    Pop ${TX}
    ${NSD_SetText} ${ST} "Failed to locate your files"
  ${EndIf}
!macroend

; Browse... handler: folder picker fills the text box, ticks the checkbox and updates the status label.
!macro HMD_IMPORT_BROWSE_FN NAME CB ST TX LABEL
  Function ${NAME}
    Exch $R0
    Push $R1
    ${NSD_GetText} ${TX} $R1
    nsDialogs::SelectFolderDialog "Select the ${LABEL} chats folder" "$R1"
    Pop $R1
    ${If} $R1 != error
    ${AndIf} $R1 != ""
      ${NSD_SetText} ${TX} $R1
      ${NSD_Check} ${CB}
      ${NSD_SetText} ${ST} "Folder selected - ready to import"
    ${EndIf}
    Pop $R1
    Pop $R0
  FunctionEnd
!macroend

; Leave handler for one row: OUT = the folder when ticked and it exists, else "".
!macro HMD_IMPORT_READ OUT CB TX
  StrCpy ${OUT} ""
  ${NSD_GetState} ${CB} $R0
  ${If} $R0 == ${BST_CHECKED}
    ${NSD_GetText} ${TX} $R1
    ${If} $R1 != ""
    ${AndIf} ${FileExists} "$R1\*.*"
      StrCpy ${OUT} $R1
    ${EndIf}
  ${EndIf}
!macroend

; Upper bound on registry subkeys enumerated per hive/key, so the scan always finishes in milliseconds.
!ifndef HMD_REG_MAX_KEYS
  !define HMD_REG_MAX_KEYS 2000
!endif

; OUT = 1 when the folder DIR exists AND holds at least one entry (empty leftover folders never count).
!macro HMD_DETECT_CONTENT OUT DIR
  Push "${DIR}"
  Call HmdDirHasContent
  Pop $R9
  ${If} $R9 == 1
    StrCpy ${OUT} 1
  ${EndIf}
!macroend

; OUT = 1 when HAYSTACK contains NEEDLE (case-insensitive). Skipped once OUT is already 1. Clobbers $R8.
!macro HMD_MATCH OUT HAYSTACK NEEDLE
  ${If} ${OUT} != 1
    Push "${HAYSTACK}"
    Push "${NEEDLE}"
    Call HmdContains
    Pop $R8
    ${If} $R8 == 1
      StrCpy ${OUT} 1
    ${EndIf}
  ${EndIf}
!macroend

; Read-only walk of one Uninstall key (ROOT must be HKCU / HKLM): EnumRegKey + ReadRegStr "DisplayName", bounded by
; HMD_REG_MAX_KEYS. Each DisplayName is matched by HmdMatchUninstallName. Clobbers $R5 - $R8.
!macro HMD_SCAN_UNINSTALL ROOT KEY
  StrCpy $R5 0
  ${Do}
    ClearErrors
    EnumRegKey $R6 ${ROOT} "${KEY}" $R5
    ${If} ${Errors}
    ${OrIf} $R6 == ""
      ${Break}
    ${EndIf}
    ReadRegStr $R7 ${ROOT} "${KEY}\$R6" "DisplayName"
    ${If} $R7 != ""
      Call HmdMatchUninstallName
    ${EndIf}
    IntOp $R5 $R5 + 1
  ${LoopWhile} $R5 < ${HMD_REG_MAX_KEYS}
!macroend

; $APPDATA / $LOCALAPPDATA must point at the installing user's profile, whatever the install mode.
!macro HMD_USER_CONTEXT
  !if "${INSTALLMODE}" == "perMachine"
    SetShellVarContext current
  !else if "${INSTALLMODE}" == "both"
    SetShellVarContext current
  !endif
!macroend
!macro HMD_RESTORE_CONTEXT
  !if "${INSTALLMODE}" == "perMachine"
    SetShellVarContext all
  !else if "${INSTALLMODE}" == "both"
    ${If} $MultiUser.InstallMode == "AllUsers"
      SetShellVarContext all
    ${EndIf}
  !endif
!macroend

; A function of its own macro, so that tests/nsis_harness.mjs can use it without the pages.
!macro HMD_DIR_CONTENT_FN
  ; Usage: Push dir / Call HmdDirHasContent / Pop $out. 1 when dir has any entry besides "." and "..".
  Function HmdDirHasContent
    Exch $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    StrCpy $R2 0
    StrCpy $R4 0
    ClearErrors
    FindFirst $R1 $R3 "$R0\*.*"
    ${IfNot} ${Errors}
      ${DoWhile} $R3 != ""
        ${If} $R3 != "."
        ${AndIf} $R3 != ".."
          StrCpy $R2 1
          ${Break}
        ${EndIf}
        IntOp $R4 $R4 + 1
        ${If} $R4 > 4
          ${Break}
        ${EndIf}
        FindNext $R1 $R3
      ${Loop}
      FindClose $R1
    ${EndIf}
    StrCpy $R0 $R2
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd
!macroend

; ---- the page itself: inserted right before the Finish page (after Tauri declares $PassiveMode / $UpdateMode) ----
!macro NSIS_HOOK_PREFINISHPAGE
  Page custom CliSelectPageCreate CliSelectPageLeave
  Page custom ChatImportPageCreate ChatImportPageLeave
  Page custom BrowserImportPageCreate BrowserImportPageLeave

  Var HmdDialog
  Var HmdJson
  Var HmdLocal
  Var HmdDetAgy
  Var HmdDetClaude
  Var HmdDetCodex
  Var HmdDetQwen
  Var HmdDetCopilot
  Var HmdDetAider
  Var HmdDetOpencode
  Var HmdDetLocal
  Var HmdCbAgy
  Var HmdCbClaude
  Var HmdCbCodex
  Var HmdCbQwen
  Var HmdCbCopilot
  Var HmdCbAider
  Var HmdCbOpencode
  Var HmdCbLocal
  ; v1.2.3 "Import Chats from Other CLIs" page
  Var HmdImpDialog
  Var HmdImpDetClaude
  Var HmdImpDetCodex
  Var HmdImpDetAgy
  Var HmdImpCbClaude
  Var HmdImpCbCodex
  Var HmdImpCbAgy
  Var HmdImpStClaude
  Var HmdImpStCodex
  Var HmdImpStAgy
  Var HmdImpBtClaude
  Var HmdImpBtCodex
  Var HmdImpBtAgy
  Var HmdImpTxClaude
  Var HmdImpTxCodex
  Var HmdImpTxAgy
  Var HmdImpPathClaude
  Var HmdImpPathCodex
  Var HmdImpPathAgy
  ; v1.3.16 "Import Browser Data" page (pre-selected detected desktop browsers)
  Var HmdBrDialog
  Var HmdBrJson
  Var HmdBrBm
  Var HmdBrHist
  Var HmdBrDetChrome
  Var HmdBrDetEdge
  Var HmdBrDetOperaGx
  Var HmdBrDetOpera
  Var HmdBrDetBrave
  Var HmdBrDetVivaldi
  Var HmdBrDetFirefox
  Var HmdBrCbChrome
  Var HmdBrCbEdge
  Var HmdBrCbOperaGx
  Var HmdBrCbOpera
  Var HmdBrCbBrave
  Var HmdBrCbVivaldi
  Var HmdBrCbFirefox
  Var HmdBrCbBm
  Var HmdBrCbHist

  ; Pure-NSIS JSON string escape. Usage: Push "text" / Call HmdJsonEscape / Pop $out.
  ; Backslash becomes two backslashes, a double quote becomes backslash + quote; everything else is copied as is.
  Function HmdJsonEscape
    Exch $R0
    Push $R1
    Push $R2
    Push $R3
    StrCpy $R1 ""
    StrCpy $R3 0
    ${Do}
      StrCpy $R2 $R0 1 $R3
      ${If} $R2 == ""
        ${Break}
      ${EndIf}
      ${If} $R2 == "\"
        StrCpy $R1 "$R1\\"
      ${ElseIf} $R2 == '"'
        StrCpy $R1 '$R1\"'
      ${Else}
        StrCpy $R1 "$R1$R2"
      ${EndIf}
      IntOp $R3 $R3 + 1
    ${Loop}
    StrCpy $R0 $R1
    Pop $R3
    Pop $R2
    Pop $R1
    Exch $R0
  FunctionEnd

  ; Writes installer_preset.json from the NSIS vars (CLI page + chat page). Called by BOTH Leave handlers, so the CLI
  ; choice is saved even if the wizard is closed on the chat page. A failed write is skipped silently.
  Function HmdWritePreset
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    Push $R6
    ; v1.2.3: "upgrade":true tells the app to keep the user's routing priorities / order / dismissed bar and only
    ; apply the chat-import folders (fresh installs write false and get the full CLI preset).
    StrCpy $R6 "false"
    !ifdef HMD_INPLACE_UPGRADE
      ${If} $HmdInPlaceUpgrade = 1
        StrCpy $R6 "true"
      ${EndIf}
    !endif
    Push $HmdImpPathClaude
    Call HmdJsonEscape
    Pop $R3
    Push $HmdImpPathCodex
    Call HmdJsonEscape
    Pop $R4
    Push $HmdImpPathAgy
    Call HmdJsonEscape
    Pop $R5
    ${If} $HmdLocal != "true"
      StrCpy $HmdLocal "false"
    ${EndIf}
    ${If} $HmdBrBm != "false"
      StrCpy $HmdBrBm "true"
    ${EndIf}
    ${If} $HmdBrHist != "false"
      StrCpy $HmdBrHist "true"
    ${EndIf}
    !insertmacro HMD_USER_CONTEXT
    CreateDirectory "$APPDATA\RoyalSwarmDesktop"
    ClearErrors
    FileOpen $R2 "$APPDATA\RoyalSwarmDesktop\installer_preset.json" w
    ${IfNot} ${Errors}
      FileWriteWord $R2 0xFEFF
      FileWriteUTF16LE $R2 '{"version":1,"applied":false,"upgrade":$R6,"selectedClis":[$HmdJson],"localModels":$HmdLocal,"chatImport":{"claude":"$R3","codex":"$R4","antigravity":"$R5"},"browserImport":{"browsers":[$HmdBrJson],"bookmarks":$HmdBrBm,"history":$HmdBrHist}}$\r$\n'
      FileClose $R2
    ${EndIf}
    !insertmacro HMD_RESTORE_CONTEXT
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
  FunctionEnd

  ; Case-insensitive substring test (StrCmp ignores case). Usage: Push haystack / Push needle / Call HmdContains /
  ; Pop $out (1 or 0). Bounded by the haystack length; registers are restored.
  Function HmdContains
    Exch $R1
    Exch
    Exch $R0
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    Push $R6
    StrCpy $R5 0
    StrLen $R2 $R1
    StrLen $R3 $R0
    IntOp $R3 $R3 - $R2
    ${If} $R2 > 0
      StrCpy $R4 0
      ${While} $R4 <= $R3
        StrCpy $R6 $R0 $R2 $R4
        ${If} $R6 == $R1
          StrCpy $R5 1
          ${Break}
        ${EndIf}
        IntOp $R4 $R4 + 1
      ${EndWhile}
    ${EndIf}
    StrCpy $R0 $R5
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Exch $R0
    Exch
    Pop $R1
  FunctionEnd

  !insertmacro HMD_DIR_CONTENT_FN

  ; Matches one Uninstall DisplayName (in $R7) against the known CLI / local-model names.
  Function HmdMatchUninstallName
    !insertmacro HMD_MATCH $HmdDetClaude "$R7" "Claude"
    !insertmacro HMD_MATCH $HmdDetCodex "$R7" "Codex"
    !insertmacro HMD_MATCH $HmdDetQwen "$R7" "Qwen"
    !insertmacro HMD_MATCH $HmdDetAgy "$R7" "Antigravity"
    !insertmacro HMD_MATCH $HmdDetCopilot "$R7" "Copilot"
    !insertmacro HMD_MATCH $HmdDetAider "$R7" "Aider"
    !insertmacro HMD_MATCH $HmdDetOpencode "$R7" "OpenCode"
    !insertmacro HMD_MATCH $HmdDetLocal "$R7" "Ollama"
    !insertmacro HMD_MATCH $HmdDetLocal "$R7" "LM Studio"
  FunctionEnd

  ; v1.2.3: read-only registry detection for CLIs installed by desktop installers (any drive) or as MSIX / Store
  ; packages. Only EnumRegKey / ReadRegStr - nothing is written, no child process is started. Every loop is bounded.
  Function HmdDetectFromRegistry
    Push $R5
    Push $R6
    Push $R7
    Push $R8
    ; 64-bit view so HKLM\Software is not redirected; the 32-bit apps are read from WOW6432Node explicitly.
    SetRegView 64
    !insertmacro HMD_SCAN_UNINSTALL HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall"
    !insertmacro HMD_SCAN_UNINSTALL HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall"
    !insertmacro HMD_SCAN_UNINSTALL HKLM "Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall"
    ; MSIX / AppX packages (e.g. Claude_<version>_x64__<id>, OpenAI.Codex_<version>_...): match the package key names.
    StrCpy $R5 0
    ${Do}
      ClearErrors
      EnumRegKey $R7 HKCU "Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages" $R5
      ${If} ${Errors}
      ${OrIf} $R7 == ""
        ${Break}
      ${EndIf}
      !insertmacro HMD_MATCH $HmdDetClaude "$R7" "Claude_"
      !insertmacro HMD_MATCH $HmdDetCodex "$R7" "OpenAI.Codex_"
      !insertmacro HMD_MATCH $HmdDetQwen "$R7" "Qwen"
      !insertmacro HMD_MATCH $HmdDetAgy "$R7" "Antigravity"
      IntOp $R5 $R5 + 1
    ${LoopWhile} $R5 < ${HMD_REG_MAX_KEYS}
    SetRegView default
    Pop $R8
    Pop $R7
    Pop $R6
    Pop $R5
  FunctionEnd

  !insertmacro HMD_IMPORT_BROWSE_FN HmdImpBrowseClaude $HmdImpCbClaude $HmdImpStClaude $HmdImpTxClaude "Claude Code"
  !insertmacro HMD_IMPORT_BROWSE_FN HmdImpBrowseCodex $HmdImpCbCodex $HmdImpStCodex $HmdImpTxCodex "Codex CLI"
  !insertmacro HMD_IMPORT_BROWSE_FN HmdImpBrowseAgy $HmdImpCbAgy $HmdImpStAgy $HmdImpTxAgy "Antigravity"

  Function CliSelectPageCreate
    ; Silent (/S) installs never show custom pages; passive (/P) and updater (/UPDATE) installs skip it too.
    IfSilent 0 +2
      Abort
    ${If} $PassiveMode = 1
    ${OrIf} $UpdateMode = 1
      Abort
    ${EndIf}
    ; v1.2.3: show the CLI selector on interactive upgrades too (skip only silent / passive / /UPDATE).
    !ifdef HMD_INPLACE_UPGRADE
      ${If} $HmdInPlaceUpgrade = 1
        !insertmacro MUI_HEADER_TEXT "Select Installed AI CLIs" "Review or update the CLIs pre-configured for Royal-Swarm Desktop Studio (detected CLIs are pre-selected)."
      ${Else}
        !insertmacro MUI_HEADER_TEXT "Select Installed AI CLIs" "Choose the CLIs already installed on this PC to pre-configure Royal-Swarm Desktop Studio."
      ${EndIf}
    !else
      !insertmacro MUI_HEADER_TEXT "Select Installed AI CLIs" "Choose the CLIs already installed on this PC to pre-configure Royal-Swarm Desktop Studio."
    !endif

    Push $R9
    !insertmacro HMD_USER_CONTEXT
    StrCpy $HmdDetAgy 0
    StrCpy $HmdDetClaude 0
    StrCpy $HmdDetCodex 0
    StrCpy $HmdDetQwen 0
    StrCpy $HmdDetCopilot 0
    StrCpy $HmdDetAider 0
    StrCpy $HmdDetOpencode 0
    StrCpy $HmdDetLocal 0

    ; Read-only detection: known install locations first, then PATH.
    !insertmacro HMD_DETECT_FILE $HmdDetAgy "$LOCALAPPDATA\agy\bin\agy.exe"
    !insertmacro HMD_DETECT_PATH $HmdDetAgy "agy.exe"

    !insertmacro HMD_DETECT_FILE $HmdDetClaude "$PROFILE\.local\bin\claude.exe"
    !insertmacro HMD_DETECT_FILE $HmdDetClaude "$LOCALAPPDATA\Programs\claude\claude.exe"
    !insertmacro HMD_DETECT_FILE $HmdDetClaude "$APPDATA\npm\claude.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetClaude "claude.exe"
    !insertmacro HMD_DETECT_PATH $HmdDetClaude "claude.cmd"

    !insertmacro HMD_DETECT_FILE $HmdDetCodex "$APPDATA\npm\codex.cmd"
    !insertmacro HMD_DETECT_FILE $HmdDetCodex "$LOCALAPPDATA\Programs\codex\codex.exe"
    !insertmacro HMD_DETECT_PATH $HmdDetCodex "codex.exe"
    !insertmacro HMD_DETECT_PATH $HmdDetCodex "codex.cmd"

    !insertmacro HMD_DETECT_FILE $HmdDetQwen "$APPDATA\npm\qwen.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetQwen "qwen.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetQwen "qwen.exe"

    !insertmacro HMD_DETECT_FILE $HmdDetCopilot "$APPDATA\npm\copilot.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetCopilot "copilot.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetCopilot "copilot.exe"


    !insertmacro HMD_DETECT_PATH $HmdDetAider "aider.exe"

    !insertmacro HMD_DETECT_FILE $HmdDetOpencode "$APPDATA\npm\opencode.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetOpencode "opencode.cmd"
    !insertmacro HMD_DETECT_PATH $HmdDetOpencode "opencode.exe"

    !insertmacro HMD_DETECT_FILE $HmdDetLocal "$LOCALAPPDATA\Programs\Ollama\ollama.exe"
    !insertmacro HMD_DETECT_FILE $HmdDetLocal "$LOCALAPPDATA\Programs\LM Studio\LM Studio.exe"
    !insertmacro HMD_DETECT_PATH $HmdDetLocal "ollama.exe"

    ; v1.2.3: app data folders that only exist (with content) when the app is really installed. Codex / Qwen rely on
    ; the registry instead, so an empty leftover dot-folder never pre-checks a CLI.
    !insertmacro HMD_DETECT_CONTENT $HmdDetClaude "$LOCALAPPDATA\Claude-Data"
    !insertmacro HMD_DETECT_CONTENT $HmdDetClaude "$APPDATA\Claude\claude-code"
    !insertmacro HMD_DETECT_CONTENT $HmdDetAgy "$LOCALAPPDATA\Programs\antigravity"
    ; v1.2.3: Windows Uninstall keys (HKCU + HKLM 64/32-bit) and MSIX / Store packages.
    Call HmdDetectFromRegistry
    !insertmacro HMD_RESTORE_CONTEXT
    Pop $R9

    nsDialogs::Create 1018
    Pop $HmdDialog
    ${If} $HmdDialog == error
      Abort
    ${EndIf}

    ${NSD_CreateLabel} 0 0 100% 12u "Detected CLIs are already checked. Tick any others you want Royal-Swarm Desktop Studio to use."
    Pop $R0

    ; Two columns of CLIs, then Local Models on its own full-width row.
    !insertmacro HMD_CHECKBOX $HmdCbAgy $HmdDetAgy 0 18u 146u "Antigravity CLI (agy)"
    !insertmacro HMD_CHECKBOX $HmdCbClaude $HmdDetClaude 0 33u 146u "Claude Code"
    !insertmacro HMD_CHECKBOX $HmdCbCodex $HmdDetCodex 0 48u 146u "Codex CLI"
    !insertmacro HMD_CHECKBOX $HmdCbQwen $HmdDetQwen 0 63u 146u "Qwen Code"
    !insertmacro HMD_CHECKBOX $HmdCbCopilot $HmdDetCopilot 0 78u 146u "GitHub Copilot CLI"
    !insertmacro HMD_CHECKBOX $HmdCbAider $HmdDetAider 150u 18u 146u "Aider"
    !insertmacro HMD_CHECKBOX $HmdCbOpencode $HmdDetOpencode 150u 33u 146u "OpenCode"
    !insertmacro HMD_CHECKBOX $HmdCbLocal $HmdDetLocal 0 93u 100% "Local Models - Ollama / LM Studio"

    ${NSD_CreateLabel} 0 112u 100% 26u "Selected CLIs are automatically configured on first launch. Any CLI that still needs signing in will show a 1-click sign-in prompt inside Royal-Swarm Desktop Studio."
    Pop $R0

    nsDialogs::Show
  FunctionEnd

  Function CliSelectPageLeave
    Push $R0
    Push $R1
    Push $R2

    StrCpy $HmdJson ""
    !insertmacro HMD_APPEND_CLI $HmdCbAgy "agy"
    !insertmacro HMD_APPEND_CLI $HmdCbClaude "claude"
    !insertmacro HMD_APPEND_CLI $HmdCbCodex "codex"
    !insertmacro HMD_APPEND_CLI $HmdCbQwen "qwen"
    !insertmacro HMD_APPEND_CLI $HmdCbCopilot "copilot"
    !insertmacro HMD_APPEND_CLI $HmdCbAider "aider"
    !insertmacro HMD_APPEND_CLI $HmdCbOpencode "opencode"

    ${NSD_GetState} $HmdCbLocal $R0
    ${If} $R0 == ${BST_CHECKED}
      StrCpy $HmdLocal "true"
    ${Else}
      StrCpy $HmdLocal "false"
    ${EndIf}

    ; Saved now (chat folders still empty) and rewritten with the chat folders when the next page is left.
    Call HmdWritePreset

    Pop $R2
    Pop $R1
    Pop $R0
  FunctionEnd

  Function ChatImportPageCreate
    ; Same skip rules as the CLI page: only silent (/S), passive (/P) and updater (/UPDATE) installs skip it.
    ; Fresh installs AND interactive upgrades both show it.
    IfSilent 0 +2
      Abort
    ${If} $PassiveMode = 1
    ${OrIf} $UpdateMode = 1
      Abort
    ${EndIf}
    !insertmacro MUI_HEADER_TEXT "Import Chats from Other CLIs" "Bring your existing Claude Code, Codex and Antigravity chats into Royal-Swarm Desktop Studio."

    ; Read-only folder detection (IfFileExists only: zero child processes).
    !insertmacro HMD_DETECT_DIR $HmdImpDetClaude "$PROFILE\.claude\projects"
    !insertmacro HMD_DETECT_DIR $HmdImpDetCodex "$PROFILE\.codex\sessions"
    !insertmacro HMD_DETECT_DIR $HmdImpDetAgy "$PROFILE\.gemini\antigravity\brain"

    nsDialogs::Create 1018
    Pop $HmdImpDialog
    ${If} $HmdImpDialog == error
      Abort
    ${EndIf}

    ; v1.2.8 layout (dialog units, 140u interior): note 0-20u | 3 rows on a 28u stride (checkbox / status / Browse... at
    ; Y, 12-13u tall; path box at Y+14u, 12u tall) ending at 104u | bottom note 110u-132u (room for 2 lines at 150% DPI),
    ; leaving 8u of clear margin above the footer line. The old 34u stride ended at 136u and clipped a wrapped note.
    ${NSD_CreateLabel} 0 0 100% 20u "Ticked folders stay live-synced (read-only: your CLI files are never modified). Use Browse... to pick any folder not found."
    Pop $R0

    !insertmacro HMD_IMPORT_ROW $HmdImpCbClaude $HmdImpStClaude $HmdImpBtClaude $HmdImpTxClaude $HmdImpDetClaude "$PROFILE\.claude\projects" 22u 36u "Claude Code" HmdImpBrowseClaude
    !insertmacro HMD_IMPORT_ROW $HmdImpCbCodex $HmdImpStCodex $HmdImpBtCodex $HmdImpTxCodex $HmdImpDetCodex "$PROFILE\.codex\sessions" 50u 64u "Codex CLI" HmdImpBrowseCodex
    !insertmacro HMD_IMPORT_ROW $HmdImpCbAgy $HmdImpStAgy $HmdImpBtAgy $HmdImpTxAgy $HmdImpDetAgy "$PROFILE\.gemini\antigravity\brain" 78u 92u "Antigravity" HmdImpBrowseAgy

    ${NSD_CreateLabel} 0 110u 100% 22u "New chats and replies sync automatically. Manage folders anytime in Settings."
    Pop $R0

    nsDialogs::Show
  FunctionEnd

  Function ChatImportPageLeave
    Push $R0
    Push $R1
    !insertmacro HMD_IMPORT_READ $HmdImpPathClaude $HmdImpCbClaude $HmdImpTxClaude
    !insertmacro HMD_IMPORT_READ $HmdImpPathCodex $HmdImpCbCodex $HmdImpTxCodex
    !insertmacro HMD_IMPORT_READ $HmdImpPathAgy $HmdImpCbAgy $HmdImpTxAgy
    Call HmdWritePreset
    Pop $R1
    Pop $R0
  FunctionEnd

  Function BrowserImportPageCreate
    IfSilent 0 +2
      Abort
    ${If} $PassiveMode = 1
    ${OrIf} $UpdateMode = 1
      Abort
    ${EndIf}
    !insertmacro MUI_HEADER_TEXT "Import Browser Data" "Merge bookmarks and history from your other browsers into Royal-Swarm Desktop Studio's built-in browser."

    !insertmacro HMD_USER_CONTEXT
    !insertmacro HMD_DETECT_DIR $HmdBrDetChrome "$LOCALAPPDATA\Google\Chrome\User Data"
    !insertmacro HMD_DETECT_DIR $HmdBrDetEdge "$LOCALAPPDATA\Microsoft\Edge\User Data"
    !insertmacro HMD_DETECT_DIR $HmdBrDetOperaGx "$APPDATA\Opera Software\Opera GX Stable"
    !insertmacro HMD_DETECT_DIR $HmdBrDetOpera "$APPDATA\Opera Software\Opera Stable"
    !insertmacro HMD_DETECT_DIR $HmdBrDetBrave "$LOCALAPPDATA\BraveSoftware\Brave-Browser\User Data"
    !insertmacro HMD_DETECT_DIR $HmdBrDetVivaldi "$LOCALAPPDATA\Vivaldi\User Data"
    !insertmacro HMD_DETECT_DIR $HmdBrDetFirefox "$APPDATA\Mozilla\Firefox\Profiles"
    !insertmacro HMD_RESTORE_CONTEXT

    nsDialogs::Create 1018
    Pop $HmdBrDialog
    ${If} $HmdBrDialog == error
      Abort
    ${EndIf}

    ${NSD_CreateLabel} 0 0 100% 14u "Detected browsers are pre-selected. Untick any browser you do not want to import:"
    Pop $R0

    !insertmacro HMD_CHECKBOX $HmdBrCbChrome $HmdBrDetChrome 0 18u 146u "Google Chrome"
    !insertmacro HMD_CHECKBOX $HmdBrCbEdge $HmdBrDetEdge 0 33u 146u "Microsoft Edge"
    !insertmacro HMD_CHECKBOX $HmdBrCbOperaGx $HmdBrDetOperaGx 0 48u 146u "Opera GX"
    !insertmacro HMD_CHECKBOX $HmdBrCbOpera $HmdBrDetOpera 0 63u 146u "Opera"
    !insertmacro HMD_CHECKBOX $HmdBrCbBrave $HmdBrDetBrave 150u 18u 146u "Brave"
    !insertmacro HMD_CHECKBOX $HmdBrCbVivaldi $HmdBrDetVivaldi 150u 33u 146u "Vivaldi"
    !insertmacro HMD_CHECKBOX $HmdBrCbFirefox $HmdBrDetFirefox 150u 48u 146u "Mozilla Firefox"

    ${NSD_CreateCheckbox} 0 84u 146u 12u "Import Bookmarks"
    Pop $HmdBrCbBm
    ${NSD_Check} $HmdBrCbBm
    ${NSD_CreateCheckbox} 150u 84u 146u 12u "Import Browsing History"
    Pop $HmdBrCbHist
    ${NSD_Check} $HmdBrCbHist

    ${NSD_CreateLabel} 0 102u 100% 30u "All ticked browsers merge into one unified browser experience on first launch (duplicates with different info stay tagged). Saved passwords can be imported via CSV anytime in Options > Browser Import & Passwords."
    Pop $R0

    nsDialogs::Show
  FunctionEnd

  Function BrowserImportPageLeave
    Push $R0
    StrCpy $HmdBrJson ""
    !insertmacro HMD_APPEND_JSON $HmdBrJson $HmdBrCbChrome "chrome"
    !insertmacro HMD_APPEND_JSON $HmdBrJson $HmdBrCbEdge "edge"
    !insertmacro HMD_APPEND_JSON $HmdBrJson $HmdBrCbOperaGx "opera_gx"
    !insertmacro HMD_APPEND_JSON $HmdBrJson $HmdBrCbOpera "opera"
    !insertmacro HMD_APPEND_JSON $HmdBrJson $HmdBrCbBrave "brave"
    !insertmacro HMD_APPEND_JSON $HmdBrJson $HmdBrCbVivaldi "vivaldi"
    !insertmacro HMD_APPEND_JSON $HmdBrJson $HmdBrCbFirefox "firefox"

    ${NSD_GetState} $HmdBrCbBm $R0
    ${If} $R0 == ${BST_CHECKED}
      StrCpy $HmdBrBm "true"
    ${Else}
      StrCpy $HmdBrBm "false"
    ${EndIf}

    ${NSD_GetState} $HmdBrCbHist $R0
    ${If} $R0 == ${BST_CHECKED}
      StrCpy $HmdBrHist "true"
    ${Else}
      StrCpy $HmdBrHist "false"
    ${EndIf}

    Call HmdWritePreset
    Pop $R0
  FunctionEnd
!macroend

; ---- v1.0.0: the older product (Hivemind Desktop) makes room for this one (STU-05) ----
; Runs at the end of Section Install, when this app is completely in place: an install that fails earlier leaves the older
; app as it was. It works the same for a normal install and for the silent update of Hivemind Desktop 2.12.1, which reaches
; us in two ways:
;   /S              from its helper script: the app has quit, and the script then looks for the old exe to start it again
;   /S /HMDHANDOFF  from its start screen: still running, with its exe renamed to "<exe>.<pid>.old". When we end and it
;                   finds no exe at the old place, it would put its own one back and go on. So it is stopped here too.
; Either way nobody is left to open the new app, so a silent install does that itself (not with /NORUN, and not with /R:
; the template already starts the app for that switch).
; Only the program goes. The older data folder is never named here: the first start copies and checks it (DAT-13 in
; docs/DESIGN_RULES.md). The names are defines so that a test can run the real macros on harmless ones.
!ifndef HMD_OLD_PRODUCT
  !define HMD_OLD_PRODUCT "Hivemind Desktop"
  !define HMD_OLD_EXE "hivemind-desktop.exe"
  !define HMD_OLD_SETUP_KEY "Software\hivemind"
  !define HMD_OLD_RUN_VALUE "HivemindDesktop"
  !define HMD_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
  !define HMD_UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall"
  !define HMD_DESKTOP_DIR "$DESKTOP"
  !define HMD_PROGRAMS_DIR "$SMPROGRAMS"
!endif
; The value that "Start with Windows" in Settings reads and writes (VALUE_NAME in src-tauri/src/lib.rs).
!define HMD_RUN_VALUE "RoyalSwarmDesktop"

; Stops every running copy of the older app of this user (waits up to 5 s). OUT = 1 when none is left. Clobbers $R5, $R6.
!macro HMD_STOP_OLD_APP OUT
  StrCpy ${OUT} 0
  StrCpy $R6 0
  ${Do}
    nsis_tauri_utils::FindProcessCurrentUser "${HMD_OLD_EXE}"
    Pop $R5
    ${If} $R5 <> 0
      StrCpy ${OUT} 1
      ${Break}
    ${EndIf}
    ${If} $R6 >= 20
      ${Break}
    ${EndIf}
    nsis_tauri_utils::KillProcessCurrentUser "${HMD_OLD_EXE}"
    Pop $R5
    IntOp $R6 $R6 + 1
    Sleep 250
  ${Loop}
!macroend

; DIR = the folder in an UninstallString such as '"<folder>\uninstall.exe" /S', with or without quotes and arguments.
; "" when it names another program (msiexec) or a folder where the older app is not. Clobbers $R5, $R6.
!macro HMD_DIR_OF_UNINSTALLER DIR COMMAND
  StrCpy ${DIR} ""
  StrCpy $R6 0
  ${Do}
    StrCpy $R5 ${COMMAND} 14 $R6
    ${If} $R5 == ""
      ${Break}
    ${EndIf}
    ${If} $R5 == "\uninstall.exe"
      StrCpy ${DIR} ${COMMAND} $R6
      ${Break}
    ${EndIf}
    IntOp $R6 $R6 + 1
  ${Loop}
  StrCpy $R5 ${DIR} 1
  ${If} $R5 == '"'
    StrCpy ${DIR} ${DIR} "" 1
  ${EndIf}
  StrCpy $R5 ${DIR} 2 1
  ${If} $R5 != ":\"
    StrCpy ${DIR} ""
  ${ElseIfNot} ${FileExists} "${DIR}\uninstall.exe"
  ${AndIfNot} ${FileExists} "${DIR}\${HMD_OLD_EXE}"
    StrCpy ${DIR} ""
  ${EndIf}
!macroend

; FOUND = 1 when an installed older app was there, STOPPED = 1 when no copy of it runs any more. When it cannot be stopped,
; it stays exactly as it is. Clobbers $R1 - $R6 (STOPPED is one of them).
!macro HMD_RETIRE_OLD_APP FOUND STOPPED
  StrCpy ${FOUND} 0
  StrCpy ${STOPPED} 0
  ; its folder: the Uninstall entry knows it on any drive, then the folder its setup remembered, then the default one
  ReadRegStr $R1 HKCU "${HMD_UNINSTALL_KEY}\${HMD_OLD_PRODUCT}" "InstallLocation"
  ReadRegStr $R2 HKCU "${HMD_UNINSTALL_KEY}\${HMD_OLD_PRODUCT}" "UninstallString"
  StrCpy $R3 $R1 1
  ${If} $R3 == '"'
    StrCpy $R1 $R1 -1 1
  ${EndIf}
  ${If} $R1 == ""
    !insertmacro HMD_DIR_OF_UNINSTALLER $R1 $R2
  ${EndIf}
  ${If} $R1 == ""
    ReadRegStr $R1 HKCU "${HMD_OLD_SETUP_KEY}\${HMD_OLD_PRODUCT}" ""
  ${EndIf}
  ${If} $R1 == ""
    StrCpy $R1 "$LOCALAPPDATA\${HMD_OLD_PRODUCT}"
  ${EndIf}
  ; without a backslash at its end: it is compared with $INSTDIR below
  StrCpy $R3 $R1 1 -1
  ${If} $R3 == "\"
    StrCpy $R1 $R1 -1
  ${EndIf}
  ${If} $R2 != ""
  ${OrIf} ${FileExists} "$R1\${HMD_OLD_EXE}"
    StrCpy ${FOUND} 1
  ${EndIf}

  ${If} ${FOUND} = 1
    !insertmacro HMD_STOP_OLD_APP ${STOPPED}
    ${If} ${STOPPED} = 1
      ; Start with Windows: the same choice for the new app
      ReadRegStr $R3 HKCU "${HMD_RUN_KEY}" "${HMD_OLD_RUN_VALUE}"
      ${If} $R3 == ""
        ReadRegStr $R3 HKCU "${HMD_RUN_KEY}" "${HMD_OLD_PRODUCT}"
      ${EndIf}
      ${If} $R3 != ""
        WriteRegStr HKCU "${HMD_RUN_KEY}" "${HMD_RUN_VALUE}" '"$INSTDIR\${MAINBINARYNAME}.exe"'
      ${EndIf}
      DeleteRegValue HKCU "${HMD_RUN_KEY}" "${HMD_OLD_RUN_VALUE}"
      DeleteRegValue HKCU "${HMD_RUN_KEY}" "${HMD_OLD_PRODUCT}"

      ; Its own uninstaller knows every file it brought, on any drive, and leaves the user's data alone. "_?=" keeps it in
      ; its folder, so this really waits for it. Never when this app went into the very same folder.
      ; $R5 = 1 when it did its work or there is none. After a failure it and its registry entry stay, for another try.
      StrCpy $R5 1
      ${If} $R1 != $INSTDIR
      ${AndIf} ${FileExists} "$R1\uninstall.exe"
        StrCpy $R3 1
        ClearErrors
        ExecWait '"$R1\uninstall.exe" /S _?=$R1' $R3
        ${If} ${Errors}
        ${OrIf} $R3 <> 0
          StrCpy $R5 0
        ${EndIf}
        ; the one file an earlier version brought and 2.12.1 no longer knows: it would keep the folder alive
        Delete "$R1\web\browser_tab_groups.js"
        RMDir "$R1\web"
      ${EndIf}
      ; What it cannot remove: an exe that was renamed aside, itself, and its folder while its server is still closing.
      ; Windows (or a virus scanner) can hold a stopped program for a moment, so all of it is tried again for up to 5 s.
      ; $R2 = 1 when no copy of the old program is left.
      StrCpy $R6 0
      ${Do}
        Delete "$R1\${HMD_OLD_EXE}"
        Delete "$R1\${HMD_OLD_EXE}.old"
        ClearErrors
        FindFirst $R2 $R3 "$R1\${HMD_OLD_EXE}.*.old"
        ${IfNot} ${Errors}
          ${DoWhile} $R3 != ""
            Delete "$R1\$R3"
            FindNext $R2 $R3
          ${Loop}
          FindClose $R2
        ${EndIf}
        StrCpy $R2 0
        ${IfNot} ${FileExists} "$R1\${HMD_OLD_EXE}"
        ${AndIfNot} ${FileExists} "$R1\${HMD_OLD_EXE}.old"
        ${AndIfNot} ${FileExists} "$R1\${HMD_OLD_EXE}.*.old"
          StrCpy $R2 1
          ${If} $R1 == $INSTDIR
            ${Break}
          ${EndIf}
          ${If} $R5 = 1
            Delete "$R1\uninstall.exe"
          ${EndIf}
          RMDir "$R1"
          ${IfNot} ${FileExists} "$R1\*.*"
            ${Break}
          ${EndIf}
          ; the folder is still there: only an empty one is worth waiting for, not one with other files in it
          ${If} $R5 = 0
          ${OrIfNot} ${FileExists} "$R1\uninstall.exe"
            Push "$R1"
            Call HmdDirHasContent
            Pop $R3
            ${If} $R3 = 1
              ${Break}
            ${EndIf}
          ${EndIf}
        ${EndIf}
        IntOp $R6 $R6 + 1
        ${If} $R6 > 20
          ${Break}
        ${EndIf}
        Sleep 250
      ${Loop}

      ; shortcuts and registry entries, also when its uninstaller was missing
      ${If} $R2 = 1
        Delete "${HMD_DESKTOP_DIR}\${HMD_OLD_PRODUCT}.lnk"
        Delete "${HMD_PROGRAMS_DIR}\${HMD_OLD_PRODUCT}.lnk"
        Delete "${HMD_PROGRAMS_DIR}\${HMD_OLD_PRODUCT}\${HMD_OLD_PRODUCT}.lnk"
        RMDir "${HMD_PROGRAMS_DIR}\${HMD_OLD_PRODUCT}"
        ${If} $R5 = 1
          DeleteRegKey HKCU "${HMD_UNINSTALL_KEY}\${HMD_OLD_PRODUCT}"
          DeleteRegKey HKCU "${HMD_OLD_SETUP_KEY}\${HMD_OLD_PRODUCT}"
          DeleteRegKey /ifempty HKCU "${HMD_OLD_SETUP_KEY}"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  Push $R4
  Push $R5
  Push $R6
  !insertmacro HMD_USER_CONTEXT
  !insertmacro HMD_RETIRE_OLD_APP $R0 $R4
  !insertmacro HMD_RESTORE_CONTEXT
  ; never next to an older app that is still running: both would work on the same data
  ${If} $R0 = 1
  ${AndIf} $R4 = 1
    StrCpy $R2 0
    ${If} ${Silent}
    ${OrIf} $PassiveMode = 1
      StrCpy $R2 1
    ${EndIf}
    ClearErrors
    ${GetOptions} $CMDLINE "/NORUN" $R1
    ${IfNot} ${Errors}
      StrCpy $R2 0
    ${EndIf}
    ClearErrors
    ${GetOptions} $CMDLINE "/R" $R1
    ${IfNot} ${Errors}
      StrCpy $R2 0
    ${EndIf}
    ${If} $R2 = 1
      nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
    ${EndIf}
  ${EndIf}
  ClearErrors
  Pop $R6
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

; ---- v1.2.26 audit R4: uninstall while the app is running ----
; CheckIfAppIsRunning (Restart Manager, RmForceShutdown) terminates royal-swarm-desktop-studio.exe hard, so the shell never runs its
; exit path and its Node backend lives on for up to ~2 s (it watches ROYALSWARM_PARENT_PID and then shuts down cleanly).
; That backend's working directory is $INSTDIR, which made the final non-recursive `RMDir "$INSTDIR"` fail and left an
; empty install folder behind. After the uninstall: while $INSTDIR still exists AND is empty (only "." / ".."), retry the
; same non-recursive RMDir for up to ~5 s. A folder that still holds any entry is never waited on and never removed.
!macro NSIS_HOOK_POSTUNINSTALL
  Push $R0
  Push $R1
  Push $R2
  Push $R3
  StrCpy $R0 0
  ${Do}
    ${IfNot} ${FileExists} "$INSTDIR\*.*"
      ${Break}
    ${EndIf}
    ; empty-folder check (read-only FindFirst; bounded to the first 3 names)
    StrCpy $R3 1
    StrCpy $R2 0
    ClearErrors
    FindFirst $R1 $R2 "$INSTDIR\*.*"
    ${IfNot} ${Errors}
      ${DoWhile} $R2 != ""
        ${If} $R2 != "."
        ${AndIf} $R2 != ".."
          StrCpy $R3 0
          ${Break}
        ${EndIf}
        FindNext $R1 $R2
      ${Loop}
      FindClose $R1
    ${EndIf}
    ${If} $R3 = 0
      ${Break}
    ${EndIf}
    ClearErrors
    RMDir "$INSTDIR"
    ${IfNot} ${Errors}
      ${Break}
    ${EndIf}
    IntOp $R0 $R0 + 1
    ${If} $R0 > 20
      ${Break}
    ${EndIf}
    Sleep 250
  ${Loop}
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
!macroend
