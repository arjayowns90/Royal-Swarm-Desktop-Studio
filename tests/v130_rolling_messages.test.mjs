// v1.3.0 (WRK-45): smooth rolling messages. Messages sent close together are answered together with honest times, Send now never loses a
// question, and the chat goes on while bees work. Offline: a fake runner, real StateStore, no CLI and no network.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MESSAGE_QUEUE_MAX, Orchestrator } from "../server/orchestrator.mjs";
import { attachedPicturePaths } from "../server/queen_pictures.mjs";
import { directHistoryLine } from "../server/context_meter.mjs";
import { buildRouterState } from "../server/router.mjs";
import { StateStore } from "../server/state_store.mjs";
import {
  MAX_BURST_BYTES, MAX_BURST_ITEMS, MAX_BURST_PICTURES, MAX_CARRIED_ASKS, MAX_CARRIED_BYTES, annotateQueueGroups, buildRollingFraming, carryAsks, isBurstEligible,
  joinBurst, lastReplyAt, newerConversation, quoteStoppedReply, selectRollingBurst, sentEarly,
} from "../server/rolling_messages.mjs";
import { startServer } from "../server/index.mjs";
import { queueChipsHtml, whileBusy } from "../web/render_utils.js";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v130rm-"));
after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ } });
let n = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what = "condition", timeout = 8000) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`); await sleep(5); }
}
const HOLD = Symbol("hold");
const ok = (text, extra = {}) => ({ ok: true, code: 0, text, steps: [], ...extra });
const json = (k, v) => `${k}:\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
const plan = (t, dispatch = []) => `REPLY_TO_USER:\n${t}\n${json("DISPATCH_PLAN", dispatch)}`;
const bee = (task, o = {}) => ({ task, taskType: "fix", provider: "claude", ...o });
const HEAD = "## New message from the user\n";
const isReview = (c) => c.prompt.includes("## Worker results");
/** Everything below the heading of the new message, without the format rules that follow it. */
const bodyOf = (c) => { const i = c.prompt.lastIndexOf(HEAD); return i < 0 ? null : c.prompt.slice(i + HEAD.length); };
const firstLine = (c) => bodyOf(c)?.split("\n")[0] ?? null;
const PROVIDERS = () => ({
  fable: { id: "fable", label: "Queen Bee", cli: "claude", runner: "claude", model: "claude-fable-5-2", effort: "high", tier: "flagship", capabilities: ["queen", "plan", "review"], queenOnly: true, readOnly: true, defaultPrio: "burn", available: true, binPath: "claude" },
  claude: { id: "claude", label: "Claude CLI", cli: "claude", runner: "claude", model: "claude-opus-5-5", tier: "flagship", capabilities: ["code", "review", "read_heavy", "web_research", "summarize"], defaultPrio: "burn", available: true, binPath: "claude" },
});
/** respond(call) gives a result or HOLD; stubborn(call) = a stop that does not end the run. */
function hive({ respond = () => ok(plan("fine")), stubborn = () => false, protocol = "full_tilt", waitMs = null } = {}) {
  const dir = path.join(tmpRoot, `o-${++n}`); fs.mkdirSync(dir, { recursive: true });
  const store = new StateStore({ dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json") });
  store.setProtocol(protocol);
  const calls = []; const pending = new Map(); const stops = []; const events = [];
  const runners = {
    startRun(o) {
      const runId = `run_${calls.length + 1}`; const call = { runId, providerId: o.provider.id, prompt: o.prompt, resume: o.resume ?? null, partial: "", opts: o }; calls.push(call);
      let resolve; const promise = new Promise((r) => { resolve = r; }); pending.set(runId, { resolve, call });
      const out = respond(call); if (out !== HOLD) { pending.delete(runId); resolve(out); }
      return { runId, pid: 0, promise };
    },
    async stopRun(runId) {
      stops.push(runId); const p = pending.get(runId); if (!p) return { runId, ok: false, error: "not running" };
      if (stubborn(p.call)) return { runId, ok: true, confirmed: true };
      pending.delete(runId); p.resolve({ ok: false, code: null, stopped: true, text: p.call.partial, steps: [] }); return { runId, ok: true, confirmed: true };
    },
  };
  const orch = new Orchestrator({ store, runners, emit: (t, d) => events.push([t, d]), launchStaggerMs: 0, guardRetryMs: 10, getRouterState: async () => buildRouterState({ providers: PROVIDERS(), priorities: store.state.priorities, order: ["fable", "claude"], protocol: store.getProtocol() }) });
  if (waitMs) orch.handoverWaitMs = waitMs;
  const tid = store.addThread({ title: "t" }).id;
  const finish = (pred, res) => { for (const [id, p] of pending) if (pred(p.call)) { pending.delete(id); p.resolve(res); return p.call; } throw new Error("no pending run matched"); };
  const say = (text, o = {}) => orch.submitMessage(tid, { text, prompt: o.prompt ?? text, meta: o.meta || {}, options: { webSearch: false, deepResearch: false, draftToNotes: false, chatText: text, ...(o.options || {}) }, at: o.at ?? Date.now() });
  const h = {
    dir, store, orch, calls, pending, stops, events, tid, finish, say, runners,
    queens: () => calls.filter((c) => c.providerId === "fable"), bees: () => calls.filter((c) => c.providerId === "claude"),
    rows: () => store.getMessages(tid), users: () => store.getMessages(tid).filter((m) => m.role === "user"), texts: (role) => store.getMessages(tid).filter((m) => m.role === role).map((m) => m.text),
    idle: () => waitFor(() => !orch.isThreadBusy(tid) && !orch.listQueue(tid).length, "the chat to be idle"),
    call: (pred, what = "a run") => waitFor(() => calls.find(pred), what),
    /** The Queen is held at her reply to "first". */
    async thinking() { say("first"); return h.call((c) => firstLine(c) === "first", "the Queen to think"); },
  };
  return h;
}
const direct = (h) => h.store.patchThread(h.tid, { directModel: { providerId: "claude", model: "claude-opus-5-5" } });
const q = (text, o = {}) => ({ id: `q_${text}`, text, prompt: o.prompt ?? text, meta: o.meta || {}, options: { webSearch: false, deepResearch: false, draftToNotes: false, chatText: text, ...(o.options || {}) }, at: o.at ?? 1000, stopSeq: o.stopSeq ?? 0, ...(o.item || {}) });
const pics = (k, from = 0) => ({ attachments: Array.from({ length: k }, (_, i) => ({ url: `/api/attachments/p${from + i}.png`, name: `p${from + i}.png` })) });

// ==================================================================================================== the pure rules
describe("which queued messages go out together", () => {
  const size = (list, isOrder) => selectRollingBurst(list, isOrder).length;
  test("plain typed chat merges, up to 8 messages, 16,384 bytes and 8 pictures; the first message always goes", () => {
    assert.equal(size([]), 0); assert.equal(size(null), 0); assert.equal(size([q("a")]), 1); assert.equal(size([q("a"), q("b"), q("c")]), 3);
    assert.equal(size(Array.from({ length: 11 }, (_, i) => q(`m${i}`))), MAX_BURST_ITEMS);
    const half = (MAX_BURST_BYTES - 2) / 2;
    assert.equal(size([q("x".repeat(half)), q("y".repeat(half))]), 2, "exactly the limit"); assert.equal(size([q("x".repeat(half)), q("y".repeat(half + 1))]), 1);
    assert.equal(size([q("é".repeat(half / 2)), q("é".repeat(half / 2)), q("z")]), 2, "bytes, not letters");
    assert.equal(size([q("x".repeat(MAX_BURST_BYTES + 500)), q("b")]), 1, "a long first message still goes, alone");
    assert.equal(size([q("a", { meta: pics(5) }), q("b", { meta: pics(3) }), q("c", { meta: pics(1) }), q("d")]), 2); assert.equal(MAX_BURST_PICTURES, 8);
  });
  test("the byte limit stays below the text a retry keeps", async () => {
    const src = fs.readFileSync(new URL("../server/orchestrator.mjs", import.meta.url), "utf8") + fs.readFileSync(new URL("../server/state_store.mjs", import.meta.url), "utf8");
    const max = Number(/RETRY_TEXT_MAX\s*=\s*([\d_]+)/.exec(src)[1].replaceAll("_", "")); assert.ok(MAX_BURST_BYTES < max, `${MAX_BURST_BYTES} < ${max}`);
  });
  test("whatever is more than plain chat goes alone and is never jumped over", () => {
    const alone = {
      "no typed text": q("x", { options: { chatText: undefined } }), "a slash command": q("/batch x"), "a slash command in the prompt": q("x", { prompt: " /goal x" }), "notes": q("x", { options: { draftToNotes: true } }),
      "deep research": q("x", { options: { deepResearch: true } }), "a card answer": q("x", { item: { bypassHold: true } }), "a late Send now": q("x", { item: { solo: true } }), "unknown details": q("x", { meta: { fromBrowser: true } }),
      ...Object.fromEntries(["stopApplied", "protocolApplied", "workflowRun", "scheduled", "planRun", "autonomous", "batchApproved", "capabilityRoute", "forceQueen", "notes", "browser", "typedStopOrder", "start", "somethingNew"].map((k) => [k, q("x", { options: { [k]: true } })])),
    };
    for (const [what, item] of Object.entries(alone)) {
      assert.equal(isBurstEligible(item), false, what); assert.equal(size([item, q("b")]), 1, `${what} first`); assert.deepEqual(selectRollingBurst([q("a"), item, q("c")]).map((x) => x.text), ["a"], `${what} in the middle`);
    }
  });
  test("web search and the Stop button separate messages", () => {
    assert.equal(size([q("a", { options: { webSearch: true } }), q("b", { options: { webSearch: true } }), q("c")]), 2); assert.equal(size([q("a"), q("b", { options: { webSearch: true } })]), 1);
    assert.equal(size([q("a", { stopSeq: 0 }), q("b", { stopSeq: 1 })]), 1); assert.equal(size([q("a", { item: { heldBeforeStop: true } }), q("b")]), 1); assert.equal(size([q("a", { item: { heldBeforeStop: true } }), q("b", { item: { heldBeforeStop: true } })]), 2);
  });
  test("typed orders stay on their own (the real orchestrator decides)", () => {
    const h = hive(); const order = (t) => h.orch.isTypedOrder(q(t));
    for (const t of ["stop all bees", "start working", "switch to full tilt"]) { assert.equal(order(t), true, t); assert.equal(size([q("a"), q(t), q("b")], (x) => h.orch.isTypedOrder(x)), 1, t); }
    for (const t of ["add a login page", "what did the bee find?"]) assert.equal(order(t), false, t);
  });
  test("the chips show exactly the groups that go out", () => {
    const list = [q("a"), q("b"), q("/x"), q("c"), q("d", { options: { webSearch: true } })];
    assert.deepEqual(annotateQueueGroups(list), [{ group: 1, groupSize: 2 }, { group: 1, groupSize: 2 }, { group: 2, groupSize: 1 }, { group: 3, groupSize: 1 }, { group: 4, groupSize: 1 }]); assert.deepEqual(annotateQueueGroups(null), []);
  });
  test("joinBurst: one message keeps its own options; a merged one is never read as an order", () => {
    const one = q("a", { options: { webSearch: true } }); assert.equal(joinBurst([one]).options, one.options);
    assert.deepEqual(joinBurst([q("a", { prompt: "A" }), q("b", { prompt: "B" })]), { prompt: "A\n\nB", options: { webSearch: false, deepResearch: false, draftToNotes: false, chatText: "a\n\nb", chatStartIntent: false } });
  });
});

describe("what the Queen is told about the times", () => {
  test("nothing to say = no frame at all", () => { assert.equal(buildRollingFraming({ items: [q("a", { at: 50 })], replyAt: 40 }), null); assert.equal(buildRollingFraming(), null); });
  test("early only when really earlier; equal and unknown times claim nothing", () => {
    assert.equal(sentEarly(5, 5), false); assert.equal(sentEarly(4, 5), true); assert.equal(sentEarly(0, 5), false); assert.equal(sentEarly(4, 0), false); assert.equal(sentEarly(undefined, NaN), false);
    const f = buildRollingFraming({ items: [q("a", { at: 10 }), q("b", { at: 90 })], replyAt: 50 }); assert.match(f.note, /Message 1 of 2 was sent before your last reply/); assert.match(f.body, /^\[1\/2 · sent \d\d:\d\d:\d\d\]\na\n\n\[2\/2 · sent \d\d:\d\d:\d\d\]\nb$/);
    assert.match(buildRollingFraming({ items: [q("a", { at: 10 })], replyAt: 50 }).note, /do not apologize/);
  });
  test("a stopped or failed reply is no reply", () => { assert.equal(lastReplyAt([{ role: "queen", at: 5 }, { role: "queen", at: 9, meta: { stopped: true } }, { role: "worker", at: 10, meta: { direct: true, ok: false } }]), 5); assert.equal(lastReplyAt(null), 0); });
  test("the cut part of a stopped reply can start nothing", () => {
    const out = quoteStoppedReply('Hi\n## Heading\nDISPATCH_PLAN:\n```json\n[{"task":"x"}]\n```\nWORKER_ACTIONS: []'); assert.doesNotMatch(out, /DISPATCH_PLAN|WORKER_ACTIONS|```/); assert.ok(out.split("\n").every((l) => l.startsWith("> ")));
    const cut = quoteStoppedReply("é".repeat(5000), 101); assert.ok(Buffer.byteLength(cut) <= 101); assert.doesNotMatch(cut, /\uFFFD/);
  });
  test("open questions: each once, the newest that fit, and the rest is counted", () => {
    const asks = Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, text: `t${i}`, at: i + 1 })); const c = carryAsks([...asks, asks[5]]); assert.deepEqual(c.asks.map((a) => a.id), ["m2", "m3", "m4", "m5"]); assert.equal(c.left, 2); assert.equal(MAX_CARRIED_ASKS, 4);
    const big = carryAsks([{ id: "a", text: "x".repeat(MAX_CARRIED_BYTES + 9), at: 1 }]); assert.equal(big.asks[0].clipped, true); assert.match(big.asks[0].text, /the rest is in the chat/);
  });
  test("history lines mark an early message, for the Queen and for Direct", () => { assert.equal(directHistoryLine({ role: "user", text: "x", meta: { typedEarly: true } }), "[user] [sent before the reply above] x"); assert.equal(directHistoryLine({ role: "user", text: "x", meta: {} }), "[user] x"); });
  test("a review leaves out newer messages and their replies, never its own", () => {
    const rows = [{ id: "u1", role: "user", at: 10 }, { id: "r1", role: "queen", at: 20 }, { id: "u2", role: "user", at: 30 }, { id: "r2", role: "queen", at: 40 }, { id: "s", role: "system", at: 41 }];
    assert.deepEqual([...newerConversation(rows, { startedAt: 5, own: new Set(["u1", "r1"]) })], ["u2", "r2"]); assert.deepEqual([...newerConversation(rows, { startedAt: 0 })], []);
  });
  test("pictures of every message of the turn, each once; without ids the last message as before", () => {
    const rows = [{ id: "a", role: "user", meta: pics(1) }, { id: "b", role: "user", meta: pics(2) }, { id: "c", role: "user", meta: {} }]; const names = (o) => attachedPicturePaths(rows, "D", o).map((f) => path.basename(f));
    assert.deepEqual(names({ messageIds: ["a", "b"] }), ["p0.png", "p1.png"]); assert.deepEqual(names(), []); assert.deepEqual(names({ messageIds: ["gone"] }), []);
  });
});

// ==================================================================================================== the queue at work
describe("a burst is one turn", () => {
  test("a plain message gets exactly the old prompt tail, with no timing note", async () => {
    const h = hive(); h.say("hello there"); await h.idle();
    assert.equal(h.queens().length, 1); assert.doesNotMatch(h.queens()[0].prompt, /About the timing/); assert.match(h.queens()[0].prompt, /\n## New message from the user\nhello there\n\n/); assert.equal(h.users()[0].meta.burstId, undefined);
  });
  test("three messages: three rows, one Queen run, honest times, clean options", async () => {
    let held = true; const h = hive({ respond: (c) => (firstLine(c) === "first" && held ? HOLD : ok(plan("all answered"))) }); await h.thinking(); held = false;
    for (const t of ["one", "two", "three"]) assert.equal(h.say(t).queued, true);
    assert.deepEqual(h.orch.listQueue(h.tid).map((x) => [x.text, x.group, x.groupSize]), [["one", 1, 3], ["two", 1, 3], ["three", 1, 3]]); await sleep(5);
    const seen = []; const real = h.orch.handleMessage.bind(h.orch); h.orch.handleMessage = (...a) => { seen.push(a); return real(...a); };
    h.finish((c) => firstLine(c) === "first", ok(plan("first answer"))); await h.idle();
    assert.equal(h.queens().length, 2); const p = h.queens()[1].prompt; assert.match(p, /## About the timing\n.*3 messages/); assert.match(p, /sent before your last reply/); assert.match(bodyOf(h.queens()[1]), /^\[1\/3 · sent [\d:]+\]\none\n\n\[2\/3 · sent [\d:]+\]\ntwo\n\n\[3\/3 · sent [\d:]+\]\nthree/);
    const rows = h.users().slice(1); assert.deepEqual(rows.map((m) => m.text), ["one", "two", "three"]); assert.deepEqual(rows.map((m) => [m.meta.burstIndex, m.meta.burstCount, m.meta.typedEarly]), [[1, 3, true], [2, 3, true], [3, 3, true]]); assert.equal(new Set(rows.map((m) => m.meta.burstId)).size, 1);
    assert.ok(rows.every((m, i) => !i || m.at >= rows[i - 1].at)); assert.ok(rows.every((m) => m.meta.typedAt <= m.at));
    assert.equal(seen[0][1], "one\n\ntwo\n\nthree"); assert.deepEqual(Object.keys(seen[0][2]).sort(), ["chatStartIntent", "chatText", "deepResearch", "draftToNotes", "webSearch"], "nothing about times in the options a retry keeps");
  });
  test("messages with different settings go out one after another, in order", async () => {
    let held = true; const h = hive({ respond: (c) => (firstLine(c) === "first" && held ? HOLD : ok(plan("ok"))) }); await h.thinking(); held = false;
    h.say("a"); h.say("b", { options: { webSearch: true } }); h.say("c"); h.finish(() => true, ok(plan("x"))); await h.idle(); assert.deepEqual(h.texts("user"), ["first", "a", "b", "c"]); assert.equal(h.queens().length, 4);
  });
  test("a save that fails loses nothing and doubles nothing", async () => {
    let held = true; const h = hive({ respond: (c) => (firstLine(c) === "first" && held ? HOLD : ok(plan("ok"))) }); await h.thinking(); held = false; for (const t of ["a", "b", "c"]) h.say(t);
    const real = h.store.addMessage.bind(h.store); let broken = true; h.store.addMessage = (t, m) => { if (m.role === "user" && m.text === "b" && broken) { broken = false; throw new Error("disk full"); } return real(t, m); };
    h.finish(() => true, ok(plan("x"))); await h.idle(); assert.deepEqual(h.texts("user"), ["first", "a", "b", "c"]); assert.ok(h.events.some(([t, d]) => t === "error" && /disk full/.test(d.error)));
  });
  test("Stop holds the queue; what came after the Stop is a turn of its own", async () => {
    const h = hive({ respond: (c) => (firstLine(c) === "first" ? HOLD : ok(plan("ok"))) }); await h.thinking(); h.say("old1"); h.say("old2"); await h.orch.stopThread(h.tid); await waitFor(() => !h.orch.isThreadBusy(h.tid), "stopped"); assert.equal(h.queens().length, 1);
    h.say("new"); await h.idle(); assert.deepEqual(h.texts("user"), ["first", "old1", "old2", "new"]); assert.equal(h.queens().length, 3); assert.doesNotMatch(bodyOf(h.queens()[1]), /\bnew\b.*sent/); assert.equal(firstLine(h.queens()[2]), "new");
  });
  test("the time a message was sent survives an update restart", async () => {
    const h = hive({ respond: (c) => (firstLine(c) === "first" ? HOLD : ok(plan("ok"))) }); await h.thinking(); const at = Date.now() - 60_000; h.say("waits", { at }); assert.equal(h.orch.listQueue(h.tid)[0].at, at);
    const item = h.orch.newQueueItem({ text: "x", at, heldBeforeStop: true }); assert.deepEqual([item.at, item.heldBeforeStop], [at, true]); assert.ok(h.orch.newQueueItem({ text: "x", at: Date.now() + 1e9 }).at <= Date.now(), "never in the future");
    await h.orch.stopThread(h.tid);
  });
  test("Direct gets the same burst and the same honest times", async () => {
    let held = true; const h = hive({ respond: (c) => (held ? HOLD : ok("direct answer")) }); direct(h); h.say("first"); await waitFor(() => h.calls.length === 1, "Direct"); held = false;
    h.say("one"); h.say("two"); await sleep(5); h.finish(() => true, ok("first answer")); await h.idle(); assert.equal(h.calls.length, 2); assert.match(h.calls[1].prompt, /About the timing/); assert.match(bodyOf(h.calls[1]), /^\[1\/2 · sent [\d:]+\]\none\n\n\[2\/2 · sent [\d:]+\]\ntwo/); assert.equal(h.calls[1].prompt.split("\none\n").length, 2, "the new messages are not in the history as well");
  });
});

describe("Send now", () => {
  const urgent = (h) => h.orch.submitNow(h.tid, { text: "urgent", options: { chatText: "urgent" }, at: Date.now() });
  const firstHeld = (c) => (firstLine(c) === "first" ? HOLD : ok(plan("both answered")));
  for (const [what, partial] of [["nothing was written yet", ""], ["a part was written", "REPLY_TO_USER:\nI would start with the"]]) test(`the stopped question is answered with the new one (${what})`, async () => {
    const h = hive({ respond: firstHeld }); const c = await h.thinking(); c.partial = partial; const r = await urgent(h); assert.deepEqual([r.now, r.mode, r.carried], [true, "queen", 1]); await h.idle();
    const p = h.queens().at(-1).prompt; assert.match(p, /still open/); assert.match(p, /> first/); assert.equal(firstLine(h.queens().at(-1)), "urgent"); if (partial) assert.match(p, /> I would start with the|> REPLY TO USER/); else assert.match(p, /before an answer was posted/);
    h.say("next"); await h.idle(); assert.doesNotMatch(h.queens().at(-1).prompt, /still open/, "answered, so it is not open any more");
  });
  test("two in a row: both questions stay open until a reply is posted", async () => {
    const h = hive({ respond: (c) => (["first", "urgent"].includes(firstLine(c)) ? HOLD : ok(plan("all"))) }); await h.thinking(); await urgent(h); await h.call((c) => firstLine(c) === "urgent"); const r = await h.orch.submitNow(h.tid, { text: "last", options: { chatText: "last" }, at: Date.now() }); assert.equal(r.carried, 2); await h.idle();
    const p = h.queens().at(-1).prompt; assert.ok(p.indexOf("> first") > 0 && p.indexOf("> urgent") > p.indexOf("> first"));
  });
  test("a turn that is still being prepared is ended before its Queen starts", async () => {
    const h = hive({ respond: () => ok(plan("answered")) }); h.say("first"); assert.equal(h.queens().length, 0); const r = await urgent(h); assert.equal(r.mode, "queen"); await h.idle(); assert.equal(h.queens().filter((c) => firstLine(c) === "first").length, 0); assert.match(h.queens().at(-1).prompt, /> first/);
  });
  test("a stopped plan starts no bee, and only the clicked message goes out", async () => {
    const h = hive({ respond: firstHeld }); const c = await h.thinking(); c.partial = plan("go", [bee("Never")]); h.say("a"); h.say("b"); const id = h.orch.listQueue(h.tid)[1].id; await h.orch.sendQueuedNow(h.tid, id); await h.idle();
    assert.equal(h.bees().length, 0); assert.deepEqual(h.texts("user"), ["first", "b", "a"]);
  });
  test("Stop ends the open question for good", async () => {
    const h = hive({ respond: (c) => (["first", "urgent"].includes(firstLine(c)) ? HOLD : ok(plan("x"))) }); await h.thinking(); await urgent(h); await h.call((c) => firstLine(c) === "urgent"); await h.orch.stopThread(h.tid); await waitFor(() => !h.orch.isThreadBusy(h.tid), "stopped"); h.say("fresh"); await h.idle(); assert.doesNotMatch(h.queens().at(-1).prompt, /still open/);
  });
  test("a reply that does not end in time: the message stays first and never runs beside it", async () => {
    const h = hive({ respond: firstHeld, stubborn: (c) => firstLine(c) === "first", waitMs: 40 }); await h.thinking(); h.say("later"); const r = await urgent(h); assert.deepEqual([r.queued, r.waitingOn, r.position], [true, "busy", 1]); assert.deepEqual(h.orch.listQueue(h.tid).map((x) => [x.text, x.groupSize]), [["urgent", 1], ["later", 1]]); assert.equal(h.queens().length, 1);
    h.finish(() => true, { ok: false, stopped: true, text: "", steps: [] }); await h.idle(); assert.deepEqual(h.texts("user"), ["first", "urgent", "later"]);
  });
  test("a second Send now waits for that reply as well, and every question is kept", async () => {
    const h = hive({ respond: firstHeld, stubborn: (c) => firstLine(c) === "first", waitMs: 40 }); await h.thinking(); await urgent(h); const r = await h.orch.submitNow(h.tid, { text: "more", options: { chatText: "more" }, at: Date.now() }); assert.deepEqual([r.queued, r.waitingOn], [true, "busy"]); assert.equal(h.queens().length, 1, "never beside the reply that does not end");
    h.finish(() => true, { ok: false, stopped: true, text: "", steps: [] }); await h.idle(); assert.deepEqual(h.texts("user").sort(), ["first", "more", "urgent"]);
  });
  test("one deadline for everything: a stop that answers late costs no extra time, and the message is not lost", async () => {
    for (const how of ["late", "never", "throws"]) {
      const h = hive({ respond: firstHeld, stubborn: (c) => firstLine(c) === "first", waitMs: 150 }); await h.thinking(); h.say("waits"); const real = h.orch.stopWorker.bind(h.orch); let asked = 0;
      h.orch.stopWorker = async (id, o) => { asked++; if (how === "throws") throw new Error("no answer"); await (how === "late" ? sleep(1500) : new Promise(() => {})); return real(id, o); };
      const t0 = Date.now(); const r = await h.orch.sendQueuedNow(h.tid, h.orch.listQueue(h.tid)[0].id); const took = Date.now() - t0;
      assert.ok(took >= 140 && took < 1200, `${how}: ${took} ms`); assert.equal(asked, 1); assert.deepEqual([r.ok, r.dispatched, r.waitingOn], [true, false, "busy"], how); if (how === "throws") assert.match(r.errors.join(), /no answer/);
      assert.deepEqual(h.orch.listQueue(h.tid).map((x) => x.text), ["waits"]); assert.equal(h.queens().length, 1, "no second Queen"); h.orch.stopWorker = real; h.finish(() => true, { ok: false, stopped: true, text: "", steps: [] }); await h.idle(); assert.deepEqual(h.texts("user"), ["first", "waits"]);
    }
  });
  /** A stop that takes a moment, and how many Queens ever ran at the same time. */
  const slowStop = (h, ms = 60) => { const real = h.orch.stopWorker.bind(h.orch); h.orch.stopWorker = async (id, o) => { await sleep(ms); return real(id, o); }; };
  const BUSY = (id) => ({ ok: true, queueId: id, stopped: 0, dispatched: false, mode: "queen", waitingOn: "busy" });
  test("two clicks at the same time: one owner, one Queen, one list of open questions", async () => {
    let now = 0; let most = 0; const h = hive({ respond: (c) => (["first", "a"].includes(firstLine(c)) ? HOLD : ok(plan("x"))) }); const start = h.runners.startRun; h.runners.startRun = (o) => { now++; most = Math.max(most, now); const r = start(o); r.promise.then(() => { now--; }); return r; };
    await h.thinking(); h.say("plain"); h.say("a"); h.say("b"); h.say("c"); const id = Object.fromEntries(h.orch.listQueue(h.tid).map((x) => [x.text, x.id])); slowStop(h);
    const one = h.orch.sendQueuedNow(h.tid, id.a); const two = await h.orch.sendQueuedNow(h.tid, id.b); const three = await h.orch.sendQueuedNow(h.tid, id.c); assert.deepEqual([two, three], [BUSY(id.b), BUSY(id.c)]);
    assert.equal(h.orch.queenMidReply(h.tid), true, "the first click still owns the chat"); assert.equal(h.stops.length, 0); assert.equal(h.say("typed").queued, true); assert.deepEqual(h.orch.listQueue(h.tid).map((x) => [x.text, x.groupSize]), [["b", 1], ["c", 1], ["plain", 2], ["typed", 2]], "in the order of the clicks, each alone");
    const r = await one; assert.deepEqual([r.ok, r.dispatched, r.stopped, r.carried], [true, true, 1, 1]); const a = await h.call((c) => firstLine(c) === "a"); assert.equal(a.prompt.split("> first").length, 2, "the open question is there once"); assert.equal(h.queens().length, 2); assert.deepEqual(h.texts("user"), ["first", "a"]);
    h.finish((c) => firstLine(c) === "a", ok(plan("done"))); await h.idle(); assert.deepEqual(h.texts("user"), ["first", "a", "b", "c", "plain", "typed"]); assert.equal(most, 1, "never two Queens"); assert.equal(h.orch.openAsks.size, 0);
  });
  test("Alt+Enter twice at the same time: both are kept, and the place in the queue is the real one", async () => {
    const h = hive({ respond: firstHeld }); await h.thinking(); slowStop(h); const send = (text) => h.orch.submitNow(h.tid, { text, options: { chatText: text }, at: Date.now() }); const one = send("a"); const two = await send("b"); const three = await send("c");
    assert.deepEqual([two.queued, two.position, two.waitingOn, three.position], [true, 1, "busy", 2]); await one; await h.idle(); assert.deepEqual(h.texts("user"), ["first", "a", "b", "c"]);
  });
  test("two clicks on a reply that does not end: the first clicked message stays first", async () => {
    const h = hive({ respond: firstHeld, stubborn: (c) => firstLine(c) === "first", waitMs: 60 }); await h.thinking(); h.say("a"); h.say("b"); const [a, b] = h.orch.listQueue(h.tid); const [one, two] = await Promise.all([h.orch.sendQueuedNow(h.tid, a.id), h.orch.sendQueuedNow(h.tid, b.id)]); assert.equal(one.waitingOn, "busy"); assert.deepEqual(two, BUSY(b.id));
    assert.deepEqual(h.orch.listQueue(h.tid).map((x) => x.text), ["a", "b"]); assert.equal(h.queens().length, 1); h.finish(() => true, { ok: false, stopped: true, text: "", steps: [] }); await h.idle(); assert.deepEqual(h.texts("user"), ["first", "a", "b"]);
  });
  test("a click after Stop counts, also while the older click still ends the reply; without one everything waits", async () => {
    for (const again of [true, false]) {
      const h = hive({ respond: firstHeld }); await h.thinking(); h.say("a"); h.say("b"); const [a, b] = h.orch.listQueue(h.tid); slowStop(h); const one = h.orch.sendQueuedNow(h.tid, a.id); if (!again) await h.orch.sendQueuedNow(h.tid, b.id); const stop = h.orch.stopThread(h.tid); if (again) await h.orch.sendQueuedNow(h.tid, b.id);
      const r = await one; await stop; assert.deepEqual([r.ok, r.status], [false, 409]); await sleep(60);
      if (again) { await h.idle(); assert.deepEqual(h.texts("user"), ["first", "b", "a"]); } else { assert.equal(h.orch.isQueueHeld(h.tid), true); assert.deepEqual(h.texts("user"), ["first"]); assert.deepEqual(h.orch.listQueue(h.tid).map((x) => x.text).sort(), ["a", "b"]); }
    }
  });
  test("the first message cannot be saved: the second click is not stranded", async () => {
    const h = hive({ respond: firstHeld }); await h.thinking(); h.say("a"); h.say("b"); const [a, b] = h.orch.listQueue(h.tid); slowStop(h); const real = h.store.addMessage.bind(h.store); let broken = true; h.store.addMessage = (t, m) => { if (m.role === "user" && broken) { broken = false; throw new Error("disk full"); } return real(t, m); };
    const one = h.orch.sendQueuedNow(h.tid, a.id); await h.orch.sendQueuedNow(h.tid, b.id); const r = await one; assert.equal(r.ok, false); await h.idle(); assert.deepEqual(h.texts("user"), ["first", "b", "a"]);
  });
  test("a clicked message that had to wait goes out as soon as only bees work", async () => {
    const h = hive({ respond: (c) => (c.providerId === "claude" ? HOLD : isReview(c) ? ok(plan("reviewed")) : firstLine(c) === "first" ? HOLD : ok(firstLine(c) === "a" ? plan("go", [bee("Task A")]) : plan(`re ${firstLine(c)}`))) });
    await h.thinking(); h.say("a"); h.say("b"); const [a, b] = h.orch.listQueue(h.tid); slowStop(h, 20); const one = h.orch.sendQueuedNow(h.tid, a.id); await h.orch.sendQueuedNow(h.tid, b.id); await one; await waitFor(() => h.texts("queen").includes("re b"), "the second click, while the bee works"); assert.equal(h.bees().length, 1); assert.deepEqual(h.stops.filter((x) => h.bees().some((c) => c.runId === x)), []); h.finish((c) => c.providerId === "claude", ok("done")); await h.idle();
  });
  test("an update restart keeps a clicked message a message of its own, and the one that is just being sent", async () => {
    const h = hive({ respond: firstHeld, stubborn: (c) => firstLine(c) === "first", waitMs: 60 }); await h.thinking(); h.say("plain"); h.say("typed"); h.say("clicked"); await h.orch.sendQueuedNow(h.tid, h.orch.listQueue(h.tid)[2].id); assert.deepEqual(h.orch.listQueue(h.tid).map((x) => x.groupSize), [1, 2, 2]);
    const saved = (k) => { k.store.setUpdateResume(k.orch.captureUpdateResume({ includeLive: false })); return new StateStore({ dataDir: path.join(k.dir, "state"), swarmStatePath: path.join(k.dir, "board.json") }).takeUpdateResume().payload; };
    const back = saved(h); assert.deepEqual(back.threads[0].queued.map((x) => [x.text, x.solo === true]), [["clicked", true], ["plain", false], ["typed", false]]);
    const k = hive({ respond: () => HOLD }); await k.thinking(); k.orch.resumeAfterUpdate({ ...back, threads: [{ ...back.threads[0], threadId: k.tid }] }, { inProcess: false }); assert.deepEqual(k.orch.listQueue(k.tid).map((x) => [x.text, x.groupSize]), [["clicked", 1], ["plain", 2], ["typed", 2]], "never merged after the restart either");
    const m = hive({ respond: firstHeld }); await m.thinking(); m.say("sending"); slowStop(m); const one = m.orch.sendQueuedNow(m.tid, m.orch.listQueue(m.tid)[0].id); m.orch.setUpdateHold(true); assert.deepEqual(saved(m).threads[0].queued.map((x) => x.text), ["sending"]);
    const r = await one; assert.deepEqual([r.ok, r.dispatched, r.waitingOn], [true, false, "update"]); assert.deepEqual(m.texts("user"), ["first"], "never sent now and again after the restart"); assert.deepEqual(saved(m).threads[0].queued.map((x) => x.text), ["sending"]); m.orch.setUpdateHold(false); await m.orch.stopThread(m.tid); await k.orch.stopThread(k.tid); h.finish(() => true, ok(plan("x"))); await h.idle();
  });
  test("the message Send now carries takes a place in the queue: a full queue accepts no more, and an update restart brings every accepted one back", async () => {
    const h = hive({ respond: firstHeld }); await h.thinking(); for (let i = 1; i <= MESSAGE_QUEUE_MAX; i++) h.say(`m${i}`); const all = h.orch.listQueue(h.tid).map((x) => x.text); assert.equal(all.length, MESSAGE_QUEUE_MAX);
    slowStop(h, 200); const one = h.orch.sendQueuedNow(h.tid, h.orch.listQueue(h.tid)[4].id); assert.equal(h.orch.listQueue(h.tid).length, MESSAGE_QUEUE_MAX - 1);
    const full = (e) => e.status === 429 && /at most 20 queued messages/.test(e.message);
    assert.throws(() => h.say("one too many"), full, "the message on its way still counts"); await assert.rejects(h.orch.submitNow(h.tid, { text: "too many as well", options: { chatText: "x" }, at: Date.now() }), full); assert.equal(h.orch.listQueue(h.tid).length, MESSAGE_QUEUE_MAX - 1, "a refused one leaves nothing behind");
    h.orch.setUpdateHold(true); h.store.setUpdateResume(h.orch.captureUpdateResume({ includeLive: false })); const back = new StateStore({ dataDir: path.join(h.dir, "state"), swarmStatePath: path.join(h.dir, "board.json") }).takeUpdateResume().payload;
    const order = ["m5", ...all.filter((x) => x !== "m5")]; assert.deepEqual(back.threads[0].queued.map((x) => x.text), order);
    const k = hive({ respond: () => HOLD }); await k.thinking(); k.orch.resumeAfterUpdate({ ...back, threads: [{ ...back.threads[0], threadId: k.tid }] }, { inProcess: false }); assert.deepEqual(k.orch.listQueue(k.tid).map((x) => x.text), order, "all of them, in order");
    await one; h.orch.setUpdateHold(false); await h.orch.stopThread(h.tid); await k.orch.stopThread(k.tid);
  });
  test("an update restart never drops an accepted message or a held turn, and a full queue refuses Alt+Enter cleanly", async () => {
    const h = hive({ respond: firstHeld }); await h.thinking(); for (let i = 1; i < MESSAGE_QUEUE_MAX; i++) h.say(`m${i}`); slowStop(h, 120); const one = urgent(h); // fills the 20th slot cleanly
    await assert.rejects(urgent(h), (e) => e.status === 429, "21st Alt+Enter is refused cleanly");
    h.orch.setUpdateHold(true); const back = h.orch.captureUpdateResume({ includeLive: false }); assert.equal(back.threads[0].queued.length, MESSAGE_QUEUE_MAX);
    const k = hive({ respond: () => HOLD }); await k.thinking(); k.say("typed after the restart"); k.orch.resumeAfterUpdate({ ...back, threads: [{ ...back.threads[0], threadId: k.tid, turns: [{ text: "held one" }, { text: "held two" }] }] }, { inProcess: false });
    const got = k.orch.listQueue(k.tid).map((x) => x.text); for (const text of ["urgent", ...Array.from({ length: MESSAGE_QUEUE_MAX - 1 }, (_, i) => `m${i + 1}`), "typed after the restart", "held two", "Resume the work interrupted by the update"]) assert.equal(got.filter((x) => x === text).length, 1, text);
    assert.throws(() => k.say("more"), (e) => e.status === 429); await one; h.orch.setUpdateHold(false); await h.orch.stopThread(h.tid); await k.orch.stopThread(k.tid);
  });
  test("the route: a Send now that failed is no 200", async () => {
    const root = path.join(tmpRoot, `srv-${++n}`); fs.mkdirSync(root, { recursive: true }); const pending = new Map(); let k = 0; const token = "t".repeat(32);
    const app = await startServer({ port: 0, dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json"), homeDir: root, accessToken: token, startScheduler: false, liveSyncOptions: false, telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((x) => [x, path.join(root, "none", x)])), guardOptions: { launchStaggerMs: 0 },
      discover: async () => ({ clis: {}, local: {}, providers: PROVIDERS() }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }), hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      runners: { startRun: () => { const runId = `r${++k}`; let done; const promise = new Promise((r) => { done = r; }); pending.set(runId, done); return { runId, pid: 0, promise }; }, stopRun: async (id) => { await sleep(80); pending.get(id)?.({ ok: false, stopped: true, text: "", steps: [] }); return { ok: true, confirmed: true }; }, killAll: async () => [] } });
    const call = async (url, body) => { const r = await fetch(app.url + url, { method: "POST", headers: { "x-royalswarm-token": token, "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
    try {
      const tid = (await call("/api/threads", { title: "A" })).body.id; await call(`/api/threads/${tid}/message`, { text: "first" }); await waitFor(() => pending.size === 1, "the Queen"); const id = (await call(`/api/threads/${tid}/message`, { text: "keep me" })).body.queueId; const sendNow = () => call(`/api/threads/${tid}/queue/${id}/send-now`, {});
      const real = app.store.addMessage.bind(app.store); app.store.addMessage = (t, m) => { if (m.role === "user") throw new Error("disk full"); return real(t, m); }; const broken = await sendNow(); app.store.addMessage = real; assert.equal(broken.status, 500); assert.match(broken.body.error, /disk full/); assert.deepEqual(app.orchestrator.listQueue(tid).map((x) => x.id), [id], "still waiting");
      await call(`/api/threads/${tid}/message`, { text: "again" }); await waitFor(() => app.orchestrator.queenRunsOf(tid).length === 1, "a Queen"); const q2 = (await call(`/api/threads/${tid}/message`, { text: "stopped" })).body.queueId; const click = call(`/api/threads/${tid}/queue/${q2}/send-now`, {}); await sleep(30); await call(`/api/threads/${tid}/stop`, {}); const ended = await click; assert.equal(ended.status, 409); assert.match(ended.body.error, /Stop/); assert.ok(app.orchestrator.listQueue(tid).some((x) => x.id === q2));
    } finally { await app.close(); }
  });
  test("a queued message that cannot be saved goes back to the queue", async () => {
    const h = hive({ respond: firstHeld }); await h.thinking(); h.say("keep me"); const real = h.store.addMessage.bind(h.store); let broken = true; h.store.addMessage = (t, m) => { if (m.role === "user" && broken) { broken = false; throw new Error("disk full"); } return real(t, m); };
    const r = await h.orch.sendQueuedNow(h.tid, h.orch.listQueue(h.tid)[0].id); assert.equal(r.ok, false); assert.match(r.error, /disk full/); assert.ok(h.orch.listQueue(h.tid).some((x) => x.text === "keep me") || h.texts("user").includes("keep me"));
  });
  test("a review is never stopped: the message is answered after it", async () => {
    const h = hive({ respond: (c) => (c.providerId === "claude" ? ok("done") : isReview(c) ? HOLD : ok(firstLine(c) === "first" ? plan("go", [bee("Task A")]) : plan("answered"))) }); h.say("first"); await h.call(isReview, "the review"); const wait = urgent(h); await sleep(20); assert.deepEqual(h.stops, []);
    h.finish(isReview, ok(plan("reviewed"))); const r = await wait; assert.equal(r.mode, "review"); await h.idle(); const t = h.texts("queen"); assert.ok(t.includes("reviewed") && t.includes("answered")); assert.ok(t.indexOf("reviewed") < t.indexOf("answered"));
  });
  test("Direct: the stopped question is carried as well", async () => {
    const h = hive({ respond: (c) => (firstLine(c) === "first" ? HOLD : ok("both")) }); direct(h); await h.thinking(); const r = await urgent(h); assert.equal(r.carried, 1); await h.idle(); assert.match(h.calls.at(-1).prompt, /> first/);
  });
});

describe("the chat goes on while bees work", () => {
  const scene = (o = {}) => hive({ respond: (c) => (c.providerId === "claude" ? HOLD : isReview(c) ? ok(plan("reviewed")) : ok(firstLine(c) === "first" ? plan("go", [bee("Task A")]) : plan(`re ${firstLine(c)}`))), ...o });
  const working = (h) => waitFor(() => h.bees().length && h.orch.isBeesOnlyBusy(h.tid), "only bees at work");
  test("a message goes out at once, knows about the bees, and the review does not answer it again", async () => {
    const h = scene(); h.say("first"); await working(h); const r = h.say("how warm is honey?"); assert.equal(r.queued, false); assert.ok(r.messageId); const c = await h.call((x) => firstLine(x) === "how warm is honey?"); assert.match(c.prompt, /still working/); await waitFor(() => h.texts("queen").includes("re how warm is honey?"), "the side answer"); assert.deepEqual(h.stops, []);
    h.finish((x) => x.providerId === "claude", ok("bee result")); await h.idle(); const review = h.queens().find(isReview); assert.doesNotMatch(review.prompt, /how warm is honey/); assert.equal(h.texts("queen").filter((t) => t === "reviewed").length, 1);
  });
  test("a chat that is only marked busy is not bees-only, and a thinking Queen still queues", async () => {
    const h = scene(); h.orch.markBusy(h.tid, 1); assert.equal(h.orch.isBeesOnlyBusy(h.tid), false); assert.equal(h.say("x").queued, true);
    const k = hive({ respond: () => HOLD }); await k.thinking(); assert.equal(k.orch.queenMidReply(k.tid), true); assert.equal(k.say("x").queued, true); await k.orch.stopThread(k.tid);
  });
  test("two messages right after each other: the second one waits for the first answer", async () => {
    const h = scene(); h.say("first"); await working(h); assert.equal(h.say("s1").queued, false); assert.equal(h.say("s2").queued, true); await waitFor(() => h.texts("queen").includes("re s2"), "both answers"); h.finish((x) => x.providerId === "claude", ok("done")); await h.idle();
  });
  test("a Direct chat that edits waits for the bees that edit", async () => {
    const h = scene(); h.say("first"); await working(h); direct(h); assert.equal(h.say("edit it").queued, true); h.orch.cancelQueued(h.tid, h.orch.listQueue(h.tid)[0].id); await h.orch.stopThread(h.tid);
  });
  test("a second plan waits for the first decision instead of failing", async () => {
    const h = hive(); const p = (id) => ({ id, kind: "dispatch", dispatch: [bee(id)], userText: id }); h.orch.pause(h.tid, p("one")); const first = h.store.getThread(h.tid).pendingApproval; assert.ok(first); const r = h.orch.pause(h.tid, p("two")); assert.equal(r.reason, "plan_waiting");
    assert.deepEqual(h.store.getThread(h.tid).pendingApproval, first, "the first card is untouched"); await h.orch.decide(h.tid, "reject", first.id); await waitFor(() => h.store.getThread(h.tid).pendingApproval && h.store.getThread(h.tid).pendingApproval.id !== first.id, "the second card");
  });
  test("a stopped final review ticks, starts and decides nothing", async () => {
    const h = hive({ respond: (c) => (c.providerId === "claude" ? ok("done") : isReview(c) ? HOLD : ok(plan("go", [bee("Task A")]))) }); h.say("first"); const rv = await h.call(isReview); rv.partial = plan("more", [bee("Task B")]); await h.orch.stopThread(h.tid); await waitFor(() => !h.orch.isThreadBusy(h.tid), "stopped"); assert.equal(h.bees().length, 1); assert.ok(!h.texts("queen").includes("more"));
  });
  test("a stopped failure review leaves nothing behind either", async () => {
    const h = hive({ respond: (c) => (c.providerId !== "claude" ? (isReview(c) ? HOLD : ok(plan("go", [bee("Task A"), bee("Task B")]))) : /Task A/.test(c.prompt) ? { ok: false, text: "", error: "boom", steps: [] } : HOLD) });
    h.say("first"); const rv = await h.call(isReview, "the failure review"); rv.partial = plan("early idea", [bee("Task C")]); await h.orch.stopThread(h.tid); await waitFor(() => !h.orch.isThreadBusy(h.tid), "stopped"); assert.ok(!h.texts("queen").some((t) => /early idea/.test(t)));
  });
});

describe("the chips", () => {
  test("buttons rest while their request runs and work again after it, whatever came back", async () => {
    const two = [{ disabled: false }, { disabled: false }]; let go; const run = whileBusy(two, () => new Promise((r) => { go = r; })); assert.deepEqual(two.map((b) => b.disabled), [true, true]); go("answer"); assert.equal(await run, "answer"); assert.deepEqual(two.map((b) => b.disabled), [false, false]);
    await assert.rejects(whileBusy(two, async () => { throw new Error("409"); }), /409/); assert.deepEqual(two.map((b) => b.disabled), [false, false]);
  });
  test("group label once per group, a fixed sent time, and text is escaped", () => {
    const at = new Date(2026, 5, 1, 9, 5, 7).getTime(); const html = queueChipsHtml([{ id: "a", text: "<b>x</b>", position: 1, at, group: 1, groupSize: 2 }, { id: "b", text: "y", position: 2, at, group: 1, groupSize: 2 }, { id: "c", text: "z", position: 3, at: "<i>", group: 2, groupSize: 1 }]);
    assert.ok(html.startsWith('<span class="qchip-h">Queued for Queen Bee</span>')); assert.equal(html.split("Sent together · 2").length, 2); assert.equal(html.split("sent 09:05:07").length, 3); assert.doesNotMatch(html, /<b>x|<i>/); assert.equal(html.split("qchip-in").length, 3);
  });
});
