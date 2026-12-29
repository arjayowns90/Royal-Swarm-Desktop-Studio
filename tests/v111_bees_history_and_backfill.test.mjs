// v1.1.1 (BEE-01): Queen Bee's own turns never take the place of a worker bee in Finished Bees, and bees whose record was
// dropped before the total existed are counted once. Temp folders only: the live data folders are never opened.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKFILL_KEY, LIVE_BEE_STATUSES, computeLifetimeDroppedBees, isQueenBee } from "../server/bees_backfill.mjs";
import { openDatabase, recordUsageEvent, writeFullState } from "../server/db_store.mjs";
import { QUEEN_HISTORY_MAX, STALE_WORKER_STATUSES, StateStore, WORKER_HISTORY_MAX, capWorkerHistory } from "../server/state_store.mjs";
import { beeSections } from "../web/bees_panel.js";

const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "rsds-v111-")));
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
let seq = 0;
const folder = (...parts) => { const d = path.join(root, `c${++seq}`, ...parts); fs.mkdirSync(d, { recursive: true }); return d; };

const T0 = 1_800_000_000_000;
const bees = (n, o = {}) => Array.from({ length: n }, (_, i) => ({ id: `w_${i}`, role: "worker", status: "done", endedAt: T0 + i, ...o }));
// Every Queen turn is newer than every bee: exactly the shape that pushed the bees out
const queens = (n, o = {}) => Array.from({ length: n }, (_, i) => ({ id: `queen_${i}`, role: "queen", threadId: "t1", status: "done", endedAt: T0 + 1_000_000 + i, ...o }));
const split = (st) => ({ q: st.workers.filter(isQueenBee), w: st.workers.filter((x) => !isQueenBee(x)) });

