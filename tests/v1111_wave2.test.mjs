// v1.1.11, wave 2: a seat on SAVE starts nothing more, the commands and the start of a preview, no speech in tests, damaged pictures and
// archives, cut texts and Royal-Sky typing. Fake CLIs, real Git projects and a real npm.cmd in temporary folders. No window, no sound, no network.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { describeDevice } from "../server/comfy_bridge.mjs";
import { createContactSheet } from "../server/contact_sheet.mjs";
import { createCouncilService } from "../server/council_service.mjs";
import { defaultCouncil } from "../server/council_presets.mjs";
import { createLiveLane } from "../server/live_test.mjs";
import { createMediaBatch } from "../server/media_batch.mjs";
import { createMediaFfmpeg } from "../server/media_ffmpeg.mjs";
import { mediaProblem } from "../server/media_shape.mjs";
import { compileShot, normalizeShot } from "../server/media_prompt.mjs";
import { readTask } from "../server/provider_kling.mjs";
import { sniffMedia } from "../server/media_store.mjs";
import { pickedSeatBlock, seatOnSave } from "../server/router.mjs";
import { UNTYPABLE_RE, parseLine, splitTyped } from "../server/royal_sky_dsl.mjs";
import { bindWorkflow, createRoyalSky } from "../server/royal_sky.mjs";
import { createHoneyClimbService } from "../server/studio.mjs";
import { extractArchiveSync } from "../server/untar.mjs";
import { silentTts } from "../server/voice.mjs";
import { createPreviewManager, safePreviewEnv, validatePreviewCommand } from "../server/worktree_preview.mjs";
import { pausedClimbCardHtml } from "../web/hill_card.js";
import { createVoice } from "../web/voice.js";
import { box, mp4Bytes, pngBytes } from "./media_fixtures.mjs";
import { tempDir } from "./temp_dirs.mjs";
import { closeAll, git, makeHive, until, write } from "./v2120_studio_rig.mjs";

after(closeAll);
const SRC = (rel) => fs.readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const FABLE = "claude-fable-5-2";

// ==== SAVE ====
describe("SAVE: the shared answer", () => {
  test("the live map decides, and a Fable model on Claude Code follows the Fable seat", () => {
    const claude = { id: "claude", runner: "claude", model: "claude-opus-5-6" };
    assert.equal(seatOnSave({ claude: "save" }, claude), true); assert.equal(seatOnSave({ claude: "burn" }, claude), false); assert.equal(seatOnSave(undefined, claude), false); assert.equal(seatOnSave({ claude: "save" }, null), false);
    assert.equal(seatOnSave({ fable: "save" }, claude), false); assert.equal(seatOnSave({ fable: "save" }, claude, FABLE), true); assert.equal(seatOnSave({ fable: "save" }, { ...claude, model: FABLE }), true);
    assert.equal(seatOnSave({ claude: "save" }, { id: "fable", runner: "claude", model: FABLE }), false, "the Fable seat has its own switch"); assert.equal(seatOnSave({ fable: "save" }, { id: "codex", runner: "codex", model: "x-fable" }), false);
  });
  test("a seat the live map does not name has its own level, and what the user chose always wins", () => {
    for (const map of [undefined, {}, { codex: "burn" }]) { assert.equal(seatOnSave(map, { id: "gclaude", defaultPrio: "save" }), true); assert.equal(seatOnSave(map, { id: "gclaude", prio: "save", defaultPrio: "burn" }), true); assert.equal(seatOnSave(map, { id: "gclaude", prio: "normal", defaultPrio: "save" }), false); }
    assert.equal(seatOnSave({ gclaude: "normal" }, { id: "gclaude", prio: "save", defaultPrio: "save" }), false);
  });
  test("a fresh router state adds the default of the seat and why Fable cannot run; no state means only SAVE counts", () => {
    const claude = { id: "claude", runner: "claude", model: "m" }; const st = (fable, prio = "normal") => ({ providers: { claude: { ...claude, prio, available: true }, fable: { id: "fable", available: true, prio: "normal", ...fable } } });
    assert.equal(pickedSeatBlock({}, st({}), claude), null); assert.equal(pickedSeatBlock({}, st({}, "save"), claude), "on SAVE"); assert.match(pickedSeatBlock({}, st({ prio: "save" }), claude, FABLE), /Fable seat is on SAVE/);
    assert.match(pickedSeatBlock({}, st({ needsSignIn: true }), claude, FABLE), /not signed in/); assert.equal(pickedSeatBlock({}, null, claude, FABLE), null); assert.equal(pickedSeatBlock({}, {}, claude, FABLE), null); assert.equal(pickedSeatBlock({ fable: "save" }, null, claude, FABLE), "on SAVE");
  });
});

const isClimb = (o) => /^Improve one measured result/.test(o.prompt); const isBuzz = (o) => /^You work in cycles/.test(o.prompt);
/** The Studio rig with a benchmark in the project; work(o, n) is the n-th run of a climb or marathon bee. */
async function hive(work = () => "ok", router = {}) {
  const runs = [];
  const usage = { fiveHPct: 5, weeklyPct: 5, fiveHAt: Date.now(), weeklyAt: Date.now(), at: Date.now() };
  const h = await makeHive({ telemetry: { providers: { claude: usage, codex: usage, gemini: usage } }, studio: { honeyClimbEnabled: true, everBuzzEnabled: true }, router, run: async (_k, o) => { if (isClimb(o) || isBuzz(o)) { runs.push(o); return work(o, runs.length); } return "ok"; } });
  write(h.dir, "ui/score.txt", "1\n"); write(h.dir, "bench.mjs", 'import fs from "node:fs"; console.log("score: " + fs.readFileSync("ui/score.txt", "utf8").trim());\n');
  write(h.dir, "goal.mjs", 'import fs from "node:fs"; process.exit(Number(fs.readFileSync("ui/score.txt", "utf8")) >= 5 ? 0 : 1);\n');
  await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "bench");
  return { h, runs, router };
}
const SPEC = { goal: "Raise the benchmark score to 5 points", kind: "numeric", owns: ["ui"], guards: [{ cmd: "node", args: ["check.mjs"] }], verifier: { cmd: "node", args: ["bench.mjs"], regex: "score: (\\S+)", direction: "higher", target: 5 }, limits: { attempts: 3 } };
const seatRun = (h, o = {}) => h.orch.runJobSeat({ provider: { id: "claude", label: "Claude", cli: "claude", runner: "claude", model: "claude-opus-5-6", binPath: "x" }, prompt: "Check it", cwd: h.dir, readOnly: true, role: "lead", ...o });

