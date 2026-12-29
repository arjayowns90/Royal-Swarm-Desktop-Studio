// v1.1.10 Wave 2, lane 2A (WRK-42): SAVE counts for the model that really runs. B-05 pickers, B-07 retries, B-08 scheduled shortcuts.
// Every run is a fake runner that only writes down which seat and model it was given. Temp folders only; no network, no window.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { PROVIDER_CATALOG } from "../server/discovery.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import { buildRouterState, fableModelBlock, pickCoordinator, pickForTask, pickLead, pickQueen, pickScout } from "../server/router.mjs";
import { createScheduler } from "../server/scheduler.mjs";
import { StateStore } from "../server/state_store.mjs";
import { tempDir } from "./temp_dirs.mjs";

const FABLE = "claude-fable-5-2";
const seats = (ids) => Object.fromEntries(ids.map((id) => [id, { id, ...PROVIDER_CATALOG[id], available: true }]));
const state = ({ prio = {}, patch = {}, ids = ["claude", "fable", "codex"] } = {}) => {
  const providers = seats(ids);
  for (const [id, x] of Object.entries(patch)) if (providers[id]) Object.assign(providers[id], x);
  const st = buildRouterState({ providers, priorities: prio, order: ["claude", "codex", "fable"], protocol: "full_tilt", safety: {} });
  for (const [id, x] of Object.entries(patch)) if (st.providers[id]) Object.assign(st.providers[id], x);
  return st;
};
const SLOT = { providerId: "claude", model: FABLE, effort: "high" };
const PICKERS = {
  queen: (st) => pickQueen(st, SLOT), queenTask: (st) => pickForTask("queen", st, { queenSlot: SLOT }), coordinator: (st) => pickCoordinator(st, SLOT),
  scout: (st) => pickScout(st, SLOT), leadPin: (st) => pickLead(st, { dept: { name: "Core", leadSlot: SLOT } }),
};
/** The model a pick really starts. */
const runs = (r) => (r.ok ? r.model || r.provider?.model || "" : "");

describe("B-05: a Fable model on the Claude seat obeys the Fable seat's own lock", () => {
  const BLOCKED = {
    "on SAVE": { prio: { fable: "save" } }, "switched off": { patch: { fable: { enabled: false } } }, "signed out": { patch: { fable: { needsSignIn: true } } },
    "at its weekly cap": { patch: { fable: { weeklyPct: 98.5 } } }, "missing": { ids: ["claude", "codex"] },
  };
  for (const [why, how] of Object.entries(BLOCKED)) for (const [name, pick] of Object.entries(PICKERS)) {
    test(`${name}: Fable ${why} is never started, and another seat takes over`, () => {
      const r = pick(state(how));
      assert.doesNotMatch(runs(r), /fable/i, JSON.stringify([r.providerId, r.model]));
      assert.equal(r.ok, true, r.reason); assert.notEqual(r.providerId, "fable");
    });
  }
  test("with a free Fable seat the choice stays what it was, and a Scout is never moved to the Queen-only seat", () => {
    const st = state();
    assert.equal(pickQueen(st, SLOT).providerId, "fable"); assert.equal(pickCoordinator(st, SLOT).providerId, "fable");
    const scout = pickScout(st, SLOT); assert.deepEqual([scout.providerId, scout.model], ["claude", FABLE]);
    const lead = PICKERS.leadPin(st); assert.deepEqual([lead.providerId, lead.model, lead.pinned], ["claude", FABLE, true]);
  });
  test("other models on the Claude seat do not ask the Fable seat", () => {
    const st = state({ prio: { fable: "save" } });
    assert.equal(fableModelBlock(st, st.providers.claude, "claude-sonnet-5-6"), null);
    for (const pick of [pickCoordinator, pickScout, pickQueen]) { const r = pick(st, { providerId: "claude", model: "claude-sonnet-5-6", effort: "medium" }); assert.deepEqual([r.providerId, r.model], ["claude", "claude-sonnet-5-6"]); }
  });
  test("a Claude seat whose own default was pinned to Fable follows the same lock, for bees too", () => {
    const st = state({ prio: { fable: "save" }, patch: { claude: { model: FABLE } } });
    for (const slot of [{ providerId: "claude", model: "", effort: "high" }, SLOT]) for (const pick of [pickQueen, pickCoordinator, pickScout]) assert.doesNotMatch(runs(pick(st, slot)), /fable/i);
    assert.equal(pickForTask("code", st).providerId, "codex"); assert.notEqual(runs(pickLead(st)), FABLE);
  });
  test("3,000 random states per picker: no pick ever runs Fable while its seat is on SAVE, capped or out", () => {
    let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648; const one = (l) => l[Math.floor(rnd() * l.length)];
    for (let i = 0; i < 3000; i++) {
      const prio = {}; const patch = {};
      for (const id of ["claude", "fable", "codex"]) { prio[id] = one(["burn", "normal", "save"]); patch[id] = { weeklyPct: one([null, 10, 85, 97.9, 98, NaN]), fiveHPct: one([null, 10, 84.9, 85, 98]), needsSignIn: rnd() < 0.1, enabled: rnd() > 0.1 }; }
      const st = state({ prio, patch }); const f = st.providers.fable;
      const out = f.prio === "save" || f.enabled === false || f.needsSignIn === true || f.weeklyPct >= 98 || f.fiveHPct >= 98;
      for (const [name, pick] of Object.entries(PICKERS)) if (out) assert.doesNotMatch(runs(pick(st)), /fable/i, `${name}: ${JSON.stringify({ prio, patch })}`);
    }
  });
});

