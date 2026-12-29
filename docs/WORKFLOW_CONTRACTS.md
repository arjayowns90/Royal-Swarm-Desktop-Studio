# Royal-Swarm Desktop Studio - Workflow Contracts

One page with the exact formats and limits that Royal-Swarm, its bees and the global skills share. The code holds the same
numbers as constants. The guards read the tables on this page and compare them with the code, so neither side can change
alone. The rules that explain why are in [DESIGN_RULES.md](DESIGN_RULES.md).

Rule for editing: change the code constant and the table row in the same edit, then run `node scripts/run_guards.mjs`.

## 1. Fresh Start note (CTX-05)

A Fresh Start replaces a long chat with one short note. The chat stays the same chat. The old messages are archived first.

The note has exactly these four sections, in this order:

1. `## Done` - what is finished, and the proof for it.
2. `## Left` - what still has to be done, most important first.
3. `## Decided + Why` - every decision that still counts, each with its reason. The user's own words stay exact quotes.
4. `## Open` - open questions, risks and things nobody checked yet.

| Constant | Value | Where | Meaning |
|---|---|---|---|
| `FRESH_NOTE_MAX_BYTES` | 6144 | server/fresh_start.mjs | Largest note, in UTF-8 bytes |
| `FRESH_KEEP_MESSAGES` | 2 | server/fresh_start.mjs | Latest messages kept word for word beside the note |
| `FRESH_NUDGE_TOKENS` | 200000 | web/context_widget.js | The nudge shows at this measured size |
| `FRESH_NUDGE_SHARE` | 0.6 | web/context_widget.js | or at this share of the real window, whichever is lower |
| `FRESH_NUDGE_STEP_TOKENS` | 100000 | web/context_widget.js | A dismissed nudge returns only after this much more |

- Drafting is one fresh, read-only run. The only files it gets are copies of the chat in a temporary folder, with secrets
  removed before they are written. The folder is removed afterwards. When Windows still holds a file, the next start of
  Royal-Swarm removes folders that are older than one hour. If the draft fails, nothing changes.
- Only the server writes lines that start with "The user said:" or "Checked by Royal-Swarm:". Such a line in a draft is taken
  out and counted.
- The user can edit the note. Nothing changes before the user clicks Apply.
- Apply is refused when the chat changed after the draft, or while something runs or waits for an answer.
- The old messages must be archived (exactly one more archive entry) before anything is replaced. In SQLite the archive entry,
  this check and the new messages are one transaction, so a failed save leaves no entry behind.
- No draft starts under WIND DOWN, END NOW or while an update waits.
- The note is never shortened by a later compaction, and every new prompt carries it in a section of its own.
- No file is written into the project.

## 2. Worker return (HST-14)

Every bee that finished a task ends with these lines. A blocked bee adds the last one, and it stays the final line.

```text
Changed: <files>
Proof: <the check that really ran, and its result>
Still open: <what is not done or not checked, or "nothing">
BLOCKED: <the one question that stops the work>
```

| Constant | Value | Where | Meaning |
|---|---|---|---|
| `RETURN_LINES` | Changed, Proof, Still open | server/worker_return.mjs | The three lines, in this order |
| `RETURN_BLOCKED_MARK` | BLOCKED: | server/worker_return.mjs | Only valid as the final line |
| `RETURN_LINE_MAX_CHARS` | 400 | server/worker_return.mjs | Longest text kept per line |

- `Changed:` is written by the server from the real difference. What a bee claims there is ignored.
- `Proof:` is the bee's own claim, so it is always shown as "worker says".
- A line the bee left out is shown as "not given". Nothing is invented for it.
- Only the end of an answer is read as the return. Anywhere else in the answer these labels lose their colon, so a long
  answer cannot hold a second report. The `Changed:` line is cleaned and has a fixed longest length too.

### Files to leave alone (`leaveAlone`)

A task may name files or folders in `leaveAlone`. They are compared after cleaning: slashes, upper and lower case on
Windows, new and deleted files, and both names of a renamed file. A path that leaves the project is refused.

- A path that stands in both `files` and `leaveAlone` is taken out of `leaveAlone` when the task is queued, with a note.
  When one of the two lies inside the other, the more exact path counts.
- A fence is never dropped for any other reason. When it covers every folder the task may write, an Isolated task is not
  started: it ends as blocked, says why, and costs no launch.
- Isolated workspace: a changed file on that list fails the try. The work stays on the bee's own branch.
- Checkpointed workspace: it is only a warning. The file is never put back because of `leaveAlone`, because the user may
  have edited it.
- `files` stays a hint. The department folders are still the hard limit and are checked on their own.

## 3. Stuck loop (WRK-29)

Royal-Swarm stops trying the same thing again and asks the user with one card. Nothing starts without the user's click.