describe("SAVE: runJobSeat()", () => {
  test("a seat on SAVE is held, not failed, and nothing starts; the user's own pick still runs", async () => {
    const { h } = await hive(); const n = () => h.runners.log.length;
    h.store.setPriority({ id: "claude", prio: "save" }); const r = await seatRun(h);
    assert.deepEqual([r.ok, r.held, r.holdReason, r.failureKind, r.notStarted, r.stopped, n()], [false, true, "seat_save", "save", true, false, 0]); assert.match(r.error, /Claude is on SAVE/);
    assert.equal((await seatRun(h, { overrideSave: true })).ok, true); assert.equal(n(), 1);
    h.store.setPriority({ id: "claude", prio: "normal" }); assert.equal((await seatRun(h)).ok, true); assert.equal(n(), 2);
  });
  test("a Fable model on Claude Code follows the Fable seat's SAVE", async () => {
    const { h } = await hive(); h.store.setPriority({ id: "fable", prio: "save" });
    const r = await seatRun(h, { model: FABLE }); assert.equal(r.holdReason, "seat_save"); assert.equal(h.runners.log.length, 0);
    assert.equal((await seatRun(h)).ok, true, "another model on that seat is free"); assert.equal((await seatRun(h, { model: FABLE, overrideSave: true })).ok, true);
  });
  test("SAVE that comes while the bee waits for a slot counts too", async () => {
    const { h } = await hive(); const real = h.orch.acquireWorkerSlot.bind(h.orch); h.orch.acquireWorkerSlot = async (id) => { const release = await real(id); h.store.setPriority({ id: "claude", prio: "save" }); return release; };
    const r = await seatRun(h); assert.equal(r.holdReason, "seat_save"); assert.equal(h.runners.log.length, 0); h.orch.acquireWorkerSlot = real; h.store.setPriority({ id: "claude", prio: "normal" }); assert.equal((await seatRun(h)).ok, true, "the slot was given back");
  });
  test("END NOW and WIND DOWN keep their own answers", async () => {
    const { h } = await hive(); h.store.setPriority({ id: "claude", prio: "save" }); h.store.setProtocol("wind_down"); const r = await seatRun(h); assert.match(r.error, /wind_down/); assert.equal(r.holdReason, undefined);
  });
  test("only the picture that the user asked Gemini for by name may pass SAVE", () => {
    const wizard = SRC("server/project_wizard.mjs"); assert.match(wizard, /overrideSave: wanted === "gemini"/);
    for (const f of ["server/studio.mjs", "server/council_service.mjs", "server/parallel_qa_service.mjs", "server/fresh_start.mjs"]) assert.doesNotMatch(SRC(f), /overrideSave/, f);
  });
});

describe("SAVE: Honey Climb", () => {
  const arm = async (h) => { const run = await h.hive.honeyClimb.propose({ projectId: h.pid, threadId: h.tid, deptId: h.ids.UI, spec: SPEC }); await h.hive.honeyClimb.arm({ runId: run.runId, spec: run.proposal.spec, revisionHash: run.proposal.revisionHash, handsOffConsent: true, namedFiles: run.proposal.spec.owns }); return run.runId; };
  test("SAVE after the first attempt parks the climb; the count stays, and Resume takes a free seat", async () => {
    const router = { priorities: {} }; let x; x = await hive((o, n) => { if (n === 1) { x.h.store.setPriority({ id: x.first = o.provider.id, prio: "save" }); router.priorities[x.first] = "save"; write(o.cwd, "ui/score.txt", "3\n"); } else write(o.cwd, "ui/score.txt", "7\n"); return "ok"; }, router);
    const { h, runs } = x; const id = await arm(h); await h.hive.honeyClimb.whenDone(id); let v = h.hive.honeyClimb.get(id);
    assert.deepEqual([v.status, v.reason, v.attempt, runs.length], ["parked", "seat_save", 1, 1]);
    const html = pausedClimbCardHtml({ climb: v }); assert.match(html, /on SAVE/); assert.doesNotMatch(html, /seat_save/);
    await h.hive.honeyClimb.decide(id, "continue"); await h.hive.honeyClimb.whenDone(id); v = h.hive.honeyClimb.get(id);
    assert.equal(v.status, "done", v.reason); assert.equal(runs.length, 2); assert.notEqual(runs[1].provider.id, x.first, "a new pick, made at the click");
  });
  test("SAVE that only the fresh router state knows gives the attempt and its launch back", async () => {
    const router = { priorities: {} }; const { h, runs } = await hive(() => "ok", router); const real = h.orch.routerState.bind(h.orch); let asked = 0;
    h.orch.routerState = async () => { const s = await real(); return ++asked > 1 ? { ...s, providers: Object.fromEntries(Object.entries(s.providers).map(([k, p]) => [k, { ...p, prio: "save" }])) } : s; };
    const id = await arm(h); await h.hive.honeyClimb.whenDone(id); const v = h.hive.honeyClimb.get(id);
    assert.deepEqual([v.status, v.reason, v.attempt, runs.length], ["parked", "seat_save", 0, 0]); assert.equal(v.launchesUsed || 0, 0);
  });
  test("the critic is asked before its folder is made, and either seat holds the next launch", async () => {
    const { h } = await hive(); let o; let done; const hc = createHoneyClimbService({ store: h.store, orchestrator: () => h.orch, registry: h.hive.registry, worktrees: h.worktrees, studio: h.hive.studio, getUsage: async () => null, dataDir: h.dataDir, runClimb: (x) => { o = x; return new Promise((r) => { done = r; }); } });
    const pic = (n) => pngBytes({ width: 32, height: 32, depth: 8, color: 2, raw: (b) => { for (let i = 0; i < b.length; i++) if (i % 97) b[i] = (i * n) & 255; return b; } });
    write(h.dir, "capture.mjs", "0;\n"); fs.writeFileSync(path.join(h.dir, "ref.png"), pic(9)); await git(h.dir, "add", "-A"); await git(h.dir, "commit", "-q", "-m", "pic");
    const run = await hc.propose({ projectId: h.pid, threadId: h.tid, deptId: h.ids.UI, spec: { goal: "Match the lighting of the reference picture", kind: "picture", owns: ["ui"], guards: SPEC.guards, reference: { path: "ref.png" }, capture: { cmd: "node", args: ["capture.mjs"], output: "out/shot.png", width: 32, height: 32 }, limits: { attempts: 1 } } });
    await hc.arm({ runId: run.runId, spec: run.proposal.spec, revisionHash: run.proposal.revisionHash, handsOffConsent: true, namedFiles: run.proposal.spec.owns });
    const [worker, critic] = [o.workerProvider, o.criticProvider]; assert.notEqual(worker, critic); const ask = () => o.critic({ goal: "g", reference: pic(9), A: pic(1), B: pic(2), trackRun: () => {} });
    assert.equal(o.launchHold(), null); const held = (e) => e.code === "ERR_LAUNCH_HELD" && e.outcome === "seat_save";
    for (const id of [worker, critic]) { h.store.setPriority({ id, prio: "save" }); assert.equal(o.launchHold(), "seat_save", `${id}, and answered at once`); if (id === critic) await assert.rejects(ask(), held); else await assert.rejects(o.worker({ attempt: 1, trackRun: () => {} }), held); h.store.setPriority({ id, prio: "normal" }); }
    assert.equal(fs.existsSync(path.join(h.dataDir, "climbs")), false, "no folder for a critic that never ran"); assert.equal(h.runners.log.length, 0);
    const slot = h.orch.acquireWorkerSlot.bind(h.orch); h.orch.acquireWorkerSlot = async (id) => { const r = await slot(id); h.store.setPriority({ id: worker, prio: "save" }); return r; }; await assert.rejects(o.worker({ attempt: 1, trackRun: () => {} }), held, "SAVE while it waited for a slot is no update pause"); assert.equal(h.runners.log.length, 0); done({ status: "stopped", outcome: "test", state: {} }); await hc.whenDone(run.runId);
  });
});

