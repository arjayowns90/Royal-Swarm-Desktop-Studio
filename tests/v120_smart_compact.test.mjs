// v1.2.0 Smart Compact (CTX-13): the one read-only run before a compaction, every way it is skipped, and the routes of the project memory.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEncryptedBackup, stageEncryptedRestore } from "../server/backup_sync.mjs";
import { openDatabase } from "../server/db_store.mjs";
import { startServer } from "../server/index.mjs";
import { createProjectMemory } from "../server/project_memory.mjs";
import { createSmartCompact, parseSyncReply, syncPacket, SYNC_INPUT_BYTES, unsyncedMessages } from "../server/smart_compact.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsds-v120-compact-"));
process.env.ROYALSWARM_DATA_DIR = path.join(root, "default"); process.env.CLI_SWARM_STATE = path.join(root, "board.json");
const open = []; let n = 0;
after(() => { for (const db of open) db.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
const tmp = (tag) => { const d = path.join(root, `${tag}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const chat = (count) => Array.from({ length: count }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "queen" : "user", text: `message ${i} the port is 4000`, at: 1000 + i }));
const LIST = '[{"op":"set","topic":"port","kind":"fact","text":"The port is 4000"}]';
const claude = { id: "claude", runner: "claude", available: true, tier: "flagship", defaultPrio: "normal", capabilities: ["code", "read_heavy", "summarize", "review", "scout"], model: "claude-opus-5-6" };

function rig({ run, protocol = "normal", providers = { claude }, memory = true, busy = () => null, messages = chat(12), autoMs = 2000, manualMs = 2000 } = {}) {
  const { db } = openDatabase(path.join(tmp("db"), "a.db")); open.push(db);
  const m = createProjectMemory(db); const thread = { id: "t1" }; const s = { list: messages, calls: [], saves: [], thread, m };
  const store = {
    projectMemory: memory ? m : null, getThread: () => (s.gone ? null : thread), getMessages: () => s.list, getProtocol: () => protocol, updateThread: (id, x) => { if (s.gone) throw new Error("unknown thread"); return Object.assign(thread, x); }, recordDetachedUsage: () => {},
    setMessages: (id, list, opts) => { s.saves.push(opts); s.list = list; }, addMessage: (id, x) => { s.list = [...s.list, { id: `n${s.list.length}`, ...x }]; },
  };
  const orch = { updateHold: false, scoutSlot: () => ({ providerId: "claude", model: "claude-sonnet-5-6" }), quotaExcluded: () => [], runJobSeat: async (o) => { s.calls.push({ ...o, files: fs.readdirSync(o.cwd).map((f) => fs.readFileSync(path.join(o.cwd, f), "utf8")) }); return run(o, s); } };
  s.orch = orch;
  s.smart = createSmartCompact({ store, orchestrator: () => orch, getRouterState: async () => ({ providers, order: Object.keys(providers), priorities: {}, protocol }), scrub: (t) => t.replaceAll("sk-secret", "[hidden]"), busyReason: busy, tmpRoot: tmp("t"), autoMs, manualMs });
  s.go = (o = {}) => s.smart.compact("t1", { project: { id: "p1", path: root }, ...o });
  return s;
}
const codesOf = (o) => fs.readdirSync(o.cwd).map((f) => /code (\w+)\]/.exec(fs.readFileSync(path.join(o.cwd, f), "utf8"))[1]).join(" ");
const answer = (list = LIST) => async (o) => ({ ok: true, workerId: "w1", text: `CODES: ${codesOf(o)}\nPROJECT_MEMORY: ${list}` });

describe("the run before a compaction", () => {
  test("it reads what will be folded, saves the facts, then compacts with the archive required", async () => {
    const s = rig({ run: answer(), messages: chat(12).map((m, i) => (i === 3 ? { ...m, text: "key sk-secret" } : m)) });
    const r = await s.go();
    assert.equal(r.compacted, true); assert.equal(r.compactedCount, 8); assert.deepEqual(s.saves, [{ requireArchive: true }]);
    assert.equal(s.calls.length, 1); const c = s.calls[0]; assert.equal(c.readOnly, true); assert.equal(c.threadId, null); assert.equal(c.model, "claude-sonnet-5-6");
    assert.ok(c.files.join("").includes("message 7") && !c.files.join("").includes("message 8") && !c.files.join("").includes("sk-secret")); assert.ok(!fs.existsSync(c.cwd), "the folder is gone");
    assert.deepEqual(s.m.list("p1").map((e) => [e.topic, e.source, e.locked]), [["port", "sync", false]]); assert.equal(s.thread.memorySyncId, "m7"); assert.match(s.list.at(-1).text, /Project memory: saved port\./);
  });
  test("messages that were read already are not read again", async () => {
    const list = chat(12); assert.deepEqual(unsyncedMessages(list.slice(0, 8), "m5").map((m) => m.id), ["m6", "m7"]); assert.equal(unsyncedMessages(list, "gone").length, 12);
    const s = rig({ run: answer() }); s.thread.memorySyncId = "m7"; const r = await s.go(); assert.equal(s.calls.length, 0); assert.equal(r.compacted, true); assert.equal(r.sync, null);
  });
  test("the last message read is one of the four that stay: nothing is left to read, so no run starts", async () => {
    for (const id of ["m8", "m10", "m11"]) { const s = rig({ run: answer() }); s.thread.memorySyncId = id; const r = await s.go(); assert.equal(s.calls.length, 0, id); assert.equal(r.compacted, true); assert.equal(r.compactedCount, 8); assert.equal(r.sync, null); assert.equal(s.thread.memorySyncId, id); }
  });
  test("the chat is deleted during the run: the facts are saved and nothing fails", async () => {
    const s = rig({ run: async (o, x) => { const done = await answer()(o); x.gone = true; x.list = []; return done; } }); const r = await s.go();
    assert.equal(r.sync.status, "done"); assert.equal(s.m.list("p1").length, 1); assert.equal(r.compacted, false); assert.equal(s.saves.length, 0);
  });
  test("every reason to skip it still compacts, and marks nothing as read", async () => {
    const cases = [
      [{ protocol: "end_now" }, /END NOW/], [{ protocol: "wind_down" }, /WIND DOWN/], [{ memory: false }, /file storage/], [{ providers: {} }, /no low-cost/],
      [{ run: async () => ({ ok: false, error: "quota" }) }, /no answer/], [{ run: async () => ({ ok: true, text: "Sure! I saved it." }) }, /could not be read/], [{ run: async () => { throw new Error("boom"); } }, /could not be started/],
    ];
    for (const [opts, why] of cases) { const s = rig({ run: answer(), ...opts }); const r = await s.go(); assert.equal(r.compacted, true, String(why)); assert.equal(r.sync.status, "skipped"); assert.match(r.sync.reason, why); assert.equal(s.thread.memorySyncId, undefined); assert.ok(s.calls.length <= 1, "no retry"); }
    const held = rig({ run: answer() }); held.orch.updateHold = true; assert.match((await held.go()).sync.reason, /update/); assert.equal(held.calls.length, 0);
  });
  test("a run that hangs is stopped at the limit, and its late answer changes nothing", async () => {
    let end; const s = rig({ autoMs: 60, run: (o) => new Promise((ok) => { end = () => ok({ ok: true, text: `CODES: x\nPROJECT_MEMORY: ${LIST}` }); }) });
    const t0 = Date.now(); const r = await s.go(); assert.ok(Date.now() - t0 < 1500); assert.match(r.sync.reason, /too long/); assert.equal(r.compacted, true); assert.equal(s.calls[0].signal.aborted, true);
    end(); await new Promise((ok) => setTimeout(ok, 30)); assert.deepEqual(s.m.list("p1"), []);
  });
  test("a turn that was stopped meanwhile is not compacted", async () => {
    const turn = { stopped: false }; const s = rig({ run: () => new Promise(() => { turn.stopped = true; }) }); const r = await s.go({ turn }); assert.equal(r.compacted, false); assert.equal(s.saves.length, 0);
  });
  test("messages that arrive meanwhile stay unread", async () => {
    const s = rig({ run: async (o, x) => { x.list = [...x.list, { id: "new", role: "user", text: "later" }]; return answer()(o); } }); const r = await s.go();
    assert.equal(r.compactedCount, 8, "only what the run read is folded"); assert.equal(s.thread.memorySyncId, "m7");
    assert.deepEqual(s.list.slice(1, 6).map((m) => m.id), ["m8", "m9", "m10", "m11", "new"]); assert.match(s.list[0].text, /The latest 5 stay/);
  });
  test("the messages it read are gone when it ends: nothing is folded", async () => {
    const s = rig({ run: async (o, x) => { const done = await answer()(o); x.list = [{ id: "other", role: "user", text: "new start" }, ...chat(12).slice(9)]; return done; } }); const r = await s.go(); assert.equal(r.compacted, false); assert.equal(s.saves.length, 0);
  });
  test("not every file was read to the end: the facts are kept, the messages are not marked", async () => {
    const s = rig({ run: async () => ({ ok: true, text: `CODES: none\nPROJECT_MEMORY: ${LIST}` }) }); const r = await s.go(); assert.equal(r.sync.complete, false); assert.equal(s.m.list("p1").length, 1); assert.equal(s.thread.memorySyncId, undefined);
  });
  test("by hand: refused while the chat works, before the run and again after it", async () => {
    const a = rig({ run: answer(), busy: () => "This chat is still working." }); await assert.rejects(a.go({ manual: true }), (e) => e.status === 409); assert.equal(a.calls.length, 0);
    let now = null; const b = rig({ run: async (o) => { now = "This chat is still working."; return answer()(o); }, busy: () => now }); await assert.rejects(b.go({ manual: true }), (e) => e.status === 409); assert.equal(b.saves.length, 0);
    let free; const c = rig({ run: (o) => new Promise((ok) => { const codes = codesOf(o); free = () => ok({ ok: true, text: `CODES: ${codes}\nPROJECT_MEMORY: []` }); }) }); const first = c.go(); while (!free) await new Promise((ok) => setTimeout(ok, 5)); await assert.rejects(c.go(), (e) => e.status === 409); free(); assert.equal((await first).compacted, true);
  });
  test("at most 48 KB of the newest messages; the answer must be the list that was asked for", () => {
    const big = Array.from({ length: 30 }, (_, i) => ({ id: `b${i}`, role: "user", text: `${i} ${"x".repeat(4_000)}` })); const { packet, taken } = syncPacket(big);
    assert.ok(taken > 5 && taken < 30); assert.ok(packet.files.reduce((a, f) => a + Buffer.byteLength(f.text), 0) <= SYNC_INPUT_BYTES); assert.ok(packet.files.at(-1).text.includes("29 xxx")); assert.equal(syncPacket([{ role: "user", text: "x".repeat(60_000) }]).packet, null);
    assert.equal(parseSyncReply("no").ok, false); assert.equal(parseSyncReply("PROJECT_MEMORY: [oops").ok, false); assert.deepEqual(parseSyncReply("CODES: a b\nPROJECT_MEMORY:\n```json\n[]\n```"), { ok: true, json: [], codes: " a b" });
  });
});

describe("the server", () => {
  const TOKEN = "v120-memory-token";
  async function server(startRun, storage) {
    const dir = tmp("srv"); const project = tmp("proj");
    const app = await startServer({
      port: 0, dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json"), homeDir: dir, accessToken: TOKEN, startScheduler: false, ...(storage ? { storage } : {}),
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(dir, "no-telemetry", k)])), guardOptions: { launchStaggerMs: 0 },
      discover: async () => ({ clis: {}, local: {}, providers: { claude, fable: { id: "fable", runner: "claude", available: true, tier: "flagship", defaultPrio: "normal", queenOnly: true, capabilities: ["queen", "review"] } } }),
      agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }), hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null }, runners: { startRun, killAll: async () => [] },
    });
    const req = async (method, url, body) => { const r = await fetch(app.url + url, { method, headers: { "x-royalswarm-token": TOKEN, ...(body === undefined ? {} : { "content-type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }); return { status: r.status, body: await r.json() }; };
    const p = app.store.addProject({ name: "Demo", path: project });
    return { app, req, p, url: `/api/projects/${p.id}/memory` };
  }
  test("routes: add, edit, stale 409, delete; the state holds counts and never a text; the next prompt carries the facts", async () => {
    const prompts = [];
    const { app, req, p, url } = await server((o) => { prompts.push(o.prompt); return { runId: `r${prompts.length}`, promise: Promise.resolve({ ok: true, sessionId: "11111111-1111-4111-8111-111111111111", text: 'REPLY_TO_USER:\nNoted.\nPROJECT_MEMORY: [{"op":"set","topic":"style","kind":"decision","text":"Dark theme"}]\nDISPATCH_PLAN:\n[]', steps: [] }) }; });
    try {
      const a = await req("POST", url, { topic: "Port", text: "It is 4000 for sure" }); assert.equal(a.status, 200); const e = a.body.entries[0]; assert.equal(e.locked, true); assert.equal(e.topic, "port");
      assert.equal((await req("POST", url, { topic: "port", text: "x" })).status, 409); assert.equal((await req("PATCH", `${url}/${e.id}`, { text: "x" })).status, 400); assert.equal((await req("PATCH", `${url}/${e.id}`, { text: "x", ifRev: 7 })).status, 409);
      assert.equal((await req("GET", "/api/projects/none/memory")).status, 404);
      const st = await req("GET", "/api/state"); assert.deepEqual(st.body.projectMemory, { [p.id]: { count: 1, locked: 1 } }); assert.ok(!JSON.stringify(st.body).includes("4000 for sure"));
      const th = app.store.addThread({ title: "c", projectId: p.id }); const say = async (text) => { const before = app.store.getMessages(th.id).filter((m) => m.role === "queen").length; await req("POST", `/api/threads/${th.id}/message`, { text }); for (let i = 0; i < 400 && (app.store.getMessages(th.id).filter((m) => m.role === "queen").length === before || app.orchestrator?.isThreadBusy?.(th.id)); i++) await new Promise((ok) => setTimeout(ok, 15)); await new Promise((ok) => setTimeout(ok, 60)); };
      await say("Hello, use a dark theme"); const q1 = prompts.find((x) => x.includes("It is 4000 for sure")); assert.ok(q1, "the first prompt carries the locked fact"); assert.match(q1, /PROJECT_MEMORY: optional JSON list/);
      const view = await req("GET", url); assert.deepEqual(view.body.entries.map((x) => [x.topic, x.source]), [["port", "user"], ["style", "queen"]]);
      const at = prompts.length; await say("Next question please"); assert.ok(prompts[at].includes("Dark theme"), "her own change goes out once"); const at2 = prompts.length; await say("And one more thing"); assert.ok(!prompts[at2].includes("It is 4000 for sure"), "an unchanged notepad is not sent again to a resumed session");
      const c = await req("GET", `/api/threads/${th.id}/context`); assert.equal(c.body.memoryFacts, 2); assert.equal(c.body.memoryProjectId, p.id); assert.ok(c.body.memoryBytes > 0);
      const d = await req("DELETE", `${url}/${e.id}?ifRev=1`); assert.equal(d.status, 200); assert.equal(d.body.entries.length, 1); assert.equal(d.body.history[0].deleted, true);
    } finally { await app.close(); }
  });
  test("compacting by hand saves the facts first and tells how it went", async () => {
    const { app, req, p, url } = await server((o) => ({ runId: "r1", promise: Promise.resolve({ ok: true, text: `CODES: ${/You keep the notepad/.test(o.prompt) ? codesOf(o) : ""}\nPROJECT_MEMORY: ${LIST}`, steps: [] }) }));
    try {
      const th = app.store.addThread({ title: "c", projectId: p.id }); for (const m of chat(12)) app.store.addMessage(th.id, { role: m.role, text: m.text });
      const r = await req("POST", `/api/threads/${th.id}/compact`, {}); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.compacted, true); assert.deepEqual(r.body.notepad, { status: "done", reason: null, saved: 1, refused: 0 });
      assert.equal((await req("GET", url)).body.entries[0].source, "sync"); assert.equal(app.store.getCompactedArchive(th.id).length, 1);
    } finally { await app.close(); }
  });
  test("the older file storage has no project memory and says so; compacting still works", async () => {
    const { app, req, p, url } = await server(() => { throw new Error("no run expected"); }, "json");
    try {
      const r = await req("GET", url); assert.equal(r.status, 409); assert.match(r.body.error, /needs the database storage/);
      const th = app.store.addThread({ title: "c", projectId: p.id }); for (const m of chat(9)) app.store.addMessage(th.id, { role: m.role, text: m.text });
      const c = await req("POST", `/api/threads/${th.id}/compact`, {}); assert.equal(c.body.compacted, true); assert.equal(c.body.notepad.status, "skipped");
    } finally { await app.close(); }
  });
  test("restoring a database backup into the file storage asks before the facts are lost, and changes nothing until then", async () => {
    const from = tmp("from"); const { db } = openDatabase(path.join(from, "RoyalSwarm.db")); createProjectMemory(db).addByUser("p1", root, { topic: "a", text: "b" }); db.close();
    const out = path.join(tmp("out"), "a.hmdbackup"); await createEncryptedBackup({ dataDir: from, password: "test-pass-long-1", outPath: out });
    const to = tmp("to"); fs.writeFileSync(path.join(to, "state.json"), "{}"); const ask = { filePath: out, password: "test-pass-long-1", dataDir: to };
    const r = await stageEncryptedRestore(ask); assert.equal(r.staged, false); assert.equal(r.needsConfirm, "project_notepad"); assert.equal(r.facts, 1); assert.deepEqual(fs.readdirSync(to), ["state.json"]);
    assert.equal((await stageEncryptedRestore({ ...ask, acceptNotepadLoss: true })).staged, true); assert.equal((await stageEncryptedRestore({ ...ask, dataDir: tmp("empty") })).staged, true, "a new folder takes the database whole");
  });
});