| Constant | Value | Where | Meaning |
|---|---|---|---|
| `STUCK_TRIGGERS` | task_exhausted, same_attempt_twice, wax_seal_repeat, blind_review_repeat, qa_findings, open_findings | server/stuck_loop.mjs | What counts as stuck |
| `STUCK_EXCLUDED` | quota, auth, conflict, timeout, stall, blocked_asset, stopped, tool_denied | server/stuck_loop.mjs | What never counts |
| `STUCK_ACTIONS` | investigate, council, retry, leave | server/stuck_loop.mjs | The four buttons |
| `STUCK_TAIL_MAX_CHARS` | 1600 | server/stuck_loop.mjs | Longest piece of check output that is kept |

- `task_exhausted`: the last allowed try of a task failed.
- `same_attempt_twice`: try 1 and try 2 failed with the same error and made the same change, and that change is not empty.
  Only then is try 3 skipped. In the project folder a try only answers for what it changed itself, not for what an earlier try
  left there. When that is not completely known, try 3 runs.
- `wax_seal_repeat`: the same check fails with the same error again after the rework, or in the project's next job.
- `blind_review_repeat`: a confirmed Blind Review finding is still there after its fix round.
- `qa_findings`: Check and live test still finds a confirmed problem after its one fix pass (HST-23).
- `open_findings`: a Checkpointed job finished, and shapes or labels it drew in code hold the production gate closed (MTH-09).
- Errors are compared without times, paths and numbers. A bare "exit code 1" says nothing about the error, so it never repeats.
- Buttons: Fresh-Eyes Investigator (one read-only run that sees the failure and the code, never an older diagnosis), Ask a
  Council (opens the start card of a stuck-bug council; its answer becomes a new brief on this card and starts nothing), Try a
  Different Approach (only the stuck task and the tasks that need it go on, and it is told what failed), Leave It.
- One card has one more button at the end, Allow These Exact Files (`STUCK_ALLOW`): only when the production contract refused nothing
  but shapes or labels drawn in code, in at most 40 files. It is never the first one, so key 1 grants nothing. The files stand in the chat above the card. The exception and the retry belong together
  (MTH-09).
- A click, the number keys and Enter on a button all run it at once.
- After an investigation or a council the button that did it is gone, and the other ones stay.
- A card works once and cannot be changed afterwards. The launch limit of the job is never refilled.

## 4. Blind Review Lite (HST-15)

One reviewer from another AI maker checks a finished job. It is off by default and works in Isolated jobs only.

| Constant | Value | Where | Meaning |
|---|---|---|---|
| `BLIND_MAX_REVIEWS` | 2 | server/blind_review.mjs | Reviews per job, counted on the saved job |
| `BLIND_MAX_FIX_ROUNDS` | 1 | server/blind_review.mjs | Fix rounds per job, in Full Tilt only |
| `BLIND_DIFF_MAX_CHARS` | 120000 | server/blind_review.mjs | Longest difference that can be fully reviewed |
| `BLIND_STATUSES` | passed, findings, partly_reviewed, not_reviewed | server/blind_review.mjs | The only possible results |

- The reviewer gets the user's exact words, the raw difference and the server's own check results. It never gets text from
  a worker, a Lead, a department report or the Queen.
- A longer difference is "partly reviewed". That never counts as passed.
- A file that can hold a password or key is never sent. It is named as left out, and the review is "partly reviewed".
- Binary files are named as "not reviewed". They do not stop an art job.
- No free reviewer from another maker, or a failed review, is "not reviewed". That never counts as passed. The same goes for
  an answer that is cut off or does not have the whole asked form.
- In Normal it reviews once and lists the findings. It never starts a fix by itself there.
- A job has one automatic rework round in all, for the Queen and for Blind Review together. It is counted on the saved job, so
  Resume never gives it back. A fix round that changed nothing leads to the stuck card.

## 5. Motion check (MTH-06)

After a Godot proof capture the server looks at the raw pictures in their order, before they are deleted.

| Constant | Value | Where | Meaning |
|---|---|---|---|
| `MOTION_MAX_FRAMES` | 60 | server/motion_check.mjs | Consecutive frames that are looked at |
| `MOTION_MAX_SUSPECTS` | 2 | server/motion_check.mjs | Extra pictures kept beside the three proof pictures |

- It looks for an area that jumps and snaps back within four frames, for flicker, and for sudden one-tone pictures.
- It is a warning only. The three proof pictures, their hash and the verdict do not depend on it, and no reviewer sees it.
- A single cell of the picture counts only when its change is strong. Weaker changes there are noise.
- It always says how many frames were checked, and why it stopped early if it did. When it could not run, it says "not
  checked", never "fine".
- Error lines that Godot printed are shown even when Godot ended normally, those of the import before the capture as well. No
  output of the capture at all is "log not available", never "no errors".
