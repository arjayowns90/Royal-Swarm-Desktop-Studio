# Third-Party Licenses & Notices

This file explains what Royal-Swarm Desktop Studio is made of, which third-party code ships inside it, and which tools it
deliberately does **not** ship.

## 1. Royal-Swarm Desktop Studio itself

Royal-Swarm Desktop Studio (the Node.js server in `server/`, the web UI in `web/`, the scripts in `scripts/`, the tests in
`tests/` and the Tauri shell in `src-tauri/src/`) is released under the **GNU General Public License, version 3 only
(`GPL-3.0-only`)**. See [`LICENSE`](LICENSE) for the full text. The source code is at
<https://github.com/arjayowns90/Royal-Swarm-Desktop-Studio>.

```
Royal-Swarm Desktop Studio (RSDS)
Copyright (c) 2026 Rob (arjayowns90). All rights reserved.
Royal-Swarm Desktop Studio™ and RSDS™ are trademarks of Rob (arjayowns90).
```

Everything listed below keeps its own license. It is all permissive, apart from five small MPL-2.0
crates, and all of it may be combined with or shipped next to a GPLv3 program.

## 2. Node.js backend: zero third-party npm packages

The backend has **no npm runtime dependencies**. `package.json` has no `dependencies` or `devDependencies`, so there is
no `node_modules` folder to install or ship. Everything is built on the **Node.js 22+ standard library** (`node:http`,
`node:fs`, `node:child_process`, `node:crypto`, global `fetch`, the built-in `node:test` runner).