describe("SAVE: Ever-Buzz", () => {
  const start = (h) => h.hive.everBuzz.start({ projectId: h.pid, threadId: h.tid, deptId: h.ids.UI, goal: "Raise the score in ui/score.txt to at least 5", stopCondition: { type: "command", check: { cmd: "node", args: ["goal.mjs"] } }, maxHours: 1, maxCycles: 4 });
  test("SAVE during a cycle parks the run before the next one", async () => {
    let x; let asked = 0; x = await hive((o) => { x.h.store.setPriority({ id: o.provider.id, prio: "save" }); asked = 0; write(o.cwd, "ui/score.txt", "2\n"); return "ok"; }); const real = x.h.orch.routerState.bind(x.h.orch); x.h.orch.routerState = async () => { asked++; return real(); };
    const run = await start(x.h); await x.h.hive.everBuzz.whenDone(run.runId); const v = x.h.hive.everBuzz.get(run.runId); assert.deepEqual([v.status, v.reason, x.runs.length], ["parked", "seat_save", 1]); assert.equal(asked, 0, "the live switch alone held it: no second cycle was begun");
  });
  test("a seat that may not run is found before anything is saved for the cycle, and the cycle is given back", async () => {
    const { h, runs } = await hive(); const real = h.orch.routerState.bind(h.orch); let asked = 0; let snaps = 0; const snap = h.hive.studio.takeSnapshot; h.hive.studio.takeSnapshot = (...a) => { snaps++; return snap(...a); };
    h.orch.routerState = async () => { const s = await real(); return ++asked > 1 ? { ...s, providers: Object.fromEntries(Object.entries(s.providers).map(([k, p]) => [k, { ...p, prio: "save" }])) } : s; };
    const run = await start(h); await h.hive.everBuzz.whenDone(run.runId); const v = h.hive.everBuzz.get(run.runId); assert.deepEqual([v.status, v.reason, runs.length, snaps], ["parked", "seat_save", 0, 0]); assert.equal(h.rows().getHillRun(run.runId).spent.state.cycle, 0);
    const src = SRC("server/studio.mjs"); assert.match(src, /const runCycle = async \([^\n]+\n\s+await needFreeSeat\(store, orch, seats\.worker\);\n\s+const before = /);
  });
});

describe("SAVE: councils, the Queen's summary and Parallel QA", () => {
  const seat = (id, cli, model) => ({ id, label: id, cli, runner: cli, model, quotaGroup: cli, available: true });
  const PROVIDERS = () => ({ fable: seat("fable", "claude", FABLE), claude: seat("claude", "claude", "claude-opus-5-6"), codex: seat("codex", "codex", "gpt-6.3-astra"), gemini: { ...seat("gemini", "agy", "gemini-4-neon") } });
  function service({ priorities = {}, state = async () => ({}), queen = { providerId: "claude", model: "claude-opus-5-6" }, onCall = () => {}, broken = false } = {}) {
    let started = false; // broken: the state could be read for the start card, and never again after it
    const calls = []; const usage = []; const dir = tempDir("rsds-v1111-council-");
    const store = { state: { settings: { council: defaultCouncil() }, workers: [], priorities }, getProject: (id) => (id === "p1" ? { id, path: dir } : null), getThread: () => null, getProtocol: () => "normal", recordDetachedUsage: (u) => usage.push(u) };
    const orch = { quotaExcluded: () => [], updateHold: null, queenSlot: () => ({ effort: "high" }), runJobSeat: async (o) => { calls.push(o); onCall(o, priorities); return { ok: true, text: "answer", workerId: "w" }; } };
    const svc = createCouncilService({ store, orch: () => orch, studio: { auditTarget: () => null, jobBuilders: () => [], linkCouncil() {}, changed() {}, integrationHead: async () => null }, queenSeat: () => queen, routerState: async () => { if (broken && started) throw new Error("no reading"); return state(); }, providersNow: PROVIDERS });
    return { calls, usage, go: async () => { const r = await svc.run({ projectId: "p1", topic: "Plan it", kind: "fac" }); started = true; await svc.whenDone("p1"); return svc.get(r.id); } };
  }
  const outOf = (r, provider) => { const id = r.result.seats.find((s) => s.provider === provider).id; return r.result.rounds[0].outputs.find((o) => o.seat === id); };
  test("a seat on SAVE answers nothing, is not replaced and leaves no usage", async () => {
    for (const how of [{ priorities: { gemini: "save" } }, { state: async () => ({ providers: { gemini: { id: "gemini", prio: "save" } } }) }, { priorities: { gemini: "save" }, broken: true }]) {
      const h = service(how); const r = await h.go(); const o = outOf(r, "gemini"); assert.equal(o.status, "failed"); assert.match(o.error, /Seat is on SAVE/);
      assert.equal(h.calls.some((c) => c.provider.id === "gemini"), false); assert.equal(h.calls.length, h.usage.length); assert.ok(h.calls.length >= 2, "the others still answered");
    }
  });
  test("the Queen's summary is not started on a seat that went on SAVE meanwhile, and her name stays", async () => {
    const h = service({ onCall: (_o, p) => { p.claude = "save"; } }); const r = await h.go(); assert.equal(h.calls.some((c) => c.task === "Summary of the council"), false); assert.equal(r.result.summary.status, "failed"); assert.match(r.result.summary.error, /SAVE/); assert.ok(r.result.summary.label);
    const f = service({ queen: { providerId: "claude", model: FABLE }, onCall: (_o, p) => { p.fable = "save"; } }); await f.go(); assert.equal(f.calls.some((c) => c.task === "Summary of the council"), false, "a Queen on Fable through Claude Code");
    const ok = service(); await ok.go(); assert.equal(ok.calls.filter((c) => c.task === "Summary of the council").length, 1);
  });
  test("the Queen's own Fable turn runs up to the 98 % cap, a council seat stops at the reserve", async () => {
    const fable = (pct) => ({ providers: { claude: { ...PROVIDERS().claude, prio: "normal" }, fable: { ...PROVIDERS().fable, prio: "normal", fiveHPct: pct } } }); const claude = PROVIDERS().claude;
    assert.match(pickedSeatBlock({}, fable(90), claude, FABLE), /at its cap/); assert.equal(pickedSeatBlock({}, fable(90), claude, FABLE, "head"), null); assert.match(pickedSeatBlock({}, fable(98), claude, FABLE, "head"), /at its cap/); assert.equal(pickedSeatBlock({ fable: "save" }, fable(1), claude, FABLE, "head"), "on SAVE");
    for (const [pct, times] of [[90, 1], [98, 0]]) { const h = service({ queen: { providerId: "claude", model: FABLE }, state: async () => fable(pct) }); const r = await h.go(); assert.equal(h.calls.filter((c) => c.task === "Summary of the council").length, times, `${pct} %: ${r.result.summary.error || "ran"}`); }
    assert.match(SRC("server/parallel_qa_service.mjs"), /name: "Live test: Queen Bee", seatRole: "head" \}\)/); assert.equal((SRC("server/parallel_qa_service.mjs").match(/seatRole/g) || []).length, 1);
  });
  test("Parallel QA gets the same turn for its seats and for the Queen", () => {
    const src = SRC("server/council_service.mjs"); assert.match(src, /createParallelQaService\(\{ studio, engine, turn,/); const qa = SRC("server/parallel_qa_service.mjs"); assert.equal((qa.match(/count\(turn\(\{ provider, model: /g) || []).length, 2); assert.doesNotMatch(qa, /runJobSeat/);
    const body = src.slice(src.indexOf("async function turn("), src.indexOf("orch().runJobSeat(")); assert.match(body, /await Promise[^\n]*routerState[\s\S]*pickedSeatBlock\([\s\S]*Seat is on SAVE/);
  });
});

// ==== Preview ====
describe("preview: command shapes", () => {
  const say = (line) => { const [cmd, ...args] = line.split(" "); return validatePreviewCommand(cmd, args); };
  test("dev servers in every usual form", () => {
    for (const l of ["npm run dev", "npm start", "npm run dev -- --port 3", "npm --prefix web run dev", "npm -w web run dev", "npm exec -- vite", "npm exec vite -- --port 3", "npx vite", "npx vite@5.4.1", "npx next dev", "npx astro dev", "npx http-server", "npx serve", "npx live-server", "npx node server.js", "pnpm dev", "pnpm -F web dev", "pnpm dlx vite", "yarn dev", "yarn run dev -e staging", "yarn workspace web dev", "yarn dlx vite", "yarn node a.js", "bun run dev", "bun --hot run dev", "bun ./server.ts", "bun x vite",
      "python -m http.server", "python -m uvicorn app:app", "python -um flask run", "python3 -m gunicorn -c conf.py app:app", "python -u app.py -c x", "php -S localhost:80 -t public router.php", "ruby a.rb -e x", "cargo run -- --config x", "go run .", "go run -race ./main.go", "deno task dev", "deno run -A npm:vite", "deno main.ts", "deno run --allow-net main.ts https://example.org"]) assert.equal(say(l), null, l);
  });
  test("behind the script's name every word belongs to the script", () => {
    for (const l of ["node ./a.js -e x", "node ./a.js --import x", "node --watch a.js -e x", "node -- a.js -p 1", "node -r dotenv/config a.js -e x", "node --require=dotenv/config a.js -e x"]) assert.equal(say(l), null, l);
    for (const l of ["node --title x -e 1", "node --watch -e 1", "node -r x a.js", "node --import=data:text/javascript,1 a.js", "yarn node -e 1", "deno task --eval x", "deno serve --preload x a.ts", "python -u -c x",
      "python -Wmodule -c x", "python -Ximporttime -c x", "python -Wmx -c x", "python3 -Wm -c x", "python -uWmodule -c x", "python --check-hash-based-pycs default -c x", "pnpm py -c x", "pnpm pythonw -c x", "npx node@20 -e x", "npm exec -- node@20 -r x", "pnpm dlx node@20 -e x", "bun x node@20 -e x", "deno run npm:node -e x", "deno run npm:node@20.1.0 -p x", "npx NODE@20 -e x"]) assert.match(say(l) || "", /inline code execution flag not allowed/, l);
  });
  test("python: a flag that takes the next word does not hide -m, and the good forms still pass", () => {
    for (const l of ["python --check-hash-based-pycs default -m pdb", "python --check-hash-based-pycs never -u -m pip", "python --check-hash-based-pycs=always -m pdb"]) assert.match(say(l) || "", /command not allowed for previews: python -m/, l);
    for (const l of ["python --check-hash-based-pycs default -m http.server", "python --check-hash-based-pycs default app.py -m x", "python --version", "python --help", "python -W default -m flask run", "python -Wignore -um uvicorn app:app", "python -bBm http.server -c x", "npx vite@latest", "npx next@14.x dev", "npx node server.js", "deno run -A npm:vite@5"]) assert.equal(say(l), null, l);
  });
  test("whatever starts another program is refused without being on a list", () => {
    for (const l of ["npx tsx x.ts", "npx cowsay", "npx evil@npm:vite", "npx ./vite", "npx -p evil vite", "npx", "npx -y", "npm exec tsx a.ts", "npm exec -- python a.py", "npm install", "pnpm tsx a.ts", "pnpm run bash", "pnpm create vite", "pnpm dlx cowsay", "yarn", "yarn dlx tsx", "yarn workspace web bash", "bun exec calc", "bun x tsx", "bun install", "bun repl",
      "python -m pip install x", "python -um pip", "python -mpip", "cargo install x", "go install x", "go run example.org/x@latest", "deno run https://example.org/y.ts", "deno run -A jsr:@a/b", "deno run npm:tsx", "deno run --import-map=https://example.org/m main.ts", "deno repl",
      "npx vite@..", "npx vite@.", "npx vite@~", "npx vite@-x", "npx vite@evil.tgz", "npx vite@a.tar.gz", "npx node@20 a.js", "npm exec -- node@20 a.js", "npm exec --package=node@20 vite", "pnpm dlx node@lts a.js", "bun x node@20 a.js", "deno run npm:node", "deno run npm:node@20", "deno run -A npm:node a.js", "pnpm py x.py", "pnpm run pythonw", "pnpm python3.12 x.py", "yarn py.exe x.py"]) assert.match(say(l) || "", /command not allowed for previews/, l);
    for (const l of ["npm run dev --script-shell=x", "npm --node-options=x run dev", "npm --prefix ../x run dev", "pnpm --config.script-shell=x dev", "bun --config=x dev", "php -d auto_prepend_file=x a.php", "python --unknown x -m pdb", "python --check-hash x.py", "ruby -rx a.rb", "cargo --config x run", "cargo run -Zx", "go run -exec calc ."]) assert.match(say(l) || "", /runner flag not allowed for previews/, l);
  });
});

describe("preview: the start", () => {
  test("variables that load code are left out, whoever set them and however they are written", () => {
    const { env, dropped } = safePreviewEnv({ Path: "p", node_options: "a", NODE_OPTIONS: "b", PythonStartup: "c", rubyopt: "d", PERL5OPT: "e", npm_config_script_shell: "f", "NPM_CONFIG_NODE-OPTIONS": "g", npm_config_registry: "r", PORT: "1", PYTHONPATH: "lib" });
    assert.deepEqual(env, { Path: "p", npm_config_registry: "r", PORT: "1", PYTHONPATH: "lib" }); assert.equal(dropped.length, 7); assert.deepEqual(safePreviewEnv(), { env: {}, dropped: [] });
  });
  test("an injected starter still gets the plain name, and a cleaned environment", async () => {
    const seen = []; const m = createPreviewManager({ allocatePort: async () => 45001, killImpl: async () => {}, spawnImpl: (cmd, args, o) => { seen.push({ cmd, args, env: o.env }); const c = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, stdout: null, stderr: null }); setTimeout(() => { c.exitCode = 1; c.emit("exit", 1, null); }, 5); return c; } });
    await m.start({ id: "a", worktreePath: tempDir("rsds-v1111-pv-"), cmd: "npm", args: ["run", "dev"], env: { Node_Options: "--require x", KEEP: "1" }, readyTimeoutMs: 1000 });
    assert.deepEqual([seen[0].cmd, seen[0].env.KEEP, seen[0].env.PORT, seen[0].env.HOST], ["npm", "1", "45001", "127.0.0.1"]); assert.equal(Object.keys(seen[0].env).some((k) => /^node_options$/i.test(k)), false);
  });
  test("a live test hands its copy the cleaned environment too", async () => {
    const dir = tempDir("rsds-v1111-lt-"); write(dir, "package.json", JSON.stringify({ scripts: { dev: "vite" } })); let got = null;
    const lane = createLiveLane({ root: dir, seats: [{ id: "a", label: "A", provider: "claude" }, { id: "b", label: "B", provider: "codex" }], topic: "t", heavySlot: async () => ({ ok: true, release() {} }), browserShot: async () => null, seatTurn: async () => ({ ok: false }), queenTurn: async () => ({ ok: false }),
      makePack: async () => ({ env: { NODE_OPTIONS: "--require x", APP_DATA: "here" }, scenarios: {}, cleanup() {} }), previews: { start: async (o) => { got = o; return { status: "failed", reason: "not in a test" }; }, stop: async () => ({}), stopAll: async () => ({}) } });
    await Promise.resolve(lane.run({ frozen: { hash: "h", diff: "" }, copy: { dir, hash: "h" } })).catch(() => {}); await lane.close(); assert.deepEqual(got?.env, { APP_DATA: "here" });
  });
  test("npm.cmd is found and started from a folder with any name, and Stop ends the whole tree", { skip: process.platform !== "win32" && "Windows only", timeout: 60_000 }, async () => {
    const root = tempDir("rsds-v1111-npm-"); const bin = path.join(root, "bin"); const dir = path.join(root, "Tom & Jerry"); fs.mkdirSync(bin); fs.mkdirSync(dir);
    fs.writeFileSync(path.join(bin, "npm.cmd"), `@echo off\r\n"${process.execPath}" server.mjs %*\r\n`);
    fs.writeFileSync(path.join(dir, "server.mjs"), 'import http from "node:http"; import fs from "node:fs"; import { spawn } from "node:child_process";\nconst c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });\nfs.writeFileSync("pids.json", JSON.stringify([process.pid, c.pid]));\nhttp.createServer((_q, r) => r.end(JSON.stringify({ args: process.argv.slice(2), opts: process.env.NODE_OPTIONS || null }))).listen(process.env.PORT, "127.0.0.1");\n');
    const m = createPreviewManager({}); const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } }; const pathKey = Object.keys(process.env).find((k) => /^path$/i.test(k)) || "PATH";
    try {
      const r = await m.start({ id: "a", worktreePath: dir, cmd: "npm", args: ["run", "dev"], env: { [pathKey]: bin, NODE_options: "--no-warnings" }, readyTimeoutMs: 30_000 });
      assert.equal(r.status, "ready", r.reason); assert.deepEqual(await (await fetch(r.url)).json(), { args: ["run", "dev"], opts: null }); assert.ok(m.get("a"));
      const pids = JSON.parse(fs.readFileSync(path.join(dir, "pids.json"), "utf8")); assert.deepEqual(pids.map(alive), [true, true]); await m.stop("a"); await until(() => !pids.some(alive), "the end of the whole tree", 10_000);
      const none = await m.start({ id: "b", worktreePath: dir, cmd: "pnpm", args: ["dev"], env: { [pathKey]: bin }, readyTimeoutMs: 1000 }); assert.deepEqual([none.status, none.reason, m.list().length], ["failed", "command not found: pnpm", 0]);
    } finally { await m.stopAll(); }
  });
});

// ==== No speech in tests ====
describe("silent speech", { concurrency: 1 }, () => {
  test("the server says it for a test run and for the switch, and only then", () => {
    assert.equal(silentTts(), true, "this very run"); assert.equal(silentTts({ NODE_TEST_CONTEXT: "" }), true); assert.equal(silentTts({ ROYALSWARM_SILENT_TTS: "1" }), true); assert.equal(silentTts({ ROYALSWARM_SILENT_TTS: "0" }), false); assert.equal(silentTts({}), false);
    assert.match(SRC("server/voice.mjs"), /silentTts: silentTts\(\)/); assert.doesNotMatch(SRC("web/voice.js"), /navigator\.webdriver/); assert.equal((SRC("web/royal_sky.js").match(/r\.spoken && S\.speakBack && !S\.silentTts\)/g) || []).length, 2); assert.doesNotMatch(SRC("web/royal_sky.js"), /S\.speakBack\) voice/);
  });
  const KEYS = ["document", "window", "localStorage", "fetch", "Audio", "speechSynthesis", "SpeechSynthesisUtterance", "requestAnimationFrame", "cancelAnimationFrame", "navigator", "AudioContext", "addEventListener", "SpeechRecognition"];
  /** The page's voice with a speaker that only counts. status = the answer of /api/voice/status, or null for "no answer yet". */
  async function page(t, { fails = 0, status = {}, agent = "Mozilla/5.0 Chrome/140", tts = null, answer: words = "" } = {}) {
    const kept = KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]); t.after(() => { for (const [k, d] of kept) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } });
    const put = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    const el = () => ({ dataset: {}, style: {}, children: [], hidden: false, textContent: "", innerHTML: "", classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, focus() {}, querySelector: () => el() });
    const els = new Map(); const heard = { windows: [], audio: [], asked: 0, told: 0, status: 0 }; const ears = []; let answer;
    put("document", { querySelector: (s) => { if (!els.has(s)) els.set(s, el()); return els.get(s); }, getElementById: () => null, createElement: el, addEventListener() {}, activeElement: null }); put("window", globalThis); put("addEventListener", () => {}); put("localStorage", { getItem: () => null, setItem() {} });
    put("requestAnimationFrame", () => 0); put("cancelAnimationFrame", () => {}); put("navigator", { userAgent: agent }); put("AudioContext", undefined); put("SpeechRecognition", class { constructor() { ears.push(this); } start() {} stop() { this.onend?.(); } abort() {} });
    put("SpeechSynthesisUtterance", class { constructor(s) { this.text = s; } }); put("speechSynthesis", { speaking: false, pending: false, getVoices: () => [], cancel() {}, resume() {}, pause() {}, addEventListener() {}, removeEventListener() {}, speak(u) { heard.windows.push(u.text); setTimeout(() => { u.onstart?.({}); u.onend?.({}); }, 1); } });
    put("Audio", class { constructor(url) { heard.audio.push(url); } addEventListener() {} pause() {} play() { setTimeout(() => this.onended?.(), 1); return Promise.resolve(); } });
    const json = (v) => ({ ok: true, status: 200, json: async () => v, blob: async () => new Blob(["x"]), text: async () => "" }); const waiting = new Promise((r) => { answer = r; });
    put("fetch", async (u) => { if (String(u).includes("/api/voice/status")) { heard.status++; if (fails-- > 0) throw new TypeError("Failed to fetch"); } if (String(u).includes("/api/voice/status")) return status ? json(status) : waiting.then((v) => json(v)); if (String(u).includes("/api/voice/tts")) { heard.asked++; if (tts) return tts(); return json({}); } if (String(u).includes("/api/voice/tool")) { heard.told++; return json({ ok: true, result: words }); } return json({}); });
    const voice = createVoice({ getActiveThreadId: () => "thr_1" }); const say = (s) => ears[0].onresult({ resultIndex: 0, results: [Object.assign([{ transcript: s }], { isFinal: true })] }); const loading = voice.refresh(); if (status) await loading;
    const idle = async () => { await until(() => voice.readingId === null && voice.state !== "speaking", "the end of the reply", 5000); await new Promise((r) => setTimeout(r, 5)); };
    t.after(() => { voice.stopSpeaking(); voice.close(); }); return { voice, heard, idle, answer, loading, say };
  }
  const WIN = { silentTts: false, mode: "local", ttsEngine: "windows", readAloudEngine: "windows", sttEngine: "windows" }; const EDGE = { ...WIN, ttsEngine: "edge", readAloudEngine: "edge", edgeVoice: "x" }; const TEXT = "This is the first sentence here. This is the second sentence here.";
  test("without the switch both speakers are used (the counter works)", async (t) => {
    const w = await page(t, { status: WIN }); w.voice.readAloud("m", TEXT); await until(() => w.heard.windows.length >= 1, "the Windows voice", 5000); await w.idle();
    const e = await page(t, { status: EDGE }); e.voice.readAloud("m", TEXT); await until(() => e.heard.audio.length >= 1, "the player", 5000); await e.idle();
    const a = await page(t, { status: WIN, answer: TEXT }); a.voice.toggle(); a.say("hello"); await until(() => a.heard.windows.length >= 1, "the spoken answer", 5000); await a.idle();
  });
  for (const [why, o] of [["the server says so", { add: { silentTts: true } }], ["a headless Chrome", { agent: "Mozilla/5.0 HeadlessChrome/140" }], ["a headless Edge", { agent: "Mozilla/5.0 HeadlessEdg/140" }]]) test(`${why}: no sound from either speaker, and the reply still ends`, async (t) => {
    for (const st of [WIN, EDGE]) { const p = await page(t, { status: { ...st, ...o.add }, agent: o.agent }); p.voice.readAloud("m", TEXT); await p.idle(); assert.deepEqual([p.heard.windows.length, p.heard.audio.length, p.voice.state], [0, 0, "ready"]); }
    const s = await page(t, { status: { ...WIN, ...o.add }, agent: o.agent, answer: TEXT }); s.voice.toggle(); s.say("hello"); await until(() => s.heard.told === 1, "the spoken question", 5000); await s.idle(); assert.equal(s.heard.windows.length + s.heard.audio.length, 0, "a spoken answer");
  });
  test("a failed or incomplete first status keeps it quiet; it is asked for again by itself, and then speech works", async (t) => {
    const p = await page(t, { status: WIN, fails: 1 }); p.voice.readAloud("m", TEXT); await p.idle(); assert.deepEqual([p.heard.windows.length, p.heard.audio.length, p.heard.status], [0, 0, 1], "one lost answer never opens the speakers");
    await until(() => p.heard.status === 2, "the second question", 5000); await new Promise((r) => setTimeout(r, 20)); p.voice.readAloud("m", TEXT); await until(() => p.heard.windows.length >= 1, "the voice", 5000); await p.idle();
    const { silentTts: _none, ...old } = WIN; const q = await page(t, { status: old }); q.voice.readAloud("m", TEXT); await q.idle(); assert.equal(q.heard.windows.length + q.heard.audio.length, 0, "an answer that does not say it");
    const s = await page(t, { status: { ...WIN, silentTts: true }, fails: 1 }); await s.voice.refresh(); s.voice.readAloud("m", TEXT); await s.idle(); assert.equal(s.heard.windows.length + s.heard.audio.length, 0, "still a silent run after the second answer");
  });
  test("scripts that start the server outside of node --test are silent too", () => {
    for (const f of ["demo_server", "boot_probe", "clip_check", "v250_gallery_screenshots"]) { const src = SRC(`scripts/${f}.mjs`); const at = src.indexOf('process.env.ROYALSWARM_SILENT_TTS ??= "1";'); assert.ok(at > 0, f); assert.ok(at < src.search(/^(?:export )?(?:async )?function |^const /m), `${f}: before anything runs`); }
  });
  test("before the first status answer nothing is said; after it speech works", async (t) => {
    const p = await page(t, { status: null }); p.voice.readAloud("m", TEXT); await p.idle(); assert.equal(p.heard.windows.length + p.heard.audio.length, 0); p.answer(WIN); await p.loading; p.voice.readAloud("m", TEXT); await until(() => p.heard.windows.length >= 1, "the voice", 5000); await p.idle();
  });
  test("a failing online voice falls back in silence, and Stop ends a silent reply at once", async (t) => {
    const p = await page(t, { status: { ...EDGE, silentTts: true }, tts: () => ({ ok: false, status: 502, json: async () => ({ error: "down" }) }) }); p.voice.readAloud("m", TEXT); await p.idle(); assert.ok(p.heard.asked >= 1); assert.deepEqual([p.heard.windows.length, p.heard.audio.length, p.voice.state], [0, 0, "ready"]);
    const s = await page(t, { status: { ...EDGE, silentTts: true }, tts: () => new Promise(() => {}) }); s.voice.readAloud("m", TEXT); assert.equal(s.voice.readingId, "m"); s.voice.stopSpeaking(); assert.equal(s.voice.readingId, null); assert.equal(s.heard.audio.length, 0);
  });
});

