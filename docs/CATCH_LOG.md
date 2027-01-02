# Catch log

What the code audit before each release caught, and what now keeps it from coming back. For people who plan a release. It is never part of a prompt.

- **Origin:** `first-pass` is in the first build. `repair-induced` was found in a later round because an earlier repair was wrong or incomplete.
- **Classes:** 1 something changed during a wait; 2 right steps, wrong order; 3 a path or field was forgotten; 4 shared safe path or clean-up skipped; 5 approved plan not followed; 6 two parts disagreed about the same data; 7 file parser too trusting.
- **Defense:** tests are in `tests/` (names without `.test.mjs`), guards in `tests/guards/`, cards in `docs/BUILDER_CARDS.md`. A version in brackets says when a later release added it.
- **New rows:** one per catch, after each audit round. A class that comes back needs a shared helper or a guard, not one more single fix.

| Release | Audit Round | Origin (first-pass / repair-induced) | Class (1-7) | Summary | Permanent Defense (Helper / Guard / Test / Card / NO_NEW_GUARD_REASON) |
|---|---|---|---|---|---|
| v1.2.0 | R1 | first-pass | 4 | P1-1: facts written by the Queen skipped the second secret filter, and a stubbed test hid it | Guard `data_safety:scrub-never-off`, helper `combineScrub()` (v1.3.1) |
| v1.2.0 | R1 | first-pass | 6 | P1-2: the marker of the last read message was looked up in the wrong list, so a paid sync ran again | Test `v120_smart_compact` |
| v1.2.0 | R1 | first-pass | 2 | P1-3: handoff files were deleted and events sent before the save succeeded | Test `v1112_agy_import_regression`, card STORE |
| v1.2.0 | R1 | first-pass | 3 | P1-4: a resumed Codex run that did not name its session lost its usage data | Test `v120_context_real` |
| v1.2.0 | R1 | first-pass | 2 | P1-5: marks were taken out after the secret filter, which joined a split key; the first repair was incomplete and failed again in R2 | Helper `cleanUntilStable()`, guard `data_safety:scrub-never-off` (v1.3.1) |
| v1.2.0 | R1 | first-pass | 3 | P1-6: the result of a workflow run was lost when the store started on a locked file | Test `v200_phase2_workflows` |
| v1.2.0 | R1 | first-pass | 1 | P2-7: a message that arrived during the sync was folded unread, and a test expected exactly that | Test `v120_smart_compact` |
| v1.2.0 | R1 | first-pass | 3 | P2-8: the usage of a whole run was taken for the size of the window | Test `v120_context_real` |
| v1.2.0 | R1 | first-pass | 1 | P2-9: an old message list was used after a manual compaction | Test `v120_smart_compact` |
| v1.2.0 | R1 | first-pass | 2 | P2-10: the size limit was checked before the new version number was known | Test `v120_project_memory` |
| v1.2.0 | R1 | first-pass | 3 | P2-11: a resumed session lost its pinned model | Test `v120_context_dispatch`, card RUNS |
| v1.2.0 | R1 | first-pass | 4 | P2-12: three small ones: endless wait at shutdown, temp folders left behind, an id in a URL without encoding | Guard `worktrees:owned-temp` (v1.3.0), card WEB (v1.3.1); shutdown: NO_NEW_GUARD_REASON: one place, now with a time limit |
| v1.2.1 | R1 | first-pass | 1 | U1: a local edit during the restore was overwritten by the older server answer | Test `v121_qa_browser_voice_update`, card WEB (v1.3.1) |
| v1.2.1 | R1 | first-pass | 1 | V1/V2: the order of answers was checked after the state had changed, so an old answer undid a mute | Test `v121_qa_browser_voice_update`, card WEB (v1.3.1) |
| v1.2.1 | R1 | first-pass | 5 | B2: line endings were handled differently from the plan, and a test expected it; kept after review, because the planned way could stop Undo | NO_NEW_GUARD_REASON: reviewed decision, pinned by `v121_qa_context_memory` |
| v1.2.1 | R1 | first-pass | 2 | H2: key names were normalized too late, so a side key became an arrow shortcut | Test `v118_royal_sky` |
| v1.2.1 | R1 | first-pass | 1 | R2: two equal requests during the first picture both entered the queue | Test `v118_royal_sky`, card WEB (v1.3.1) |
| v1.2.1 | R2 | repair-induced | 1 | R2 again: after the first repair, A, B, A lost the last A | Test `v118_royal_sky`, card WEB (v1.3.1) |
| v1.2.1 | R3 | repair-induced | 1 | R2 a third time: failures in another order brought a failed request back; each request now has its own record | Test `v118_royal_sky`, card WEB (v1.3.1) |
| v1.2.1 | R1 | first-pass | 3 | R3: folding the workflows lost the edited name and steps | Test `v118_royal_sky`, guard `royal_sky:dry-run-and-lock` (v1.3.1) |
| v1.2.1 | R1 | first-pass | 5 | R4: two labels close to each other counted as one, the plan said ask | Test `v118_royal_sky` |
| v1.2.1 | R1 | first-pass | 7 | M3: a video header with an empty or extra entry passed; the first repair was incomplete and failed again in R2 | Test `v121_qa_media_launch`, card MEDIA |
| v1.2.1 | R1 | first-pass | 2 | S1: the server trimmed before it checked; in R2 the page turned out to do the same | Test `v118_royal_sky`, card WEB (v1.3.1) |
| v1.3.0 | R1 | first-pass | 3 | 1: a working copy on another branch was taken for a spare one and could be deleted | Guard `worktrees:contained` |
| v1.3.0 | R1 | first-pass | 4 | 2: the trash was emptied without proof that the app had filled it | Guard `worktrees:project-local-and-parked`, receipt per folder |
| v1.3.0 | R1 | first-pass | 3 | 3: a repository inside an ignored folder was lost when a copy was put away | Guard `worktrees:project-local-and-parked` |
| v1.3.0 | R1 | first-pass | 4 | 4: temp folders without an owner were offered for deletion, and freed space was counted twice | Guard `worktrees:owned-temp` |
| v1.3.0 | R1 | first-pass | 4 | 5: a link could reach files in a working copy past the strict file rule | Guard `worktrees:contained` |
| v1.3.0 | R1 | first-pass | 1 | 6: an older storage answer replaced a newer one | Test `v130_worktrees_and_storage`, card WEB (v1.3.1) |
| v1.3.0 | R1 | first-pass | 3 | 7: when deleted art could not be read, the merge went on without asking | Guard `methods:checklist-one-click` |
| v1.3.0 | R1 | first-pass | 3 | 8: the last retired picture was asked for again | Guard `methods:checklist-one-click` |
| v1.3.0 | R1 | first-pass | 6 | 9: the card showed less than what was saved | Guard `methods:checklist-one-click` |
| v1.3.0 | R1 | first-pass | 1 | 10: an approval was a plain yes, so files or departments could change while the card waited | Guard `studio:one-grant-judge`, helper `studio_approval.mjs` |
| v1.3.0 | R1 | first-pass | 3 | 11: an upgrade could approve over an edited contract, unusual paths were missed, and typed text was lost | Guards `methods:server-only-grants`, `methods:checklist-one-click` |
| v1.3.0 | R1 | first-pass | 1 | 12: two Send now clicks could start two runs, each with its own deadline | Guard `workers:rolling-messages` |
| v1.3.0 | R1 | first-pass | 6 | 13: two different functions had the same name | NO_NEW_GUARD_REASON: one-off, renamed to `quoteStoppedReply()` |
| v1.3.0 | R1 | first-pass | 3 | 14: a test run passed although its temp folder stayed behind | Guard `worktrees:owned-temp` |
| v1.3.0 | R2 | repair-induced | 2 | A copy on another branch that had also lost its Git link could still be removed | Guard `worktrees:contained` |
| v1.3.0 | R2 | repair-induced | 2 | The receipt was checked before deleting, but not before bringing a folder back | Guard `worktrees:project-local-and-parked` |
| v1.3.0 | R2 | repair-induced | 4 | Two older clean-ups still deleted temp folders by age alone | Guard `worktrees:owned-temp` |
| v1.3.0 | R2 | repair-induced | 1 | A merge used the branch name, which could move after the check | Guard `worktrees:project-local-and-parked` |
| v1.3.0 | R2 | repair-induced | 6 | Approved files were pooled over departments, and some mode changes kept the old approval | Guard `studio:one-grant-judge` |
| v1.3.0 | R2 | repair-induced | 3 | A message in handover did not count toward the queue limit | Guard `workers:rolling-messages` |
| v1.3.0 | R3 | repair-induced | 6 | Deletions were checked on one commit and another one was merged | Guard `worktrees:project-local-and-parked` |
| v1.3.0 | R3 | repair-induced | 3 | A retry without its department lead still pooled the approved files | Guard `studio:one-grant-judge` |
| v1.3.0 | R3 | repair-induced | 3 | The first Alt+Enter went past a full queue | Guard `workers:rolling-messages` |
| v1.3.1 | R1 | first-pass | 1 | Royal-Sky save, edit, and preview races: A-B-A edit during save, approved-step edit input teardown, and stale preview landing after input edits | Tests `v118_royal_sky`, guard `royal_sky:dry-run-and-lock`, card WEB |
| v1.3.1 | R1 | first-pass | 2 | Multi-secret reconciliation in `secret_cleaner.mjs` picked the shorter single reading, dropping a second secret redaction | Helper `cleanUntilStable()`, test `v131_secret_cleaner`, guard `data_safety:scrub-never-off` |
| v1.3.1 | R1 | first-pass | 4 | `fresh_start.mjs` note lines used single-pass replace and `scrub: null` could crash | Helper `cleanUntilStable()` + `combineScrub()`, test `v131_secret_cleaner`, guard `data_safety:scrub-never-off` |
| v1.3.1 | R1 | first-pass | 4 | `worker_return.mjs` bypassed `cleanUntilStable` and Studio did not pass its stored-key scrubber into returns, failures, and reports | Helper `cleanUntilStable()` + `combineScrub()`, tests `v131_secret_cleaner`, `v2120_studio_loops`, guard `data_safety:scrub-never-off` |
| v1.3.1 | R1 | first-pass | 4 | `stuck_loop.mjs` crashed on `scrub: null`, and `DAT-23` missed parenthesized and optional-chain no-op cleaner forms | Helper `combineScrub()`, guard `data_safety:scrub-never-off`, test `guards_mutation` |
| v1.3.1 | R1 | first-pass | 3 | `builder_brief.mjs --strict` counted `tests/**` as extra files, missed glob/folder patterns, and `design_rules.mjs` duplicated `uncoveredFiles` | Test `design_rule_resolver` |
| v1.3.1 | R2 | repair-induced | 4 | Studio `blockedByWorker` branch passed raw `r.reason` into `giveBack` and overwrote cleaned `ret.blocked` | Test `v2120_studio_loops`, helper `neutralizeReturnLabels()` |
| v1.3.1 | R2 | repair-induced | 7 | `DAT-23` `SAME_TEXT` and optional-chain regexes false-flagged real cleaners like `(s) => (s).replaceAll(...)` and `scrub?.(s) ?? s.replaceAll(...)` | Guard `data_safety:scrub-never-off`, test `guards_mutation` |
| v1.4.0 | R1 | first-pass | 3 | HST-20: the council cards and the Royal Council confirmation did not show which seats use Lightning or its extra quota | Guard `model_catalog:codex-service-tier`, test `v132_codex_lightning_ui` |
| v1.4.0 | R1 | first-pass | 6 | A Codex session without a recorded speed was taken for normal speed, although `config.toml` could have started it fast | Guard `model_catalog:codex-service-tier`, test `v132_codex_lightning` |
| v1.4.0 | R1 | first-pass | 3 | A help check that timed out once ended a warm Lightning session and forced a cold start | Guard `model_catalog:codex-service-tier`, test `v132_codex_lightning` |
| v1.4.0 | R1 | first-pass | 3 | An effort change before the speed data was loaded was refused in Direct chat and dropped Lightning on an action card | Guard `model_catalog:codex-service-tier`, test `v132_codex_lightning` |
| v1.4.0 | R1 | first-pass | 1 | A second quick click on the Lightning switch used the state from before the first save | Guard `model_catalog:codex-service-tier`, test `v132_codex_lightning_ui`, card WEB |
| v1.4.0 | R1 | first-pass | 3 | The first start with an empty model cache did not read the Codex speed data | Guard `model_catalog:codex-service-tier`, test `v132_codex_lightning` |
| v1.4.0 | R1 | first-pass | 3 | Worker cards in the chat did not show the Lightning badge | Guard `model_catalog:codex-service-tier`, test `v132_codex_lightning_ui` |
| v1.4.0 | R1 | first-pass | 5 | A release with new features was numbered as a patch, which also skipped its README gallery section | NO_NEW_GUARD_REASON: renumbered to v1.4.0; `gates:release-readme-gallery` checks the gallery of the chosen number |

Not counted: v1.3.0 R2 also found a new test file that was missing from the test list. `scripts/test_tiers.mjs --check` reports that by itself.
