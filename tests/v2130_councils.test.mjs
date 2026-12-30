// v2.13.0 Part B + C: the three councils, Shared-Plan Co-Editing in Pass A and Pass B, seats from every CLI, limits and saves.
// Seats are in-memory mocks: no CLI starts and no quota is used. Databases and folders live in os.tmpdir().
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createCouncilEngine, createSharedPlan, mergeSharedPlan, roundPlan, sameText, seatWeight, QUEEN_SUMMARY_LABEL } from "../server/council.mjs";
import { chosenFiles, workingChange } from "../server/council_evidence.mjs";
import { COUNCIL_KINDS, COUNCIL_META, councilModels, councilTurns, defaultCouncil, normalizeCouncil, recommendCouncil, resolveCouncil } from "../server/council_presets.mjs";
import { createCouncilService, ROYAL_TOKEN_MS, ULTRA_NOTE } from "../server/council_service.mjs";
import { DB_FILENAME, openDatabase } from "../server/db_store.mjs";
import { Orchestrator, FABLE_TOOL_CAP } from "../server/orchestrator.mjs";
import { StateStore } from "../server/state_store.mjs";
import { createStudioStore } from "../server/studio_store.mjs";
import { councilSettingsHtml, effortFor, modelPickerHtml, presetSummary, turnsOf, ULTRA_TEXT } from "../web/council_settings.js";
import { COUNCIL_NAMES, councilStartCardHtml, createCouncilLauncher } from "../web/council_start.js";
import { councilDecisionHtml, councilProgress, councilRunHtml, createCouncilPane, filesInText } from "../web/studio_council_view.js";

const temps = [];
const closers = [];
const tmp = (name) => { const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `hmd-v2130-${name}-`))); temps.push(d); return d; };
after(() => {
  for (const c of closers) { try { c(); } catch { /* already closed */ } }
  for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ } }
});

const SEATS = ["astra", "fable", "opus", "neon"];
const SAME = { decision: "Ship it", evidence: "Tests pass", roadmap: "1. Merge", risks: "None known" };
const fence = (o) => `My answer.\n\n\`\`\`council-patch\n${JSON.stringify(o)}\n\`\`\`\n`;
const patchA = (sections = SAME, choice = "Ship") => fence({ vote: { choice, evidence: ["a.mjs:1"], reason: "ok" }, sections, signoff: { status: "APPROVE", reason: "looks right" } });
const patchB = (resolutions = {}, { choice = "Ship", status = "APPROVE", reason = "fine" } = {}) => fence({ resolutions, vote: { choice }, signoff: { status, reason } });
const base = { projectId: "p1", topic: "Ship the parser?", contextText: "EVIDENCE-42" };
/** script[round](seatId, request) -> answer text, { ok, text, status, error } or throw. "A" / "B" stand for both kinds of last round. */
function council(script = {}, over = {}) {
  const calls = [];
  const answer = (q) => (script[q.round] || script[q.round.slice(-1)] || (/A$/.test(q.round) ? () => patchA() : /B$/.test(q.round) ? () => patchB() : (s) => `round ${q.round} by ${s}`))(q.seat.id, q);
  const engine = createCouncilEngine({ runSeat: async (q) => { calls.push(q); return answer(q); }, summarize: async (q) => { calls.push({ ...q, round: "queen", seat: { id: "queen" } }); return "All in all: ship it."; }, ...over });
  return { engine, calls, of: (round) => calls.filter((c) => c.round === round), run: (o = {}) => engine.runCouncil({ ...base, ...o }) };
}
const kinds = (r) => r.openPoints.map((p) => p.kind);

const PROVIDERS = () => ({
  fable: { id: "fable", label: "Claude CLI Fable", cli: "claude", runner: "claude", model: "claude-fable-5-2", quotaGroup: "claude", available: true },
  claude: { id: "claude", label: "Claude CLI", cli: "claude", runner: "claude", model: "claude-opus-5-6", quotaGroup: "claude", available: true },
  codex: { id: "codex", label: "Codex CLI", cli: "codex", runner: "codex", model: "gpt-6.3-astra", quotaGroup: "codex", available: true },
  gemini: { id: "gemini", label: "Gemini", cli: "agy", runner: "agy", model: "gemini-4-neon", quotaGroup: "gemini", available: true },
});
const seat = (id, provider, model, effort = "high", enabled = true) => ({ id, provider, model, effort, enabled });
const teamOf = (seats, over = {}) => { const c = defaultCouncil(); for (const k of COUNCIL_KINDS) c.presets[k] = { ...c.presets[k], seats: structuredClone(seats), ...over }; return c; };

describe("rounds and turns", () => {
  test("FAC 4, HC 16 and QRC 24 seat turns; the card's number is the number of calls", async () => {
    for (const [kind, turns, plan] of [["fac", 4, "1"], ["hc", 16, "1,2,3A,3B"], ["qrc", 24, "1,2,3,4,5A,5B"]]) {
      const h = council();
      const card = h.engine.plan({ kind });
      const r = await h.run({ kind, userConfirmed: true });
      const seatCalls = h.calls.filter((c) => c.round !== "queen");
      assert.equal(card.turns, turns); assert.equal(seatCalls.length, turns, kind); assert.equal(r.turnsUsed, turns);
      assert.equal([...new Set(seatCalls.map((c) => c.round))].join(), plan); assert.equal(roundPlan(card.rounds).join(), plan);
      assert.equal(r.status, "done", JSON.stringify(r.openPoints)); assert.ok(seatCalls.every((c) => c.readOnly === true));
    }
  });
  test("with one seat out: 3, 12 and 18", async () => {
    for (const [kind, turns] of [["fac", 3], ["hc", 12], ["qrc", 18]]) {
      const h = council();
      const o = { kind, stage: "code_check", builders: [{ provider: "claude", model: "claude-opus-5-6" }] };
      assert.equal(h.engine.plan(o).turns, turns);
      await h.run({ ...o, userConfirmed: true });
      assert.equal(h.calls.filter((c) => c.round !== "queen").length, turns, kind);
    }
    assert.deepEqual([1, 3, 5].map((r) => councilTurns(r, 4)), [4, 16, 24]);
  });
  test("each council sends its own efforts and silence limit, and no fixed time", async () => {
    for (const [kind, efforts, minutes] of [["fac", ["medium", "medium", "medium", "medium"], 15], ["hc", ["high", "high", "high", "high"], 30], ["qrc", ["max", "max", "max", "xhigh"], 60]]) {
      const h = council();
      await h.run({ kind, userConfirmed: true });
      assert.deepEqual(h.of("1").map((c) => c.effort), efforts, kind);
      assert.ok(h.calls.every((c) => c.limits.stallMs === minutes * 60_000 && !("maxRunMs" in c.limits)), kind);
    }
  });
  test("FAC: the Queen combines the answers, and the text says that nobody signed it", async () => {
    const h = council();
    const r = await h.run({ kind: "fac" });
    assert.equal(r.summary.label, "Queen's summary, not signed off"); assert.equal(r.summary.label, QUEEN_SUMMARY_LABEL); assert.equal(r.summary.text, "All in all: ship it."); assert.equal(r.signedOff, false);
    const [q] = h.of("queen"); for (const s of SEATS) assert.ok(q.prompt.includes(`round 1 by ${s}`));
    assert.deepEqual(r.rounds[0].outputs.map((o) => o.text), SEATS.map((s) => `round 1 by ${s}`), "every single answer is kept");
    const broken = await council({}, { summarize: async () => { throw new Error("no quota"); } }).run({ kind: "fac" });
    assert.equal(broken.status, "needs_user_decision"); assert.deepEqual(kinds(broken), ["no_summary"]); assert.equal(broken.rounds[0].outputs.length, 4);
  });
  test("QRC rounds 3 and 4 read everything that came before", async () => {
    const h = council();
    await h.run({ kind: "qrc", userConfirmed: true });
    for (const c of h.of("3")) for (const s of SEATS) assert.ok(c.prompt.includes(`round 1 by ${s}`) && c.prompt.includes(`round 2 by ${s}`));
    for (const c of h.of("4")) for (const s of SEATS) assert.ok(c.prompt.includes(`round 3 by ${s}`));
    for (const c of h.of("5A")) for (const n of [1, 2, 3, 4]) for (const s of SEATS) assert.ok(c.prompt.includes(`round ${n} by ${s}`));
    assert.match(h.of("3")[0].prompt, /review the reviews/); assert.match(h.of("4")[0].prompt, /push-backs/); assert.match(h.of("5B")[0].prompt, /ROUND 5, PASS B/);
  });
});

