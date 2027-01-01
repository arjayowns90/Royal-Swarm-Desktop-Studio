// v1.3.1 (DAT-23): taking a mark out of a text never puts a password or key back together, and a cleaner that nobody passed is never "off".
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { FRESH_NOTE_END, MEMORY_END, MEMORY_HEAD } from "../server/context_meter.mjs";
import { openDatabase } from "../server/db_store.mjs";
import { buildNote, createFreshStart } from "../server/fresh_start.mjs";
import { createStreamScrubber, scrubWorkerText } from "../server/keystore.mjs";
import { engineLog } from "../server/motion_check.mjs";
import { Orchestrator, buildThreadIndex } from "../server/orchestrator.mjs";
import * as M from "../server/project_memory.mjs";
import { HANDOFF_MAX_BYTES, cleanHandoff, rotationRecapLines } from "../server/rotation_recap.mjs";
import { createSmartCompact } from "../server/smart_compact.mjs";
import { createReportFiles } from "../server/studio_reports.mjs";
import { createToolCooldowns } from "../server/tool_cooldowns.mjs";
import { cleanUntilStable } from "../server/secret_cleaner.mjs";
import { failureTail, sealFailureOf } from "../server/stuck_loop.mjs";
import { neutralizeReturnLabels, parseWorkerReturn, returnLines } from "../server/worker_return.mjs";
import { tempDir } from "./temp_dirs.mjs";

// Made up, and put together here so that no file of this repository holds one.
const BODY = "Zx9kQ2mV7bN4tR8wLp3sYc6dFa1gHj5eUi0oKq7W";
const TOKENS = {
  github: `ghp_${BODY}`, gitlab: `glpat-${BODY}`, npm: `npm_${BODY}`, aws: `AKIA${"Z9Q2M7B4T8W3Y6D1"}`, anthropic: `sk-ant-api03-${BODY}`, openai: `sk-proj-${BODY}`, google: `AIza${BODY.slice(0, 35)}`,
  jwt: `eyJ${BODY.slice(0, 20)}.eyJ${BODY.slice(4, 30)}.${BODY.slice(8, 36)}`,
};
const KEY_LINES = ["QffsRq2LjMz9l5O/LAvoMjrz/vSRNJUz74notHqMabcdABCD0123456789+/xyzW", "WzyxA9876543210DCBAdcbaMqHton47zUJNRSv/zrjMovAL/O5l9zMjL2qRsffQx"];
const PRIVATE = `-----BEGIN PRIVATE KEY-----\n${KEY_LINES.join("\n")}\n-----END PRIVATE KEY-----`;
const SPLITTERS = {
  open: "<!--", close: "-->", fence: "```", zeroWidth: "\u200B", joiner: "\u200D", softHyphen: "\u00AD", bom: "\uFEFF", tagSign: "\u{E0041}", nested: "<!<!----", nestedFence: "``````", deep: "<<<!--!--!--", inFence: "`-->``", mixed: "<!\u200B--", hiddenFence: "`\u200B``", twice: "<!-- -->".replace(" ", ""),
};
/** The real cleaner is passed by name here, so these tests fail for a split secret alone. What happens without one is tested further down. */
const REAL = { scrub: scrubWorkerText };
const CLEANERS = { cleanFact: (t, o = REAL) => M.cleanFact(t, o), cleanHandoff: (t, o = REAL) => cleanHandoff(t, o) };
/** No run of 8 signs of the secret may be left, wherever it was cut. */
const leak = (out, secret) => { for (let i = 0; i + 8 <= secret.length; i++) if (out.includes(secret.slice(i, i + 8))) return secret.slice(i, i + 8); return null; };
const insertAt = (s, at, x) => at.toSorted((a, b) => b - a).reduce((t, i) => t.slice(0, i) + x + t.slice(i), s);