describe("Queen turns and worker bees have separate limits", () => {
  test("300 Queen turns + 500 bees: every bee stays, only Queen turns go, nothing is counted as dropped", () => {
    const st = { workers: [...bees(500), ...queens(300)], droppedBees: 0 };
    assert.equal(capWorkerHistory(st), 300 - QUEEN_HISTORY_MAX);
    const { q, w } = split(st);
    assert.equal(w.length, 500); assert.equal(q.length, QUEEN_HISTORY_MAX); assert.equal(st.droppedBees, 0);
    assert.equal(q[0].id, `queen_${300 - QUEEN_HISTORY_MAX}`, "the newest turns stay");
    assert.equal(capWorkerHistory(st), 0, "a second pass changes nothing");
  });
  test("300 Queen turns + 520 bees: the 20 oldest bees go and are counted", () => {
    const st = { workers: [...queens(300), ...bees(520)], droppedBees: 7 };
    capWorkerHistory(st);
    const { q, w } = split(st);
    assert.equal(w.length, WORKER_HISTORY_MAX); assert.equal(w[0].id, "w_20"); assert.equal(q.length, QUEEN_HISTORY_MAX); assert.equal(st.droppedBees, 27);
  });
  test("live bees take no place from finished ones: 500 finished + 25 queued all stay, and so with every live state", () => {
    for (const status of STALE_WORKER_STATUSES) {
      const live = Array.from({ length: 25 }, (_, i) => ({ id: `live_${i}`, role: "worker", status, startedAt: T0 })); const st = { workers: [...bees(500), ...live], droppedBees: 3 };
      assert.equal(capWorkerHistory(st), 0, status); assert.equal(st.workers.length, 525); assert.equal(st.droppedBees, 3);
      const over = { workers: [...bees(510), ...live] }; assert.equal(capWorkerHistory(over), 10); assert.equal(over.workers.filter((w) => w.status === "done").length, WORKER_HISTORY_MAX); assert.equal(over.workers[0].id, "w_10"); assert.equal(over.droppedBees, 10);
    }
  });
  test("working and waiting rows of both kinds are never dropped, however old", () => {
    const live = STALE_WORKER_STATUSES.flatMap((status) => [{ id: `live_${status}`, role: "worker", status, startedAt: 1 }, { id: `queen_live_${status}`, role: "queen", status, startedAt: 1 }]);
    const st = { workers: [...live, ...queens(300), ...bees(520)] };
    capWorkerHistory(st);
    for (const l of live) assert.ok(st.workers.includes(l), l.id);
    assert.equal(split(st).w.filter((x) => x.status === "done").length, WORKER_HISTORY_MAX, "all 500 places are for finished bees");
    assert.equal(split(st).q.filter((x) => x.status === "done").length, QUEEN_HISTORY_MAX);
    const many = { workers: queens(80, { status: "working" }) };
    assert.equal(capWorkerHistory(many), 0, "80 live Queens are over the limit and all stay");
  });
  test("the last Queen turn of a quiet chat outlives newer turns of a busy one", () => {
    const quiet = Array.from({ length: 5 }, (_, i) => ({ id: `queen_quiet${i}`, role: "queen", threadId: `quiet${i}`, status: "done", endedAt: 10 + i }));
    const st = { workers: [{ id: "queen_quiet0_old", role: "queen", threadId: "quiet0", status: "done", endedAt: 5 }, ...quiet, ...queens(300)] };
    capWorkerHistory(st);
    for (const x of quiet) assert.ok(st.workers.includes(x), x.id);
    assert.equal(st.workers.length, QUEEN_HISTORY_MAX); assert.ok(!st.workers.some((x) => x.id === "queen_quiet0_old"));
    const crowd = { workers: Array.from({ length: 100 }, (_, i) => ({ id: `queen_c${i}`, role: "queen", threadId: `c${i}`, status: "done", endedAt: i + 1 })) };
    capWorkerHistory(crowd);
    assert.equal(crowd.workers.length, QUEEN_HISTORY_MAX, "more chats than places: the newest ones"); assert.equal(crowd.workers[0].id, `queen_c${100 - QUEEN_HISTORY_MAX}`);
  });
  test("a Queen is known by her role or by her id", () => {
    for (const w of [{ role: "queen" }, { id: "queen_x" }, { id: "Queen-7" }]) assert.equal(isQueenBee(w), true, JSON.stringify(w));
    for (const w of [null, {}, { id: "w_queen_1", role: "worker" }, { id: "queenless", role: "worker" }, { id: "direct_1", role: "direct" }]) assert.equal(isQueenBee(w), false, JSON.stringify(w));
    const st = { workers: queens(70, { role: undefined }) }; capWorkerHistory(st);
    assert.equal(st.workers.length, QUEEN_HISTORY_MAX); assert.equal(st.droppedBees, undefined);
  });
  test("the store saves both limits, and all 500 bees reach the Bees panel", () => {
    const dataDir = folder("data"); const opts = { dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" };
    let s = new StateStore(opts);
    s.state.workers = [...bees(500), ...queens(300)]; s.save();
    s.upsertWorker({ id: "queen_new", role: "queen", threadId: "t1", status: "done", endedAt: T0 + 9_000_000 });
    const check = (label) => {
      const snap = s.compactSnapshot({}); const sec = beeSections(snap.workers);
      assert.equal(sec.finished.length, 500, label); assert.equal(sec.queen.id, "queen_new", label); assert.equal(snap.droppedBees, 0, label);
      assert.equal(snap.workers.length, 500 + QUEEN_HISTORY_MAX, label);
    };
    check("in memory"); s.close(); s = new StateStore(opts); check("after a restart"); s.close();
  });
});

const worker = (id, o = {}) => ({ id, role: "worker", status: "done", endedAt: T0, ...o });
const said = (id, workerId, role = "worker") => ({ id, role, text: "x", at: T0, meta: { workerId } });
/** A database file with the given rows, closed again. */
function makeDb(file, { workers = [], messages = {}, tasks = [], usage = [] } = {}) {
  const { db } = openDatabase(file);
  writeFullState(db, { workers, messages, threads: [], projects: [] });
  for (const [id, workerId, status] of tasks) db.prepare("INSERT INTO studio_tasks (id, job_id, dept_id, tier, worker_id, status, brief, updated_at) VALUES (?, 'j', 'd', 3, ?, ?, '', 1)").run(id, workerId, status);
  for (const workerId of usage) recordUsageEvent(db, { at: T0, workerId });
  db.close();
}
const listing = (dir) => fs.readdirSync(dir, { recursive: true }).map((rel) => { const st = fs.lstatSync(path.join(dir, rel)); return `${rel}:${st.isFile() ? `${st.size}:${st.mtimeMs}` : "dir"}`; }).sort();

/** One profile that uses every source. 12 different finished bees, 2 of them still listed. */
function profile() {
  const base = folder(); const dataDir = path.join(base, "RoyalSwarmDesktop"); const legacyBackupsDir = path.join(base, "HivemindDesktop", "backups", "legacy");
  for (const d of [path.join(dataDir, "backups", "legacy"), legacyBackupsDir, path.join(base, "plugin")]) fs.mkdirSync(d, { recursive: true });
  const currentWorkers = [worker("w_listed"), worker("direct_1", { role: "direct" }), worker("w_live", { status: "working" }), worker("queen_1", { role: "queen" }), worker("odd_queen", { role: "queen" })];
  makeDb(path.join(dataDir, "RoyalSwarm.db"), {
    workers: currentWorkers,
    messages: { t1: [said("m1", "w_msg"), said("m2", "w_msg"), said("m3", "w_listed"), said("m4", "w_live"), said("m5", "queen_1"), said("m6", "w_user", "user"), said("m7", null)] },
    tasks: [["k1", "w_task", "done"], ["k2", "w_task_live", "working"], ["k3", null, "queued"], ["k4", "w_msg", "failed"]],
    usage: ["w_usage", "w_task", "queen_usage", "odd_queen", "w_live", null],
  });
  makeDb(path.join(dataDir, "backups", "RoyalSwarm.db.last-good.bak"), { workers: [worker("w_dbbak"), worker("w_listed"), worker("w_dbbak_live", { status: "queued" }), worker("queen_2", { role: "queen" })], usage: ["w_usage"] });
  makeDb(path.join(legacyBackupsDir, "RoyalSwarm.db.context-v2-1.bak"), { workers: [worker("w_legacydb")], messages: { t9: [said("m1", "w_legacymsg")] } });
  fs.writeFileSync(path.join(dataDir, "backups", "legacy", "state.json.import-v2.bak"), `\uFEFF${JSON.stringify({ workers: [worker("w_json"), worker("w_json_live", { status: "starting" }), null, "x", worker("")], messages: { t: [said("a", "w_jsonmsg"), null], u: "x" } })}`);
  fs.writeFileSync(path.join(legacyBackupsDir, "state.backup.old.json"), JSON.stringify({ workers: [worker("w_json"), worker("w_failed", { status: "failed" })] }));
  const swarmStatePath = path.join(base, "plugin", "cli_swarm_state.json");
  fs.writeFileSync(swarmStatePath, JSON.stringify({ workers: [{ id: "w12-audit", status: "done" }, { id: "w12-audit", status: "done" }, { id: "w13-live", status: "working" }, { id: "queen-main", role: "queen", status: "done" }, { id: "w_listed", status: "done" }] }));
  return { base, dataDir, legacyBackupsDir, swarmStatePath, currentWorkers };
}

describe("computeLifetimeDroppedBees()", () => {
  test("every bee counts once across all sources; Queen turns and live bees do not", () => {
    const p = profile(); const { db } = openDatabase(path.join(p.dataDir, "RoyalSwarm.db"));
    try {
      const before = listing(p.base).filter((x) => !x.includes("RoyalSwarm.db-"));
      assert.deepEqual(computeLifetimeDroppedBees({ db, ...p }), { totalUnique: 12, currentlyListed: 2, missingCount: 10 });
      assert.deepEqual(computeLifetimeDroppedBees({ db, ...p }), { totalUnique: 12, currentlyListed: 2, missingCount: 10 }, "the same answer again");
      assert.deepEqual(listing(p.base).filter((x) => !x.includes("RoyalSwarm.db-")), before, "nothing was written, changed or left behind");
    } finally { db.close(); }
  });
  test("damaged, foreign and missing files are skipped, the rest still counts", () => {
    const p = profile(); const b = path.join(p.dataDir, "backups"); const skipped = [];
    fs.writeFileSync(path.join(b, "state.json.broken.bak"), "{ not json"); fs.writeFileSync(path.join(b, "RoyalSwarm.db.cut.bak"), Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(300, 7)]));
    fs.writeFileSync(path.join(b, "empty.bak"), ""); fs.writeFileSync(path.join(b, "notes.txt"), JSON.stringify({ workers: [worker("w_foreign")] })); fs.mkdirSync(path.join(b, "state.json.folder.bak"));
    const old = new DatabaseSync(path.join(b, "RoyalSwarm.db.old.bak")); old.exec("CREATE TABLE usage_events (worker_id TEXT); INSERT INTO usage_events VALUES ('w_oldschema')"); old.close(); // other tables did not exist yet
    const r = computeLifetimeDroppedBees({ db: null, ...p, onSkip: (name) => skipped.push(name) });
    assert.equal(r.totalUnique, 11, "10 without the open database, plus the bee of the old schema");
    for (const n of ["state.json.broken.bak", "RoyalSwarm.db.cut.bak"]) assert.ok(skipped.includes(n), n);
    assert.deepEqual(computeLifetimeDroppedBees({ dataDir: path.join(p.base, "nowhere"), legacyBackupsDir: null, swarmStatePath: null }), { totalUnique: 0, currentlyListed: 0, missingCount: 0 });
    assert.deepEqual(computeLifetimeDroppedBees(), { totalUnique: 0, currentlyListed: 0, missingCount: 0 });
  });
  test("a broken message row does not hide the other rows of its database", () => {
    const p = profile(); const { db } = openDatabase(path.join(p.dataDir, "RoyalSwarm.db"));
    try { db.prepare("INSERT INTO messages (thread_id, seq, id, role, text, payload) VALUES ('t1', 99, 'bad', 'worker', '', '{broken')").run(); assert.equal(computeLifetimeDroppedBees({ db, ...p }).totalUnique, 12); } finally { db.close(); }
  });
  test("links are never followed: folder, parent folder or file", (t) => {
    const p = profile(); const linked = folder("linked"); const all = { db: null, currentWorkers: [], dataDir: linked, swarmStatePath: null };
    fs.symlinkSync(path.join(p.dataDir, "backups"), path.join(linked, "backups"), "junction");
    const lb = path.join(linked, "HivemindDesktop"); fs.symlinkSync(path.join(p.base, "HivemindDesktop"), lb, "junction");
    assert.equal(computeLifetimeDroppedBees({ ...all, legacyBackupsDir: path.join(lb, "backups", "legacy") }).totalUnique, 0);
    const file = path.join(linked, "cli_swarm_state.json");
    try { fs.symlinkSync(p.swarmStatePath, file, "file"); } catch (e) { t.diagnostic(`file links need a Windows right this PC does not give (${e.code})`); return; }
    assert.equal(computeLifetimeDroppedBees({ ...all, legacyBackupsDir: null, swarmStatePath: file }).totalUnique, 0);
  });
  test("under the test runner the plugin file is read only when it is named", () => {
    const p = profile(); const home = os.homedir; const fake = folder("home"); const at = path.join(fake, ".gemini", "config"); fs.mkdirSync(at, { recursive: true });
    fs.copyFileSync(p.swarmStatePath, path.join(at, "cli_swarm_state.json"));
    const bare = { db: null, dataDir: folder("empty"), currentWorkers: [], legacyBackupsDir: null };
    os.homedir = () => fake;
    try {
      assert.equal(computeLifetimeDroppedBees(bare).totalUnique, 0);
      assert.equal(computeLifetimeDroppedBees({ ...bare, env: {} }).totalUnique, 2, "the app itself finds it");
    } finally { os.homedir = home; }
    assert.equal(computeLifetimeDroppedBees({ ...bare, swarmStatePath: p.swarmStatePath }).totalUnique, 2);
  });
  test("every status the app calls live is live here too", () => { for (const s of STALE_WORKER_STATUSES) assert.ok(LIVE_BEE_STATUSES.includes(s), s); });
});