describe("Shared-Plan Co-Editing", () => {
  test("Pass B runs even with no conflict, and every seat signs the exact merged text", async () => {
    const h = council();
    const r = await h.run();
    assert.equal(h.of("3B").length, 4); assert.match(h.of("3B")[0].prompt, /Nothing is open/); assert.ok(h.of("3B").every((c) => c.prompt.includes("Ship it")));
    assert.equal(r.signedOff, true); assert.deepEqual(r.signoffs.map((s) => [s.status, s.hash]), SEATS.map(() => ["signed", r.finalHash]));
    assert.match(r.finalText, /## Decision\nShip it/);
  });
  test("a planted conflict is side by side after Pass A, and settled by the seats in Pass B", async () => {
    const h = council({ A: (s) => patchA({ ...SAME, decision: `Use plan ${s === "neon" ? "B" : "A"}` }), B: () => patchB({ decision: { action: "ACCEPT_SEAT", seat: "neon" } }) });
    const seen = [];
    const engine = createCouncilEngine({ runSeat: async (q) => { if (q.round === "3B") seen.push(q.prompt); return /A$/.test(q.round) ? patchA({ ...SAME, decision: `Use plan ${q.seat.id === "neon" ? "B" : "A"}` }) : /B$/.test(q.round) ? patchB({ decision: { action: "ACCEPT_SEAT", seat: "neon" } }) : "x"; } });
    const r = await engine.runCouncil(base);
    assert.ok(seen.every((p) => /\[astra, fable, opus\] use plan A/i.test(p) && /\[neon\] use plan B/i.test(p)), "both texts with the seats behind them");
    assert.equal(r.status, "done"); assert.equal(r.plan.sections.decision.text, "Use plan B", "three seats changed their mind, no weight did");
    assert.equal((await h.run()).status, "done");
  });
  test('"must" and "must not", "> 5" and "-5", "a_b" and "a b" are never merged', () => {
    const pairs = [["You must delete it", "You must not delete it"], ["> 5", "-5"], ["x < 5", "x 5"], ["a_b", "a b"], ["Keep it", "Do not keep it"], ["#5", "5"], ["*.js", ".js"]];
    for (const [x, y] of pairs) {
      assert.notEqual(sameText(x), sameText(y), `${x} / ${y}`);
      const p = (id, d) => ({ seat: id, patch: { sections: { decision: d }, resolutions: {}, vote: null, signoff: null } });
      const v = mergeSharedPlan(createSharedPlan([{ id: "a" }, { id: "b" }]), "3A", [p("a", x), p("b", y)]);
      assert.equal(v.sections.decision.status, "conflict", `${x} / ${y}`); assert.equal(v.sections.decision.proposals.length, 2);
    }
    for (const [x, y] of [["Ship it.", "ship  it"], ["**Ship** it", "Ship it"], ["* one\n* two", "- one\r\n- two"], ["run `npm test`", "run npm test"]]) assert.equal(sameText(x), sameText(y), `${x} / ${y}`);
  });
  test("an objection ends as the user's decision, with the reason beside the answer", async () => {
    const r = await council({ B: (s) => (s === "opus" ? patchB({}, { status: "DISSENT", reason: "no rollback plan" }) : patchB()) }).run();
    assert.equal(r.status, "needs_user_decision"); assert.equal(r.signedOff, false); assert.deepEqual(kinds(r), ["objection"]); assert.match(r.openPoints[0].text, /Opus 5\.6 objects: no rollback plan/);
    assert.match(r.finalText, /Ship it/);
  });
  test("new wording from REVISE is an open alternative, never the final text, even from three seats", async () => {
    const one = await council({ B: (s) => (s === "fable" ? patchB({ decision: { action: "REVISE", text: "Ship it next week", reason: "tests are slow" } }) : patchB()) }).run();
    assert.equal(one.status, "needs_user_decision"); assert.deepEqual(kinds(one), ["unseen_revision"]); assert.equal(one.plan.sections.decision.text, "Ship it");
    assert.deepEqual(one.plan.sections.decision.alternatives.map((a) => [a.seat, a.text]), [["fable", "Ship it next week"]]); assert.doesNotMatch(one.finalText, /next week/);
    assert.equal(one.signoffs.find((s) => s.seat === "fable").status, "other_text", "it approved, but its own choices add up to a different text");
    const many = await council({ B: (s) => (s === "neon" ? patchB() : patchB({ decision: { action: "REVISE", text: "Never ship it" } })) }).run();
    assert.equal(many.status, "needs_user_decision"); assert.doesNotMatch(many.finalText, /Never/); assert.equal(many.plan.sections.decision.status, "split");
    const same = await council({ B: () => patchB({ decision: { action: "REVISE", text: "ship it." } }) }).run();
    assert.equal(same.status, "done", "repeating a text everybody has seen is not new wording");
  });
  test("a 2-2 split shows both texts; no weight settles it", async () => {
    const r = await council({ A: (s) => patchA({ ...SAME, decision: ["fable", "opus"].includes(s) ? "Go left" : "Go right" }), B: (s) => patchB({ decision: { action: "ACCEPT_SEAT", seat: ["fable", "opus"].includes(s) ? "fable" : "astra" } }, { choice: ["fable", "opus"].includes(s) ? "Left" : "Right" }) }).run();
    assert.ok(seatWeight({ provider: "fable" }) + seatWeight({ provider: "claude" }) > seatWeight({ provider: "codex" }) + seatWeight({ provider: "gemini" }), "the weights would have picked a side");
    assert.equal(r.status, "needs_user_decision"); assert.equal(r.plan.sections.decision.status, "split"); assert.equal(r.tally.tie, true);
    assert.deepEqual(r.plan.sections.decision.proposals.map((g) => [g.text, g.seats]), [["Go right", ["astra", "neon"]], ["Go left", ["fable", "opus"]]]); assert.ok(kinds(r).includes("split"));
  });
  test("a silent seat is missing: its Pass A sign-off is never carried over", async () => {
    for (const quiet of [() => "I have nothing to add.", () => { throw new Error("socket closed"); }, () => ({ ok: false, text: patchB(), error: "cut off" })]) {
      const r = await council({ B: (s) => (s === "neon" ? quiet() : patchB()) }).run();
      assert.equal(r.status, "needs_user_decision"); assert.equal(r.signoffs.find((s) => s.seat === "neon").status, "missing"); assert.ok(kinds(r).includes("missing")); assert.match(r.headline, /3 of 4 signed/);
    }
    const noSign = await council({ B: (s) => (s === "neon" ? fence({ vote: { choice: "Ship" } }) : patchB()) }).run();
    assert.equal(noSign.status, "needs_user_decision"); assert.equal(noSign.signoffs[3].status, "missing");
  });
  test("a seat that leaves an open section undecided has not signed it", async () => {
    const r = await council({ A: (s) => patchA({ ...SAME, risks: s === "neon" ? "Slow disk" : "None known" }), B: (s) => (s === "opus" ? patchB() : patchB({ risks: { action: "APPROVE" } })) }).run();
    assert.equal(r.status, "needs_user_decision"); assert.equal(r.signoffs.find((s) => s.seat === "opus").status, "other_text"); assert.equal(r.plan.sections.risks.text, "None known");
  });
  test("the final text holds points of more than one model", async () => {
    const r = await council({ A: (s) => patchA({ ...SAME, decision: s === "astra" ? "From Astra" : `d ${s}`, risks: s === "neon" ? "From Neon" : `r ${s}` }), B: () => patchB({ decision: { action: "ACCEPT_SEAT", seat: "astra" }, risks: { action: "ACCEPT_SEAT", seat: "[neon]" } }) }).run();
    assert.equal(r.status, "done"); assert.match(r.finalText, /From Astra[\s\S]*From Neon/);
  });
});

describe("the user's decision", () => {
  const split = () => council({ A: (s) => patchA({ ...SAME, decision: ["fable", "opus"].includes(s) ? "Go left" : "Go right" }), B: (s) => patchB({ decision: { action: "ACCEPT_SEAT", seat: ["fable", "opus"].includes(s) ? "fable" : "astra" } }) });
  test("Accept, Follow and Reject are saved with the run, once", async () => {
    const dir = tmp("db"); const { db } = openDatabase(path.join(dir, DB_FILENAME)); closers.push(() => db.close());
    const objection = { B: (s) => (s === "opus" ? patchB({ decision: { action: "REVISE", text: "Wait", reason: "risky" } }, { status: "DISSENT", reason: "risky" }) : patchB()) };
    for (const [choice, status, text] of [["accept", "accepted", /Ship it/], ["follow", "accepted", /## Decision\nWait/], ["reject", "rejected", null]]) {
      const h = council(objection, { store: createStudioStore(db, { dataDir: dir }) });
      const r = await h.run();
      const d = h.engine.decide(r.runId, { choice, seat: choice === "follow" ? "opus" : null }); assert.equal(d.ok, true, d.message);
      const saved = h.engine.getRun(r.runId);
      assert.equal(saved.status, status); assert.equal(saved.result.decision.choice, choice); assert.ok(saved.result.decision.at > 0);
      if (text) assert.match(saved.result.decision.finalText, text); else assert.equal(saved.result.decision.finalText, null);
      assert.equal(saved.result.rounds.length, 4, "the run itself is kept"); assert.equal(h.engine.decide(r.runId, { choice: "accept" }).error, "nothing_to_decide");
    }
  });
  test("a split needs a pick; a signed council has nothing to decide", async () => {
    const h = split(); const r = await h.run();
    assert.equal(h.engine.decide(r.runId, { choice: "accept" }).error, "pick_needed"); assert.equal(h.engine.decide(r.runId, { choice: "accept", picks: { decision: 9 } }).error, "pick_needed"); assert.equal(h.engine.decide(r.runId, { choice: "maybe" }).error, "bad_choice");
    assert.match(h.engine.decide(r.runId, { choice: "accept", picks: { decision: 1 } }).run.result.decision.finalText, /Go left/);
    const ok = council(); const done = await ok.run(); assert.equal(ok.engine.decide(done.runId, { choice: "reject" }).error, "nothing_to_decide");
  });
});

describe("seats", () => {
  test("the builder sits out of a code check, never of planning; the Queen's own family may plan", () => {
    const o = { kind: "hc", providers: PROVIDERS(), builders: [{ provider: "claude", model: "claude-opus-5-6" }] };
    const check = resolveCouncil({ ...o, stage: "code_check" }); assert.deepEqual(check.seats.map((s) => s.id), ["astra", "fable", "neon"]); assert.deepEqual(check.out.map((x) => [x.id, x.reason]), [["opus", "built this code"]]);
    assert.equal(resolveCouncil({ ...o, stage: "planning" }).turns, 16);
    const google = resolveCouncil({ ...o, stage: "code_check", builders: [{ provider: "gclaude", model: "claude-opus-5-5" }] }); assert.ok(!google.seats.some((s) => s.id === "opus"), "the same model through another CLI is the same author");
  });
  test("fewer than two checkers: the user is asked, one model is never a council", async () => {
    const builders = [{ provider: "claude", model: "" }, { provider: "fable", model: "" }, { provider: "codex", model: "" }];
    const h = council({}, { getProviders: PROVIDERS });
    const card = h.engine.plan({ kind: "hc", stage: "code_check", builders }); assert.equal(card.canStart, false); assert.match(card.problem, /Only 1 model can check this code.*Add a model/);
    const r = await h.run({ stage: "code_check", builders }); assert.equal(r.error, "too_few_seats"); assert.equal(h.calls.length, 0);
    assert.throws(() => normalizeCouncil({ presets: { hc: { ...defaultCouncil().presets.hc, seats: [seat("a", "codex", "gpt-6.3-astra")] } } }, { strict: true }), /at least 2 models/);
    assert.throws(() => normalizeCouncil({ presets: { hc: { ...defaultCouncil().presets.hc, seats: SEATS.map((id) => ({ ...defaultCouncil().presets.hc.seats.find((s) => s.id === id), enabled: id === "neon" })) } } }, { strict: true }), /at least 2 models/);
  });
  test("two models of one CLI sit together, each with its own model and effort", async () => {
    const council2 = teamOf([seat("opus", "claude", "claude-opus-5-6", "max"), seat("sonnet", "claude", "claude-sonnet-5-6", "low")]);
    const h = council({}, { getSettings: () => ({ council: council2 }), getProviders: PROVIDERS });
    const r = await h.run();
    assert.equal(r.turns, 8); assert.deepEqual(h.of("1").map((c) => [c.seat.provider, c.seat.model, c.effort]), [["claude", "claude-opus-5-6", "max"], ["claude", "claude-sonnet-5-6", "low"]]); assert.deepEqual(r.signoffs.map((s) => s.seat), ["opus", "sonnet"]);
    const twins = resolveCouncil({ council: teamOf([seat("a", "claude", "claude-opus-5-6"), seat("a", "claude", "claude-opus-5-6")]), providers: PROVIDERS() }); assert.deepEqual(twins.seats.map((s) => s.label), ["Opus 5.6 (1)", "Opus 5.6 (2)"]); assert.notEqual(twins.seats[0].id, twins.seats[1].id);
  });
  test("SAVE, sign-in, live quota, no read-only mode and a missing level each name their reason", () => {
    const p = PROVIDERS(); p.fable.prio = "save"; p.claude.needsSignIn = true; p.grok = { id: "grok", label: "Grok Build", runner: "extra", cli: "grok", model: "grok-5", noReadOnly: true, available: true };
    const c = teamOf([seat("astra", "codex", "gpt-6.3-astra"), seat("fable", "fable", "claude-fable-5-2"), seat("opus", "claude", "claude-opus-5-6"), seat("grok", "grok", "grok-5", null), { ...seat("neon", "gemini", "gemini-4-neon"), effort: "max" }]);
    const r = resolveCouncil({ council: c, providers: p, quotaBlocked: (x) => x.id === "codex" });
    assert.deepEqual(r.out.map((o) => [o.id, o.reason]), [["astra", "out of quota"], ["fable", "on SAVE"], ["opus", "signed out"], ["grok", "no read-only mode"], ["neon", "has no Max effort"]]); assert.equal(r.canStart, false);
  });
  test("the model list has every reachable model, and unusable ones say why", () => {
    const p = PROVIDERS(); p.gemini.prio = "save"; p.grok = { id: "grok", label: "Grok Build", runner: "extra", model: "grok-5", noReadOnly: true, available: true }; p.ollama = { id: "ollama", label: "Ollama", tier: "local", runner: "local", models: ["qwen3:30b"], available: true };
    const groups = councilModels(p); const all = groups.flatMap((g) => g.models); const of = (m) => all.find((x) => x.model === m);
    assert.deepEqual([of("claude-opus-5-6").reason, of("gemini-4-neon").reason, of("grok-5").reason, of("qwen3:30b").reason], [null, "on SAVE", "no read-only mode", null]);
    assert.equal(of("claude-fable-5-2").provider, "fable"); assert.deepEqual(of("gpt-6.3-astra").efforts, ["low", "medium", "high", "xhigh", "max", "ultra"]); assert.ok(!JSON.stringify(groups).includes("persistent"));
  });
});

describe("settings and upgrade", () => {
  const boot = (dir, settings) => { if (settings) fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ version: 1, settings })); const s = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "swarm.json") }); closers.push(() => s.close?.()); return s; };
  test("an untouched old list gets the new defaults; an edited one survives as a custom team; Quick Decision seats are gone", () => {
    for (const seats of [["fable", "codex", "gclaude"], ["fable", "codex", "gemini"], []]) {
      const s = boot(tmp("old"), { council: { seats, quick: ["codex"] } }).state.settings;
      assert.deepEqual(s.council, defaultCouncil()); assert.equal(s.councilSeatsUserEdited, false);
    }
    const own = boot(tmp("own"), { council: { seats: ["codex", "qwen", "gclaude"], quick: ["codex"] } }).state.settings;
    assert.deepEqual(own.council.presets.hc.seats.map((x) => [x.provider, x.model, x.enabled]), [["codex", "", true], ["qwen", "", true], ["gclaude", "", true]]); assert.equal(own.councilSeatsUserEdited, true); assert.equal("quick" in own.council, false);
    const chosen = boot(tmp("chosen"), { council: { seats: ["fable", "codex", "gemini"] }, councilSeatsUserEdited: true }).state.settings; assert.deepEqual(chosen.council.presets.hc.seats.map((x) => x.provider), ["fable", "codex", "gemini"], "the old default, picked on purpose");
    const lone = boot(tmp("lone"), { council: { seats: ["qwen"] } }).state.settings; assert.equal(lone.council.presets.hc.seats[0].provider, "qwen"); assert.equal(lone.council.presets.hc.seats.length, 2);
  });
  test("a saved team survives restarts, and a bad save changes nothing", () => {
    const dir = tmp("keep"); const s = boot(dir, {}); const c = teamOf([seat("x", "claude", "claude-sonnet-5-6", "max"), seat("y", "codex", "gpt-6.3-astra", "ultra")], { rounds: 5 });
    s.updateSettings({ council: c }); s.saveNow?.(); s.flush?.();
    const again = boot(dir).state.settings; assert.deepEqual(again.council.presets.hc.seats, c.presets.hc.seats); assert.equal(again.council.presets.hc.rounds, 5); assert.equal(again.council.presets.qrc.recommend, "never"); assert.equal(again.councilSeatsUserEdited, true);
    const hc = (o) => ({ council: { presets: { hc: { ...defaultCouncil().presets.hc, ...o } } } });
    for (const [bad, why] of [[hc({ rounds: 4 }), /1, 3 or 5/], [hc({ seats: [seat("a", "gemini", "gemini-4-neon", "max"), seat("b", "codex", "gpt-6.3-astra")] }), /Gemini 4 Neon has no Max effort/], [hc({ seats: [seat("a", "codex", "--evil"), seat("b", "codex", "x")] }), /invalid model/], [hc({ seats: [seat("a", "codex", "gpt-6.3-astra", "persistent"), seat("b", "codex", "x")] }), /not an effort level/]])
      assert.throws(() => s.updateSettings(bad), (e) => e.status === 400 && why.test(e.message));
    assert.deepEqual(s.state.settings.council, normalizeCouncil(c));
  });
  test("QRC can never be set to be recommended", () => {
    const c = defaultCouncil(); c.presets.qrc.recommend = "any"; c.presets.fac.recommend = "never"; c.presets.hc.recommend = "never";
    assert.equal(normalizeCouncil(c, { strict: true }).presets.qrc.recommend, "never"); assert.equal(recommendCouncil({ text: "x", council: c }).kind, null);
    for (const text of ["Rename a label", "Rewrite the database migration and the login", "x".repeat(5000)]) for (const stage of ["planning", "code_check"]) assert.notEqual(recommendCouncil({ text, stage, lines: 9000 }).kind, "qrc");
    assert.equal(recommendCouncil({ text: "Rename a label" }).kind, "fac"); assert.equal(recommendCouncil({ text: "Change the login" }).kind, "hc"); assert.equal(recommendCouncil({ stage: "code_check", text: "Tidy up", files: 9 }).kind, "hc");
  });
});