// ==== Royal-Sky ====
describe("Royal-Sky", () => {
  const HALF = ["\ud83d", "\ude00", "a\ud83db", "\ude00\ud83d"]; const WHOLE = ["\u{1f600}", "a\u{1f469}\u200d\u{1f680}b", "\u00e9\u00df\u6f22\u5b57"];
  const J = JSON.stringify;
  test("S4b: half an emoji is refused when it is read, split and filled in; whole ones pass", () => {
    for (const s of HALF) { assert.equal(UNTYPABLE_RE.test(s), false); assert.throws(() => parseLine(`type ${J("x").slice(0, 1)}${s}"`, {}), /cannot be typed/); assert.throws(() => splitTyped({ type: "type", text: s }), /cannot be typed/); assert.throws(() => bindWorkflow({ lines: ['type "{{who}}"'], fields: ["who"] }, { who: s }, {}), /not allowed/); }
    for (const s of WHOLE) { assert.equal(parseLine(`type "${s}"`, {}).text, s); assert.deepEqual(splitTyped({ type: "type", text: s }), [{ type: "type", text: s }]); assert.equal(bindWorkflow({ lines: ['type "{{who}}"'], fields: ["who"] }, { who: s }, {})[0].text, s); }
    const src = SRC("server/royal_sky.mjs"); const issue = src.slice(src.indexOf("async function issue(")); assert.ok(issue.indexOf("isWellFormed()") > 0 && issue.indexOf("isWellFormed()") < issue.indexOf('s.state = "running"') && issue.indexOf("isWellFormed()") < issue.indexOf('ticket("action"'));
  });
  const sky = (dir) => createRoyalSky({ dataDir: dir, signKey: "ab".repeat(32), openUrl: async () => ({ ok: true }), emit: () => {} });
  test("our own words are still remembered in a silent run, so they never come back as a command", async () => {
    const s = sky(tempDir("rsds-v1111-sky-")); s.settings({ speakBack: true }); assert.equal(s.snapshot().silentTts, true); const r = await s.command({ text: "show numbers" }); assert.ok(r.spoken); assert.equal((await s.command({ text: r.spoken, source: "voice" })).kind, "echo");
  });
  test("S5b: when the file was busy at the start, the switch is read again before the first words", async () => {
    for (let i = 0; i < 3; i++) {
      const dir = tempDir("rsds-v1111-sky-"); const file = path.join(dir, "royal_sky.json"); fs.writeFileSync(file, JSON.stringify({ speakBack: true, showNumbers: true, workflows: [] })); const real = fs.readFileSync; let busy = true;
      fs.readFileSync = (f, ...rest) => { if (busy && f === file) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); return real(f, ...rest); };
      try { const s = sky(dir); busy = false; const r = await s.command({ text: "scroll down" }); assert.ok(r.spoken); assert.equal((await s.command({ text: r.spoken, source: "voice" })).kind, "echo", "a call that says something is the first to look again"); } finally { fs.readFileSync = real; }
    }
    const src = SRC("server/royal_sky.mjs"); assert.match(src, /const say = \(s\) => \{ if \(s\) \{ disk\.fresh\(\); if \(saved\.speakBack\) ears\.spoke\(s\); \} return s; \};/);
  });
  test("a damaged settings file never keeps Stop or Dry-Run from answering", async () => {
    const dir = tempDir("rsds-v1111-sky-"); const s = sky(dir); s.settings({ speakBack: true }); const file = fs.readdirSync(dir).find((f) => f === "royal_sky.json"); fs.writeFileSync(path.join(dir, file), "{ broken");
    assert.equal((await s.command({ text: "dry run on" })).control, "dry_run"); assert.equal(s.emergencyStop("user").ok, true); assert.ok(s.snapshot().stopped);
  });
});

