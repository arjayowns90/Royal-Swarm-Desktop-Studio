// V2M-09: Antigravity research workers start with a user turn, so they were imported as chats. Only proof of a person
// (an annotation) makes an Antigravity log a chat now, and one careful cleanup takes the old copies out. Fully offline:
// every home, data folder, log and database is synthetic and lives in a temp folder.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as CI from "../server/chat_import.mjs";
import * as META from "../server/agy_metadata.mjs";
import { AGY_CLEAN_KEY, runAgyImportCleanup } from "../server/agy_import_cleanup.mjs";
import { LiveSync, fileKey } from "../server/live_sync.mjs";
import { StateStore } from "../server/state_store.mjs";
import { handoffPath, readHandoffIndex, writeHandoff } from "../server/handoff.mjs";
import { startServer } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rsds-v1112-"));
const openDbs = [];
const openStores = [];
after(() => {
  for (const x of [...openDbs, ...openStores]) { try { x.close(); } catch { /* closed by its test */ } }
  fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 });
});
let n = 0;
const tmp = (name) => { const d = path.join(tmpRoot, `${name}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const write = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
const newStore = (dir) => { const s = new StateStore({ dataDir: dir, swarmStatePath: path.join(dir, "shared-swarm.json"), storage: "sqlite" }); openStores.push(s); return s; };
const uuid = (kind, i) => `${kind}0000000-1111-4222-8333-${String(i).padStart(12, "0")}`;

// ==== Fixtures ====
const AUDITOR = "You are Auditor #7. Check the sample module for broken links and report each one.";
const agyDir = (home) => path.join(home, ".gemini", "antigravity");
const brain = (home) => path.join(agyDir(home), "brain");
const logOf = (home, id) => path.join(brain(home), id, ".system_generated", "logs", "transcript_full.jsonl");
const noteOf = (home, id) => path.join(agyDir(home), "annotations", `${id}.pbtxt`);
const agyRows = (text) => [
  { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-24T10:00:00Z", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` },
  { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T10:00:05Z", content: "Done." },
];
const agyLog = (home, id, text = "Make the sample grid wrap") => write(logOf(home, id), jsonl(agyRows(text)));
const note = (home, id, { archived = false, title = "Sample" } = {}) => write(noteOf(home, id), `title:"${title}"${archived ? " archived:true archival_status_timestamp:{seconds:1797002164}" : ""}  last_user_view_time:{seconds:1796986990}\n`);
/** The real table layout, in WAL mode and kept open, so new rows stay in the -wal like they do while Antigravity runs. */
function summaries(home, rows = []) {
  fs.mkdirSync(agyDir(home), { recursive: true });
  const db = new DatabaseSync(path.join(agyDir(home), "conversation_summaries.db"));
  openDbs.push(db);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id text, title text NOT NULL DEFAULT '', source text NOT NULL DEFAULT '', agent_name text NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '', nesting_depth integer NOT NULL DEFAULT 0, PRIMARY KEY (conversation_id)); PRAGMA wal_checkpoint(TRUNCATE);");
  const put = db.prepare("INSERT OR REPLACE INTO conversation_summaries (conversation_id, source, agent_name, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?, ?)");
  const add = (id, { source = "", agent = "", parent = "", depth = 0 } = {}) => put.run(id, source, agent, parent, depth);
  for (const [id, r] of rows) add(id, r);
  return { db, add };
}
const ACTIVE = [1, 2, 3, 4].map((i) => uuid("a", i));
const ARCHIVED = [1, 2, 3, 4, 5].map((i) => uuid("b", i));
const WORKERS = Array.from({ length: 77 }, (_, i) => uuid("d", i + 1));
/** 4 active chats (one with an annotation of NUL bytes), 5 archived ones, 77 research workers at depth 0. */
function census(home) {
  for (const id of ACTIVE) { agyLog(home, id); note(home, id); }
  fs.writeFileSync(noteOf(home, ACTIVE[0]), Buffer.alloc(134));
  for (const id of ARCHIVED) { agyLog(home, id); note(home, id, { archived: true }); }
  for (const id of WORKERS) agyLog(home, id, AUDITOR);
  return summaries(home, [...[...ACTIVE, ...ARCHIVED].map((id) => [id, {}]), ...WORKERS.map((id) => [id, { agent: "research" }])]);
}
const cand = (home, id) => ({ source: "antigravity", root: brain(home), file: logOf(home, id), stem: id });
const kindOf = async (home, id, o) => (await CI.classifyChat(cand(home, id), o)).kind;
const tree = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
  const f = path.join(e.parentPath, e.name);
  const st = fs.statSync(f);
  // the test's own open connection owns the -shm and locks parts of it
  return `${path.relative(dir, f)}|${st.size}|${st.mtimeMs}${f.endsWith("-shm") ? "" : `|${fs.readFileSync(f).toString("base64")}`}`;
}).sort();
const leftovers = () => fs.readdirSync(os.tmpdir()).filter((x) => x.startsWith("rsds-agy-")).sort();
/** A store as an earlier version left it: every log is a thread, workers too. */
function oldImports(store, home, ids) {
  for (const id of ids) {
    const parsed = { source: "antigravity", key: `antigravity:${id}`, title: `Chat ${id.slice(0, 1)}${id.slice(-3)}`, projectPath: null, resumeSessionId: null, messages: [{ role: "user", text: "hi", at: 1798000000000 }, { role: "assistant", text: "Done.", at: 1798000005000 }] };
    CI.importChatIntoStore(store, parsed, { save: false });
  }
  store.save();
}
const byKey = (store, id, src = "antigravity") => store.findThreadByImportedKey(`${src}:${id}`);
const clean = (store, home, o = {}) => runAgyImportCleanup({ store, homeDir: home, ...o });
const backupsOf = (dir) => { try { return fs.readdirSync(path.join(dir, "backups")).filter((f) => f.includes("agy-import-v1-")); } catch { return []; } };