describe("reports that fit, saves and seat statuses", () => {
  test("evidence that is too big stops before any seat starts", async () => {
    const h = council();
    const r = await h.run({ contextText: "x".repeat(190_000) });
    assert.equal(r.ok, false); assert.equal(r.error, "evidence_too_big"); assert.match(r.message, /too big for this council.*Nothing was started/); assert.equal(h.calls.length, 0); assert.deepEqual(h.engine.listRuns("p1"), []);
  });
  test("a marker at the end of a 40,000-character report reaches every later round, or the council stops and says so", async () => {
    const long = `${"a".repeat(40_000)}END-MARKER`;
    const h = council({ 1: (s) => (s === "fable" ? long : `short ${s}`) });
    const r = await h.run(); assert.equal(r.status, "done");
    for (const c of [...h.of("2"), ...h.of("3A")]) assert.ok(c.prompt.includes("END-MARKER"), c.round);
    const all = council({ 1: () => long }); const stopped = await all.run({ contextText: "x".repeat(60_000) });
    assert.equal(stopped.status, "failed"); assert.equal(stopped.error, "prompt_too_big"); assert.match(stopped.message, /Round 2 did not start.*Nothing was cut off.*saved/); assert.equal(all.calls.length, 4, "no call of the round that would not fit");
    assert.ok(stopped.rounds[0].outputs.every((o) => o.text.endsWith("END-MARKER")), "and the finished answers are whole");
  });
  test("long reports shrink the length the next round is asked for", async () => {
    const h = council({ 1: () => "b".repeat(20_000) });
    await h.run({ kind: "qrc", userConfirmed: true });
    const ask = (round) => Number(/under (\d+) characters/.exec(h.of(round)[0].prompt)[1]);
    assert.ok(ask("2") < ask("1"), `${ask("2")} < ${ask("1")}`);
  });
  test("every finished answer is on disk before the next round starts, so a restart loses none", async () => {
    const dir = tmp("save"); const { db } = openDatabase(path.join(dir, DB_FILENAME)); closers.push(() => db.close());
    const store = createStudioStore(db, { dataDir: dir }); const seen = {};
    let hang; const h = council({ 2: (s) => { seen.at2 ||= structuredClone(store.getCouncilRun(store.listCouncilRuns("p1")[0].id)); return `two ${s}`; }, "3A": () => new Promise((r) => { hang = r; }) }, { store });
    const ac = new AbortController(); const p = h.run({ signal: ac.signal });
    for (let i = 0; i < 200 && !hang; i++) await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(seen.at2.result.rounds[0].outputs.map((o) => o.text), SEATS.map((s) => `round 1 by ${s}`));
    store.pauseActiveJobsOnBoot(); // what the next start of the app does
    const row = store.getCouncilRun(store.listCouncilRuns("p1")[0].id); assert.equal(row.status, "interrupted"); assert.deepEqual(row.result.rounds.map((r) => r.round), ["1", "2", "3A"]); assert.ok(row.result.rounds[1].outputs.every((o) => o.text.startsWith("two ")));
    ac.abort(); await p;
  });
  test("skipped, running, done, failed, timed_out and partial; the text of a cut-off seat stays", async () => {
    const states = [];
    const h = council({ 1: (s) => { if (s === "fable") return { ok: false, text: "half of it", status: "timed_out", error: "late" }; if (s === "neon") return { ok: false, text: "", status: "timed_out", error: "late" }; return `one ${s}`; }, 2: (s) => { if (s === "astra") throw new Error("boom"); return "two"; } }, { getProviders: () => { const p = PROVIDERS(); p.claude.prio = "save"; return p; }, onUpdate: (r) => states.push(structuredClone(r.result.seatStates)) });
    const r = await h.run();
    assert.equal(states[1].astra.status, "running"); assert.equal(r.seatStates.opus.status, "skipped"); assert.equal(r.seatStates.opus.error, "on SAVE");
    const one = Object.fromEntries(r.rounds[0].outputs.map((o) => [o.seat, [o.status, o.text]])); assert.deepEqual(one, { astra: ["done", "one astra"], fable: ["partial", "half of it"], neon: ["timed_out", ""] });
    assert.equal(r.rounds[1].outputs.find((o) => o.seat === "astra").status, "failed"); assert.ok(!r.rounds[1].outputs.some((o) => o.seat === "neon"), "a seat without a first answer does not come back");
    assert.match(h.of("2")[0].prompt, /cut off before it was finished/); assert.equal(r.failures.some((f) => f.seat === "opus"), false, "a skip is not a failure"); assert.equal(r.status, "needs_user_decision");
  });
});

