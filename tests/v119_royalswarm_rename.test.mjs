// v1.1.9: hivemind.db becomes RoyalSwarm.db as the same file, at every door and after every kind of stop (DAT-18), and both
// generations of names work together (DAT-19). Every folder here is a throwaway one in the temp folder.
import { test, describe, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { DB_BUSY_TEXT, DB_CHECK_TEXT, EXIT_DB_BUSY, EXIT_DB_CHECK, adoptLegacyDbName, forgetAdoptions, takeAdoptionNotice } from "../server/db_rename.mjs";
import { DB_FILENAME as NEW, LEGACY_DB_FILENAME as OLD, openDatabase, readFullState, writeFullState } from "../server/db_store.mjs";
import { hasQuarantinedDb, migrateStateJsonToSqlite, restoreFromLastGood, setDbAside } from "../server/db_migrate.mjs";
import { BACKUP_DENY_EXACT, analyzeBackups, classifyBackupName, isDeniedBackupName, readHygieneState, writeHygieneState } from "../server/storage_hygiene.mjs";
import { applyStagedRestore, createEncryptedBackup, stageEncryptedRestore } from "../server/backup_sync.mjs";
import { importDue, importLegacyData } from "../server/legacy_import.mjs";
import { StateStore, dataDirOverride, resolveStorageMode } from "../server/state_store.mjs";
import { bothBrandEnv, brandEnv, dropBrandEnv, windowToken } from "../server/brand_names.mjs";
import { stripAccessToken } from "../server/subprocess.mjs";
import { readBrowserUsage } from "../server/telemetry.mjs";
import { CAPTURE_ENV, windowCallsIn } from "../server/godot_capture.mjs";
import { startServer, resolveAccessToken } from "../server/index.mjs";
import * as runners from "../server/runners.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "rsds-v119-"));
const saved = { ...process.env };
const LAST_NEW = `${NEW}.last-good.bak`; const LAST_OLD = `${OLD}.last-good.bak`;
const PW = "correct horse battery";
let n = 0;
const tmp = () => { const d = path.join(TMP, `d${++n}`); fs.mkdirSync(d); return d; };
const at = (d, ...p) => path.join(d, ...p);
const has = (d, rel) => fs.existsSync(at(d, rel));
const put = (d, rel, data) => { const p = at(d, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); return p; };
const GARBAGE = "this is not a database at all ".repeat(400);
const chat = (title) => ({ projects: [{ id: "p1", name: title, path: TMP }], threads: [{ id: "t1", title, projectId: "p1" }], messages: { t1: [{ id: "m1", threadId: "t1", role: "user", text: `text of ${title}`, at: 1 }] }, workers: [], settings: {} });
const EMPTY = { projects: [], threads: [], messages: {}, workers: [], settings: {} };
/** A closed, complete database. */
const db = (file, title) => { fs.mkdirSync(path.dirname(file), { recursive: true }); const { db: x } = openDatabase(file); writeFullState(x, title ? chat(title) : EMPTY); x.close(); return file; };
/** What a killed app leaves: the last chats are only in the write-ahead log. */
const crashed = (file, title) => {
  const src = path.join(tmp(), "live.db"); const { db: x } = openDatabase(src); writeFullState(x, EMPTY); x.exec("PRAGMA wal_checkpoint(TRUNCATE)"); x.exec("PRAGMA wal_autocheckpoint = 0"); writeFullState(x, chat(title));
  for (const s of ["", "-wal"]) fs.copyFileSync(src + s, file + s);
  x.close(); assert.ok(fs.statSync(`${file}-wal`).size > 0); return file;
};
const titles = (file) => { const x = new DatabaseSync(file, { readOnly: true }); try { return readFullState(x).threads.map((t) => t.title); } finally { x.close(); } };
const messages = (file) => { const x = new DatabaseSync(file, { readOnly: true }); try { return x.prepare("SELECT COUNT(*) AS n FROM messages").get().n; } finally { x.close(); } };
const files = (d) => fs.readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(d, path.join(e.parentPath, e.name)).replaceAll("\\", "/")).sort();
const snapshot = (d) => Object.fromEntries(files(d).map((f) => [f, createHash("sha256").update(fs.readFileSync(at(d, f))).digest("hex")]));
const adopt = (d, o = {}) => adoptLegacyDbName(d, { waitMs: 300, retryMs: 50, ...o });
/** Another program: a second thread that has the file open, for good or for `ms`. */
async function holder(file, ms = 0) {
  const w = new Worker(`const { parentPort, workerData: d } = require("node:worker_threads"); const { DatabaseSync } = require("node:sqlite");
    const x = new DatabaseSync(d.file); x.exec("PRAGMA journal_mode = WAL"); x.prepare("SELECT COUNT(*) FROM sqlite_master").get(); x.exec("BEGIN"); x.prepare("SELECT COUNT(*) FROM threads").get(); parentPort.postMessage("open");
    const end = () => { x.exec("ROLLBACK"); x.close(); parentPort.close(); };
    if (d.ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, d.ms); end(); } else parentPort.once("message", end);`, { eval: true, workerData: { file, ms } });
  const exited = new Promise((r) => w.once("exit", r));
  await new Promise((r, j) => { w.once("message", r); w.once("error", j); });
  return async () => { if (!ms) w.postMessage("close"); await exited; };
}
/** Another program is quick: `act` runs once, right before the statement `sql` on the database called `name`. */
function during(t, name, sql, act) {
  const real = DatabaseSync.prototype.prepare; let done = false;
  t.mock.method(DatabaseSync.prototype, "prepare", function (q) { if (!done && sql.test(q) && path.basename(this.location() ?? "") === name) { done = true; act(); } return real.call(this, q); });
  return () => done;
}
/** One file step fails with `code` when `when(from, to)` says so. */
function failing(t, step, code, when) { const real = fs[step]; t.mock.method(fs, step, (from, to, ...rest) => { if (when(String(from), String(to))) throw Object.assign(new Error(code), { code }); return real(from, to, ...rest); }); }
const NOT_A_DB = Object.assign(new Error("file is not a database"), { code: "SQLITE_NOTADB" });
const openStore = (d, storage = "sqlite") => new StateStore({ dataDir: d, storage, swarmStatePath: at(d, "swarm.json") });
const serve = (d, o = {}) => startServer({ port: 0, dataDir: d, swarmStatePath: at(d, "swarm.json"), storageHygiene: false, workTimerOptions: false, ...o });