const claudeFile = (home, id) => path.join(home, ".claude", "projects", "slug", `${id}.jsonl`);
/** A Claude log whose opening turn is `pad` characters long: its keys come after the text, like in the real files. */
function claudeLog(home, id, { pad = 200_000, entry = "sdk-cli", origin = "sdk", char = "x", before = [] } = {}) {
  const tail = { ...(origin ? { turnOrigin: origin } : {}), ...(entry ? { entrypoint: entry } : {}) };
  return write(claudeFile(home, id), jsonl([
    { type: "queue-operation", operation: "enqueue", sessionId: id }, ...before,
    { type: "user", isSidechain: false, sessionId: id, timestamp: "2026-12-20T10:00:00Z", message: { role: "user", content: `Review this. ${char.repeat(pad)}` }, ...tail },
    { type: "assistant", sessionId: id, timestamp: "2026-12-20T10:00:09Z", message: { role: "assistant", content: [{ type: "text", text: "Fine." }] }, ...tail },
  ]));
}
const claudeKind = async (home, id) => (await CI.classifyChat({ source: "claude", root: path.join(home, ".claude", "projects"), file: claudeFile(home, id), stem: id, size: fs.statSync(claudeFile(home, id)).size })).kind;

// ==== What counts as a chat ====
describe("V2M-09: an Antigravity log is a chat only with proof", () => {
  test("86 logs: 4 chats, 5 archived, 77 workers in the list and in the automatic import; a second run adds nothing", async () => {
    const home = tmp("census"); census(home);
    const scan = await CI.scanImportableChats({ homeDir: home, sources: ["antigravity"] });
    assert.deepEqual(scan.chats.map((c) => c.id).sort(), ACTIVE);
    assert.deepEqual(scan.hidden, { headless: 0, subagent: 77, scheduled: 0, released: 0, royalswarm: 0, archived: 5, unconfirmed: 0 });
    const store = newStore(tmp("data"));
    const roots = CI.importRootLists(home);
    const r = await CI.autoImportChats(store, {}, { roots });
    assert.deepEqual([r.imported, r.hidden], [4, 82]);
    assert.equal((await CI.autoImportChats(store, {}, { roots })).imported, 0);
    assert.equal(store.state.threads.length, 4);
    const all = await CI.scanImportableChats({ homeDir: home, sources: ["antigravity"], includeHidden: true });
    assert.equal(all.chats.filter((c) => c.kind === "archived").length, 5, "still reachable through Show hidden");
  });

  test("Live Sync takes the same 4 of 86, and nothing on the next pass", async () => {
    const home = tmp("ls-census"); fs.mkdirSync(brain(home), { recursive: true });
    const data = tmp("ls-data"); const store = newStore(data);
    store.setLiveSyncConfig({ enabled: true, sources: { claude: false, codex: false, antigravity: true } });
    const sync = new LiveSync({ store, homeDir: home, dataDir: data, watch: false, newPerPass: 200 });
    await sync.syncNow(); // seeds the empty folder, so all 86 logs are new activity
    census(home);
    assert.equal((await sync.syncNow()).imported, 4);
    assert.equal((await sync.syncNow()).imported, 0);
    assert.deepEqual(store.state.threads.map((t) => t.importedKey.split(":")[1]).sort(), ACTIVE);
    await sync.stop();
  });

  test("the words of a prompt decide nothing: a real chat that quotes the auditor prompt stays a chat", async () => {
    const home = tmp("quote"); summaries(home, [[ACTIVE[0], {}]]);
    agyLog(home, ACTIVE[0], AUDITOR); note(home, ACTIVE[0]);
    assert.equal(await kindOf(home, ACTIVE[0]), "chat");
  });

  test("the command-line source hides a log only without an annotation; an agent name or a parent always does", async () => {
    const home = tmp("rows"); const cli = { source: META.AGY_CLI_SOURCE };
    const id = (i) => uuid("e", i);
    summaries(home, [[id(1), cli], [id(2), cli], [id(3), { agent: "research" }], [id(4), { parent: id(1) }], [id(5), { depth: 1 }]]);
    for (let i = 1; i <= 5; i++) agyLog(home, id(i));
    for (const i of [1, 3]) note(home, id(i));
    assert.deepEqual(await Promise.all([1, 2, 3, 4, 5].map((i) => kindOf(home, id(i)))), ["chat", "headless", "subagent", "subagent", "subagent"]);
  });

  test("Royal-Swarm's own run is recognised although its first record is longer than the head", async () => {
    const home = tmp("own");
    agyLog(home, ACTIVE[0], `Task type: audit\n${"y\\\"é".repeat(60_000)}`); note(home, ACTIVE[0]);
    assert.ok(fs.statSync(logOf(home, ACTIVE[0])).size > 128 * 1024);
    assert.equal(await kindOf(home, ACTIVE[0]), "royalswarm");
  });

  test("no annotation: not confirmed yet, until it is written. Without any metadata a folder works as before", async () => {
    const home = tmp("late"); summaries(home); agyLog(home, ACTIVE[0]);
    assert.equal(await kindOf(home, ACTIVE[0]), "unconfirmed");
    note(home, ACTIVE[0]);
    assert.equal(await kindOf(home, ACTIVE[0]), "chat");
    const bare = tmp("bare"); agyLog(bare, ACTIVE[0]);
    assert.equal(await kindOf(bare, ACTIVE[0]), "chat");
  });

  test("a locked annotation is not a missing one, and an unreadable database never proves anything", async () => {
    const home = tmp("locked"); agyLog(home, ACTIVE[0]); agyLog(home, ACTIVE[1]);
    fs.mkdirSync(noteOf(home, ACTIVE[0]), { recursive: true }); // reading it fails with something else than "not found"
    assert.equal((await META.readAgyAnnotation(agyDir(home), ACTIVE[0])).state, "unreadable");
    assert.equal((await META.readAgyAnnotation(agyDir(home), ACTIVE[1])).state, "absent");
    assert.equal(await kindOf(home, ACTIVE[0]), "unconfirmed");
    write(path.join(agyDir(home), "conversation_summaries.db"), "not a database at all".repeat(100));
    assert.equal((await META.readAgySummaries(agyDir(home), { fresh: true })).state, "unreadable");
    assert.equal(await kindOf(home, ACTIVE[1]), "unconfirmed");
    note(home, ACTIVE[1]);
    assert.equal(await kindOf(home, ACTIVE[1]), "chat", "the annotation is enough when the database cannot be read");
  });

  test("archived:true counts as a field, never as part of a title", async () => {
    const home = tmp("title");
    note(home, ACTIVE[0], { title: 'about \\"x\\" archived:true ' });
    write(noteOf(home, ACTIVE[1]), 'title:"cut off archived:true');
    write(noteOf(home, ACTIVE[2]), 'title:"a"\narchived: true\n');
    const got = await Promise.all([0, 1, 2].map((i) => META.readAgyAnnotation(agyDir(home), ACTIVE[i])));
    assert.deepEqual(got, [{ state: "present", archived: false }, { state: "present", archived: false }, { state: "present", archived: true }]);
  });

  test("a worker row that is only in the -wal is seen; the source folder stays byte-identical and no temp copy is left", async () => {
    const home = tmp("wal"); const s = summaries(home); agyLog(home, WORKERS[0], AUDITOR);
    s.add(WORKERS[0], { agent: "research" });
    assert.ok(fs.statSync(path.join(agyDir(home), "conversation_summaries.db-wal")).size > 0);
    const before = tree(agyDir(home)); const temps = leftovers();
    assert.equal(await kindOf(home, WORKERS[0]), "subagent");
    assert.equal((await META.readAgySummaries(agyDir(home), { fresh: true })).rows.size, 1);
    assert.deepEqual(tree(agyDir(home)), before);
    assert.deepEqual(leftovers(), temps);
  });
});

