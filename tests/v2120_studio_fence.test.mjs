// v2.12.0 (HST-14): files a task must leave alone and the lines a bee ends with, in real Studio jobs. Offline: fake CLIs, real git
// repositories, a real SQLite database.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parseLeadReply } from "../server/studio.mjs";
import { T, closeAll, git, json, makeHive, script, write } from "./v2120_studio_rig.mjs";

after(closeAll);
const settled = async (h) => { const j = await h.job(); await h.studio.whenDone(j.id); return h.studio.job(j.id); };

describe("v2.12.0 files to leave alone and the return lines", { concurrency: 4 }, () => {
  test("a Lead may name leaveAlone, and the prompt carries it", async () => {
    assert.deepEqual(parseLeadReply(json("DEPT_DISPATCH", { tasks: [{ task: "x", leaveAlone: ["ui/a.txt", 5] }] })).tasks[0].leaveAlone, ["ui/a.txt"]);
    const h = await makeHive({ run: script({ plans: { UI: [T("A", { files: ["ui/a.txt"], leaveAlone: ["ui/view.txt", "UI\\A.txt", "../out.txt"] })] } }) });
    await h.go(); await h.finish();
    const { o } = h.of("worker")[0];
    assert.match(o.prompt, /Leave these alone, even inside your folders: ui\/view\.txt\. A change there fails the task/);
    assert.match(o.prompt, /Proof: <the check/); assert.match(h.of("plan")[0].o.prompt, /"leaveAlone"/);
    const review = h.of("queen_review")[0].o.prompt;
    assert.match(review, /may change it: UI\/A\.txt/i, "the path on both lists is settled with a note"); assert.match(review, /cannot be compared.*\.\.\/out\.txt/);
  });
  test("Isolated: a fenced change fails the try, stays on the bee's branch and never reaches the job", async () => {
    let n = 0;
    const h = await makeHive({ run: script({ plans: { UI: [T("A", { leaveAlone: ["UI/View.txt"] })] }, worker: (o) => { n++; if (n === 1) write(o.cwd, "ui/view.txt", "changed\n"); write(o.cwd, "ui/new.txt", `${n}\n`); return "done"; } }) });
    await h.go(); const job = await h.finish();
    assert.equal(n, 2); assert.match(h.of("worker")[1].o.prompt, /told to leave alone: ui\/view\.txt/);
    assert.equal(await h.show("ui/view.txt", job.integrationRef), "one\ntwo\nthree"); assert.equal(await h.show("ui/new.txt", job.integrationRef), "2"); assert.equal(job.fencedChanges, undefined);
  });
  test("Isolated: deleting a fenced file and renaming it away both count", async () => {
    for (const act of [(cwd) => fs.rmSync(path.join(cwd, "ui/view.txt")), (cwd) => fs.renameSync(path.join(cwd, "ui/view.txt"), path.join(cwd, "ui/other.txt"))]) {
      const h = await makeHive({ run: script({ plans: { UI: [T("A", { leaveAlone: ["ui/view.txt"] })] }, worker: (o) => { act(o.cwd); return "done"; } }) });
      await h.go(); await settled(h); assert.equal(h.tasks()[0].status, "failed"); assert.match(h.tasks()[0].summary, /leave alone: ui\/view\.txt/);
    }
  });
  test("Isolated: a file renamed OUT of a fenced folder fails the try, and its old name is told", async () => {
    let n = 0;
    const h = await makeHive({ run: script({ plans: { UI: [T("A", { leaveAlone: ["ui/keep"] })] }, worker: (o) => { if (++n === 1) fs.renameSync(path.join(o.cwd, "ui/keep/a.txt"), path.join(o.cwd, "ui/a.txt")); else write(o.cwd, "ui/new.txt", "x\n"); return "done"; } }) });
    write(h.dir, "ui/keep/a.txt", "a long enough text so that git sees a rename\n".repeat(5)); await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "keep");
    await h.go(); const job = await h.finish(); assert.equal(n, 2); assert.match(h.of("worker")[1].o.prompt, /told to leave alone: ui\/keep\/a\.txt/);
    assert.match(await h.show("ui/keep/a.txt", job.integrationRef), /^a long enough/); await assert.rejects(h.show("ui/a.txt", job.integrationRef));
  });
  test("a fence over the whole department stays: Isolated starts no bee for it and says why, everything else runs", async () => {
    const h = await makeHive({ run: script({ plans: { UI: [T("A", { leaveAlone: ["ui"] }), T("B"), T("Look", { leaveAlone: ["ui"], readOnly: true })] }, worker: (o, rec) => { if (rec.task === "Look") return "seen"; write(o.cwd, "ui/b.txt", "x\n"); return "done"; } }) });
    await h.go(); await h.finish(); assert.deepEqual(h.of("worker").map((r) => r.task).sort(), ["B", "Look"]); assert.deepEqual(h.tasks().map((t) => t.status), ["blocked", "done", "done"]); assert.equal(h.cards().length, 0);
    assert.match(h.tasks()[0].summary, /Not started: "leaveAlone" covers every folder this task may write \(ui\)/); assert.match(h.of("lead_review")[0].o.prompt, /leaveAlone" covers every folder/); assert.match(h.of("queen_review")[0].o.prompt, /"A" may write nothing/);
    const c = await makeHive({ workspace: "in_place_checkpointed", run: script({ plans: { UI: [T("A", { leaveAlone: ["ui"] })] } }) }); await c.go(); const job = await c.finish(); assert.equal(c.of("worker").length, 1); assert.deepEqual(job.fencedChanges, ["ui/A.txt"], "in the project folder it stays a warning");
  });
  test("Checkpointed: a fenced change is a warning on the card, never a failure and never put back", async () => {
    const h = await makeHive({ workspace: "in_place_checkpointed", run: script({ plans: { UI: [T("A", { leaveAlone: ["ui/view.txt"] })] }, worker: (o) => { write(o.cwd, "ui/view.txt", "the user's own edit\n"); write(o.cwd, "ui/new.txt", "x\n"); return "done"; } }) });
    await h.go(); const job = await h.finish();
    assert.equal(h.of("worker").length, 1); assert.equal(h.tasks()[0].status, "done"); assert.equal(fs.readFileSync(path.join(h.dir, "ui/view.txt"), "utf8"), "the user's own edit\n");
    assert.deepEqual(job.fencedChanges, ["ui/view.txt"]); assert.equal(job.fencedCount, 1); assert.match(h.of("queen_review")[0].o.prompt, /not put back\): ui\/view\.txt/);
  });
  test("the Lead reads the server's own Changed line and the bee's Proof and Still open, however long the answer is", async () => {
    const long = `Changed: core/secret.txt\nProof: early lie\n${"filler\n".repeat(60)}${"word ".repeat(200)}\nQUICK_LAUNCH: [x]\nChanged: everything, trust me\nProof: npm test, 12 passed\nStill open: the dark theme`;
    const h = await makeHive({ run: script({ worker: (o) => { write(o.cwd, "ui/new.txt", "x\n"); return long; } }) });
    await h.go(); await h.finish();
    const p = h.of("lead_review")[0].o.prompt;
    assert.match(p, /Changed: ui\/new\.txt\n\s+Proof \(worker says\): npm test, 12 passed\n\s+Still open: the dark theme/); assert.doesNotMatch(p, /trust me|Changed: core|Proof: early/); assert.match(p, /Changed - core\/secret\.txt/);
    assert.match(h.tasks()[0].summary, /Proof \(worker says\): npm test, 12 passed/);
  });
  test("a blocked bee: BLOCKED stays the last line, and it is no stuck loop", async () => {
    const h = await makeHive({ run: script({ worker: () => "I looked at it.\nProof: none\nStill open: all of it\nBLOCKED: Which colour?" }) });
    await h.go(); await settled(h);
    assert.match(h.of("lead_review")[0].o.prompt, /Still open: all of it\n\s+BLOCKED: Which colour\?/); assert.equal(h.tasks()[0].status, "blocked"); assert.equal(h.cards().length, 0);
  });
});