// ------------------------------------------------------------------------------------------------ service
const git = (cwd, ...a) => execFileSync("git", a, { cwd, windowsHide: true, encoding: "utf8", timeout: 20_000 });
function repo() {
  const dir = tmp("repo"); git(dir, "init", "-q"); git(dir, "config", "user.email", "t@example.com"); git(dir, "config", "user.name", "T"); git(dir, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n"); git(dir, "add", "-A"); git(dir, "commit", "-q", "-m", "first"); return dir;
}
function service({ dir = tmp("plain"), providers = PROVIDERS(), answer = null, excluded = [], workers = [], council: saved = null, job = null, clock = { t: Date.now() } } = {}) {
  const calls = []; const events = [];
  const store = { state: { settings: { council: saved || defaultCouncil() }, workers }, getProject: (id) => (id === "p1" ? { id, path: dir } : null), getThread: () => null, getProtocol: () => "normal", recordDetachedUsage() {} };
  const orch = { quotaExcluded: () => excluded, updateHold: null, queenSlot: () => ({ effort: "high" }), runJobSeat: async (o) => { calls.push(o); return answer ? answer(o) : { ok: true, text: /PASS A/.test(o.prompt) ? patchA() : /PASS B/.test(o.prompt) ? patchB() : "answer", workerId: "w" }; } };
  const studio = { auditTarget: () => job, jobEvidence: async () => ({ text: `Report\n${job.diff}`, changes: job.diff, cwd: dir }), jobBuilders: () => job.builders, integrationHead: async () => "head1", linkCouncil() {}, changed() {} };
  const svc = createCouncilService({ store, orch: () => orch, studio, emit: (type, d) => events.push({ type, ...d }), queenSeat: () => ({ providerId: "claude", model: "claude-opus-5-6" }), routerState: async () => ({}), providersNow: () => providers, now: () => clock.t });
  return { svc, calls, events, clock, done: async (o) => { const r = await svc.run({ projectId: "p1", topic: "Plan it", ...o }); await svc.whenDone("p1"); return svc.get(r.id); } };
}
describe("the council service", () => {
  test("QRC starts only from the user's click on the warning: no token, a used, foreign or old one is refused before any spend", async () => {
    const h = service(); const go = (o) => h.svc.run({ projectId: "p1", topic: "x", kind: "qrc", ...o }); const no = (e) => e.status === 403 && /your own click/.test(e.message);
    await assert.rejects(go({}), no); await assert.rejects(go({ confirmed: true }), no); await assert.rejects(go({ confirmed: true, confirmToken: "f".repeat(48) }), no);
    const w = await h.svc.royalWarning({ projectId: "p1", topic: "x" }); assert.match(w.text, /5x or more usage than Medium/); assert.equal(w.card.turns, 24);
    await assert.rejects(go({ confirmToken: w.confirmToken }), no, "the token alone is not a click");
    h.clock.t += ROYAL_TOKEN_MS + 1; await assert.rejects(go({ confirmed: true, confirmToken: w.confirmToken }), no); assert.equal(h.calls.length, 0);
    const w2 = await h.svc.royalWarning({ projectId: "p1", topic: "x" }); await go({ confirmed: true, confirmToken: w2.confirmToken }); await h.svc.whenDone("p1"); assert.equal(h.calls.length, 24);
    await assert.rejects(go({ confirmed: true, confirmToken: w2.confirmToken }), no, "one click, one council");
    assert.equal((await council().run({ kind: "qrc" })).error, "royal_not_confirmed", "and the engine itself refuses too");
  });
  test("the start card: three councils, who sits out, live quota, a suggestion that is never QRC", async () => {
    const h = service({ excluded: ["gemini"] }); const e = await h.svc.estimate({ projectId: "p1", topic: "Rename a label" });
    assert.deepEqual(COUNCIL_KINDS.map((k) => e.cards[k].turns), [3, 12, 18]); assert.deepEqual(e.cards.hc.out, [{ id: "neon", label: "Gemini 4 Neon", reason: "out of quota", builder: false }]); assert.equal(e.recommended, "fac"); assert.equal(h.calls.length, 0);
    const p = PROVIDERS(); for (const x of Object.values(p)) x.weeklyPct = 99; const dry = service({ providers: p }); await assert.rejects(dry.svc.run({ projectId: "p1", topic: "x" }), (x) => x.status === 409 && /at least 2/.test(x.message)); assert.equal(dry.calls.length, 0);
  });
  test("each seat runs its own model, effort and limits, read-only, with a strict effort", async () => {
    const h = service(); const r = await h.done({ kind: "hc" }); assert.equal(r.status, "done"); assert.equal(h.calls.length, 16);
    assert.deepEqual(h.calls.slice(0, 4).map((c) => [c.provider.id, c.model, c.effort]), [["codex", "gpt-6.3-astra", "high"], ["fable", "claude-fable-5-2", "high"], ["claude", "claude-opus-5-6", "high"], ["gemini", "gemini-4-neon", "high"]]);
    assert.ok(h.calls.every((c) => c.readOnly && c.strictEffort && c.role === "council" && c.limits.stallMs === 1_800_000 && c.limits.maxRunMs === undefined));
    const live = h.events.filter((e) => e.type === "council_update"); assert.ok(live.length > 16); assert.ok(live.every((e) => e.run.result.rounds.every((x) => x.outputs.every((o) => !("text" in o)))), "answers are not pushed over and over");
  });
  test("a code check always carries the whole frozen change, and the job's builder sits out", async () => {
    const job = { id: "j1", diff: `diff --git a/x b/x\n+++ b/x\n+${"y".repeat(30_000)}LAST-LINE`, builders: [{ provider: "codex", model: "gpt-6.3-astra" }] };
    const h = service({ job }); const r = await h.done({ source: "studio_job", kind: "hc" }); assert.equal(r.result.stage, "code_check"); assert.equal(h.calls.length, 12); assert.ok(h.calls.every((c) => c.prompt.includes("LAST-LINE"))); assert.ok(!h.calls.some((c) => c.provider.id === "codex"));
    const other = service({ job: { ...job, builders: [{ provider: "claude", model: "claude-opus-5-6" }] } }); await other.done({ source: "studio_job" }); assert.ok(other.calls.filter((c) => c.provider.id === "codex").every((c) => c.prompt.includes("LAST-LINE")), "Astra too");
    const empty = service({ job: { ...job, diff: " " } }); await assert.rejects(empty.svc.run({ projectId: "p1", topic: "x", source: "studio_job" }), /no change to check/); assert.equal(empty.calls.length, 0);
    assert.equal((await council().run({ stage: "code_check", contextText: "" })).error, "evidence_required");
  });
  test("a code check of the project folder: new files are inside, secrets are not, and an unknown builder is asked for", async () => {
    const dir = repo(); await assert.rejects(service({ dir }).svc.run({ projectId: "p1", topic: "x", stage: "code_check" }), /no change to check/);
    fs.writeFileSync(path.join(dir, "a.txt"), "two\n"); fs.writeFileSync(path.join(dir, "new.txt"), "brand new\n"); fs.writeFileSync(path.join(dir, ".env"), "API_KEY=abcdef123456\n");
    const text = await workingChange(dir); assert.match(text, /-one\r?\n\+two/); assert.match(text, /NEW FILE new\.txt\nbrand new/); assert.match(text, /\.env \(can hold passwords/); assert.doesNotMatch(text, /abcdef123456/);
    const h = service({ dir }); await assert.rejects(h.svc.run({ projectId: "p1", topic: "x", stage: "code_check" }), (e) => e.code === "builder_unknown"); assert.equal(h.calls.length, 0);
    await h.done({ stage: "code_check", builtBy: ["opus"] }); assert.equal(h.calls.length, 12); assert.ok(!h.calls.some((c) => c.provider.id === "claude"));
    const known = service({ dir, workers: [{ projectId: "p1", providerId: "codex", model: "gpt-6.3-astra", readOnly: false, startedAt: Date.now(), endedAt: Date.now() }] }); await known.done({ stage: "code_check" }); assert.ok(!known.calls.some((c) => c.provider.id === "codex"));
  });
  test("planning reads the chosen files, and refuses what it may not or cannot read", async () => {
    const dir = tmp("files"); fs.writeFileSync(path.join(dir, "spec.md"), "THE-SPEC"); fs.writeFileSync(path.join(dir, ".env"), "x"); fs.writeFileSync(path.join(dir, "pic.png"), Buffer.from([137, 80, 0, 0, 0, 1, 2, 0, 9]));
    const h = service({ dir }); await h.done({ files: ["spec.md"], kind: "fac" }); assert.ok(h.calls.slice(0, 4).every((c) => c.prompt.includes("THE-SPEC")));
    for (const [f, why] of [["../x", /not found|not a file/], [".env", /passwords or keys/], ["pic.png", /not a text file/], ["none.md", /not found/]]) assert.throws(() => chosenFiles(dir, [f]), why);
  });
  test("a seat that times out or runs dry keeps its text; the reason is plain", async () => {
    const h = service({ answer: (o) => (o.provider.id === "fable" ? { ok: false, timedOut: true, stallKind: "no_progress", text: "so far", error: "stalled: going in circles for 10m (15 repeated steps with the same result)" } : o.provider.id === "gemini" ? { ok: false, text: "", rateLimits: [{ status: "rejected" }], error: "429" } : { ok: true, text: "fine" }) });
    const r = await h.done({ kind: "fac" }); const by = Object.fromEntries(r.result.rounds[0].outputs.map((o) => [o.seat, o]));
    assert.deepEqual([by.fable.status, by.fable.text, by.neon.status], ["partial", "so far", "failed"]); assert.match(by.fable.error, /going in circles for 10m/); assert.doesNotMatch(by.fable.error, /minutes/); assert.match(by.neon.error, /out of quota/); assert.equal(r.status, "needs_user_decision");
  });
});

describe("Fable's tool cap", () => {
  function orchestrator(answers) {
    const dir = tmp("orch"); const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "board.json") }); closers.push(() => store.close?.()); const calls = [];
    const orch = new Orchestrator({ store, launchStaggerMs: 0, emit: () => {}, getRouterState: async () => ({ providers: PROVIDERS() }), runners: { startRun: (o) => { calls.push(o); return { runId: `r${calls.length}`, pid: 1, promise: Promise.resolve(answers[calls.length - 1] || { ok: true, text: "done", steps: [] }) }; }, stopRun: async () => ({ ok: true }), listRuns: () => [] } });
    const go = (id, o = {}) => orch.runJobSeat({ provider: { ...PROVIDERS()[id], binPath: "x" }, prompt: "Check it", cwd: dir, readOnly: true, role: "council", limits: { maxRunMs: 1_800_000, stallMs: 1_800_000 }, ...o });
    return { calls, go, store };
  }
  test("the budget is in the prompt and on the command, and time is kept back for the answer", async () => {
    const h = orchestrator([]); await h.go("fable");
    assert.equal(h.calls[0].maxTurns, FABLE_TOOL_CAP); assert.match(h.calls[0].prompt, new RegExp(`CALL BUDGET: at most ${FABLE_TOOL_CAP} tool calls`)); assert.ok(h.calls[0].maxRunMs < 1_800_000); assert.equal(h.calls.length, 1);
    const o = orchestrator([]); await o.go("claude"); assert.equal(o.calls[0].maxTurns, undefined); assert.equal(o.calls[0].maxRunMs, 1_800_000); assert.equal(o.calls[0].stallTimeoutMs, 1_800_000);
  });
  test("tools used up or time gone: one last turn in the same session with every tool off", async () => {
    for (const end of [{ hitMaxTurns: true }, { timedOut: true, stallKind: "deadline", stalled: true }]) {
      const h = orchestrator([{ ok: false, text: "looking", steps: [], sessionId: "s1", usage: { inputTokens: 5, outputTokens: 1 }, ...end }, { ok: true, text: "the answer", steps: [], sessionId: "s1", usage: { inputTokens: 7, outputTokens: 2 } }]);
      const r = await h.go("fable");
      assert.equal(h.calls.length, 2); assert.equal(h.calls[1].resume, "s1"); assert.equal(h.calls[1].noTools, true); assert.match(h.calls[1].prompt, /^ANSWER NOW/); assert.ok(h.calls[0].maxRunMs + h.calls[1].maxRunMs <= 1_800_000);
      assert.equal(r.ok, true); assert.equal(r.text, "the answer"); assert.equal(r.finalTurn, true); assert.equal(r.usage.inputTokens, 12); assert.equal(r.usage.outputTokens, 3);
    }
    const quota = orchestrator([{ ok: false, text: "", steps: [], sessionId: "s1", error: "limit" }]); await quota.go("fable"); assert.equal(quota.calls.length, 1, "any other failure is not started again");
  });
  test("a level the model does not have is refused before the start, never lowered", async () => {
    const h = orchestrator([]); const r = await h.go("gemini", { effort: "max", strictEffort: true }); assert.equal(r.ok, false); assert.match(r.error, /no Max effort.*Extra/); assert.equal(h.calls.length, 0);
    await h.go("fable", { effort: "max", strictEffort: true }); assert.equal(h.calls[0].effort, "max");
  });
});