// ==== Claude and Codex siblings ====
describe("V2M-09: an opening record larger than the head", () => {
  test("Claude: an SDK run is hidden, a desktop chat and a log without the field stay chats", async () => {
    const home = tmp("claude");
    claudeLog(home, uuid("c", 1));
    claudeLog(home, uuid("c", 2), { entry: "claude-desktop", origin: "human" });
    claudeLog(home, uuid("c", 3), { entry: "claude-desktop", origin: "sdk" });
    claudeLog(home, uuid("c", 4), { entry: null, origin: null });
    claudeLog(home, uuid("c", 5), { entry: null, origin: "sdk" });
    assert.deepEqual(await Promise.all([1, 2, 3, 4, 5].map((i) => claudeKind(home, uuid("c", i)))), ["headless", "chat", "chat", "chat", "headless"]);
  });

  test("Claude: the size is counted in bytes, so a non-English log just over the head is read on", async () => {
    const home = tmp("claude-bytes"); const id = uuid("c", 6);
    // the turn sits after a long first record: the head shows no turn, and has far fewer characters than bytes
    claudeLog(home, id, { pad: 10, before: [{ type: "summary", summary: "語".repeat(45_000) }] });
    assert.ok(fs.statSync(claudeFile(home, id)).size > 128 * 1024);
    assert.ok(fs.readFileSync(claudeFile(home, id), "utf8").length < 128 * 1024);
    assert.equal(await claudeKind(home, id), "headless");
    claudeLog(home, id, { pad: 10, entry: "claude-desktop", origin: "human", before: [{ type: "summary", summary: "語".repeat(45_000) }] });
    assert.equal(await claudeKind(home, id), "chat");
  });

  test("Codex: a first record over 64 KiB is read whole, and only its own fields count", async () => {
    const root = tmp("codex");
    const kind = async (name, payload) => {
      const file = write(path.join(root, `rollout-2026-12-20T10-00-00-${uuid("f", name)}.jsonl`), jsonl([{ type: "session_meta", payload: { tools: [{ schema: { source: { type: "string" } } }], base_instructions: { text: "z".repeat(90_000) }, ...payload } }, { type: "event_msg", payload: { type: "user_message", message: "hi" } }]));
      return (await CI.classifyChat({ source: "codex", root, file, stem: path.basename(file, ".jsonl"), size: fs.statSync(file).size })).kind;
    };
    assert.equal(await kind(1, { originator: "codex_exec", source: "exec" }), "headless");
    assert.equal(await kind(2, { originator: "Codex Desktop", source: { subagent: "x" } }), "subagent");
    assert.equal(await kind(3, { originator: "Codex Desktop", source: "vscode" }), "chat");
  });

  test("streamLines stops at maxBytes and yields the line it cut", async () => {
    const f = write(path.join(tmp("lines"), "a.jsonl"), "one\ntwo\nthree\n");
    const got = []; for await (const l of CI.streamLines(f, { maxBytes: 9 })) got.push(l);
    assert.deepEqual(got, ["one", "two", "t"]);
  });
});