// ==== Pictures, clips, archives, cut texts ====
describe("M1b: a PNG is unpacked before it counts as a picture", () => {
  const BAD = /picture data is damaged/;
  test("every colour type, depth, Adam7 and split data pass", () => {
    for (const [color, depths] of [[0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]]]) for (const depth of depths) for (const parts of [1, 3]) assert.equal(mediaProblem(pngBytes({ width: 13, height: 7, color, depth, parts }), "image/png"), null, `${color}/${depth}/${parts}`);
    assert.equal(mediaProblem(pngBytes({ width: 9, height: 9, depth: 8, color: 6, passes: [[2, 2], [1, 2], [3, 1], [2, 3], [5, 2], [4, 5], [9, 4]] }), "image/png"), null); assert.equal(mediaProblem(pngBytes({ width: 1, height: 1, depth: 16, color: 4, passes: [[1, 1]] }), "image/png"), null, "empty passes are left out");
  });
  test("damaged, short, long and wrongly filtered data are refused", () => {
    const o = { width: 40, height: 40, depth: 8, color: 2 }; const noise = (b) => { for (let i = 0; i < b.length; i++) if (i % 121) b[i] = (i * 7919) & 255; return b; };
    const cases = { flipped: { ...o, raw: noise, pack: (b) => { const c = Buffer.from(b); c[c.length >> 1] ^= 0xff; return c; } }, "cut off": { ...o, raw: noise, pack: (b) => b.subarray(0, b.length - 20) }, "no end sum": { ...o, pack: (b) => b.subarray(0, b.length - 4) }, garbage: { ...o, pack: (b) => Buffer.concat([b.subarray(0, 2), Buffer.alloc(60, 0xa5)]) },
      "one row short": { ...o, raw: (b) => b.subarray(121) }, "one byte long": { ...o, raw: (b) => Buffer.concat([b, Buffer.alloc(1)]) }, "far too long": { ...o, raw: () => Buffer.alloc(3_000_000) }, "filter 5": { ...o, raw: (b) => { b[121 * 39] = 5; return b; } }, "Adam7 with plain rows": { ...o, raw: (b) => b.subarray(0, 121 * 40), passes: [[40, 40]] } };
    for (const [why, c] of Object.entries(cases)) assert.match(String(mediaProblem(pngBytes(c), "image/png")), BAD, why);
  });
  test("a header that promises a giant picture is refused without unpacking it, and an unknown depth is damage", () => {
    const small = pngBytes({ width: 8, height: 8 }); const giant = Buffer.from(small); giant.writeUInt32BE(2_000_000_000, 16); giant.writeUInt32BE(2_000_000_000, 20); const t = Date.now(); assert.match(mediaProblem(giant, "image/png"), BAD); assert.ok(Date.now() - t < 1000);
    for (const [at, v] of [[24, 3], [24, 16], [26, 1], [27, 1], [28, 2]]) { const b = Buffer.from(at === 24 && v === 16 ? pngBytes({ width: 8, height: 8, color: 3, depth: 8 }) : small); b[at] = v; assert.equal(mediaProblem(b, "image/png"), "it is damaged", `${at}=${v}`); }
  });
  test("above the limits the first part still has to be a picture", () => {
    const big = { width: 12_000, height: 12_000, depth: 8, color: 0 }; const rows = Buffer.alloc(12_000 * 12_001); const whole = zlib.deflateSync(rows, { level: 1 }); assert.equal(mediaProblem(pngBytes({ ...big, raw: (b) => b.subarray(0, 1), pack: () => whole }), "image/png"), null);
    const bad = Buffer.from(whole); bad.fill(0xa5, 2, 4000); assert.match(mediaProblem(pngBytes({ ...big, raw: (b) => b.subarray(0, 1), pack: () => bad }), "image/png"), BAD); rows[12_001] = 9; assert.match(mediaProblem(pngBytes({ ...big, raw: (b) => b.subarray(0, 1), pack: () => zlib.deflateSync(rows, { level: 1 }) }), "image/png"), BAD);
  });
});