// ------------------------------------------------------------------------------------------------ screens (pure strings)
describe("the screens", () => {
  const XSS = '<img src=x onerror="1">';
  const estimate = async (o = {}, svc = {}) => service(svc).svc.estimate({ projectId: "p1", topic: "Change the login", ...o });
  const click = (sel, dataset = {}) => ({ target: { closest: (s) => (s === sel ? { dataset } : null), matches: () => false } });
  const tick = () => new Promise((r) => setImmediate(r));
  test("start card: the real turns, who sits out and why, FAC or HC on top, QRC only as a manual row", async () => {
    const html = councilStartCardHtml({ estimate: await estimate({}, { excluded: ["gemini"] }), topic: XSS });
    assert.match(html, /data-council-recommended="hc"/); assert.match(html, /data-council-turns="12">12 model turns/); assert.match(html, /data-council-turns="18"/); assert.match(html, /data-council-turns="3">3 model turns \+ Queen&#39;s summary/);
    assert.match(html, /Gemini 4 Neon cannot sit: out of quota/); assert.doesNotMatch(html, /<img|recommended="qrc"/i); assert.ok(html.indexOf('data-council-start="hc"') < html.indexOf('data-council-start="qrc"'));
    const none = Object.values(PROVIDERS()).map((p) => p.id); const off = councilStartCardHtml({ estimate: await estimate({}, { excluded: none }) }); assert.equal((off.match(/data-council-start="\w+"[^>]* disabled/g) || []).length, 3); assert.match(off, /data-council-problem/);
  });
  test("an unknown builder is asked for before Start works", async () => {
    const dir = repo(); fs.writeFileSync(path.join(dir, "a.txt"), "two\n"); const { svc } = service({ dir }); const sent = []; let drawn = "";
    const l = createCouncilLauncher({ api: async (p, b) => { sent.push([p, b]); return p.endsWith("/estimate") ? svc.estimate(b) : { run: { id: "r1" } }; }, rerender: () => { drawn = l.html(); } });
    await l.ask({ projectId: "p1", topic: "x", stage: "code_check" }); assert.match(drawn, /Who built this change/); assert.match(drawn, /data-council-start="hc"[^>]* disabled/);
    const box = { dataset: { councilBuilt: "claude-opus-5-6" }, checked: true }; l.onInput({ target: { closest: () => box } });
    for (let i = 0; i < 100 && !/data-council-turns="12"/.test(drawn); i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(drawn, /Opus 5\.6 sits out: it built this code/); assert.doesNotMatch(drawn, /data-council-start="hc"[^>]* disabled/);
    l.onClick(click("[data-council-start]", { councilStart: "hc" })); await tick(); assert.deepEqual(sent.at(-1), ["/api/v2/council/run", { projectId: "p1", topic: "x", stage: "code_check", builtBy: ["claude-opus-5-6"], kind: "hc" }]);
  });
  test("QRC: the click opens the warning; only its own Start sends the token", async () => {
    const { svc } = service(); const sent = []; let shown = ""; let form = null;
    const modal = (html) => { shown = html; const x = { focus() {} }; form = { querySelector: () => x }; return { back: { querySelector: () => form }, close() {} }; };
    const l = createCouncilLauncher({ api: async (p, b) => { sent.push([p, b]); return p.endsWith("/estimate") ? svc.estimate(b) : p.endsWith("/royal-warning") ? svc.royalWarning(b) : { run: { id: "r" } }; }, modal });
    await l.ask({ projectId: "p1", topic: "x" }); l.onClick(click("[data-council-start]", { councilStart: "qrc" })); for (let i = 0; i < 50 && !shown; i++) await tick();
    assert.match(shown, /High quota drain[^]*5x or more usage than Medium[^]*24 model turns/); assert.ok(!sent.some(([p]) => p.endsWith("/run")), "nothing started yet");
    form.onsubmit({ preventDefault() {} }); await tick(); const [, body] = sent.at(-1); assert.equal(body.kind, "qrc"); assert.equal(body.confirmed, true); assert.match(body.confirmToken, /^[0-9a-f]{48}$/);
  });
  test("progress: every round of 1, 3 and 5 with Pass A and B; the Queen's step for FAC; one status per seat", async () => {
    const labels = (rounds, o = {}) => councilProgress({ status: "running", result: { steps: roundPlan(rounds), rounds: [], ...o } }).map((s) => s.label);
    assert.deepEqual(labels(1), ["Round 1", "Queen Bee"]); assert.deepEqual(labels(3), ["Round 1", "Round 2", "Round 3, Pass A", "Round 3, Pass B"]); assert.equal(labels(5).length, 6); assert.equal(labels(5).at(-1), "Round 5, Pass B");
    const html = councilRunHtml({ id: "r", topic: XSS, status: "running", result: { kind: "hc", stage: "code_check", roundsTotal: 3, turns: 12, turnsUsed: 5, steps: roundPlan(3), rounds: [{ round: "1", outputs: [] }, { round: "2", outputs: [{ seat: "a", status: "running" }] }], seats: [{ id: "a", label: "A" }, { id: "b", label: "B" }], excluded: [{ id: "c", label: "C", reason: "built this code", builder: true }], seatStates: { a: { status: "running" }, b: { status: "timed_out", error: "late" } } } });
    assert.match(html, /turn 5 of 12/); assert.match(html, /class="active" data-round="2"/); assert.match(html, /data-seat-state="running">A · Working/); assert.match(html, /data-seat-state="timed_out" data-tip="late">B · Stopped early/); assert.match(html, /C · Sits out \(built this\)/); assert.match(html, /data-council-stop/); assert.doesNotMatch(html, /<img/);
  });
  test("an objection stands beside the answer; a split needs a pick first; a decision is shown afterwards", async () => {
    const h = council({ B: (s) => (s === "opus" ? patchB({}, { status: "DISSENT", reason: "no rollback" }) : patchB()) }); const r = await h.run(); const run = h.engine.getRun(r.runId);
    const html = councilRunHtml(run); assert.match(html, /Answer \(3 signed off\)[^]*Ship it[^]*Objection: Opus 5\.6[^]*no rollback/); assert.match(html, /data-council-choice="accept"[^>]*>Accept answer/); assert.match(html, /data-council-choice="follow" data-seat="opus"/); assert.match(html, /data-council-choice="reject"/); assert.doesNotMatch(html, /Another Round/i);
    const two = council({ A: (s) => patchA({ ...SAME, decision: ["fable", "opus"].includes(s) ? "Go left" : "Go right" }), B: (s) => patchB({ decision: { action: "ACCEPT_SEAT", seat: ["fable", "opus"].includes(s) ? "fable" : "astra" } }) }); const r2 = await two.run(); const run2 = two.engine.getRun(r2.runId);
    const split = councilDecisionHtml(run2); assert.match(split, /Go right[^]*Go left/); assert.doesNotMatch(split, / checked/); assert.match(split, /data-council-choice="accept"[^>]* disabled/); const picked = councilDecisionHtml(run2, { picks: { decision: 1 } }); assert.doesNotMatch(picked, /data-council-choice="accept"[^>]* disabled/);
    h.engine.decide(r.runId, { choice: "follow", seat: "opus" }); const after = councilRunHtml(h.engine.getRun(r.runId)); assert.match(after, /You followed Opus 5\.6[^]*Follow this objection\nno rollback/); assert.match(after, /data-council-decided="follow"/); assert.doesNotMatch(after, /data-council-decide=/); assert.doesNotMatch(after, /data-council-choice=/);
    const fac = council(); const f = await fac.run({ kind: "fac" }); const s = councilRunHtml(fac.engine.getRun(f.runId)); assert.match(s, /Queen&#39;s summary, not signed off/); assert.match(s, /All answers[^]*round 1 by neon/);
  });
  test("the chat shows this chat's council only, keeps read answers through live updates, and saves the decision", async () => {
    const h = council({ B: (s) => (s === "opus" ? patchB({}, { status: "DISSENT", reason: "no" }) : patchB()) }); const r = await h.run({ threadId: "t1" }); const full = { ...h.engine.getRun(r.runId), threadId: "t1" }; const sent = [];
    const pane = createCouncilPane({ api: async (p, b) => { sent.push([p, b]); return p.includes("/decision") ? { run: { ...full, status: "accepted", result: { ...full.result, decision: { choice: "accept", finalText: "Ship it" } } } } : p.includes("?projectId") ? { runs: [{ ...full, result: undefined }] } : { run: full }; }, toast() {}, getProjectId: () => "p1", rerender() {} });
    await pane.load(); await tick(); assert.equal(pane.chatCards("t2").length, 0); assert.match(pane.chatCards("t1").join(""), /You decide/);
    pane.apply({ projectId: "p1", run: { ...full, light: true, status: "running", result: { ...full.result, plan: undefined, rounds: full.result.rounds.map((x) => ({ ...x, outputs: x.outputs.map(({ text, ...o }) => ({ ...o, chars: 9 })) })) } } }); assert.match(pane.chatCards("t1").join(""), /round 1 by astra/);
    pane.onChatClick(click("[data-council-choice]", { councilChoice: "accept", run: full.id })); await tick(); await tick(); assert.deepEqual(sent.at(-1), [`/api/v2/council/runs/${full.id}/decision`, { choice: "accept", picks: {} }]);
    assert.deepEqual(filesInText("Read @docs/plan.md, ask @sam and me@x.com about @src/a.js."), ["docs/plan.md", "src/a.js"]);
  });
  test("settings: three councils, live turns, real levels, grouped search with reasons, never below two", () => {
    const p = PROVIDERS(); p.gemini.prio = "save"; const groups = councilModels(p); const c = defaultCouncil(); const html = councilSettingsHtml(c, { kind: "qrc", groups, defaults: c, open: "astra" });
    assert.match(html, /4 seats, Max and Extra effort, 5 rounds, 24 model turns \(18 when one builder sits out\)/); assert.match(html, /Never\. It only starts from your own click/); assert.match(html, /<option value="ultra">Ultra/); assert.doesNotMatch(html, /persistent|ultracode/i);
    const neon = html.slice(html.indexOf('data-cn-effort="neon"')); assert.doesNotMatch(neon.slice(0, neon.indexOf("</select>")), /value="(?:max|ultra)"/); assert.match(html, /data-cn-pick="gemini::gemini-4-neon"[^>]* disabled><span>[^<]*<\/span><small>on SAVE/);
    const found = modelPickerHtml({ groups, query: "claude sonnet" }); assert.match(found, /Sonnet 5\.6/); assert.doesNotMatch(found, /GPT-6|Neon/); assert.match(modelPickerHtml({ groups, query: "zzz" }), /No model matches/);
    for (const s of c.presets.hc.seats.slice(2)) s.enabled = false; assert.equal((councilSettingsHtml(c, { kind: "hc", groups }).match(/data-cn-remove="\w+"[^>]* disabled/g) || []).length, 2); assert.match(presetSummary(c.presets.hc), /^2 seats, High effort, 3 rounds, 8 model turns$/);
    c.presets.hc.seats[0].effort = "ultra"; assert.match(councilSettingsHtml(c, { kind: "hc", groups }), /data-cn-ultra/); assert.equal(ULTRA_TEXT, ULTRA_NOTE);
    for (const r of [1, 3, 5]) for (const n of [2, 3, 4, 7]) assert.equal(turnsOf(r, n), councilTurns(r, n)); for (const k of COUNCIL_KINDS) assert.equal(COUNCIL_NAMES[k], COUNCIL_META[k].name);
    assert.deepEqual(["max", "low"].map((e) => effortFor({ efforts: ["low", "medium", "high", "xhigh"] }, e, "max")), ["xhigh", "low"]); assert.equal(effortFor({ efforts: ["low", "ultra"] }, "max", "max"), "low"); assert.equal(effortFor({ efforts: [] }, "max", "max"), null);
  });
});
