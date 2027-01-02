# Changelog

All notable changes to Royal-Swarm Desktop Studio (RSDS). Build files are on the GitHub releases page.

## v1.4.0

**Codex Lightning Mode, Bees bands that fold, and previews for imported Antigravity chats**

- **Codex Lightning Mode:** faster Codex replies for more Codex quota. The switch appears beside the effort level in every model picker (Deep Queen, Fast Coordinator and Scout in Settings, the chat model menu, council seats, department Leads in Studio Setup) plus Queen Bee's action cards. A separate default for worker bees sits under the Codex pin in Settings. It is shown only for models that Codex on your PC lists as fast, with up to 2x or 1.5x speed where Codex says so. A new effort level or another fast model keeps it, a model without it switches it off.
- **Lightning is off until you switch it on:** on supported Codex builds, a fresh run without Lightning asks Codex for `default` speed instead of inheriting a fast tier from your `config.toml`, and older Codex sessions without a recorded speed start fresh once so their speed is known. Codex keeps the speed a session started with, so switching starts a new session with the chat's history.
- **Lightning in councils:** the council cards and the Royal Council confirmation dialog show which seats use Lightning, with a note about the extra Codex quota.
- **Lightning on replies and bees:** reply footers, bee cards and worker cards in the chat say Lightning only when it was really requested for that run.
- **Bees panel:** Queued Bees and Active Bees fold like Finished Bees, and each remembers its state. A closed heading keeps its count, and closed Active Bees still shows how many bees stalled or failed.
- **Imported Antigravity chats:** pictures and files in Antigravity's `brain` folder open as read-only previews. Everything else in `.gemini` stays closed.
- **Settings:** two quick changes in Routing & Queen Speed no longer undo each other while the first is still being saved.

## v1.3.1

**Hardening patch: Royal-Sky workflows keep what you type, secrets stay hidden in notes, and stricter checks for builders**

- **Royal-Sky workflows:** Save closes only the form it came from, and only when nothing was typed meanwhile. A late preview never appears under another workflow. Start runs the workflow and the values from the moment of your click. Saving a new workflow twice no longer makes two, and saving an edited step keeps newer typing. Words that you change and change back while a Save runs count as typing too. An approved step can be edited without losing your words, and a preview of older values is dropped.
- **Secrets in notes and handoffs:** one shared cleaner now takes marks and hidden characters out of project facts and handoff notes, so a password or key that was split by them stays hidden, also when several different ones stand in the same text. Fresh Start notes, the reports of bees and the cards for stuck work use it too, and Studio also knows your stored keys there. The cleaner can no longer be off by accident: 11 places that could run without it now use the safe default. New rule and guard `DAT-23`.
- **Builder cards:** a seventh card, `WEB`, brings checks for late answers and lost typing to every bee that works on the page. The server cards cover more files.
- **Builder brief:** `scripts/builder_brief.mjs --strict` fails when a card is dropped, or when a wave of several files loses rules. For one large file it lists the rules to read in full. Test files do not count as further files, and a pattern or a folder counts as several.
- **Honest tests:** bees are told to write the failing test first, never to replace the part under test, and to check the real result. `docs/CATCH_LOG.md` records what each release audit caught and what now prevents it.

## v1.3.0

**Smooth rolling messages, working copies inside your project, and an art checklist you can change with one click**

- **Messages sent close together are answered together:** up to 8 plain messages that wait in the queue go out as one turn, and Queen Bee or the Direct model answers them in one reply. Each message keeps its own place in the chat. The chips show which ones belong together and when you sent each of them. Commands, notes, deep research, typed orders and messages with another web search setting still go out on their own, and nothing is merged across a Stop.
- **Honest times:** when a message was sent before the last reply appeared, the model is told so. It no longer apologizes for missing something it could not have seen. The time you pressed Enter is kept, also through an update restart.
- **Send now never loses a question:** when Send now or Alt+Enter stops a reply, the question it was working on is answered together with your new message. A review of finished bees is never cut off. If a reply does not stop in time, your message stays first in the queue instead of running beside it.
- **Keep chatting while bees work:** with only bees at work, a message goes out at once and the bees keep working. Their review comes later and does not answer your new message a second time. A second plan waits for your decision on the first, and a stopped review can no longer start or tick anything.
- **Working copies live in your project:** a bee that needs its own copy now works in a hidden folder inside your project, or beside it if you choose that in Settings, Storage. Finished copies are put away by themselves: the work stays on its Git branch and only the folder goes. Settings shows the size of every open copy, and you can park copies of older versions or delete old test folders with one click each.
- **Safer copies:** nothing done in a working copy can reach the project around it, also when its Git link is damaged. A copy with unsaved or ignored files that exist nowhere else is never removed.
- **Art checklist with one click:** retire pictures, bring them back or take them off the list in Audit and Upgrade, or ask Queen Bee for a card. You see the full result first, and your proofs and permissions stay. A merge that would delete pictures on the checklist asks you before it starts.
- **Plans and documents are ordinary files again:** only the four contract files in docs/production stay locked. Bees can write other documents there once you approve them by name, and Queen Bee can ask for exact shared files outside a department.
- **Studio jobs in Request Review chats:** a Studio job you approved no longer stops with "Conversation permission changed before dispatch". Read-Only still stops every edit. Your approval counts for exactly the files, departments and permission mode on the card. When one of them changes, you get a new card.

