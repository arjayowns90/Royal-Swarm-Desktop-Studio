# Builder cards

Short checks for one area of the code. A bee gets at most two of them next to its design rules, picked by the files it owns (`server/design_rules.mjs`). `node scripts/builder_brief.mjs --files <a,b>` prints the same for a session outside the app.

These are reminders for judgement calls, not rules. Rules and their guards are in `docs/DESIGN_RULES.md`. For a bug that comes back: fix the shared helper first, then extend a guard, then add a behaviour test. Only what is left becomes a bullet here. At most 7 cards with 6 bullets and 700 characters each: a new bullet replaces an old one, and a bullet that a guard fully covers is deleted.

## Card: WEB
- Files: web/*.js
- After each `await`, check it is still the same request, item and open form before the first state change.
- What the user typed or changed during a wait wins, field by field. Clear a form only if it still holds what was sent.
- Several requests at once: one record each, never one "last" variable.
- A redraw, fold or reopen keeps every open field.
- Send what was typed (the server checks it). Use `encodeURIComponent()` for every value in a URL.
- Test late, reversed, failed, duplicate and A-B-A replies, and one for a closed view.

## Card: STORE
- Files: server/*_store.mjs, server/keystore.mjs, server/password_vault.mjs, server/account_pool.mjs, server/scheduler.mjs, server/workflows.mjs, server/plugins.mjs, server/peer_collab.mjs, server/remote_gateway.mjs, server/ui_memory.mjs, server/storage_hygiene.mjs, server/backup_sync.mjs, server/voice_models.mjs, server/v2_routes.mjs
- Only a missing file means empty: open small JSON files with `createSafeJson()`. Write every file through `server/atomic_file.mjs`, never with a private copy of it.
- A refused change must not come back after a later save or a restart.
- Save the claim before paid work starts. If saving the result fails, retry the save, never the work.
- Refuse a delete whose selector is missing.
- Delete files and send events only after the save succeeded; check limits on the final state.
- No local paths and no `JSON.parse` text in errors or logs.

## Card: FILES
- Files: server/checkpoints.mjs, server/git_ops.mjs, server/git_worktrees.mjs, server/scoped_snapshots.mjs, server/uncommitted_files.mjs, server/proof_capture.mjs, server/hill_climb.mjs, server/legacy_*.mjs
- Call `parentInsideRepo()` before a step that overwrites, unstages or deletes.
- Delete only what this run provably made. A failed inventory deletes nothing.
- Names that differ only in letter case may be one file.
- Restore the line endings that were on the disk.
- Test a file named `-x.txt`, a repo without commits, a project in a subfolder and a nested repo.

## Card: RUNS
- Files: server/orchestrator.mjs, server/router.mjs, server/studio.mjs, server/scheduler.mjs, server/workflows.mjs, server/council*.mjs, server/parallel_qa*.mjs, server/hill_climb.mjs, server/cycle_engine.mjs, server/runners.mjs, server/update_gate.mjs, server/smart_compact.mjs, server/royal_sky.mjs
- Check the live seat and SAVE again after the last wait, right before the launch.
- A gate refuses or pauses. It never swaps the seat silently.
- Take the lock before the first `await`.
- Settle by run ID on every exit: finish, fail, Stop, crash and pause.
- Carry pins, `planRun` and `readOnly` through retry and resume.
- Never show partial or paused work as done.

## Card: TEXT
- Files: server/secret_patterns.mjs, server/chat_protocol.mjs, server/stuck_loop.mjs, server/blind_review.mjs, server/visual_critic.mjs, server/studio_reports.mjs, server/method_checks.mjs, server/wave_planner.mjs, server/plan_text.mjs, server/context_meter.mjs, server/discovery.mjs, server/queen_pictures.mjs, server/project_memory.mjs, server/smart_compact.mjs, server/royal_sky_dsl.mjs, server/rotation_recap.mjs, server/secret_cleaner.mjs
- Secret shapes live only in `server/secret_patterns.mjs`.
- Take marks out of a text only with `cleanUntilStable()`; cut last.
- Cut with `safeSlice()`, and with `clipMiddleBytes()` for a limit in bytes.
- Add every new scanner to the growth table in `tests/v1110_wave2_scanners.test.mjs`.
- Quotes, code blocks and comments never trigger an action.
- "Could not read" is never "clean".

## Card: EXEC
- Files: server/subprocess.mjs, server/runners.mjs, server/worktree_preview.mjs, server/hill_verify.mjs, server/live_test.mjs, server/cli_*.mjs, server/local_open.mjs, server/terminal.mjs, server/update_installer.mjs, server/agy_metadata.mjs
- Allow whole command shapes and refuse unknown flags.
- Find programs with `resolveExecutable()` and start them without a shell.
- Previews get their environment from `safePreviewEnv()`.
- Compare the names of environment variables without letter case.

## Card: MEDIA
- Files: server/media_*.mjs, server/untar*.mjs, server/voice_models.mjs, server/image_metrics.mjs, server/comfy_*.mjs, server/provider_*.mjs, server/edge_tts.mjs
- Check the payload, not only the header.
- Check the declared count and that reading ends at the exact box end.
- Cap every size, count and loop that comes from a file.
- A file that is cut off is a failure, not a short file.
- Test files that are valid but unusual.