test("M1c: whole padding boxes in front of ftyp are passed, broken ones are not", () => {
  const mp4 = mp4Bytes(); const mov = Buffer.concat([box("ftyp", Buffer.from("qt  \0\0\0\0qt  ", "latin1")), box("moov")]); const big = (n) => { const b = Buffer.alloc(16 + n); b.writeUInt32BE(1); b.write("free", 4); b.writeBigUInt64BE(BigInt(16 + n), 8); return b; };
  for (const pad of [box("free"), box("skip", Buffer.alloc(20)), box("wide"), Buffer.concat([box("wide"), box("free", Buffer.alloc(9)), box("skip")]), big(12)]) { assert.equal(sniffMedia(Buffer.concat([pad, mp4]))?.ext, "mp4"); assert.equal(sniffMedia(Buffer.concat([pad, mov]))?.ext, "mov"); }
  const size = (n) => { const b = box("free"); b.writeUInt32BE(n); return b; }; for (const pad of [size(0), size(4), size(9999), size(1)]) assert.equal(sniffMedia(Buffer.concat([pad, mp4])), null);
  assert.equal(sniffMedia(Buffer.concat([box("wide"), box("mdat")])), null, "a clip without ftyp stays unknown"); assert.equal(sniffMedia(Buffer.concat([box("free"), box("ftyp", Buffer.from("avif\0\0\0\0", "latin1"))])), null); assert.equal(sniffMedia(mp4).ext, "mp4"); assert.equal(sniffMedia(box("free")), null);
});

