// v2.12.0: Blind Review Lite (HST-15): the packet, the answer, and one call site in real Studio jobs. Offline: fake CLIs, real git
// repositories, a real SQLite database.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { BLIND_DIFF_MAX_CHARS, blindPrompt, blindReviewCap, blindStatus, buildPacket, independentSeat, parseBlindReply, readDiff, survivingFindings, withPacket } from "../server/blind_review.mjs";
import { STUCK_LABELS } from "../server/stuck_loop.mjs";
import { closeAll, json, makeHive, script, write } from "./v2120_studio_rig.mjs";

after(closeAll);
const DIFF = ["diff --git a/ui/a.js b/ui/a.js", "index 1..2 100644", "--- a/ui/a.js", "+++ b/ui/a.js", "@@ -1,2 +1,2 @@", " keep", "-old  line", "+new line", "+--- not a header", "diff --git a/ui/gone.js b/ui/gone.js", "deleted file mode 100644", "--- a/ui/gone.js", "+++ /dev/null", "@@ -1 +0,0 @@", "-bye", "diff --git a/art/hero one.png b/art/hero one.png", "new file mode 100644", "index 0..3", "Binary files /dev/null and b/art/hero one.png differ", ""].join("\n");
const reply = (findings, verdict = "findings") => `Here you go:\n\`\`\`json\n${JSON.stringify({ verdict, findings })}\n\`\`\``;