// ==== Live Sync ====
describe("V2M-09: Live Sync follows Antigravity's metadata", () => {
  async function engine() {
    const home = tmp("sync"); fs.mkdirSync(brain(home), { recursive: true });
    const data = tmp("sync-data"); const store = newStore(data);
    store.setLiveSyncConfig({ enabled: true, sources: { claude: false, codex: false, antigravity: true } });
    const sync = new LiveSync({ store, homeDir: home, dataDir: data, watch: false });
    await sync.syncNow();
    return { home, store, sync };
  }

  test("an unconfirmed or archived log gets no fingerprint, so a late annotation or an unarchive imports it", async () => {
    const { home, store, sync } = await engine(); summaries(home);
    agyLog(home, ACTIVE[0]); agyLog(home, ACTIVE[1]); note(home, ACTIVE[1], { archived: true });
    assert.equal((await sync.syncNow()).imported, 0);
    for (const i of [0, 1]) assert.equal(sync.index.files[fileKey(logOf(home, ACTIVE[i]))], undefined);
    note(home, ACTIVE[0]); note(home, ACTIVE[1]);
    assert.equal((await sync.syncNow()).imported, 2);
    assert.equal(store.state.threads.length, 2);
    await sync.stop();
  });

  test("the archive flag is followed when it flips, and the user's own unarchive sticks", async () => {
    const { home, store, sync } = await engine();
    agyLog(home, ACTIVE[0]); note(home, ACTIVE[0]);
    await sync.syncNow();
    const t = () => byKey(store, ACTIVE[0]);
    assert.deepEqual([t().sourceArchived, Boolean(t().archived)], [false, false]);
    note(home, ACTIVE[0], { archived: true }); await sync.syncNow();
    assert.deepEqual([t().sourceArchived, t().archived], [true, true]);
    store.patchThread(t().id, { archived: false }); await sync.syncNow(); await sync.syncNow();
    assert.equal(t().archived, false, "the flag did not flip again");
    fs.rmSync(noteOf(home, ACTIVE[0])); await sync.syncNow();
    assert.equal(t().sourceArchived, true, "a missing annotation says nothing");
    await sync.stop();
  });

  test("applySourceArchived: the first sighting only stores; a pinned, renamed or continued chat keeps its place", () => {
    const store = newStore(tmp("flag")); oldImports(store, null, ACTIVE);
    const t = ACTIVE.map((id) => byKey(store, id));
    assert.equal(store.applySourceArchived(t[0].id, true), true);
    assert.equal(Boolean(t[0].archived), false);
    assert.equal(store.applySourceArchived(t[0].id, true), false);
    for (const x of t.slice(1)) store.applySourceArchived(x.id, false);
    store.patchThread(t[1].id, { pinned: true }); store.patchThread(t[2].id, { title: "Mine" }); store.addMessage(t[3].id, { role: "user", text: "more" });
    for (const x of t.slice(1)) { store.applySourceArchived(x.id, true); assert.equal(Boolean(x.archived), false); assert.equal(x.sourceArchived, true); }
  });
});