describe("M2b: a cut never leaves half an emoji", () => {
  const E = "\u{1f41d}"; /** The limit falls into the middle of the bee. */ const at = (n) => "x".repeat(n - 1) + E + "tail"; const cut = (s, n) => assert.equal(s, "x".repeat(n - 1));
  test("prompt, device, contact sheet, Kling, batch and FFmpeg", async () => {
    for (let n = 1; n < 600; n++) assert.ok(normalizeShot({ title: "x".repeat(n) + E.repeat(400) }).title.isWellFormed(), String(n));
    const c = compileShot({ shot: { action: "a" }, characters: [{ id: "c1", name: "A", avoid: at(1200) }] }); assert.ok(c.negative.isWellFormed()); assert.ok(compileShot({ shot: { action: E.repeat(9000) } }).prompt.isWellFormed()); assert.ok(compileShot({ shot: { action: `x${E.repeat(9000)}` } }).prompt.isWellFormed());
    cut(describeDevice({ devices: [{ name: at(120), type: "cuda" }] }).name, 120); cut(createContactSheet([{ label: at(120), buffer: pngBytes({ width: 4, height: 4 }) }]).pictures[0].label, 120); cut(readTask({ message: at(200) }).message, 200);
    const batch = createMediaBatch({ lease: { acquire: async () => ({ ok: true, release() {} }) }, render: async () => ({ status: "failed", message: at(300) }) }); await batch.start({ projectId: "p", engine: "local", items: [{ shotId: "s" }] }); await until(() => !batch.active(), "the batch", 5000); cut(batch.status("p").message, 300);
    const ff = createMediaFfmpeg({ find: async () => process.execPath, spawnImpl: (_f, args) => { const p = Object.assign(new EventEmitter(), { pid: 1, stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} }); const look = args.includes("-version") || args.includes("-encoders"); setTimeout(() => { if (look) p.stdout.emit("data", "ffmpeg version 7\n V....D libx264 x\n"); else p.stderr.emit("data", at(200)); p.emit("close", look ? 0 : 1); p.emit("exit", look ? 0 : 1); }, 1); return p; } });
    const tmp = path.join(tempDir("rsds-v1111-ff-"), "a.mp4"); await assert.rejects(ff.reel({ clips: [{ file: "a.mp4", start: 0, duration: 1 }], tracks: [], width: 64, height: 64, tmp }), (e) => { assert.match(e.message, /^FFmpeg could not finish: x+$/); return e.message.isWellFormed(); });
  });
  test("all nine files cut text only with the shared rule", () => {
    const files = ["media_prompt", "media_store", "media_import", "provider_kling", "comfy_bridge", "contact_sheet", "media_batch", "media_studio", "media_ffmpeg"];
    for (const f of files) { const s = SRC(`server/${f}.mjs`); assert.match(s, f === "media_prompt" ? /const safeSlice = / : /import \{ safeSlice \} from "\.\/context_meter\.mjs"/, f); assert.doesNotMatch(s, /String\([^\n]{0,120}?\)(?:\.trim\(\)|\.split\("\\n"\)\[0\])?\.slice\(0, ?(?:\d{2,}|max)\)/, f); }
    assert.doesNotMatch(SRC("server/context_meter.mjs"), /^import /m, "so no import can go round in a circle");
  });
});