## v1.2.1

**Cycle 1 4-model QA sweep (46 fixes + 2 Royal-Sky safety fixes) and SkyStrike v0.5.0 Royal-Sky voice, workflow & accessibility updates**

- **Royal-Sky safety & SkyStrike v0.5.0 updates (JS-only, zero schema change):** blocks F8 and Right Ctrl hotkeys whenever Settings, Project Memory, Quick Search, or any modal/lightbox is open; enforces mouse-only approval on locked red cards (blocking keyboard Enter/Space with a clear notice); refuses lone UTF-16 surrogates, invalid control characters in `type`, negative fractional pixel coordinates, and Right Alt / lone-modifier spoken shortcuts locally without falling through to AI planning; restores your typed draft cleanly after Talk sessions (accepted, queued, echoed, duplicate, cancelled, or early-failed); suppresses repeated pending spoken AI commands without timers while keeping Stop, typed commands, and repeatable actions instant; renders multiline `<textarea>` fields for `type`-only workflow values and preserves unsaved workflow/step edits across redraws; adds exact-first trailing `...`/`…`/`:` label fallback, 9 safe left/right modifier aliases, per-row `data-id` focus retention, distinct button labels, `aria-expanded` on Workflows, and updated SkyStrike attribution through `v0.5.0` (`c1e98c2`).
- **Context meter, Project Memory & Undo reliability:** scopes `/compact` busy state and responses per thread with generation checks so switching chats mid-compact never overwrites the active chat's meter or model limit; adds WCAG AA Light Theme overrides for the Context popover legend and buttons; preserves keyboard focus in Project Memory on open and across `All`/`Locked`/`History` tabs; replaces fixed 8-to-300 char rule quote verification with whitespace-normalized user-rule matching (up to 400 bytes); scrubs raw secret topics on new facts without echoing them; returns HTTP 404 when a chat is deleted mid-compact; and scans past 64 KB blocks to warn accurately on mixed LF/CRLF Undo files.
- **Security, secret masking, atomic writes, imports & design rules:** blocks dot-only executable filenames (`.bat`, `.exe`, `.lnk`) in `local_open`; closes 5 streaming/PEM secret-masking edge cases and requires full 16-byte AES-GCM auth tags in `keystore`; moves `voice_models` and `db_migrate` onto shared `atomic_file` so failed writes never leave temp files behind; fixes cut-off Antigravity annotations ending in a backslash, raw UTF-8 emoji chat titles, and hostile Claude log timestamps; fixes echoed `<why>` waiver acceptance, linear-time regexes/globs, wildcard ownership matching, and fallback tail preservation in `design_rules`; and validates raw release tags in `publish_release`.
- **Media, hardware, archives, browser, voice, Quick Launch, UI memory & updater:** adds file-backed media sniffing for `>4096 B` leading MP4 padding, 16-byte extended `ftyp` M4A headers, and valid `ftyp`-less QuickTime MOV files; merges partial GPU/VRAM probe readings with fresh CPU/RAM metrics; fixes 0-byte PAX/GNU tar metadata and dangling PAX headers; preserves long Unicode bookmarks/history across restarts, prevents surrogate-splitting in profile imports, voice text, and Quick Launch labels, sets terminal download completion timestamps, and decodes HTML entities in a single pass; preserves URL path/query case, double-space filename patterns, and explicit icon clearing in Quick Launch; keeps `silentTts` fail-quiet on malformed refreshes with bounded retries on incomplete startup voice status; removes server-confirmed deleted keys during authoritative UI memory restores without changing `ui_memory.json`; and scopes manual update checks to the single click so auto-check stays off while the Update button remains clickable (`248/248` guards, `141/141` TDZ, `1,622` guard mutation cases).

## v1.2.0

**Real model-synced context controls, Smart Compact & Project Memory Notepad, Antigravity import accuracy, and atomic storage reliability**

- **Real model-synced context controls:** replaces generic size names with exact numeric context limits per model (`32K`, `64K`, `128K`, `200K`, `400K`, `872K`, `1M`, and power-of-two limits clamped to loaded local Ollama / LM Studio windows), remembers each model's limit, forwards real limits to Claude (`--autocompact`), Codex (`-c model_context_window` with rollout telemetry on fresh and resumed runs), and Ollama (`options.num_ctx`), caps prompts cleanly for Gemini without double-counting thinking or reasoning tokens, and lets Queen Bee pick right-sized context caps when dispatching sub-agents.
- **Smart Compact & Project Memory Notepad:** adds a per-project SQLite notepad (up to 40 facts / 8 KB) reachable from the Context popover and project menu with `All`, `Locked`, and `History` views, inline add/edit/delete, secret scrubbing, and SQL-enforced locks so no AI model can alter or resurrect locked user facts; before compacting a chat, Smart Compact saves lasting facts first (skipping redundant syncs when already up to date, archiving before replacing, and never blocking compaction if the sync times out).
- **Antigravity, Claude & Codex import accuracy:** requires positive UI-chat proof (`annotations/*.pbtxt` + WAL-safe read-only temp-copy `conversation_summaries.db` veto) across the Import modal, installer import, and Live Sync so workflow workers and headless runs never flood imported chats; mirrors Antigravity archive flips without overriding manual unarchives; streams past oversized Claude (`>128 KiB`) and Codex (`>64 KiB`) opening records; and runs a one-time backup-backed cleanup at startup (`V2M-09`) that archives archived UI chats and removes double-proven untouched worker copies while protecting any chat you pinned, renamed, or filed in a project.
- **Design-rule delivery & atomic file reliability:** fixes rule-resolution starvation so matched design rules reach Queen Bee, Honey Climb, and Ever-Buzz workers reliably, consolidates 9 file writers onto shared `server/atomic_file.mjs`, hardens locked workflow and handoff recovery, and adds permanent guards (`V2M-09`, `CTX-11`, `CTX-12`, `CTX-13`, `WRK-43`).