// ==== The one-time cleanup ====
describe("V2M-09: cleanup of what an earlier version imported", () => {
  const setup = ({ claude = true } = {}) => {
    const home = tmp("clean"); const s = census(home);
    const data = tmp("clean-data"); const store = newStore(data);
    oldImports(store, home, [...ACTIVE, ...ARCHIVED, ...WORKERS]);
    if (claude) {
      claudeLog(home, uuid("c", 1)); claudeLog(home, uuid("c", 2), { entry: "claude-desktop", origin: "human" });
      // a chat from before the field existed, continued by the SDK later: its opening turn is a person's
      claudeLog(home, uuid("c", 3), { before: [{ type: "user", sessionId: "x", message: { role: "user", content: "hello" } }] });
      for (const i of [1, 2, 3]) CI.importChatIntoStore(store, { source: "claude", key: `claude:${uuid("c", i)}`, title: `C${i}`, messages: [{ role: "user", text: "hi", at: 1798000000000 }] });
    }
    return { home, data, store, s };
  };

  test("86 become 4 active and 5 archived, the leaked SDK run goes, the backup holds everything, a second run does nothing", async () => {
    const { home, data, store } = setup();
    const before = JSON.stringify(store.state);
    const plan = await clean(store, home, { dryRun: true });
    assert.deepEqual([plan.status, plan.plan.remove.length, plan.plan.archive.length, plan.plan.active.length, plan.plan.unresolved.length], ["dry-run", 78, 5, 4, 0]);
    assert.equal(JSON.stringify(store.state), before, "a dry run changes nothing"); assert.deepEqual(backupsOf(data), []);
    const cli = tree(agyDir(home));
    const r = await clean(store, home);
    assert.deepEqual([r.status, r.removed, r.archived], ["done", 78, 5]);
    assert.deepEqual(tree(agyDir(home)), cli, "Antigravity's own files are never touched");
    const agy = store.state.threads.filter((t) => t.importedKey.startsWith("antigravity:"));
    assert.deepEqual(agy.filter((t) => !t.archived).map((t) => t.importedKey.slice(12)).sort(), ACTIVE);
    assert.deepEqual(agy.filter((t) => t.archived && t.sourceArchived).map((t) => t.importedKey.slice(12)).sort(), ARCHIVED);
    assert.ok(!byKey(store, uuid("c", 1), "claude") && byKey(store, uuid("c", 2), "claude") && byKey(store, uuid("c", 3), "claude"));
    const [bak] = backupsOf(data); assert.equal(r.backup, bak);
    const db = new DatabaseSync(path.join(data, "backups", bak), { readOnly: true });
    assert.equal(db.prepare("SELECT count(*) n FROM threads").get().n, 89); db.close();
    assert.equal(await clean(store, home), null); assert.equal(backupsOf(data).length, 1);
    store.close();
    const again = newStore(data);
    assert.equal(again.state[AGY_CLEAN_KEY].removed, 78); assert.equal(again.state.threads.length, 11); again.close();
  });

  test("no backup, no change and no marker", async () => {
    const { home, store } = setup({ claude: false });
    store.writeCleanupBackup = () => { throw new Error("disk full"); };
    const before = JSON.stringify(store.state);
    assert.equal((await clean(store, home)).status, "failed");
    assert.equal(JSON.stringify(store.state), before);
    store.writeCleanupBackup = () => {}; // says yes, writes nothing
    assert.equal((await clean(store, home)).status, "failed");
    assert.equal(JSON.stringify(store.state), before);
  });

  test("pinned, renamed, filed, continued, busy and already archived copies stay", async () => {
    const { home, data, store } = setup({ claude: false });
    const t = WORKERS.slice(0, 7).map((id) => byKey(store, id));
    const p = store.addProject({ name: "Sample", path: tmp("proj") });
    store.patchThread(t[0].id, { pinned: true }); store.patchThread(t[1].id, { title: "Mine" });
    store.patchThread(t[2].id, { projectId: p.id }); store.addMessage(t[3].id, { role: "user", text: "go on" });
    store.patchThread(t[4].id, { archived: true }); store.state.workers.push({ id: "w1", threadId: t[5].id, status: "working" });
    fs.rmSync(path.join(brain(home), WORKERS[6]), { recursive: true }); // its log is gone, so it could not come back
    const r = await clean(store, home);
    assert.deepEqual([r.status, r.removed], ["done", 70]);
    for (const x of t) assert.ok(store.getThread(x.id));
    assert.equal(backupsOf(data).length, 1);
  });

  test("one proof is not enough, and anything unreadable waits for the next start", async () => {
    const { home, store, s } = setup({ claude: false });
    note(home, WORKERS[0]); // annotated worker: the two signals disagree
    s.add(WORKERS[1]); // no worker row any more
    s.add(WORKERS[2], { source: META.AGY_CLI_SOURCE }); // a command-line chat is not a worker
    fs.mkdirSync(noteOf(home, WORKERS[3]), { recursive: true }); // locked annotation
    const r = await clean(store, home);
    assert.deepEqual([r.status, r.removed, r.plan.unresolved.length], ["incomplete", 73, 1]);
    for (let i = 0; i < 4; i++) assert.ok(byKey(store, WORKERS[i]));
    assert.equal(store.state[AGY_CLEAN_KEY], undefined);
    // the user takes an archived chat back out before the next start: it is not archived again
    store.patchThread(byKey(store, ARCHIVED[0]).id, { archived: false });
    fs.rmSync(noteOf(home, WORKERS[3]), { recursive: true });
    const r2 = await clean(store, home);
    assert.deepEqual([r2.status, r2.removed, r2.archived], ["done", 1, 0]);
    assert.equal(byKey(store, ARCHIVED[0]).archived, false);
  });

  test("closed halfway: the next start removes the rest behind a new backup", async () => {
    const { home, data, store } = setup({ claude: false });
    const all = store.state.threads.length;
    const r = await clean(store, home, { shouldStop: () => store.state.threads.length <= all - 20 });
    assert.deepEqual([r.status, r.removed], ["incomplete", 20]); assert.equal(store.state[AGY_CLEAN_KEY], undefined);
    await new Promise((ok) => setTimeout(ok, 5));
    assert.deepEqual(await clean(store, home).then((x) => [x.status, x.removed]), ["done", 57]);
    assert.equal(backupsOf(data).length, 2); assert.equal(store.state.threads.length, 9);
  });

  test("a failed save while archiving puts the flags back", async () => {
    const { home, store } = setup({ claude: false });
    const save = store.save; store.save = () => { throw new Error("locked"); };
    assert.equal((await clean(store, home)).status, "failed"); store.save = save;
    assert.ok(ARCHIVED.every((id) => !byKey(store, id).archived)); assert.equal(store.state.threads.length, 86);
    assert.equal((await clean(store, home)).status, "done");
  });

  test("deleteThreads: one save for the group, archived transcripts go too, and a failed save puts all of it back", async () => {
    const { store } = setup({ claude: false });
    const ids = WORKERS.slice(0, 3).map((id) => byKey(store, id).id);
    const archive = store.db.prepare("INSERT INTO compacted_archives (thread_id, compacted_at, message_count, payload) VALUES (?, 1, 0, '{}')");
    for (const id of ids) archive.run(id);
    const left = () => store.db.prepare("SELECT count(*) n FROM compacted_archives").get().n;
    const order = JSON.stringify(store.state);
    store.db.exec("CREATE TRIGGER stop BEFORE DELETE ON compacted_archives BEGIN SELECT RAISE(ABORT, 'no'); END");
    assert.throws(() => store.deleteThreads(ids)); assert.equal(JSON.stringify(store.state), order); assert.equal(left(), 3);
    store.db.exec("DROP TRIGGER stop");
    const rev = () => Number(store.db.prepare("SELECT value FROM meta WHERE key = 'revision'").get().value); const r0 = rev();
    assert.equal(store.deleteThreads(ids), 3); assert.equal(rev(), r0 + 1); assert.equal(left(), 0);
    assert.ok(ids.every((id) => !store.getThread(id) && !store.state.messages[id]));
    store.save(); assert.equal(rev(), r0 + 2, "later saves are written again");
  });

  test("deleteThreads: files and events follow the save, a failed one leaves the handoff file and tells nobody", () => {
    const { store } = setup({ claude: false }); const events = []; const emit = store.emit; store.emit = (type, data) => { if (type === "thread") events.push(data); return emit?.call(store, type, data); };
    const threads = WORKERS.slice(0, 3).map((id) => byKey(store, id)); const ids = threads.map((t) => t.id);
    const files = threads.map((t) => { writeHandoff(store, t.id); return handoffPath(store.dataDir, t); }); const texts = files.map((f) => fs.readFileSync(f, "utf8"));
    store.db.prepare("INSERT INTO compacted_archives (thread_id, compacted_at, message_count, payload) VALUES (?, 1, 0, '{}')").run(ids[2]);
    store.db.exec("CREATE TRIGGER stop BEFORE DELETE ON compacted_archives BEGIN SELECT RAISE(ABORT, 'no'); END"); events.length = 0;
    assert.throws(() => store.deleteThreads(ids));
    assert.deepEqual(files.map((f) => fs.existsSync(f) && fs.readFileSync(f, "utf8")), texts); assert.equal(readHandoffIndex(store.dataDir).length, 3);
    assert.deepEqual(events, []); assert.ok(ids.every((id) => store.getThread(id)));
    assert.throws(() => store.deleteThreads([ids[0], "thr_none"]), /unknown thread/); assert.ok(fs.existsSync(files[0])); assert.deepEqual(events, []);
    store.db.exec("DROP TRIGGER stop"); assert.equal(store.deleteThreads(ids), 3);
    assert.ok(files.every((f) => !fs.existsSync(f))); assert.equal(readHandoffIndex(store.dataDir).length, 0); assert.deepEqual(events, ids.map((id) => ({ id, deleted: true })));
  });

  test("closing the app does not wait for a cleanup that hangs in its folder", async () => {
    const { home, data, store } = setup({ claude: false }); store.close();
    const real = fs.promises.readFile; let hung = 0;
    fs.promises.readFile = (f, ...a) => (String(f).endsWith(".pbtxt") ? (hung++, new Promise(() => {})) : real(f, ...a));
    try {
      const app = await bootApp(home, data); for (let i = 0; i < 200 && !hung; i++) await new Promise((ok) => setTimeout(ok, 10)); assert.ok(hung > 0);
      const th = app.store.addThread({ title: "typed just now" }); let timer;
      const end = await Promise.race([app.close().then(() => "closed"), new Promise((ok) => { timer = setTimeout(() => ok("hangs"), 15_000); })]); clearTimeout(timer);
      assert.equal(end, "closed"); assert.ok(newStore(data).getThread(th.id));
    } finally { fs.promises.readFile = real; }
  });

  test("DAT-22: a temp folder that names no owner is never deleted, however old it is; one of an ended run goes at the start", async () => {
    const { home, data, store } = setup({ claude: false }); const dataRoot = agyDir(home); store.close(); const box = tmp("sweep"); const old = new Date(Date.now() - 5 * 3_600_000); const keep = Object.fromEntries(["TEMP", "TMP", "TMPDIR"].map((k) => [k, process.env[k]]));
    const noOwner = ["rsds-agy-old123", "hmd-blind-review-Abc123", "hmd-fresh-start-Abc123", "hmd-notepad-Abc123"]; const ended = spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid;
    for (const name of [...noOwner, `rsds-agy-${ended}-abcDEF`]) { const d = path.join(box, name); fs.mkdirSync(d); fs.writeFileSync(path.join(d, "x.md"), "x"); fs.utimesSync(d, old, old); }
    for (const k of Object.keys(keep)) process.env[k] = box;
    try {
      const fresh = await import(`../server/agy_metadata.mjs?ownerless=${Date.now()}`); await fresh.readAgySummaries(dataRoot, { fresh: true }); // the first read of a run of the app
      const app = await bootApp(home, data); try { for (let i = 0; i < 300 && fs.existsSync(path.join(box, `rsds-agy-${ended}-abcDEF`)); i++) await new Promise((ok) => setTimeout(ok, 10)); } finally { await app.close(); }
      const left = fs.readdirSync(box); for (const name of noOwner) assert.ok(left.includes(name), `${name} stays`); assert.ok(!left.includes(`rsds-agy-${ended}-abcDEF`), "its owner ended");
    } finally { for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  });

  test("nothing to clean: no file is opened, the marker is set in memory; the real home is off limits in tests", async () => {
    const store = newStore(tmp("idle"));
    assert.equal(await clean(store, os.homedir()), null); assert.equal(store.state[AGY_CLEAN_KEY], undefined);
    assert.equal(await clean(store, tmp("none")), null); assert.equal(store.state[AGY_CLEAN_KEY].removed, 0);
  });

  const bootApp = (home, data) => startServer({
      port: 0, dataDir: data, swarmStatePath: path.join(data, "shared-swarm.json"), requireAuth: false, homeDir: home, runners, liveSyncOptions: false,
      discover: async () => ({ at: Date.now(), clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, error: "none", buckets: {}, providers: {} }),
      telemetryPaths: { claudeRl: path.join(data, "n1"), fableRl: path.join(data, "n2"), codexRl: path.join(data, "n3"), codexSessions: path.join(data, "ns") },
      metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 },
      hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 32, gpuModel: "Test GPU", vramTotalGb: 16, platform: "test", detectedAt: 1 }), gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }), gpuCacheMs: 0 },
      guardOptions: { launchStaggerMs: 0 }, keystoreOptions: { protector: "aes" },
  });
  test("the app runs it after the startup imports, once, and chatImportDone stays null", async () => {
    const { home, data, store } = setup({ claude: false }); store.close(); const boot = () => bootApp(home, data);
    let app = await boot();
    try {
      assert.equal(await app.chatImportDone, null);
      const r = await app.agyCleanDone; assert.deepEqual([r.status, r.removed, r.archived], ["done", 77, 5]);
      const st = await (await fetch(`${app.url}/api/state`)).json();
      assert.equal(st.threads.filter((t) => !t.archived).length, 4);
    } finally { await app.close(); }
    app = await boot();
    try { assert.equal(await app.chatImportDone, null); assert.equal(await app.agyCleanDone, null); } finally { await app.close(); }
    assert.equal(backupsOf(data).length, 1);
  });
});