describe("v2.12.0 Blind Review parts", () => {
  const packet = (o = {}) => buildPacket({ directive: "Please add a dark theme for the settings page", diff: DIFF, checks: { status: "passed", summary: "test passed" }, ...o });
  test("the diff is read by file: text, deleted and binary ones", () => {
    assert.deepEqual(readDiff(DIFF).map((f) => [f.path, f.binary, [...f.lines]]), [["ui/a.js", false, ["old line", "new line", "--- not a header"]], ["ui/gone.js", false, ["bye"]], ["art/hero one.png", true, []]]);
    assert.deepEqual(readDiff('diff --git "a/ui/\\303\\266.js" "b/ui/\\303\\266.js"\n--- "a/ui/\\303\\266.js"\n+++ "b/ui/\\303\\266.js"\n@@ -0,0 +1 @@\n+x').map((f) => f.path), ["ui/ö.js"]);
  });
  test("the packet holds the request, the diff and the checks, and drops everything else it is handed", () => {
    const p = packet({ reports: "LEAD_PROSE", notes: ["WORKER_PROSE"], checks: { status: "passed", summary: "ok", reports: "QUEEN_PROSE" } });
    assert.deepEqual(p.files.map((f) => f.name), ["REQUEST.md", "CHANGES.diff", "CHECKS.md"]); assert.doesNotMatch(JSON.stringify(p) + blindPrompt(p), /_PROSE/);
    assert.deepEqual([p.partly, p.binaries, p.textFiles], [false, ["art/hero one.png"], 2]); assert.match(blindPrompt(p), /cannot be reviewed here.*hero one\.png/);
  });
  test("v1.0.0: files, request lines and check results that hold a password or key never reach the reviewer", () => {
    const token = ["ghp", "a1B2".repeat(9)].join("_"); const file = (name, line) => `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -0,0 +1 @@\n+${line}\n`;
    const p = packet({ directive: `Use this token ${token}\nAdd a dark theme`, diff: file("ui/a.js", "ok") + file(".env", "PLAIN=zz-by-name") + file("ui/b.js", `const t = "${token}";`), checks: { status: "passed", summary: `printed ${token}` } });
    const sent = JSON.stringify(p.files) + blindPrompt(p); assert.doesNotMatch(sent, new RegExp(`${token}|zz-by-name`)); assert.deepEqual([p.withheld, p.partly, p.cut, p.textFiles], [[".env", "ui/b.js"], true, false, 1]);
    assert.match(p.files[0].text, /left out.*\nAdd a dark theme$/); assert.match(p.files[1].text, /CHANGED FILE \.env .*not attached[\s\S]*\+ok/); assert.match(blindPrompt(p), /not shown.*\.env, ui\/b\.js/); assert.doesNotMatch(blindPrompt(p), /was cut/);
    const pem = ["-----BEGIN RSA PRIVATE", "KEY-----\nMIIzzbody\n-----END RSA PRIVATE KEY-----"].join(" "); assert.doesNotMatch(packet({ directive: `Fix it\n${pem}\nthanks` }).files[0].text, /MIIzzbody/);
    assert.equal(packet({ diff: file("id_rsa", "x") }).textFiles, 0); assert.equal(packet().directive, "Please add a dark theme for the settings page");
  });
  test("exactly 120,000 characters are a complete review, one more is only partly reviewed and never passes", () => {
    const at = (n) => packet({ diff: DIFF + "x".repeat(n - DIFF.length) }); assert.equal(BLIND_DIFF_MAX_CHARS, 120_000);
    assert.equal(at(120_000).partly, false); const p = at(120_001); assert.equal(p.partly, true); assert.equal(p.files[1].text.length, 120_000); assert.match(blindPrompt(p), /cut at 120000/);
    assert.equal(blindStatus({ reviewed: true, partly: true, findings: [] }), "partly_reviewed"); assert.equal(blindStatus({ reviewed: false, partly: false, findings: [] }), "not_reviewed"); assert.equal(blindStatus({ reviewed: true, partly: false, findings: [] }), "passed");
  });
  test("the temp folder is removed, also when the reviewer throws", async () => {
    let dir; await assert.rejects(withPacket(packet(), async (d) => { dir = d; assert.equal(fs.readdirSync(d).length, 3); throw new Error("x"); }), /x/); assert.equal(fs.existsSync(dir), false);
  });
  test("a finding counts as confirmed only when the server finds its line or its words; the id does not depend on the wording", () => {
    const one = (f) => parseBlindReply(reply([{ severity: "high", problem: "Bad", ...f }]), packet()).findings[0];
    const a = one({ file: "ui/a.js", line: "+new   line" }); assert.deepEqual([a.confirmed, a.file], [true, "ui/a.js"]); assert.equal(one({ file: "b/ui\\a.js", line: "new line", problem: "Other words" }).id, a.id);
    assert.equal(one({ request: "a dark theme for" }).confirmed, true); for (const f of [{ file: "ui/a.js", line: "invented" }, { file: "ui/zz.js", line: "new line" }, { request: "a light" }, {}]) assert.equal(one(f).confirmed, false);
    assert.deepEqual(survivingFindings([a], [{ ...a, problem: "still" }, { ...a, id: "other" }]).length, 1); assert.deepEqual(survivingFindings(undefined, [a]), []); assert.deepEqual(survivingFindings([a], [{ ...a, confirmed: false }]), []);
  });
  test("an answer without a usable verdict is no pass, and a pass with problems is not one either", () => {
    for (const t of ["", "All good!", "{", '{"verdict":"great"}', reply([], "findings"), '{"verdict":"pass","findings":"none"}']) assert.equal(parseBlindReply(t, packet()).ok, false, t);
    assert.deepEqual([parseBlindReply(reply([], "pass"), packet()).verdict, parseBlindReply(reply([{ problem: "x" }], "pass"), packet()).verdict], ["pass", "findings"]);
  });
  test("the whole form is checked: whatever cannot be read is no pass, also after an older answer that could", () => {
    const f = { severity: "high", file: "ui/a.js", line: "new line", request: "", problem: "Bad" }; const as = (v) => JSON.stringify(v); const good = as({ verdict: "pass", findings: [] });
    for (const t of ['{"verdict":"pass"}', '{"verdict":"findings"}', as({ verdict: "pass", findings: null }), as({ verdict: "pass", findings: {} }), as({ verdict: "pass", findings: ["text"] }), as({ verdict: "pass", findings: [null] }), as({ verdict: "pass", findings: [{ ...f, problem: "" }] }), as({ verdict: "findings", findings: [f, { ...f, problem: undefined }] }), as({ verdict: "findings", findings: [{ ...f, line: 5 }] }), as({ verdict: "findings", findings: [{ ...f, file: ["ui/a.js"] }] }), as({ verdict: 1, findings: [] }), `${good}\n${as({ verdict: "maybe", findings: [f] })}`, `${good}\nActually: {"verdict": "findings", "findings": [{"problem": "cut o`, `{"verdict":"nope","findings":[${good}]}`]) { const r = parseBlindReply(t, packet()); assert.equal(r.ok, false, t); assert.match(r.error, /incomplete or not in the asked form/, t); }
    assert.equal(parseBlindReply(`${as({ verdict: "findings", findings: [f] })}\nCorrected:\n${good}`, packet()).verdict, "pass", "the last complete answer counts"); assert.equal(parseBlindReply(as({ verdict: "findings", findings: [{ problem: "only this", file: null }] }), packet()).ok, true);
  });
  test("two reviews in Full Tilt, one in every other mode; the reviewer never comes from a maker that wrote, and unknown writers rule everybody out", () => {
    assert.deepEqual(["full_tilt", "normal", "save", "end_now", undefined].map(blindReviewCap), [2, 1, 1, 1, 1]);
    const fam = (id) => id.replace(/^g?claude$|^fable$/, "claude"); const seats = [{ id: "claude" }, { id: "codex" }];
    assert.equal(independentSeat(seats, new Set(["claude"]), fam).id, "codex"); assert.equal(independentSeat(seats, ["claude", "codex"], fam), null); assert.equal(independentSeat(seats, [], fam), null);
  });
});