- **Node.js** itself is not bundled. You install it separately from [nodejs.org](https://nodejs.org) under its own
  license (MIT, plus the licenses of its bundled components).
- The web UI is plain HTML, CSS and ES modules written for this project. It has no CDN imports, web fonts or vendored
  JavaScript libraries. Fonts are whatever your operating system already provides.
- The splash art, icons, arcade mini-games and seasonal critters are original to this project.

## 3. Desktop shell (Rust / Tauri 2)

The Windows executable (`royal-swarm-desktop-studio.exe`) is built from `src-tauri/` with the crates below. Versions are the ones
pinned in `src-tauri/Cargo.lock` at the time of writing.

| Component | Version | License | Role |
|---|---|---|---|
| [Tauri](https://tauri.app) (`tauri`, `tauri-build`, `tauri-runtime-wry`) | 2.x (2.13) | MIT OR Apache-2.0 | Desktop application framework |
| `wry` | 0.58 | MIT OR Apache-2.0 | WebView abstraction used by Tauri |
| `tao` | 0.38 | Apache-2.0 | Window creation / event loop used by Tauri |
| `serde` | 1.0 | MIT OR Apache-2.0 | Serialization |
| `serde_json` | 1.0 | MIT OR Apache-2.0 | JSON |
| `getrandom` | 0.3 | MIT OR Apache-2.0 | OS random numbers for the per-launch access token |
| `sha2` | 0.11 | MIT OR Apache-2.0 | SHA-256: checks a downloaded update, signs Royal-Sky steps |
| `png` | 0.18 | MIT OR Apache-2.0 | The Royal-Sky preview picture |
| `windows` (windows-rs) | 0.62 | MIT OR Apache-2.0 | Win32 bindings (process, security, screen capture, UI Automation and input APIs) |
| `webview2-com` | 0.39 | MIT | WebView2 COM bindings (microphone permission for `127.0.0.1` only) |

The full transitive dependency graph is listed in `src-tauri/Cargo.lock`. It was audited against the license field
of every locked crate. It is overwhelmingly permissive: MIT, Apache-2.0 (incl. the LLVM exception), BSD-3-Clause,
Zlib, Unicode-3.0, 0BSD, CC0, MIT-0 and the Unlicense. All of these are compatible with GPLv3 (Apache-2.0 is
compatible with version 3 of the GPL). Each crate's license text is in its source package on
[crates.io](https://crates.io).

### Copyleft status

- **No third-party GPL, LGPL or AGPL code** is linked into or bundled with Royal-Swarm Desktop Studio. The GPLv3 covers
  this project's own code only. (`r-efi`, a UEFI-only crate offered
  under `MIT OR Apache-2.0 OR LGPL-2.1-or-later`, is never compiled for Windows. Where it applies, it is used under
  MIT / Apache-2.0.)
- **Weak, file-level copyleft (MPL-2.0) inside the Tauri ecosystem:**
  - `option-ext` (MPL-2.0) is linked into the Windows executable, unmodified, through `tauri` → `dirs` → `dirs-sys`.
  - `cssparser`, `cssparser-macros`, `selectors` and `dtoa-short` (MPL-2.0) run only at **compile time**, inside Tauri's
    code-generation proc-macros. They are not linked into the executable.

  MPL-2.0 applies per file. It does not extend to Royal-Swarm Desktop Studio's own code, and its section 3.3 allows
  combining these files with a GPLv3 program (none of them carries the "Incompatible With Secondary Licenses" notice). The unmodified source code of these crates is available on [crates.io](https://crates.io).

## 4. Microsoft Edge WebView2 Runtime

The desktop window renders the UI with the **Microsoft Edge WebView2 Runtime**. This system component comes
preinstalled on Windows 10 (current builds) and Windows 11 and is serviced by Microsoft. Royal-Swarm Desktop Studio uses the
copy already installed on your PC and does not redistribute it. It is licensed by Microsoft under the
[WebView2 Runtime license terms](https://developer.microsoft.com/microsoft-edge/webview2/).

## 5. Offline English Spelling Word List (`web/spell_dict.txt`)

The bundled offline spelling dictionary (`web/spell_dict.txt`, covering American, British `-ise`/`-ize`, Canadian and
Australian English) is built from permissively licensed upstream word lists — no GPL, LGPL, AGPL or ShareAlike data:

- **SCOWL v2 / English Speller Database (`en-wl/wordlist`, `rel-2026.02.25`, size ≤ 60):** Copyright 2000–2026 Kevin
  Atkinson (permissive MIT/BSD-style permission notice; primary words from Public Domain 12dicts and ENABLE2K by Alan
  Beale, with COCA 3-gram frequency curation). Australian English data: Copyright 2016 Benjamin Titze (permissive
  permission notice).
- **Word frequency bands:** Derived from **SymSpell** (`wolfgarbe/SymSpell`, `frequency_dictionary_en_82_765.txt`,
  Copyright (c) 2018 Wolf Garbe, **MIT License**) and the **Google Books Ngram Dataset** (**Creative Commons Attribution
  3.0 Unported, CC BY 3.0**).

The word list is a separate data file: the app reads it, and it is not compiled into the program. It ships next to the
GPLv3 program under its own notices, which stay in place.

Full verbatim notices are recorded in [`docs/SPELL_NOTICE.md`](docs/SPELL_NOTICE.md).

## 6. Vendor AI CLIs: not bundled

Royal-Swarm Desktop Studio **does not bundle, modify, patch, wrap in a modified binary, redistribute or reverse-engineer** any
external AI command-line tool, including:

`agy` (Antigravity) · `claude` (Claude Code) · `codex` (Codex CLI) · `qwen` (Qwen Code) · `copilot` (GitHub Copilot CLI)
· `aider` · `opencode` · `ollama`

You install and authenticate each of these yourself, directly from its vendor, under that vendor's own license and
Terms of Service. Royal-Swarm Desktop Studio only finds the official binaries already on your computer and starts them as
ordinary child processes. It never reads, copies or forwards their login tokens. Local model servers (Ollama, LM
Studio or any OpenAI-compatible server) are reached over `127.0.0.1` HTTP only.

All product names, logos and trademarks are the property of their respective owners. Their use here identifies
compatible tools and does not imply endorsement.

## 7. SkyStrike: the model for Royal-Sky

Built directly on [Gerbzz/SkyStrike](https://github.com/Gerbzz/SkyStrike) (MIT) — Royal-Sky is based directly on Gerbzz's work, adapted with minor tweaks and integrated into RSDS.

Royal-Sky adapts designs from Gerbzz/SkyStrike v0.3.0 through v0.5.0 (commit c1e98c2), including the one-command-per-line language, the instant
commands, the numbered controls, the comparison of a 240 x 108 pixel area before a click, the blackout of password
fields before encoding, the double-Esc stop, paced typing, drag cleanup, numbered targets, workflows with fields, repeated-voice
handling, multi-line workflow fields and label matching. Royal-Swarm's
code was written for this app in its own structure (a Node.js server, a Tauri shell and a web page). No logo, icon,
picture, sound or speech model of SkyStrike or ProWebDevSolutions is included, and there is no connection to them or
endorsement by them.

SkyStrike is under the MIT License:

```text
MIT License

Copyright (c) 2026 ProWebDevSolutions (PWDS) and SkyStrike contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

SkyStrike names these projects as its own sources. The list credits where the ideas come from. **None of these programs,
libraries or models is bundled with Royal-Swarm Desktop Studio.**

| Project | Authors | License | Idea that reached Royal-Sky |
|---|---|---|---|
| [`saadkamal/opensky`](https://github.com/saadkamal/opensky) v0.9.17 | Saad Kamal and OpenSky contributors | MIT | Picture comparison before a click, `{{field}}` workflows, "show numbers", check of a window's rights |
| [`walidboulanouar/freefall`](https://github.com/walidboulanouar/freefall) v0.3.1+ | Walid Boulanouar and Freefall contributors | MIT | Streamed one-command-per-line language, instant commands, blackout of password managers |
| [`colonelpanic8/freefall`](https://github.com/colonelpanic8/freefall) v0.18.1 | Ivan Malison and contributors | MIT | Desktop Duplication capture, high-priority input hooks |
| [`GeekLuffy/ZeroDrag`](https://github.com/GeekLuffy/ZeroDrag) v1.5.0 | ZeroDrag Contributors | MIT | Blackout of password fields with a margin, capture exclusion of the own window, control differences, batched input, double Esc and F8 |
| [`cjpais/Handy`](https://github.com/cjpais/Handy) and [`cjpais/transcribe-rs`](https://github.com/cjpais/transcribe-rs) v0.3.12 | CJ Pais and Handy Contributors | MIT | None (local speech recognition of SkyStrike) |
| [NVIDIA `parakeet-tdt-0.6b-v3`](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3) | NVIDIA | CC-BY-4.0 | None (speech model of SkyStrike) |
| [`algesten/str0m`](https://github.com/algesten/str0m) v0.26.0 | Martin Algesten and contributors | MIT OR Apache-2.0 | None (WebRTC library of SkyStrike) |
| [`pykeio/earshot`](https://github.com/pykeio/earshot) v2.0.0 | pykeio and contributors | MIT | None (voice detection of SkyStrike) |
| [`thewh1teagle/kokoro-onnx`](https://github.com/thewh1teagle/kokoro-onnx) | thewh1teagle | MIT | None (program code around the optional voice of SkyStrike) |
| [Kokoro-82M model and voices](https://huggingface.co/hexgrad/Kokoro-82M) | hexgrad | Apache-2.0 | None (optional voice of SkyStrike) |