describe("the one-time start-up step", () => {
  const start = (p, on = true, more = {}) => new StateStore({ dataDir: p.dataDir, swarmStatePath: p.swarmStatePath, storage: "sqlite", ...(on ? { beesBackfill: { legacyBackupsDir: p.legacyBackupsDir } } : {}), ...more });
  // w_live was cut off by the restart: it is a finished, listed bee from then on, so 13 in all, 3 listed, 10 missing
  test("sets the total once, saves it, and never runs again", () => {
    const p = profile(); let s = start(p);
    assert.equal(s.state.droppedBees, 10); assert.equal(s.state[BACKFILL_KEY].missingCount, 10); assert.equal(s.state[BACKFILL_KEY].currentlyListed, 3); s.close();
    fs.writeFileSync(path.join(p.dataDir, "backups", "state.json.later.bak"), JSON.stringify({ workers: [worker("w_later")] }));
    s = start(p); assert.equal(s.state.droppedBees, 10, "saved, and the marker stops a second run"); s.close();
  });
  test("never lowers or adds to a total that is already there", () => {
    for (const [had, want] of [[10, 10], [250, 250], [3, 10]]) {
      const p = profile(); let s = start(p, false); s.state.droppedBees = had; s.save(); s.close();
      s = start(p); assert.equal(s.state.droppedBees, want, `${had} before`);
      delete s.state[BACKFILL_KEY]; s.save(); s.close(); // an older version or a restored backup lost the marker
      s = start(p); assert.equal(s.state.droppedBees, want, `${had} before, run twice`); s.close();
    }
  });
  test("off under the test runner unless asked for, and off with false", () => {
    const p = profile();
    for (const more of [{}, { beesBackfill: false }]) { const s = start(p, false, more); assert.equal(s.state.droppedBees, 0); assert.equal(s.state[BACKFILL_KEY], undefined); s.close(); }
  });
  test("JSON storage counts the chats in memory too", () => {
    const dataDir = folder("json"); fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ workers: [worker("w_a")], threads: [{ id: "t", title: "x" }], messages: { t: [said("m", "w_gone")] } }));
    const s = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "none.json"), storage: "json", beesBackfill: { legacyBackupsDir: null } });
    assert.equal(s.state.droppedBees, 1); s.close?.();
  });
});