describe("a split secret never comes back together", () => {
  for (const [who, clean] of Object.entries(CLEANERS)) {
    for (const [kind, token] of Object.entries(TOKENS)) test(`${who}: ${kind}, every mark at every place`, () => {
      assert.equal(leak(scrubWorkerText(token), token), null, "the cleaner knows this shape");
      for (const [name, x] of Object.entries(SPLITTERS)) for (let i = 0; i <= token.length; i++) {
        const out = clean(`Use ${insertAt(token, [i], x)} for it.`); assert.equal(leak(out, token), null, `${name} at ${i}: ${out}`);
      }
    });
    test(`${who}: several marks at once, mixed and repeated`, () => {
      for (const token of Object.values(TOKENS)) for (const x of Object.values(SPLITTERS)) {
        const n = token.length; for (const at of [[1, 2, 3], [4, n >> 1], [n >> 2, n >> 1, n - 5], [n - 2, n - 1], [...Array(n).keys()].slice(1)]) { const out = clean(`Use ${insertAt(token, at, x)} for it.`); assert.equal(leak(out, token), null, `${at}: ${out}`); }
      }
      const all = Object.values(SPLITTERS); const every = [...TOKENS.github].map((c, i) => c + all[i % all.length]).join(""); assert.equal(leak(clean(`a ${every} b`), TOKENS.github), null);
    });
    test(`${who}: a private key with a mark anywhere in it`, () => {
      for (const x of ["<!--", "-->", "```", "\u200B", "<!<!----"]) for (let i = 0; i <= PRIVATE.length; i++) {
        const out = clean(`Key:\n${insertAt(PRIVATE, [i], x)}\ndone`); for (const line of KEY_LINES) assert.equal(leak(out, line), null, `${x} at ${i}: ${out}`); assert.match(out, /done$/);
      }
    });
    test(`${who}: a mark that stood between a word and a key keeps them apart, next to a split one too`, () => {
      const { github: a, gitlab: b, aws } = TOKENS; const split = insertAt(b, [30], "```");
      for (const x of ["<!--", "-->", "```", "\u200B"]) for (const text of [`Token${x}${a}`, `Token${x}${a} and ${split}`, `${split} and Token${x}${a}`, `${aws}${x}js and ${split}`, `Token${x}Bearer ${BODY} and ${split}`]) {
        const out = clean(text); for (const t of [a, b, aws, BODY]) assert.equal(leak(out, t), null, `${text} -> ${out}`);
      }
    });
    test(`${who}: a stored key of the user is found as it was typed, split, and with a mark inside it`, () => {
      const own = "My-Stored_Value.9981-zzTop"; const odd = "My```Odd-->Value_9981-zz"; const scrub = (s) => scrubWorkerText(s, [own, odd]);
      for (const x of Object.values(SPLITTERS)) for (let i = 1; i < own.length; i++) assert.equal(leak(clean(`a ${insertAt(own, [i], x)} b`, { scrub }), own), null);
      assert.equal(clean(`a ${odd} b`, { scrub }), "a [redacted] b");
    });
    test(`${who}: ordinary text stays as it is, and cleaning again changes nothing`, () => {
      for (const t of ["Build on Windows 10 with Node 22.", "a < b, c > d -- and --> no", "Use `npm test`; well-known, sk-learn, token-based", "これは長い日本語の文章です", "Grüße 🐝"]) { const out = clean(t); assert.equal(out, t.replace("-->", "").replace(/ {2,}/g, who === "cleanFact" ? " " : "  ")); assert.equal(clean(out), out); }
      for (const token of Object.values(TOKENS)) { const once = clean(`x ${insertAt(token, [7], "-->")} y`); assert.equal(clean(once), once); }
    });
    test(`${who}: a cleaner that never comes to rest gives nothing, and does not hang`, () => { assert.equal(clean("some text", { scrub: (s) => `${s}x` }), ""); });
  }
  test("the lines around the notes split nothing either", () => {
    for (const x of [FRESH_NOTE_END, MEMORY_END, MEMORY_HEAD]) for (const clean of Object.values(CLEANERS)) { const out = clean(`a ${insertAt(TOKENS.github, [12], x)} b`); assert.equal(leak(out, TOKENS.github), null, out); }
  });
  test("the cut comes last: a key at the edge of 2,000 bytes is hidden before", () => {
    for (let pad = 1100; pad < 1300; pad += 7) { const out = cleanHandoff(`${"word ".repeat(pad / 5)}${insertAt(TOKENS.github, [20], "```")} ${"tail ".repeat(400)}`, REAL); assert.ok(Buffer.byteLength(out) <= HANDOFF_MAX_BYTES); assert.equal(leak(out, TOKENS.github), null); }
  });
  test("a topic in capital letters with signs in it is a secret too", () => {
    const at = insertAt(TOKENS.aws, [9], "!"); assert.match(M.cleanMemoryOps([{ op: "set", topic: at, text: "x" }]).refused[0] ?? "", /looks like a password/); assert.equal(M.cleanMemoryOps([{ op: "set", topic: "sk-learn Model Version 12", text: "x" }]).ops.length, 1);
  });
  test("siblings: the return of a bee and the Fresh Start note", () => {
    for (const x of ["\u200B", "\u00AD"]) { const t = insertAt(TOKENS.github, [12], x); const r = parseWorkerReturn(`Done with ${t}\nProof: ran ${t}\nStill open: ${t}`); for (const v of [r.body, r.proof, r.stillOpen]) assert.equal(leak(v, TOKENS.github), null, v); }
    const note = buildNote({ sections: { done: [`- pushed with ${insertAt(TOKENS.github, [12], FRESH_NOTE_END)}`], left: [], decided: [], open: [] } }); assert.equal(note.ok, true); assert.equal(leak(note.note, TOKENS.github), null, note.note);
  });
});

describe("audit round 1: two secrets in one text, each found by another reading", () => {
  const own = "My```Odd-->Value_9981-zz"; const scrub = (s) => scrubWorkerText(s, [own]); const MARKS = ["<!--", "-->", "```"];
  const none = (out, secrets, why) => { for (const s of secrets) assert.equal(leak(out, s), null, `${why} -> ${out}`); };
  const bare = own.replace("```", "").replace("-->", "");
  for (const [who, clean] of Object.entries(CLEANERS)) {
    test(`${who}: a stored key with a mark in it and a split key both stay hidden, in any order`, () => {
      for (const [kind, token] of Object.entries(TOKENS)) for (const x of ["<!--", "-->", "```", "\u200B", "<!<!----"]) for (let i = 1; i < token.length; i++) {
        const split = insertAt(token, [i], x);
        for (const text of [`first ${own} then ${split} end`, `first ${split} then ${own} end`]) { const out = clean(text, { scrub }); none(out, [token, own, bare], `${kind}, ${JSON.stringify(x)} at ${i}`); assert.match(out, /^first \[redacted\].* then \[redacted\].* end$/, out); }
      }
    });
    test(`${who}: three secrets, one line or several, and the words between them stay`, () => {
      const a = insertAt(TOKENS.github, [38], "```"); const b = insertAt(TOKENS.gitlab, [30], "-->");
      for (const gap of [" and ", ", ", "\nnext: "]) { const out = clean(["x", a, own, b, "y"].join(gap), { scrub }); none(out, [TOKENS.github, TOKENS.gitlab, own, bare], gap); assert.equal(out, ["x", "[redacted]", "[redacted]", "[redacted]", "y"].join(who === "cleanFact" ? gap.replace("\n", " ") : gap)); }
    });
    test(`${who}: a stored key with a mark in it that a hidden sign splits as well`, () => { for (let i = 1; i < own.length; i++) none(clean(`a ${insertAt(own, [i], "\u200B")} b and ${insertAt(TOKENS.github, [38], "```")}`, { scrub }), [own, bare, TOKENS.github], i); });
    test(`${who}: an AWS key with a word glued to both ends, whole and split inside`, () => {
      const { aws } = TOKENS;
      for (const x of ["<!--", "-->", "```", "\u200B"]) {
        assert.match(clean(`see Token${x}${aws}${x}js now`), /^see Token ?\[redacted\] ?js now$/);
        for (let i = 1; i < aws.length; i++) none(clean(`see Token${x}${insertAt(aws, [i], x)}${x}js and ${insertAt(TOKENS.github, [38], x)}`), [aws, TOKENS.github], `${JSON.stringify(x)} at ${i}`);
      }
    });
  }
  test("a split stored key whose second half starts another key: both are hidden", () => {
    const first = `My-Own_${TOKENS.github.slice(0, 12)}`; for (const x of ["-->", "```", "\u200B"]) { const out = cleanUntilStable(`a My-Own_${x}${TOKENS.github} b`, { scrub: (s) => scrubWorkerText(s, [first]), marks: MARKS }); assert.equal(out, "a [redacted] b"); }
  });
  test("a cleaner that writes another word keeps it, and hides too much rather than too little when its answer is unclear", () => {
    const split = insertAt(TOKENS.github, [38], "```"); const go = (word, text = `first ${own} then ${split} end`) => { const out = cleanUntilStable(text, { scrub: (s) => s.replaceAll(own, word), marks: MARKS }); none(out, [own, bare, TOKENS.github], word); return out; };
    for (const word of ["[hidden]", "[redacted]"]) assert.equal(go(word), `first ${word} then [redacted] end`);
    for (const word of ["-", "", "***", "a whole sentence", "x".repeat(30)]) assert.match(go(word), /^first .* end$/, word);
    assert.equal(go("-", `first ${own} then <!-- end`), "first - then  end");
    assert.equal(go("[hidden]", `[hidden] and [done][open] ${own} and ${split}`).endsWith("[redacted]"), true);
  });
  test("a text that stands twice, in a secret and beside it, is never taken for the wrong one", () => {
    const two = `${PRIVATE}\n${PRIVATE}`; const out = cleanUntilStable(`a\n${two}\nb\`\`\`c`, { marks: MARKS }); none(out, KEY_LINES, "two private keys"); assert.match(out, /^a\n\[redacted\][\s\S]*\nbc$/);
    const scrub = (s) => s.replaceAll("x-secret x-secret", "[redacted]"); assert.equal(cleanUntilStable("x-secret x-secret x-secret x-secret ``` x", { scrub, marks: MARKS }).includes("secret"), false);
  });
  test("ordinary text around marks is not hidden", () => { assert.equal(cleanUntilStable("one<!--two-->three ``` four, one two [redacted] three [done][open]", { marks: MARKS }), "onetwothree  four, one two [redacted] three [done][open]"); });
});

describe("audit round 1: the Fresh Start note, the return of a bee and the stuck card", () => {
  const { github, aws } = TOKENS; const END = FRESH_NOTE_END; const own = "My-Stored_Value.9981-zzTop"; const scrub = (s) => scrubWorkerText(s, [own]);
  const note = (line, o = {}) => { const r = buildNote({ sections: { done: [`- ${line}`], left: [], decided: [], open: [] }, ...o }); assert.equal(r.ok, true); return r.note; };
  test("the end line, nested, glued to a word or next to a hidden sign, never leaves a key or itself behind", () => {
    const nested = END.slice(0, 9) + END + END.slice(9); assert.ok(!note(`a ${nested} b`).includes(END));
    for (const x of [END, nested, "\u200B", "\u00AD"]) for (let i = 1; i < github.length; i++) assert.equal(leak(note(`pushed ${insertAt(github, [i], x)}`), github), null, `${x} at ${i}`);
    for (const x of [END, "\u200B"]) { assert.equal(leak(note(`Token${x}${github}`), github), null, x); assert.equal(leak(note(`Token${x}${aws}${x}js`), aws), null, x); }
    assert.equal(leak(note(`key ${insertAt(own, [9], "\u200B")}`, { scrub }), own), null);
  });
  test("a quote of the user is cleaned as well", () => { const r = note("x", { quotes: [`use ${insertAt(github, [12], "\u200B")} please`] }); assert.equal(leak(r, github), null, r); assert.match(r, /The user said: "use \[redacted\] please"/); });
  for (const [name, o] of [["null", { scrub: null }], ["left out", {}], ["one that only knows the stored keys", { scrub: (s) => s.replaceAll(own, "[redacted]") }]]) test(`createFreshStart with a cleaner that is ${name}: neither the files nor the note hold a key`, async () => {
    const messages = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "queen" : "user", text: `message ${i} ${github}`, meta: i === 1 ? { freshNote: `old ${github}` } : {} })); let seen = "";
    const claude = { id: "claude", runner: "claude", available: true, tier: "flagship", defaultPrio: "normal", capabilities: ["read_heavy", "summarize", "review", "scout"], model: "m" };
    const orch = { isThreadBusy: () => false, hasQueued: () => false, hasPendingQuestions: () => false, hasPendingPermissions: () => false, scoutSlot: () => ({ providerId: "claude", model: "m" }), runJobSeat: async ({ cwd }) => { seen = fs.readdirSync(cwd).map((f) => fs.readFileSync(path.join(cwd, f), "utf8")).join("\n"); return { ok: true, text: `## Done\n- pushed with ${insertAt(github, [12], "\u200B")}\n## Left\n- x\n## Decided + Why\n- x\n## Open\n- x` }; } };
    const store = { state: { workers: [] }, getThread: () => ({ id: "t1" }), getMessages: () => messages, getProtocol: () => "normal", getProject: () => null };
    const fresh = createFreshStart({ store, orchestrator: () => orch, busyReason: () => null, getRouterState: async () => ({ providers: { claude }, order: ["claude"], priorities: {}, protocol: "normal" }), readSeats: () => [], tmpRoot: tempDir("rsds-v131-fresh-"), ...o });
    const r = await fresh.draft("t1"); assert.match(seen, /message 1/); assert.equal(leak(seen, github), null, "what the AI model reads"); assert.match(r.note, /pushed with/); assert.equal(leak(r.note, github), null, r.note);
  });
  test("the return of a bee: a key behind a word, and a stored key that a hidden sign splits", () => {
    for (const x of ["\u200B", "\u00AD", "\u{E0041}"]) {
      const all = (said, o) => { const r = parseWorkerReturn(`Did ${said}\nProof: ran ${said}\nStill open: ${said}\nBLOCKED: may I use ${said}?`, o); assert.ok(r.proof && r.stillOpen && r.blocked && r.body); return [r.body, r.proof, r.stillOpen, r.blocked, ...returnLines({ ...r, files: [said] }, o)]; };
      for (const v of all(`Token${x}${github}`)) assert.equal(leak(v, github), null, v);
      for (const v of all(`Token${x}${aws}${x}js`)) assert.equal(leak(v, aws), null, v);
      for (let i = 1; i < own.length; i++) { const said = insertAt(own, [i], x); for (const v of all(said, { scrub })) assert.equal(leak(v, own), null, v); assert.equal(leak(neutralizeReturnLabels(said, { scrub }), own), null); }
      for (const o of [undefined, {}, { scrub: null }]) for (const v of all(insertAt(github, [12], x), o)) assert.equal(leak(v, github), null, v);
    }
    const long = parseWorkerReturn(`x\nBLOCKED: ${"word ".repeat(400)}`).blocked; assert.ok(long.length > 100);
    for (let pad = 0; pad < 45; pad++) { const q = `BLOCKED: ${"w".repeat(long.length - pad)} ${github}`; assert.equal(leak(parseWorkerReturn(`x\n${q}`).blocked, github), null, `cut last, ${pad}`); }
  });
  test("the stuck card: no cleaner is the general one, and an own one gets it behind it", () => {
    for (const o of [{ scrub: null }, { scrub: undefined }, {}, { scrub: (s) => s.replaceAll(own, "[redacted]") }]) for (const v of [failureTail({ stderr: `Error ${github}` }, o), failureTail({ stderr: `Error ${github}`, stdout: `log ${github}` }, o), sealFailureOf("test", {}, `Error ${github}`, o).tail]) { assert.match(v, /Error \[redacted\]/); assert.equal(leak(v, github), null, v); }
    for (const x of ["", "\u200B", "\u0000", "\u0007"]) for (let i = 1; i < own.length; i++) assert.equal(leak(failureTail({ stderr: `Error ${insertAt(own, [i], x)}` }, { scrub }), own), null, `${JSON.stringify(x)} at ${i}`);
  });
});

describe("nobody passed a cleaner: the general one runs", () => {
  const dbs = []; after(() => { for (const db of dbs) db.close(); });
  const pad = () => { const { db } = openDatabase(path.join(tempDir("rsds-v131-mem-"), "a.db")); dbs.push(db); return M.createProjectMemory(db); };
  const token = TOKENS.github; const P = ["p1", "x"]; const clean = (v, why) => assert.equal(leak(String(v), token), null, `${why}: ${v}`);
  for (const [name, o] of [["left out", {}], ["null", { scrub: null }]]) {
    test(`notes, ${name}`, () => {
      clean(M.cleanFact(`a ${token}`, o), "cleanFact"); clean(cleanHandoff(`a ${token}`, o), "cleanHandoff");
      assert.equal(M.isUserRuleQuote("Use [redacted] here", [{ role: "user", text: `Use ${token} here` }], o), true);
      const r = M.cleanMemoryOps([{ op: "set", topic: "a", text: `b ${token}` }, { op: "set", topic: token, text: "x" }], o); assert.equal(r.ops.length, 1); clean(r.ops[0].text, "cleanMemoryOps"); assert.match(r.refused[0], /looks like a password/);
      const m = pad(); const e = m.addByUser(...P, { topic: "a", text: `b ${token}` }, o); clean(e.text, "addByUser"); clean(m.editByUser(...P, e.id, { text: `c ${token}` }, { ifRev: e.rev, ...o }).text, "editByUser"); assert.throws(() => m.addByUser(...P, { topic: token, text: "x" }, o), /secret/);
    });
    test(`live text, engine log, chat list and report files, ${name}`, () => {
      const s = "scrub" in o ? createStreamScrubber(null) : createStreamScrubber(); clean(s.push(`a ${token.slice(0, 20)}`) + s.push(`${token.slice(20)} b`) + s.flush(), "createStreamScrubber");
      clean(engineLog({ stdout: `Godot Engine\nERROR: bad ${token}\n` }, o).lines.join(), "engineLog");
      const list = (title) => buildThreadIndex({ threads: [{ id: "a", title, updatedAt: 2 }, { id: "b", title: "old", updatedAt: 1 }], ...o }).join("\n"); assert.match(list("My chat"), /"My chat"/); clean(list(`key ${token}`), "buildThreadIndex"); clean(list(`${"long ".repeat(12)}${token}`), "a title is cut last");
      const files = createReportFiles({ dataDir: tempDir("rsds-v131-rep-"), ...o }); clean(fs.readFileSync(path.join(files.folder("job_1"), path.basename(files.save("job_1", "task", `a ${token}`))), "utf8"), "createReportFiles");
    });
    test(`cooldown and Smart Compact, ${name}`, async () => {
      const store = { state: {}, saveRows() {} }; const c = createToolCooldowns({ store, setTimer: () => null, clearTimer() {}, ...o }); c.noteImageRun({ providerId: "gemini", res: { ok: false, error: `429 quota exceeded for ${token}`, text: "", steps: [] } }); assert.match(JSON.stringify(store.state), /quota exceeded/); clean(JSON.stringify(store.state), "createToolCooldowns"); c.close();
      const m = pad(); const messages = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "queen" : "user", text: `message ${i} ${token}` })); let seen = "";
      const orch = { scoutSlot: () => ({ providerId: "claude", model: "m" }), runJobSeat: async ({ cwd }) => { seen = fs.readdirSync(cwd).map((f) => fs.readFileSync(path.join(cwd, f), "utf8")).join("\n"); return { ok: true, text: `CODES: x\nPROJECT_MEMORY: ${JSON.stringify([{ op: "set", topic: "a", text: `b ${token}` }])}` }; } };
      const claude = { id: "claude", runner: "claude", available: true, tier: "flagship", defaultPrio: "normal", capabilities: ["read_heavy", "summarize", "review", "scout"], model: "m" };
      const smart = createSmartCompact({ store: { projectMemory: m, getMessages: () => messages, addMessage() {}, updateThread() {}, getThread: () => ({ id: "t1" }), getProtocol: () => "normal" }, orchestrator: () => orch, getRouterState: async () => ({ providers: { claude }, order: ["claude"], priorities: {}, protocol: "normal" }), tmpRoot: tempDir("rsds-v131-smart-"), ...o });
      const r = await smart.sync("t1", messages, { project: { id: "p1", path: "x" }, timeoutMs: 5000 }); assert.equal(r.status, "done", JSON.stringify(r)); assert.match(seen, /message 1/); clean(seen, "what the AI model reads"); clean(m.list("p1")[0].text, "what is saved");
    });
  }
  test("a note that was saved with a key is cleaned again before it goes into a prompt", () => {
    const text = rotationRecapLines([{ role: "queen", text: "x", at: 10, meta: { sessionRotated: { tokens: 1, ceiling: 1 }, rotationHandoff: `Goal: push ${insertAt(token, [9], "```")}` } }]).join("\n"); assert.match(text, /> Goal: push/); clean(text, "rotationRecapLines");
  });
  test("runners without a cleaner of their own do not switch it off", () => { const o = new Orchestrator({ store: { state: {} }, getRouterState: async () => ({}), runners: {} }); clean(o.scrub(`a ${token}`), "Orchestrator"); });
});

describe("one helper puts the general cleaner behind the app's own", () => {
  test("stored keys and general shapes are both hidden, in that order, and only once", async () => {
    const { combineScrub } = await import("../server/secret_cleaner.mjs"); let runs = 0;
    const both = combineScrub((s) => { runs++; return s.replaceAll("my-own-key", "[hidden]"); }); assert.equal(both(`${TOKENS.github} my-own-key`), "[redacted] [hidden]"); assert.equal(runs, 1);
    assert.equal(combineScrub(both), both, "a combined one is not wrapped again"); for (const none of [undefined, null, 7]) assert.equal(combineScrub(none)(TOKENS.github), "[redacted]");
    assert.equal(combineScrub(() => null)("x"), "", "no answer is no text"); assert.deepEqual([TOKENS.github, TOKENS.npm].map(combineScrub()), ["[redacted]", "[redacted]"]);
  });
});