describe("A1b and A1c: archives", () => {
  function header(name, size, type = "0") { const h = Buffer.alloc(512); h.write(name, 0); if (Buffer.isBuffer(size)) size.copy(h, 124); else h.write(size, 124, "latin1"); h.write(type, 156); h.write("ustar\0", 257); h.fill(0x20, 148, 156); h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148); return h; }
  const oct = (n) => `${n.toString(8).padStart(11, "0")}\0`; const file = (name, text, type) => { const b = Buffer.from(text); return Buffer.concat([header(name, oct(b.length), type), b, Buffer.alloc((512 - (b.length % 512)) % 512)]); }; const END = Buffer.alloc(1024);
  const unpack = (...parts) => { const root = tempDir("rsds-v1111-tar-"); fs.writeFileSync(path.join(root, "a.tar"), Buffer.concat(parts)); const dest = path.join(root, "out"); try { return { stats: extractArchiveSync(path.join(root, "a.tar"), dest), dest }; } catch (e) { return { error: e.message, dest }; } };
  test("a long name without its file is an error, also with a proper end mark", () => {
    for (const p of [file("././@LongLink", "far/away.txt\0", "L"), file("PaxHeader", "17 path=far.txt\n", "x")]) { const r = unpack(file("a.txt", "a"), p, END); assert.match(String(r.error), /ends before the file it announced/); assert.equal(fs.existsSync(r.dest), false); }
    const ok = unpack(file("././@LongLink", "far/away.txt\0", "L"), file("short", "hi"), END); assert.equal(ok.error, undefined); assert.equal(fs.readFileSync(path.join(ok.dest, "far", "away.txt"), "utf8"), "hi");
  });
  test("a size that is no octal number is refused before a file is made", () => {
    for (const size of ["0000000012x\0", "00000000009\0", "0x000000001\0", "-0000000001\0", "1 2\0", "1.5\0"]) { const r = unpack(header("a.txt", size), Buffer.from("hello"), Buffer.alloc(507), END); assert.match(String(r.error), /invalid archive entry size/, size); assert.equal(fs.existsSync(path.join(r.dest, "a.txt")), false); }
    const b256 = Buffer.alloc(12); b256[0] = 0x80; b256[11] = 5; const five = [Buffer.from("hello"), Buffer.alloc(507), END];
    for (const size of [oct(5), "5\0", "         5 \0", b256]) assert.equal(unpack(header("a.txt", size), ...five).stats?.bytes, 5); assert.equal(unpack(header("a.txt", "\0"), END).stats.files, 1, "an empty field is 0");
  });
});