/** A real orchestrator with a fake runner. `prio` and `enabled` can be changed while a run is on. */
function hive({ ids = ["claude", "codex"], order = ["codex", "claude"], prio = {}, reply = () => ({ ok: true, text: "done", steps: [] }) } = {}) {
  const dir = tempDir("rsds-w2save-"); const store = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared.json") });
  store.setProtocol("full_tilt"); const enabled = {}; const calls = []; const gone = new Set();
  const getRouterState = async () => {
    const providers = seats(ids); for (const id of gone) delete providers[id];
    return buildRouterState({ providers, priorities: prio, enabled, order, protocol: store.getProtocol(), safety: store.getSafety() });
  };
  const startRun = (o) => { const seat = o.provider.id; calls.push(seat); return { runId: `r${calls.length}`, pid: 0, promise: Promise.resolve(reply(seat, calls.length)), stop() {}, kill() {} }; };
  const orch = new Orchestrator({ store, getRouterState, runners: { startRun }, launchStaggerMs: 0 });
  return { dir, store, orch, calls, prio, enabled, gone, getRouterState };
}

describe("B-07: a retry looks at the seat as it is now", () => {
  const STALL = { ok: false, stalled: true, error: "stalled: no output for 10m", text: "", steps: [] };
  const CASES = { "put on SAVE": (h) => { h.prio.codex = "save"; }, "switched off": (h) => { h.enabled.codex = false; }, "gone": (h) => { h.gone.add("codex"); } };
  for (const [why, change] of Object.entries(CASES)) test(`the seat was ${why} during the run: the retry goes to another seat`, async () => {
    const h = hive({ reply: (_seat, n) => { if (n > 1) return { ok: true, text: "done", steps: [] }; change(h); return STALL; } });
    const th = h.store.addThread({ title: "t" }); h.store.setPermission(th.id, "turbo");
    await h.orch.runWorkers({ threadId: th.id, items: [{ task: "count files", taskType: "code", readOnly: true }], project: null });
    assert.deepEqual(h.calls, ["codex", "claude"]);
  });
  test("a seat that is still free gets its one retry", async () => {
    const h = hive({ reply: (_s, n) => (n > 1 ? { ok: true, text: "done", steps: [] } : STALL) });
    const th = h.store.addThread({ title: "t" }); h.store.setPermission(th.id, "turbo");
    await h.orch.runWorkers({ threadId: th.id, items: [{ task: "count files", taskType: "code", readOnly: true }], project: null });
    assert.deepEqual(h.calls, ["codex", "codex"]);
  });
});

describe("B-08: a scheduled task never lifts SAVE through a typed shortcut", () => {
  const rig = () => {
    const h = hive({ ids: ["fable", "claude", "codex"], order: ["claude", "codex", "fable"], prio: { fable: "save", claude: "save", codex: "normal" } });
    h.sch = createScheduler({ store: h.store, dataDir: h.dir, orchestrator: h.orch, getProviderPrio: async (id) => (await h.getRouterState()).providers[id]?.prio });
    h.task = (x) => h.sch.create({ title: "t", target: "", permissionMode: "turbo", overrideSave: false, schedule: { kind: "interval", everyMinutes: 60 }, ...x });
    return h;
  };
  for (const [target, prompt] of [["/f", "tidy the notes"], ["", "/f tidy the notes"], ["", "/high /o tidy the notes"], ["", "  /o tidy the notes"], ["/o", "/a tidy the notes"]]) test(`target "${target}", prompt "${prompt}": skipped`, async () => {
    const h = rig(); const r = await h.sch.run(h.task({ target, prompt }).id);
    assert.deepEqual([r.lastStatus, r.history.at(-1).reason, h.calls.length], ["skipped", "provider on SAVE", 0]);
  });
  test("the task's own tick still lifts it, and a seat outside SAVE runs", async () => {
    const h = rig(); await h.sch.run(h.task({ prompt: "/f tidy the notes", overrideSave: true }).id); assert.equal(h.calls[0], "fable");
    const g = rig(); await g.sch.run(g.task({ target: "/a", prompt: "/o tidy the notes" }).id); assert.equal(g.calls[0], "codex"); assert.ok(!g.calls.includes("claude"));
  });
  test("SAVE that comes between the check and the launch still holds; the user's own shortcut is unchanged", async () => {
    const h = rig(); const th = h.store.addThread({ title: "t" }); h.store.setPermission(th.id, "turbo");
    await h.orch.handleMessage(th.id, "/f tidy the notes", { scheduled: true }); assert.ok(!h.calls.includes("fable"));
    await h.orch.handleMessage(th.id, "/f tidy the notes", { chatText: "/f tidy the notes" }); assert.ok(h.calls.includes("fable"));
  });
});