beforeEach(() => forgetAdoptions());
after(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe("one database under its old name", () => {
  test("it becomes RoyalSwarm.db: the same file, not a copy, nothing else in the folder", () => {
    const d = tmp(); db(at(d, OLD), "Kept"); const before = fs.statSync(at(d, OLD), { bigint: true }).ino; const lines = [];
    assert.deepEqual(adopt(d, { log: (l) => lines.push(l) }), { status: "adopted" });
    assert.deepEqual(files(d), [NEW]); assert.deepEqual(titles(at(d, NEW)), ["Kept"]); assert.equal(lines.length, 1);
    assert.equal(fs.statSync(at(d, NEW), { bigint: true }).ino, before);
    assert.deepEqual(adopt(d), { status: "none" }, "the next start has nothing to do"); assert.equal(takeAdoptionNotice(d), null);
  });
  test("chats that were only in the write-ahead log come along", () => {
    const d = tmp(); crashed(at(d, OLD), "Only in the log");
    assert.equal(adopt(d).status, "adopted"); assert.deepEqual(files(d), [NEW]); assert.deepEqual(titles(at(d, NEW)), ["Only in the log"]); assert.equal(messages(at(d, NEW)), 1);
  });
  test("nothing to do: no folder, an empty folder, only the new name", () => {
    assert.deepEqual(adopt(null), { status: "none" }); assert.deepEqual(adopt(at(TMP, "missing")), { status: "none" });
    const d = tmp(); db(at(d, NEW), "New"); const was = snapshot(d); assert.deepEqual(adopt(d), { status: "none" }); assert.deepEqual(snapshot(d), was);
  });
  test("a log that belongs to no database is set aside, never played back onto the old one", () => {
    const d = tmp(); db(at(d, OLD), "Kept"); put(d, `${NEW}-wal`, "log of a database that is gone");
    assert.equal(adopt(d).status, "adopted"); assert.deepEqual(titles(at(d, NEW)), ["Kept"]); assert.ok(files(d).some((f) => /^backups\/RoyalSwarm\.db\.stray\.\d+\.bak-wal$/.test(f)));
  });
  test("a database from a newer version stops the start before anything changes", () => {
    const d = tmp(); db(at(d, OLD), "Future"); const x = new DatabaseSync(at(d, OLD)); x.exec("UPDATE meta SET value = '99' WHERE key = 'schema_version'"); x.exec("PRAGMA journal_mode = DELETE"); x.close(); const was = snapshot(d);
    assert.throws(() => adopt(d), /schema v99, newer than this build/); assert.deepEqual(snapshot(d), was);
  });
});

describe("a stop between the two steps", () => {
  test("both names of one file, no log: the old name goes", () => {
    const d = tmp(); db(at(d, OLD), "Kept"); fs.linkSync(at(d, OLD), at(d, NEW));
    assert.equal(adopt(d).status, "finished"); assert.deepEqual(files(d), [NEW]); assert.deepEqual(titles(at(d, NEW)), ["Kept"]);
  });
  test("a log beside the old name: it is folded in first", () => {
    const d = tmp(); crashed(at(d, OLD), "Late chat"); fs.linkSync(at(d, OLD), at(d, NEW));
    assert.equal(adopt(d).status, "adopted"); assert.deepEqual(files(d), [NEW]); assert.deepEqual(titles(at(d, NEW)), ["Late chat"]);
  });
  test("a log beside the new name stays with it", () => {
    const d = tmp(); crashed(at(d, NEW), "Late chat"); fs.linkSync(at(d, NEW), at(d, OLD));
    assert.equal(adopt(d).status, "finished"); assert.ok(!has(d, OLD) && has(d, `${NEW}-wal`));
    const s = openStore(d); try { assert.deepEqual(s.state.threads.map((t) => t.title), ["Late chat"]); } finally { s.close(); }
  });
  test("a log beside each name: exit code 76, and not one byte changes", () => {
    const d = tmp(); crashed(at(d, OLD), "Which one?"); fs.linkSync(at(d, OLD), at(d, NEW)); fs.copyFileSync(at(d, `${OLD}-wal`), at(d, `${NEW}-wal`)); const was = snapshot(d);
    assert.throws(() => adopt(d), (e) => e.exitCode === EXIT_DB_CHECK && EXIT_DB_CHECK === 76 && e.message.startsWith(DB_CHECK_TEXT)); assert.deepEqual(snapshot(d), was);
  });
});

describe("a drive without hard links", () => {
  for (const code of ["EISDIR", "EPERM", "ENOTSUP"]) test(`${code}: one rename does it`, () => {
    const d = tmp(); db(at(d, OLD), "Kept"); assert.equal(adopt(d, { link: () => { throw Object.assign(new Error(code), { code }); } }).status, "adopted");
    assert.deepEqual(files(d), [NEW]); assert.deepEqual(titles(at(d, NEW)), ["Kept"]);
  });
  test("a name that is taken at the last moment is never replaced, with links or without", () => {
    for (const code of ["EEXIST", "EISDIR"]) {
      const d = tmp(); db(at(d, OLD), "Mine"); const other = db(at(tmp(), "x.db"), "Theirs"); let once = false;
      const link = (from, to) => { if (once || path.basename(to) !== NEW) return fs.linkSync(from, to); once = true; fs.copyFileSync(other, to); throw Object.assign(new Error(code), { code }); };
      const r = adopt(d, { link }); assert.equal(r.status, "kept_new", code); assert.deepEqual(titles(at(d, NEW)), ["Theirs"]);
      const kept = files(d).find((f) => f.includes(".superseded.")); assert.deepEqual(titles(at(d, kept)), ["Mine"]);
    }
  });
  test("a disk error is not taken for a busy file", () => {
    const d = tmp(); db(at(d, OLD), "Kept"); assert.throws(() => adopt(d, { link: () => { throw Object.assign(new Error("disk"), { code: "EIO" }); } }), (e) => e.code === "EIO" && !e.exitCode); assert.deepEqual(files(d), [OLD]);
  });
});

describe("another program has the database open", () => {
  test("for good: exit code 75, no second database, the chats stay", async () => {
    const d = tmp(); db(at(d, OLD), "Busy"); const release = await holder(at(d, OLD));
    try { assert.throws(() => adopt(d), (e) => e.exitCode === EXIT_DB_BUSY && EXIT_DB_BUSY === 75 && e.message.startsWith(DB_BUSY_TEXT)); assert.ok(!has(d, NEW)); } finally { await release(); }
    assert.equal(adopt(d).status, "adopted"); assert.deepEqual(titles(at(d, NEW)), ["Busy"]);
  });
  test("for a moment: it waits and goes on", async () => {
    const d = tmp(); db(at(d, OLD), "Soon free"); const release = await holder(at(d, OLD), 500);
    try { assert.equal(adopt(d, { waitMs: 10_000 }).status, "adopted"); } finally { await release(); } assert.deepEqual(titles(at(d, NEW)), ["Soon free"]);
  });
  test("beside a healthy new one: this start goes on at once, the next one looks again", async () => {
    const d = tmp(); db(at(d, OLD), "Other"); db(at(d, NEW), "Mine"); const release = await holder(at(d, OLD));
    try {
      assert.equal(adopt(d, { waitMs: 20_000 }).status, "left_for_next_start"); const t0 = performance.now(); assert.equal(adopt(d, { waitMs: 20_000 }).status, "left_for_next_start"); assert.ok(performance.now() - t0 < 200, "not asked twice");
    } finally { await release(); }
    assert.ok(has(d, OLD)); forgetAdoptions(); assert.equal(adopt(d).status, "kept_new"); assert.deepEqual(titles(at(d, NEW)), ["Mine"]);
  });
  test("beside an empty new one: the start stops, and the empty one has not moved", async () => {
    const d = tmp(); db(at(d, OLD), "Real chats"); db(at(d, NEW)); const release = await holder(at(d, OLD));
    try { assert.throws(() => adopt(d), (e) => e.exitCode === EXIT_DB_BUSY); assert.ok(has(d, NEW) && has(d, OLD) && !has(d, "backups")); } finally { await release(); }
  });
});

describe("two different databases", () => {
  test("both hold chats: RoyalSwarm.db stays, also when it is the older one; the other is kept for good, with one notice", () => {
    const d = tmp(); db(at(d, NEW), "Restored, older on purpose"); db(at(d, OLD), "Newer by the clock"); fs.utimesSync(at(d, NEW), 1000, 1000);
    const r = adopt(d); assert.equal(r.status, "kept_new"); assert.deepEqual(titles(at(d, NEW)), ["Restored, older on purpose"]); assert.ok(!has(d, OLD));
    const kept = files(d).find((f) => /^backups\/hivemind\.db\.superseded\.\d+\.bak$/.test(f)); assert.deepEqual(titles(at(d, kept)), ["Newer by the clock"]);
    assert.equal(isDeniedBackupName(path.basename(kept)), true); assert.equal(classifyBackupName(path.basename(kept)), null);
    assert.ok(r.notice.text.includes(kept) && r.notice.text.length <= 400); assert.deepEqual(takeAdoptionNotice(d), r.notice); assert.equal(takeAdoptionNotice(d), null);
  });
  test("an empty new one gives way, again and again, and never counts as a good backup", async () => {
    const d = tmp(); const now = () => 5000;
    for (const t of ["First", "Second"]) { if (has(d, NEW)) fs.rmSync(at(d, NEW)); db(at(d, OLD), t); db(at(d, NEW)); assert.equal(adopt(d, { now }).status, "adopted"); assert.deepEqual(titles(at(d, NEW)), [t]); }
    assert.deepEqual(files(at(d, "backups")), [`${NEW}.empty.5000-1.bak`, `${NEW}.empty.5000.bak`]);
    const a = await analyzeBackups(d, { now: Date.now() }); assert.ok(a.pools.db.units.length === 2 && a.pools.db.units.every((u) => u.keptBy !== "newest-valid"));
  });
  test("an empty old one goes to backups/ without a word", () => {
    const d = tmp(); db(at(d, NEW), "Mine"); db(at(d, OLD)); assert.deepEqual(adopt(d), { status: "kept_new" }); assert.deepEqual(titles(at(d, NEW)), ["Mine"]); assert.ok(files(d).some((f) => f.startsWith(`backups/${OLD}.empty.`)));
  });
});

describe("a damaged database", () => {
  test("only the old name, with a last-good copy under either name: restored as RoyalSwarm.db", () => {
    for (const good of [LAST_OLD, LAST_NEW]) {
      const d = tmp(); put(d, OLD, GARBAGE); db(at(d, "backups", good), "Safety copy"); const r = adopt(d);
      assert.equal(r.status, "recovered"); assert.deepEqual(titles(at(d, NEW)), ["Safety copy"]); assert.ok(!has(d, OLD) && has(d, `backups/${good}`)); assert.equal(fs.readFileSync(at(d, r.recovery.quarantinedDb), "utf8"), GARBAGE);
    }
  });
  test("the newest usable last-good copy counts; a damaged one falls back to the other", () => {
    const pair = (newer, older, damaged) => { const d = tmp(); put(d, OLD, GARBAGE); db(at(d, "backups", newer), "Newer"); db(at(d, "backups", older), "Older"); if (damaged) put(d, `backups/${newer}`, GARBAGE); fs.utimesSync(at(d, "backups", newer), 9000, 9000); fs.utimesSync(at(d, "backups", older), 8000, 8000); adopt(d); return titles(at(d, NEW)); };
    assert.deepEqual(pair(LAST_NEW, LAST_OLD), ["Newer"]); assert.deepEqual(pair(LAST_OLD, LAST_NEW), ["Newer"]); assert.deepEqual(pair(LAST_NEW, LAST_OLD, true), ["Older"]);
  });
  test("only the old name and no copy: the start is blocked, nothing changed, no empty database", () => {
    const d = tmp(); put(d, OLD, GARBAGE); const was = snapshot(d); assert.throws(() => adopt(d), (e) => e.code === "EDBRECOVERYBLOCKED" && e.message.includes(OLD)); assert.deepEqual(snapshot(d), was);
  });
  test("a damaged RoyalSwarm.db takes its own last-good copy before an old database from a downgrade", () => {
    const d = tmp(); put(d, NEW, GARBAGE); db(at(d, OLD), "Stale"); db(at(d, "backups", LAST_NEW), "Last good"); const r = adopt(d);
    assert.equal(r.status, "kept_new"); assert.deepEqual(titles(at(d, NEW)), ["Last good"]); assert.ok(files(d).some((f) => f.includes(".superseded."))); assert.ok(hasQuarantinedDb(d));
  });
  test("a damaged RoyalSwarm.db without a copy: the old database is used, and the user is told", () => {
    const d = tmp(); put(d, NEW, GARBAGE); db(at(d, OLD), "Older chats"); const r = adopt(d);
    assert.equal(r.status, "adopted"); assert.deepEqual(titles(at(d, NEW)), ["Older chats"]); assert.match(r.notice.text, /newest chats may be missing/); assert.ok(r.notice.text.length <= 400); assert.equal(fs.readFileSync(at(d, files(d).find((f) => f.includes(".corrupt."))), "utf8"), GARBAGE);
  });
  test("both damaged: with a copy it is restored, without one nothing changes", () => {
    const d = tmp(); put(d, NEW, GARBAGE); put(d, OLD, `${GARBAGE}2`); const was = snapshot(d); assert.throws(() => adopt(d), (e) => e.code === "EDBRECOVERYBLOCKED"); assert.deepEqual(snapshot(d), was);
    db(at(d, "backups", LAST_OLD), "Safety copy"); assert.equal(adopt(d).status, "kept_new"); assert.deepEqual(titles(at(d, NEW)), ["Safety copy"]); assert.equal(files(d).filter((f) => f.includes(".corrupt.")).length, 2);
  });
  test("a damaged old one beside a healthy new one with chats is kept, and a later restore of the new one still works", () => {
    const d = tmp(); db(at(d, NEW), "Good"); put(d, OLD, GARBAGE); const r = adopt(d); assert.equal(r.status, "kept_new"); assert.deepEqual(titles(at(d, NEW)), ["Good"]);
    const kept = files(d).find((f) => /^backups\/hivemind\.db\.superseded\.\d+\.bak$/.test(f)); assert.equal(fs.readFileSync(at(d, kept), "utf8"), GARBAGE); assert.ok(r.notice.text.includes(kept) && !has(d, OLD)); assert.equal(isDeniedBackupName(path.basename(kept)), true); assert.equal(hasQuarantinedDb(d), false);
    db(at(d, "backups", LAST_NEW), "Last good"); put(d, NEW, GARBAGE); const s = openStore(d); try { assert.deepEqual(s.state.threads.map((t) => t.title), ["Last good"]); } finally { s.close(); }
  });
  test("a restore that could not set the damaged old one aside: the next look does, under the name the restore has recorded", (t) => {
    const d = tmp(); put(d, OLD, GARBAGE); db(at(d, "backups", LAST_NEW), "Last good"); failing(t, "renameSync", "EIO", (from) => path.basename(from) === OLD);
    const r = adopt(d, { now: () => 1000 }); assert.equal(r.status, "recovered"); assert.ok(has(d, OLD) && !has(d, r.recovery.quarantinedDb)); t.mock.restoreAll();
    assert.equal(adopt(d, { now: () => 2000 }).status, "kept_new"); assert.deepEqual(titles(at(d, NEW)), ["Last good"]); assert.equal(fs.readFileSync(at(d, r.recovery.quarantinedDb), "utf8"), GARBAGE); assert.equal(readHygieneState(d).recovery.quarantinedDb, r.recovery.quarantinedDb);
  });
  test("an empty new one beside a damaged old one: the copy is restored; without a copy the start is blocked and both files stay", () => {
    const d = tmp(); db(at(d, NEW)); put(d, OLD, GARBAGE); const was = snapshot(d);
    assert.throws(() => adopt(d), (e) => e.code === "EDBRECOVERYBLOCKED" && e.message.includes(OLD)); assert.deepEqual(snapshot(d), was);
    db(at(d, "backups", LAST_OLD), "Safety copy"); const r = adopt(d); assert.equal(r.status, "recovered"); assert.deepEqual(titles(at(d, NEW)), ["Safety copy"]);
    assert.ok(!has(d, OLD) && files(d).some((f) => f.startsWith(`backups/${NEW}.empty.`))); assert.equal(fs.readFileSync(at(d, r.recovery.quarantinedDb), "utf8"), GARBAGE);
  });
  test("an empty new one goes back to its place when the swap fails", (t) => {
    const d = tmp(); db(at(d, NEW)); put(d, OLD, GARBAGE); db(at(d, "backups", LAST_OLD), "Safety copy"); failing(t, "linkSync", "EIO", (from) => from.includes(".restore-")); failing(t, "renameSync", "EIO", (from) => from.includes(".restore-"));
    assert.throws(() => adopt(d), { code: "EDBRECOVERYBLOCKED" }); assert.ok(has(d, NEW) && has(d, OLD) && !files(d).some((f) => /\.empty\.|\.restore-/.test(f))); t.mock.restoreAll();
    assert.equal(adopt(d).status, "recovered"); assert.deepEqual(titles(at(d, NEW)), ["Safety copy"]);
  });
  test("a restore of RoyalSwarm.db that was cut off is finished first; a stale old database never takes its place", () => {
    const cut = () => { const d = tmp(); put(d, `backups/${NEW}.corrupt.77.bak`, GARBAGE); db(at(d, OLD), "Stale"); writeHygieneState(d, { recovery: { restoredFromLastGood: true, restoredFromDate: "2026-01-01T00:00:00.000Z", quarantinedDb: `backups/${NEW}.corrupt.77.bak`, restoredAt: 77 } }); return d; };
    const blocked = cut(); const was = snapshot(blocked); assert.throws(() => adopt(blocked), { code: "EDBRECOVERYBLOCKED" }); assert.deepEqual(snapshot(blocked), was);
    const d = cut(); fs.copyFileSync(`${crashed(at(tmp(), "ghost.db"), "Ghost")}-wal`, at(d, `${NEW}-wal`)); db(at(d, "backups", LAST_NEW), "Last good"); assert.equal(adopt(d).status, "kept_new"); assert.deepEqual(titles(at(d, NEW)), ["Last good"]);
    assert.deepEqual(titles(at(d, files(d).find((f) => f.includes(`${OLD}.superseded.`)))), ["Stale"]); assert.equal(readHygieneState(d).recovery.quarantinedDb, `backups/${NEW}.corrupt.77.bak`);
  });
  test("a safety copy that cannot be read right now is not a bad one: nothing changes, and no stale database takes over", (t) => {
    for (const [code, want] of [["ENOSPC", { code: "ENOSPC" }], ["EMFILE", { code: "EMFILE" }], ["EACCES", { code: "EACCES" }], ["EIO", { code: "EIO" }], ["EBUSY", { exitCode: EXIT_DB_BUSY }]]) {
      const d = tmp(); put(d, NEW, GARBAGE); db(at(d, OLD), "Stale"); db(at(d, "backups", LAST_NEW), "Last good"); db(at(d, "backups", LAST_OLD), "Older copy"); fs.utimesSync(at(d, "backups", LAST_OLD), 1000, 1000); const was = snapshot(d);
      failing(t, "copyFileSync", code, (from) => path.basename(from) === LAST_NEW); assert.throws(() => adopt(d), want, code); t.mock.restoreAll(); assert.deepEqual(snapshot(d), was, code);
      assert.equal(adopt(d).status, "kept_new"); assert.deepEqual(titles(at(d, NEW)), ["Last good"], code);
    }
  });
});

describe("another program is quick", () => {
  const theirsStays = (d) => { assert.deepEqual(titles(at(d, NEW)), ["Theirs"]); assert.ok(!files(d).some((f) => /\.stray\.[\d-]+\.bak$/.test(f)), "a database is never a stray log"); assert.deepEqual(titles(at(d, files(d).find((f) => f.includes(`${OLD}.superseded.`)))), ["Mine"]); };
  test("RoyalSwarm.db and its log appear while the old one is folded: they stay where they are", (t) => {
    const d = tmp(); db(at(d, OLD), "Mine"); const ran = during(t, OLD, /wal_checkpoint/, () => crashed(at(d, NEW), "Theirs"));
    assert.equal(adopt(d, { waitMs: 5000 }).status, "kept_new"); assert.ok(ran()); theirsStays(d);
  });
  test("they appear right before a stray log is set aside: they stay too", () => {
    const d = tmp(); db(at(d, OLD), "Mine"); put(d, `${NEW}-wal`, "stray"); let once = false;
    const now = () => { if (!once) { once = true; crashed(at(d, NEW), "Theirs"); } return 1000; };
    assert.equal(adopt(d, { now, waitMs: 5000 }).status, "kept_new"); assert.ok(once); theirsStays(d);
  });
  test("only a log appears while the old one is folded: it is set aside before the new name is given", (t) => {
    const d = tmp(); db(at(d, OLD), "Mine"); const ghost = `${crashed(at(tmp(), "ghost.db"), "Ghost")}-wal`; during(t, OLD, /wal_checkpoint/, () => fs.copyFileSync(ghost, at(d, `${NEW}-wal`)));
    assert.equal(adopt(d, { waitMs: 5000 }).status, "adopted"); assert.deepEqual(titles(at(d, NEW)), ["Mine"]); assert.ok(files(d).some((f) => /\.stray\.\d+\.bak-wal$/.test(f)));
  });
  test("a stray log is never played back onto a restored copy", () => {
    const d = tmp(); put(d, OLD, GARBAGE); db(at(d, "backups", LAST_NEW), "Last good"); fs.copyFileSync(`${crashed(at(tmp(), "ghost.db"), "Ghost")}-wal`, at(d, `${NEW}-wal`)); put(d, `${NEW}-journal`, "stray journal");
    assert.equal(adopt(d).status, "recovered"); assert.deepEqual(titles(at(d, NEW)), ["Last good"]); for (const x of ["-wal", "-journal"]) assert.ok(!has(d, NEW + x) && files(d).some((f) => f.includes(`${NEW}.stray.`) && f.endsWith(x)), x);
  });
  test("the restore itself never replaces a RoyalSwarm.db, and puts a stray log back when it fails", (t) => {
    const d = tmp(); put(d, OLD, GARBAGE); db(at(d, NEW), "Theirs"); db(at(d, "backups", LAST_NEW), "Last good");
    assert.throws(() => restoreFromLastGood(d, NOT_A_DB, { sourceDbName: OLD }), { code: "EDBRECOVERYBLOCKED" }); assert.deepEqual(titles(at(d, NEW)), ["Theirs"]); assert.ok(has(d, OLD) && !files(d).some((f) => f.includes(".restore-")));
    fs.rmSync(at(d, NEW)); put(d, `${NEW}-wal`, "stray"); failing(t, "linkSync", "EIO", (from) => from.includes(".restore-")); failing(t, "renameSync", "EIO", (from) => from.includes(".restore-"));
    assert.throws(() => restoreFromLastGood(d, NOT_A_DB, { sourceDbName: OLD }), { code: "EDBRECOVERYBLOCKED" }); assert.equal(fs.readFileSync(at(d, `${NEW}-wal`), "utf8"), "stray"); assert.ok(!has(d, NEW) && !files(d).some((f) => f.includes(".restore-")));
  });
  test("taking a step back never replaces a database that came since, and never hands it a stray log", () => {
    const d = tmp(); put(d, NEW, GARBAGE); put(d, `${NEW}-wal`, "log"); const undo = setDbAside(at(d, NEW), at(d, "aside.bak")); assert.ok(!has(d, NEW)); db(at(d, NEW), "Theirs"); undo();
    assert.deepEqual(titles(at(d, NEW)), ["Theirs"]); assert.ok(has(d, "aside.bak") && has(d, "aside.bak-wal")); fs.rmSync(at(d, NEW)); setDbAside(at(d, "aside.bak"), at(d, "two.bak"), { sidecarsOnly: true }); assert.ok(has(d, "aside.bak") && has(d, "two.bak-wal") && !has(d, "two.bak"));
  });
  test("chats written into an empty database at the last moment are never filed as empty", (t) => {
    const d = tmp(); db(at(d, NEW), "Mine"); db(at(d, OLD)); const ran = during(t, OLD, /wal_checkpoint/, () => db(at(d, OLD), "Late chat"));
    const r = adopt(d, { waitMs: 5000 }); assert.ok(ran()); assert.equal(r.status, "kept_new"); assert.deepEqual(titles(at(d, NEW)), ["Mine"]); assert.ok(!files(d).some((f) => f.includes(".empty.")));
    const kept = files(d).find((f) => f.includes(`${OLD}.superseded.`)); assert.deepEqual(titles(at(d, kept)), ["Late chat"]); assert.ok(r.notice.text.includes(kept)); t.mock.restoreAll();
    const two = tmp(); db(at(two, NEW)); db(at(two, OLD), "Old chats"); during(t, NEW, /wal_checkpoint/, () => db(at(two, NEW), "Late chat"));
    assert.equal(adopt(two, { waitMs: 5000 }).status, "kept_new"); assert.deepEqual(titles(at(two, NEW)), ["Late chat"]); assert.ok(!files(two).some((f) => f.includes(".empty."))); assert.deepEqual(titles(at(two, files(two).find((f) => f.includes(`${OLD}.superseded.`)))), ["Old chats"]);
  });
  test("a busy moment that is over neither slows the start down nor gets the blame", () => {
    const fail = (code) => { throw Object.assign(new Error(code), { code }); };
    const d = tmp(); db(at(d, OLD), "Mine"); let calls = 0; let t2 = 0; let t3 = 0;
    const link = (from, to) => { calls++; if (calls === 1) fail("EBUSY"); if (calls === 2) { t2 = performance.now(); fail("EEXIST"); } t3 ||= performance.now(); return fs.linkSync(from, to); };
    assert.equal(adopt(d, { link, waitMs: 20_000, retryMs: 1500 }).status, "adopted"); assert.ok(t3 - t2 < 1500, `${t3 - t2} ms`);
    const two = tmp(); db(at(two, OLD), "Mine"); calls = 0; assert.throws(() => adopt(two, { link: () => fail(++calls === 1 ? "EBUSY" : "EEXIST"), waitMs: 600 }), (e) => e.exitCode === EXIT_DB_BUSY && /it keeps changing/.test(e.message) && !e.cause);
  });
});

describe("every door adopts it", () => {
  test("the state store, also with storage set to json, and its notice reaches Settings", () => {
    const d = tmp(); db(at(d, OLD), "Mine"); const s = openStore(d); try { assert.deepEqual(s.state.threads.map((t) => t.title), ["Mine"]); } finally { s.close(); } assert.ok(has(d, NEW) && !has(d, OLD));
    const two = tmp(); db(at(two, OLD), "Other"); db(at(two, NEW), "Mine"); openStore(two).close(); assert.equal(readHygieneState(two).notice.kind, "database-name");
    const auto = tmp(); db(at(auto, OLD), "Found"); const env = process.env.ROYALSWARM_STORAGE; delete process.env.ROYALSWARM_STORAGE;
    const a = openStore(auto, undefined); try { assert.equal(a.storage, "sqlite", "an old database still means database mode"); } finally { a.close(); if (env !== undefined) process.env.ROYALSWARM_STORAGE = env; }
  });
  test("the notice about the database stays until the user dismisses it", () => {
    const d = tmp(); const note = { kind: "database-name", text: "Two databases", at: 1 }; const other = { kind: "tripwire", text: "Cleanup stopped", at: 2 }; writeHygieneState(d, { notice: note });
    writeHygieneState(d, { notice: other, autoCleanAttachments: false }); assert.deepEqual(readHygieneState(d).notice, note); writeHygieneState(d, { lastAutoRunAt: 5 }); assert.deepEqual(readHygieneState(d).notice, note);
    writeHygieneState(d, { notice: { ...note, at: 3 } }); assert.equal(readHygieneState(d).notice.at, 3); writeHygieneState(d, { notice: null }); assert.equal(readHygieneState(d).notice, null); writeHygieneState(d, { notice: other }); assert.deepEqual(readHygieneState(d).notice, other);
  });
  test("the state.json migration never starts an empty database beside it", () => {
    const d = tmp(); db(at(d, OLD), "Mine"); put(d, "state.json", JSON.stringify({ version: 1, projects: [], threads: [{ id: "x", title: "Old json" }], messages: {} }));
    assert.equal(migrateStateJsonToSqlite(d).status, "already_migrated"); assert.deepEqual(titles(at(d, NEW)), ["Mine"]); assert.ok(!has(d, OLD));
  });
  test("a restore that waits for the start replaces the adopted database and keeps a copy of it", async () => {
    const src = tmp(); db(at(src, NEW), "From the backup"); const out = at(tmp(), "a.hmdbackup"); await createEncryptedBackup({ dataDir: src, password: PW, outPath: out });
    const d = tmp(); db(at(d, OLD), "Before"); await stageEncryptedRestore({ filePath: out, password: PW, dataDir: d }); const r = await applyStagedRestore(d); assert.equal(r.ok, true, r.error);
    assert.deepEqual(titles(at(d, NEW)), ["From the backup"]); assert.ok(!has(d, OLD)); assert.deepEqual(titles(at(d, files(d).find((f) => /pre-restore-\d+\.bak$/.test(f)))), ["Before"]);
  });
  test("the copy from the older app arrives as RoyalSwarm.db, and either name ends it", async () => {
    const root = tmp(); const legacyDir = at(root, "HivemindDesktop"); const dataDir = at(root, "RoyalSwarmDesktop"); db(at(legacyDir, OLD), "Older app"); put(legacyDir, "keystore.json", "{}"); const was = snapshot(legacyDir);
    assert.equal((await importLegacyData({ dataDir, legacyDir })).status, "imported"); assert.deepEqual(titles(at(dataDir, NEW)), ["Older app"]); assert.ok(!has(dataDir, OLD)); assert.deepEqual(snapshot(legacyDir), was);
    for (const name of [OLD, NEW]) { const used = tmp(); db(at(used, name), "x"); assert.equal(importDue(used, legacyDir), false, name); } assert.equal(importDue(tmp(), legacyDir), true);
  });
  test("a one-time copy made under the old name counts; both live names are never cleaned up", () => {
    const d = tmp(); db(at(d, OLD), "Mine"); put(d, `backups/${OLD}.repair.bak`, "made before"); const s = openStore(d);
    try { assert.equal(path.basename(s.cleanupBackupPath("repair")), `${OLD}.repair.bak`); assert.equal(path.basename(s.cleanupBackupPath("import-v9")), `${NEW}.import-v9.bak`); } finally { s.close(); }
    for (const base of [OLD, NEW]) for (const x of ["", "-wal", "-shm", "-journal", ".last-good.bak"]) assert.ok(BACKUP_DENY_EXACT.includes(base + x), base + x);
  });
});

describe("the server", () => {
  test("it starts on an old folder with every chat, and takes the token under either header name, never two different ones", async () => {
    const d = tmp(); db(at(d, OLD), "Mine"); put(d, `backups/${LAST_OLD}`, "stays"); const T = "t".repeat(40); const app = await serve(d, { accessToken: T });
    try {
      assert.deepEqual(app.store.state.threads.map((t) => t.title), ["Mine"]); assert.ok(has(d, NEW) && !has(d, OLD)); assert.equal(fs.readFileSync(at(d, "backups", LAST_OLD), "utf8"), "stays", "the old last-good copy keeps its name");
      const [N, O] = ["x-royalswarm-token", "x-hivemind-token"]; const get = async (headers, q = "") => (await fetch(`${app.url}/api/state${q}`, { headers })).status;
      for (const [headers, want, q] of [[{ [N]: T }, 200], [{ [O]: T }, 200], [{ [N]: T, [O]: T }, 200], [{ [N]: T, [O]: "x" }, 401], [{ [N]: "x", [O]: T }, 401], [{ [N]: "", [O]: T }, 401], [{ [N]: "" }, 401, `?token=${T}`], [{}, 401], [{}, 200, `?token=${T}`]]) assert.equal(await get(headers, q), want, JSON.stringify([Object.keys(headers), q]));
      for (const h of ["x-royalswarm-browser-token", "x-hivemind-browser-token", "x-hivemind-local-image-token"]) for (const p of ["/api/royal-sky/settings", "/api/v2/media/boards"]) assert.ok([401, 403].includes((await fetch(app.url + p, { method: "POST", headers: { [N]: T, [h]: "b", "content-type": "application/json" }, body: "{}" })).status), `${p} ${h}`);
      const bee = runners.mintRunBrowserEnv({ scope: "t", label: "b" }); const SECRET = `pic_${"0123456789".repeat(4)}`; const revoked = [];
      runners.configureLocalImage({ mint: () => ({ env: bothBrandEnv({ IMAGE_TOKEN: SECRET, IMAGE_URL: "http://127.0.0.1:1/x", IMAGE_CLI: "c", IMAGE_NODE: "n" }), revoke: () => revoked.push(1) }) }); const pic = runners.mintRunImageEnv({ workerId: "w" });
      for (const [env, names] of [[bee.env, ["BROWSER_TOKEN", "BROWSER_URL", "BROWSER_CLI", "BROWSER_NODE"]], [pic.env, ["IMAGE_TOKEN", "IMAGE_URL", "IMAGE_CLI", "IMAGE_NODE"]]]) { assert.equal(Object.keys(env).length, 8); for (const x of names) assert.ok(env[`ROYALSWARM_${x}`] && env[`ROYALSWARM_${x}`] === env[`HIVEMIND_${x}`], x); }
      const secret = pic.env.HIVEMIND_IMAGE_TOKEN; assert.ok(!runners.scrubSecrets(`a ${secret} b`).includes(secret)); bee.revoke(); pic.revoke(); assert.equal(revoked.length, 1); runners.configureLocalImage(null);
      const act = await fetch(`${app.url}/api/agent-browser/action`, { method: "POST", headers: { "content-type": "application/json", "x-royalswarm-browser-token": bee.env.HIVEMIND_BROWSER_TOKEN }, body: '{"action":"wait","ms":1}' }); assert.equal(act.status, 401, "a revoked token is dead under both names");
    } finally { await app.close(); }
  });
  test("an older shell starts it: its variables work and are gone at once", async () => {
    const d = tmp(); process.env.ROYALSWARM_ACCESS_TOKEN = "  "; process.env.HIVEMIND_ACCESS_TOKEN = "from-the-older-shell"; process.env.HIVEMIND_SKY_KEY = "k".repeat(43);
    const app = await serve(d); try { assert.equal(app.accessToken, "from-the-older-shell"); for (const k of ["ACCESS_TOKEN", "SKY_KEY"]) for (const p of ["ROYALSWARM_", "HIVEMIND_"]) assert.equal(process.env[p + k], undefined, p + k); } finally { await app.close(); }
  });
  test("the real program ends with exit code 76 and says why, without touching the files", { timeout: 60_000 }, async () => {
    const d = tmp(); crashed(at(d, OLD), "Which one?"); fs.linkSync(at(d, OLD), at(d, NEW)); fs.copyFileSync(at(d, `${OLD}-wal`), at(d, `${NEW}-wal`)); const was = snapshot(d);
    const child = spawn(process.execPath, [at(ROOT, "server", "index.mjs")], { env: { ...saved, PORT: "0", APPDATA: at(d, "..", "appdata"), ROYALSWARM_DATA_DIR: d, CLI_SWARM_STATE: at(d, "swarm.json") }, stdio: ["ignore", "ignore", "pipe"], windowsHide: true, timeout: 45_000 });
    let err = ""; child.stderr.on("data", (x) => { err += x; }); const code = await new Promise((r) => child.once("exit", r));
    assert.equal(code, 76, err); assert.ok(err.includes(DB_CHECK_TEXT)); const now = snapshot(d); delete now["server.lock"]; assert.deepEqual(now, was); // the lock of v1.1.10 (DAT-20) is the only new file
  });
});

describe("two generations of names (DAT-19)", () => {
  test("a variable is read under its new name first, a blank one counts as not set, both are removed together", () => {
    assert.equal(brandEnv({ ROYALSWARM_X: "new", HIVEMIND_X: "old" }, "X"), "new"); assert.equal(brandEnv({ ROYALSWARM_X: " ", HIVEMIND_X: "old" }, "X"), "old"); assert.equal(brandEnv({ HIVEMIND_X: "" }, "X"), undefined); assert.equal(brandEnv(undefined, "X"), undefined);
    assert.deepEqual(bothBrandEnv({ A: "1" }), { ROYALSWARM_A: "1", HIVEMIND_A: "1" }); assert.deepEqual(dropBrandEnv({ ROYALSWARM_A: "1", HIVEMIND_A: "1", B: "2" }, "A"), { B: "2" });
    assert.equal(resolveAccessToken({ env: { ROYALSWARM_ACCESS_TOKEN: "", HIVEMIND_ACCESS_TOKEN: "o" } }), "o"); assert.equal(resolveStorageMode(undefined, { HIVEMIND_STORAGE: "json" }, "sqlite"), "json");
    assert.equal(dataDirOverride({ HIVEMIND_DESKTOP_DATA_DIR: "o" }), "o"); assert.deepEqual(stripAccessToken({ ROYALSWARM_ACCESS_TOKEN: "a", HIVEMIND_ACCESS_TOKEN: "a", hivemind_sky_key: "a", ROYALSWARM_SKY_KEY: "a", KEEP: "k" }), { KEEP: "k" });
  });
  test("the token of a request", () => {
    const t = (headers) => windowToken({ headers }); assert.equal(t({}), null); assert.equal(t({ "x-hivemind-token": "a" }), "a"); assert.equal(t({ "x-royalswarm-token": "a", "x-hivemind-token": "a" }), "a"); assert.equal(t({ "x-royalswarm-token": "a", "x-hivemind-token": "b" }), ""); assert.equal(t({ "x-royalswarm-token": ["a"] }), "");
  });
  test("games of both generations know a capture run", () => {
    assert.deepEqual(CAPTURE_ENV, { ROYALSWARM_CAPTURE: "1", HIVEMIND_CAPTURE: "1" });
    for (const name of Object.keys(CAPTURE_ENV)) assert.deepEqual(windowCallsIn(`func a():\n\tif OS.has_environment("${name}"): return\n\tDisplayServer.window_set_mode(3)\n`), [], name);
  });
  test("the usage file: the freshest of both names wins", () => {
    const d = tmp(); const file = (name, pct, when) => put(d, name, JSON.stringify({ updated_at: when, google_gemini: { weekly_used: pct } })); const a = file("royalswarm_browser_usage.json", 10, 1797000000); const b = file("hivemind_browser_usage.json", 20, 1797000500);
    assert.equal(readBrowserUsage([a, b]).gemini.weeklyPct, 20); file("royalswarm_browser_usage.json", 30, 1797000900); assert.equal(readBrowserUsage([a, b]).gemini.weeklyPct, 30); assert.equal(readBrowserUsage([at(d, "none.json"), b]).gemini.weeklyPct, 20); assert.equal(readBrowserUsage(b).gemini.weeklyPct, 20);
  });
  test("the usage files: each seat takes its own freshest reading", () => {
    const d = tmp(); const file = (name, body) => put(d, name, JSON.stringify(body)); const T = 1797000000; const seat = (pct, when) => ({ weekly_used: pct, weekly_at: when });
    const a = file("royalswarm_browser_usage.json", { updated_at: T + 900, google_gemini: seat(30, T + 900) }); const b = file("hivemind_browser_usage.json", { updated_at: T, google_gemini: seat(20, T), google_claude: seat(40, T) });
    for (const list of [[a, b], [b, a]]) { const r = readBrowserUsage(list); assert.equal(r.gemini.weeklyPct, 30); assert.equal(r.gclaude.weeklyPct, 40, "a newer file without this seat does not drop it"); }
    file("royalswarm_browser_usage.json", { updated_at: T + 900, google_gemini: seat(30, T + 900), google_claude: seat(10, T - 500) }); assert.equal(readBrowserUsage([a, b]).gclaude.weeklyPct, 40, "the time of the seat counts, not that of the file"); assert.equal(readBrowserUsage([at(d, "none.json")]), null);
  });
  test("the empty MCP file gets its new name; an old one goes only when it is ours", () => {
    const d = tmp(); const file = runners.emptyMcpConfigPath(d); assert.equal(path.basename(file), "RoyalSwarm-mcp-none.json"); const ours = fs.readFileSync(file, "utf8"); const old = at(d, "hivemind-mcp-none.json");
    fs.rmSync(file); fs.writeFileSync(old, ours); runners.emptyMcpConfigPath(d); assert.ok(!fs.existsSync(old)); fs.rmSync(file); fs.writeFileSync(old, '{"mine":1}'); runners.emptyMcpConfigPath(d); assert.ok(fs.existsSync(old));
  });
  test("the folded sidebar group is carried over once", () => {
    const line = fs.readFileSync(at(ROOT, "web", "app.js"), "utf8").split("\n").find((l) => l.startsWith('if (lsGet("hmd_fold_royalswarm") === null')); const run = (start) => { const m = new Map(Object.entries(start)); new Function("lsGet", "lsSet", line)((k) => m.get(k) ?? null, (k, v) => m.set(k, v)); return m.get("hmd_fold_royalswarm"); };
    assert.equal(run({ hmd_fold_hivemind: "1" }), "1"); assert.equal(run({ hmd_fold_hivemind: "1", hmd_fold_royalswarm: "0" }), "0"); assert.equal(run({}), undefined);
  });
});