const FAIL = { ok: false, error: "TypeError: cannot read x of undefined" };

describe("v2.12.0 Blind Review in a job", { concurrency: 4 }, () => {
  const ON = { studio: { blindReview: true } };
  const finding = (line, o = {}) => JSON.stringify({ verdict: "findings", findings: [{ severity: "high", file: "ui/new.txt", line, request: "", problem: "The value is wrong", ...o }] });
  const again = () => `REPLY_TO_USER:\nFix it.\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "UI", brief: "Fix the finding" }] })}`;
  const worker = (o) => { write(o.cwd, "ui/new.txt", "wrong value\n"); return "WORKER_PROSE I am sure this is right"; };

  test("off by default, and never in the project folder itself", async () => {
    const a = await makeHive({ run: script({ worker }) }); await a.go(); const j = await a.finish(); assert.equal(a.of("blind").length, 0); assert.equal(j.blindReview, undefined);
    const b = await makeHive({ ...ON, workspace: "in_place_checkpointed", run: script({ worker }) }); await b.go(); await b.finish(); assert.equal(b.of("blind").length, 0);
  });
  test("another maker reads only the request, the raw diff and the checks; the folder is gone afterwards", async () => {
    let seen = null;
    const h = await makeHive({ ...ON, run: script({ worker, over: { lead_review: () => json("DEPT_REPORT", { status: "done", summary: "LEAD_PROSE perfect" }), blind: (o) => { seen = { dir: o.cwd, text: fs.readdirSync(o.cwd).sort().map((f) => `${f}\n${fs.readFileSync(path.join(o.cwd, f), "utf8")}`).join("\n") }; return '{"verdict":"pass","findings":[]}'; } } }) });
    await h.go(); const job = await h.finish(); const { o, provider } = h.of("blind")[0];
    assert.equal(o.readOnly, true); assert.notEqual(provider, h.of("worker")[0].provider); assert.match(seen.text, /USER_DIRECTIVE[^\n]*\ngo\n/); assert.match(seen.text, /\+wrong value/); assert.match(seen.text, /Status: passed/);
    assert.doesNotMatch(seen.text + o.prompt, /WORKER_PROSE|LEAD_PROSE|Do UI|On it\./); assert.ok(seen.dir.startsWith(os.tmpdir())); assert.equal(fs.existsSync(seen.dir), false);
    assert.equal(job.blindReview.status, "passed"); assert.equal(job.blindReview.reviews, 1);
    const order = h.runners.log.map((r) => r.kind); assert.ok(order.indexOf("blind") < order.indexOf("queen_review")); assert.match(h.of("queen_review")[0].o.prompt, /## Blind Review[\s\S]*passed/);
  });
  test("the exact prompt handed to runJobSeat() and to the CLI holds nothing that a bee, a Lead, a department or the Queen wrote", async () => {
    const said = { worker: "WORKER_PROSE trust me", proof: "WORKER_PROOF 99 passed", open: "WORKER_OPEN nothing", plan: "LEAD_PLAN secret idea", report: "LEAD_REPORT perfect", brief: "QUEEN_BRIEF do it well", queen: "QUEEN_REPLY on it", memory: "LEAD_MEMORY rule" };
    const h = await makeHive({ ...ON, run: script({ to: [{ dept: "UI", brief: said.brief }], plans: { UI: [{ name: "LEAD_TASK_NAME", task: said.plan, taskType: "code", needs: [] }] }, worker: (o) => { write(o.cwd, "ui/new.txt", "raw line\n"); return `${said.worker}\nProof: ${said.proof}\nStill open: ${said.open}`; }, over: {
      queen: () => `REPLY_TO_USER:\n${said.queen}\n\n${json("DEPT_DISPATCH", { departments: [{ dept: "UI", brief: said.brief }] })}`, lead_review: () => json("DEPT_REPORT", { status: "done", summary: said.report, memory: [{ kind: "rule", text: said.memory }] }) } }) });
    const real = h.orch.runJobSeat; const got = []; h.orch.runJobSeat = function (o) { if (o.role === "reviewer") got.push({ ...o, files: fs.readdirSync(o.cwd).map((f) => fs.readFileSync(path.join(o.cwd, f), "utf8")) }); return real.call(this, o); };
    await h.go(); await h.finish(); assert.equal(got.length, 1); const [o] = got; const cli = h.of("blind")[0].o;
    assert.ok(h.of("lead_review")[0].o.prompt.includes(said.worker) && h.of("queen_review")[0].o.prompt.includes(said.report), "the texts really were in this job");
    for (const [where, text] of [["prompt", o.prompt], ["CLI", JSON.stringify({ ...cli, provider: null })], ["files", o.files.join("\n")], ["options", JSON.stringify({ ...o, provider: null, turn: null, signal: null })]]) assert.doesNotMatch(text, /WORKER_|LEAD_|QUEEN_/, where);
    assert.equal(o.prompt, blindPrompt({ partly: false, binaries: [], withheld: [] }), "the fixed text and nothing else"); assert.ok(cli.prompt.includes(o.prompt)); assert.match(o.files.join("\n"), /\+raw line/);
  });
  test("Full Tilt: two reviews and one fix round at most; a finding that survives its fix becomes a card", async () => {
    const h = await makeHive({ ...ON, run: script({ worker, over: { blind: () => finding("wrong value"), queen_review: again } }) });
    let n = 0; const base = h.runners.startRun; h.runners.startRun = (o) => { if (/You are a worker/.test(o.prompt)) n++; return base(o); };
    await h.go(); const job = await h.finish();
    assert.equal(h.of("queen_review").length, 2); assert.equal(h.of("plan").length, 2); assert.equal(h.spent().blindReview.fixRounds, 1); assert.equal(h.of("blind").length, 1, "a fix round that changed nothing needs no second look"); assert.equal(job.blindReview.status, "findings");
    assert.equal(n, 2); assert.equal(h.cards().length, 1); assert.match(h.cards()[0].meta.questions.items[0].question, /Blind Review finding is still there after its fix/); assert.deepEqual(h.spent().blindReview.fixing, []);
  });
  test("a changed second version is reviewed again, and the same quoted line opens the stuck card", async () => {
    let n = 0;
    const h = await makeHive({ ...ON, run: script({ worker: (o) => { write(o.cwd, "ui/new.txt", `wrong value\nround ${++n}\n`); return "done"; }, over: { blind: () => finding("wrong value", n > 1 ? { problem: "Said in other words" } : {}), queen_review: again } }) });
    await h.go(); const job = await h.finish(); assert.equal(h.of("blind").length, 2); assert.equal(n, 2); assert.equal(job.blindReview.reviews, 2);
    assert.match(h.cards()[0].meta.questions.items[0].question, /Blind Review finding is still there after its fix/);
    await h.click(h.cards()[0], STUCK_LABELS.retry); await h.studio.whenDone(job.id); assert.equal(h.of("blind").length, 2, "Resume never refills the limit"); assert.equal(n, 3, "the click runs the fix once, and no automatic round follows"); assert.equal(h.studio.job(job.id).blindReview.status, "not_reviewed");
  });
  test("Normal: one review that lists the problems, and no automatic fix", async () => {
    const h = await makeHive({ ...ON, protocol: "normal", run: script({ worker, over: { blind: () => finding("wrong value"), queen_review: again } }) });
    await h.go(); const job = await h.finish(); assert.equal(h.of("blind").length, 1); assert.equal(h.of("plan").length, 1); assert.equal(job.blindReview.status, "findings"); assert.equal(job.blindReview.findings[0].confirmed, true);
  });
  test("a failed Wax Seal, a broken answer, no other maker, no launches and only pictures are all \"not reviewed\"", async () => {
    const cases = [
      { run: script({ worker: (o) => { write(o.cwd, "ui/bad.txt", "x\n"); return "done"; } }), runs: 0, why: /Wax Seal failed/ },
      { run: script({ worker, over: { blind: () => "Looks great to me!" } }), runs: 1, why: /no readable verdict/ },
      { run: script({ worker, over: { blind: () => '{"verdict":"pass"}' } }), runs: 1, why: /not in the asked form/ },
      { run: script({ worker, over: { blind: () => FAIL } }), runs: 1, why: /did not finish/ },
      { run: script({ worker }), router: { enabled: { claude: false, gemini: false } }, runs: 0, why: /No free reviewer/ },
      { run: script({ worker: (o) => { fs.writeFileSync(path.join(o.cwd, "ui/pic.png"), Buffer.from([137, 80, 78, 71, 0, 1, 2, 0])); return "done"; } }), runs: 0, why: /Only binary files/ },
    ];
    await Promise.all(cases.map(async ({ run, router, runs, why }) => {
      const h = await makeHive({ ...ON, run, ...(router ? { router } : {}) }); await h.go(); const job = await h.finish();
      assert.equal(job.blindReview.status, "not_reviewed", String(why)); assert.match(job.blindReview.summary, why); assert.equal(h.of("blind").length, runs, String(why));
    }));
  });
});