## v1.1.11

**Cycle 2 4-model QA sweep: 34 fixes across browser store transactions, Undo/Discard Windows link & CRLF safety, SAVE lock, Preview command policy, Silent-TTS guard, scheduler, secret masking & media validation**

- **Browser store transactions, atomic file safety & locked-file recovery:** stages all 9 explicit browser mutations (bookmarks, history, downloads, settings, profiles, and imports) on cloned state so a refused edit or delete while locked never takes effect on shutdown or later saves; rejects duplicate bookmark moves with HTTP `409 BOOKMARK_DUPLICATE`; validates explicit delete selectors before discarding `all:false`; keeps passive history/download appends buffered without double-counting and merges download progress metadata on replay; preserves displayed browser lists on any 409/network/server recovery error with bounded retries in `web/browser_data.js`; maps locked/full-disk store errors to sanitized HTTP `409 STORE_UNAVAILABLE` without leaking local paths; loops `fs.writeSync` to completion in `writeFileAtomic()` and 6 sibling writers (`backup_sync`, `db_migrate`, `storage_hygiene`, `voice_models`, `untar`, `scoped_snapshots`) while cleaning up failed `.tmp` files across all 9 atomic writers (`remote_gateway`, `v2_routes`, `plugins`, `methods`, `methods_upgrade`, `scoped_snapshots`, `account_pool`, `peer_collab`, `browser_store`).
- **Undo, Discard, Windows folder links, ignored files & `.gitattributes` CRLF safety:** upgrades `parentInsideRepo()` to walk every intermediate ancestor with `lstatSync` + realpath containment on both untracked (`??`) and staged (`A*`) paths before unstaging or deleting so Windows folder junctions/symlinks are never followed or emptied; preserves self-ignored folders when a turn removes `.gitignore`; records actual LF/CRLF/mixed endings (scanning past the 64 KB sample boundary for long first lines) and restores original line endings cleanly even when `.gitattributes` overrides `core.autocrlf`.
- **SAVE lock, Preview launcher & Silent-TTS guard:** enforces live `SAVE` priority checks (including default-SAVE fallback and Fable-on-Claude) across `runJobSeat.refuse()`, Honey Climb, Ever-Buzz, Council rounds, Queen summaries (retaining Queen's 98% head ceiling), and Parallel QA without silent mid-run seat swaps; resolves Windows `.cmd` shims (`npm`/`pnpm`/`yarn`/`npx`) cleanly in Preview without `cmd.exe`, enforces strict command-shape validation (blocking `npx node@ver -e`, `deno run npm:node -e`, `python -Wmodule -c`, `python --check-hash-based-pycs ... -m`, unknown `--` flags, `py`/`pythonw`, and path-like version specs), and strips `NODE_OPTIONS` / risky runtime hooks case-insensitively; exposes `silentTts` from `voice.mjs`/`royal_sky.mjs` and fail-quiet playback gating in `web/voice.js` (with 5 status retries) + `web/royal_sky.js` + standalone headless scripts so automated/headless runs never speak aloud on desktop speakers while keeping Royal-Sky echo tracking intact.
- **Scheduler, secret masking, ReDoS hardening, media/archives & test reliability:** persists due scheduled-run claims before launching paid work so locked/full disks never trigger duplicate launches and retries post-turn result commits out-of-band; keeps paired phones authenticated when `lastSeenAt` writes fail; adds 15 executable/Office-macro extensions to chat file-open blocks; masks tokens behind raw/JSON-escaped ANSI codes and prefixed multi-line PEM blocks across 1-character stream splits; eliminates quadratic regex/scanner stalls across `secret_patterns`, `stuck_loop`, `chat_protocol`, `blind_review`, and `visual_critic`; validates PNG IDAT pixel payloads, skips leading MP4 `free`/`skip`/`wide` boxes, uses surrogate-safe `safeSlice()` across all 9 media modules, rejects invalid tar octal sizes and dangling `LongLink`/`PAX` headers, checks lone surrogates and live `speakBack` state in Royal-Sky, fixes the dynamic drive-path privacy test, and extends flaky loaded-integration waits to 60 s (`243/243` guards in `~1.37 s`, `0` new guard files, `1,553/1,553` guard mutations, `135` new tests in `tests/v1111_wave1.test.mjs` and `tests/v1111_wave2.test.mjs`).

## v1.1.10

**Full 4-model QA sweep: 103 fixes across data locking, safe storage, Undo/Git safety, SAVE lock, scanners, installer, media, voice & Royal-Sky**

- **Single-owner data folder lock, port retry & safe JSON storage:** adds an exclusive SQLite lock on `server.lock` (exit code `75`, 15 s startup wait) so two backend servers on the same data folder can never overwrite each other's chats; verifies a random per-launch readiness ID on `/api/health` before sending the access token and retries up to 3 ports cleanly on `EADDRINUSE` (exit code `77`); canonicalizes Windows data-folder mutex names across slashes, junctions, and default-path overrides; adds a shared 4-state `safe_json_store.mjs` contract across keystore, scheduler, plugins, Royal-Sky workflows, UI memory, browser store, account pool, remote devices, peer shares, web push, voice models, and storage hygiene so busy files return HTTP `409` instead of wiping saved data and corrupt files are backed up first without logging raw secret fragments.
- **Undo, Checkpoints, Proof Capture, Git & Browser data safety:** protects `.gitignore`'d files (checking old ignore rules in isolation), Windows case-only renames (by file identity), nested Git repositories (before, after, and live), pre-turn empty folders, and LF line endings on restore without altering bee merge commits; prevents proof capture from deleting a project's own numbered screenshots or Godot side files on inventory errors; reports deleted/replaced symlinks in scoped snapshots without overwriting replacements; validates all browser history/downloads DELETE selectors (with lockstep `?all=1` web callers), deduplicates saved MHTML filenames atomically, validates Royal-Sky settings atomically before mutating Dry-Run/queue state, and hardens Git staging/unstage/revert for leading-`-` filenames, unborn repos, and staged deletions replaced on disk.
- **SAVE lock, linear-time scanners, Start Work, Studio & secret masking:** enforces one shared Fable `SAVE`-lock gate across Queen, Coordinator, Scout, Lead pins, stall retries, and unattended scheduled `/o` / `/f` prompts without redirecting Scout to Fable; replaces backtracking regexes across `queen_pictures`, `design_rules`, `method_checks`, `studio_reports`, `council_stages`, and `wave_planner` with linear single-pass scanners; prevents cross-chat double Start Work runs, unifies `planned.md` reading/ticking in `plan_text.mjs` (BOM, fences, numbered lists, EOL preservation), narrows chat-protocol phrase matching, blocks project/department delete or thread moves during active work, closes all open council/QA records (including 1-round summaries) on crash/Stop, hardens CLI shims/verifiers/telemetry merging, masks all 7 `SECRET_TEXT` token families plus multi-line PEM private keys across streams and reports, and reuses surrogate-safe `safeSlice()` everywhere.
- **Installer upgrade path, update barrier, archives, media, voice & console hygiene:** preserves existing install locations on silent `/S /HMDHANDOFF` upgrades via quote-stripped `InstallLocation` fallback validated against `uninstall.exe`; adds a bounded single-winner teardown barrier in `update_gate.mjs` awaiting active media/worker stops before installing; validates tar header checksums, truncated entries, and combined file/folder entry caps in `untar.mjs`; validates PNG, JPEG, WAV, and MP4 structure (requiring non-empty `mdat` and capped part loops) in `media_shape.mjs`; isolates retired Sherpa voice workers, strips XML-illegal control characters and lone surrogates from Edge SSML, validates dictation PCM frames, adds sanitized browser-import profile warnings, returns `204` for missing `HEAD /assets/bee_buzz.*`, removes the ignored `<meta>` `frame-ancestors` directive and adds an inline SVG icon on Remote Companion, and adds 4 new + 2 extended guards (`DAT-20`, `DAT-21`, `HST-35`, `WRK-42`, `DAT-07`, `DAT-16`) plus 18 new regression suites (`337` suites total).

## v1.1.9

**`RoyalSwarm.db` & complete `hivemind` -> `RoyalSwarm` rename with seamless zero-copy switch-over**

- **Zero-copy database switch-over (`hivemind.db` -> `RoyalSwarm.db`):** on first launch, RSDS folds any pending WAL/journal frames cleanly (`wal_checkpoint(TRUNCATE)` + `journal_mode=DELETE`), commits the same file to `RoyalSwarm.db` via `linkSync`/`unlinkSync` (with safe linkless fallback), and restores WAL on open. Retries up to 15 s if another program holds the file (showing a plain-English message instead of creating a second database), handles interrupted commits and damaged databases safely without ever exposing an empty app over real chats, preserves non-empty conflicting legacy files in never-pruned `backups/legacy/*.superseded.*.bak` with a dismissible Settings notice, and keeps older `hivemind.db.last-good.bak` and `.hmdbackup` restores working seamlessly.
- **Complete literal `hivemind` -> `RoyalSwarm` cleanup with rollback & session compatibility:** renames `RoyalSwarm-mcp-none.json` (cleaning old empty stubs safely), `RoyalSwarm.lock` (honoring live legacy locks), `refs/royalswarm/seed/<id>`, `royalswarm-permission`, `x-royalswarm-*` headers, `ROYALSWARM_*` environment variables, `hmd_fold_royalswarm`, and web/Rust/script symbols — while preserving server-side rollback compatibility for rolled-back `v1.1.8` shells, dual-writing scoped bee variables and Godot capture flags for resumed sessions, reading the fresher per-seat browser usage file, and keeping vault/keystore encryption, `hmd/*` branches, and `.hmdbackup` sync compatibility untouched.
- **Permanent brand & migration guards (`DAT-18` & `DAT-19`):** adds `brand_names.guard.mjs` (`239/239` guards under `2,000 ms`) with an explicit audited allowlist (stale entries fail), `57` new migration/compatibility regression tests, and updated mutation coverage.
- **Note on downgrading:** if you manually reinstall `v1.1.8` or earlier after upgrading, the older build looks only for `hivemind.db` and will show older or empty chats; your `RoyalSwarm.db` stays untouched and upgrading back to `v1.1.9+` restores everything automatically.

## v1.1.8

**Royal-Sky upgrade: upstream Gerbzz/SkyStrike v0.3.1-v0.4.9 fixes, safer native input, exact name matching & request queue**

- **Native input safety & drag cancellation:** enforces a single `SendInput` gateway with reverse-order cleanup on partial sends and bounded release retries; releases held mouse buttons in place via RAII `Drop` (never yanking the cursor back), sending `OWN_INPUT` `Esc` before release only when both ends were signed controls, the target is still in front, no physical `Esc` was pressed in the last second, and no modifier keys are held; refuses out-of-bounds coordinates everywhere without clamping; fails closed if Windows enumeration returns an error or empty list; paces typing one character at a time in classic `Edit` / `RichEdit` fields; computes post-blackout screen-change pixel counts after every action; and caps signed ticket lifetimes natively at 20 seconds.
- **New Royal-Sky actions & tighter approval rules:** adds `hover`, numbered `drag`, targeted `type #N "text"`, and typed/workflow `stroke` paths (2-64 points, up to 400 moves, 10 s limit, always high-risk and locked, never AI-emitted, never sending `Esc`); clicks on `Document` surfaces now show red locked approval cards outside plain text editors (`notepad`, `wordpad`, `winword`, `onenote`); point-free scroll aims at the largest visible portion of the target window while keeping moving content scrollable; `focus` ranks exact title, app name (excluding untitled/desktop windows such as the taskbar), prefix, and substring across monitors; and long names preserve 120 cleaned characters for risky-word detection while signing an idempotent 60-character name.
- **Exact name matching, 5-request FIFO queue & cockpit polish:** adds local exact-name matching (with trailing dictation punctuation support, 8 px twin deduplication preserving badge numbers, and automatic AI fallback on large or incomplete trees), a RAM-only 5-request FIFO queue (`queue/next`, `queue/remove`, `queue/clear`) whose requests never reach logs or disk and pause on failure/Dry-Run/point highlights, automatic planner effort (`medium`) and 90 s timeout scaling for long multi-step requests, visible control/BiDi/zero-width character escaping and scrollable full text on approval cards, a 150 ms `F8` dwell check, and 19 additional Royal-Sky guard mutations (`49/49` passing).

## v1.1.7

**Full 4-model QA sweep: 65 fixes across vault safety, secret masking, Studio recovery, workflows, and desktop UI**

- **Data safety, vault & chat rescan hardening:** unreadable password vaults now return `VAULT_UNREADABLE` (503) instead of resetting or silently wiping saved logins, isolate failed writes, deep-clone before save, never regenerate keys during decrypt, let backups continue with an omitted-logins note, and offer an explicit "Start a new vault" rename-only recovery; chat rescan requires exact parsed session ID matching with a unique candidate (removing 64 KiB substring hijacks); corrupt browser data is backed up before reset and recovers per-field edits cleanly; process-owned temporary MCP folders are cleaned up automatically.
- **Secret masking everywhere:** extracts a cycle-free shared secret-pattern module covering GitLab (`glpat-`, `glwt-`, `gljsrt-`, `glhcat-`, etc.), Slack, npm, Hugging Face, and quoted YAML passwords across worker streams, SQLite, reports, and the Diffs tab (tracked, staged, untracked, and conflicted merge diffs keep filenames and headers while hiding secret contents); remote audit logs record safe route templates and scrubbed error reasons.
- **Start Work, workflows, Stop & routing accuracy:** Start Work passes `planRun` through retries, quota pauses, and update resumes without Direct Chat hijacks; Keep Branch no longer ticks live `planned.md` on unmerged work; workflow runs pause timeouts while waiting on cards or quota pauses, settle cancelled and failed turns strictly by run ID, convert multi-day weekly schedules to native comma cron, inject step roles, and refuse unsupported UTC or per-step model fields clearly; Stop and `END NOW` cancel messages still in send preparation; attachments validate before forking; double-clicks on grants and pivots are deduplicated; Direct Chat sessions bind to matching provider and model with synced Context Meter; voice waits through system notices and expires idle dictation sessions; Royal-Sky persists `show_numbers` and skips write-only seats.
- **Studio pipeline, Production Gate & subfolder repos:** adds a scoped repair path when a gate is closed only by unresolved findings; distinguishes missing files, real binaries, and unreadable/locked/UTF-16/oversized scripts symmetrically; persists leftover-file debt atomically across crashes and expired Resume calls; preserves `MTH-04` asset-limit debt across detector scans and permission errors; keeps outside changes as unclear without downgrading blocking rows or auto-reverting edits; fixes subfolder-repository ownership and leave-alone mapping while blocking `../` escapes; enforces >100 MB non-LFS checks against real staged blobs and genuine LFS pointers before job commits; hardens drawing exceptions and stand-in text/comment scanning while keeping finding IDs stable; adds one-click revocable HUD folder exceptions with server-picked drawing rules and no contract revision reset; enforces hard UTF-8 byte caps on Queen reports, emoji-safe truncation, sanitized Windows profile paths, and Antigravity `planned.md` support inside the main project folder.
- **Desktop UI polish & test hygiene:** restores the live "Queen Bee is thinking" row with real server start time across reloads; shows a slim in-page strip to revoke active exceptions while the gate is open; scrolls only `.choice-opts` inside long choice panels; wraps long error toasts inside the viewport; clears stale Allow buttons on `ERR_REVISION_MISMATCH`; fixes Live Usage percentage clipping and keeps the Protocol "Set up" button accessible at `1080x680` and wider widths; explains unticked >50 MiB files on Check Again and clarifies all-locked Files cards; refreshes Job Review on merge 409; enforces the standalone `<2,000 ms` guard-speed gate before concurrent test runs and eliminates test temporary-folder leaks.

## v1.1.6

**Studio job review questions, full Lead reports, shared folder ownership, contract false-alarm fixes, honest Proof Seals & >100 MB Git protection**

- **Queen review choice cards always appear:** Studio job reviews now deliver Queen Bee's clickable choice cards right after the job ends (for ready, read-only, and failed jobs), pause automatic rework whenever Queen is waiting on your answer, and preserve choice cards on early failure reviews.
- **No more silent 4,000-character Lead report cuts:** raises Lead-to-Queen report summaries to 48,000 characters with explicit cut markers, budgets the complete Queen review prompt (instructions, notes, and department reports) strictly in UTF-8 bytes per runner, reads cross-department shared-request worker replies from the right department chat, lists every failed department on job failure, and persists dropped-work notices across restarts.
- **Shared folder grants & clearer cross-department requests:** uses one shared folder-grant matcher across Studio and batch audits so folder grants match descendant files while never crossing into another department's owned folders, clarifies that shared file requests execute in the owning department rather than granting verbal write permission, and stops zero-edit routed requests after one launch.
- **Production Contract false-alarm fixes & narrow exact-file exceptions:** limits generic words like `"FOOD"`, `"ITEM"`, and `"SPRITE"` to non-comment text-drawing lines, skips test files for text-only detectors, compares findings against each job's starting state by line content so pre-existing fallback code never blocks unrelated edits while newly introduced stand-ins and Checkpointed leftovers are always caught, preserves unresolved blocking debts past cap limits, adds nested engine-root HUD folders to new contract proposals, and adds an `"Allow These Exact Files"` button (1-40 exact files only, last button so hotkey `1` never triggers it) that revokes itself automatically if no worker launches.
- **Honest Proof Seals & incomplete-job Merge safety:** stops stamping `"proven"` on jobs with unfinished, blocked, or failed departments/tasks, shows a red `"Not complete"` chip and warning list on partial job cards, and asks for explicit confirmation before merging incomplete work while leaving waiting pictures and Keep-branch untouched.
- **Protects Git from files over 100 MiB:** locks non-LFS files over GitHub's 100 MiB limit on the unsaved-files card, keeps 50-100 MiB files out of Select All (and clears automatic ticks if a small file grows over 50 MiB across Check Again), and checks all newly introduced Git objects before worktree integration and merge.

## v1.1.5

**Queen handoff continuity, Copilot sign-in accuracy & Hive View footer fixes**

- **Resumed Queen sessions always see handoffs and system notices:** a new handoff message since Queen Bee's last reply now starts a fresh Queen session so the full handoff is read instead of resuming stale session memory; normal system notices since her last turn are carried into resumed deltas within the 1,200-byte cap; and historical failed-login Studio cards are clearly marked as historical when that CLI is already signed back in (while preserving real project API error text).
- **Accurate GitHub Copilot sign-in detection:** stops marking Copilot signed in from comment-only `.copilot/config.json` stubs or plain `gh` CLI `hosts.yml` logins; checks non-secret login metadata (`logged_in_users` / `loggedInUsers`, `last_logged_in_user` / `lastLoggedInUser`), Copilot hosts/apps files, and token variables while masking all values before decoding.
- **Tighter login-failure filtering:** prevents false sign-outs from quoted README/test prose, multiline MCP 401 errors, and another CLI's named login messages.
- **Hive View footer counts paused and failed rooms separately:** stops folding paused and failed departments into `idle`, naming each non-zero state cleanly while keeping filter chips unchanged.

## v1.1.4

**Login health, automatic mid-job failover, true read-only audits & honest UI**

- **Claude login health & proactive expiry warnings:** reads Claude credential login state and expiry time without touching tokens, shows an amber countdown within 7 days and red within 48 hours with a one-click Sign in button, warns before starting a Studio job if the login will end during the run, and shows a red signed-out banner at the top of Model Controls the moment a login ends.
- **Automatic auth failover & job parking:** detects CLI login failures even when returned only in answer text or event streams, automatically moves Lead, Queen, and worker turns to the next allowed seat (strictly respecting SAVE, disabled models, caps, and pinned seats), and pauses the job keeping every finished worker report when no Lead seat is free so Resume picks up straight at Lead review.
- **True read-only Studio jobs:** read-only audits skip the unsaved-files card, Git commits, snapshots, worktrees, Wax/Proof Seals, and Merge/Keep actions, force every task read-only, skip `planned.md` edits (except signed Start Work completion ticks when clean), and close cleanly reporting that no files were changed.
- **Full Lead reports & shell-aware read-only routing:** Leads receive newline-preserved reports up to a shared 24,000-character review budget (48,000 for Antigravity) with per-job spilled report files accessible via `--add-dir`, read-only tasks that need shell/git commands route automatically to Codex read-only sandbox, and superseded `[blocked]` results stop repeating across later rounds.
- **Honest folder cards, Bees panel, checklists & sidebar:** keeps `AppData` and system folders blocked while posting a clear system explanation whenever a requested folder card is refused or missing; counts only truly busy departments in `Studio · N active` and Hive View's footer; replaces stale `Working...` text on blocked/failed departments; settles Studio step checklists on finish, failure, stop, and pause; numbers Model Controls in one gap-free visible priority order with routing tooltips; and labels Finished Bees with both listed and all-time counts.

## v1.1.3

**Splash screen glow shape & polish fixes**

- **One unified circular glow:** matched the warm honey-gold outer halo, inner glow, seam bloom, and electric bluish-white strike aura to one circular shape (`circle closest-side`) centered on the hive tower, removing the mismatched wide horizontal oval vs inner circle shapes.
- **Synced breathing pulse:** removed staggered CSS `animation-delay` offsets between glow layers, aligned the canvas breathing clock to splash boot time, and held canvas breathing steady when `prefers-reduced-motion` is enabled.
- **Clean lid edge:** stopped painting a gold seam bloom bar on row 0 (the solid top lid edge).

## v1.1.2

**Splash screen lightning & glow fix**

- **Every layer seam lights up intensely:** restored full-hive electric bluish-white glow across all 8 layer seams and all 26 hive openings during every strike instead of confining the glow to a few localized spots.
- **Overpowering bluish-white power surge:** the warm orange ambient glow briefly yields during each lightning strike while the wide electric aura, bloom, seam spill light, and porcelain floor reflection surge bright bluish-white, snapping straight back to warm honey-gold between strikes (without darkening the honey slabs or dulling the crown).
- **Faster, more energetic lightning:** shortened stroke, restrike, leader-hop, flurry-gap, and spark timings and re-jittered live bolts every frame so flashes snap with sharp high-voltage energy.

## v1.1.1

**Finished Bees keeps all your bees**

- **Queen Bee no longer takes their place:** her own turns filled more and more of the 500 places in Finished Bees. She now has a separate limit of 60 turns, and the last turn of each chat is kept first. All 500 places belong to your finished bees again, and waiting or working bees do not use them up.
- **The total counts your older bees too:** the first start after this update looks once through your chats, Studio tasks, usage records, old backups and the HiveMind plugin, and adds the bees that were never counted. Each bee counts once. Nothing in those files is changed.
- **What does not come back:** bees that were already dropped from the list are counted, but their cards cannot be restored.

**Files Not Saved in Git: every button answers**

- **The card keeps itself up to date:** when the bee that was writing is done, Save to Git opens by itself and your ticks stay. Until then the button says why it is shut, and the card names the bees that wait.
- **No click gets lost:** a new message arriving while you pressed a button could swallow the click. That is fixed for every button and link in the chat, also right after typing in the chat box.
- **No silent buttons:** a button says what it is doing, and an answer that does not come is reported. Check Again shows the time and what changed. A card that is no longer needed says so and goes away.
- **Cancel always works,** also while another answer is still running.
- **Less waiting:** a bee that would now be alone in the project folder starts there by itself, and the app tells you.
- Nothing is saved without your ticks, and files that look like secrets stay locked, as before.

**Links in chat**

- **Links to files whose folder has spaces work:** you see only the name of the link, and a click opens the picture or file. This also works for brackets in a folder name, several links on one line, and reading aloud.

**Easier to read**

- **Small headings are pills:** the headings in Live Usage, Model Controls and Bees, and Imported Chats on the left, now stay readable on any background picture.

**Faster turns and less context bloat**

- **Small edits get small checks:** a routine edit runs the checks of what it changed, with at most 4 full-window proof shots, and only when the task asks for visual proof.
- **Simple tasks stay simple:** test files and docs no longer make a task count as hard, and bees on other tools are no longer told about skills that only work in Antigravity.
- **Queen Bee reads big files in parts:** raw chat transcripts of the command-line tools stay out of her session. If one gets in all the same, the next turn starts a fresh session.
- **A full session is replaced cleanly:** a Queen session that grew too big is not resumed again. The new one starts from your chat, with a short recap of what the old one knew: her notes, the files she read and what her bees reported. Your messages are never touched.
- **Compact now works at once:** the context meter drops right away, also when there is nothing left to shorten in the chat itself.

**No arbitrary time limits on Queen Bee, Leads or councils**

- **Work decides, not a clock:** the default time limits are gone. Every 2 minutes the app checks for new reads, results, answer text or thinking, also when the model hides its thinking.
- **Loops still end:** 5 checks that find only repeated steps or text, with no new work between them, stop the run. So does an hour of nothing but status messages. The limit for a run that goes silent stays.
- **No wrong guesses:** when the app cannot measure whether a silent run is still busy, it waits one more time instead of calling it idle.
- **Your saved setting:** a Queen and Lead limit of 900 seconds, the old default, is switched to 0 (off) once. Any other number stays, and so does 900 if you pick it again.

**Upgraded splash screen**

- **Cleaner picture:** the back fold of the crimson carpet is repaired and runs to a clean point, and the names on the tiles are tucked under it.
- **The gold stays:** the warm honey-gold glow keeps its strength under every lightning strike. A strike only adds light.
- **Deeper holes, new lightning:** holes that light up show deep, shaded walls. Thin bolts jump from hole to hole and around the crown to its tips, and never cross the gold band or the rubies.

## v1.1.0

**Royal-Sky: control your other Windows programs by voice or typing, one approved step at a time**

**The new Royal-Sky tab**
- **Say it or type it:** click, type, press keys, drag, scroll, bring a window to the front, or open a web page. Short commands work at once and need no AI. A free sentence becomes a list of steps from an AI you are signed in to.
- **Show Numbers:** every button and field of the window gets a number, so "click 11" is enough.
- **Live preview:** a still picture of the screen with the numbers, the black areas and a ring where the next click would land.
- **Workflows:** save steps with fields such as `{{name}}` and fill them in when you start them.
- **Speak Back:** Royal-Sky says what it does, and does not take its own voice for a command.
- **Graphics card badge:** shows the card that Windows reports (AMD, NVIDIA or Intel).

**Safety**
- **Dry-Run first:** every start and every Resume begins in Dry-Run, where nothing is clicked or typed.
- **You approve every step:** easy steps of one plan can be approved together. Payments, sign-ins, passwords, links, Enter, command lines, code editors, system tools, the taskbar, unknown programs and places, Send and Delete are always asked one by one, with a mouse click. Password fields are never clicked.
- **Secrets are black:** password fields, password managers and windows that could not be checked are painted black before the picture exists. The picture is never saved and never sent to an AI.
- **Nothing is clicked on a changed screen:** the place is compared with the picture you approved, once more right before the click. If you move the mouse meanwhile, the step ends.
- **Stops at once:** `Esc` twice, the red button, the word "stop" or End Now. An approval from before the stop is void, and Resume never continues an old step. Dry-Run works at once too, also while a step runs.
- **Links:** only public `https://` addresses open. "open https://example.com" needs no AI, and an unsafe address is refused at once with the reason. Where a site forwards you afterwards is up to your browser. No new network port.
- **Administrator windows:** they are always marked, also when the app itself runs as administrator.

**Also better**
- **Dialogs stay inside the window:** Settings and every other dialog fit a small window at a high zoom too, and a long message scrolls instead of being cut off.

**Under the hood**
- Four new design rules (SKY-01 to SKY-04), each with an automatic check. The marks are drawn inside the app window: there is no second window over your screen.
- Built directly on Gerbzz/SkyStrike (MIT) — Royal-Sky is based directly on Gerbzz's work, adapted with minor tweaks and integrated into RSDS. See THIRD_PARTY_LICENSES.md, section 7.

## v1.0.0

**First release of Royal-Swarm Desktop Studio: the clean third-generation relaunch of the original multi-CLI studio engine**

**New name**
- **Royal-Swarm Desktop Studio (RSDS):** new name, new splash picture with the regal crown and the crimson carpet, and a new home on GitHub.
- **Your data comes along:** the first start copies chats, settings, keys, attachments, notes, Browser sign-ins and the newest backups from Hivemind Desktop. The copy happens once. From the old folder, only files whose copy was checked one by one are removed, and only after the copied database passed its full check. Everything that was not copied stays there: bee worktrees, older backups, AI models. A file that was locked is copied at the next start. If anything is in doubt, the old folder stays exactly as it was.
- **Replaces Hivemind Desktop by itself:** the setup closes the old app, removes it with its shortcuts, keeps your Start with Windows choice, and opens the new app after a silent update.
- **Light on the crown:** on the start screen a soft champagne glint wanders over the crown and its rubies. It is off with reduced motion.

**Bees and Queen Bee**
- **Real activity monitoring:** every 10 minutes the app checks what a bee really did. Work keeps it running for hours, and two empty checks in a row end it with the true reason.
- **Bees panel in 4 bands:** Queen Bee, queued, active and finished bees, grouped by project. Problems are never hidden in a folded group.
- **Smart Routing commands:** `/review`, `/research`, `/image` and `/chart` pick a model that can do the job. Ordinary words never start anything.

**Councils and checks**
- **Three councils you can configure:** Fast Action Council (FAC), High Council (HC) and Queen's Royal Council (QRC), with your own models, effort and rounds.
- **Shared-Plan Co-Editing:** the last round writes one plan together, and only a seat that approves the exact final text counts as signed.
- **Parallel Check and Live QA:** several models check one frozen commit at the same time while a hidden browser tests the running app. One list comes out, and a fix starts only on your click.
- **Blind Review leaves secrets out:** files and lines that look like keys or passwords are named, but never sent to the reviewing model. Councils already did this.

**Media**
- **Local Media Studio v2:** import characters and scenes from a project or a chat, make picture batches on your own GPU, upscale pictures, and export with the processor or the graphics card.
- **Connections:** Kling with your own API key, Higgsfield credits, ComfyUI on this PC, and Grok Build as a worker. A paid run always needs your own click.

**Window**
- **Clean Alt-Tab:** animations stop the moment another window comes to the front, and unused drawing layers are gone, so no stripe of an old picture stays on screen.
