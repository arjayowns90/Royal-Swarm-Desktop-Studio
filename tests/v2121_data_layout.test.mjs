// v2.12.1 (DAT-12): the tidy data folder. Every test works in its own temp folder; nothing here opens the real data folder.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  CACHE_FILES, ROOT_FILES, backupFile, backupsDir, cacheFile, contextDir, contextFile, findBackupFile, listBackupNames,
  migrateDataLayout, readableCacheFile,
} from "../server/data_layout.mjs";
import { DB_FILENAME, openDatabase, writeFullState } from "../server/db_store.mjs";
import { StateStore } from "../server/state_store.mjs";
import { analyzeBackups, createStorageHygiene, readHygieneState, writeHygieneState } from "../server/storage_hygiene.mjs";
import { createEncryptedBackup, restoreEncryptedBackup, decryptBackupFile, applyRestorePayload } from "../server/backup_sync.mjs";
import { createCliWatcher } from "../server/cli_watcher.mjs";
import { startServer } from "../server/index.mjs";
import { storageSummaryHtml } from "../web/storage_panel.js";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2121-layout-"));
after(() => { try { fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 5 }); } catch { /* the OS cleans temp */ } });
let n = 0;
const tmp = (tag) => { const d = path.join(ROOT, `${tag}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };
const HOUR = 3_600_000;
const PW = "correct horse battery";
const put = (d, rel, text, ageMs = 0) => {
  const p = path.join(d, ...rel.split("/"));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  if (ageMs) { const at = new Date(Date.now() - ageMs); fs.utimesSync(p, at, at); }
  return p;
};
const read = (d, rel) => fs.readFileSync(path.join(d, ...rel.split("/")), "utf8");
const has = (d, rel) => fs.existsSync(path.join(d, ...rel.split("/")));
const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
/** Every file under a folder: { "backups/legacy/x.bak": sha256 }. */
function tree(d, rel = "") {
  const out = {};
  for (const e of fs.readdirSync(path.join(d, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(out, tree(d, r)); else out[r] = sha(path.join(d, r));
  }
  return out;
}
const openStore = (d) => new StateStore({ dataDir: d, storage: "sqlite", swarmStatePath: path.join(d, "swarm.json") });
const rootFiles = (d) => fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
const dbWith = (p, title) => { const { db } = openDatabase(p); writeFullState(db, { threads: [{ id: "t1", title }], messages: { t1: [] }, projects: [], workers: [], settings: {} }); db.close(); };

/** A top level as cluttered as a real long-used one. */
function cluttered(tag) {
  const d = tmp(tag);
  const live = {
    "hivemind.db": "live database bytes", "hivemind.db-wal": "live wal", "hivemind.db-shm": "live shm", "state.json": "{\"v\":1}", "v2_migrated.marker": "2.0.0\n",
    "rules.md": "# My rules", "pc_specs.md": "# My PC", "claude_rate_limits.json": "{\"five_hour\":{}}", "fable_rate_limits.json": "{}",
    "shell-settings.json": "{}", "window_state.json": "{}", "ui_memory.json": "{}", "browser_data.json": "{}",
  };
  for (const [k, v] of Object.entries(live)) put(d, k, v);
  const backups = [
    "hivemind.db.context-v2-1.bak", "hivemind.db.context-v2-2.bak", "hivemind.db.context-v2-3.bak", "hivemind.db.bak-20260901", "hivemind.db.bak-20260902",
    "hivemind.db.bak_manual", "hivemind.db.bak.1", "hivemind.db.pre-restore-111.bak", "hivemind.db.repair.bak", "hivemind.db.queen-clean-v4.bak",
    "state.json.bak", "state.json.bak-1", "state.json.bak_2", "state.json.import-v2.bak", "state.json.import-v3.bak",
    "state.json.pre-v2-backup.bak", "state.json.2026-01-01T00-00-00-000Z.corrupt.bak", "rules.md.pre-restore-111.bak", "workflows.json.pre-restore-111.bak", "media_store.json.imported-5.bak",
    "state.backup.20260901.json", "state.backup.20260902.json",
  ];
  assert.equal(backups.filter((b) => b.includes(".bak")).length, 20);
  for (const b of backups) put(d, b, `copy ${b}`, 48 * HOUR);
  put(d, "hivemind.db.context-v2-1.bak-wal", "copy wal"); put(d, "hivemind.db.context-v2-1.bak-shm", "copy shm");
  const notes = ["hivemind_desktop_context.md", "my_sample_game_context.md"];
  for (const x of notes) put(d, x, `note ${x}`);
  for (const c of CACHE_FILES) put(d, c, `{"cache":"${c}"}`);
  put(d, "state.json.tmp-12-abcdef12", "half", 2 * HOUR); put(d, "browser_data.json.tmp-1-mxknlxug-ab12cd", "half", 30 * HOUR);
  put(d, "ui_memory.json.tmp-99-abcdef12", "being written now");
  put(d, "attachments/img_1.png", "picture"); put(d, "attachments/old.bak", "a file inside a folder is not ours to move", 99 * HOUR);
  return { d, live, backups, notes };
}

describe("v2.12.1 migrateDataLayout()", () => {
  test("a cluttered folder: every item lands in its folder, live files are untouched, the second run does nothing", () => {
    const { d, live, backups, notes } = cluttered("clutter");
    const lines = [];
    const before = fs.statSync(path.join(d, "hivemind.db"));
    const r = migrateDataLayout(d, { log: (l) => lines.push(l) });
    assert.deepEqual(r.skipped, []);
    assert.deepEqual([r.backups, r.context, r.cache, r.removedTmp], [backups.length, notes.length, CACHE_FILES.length, 2]);
    assert.equal(lines.length, 1, "one summary line");
    for (const [k, v] of Object.entries(live)) assert.equal(read(d, k), v, `${k} untouched`);
    assert.equal(fs.statSync(path.join(d, "hivemind.db")).mtimeMs, before.mtimeMs);
    for (const b of backups) assert.equal(read(d, `backups/legacy/${b}`), `copy ${b}`);
    assert.equal(read(d, "backups/legacy/hivemind.db.context-v2-1.bak-wal"), "copy wal");
    assert.equal(read(d, "backups/legacy/hivemind.db.context-v2-1.bak-shm"), "copy shm");
    for (const x of notes) assert.equal(read(d, `context/${x}`), `note ${x}`);
    for (const c of CACHE_FILES) assert.equal(read(d, `cache/${c}`), `{"cache":"${c}"}`);
    assert.deepEqual(rootFiles(d), [...Object.keys(live), "ui_memory.json.tmp-99-abcdef12"].sort(), "only live files and the temp file that is still being written");
    assert.ok(has(d, "attachments/old.bak"), "folders are never entered");
    const after1 = tree(d);
    const again = migrateDataLayout(d, { log: (l) => lines.push(l) });
    assert.deepEqual(again, { backups: 0, context: 0, cache: 0, removedTmp: 0, skipped: [] });
    assert.deepEqual(tree(d), after1);
    assert.equal(lines.length, 1, "nothing to say on a tidy folder");
  });

  test("a taken name is never overwritten; a copy and its sidecars keep one shared name", () => {
    const d = tmp("collide");
    put(d, "backups/legacy/hivemind.db.a.bak", "first"); put(d, "backups/legacy/state.backup.1.json", "first");
    put(d, "hivemind.db.a.bak", "second"); put(d, "hivemind.db.a.bak-wal", "second wal"); put(d, "state.backup.1.json", "second"); put(d, "hivemind.db.bak-7", "x"); put(d, "backups/legacy/hivemind.db.bak-7", "y");
    migrateDataLayout(d);
    assert.deepEqual(tree(d) && Object.keys(tree(d)).sort(), [
      "backups/legacy/hivemind.db.a.bak", "backups/legacy/hivemind.db.a.dup1.bak", "backups/legacy/hivemind.db.a.dup1.bak-wal",
      "backups/legacy/hivemind.db.bak-7", "backups/legacy/hivemind.db.bak-7-dup1", "backups/legacy/state.backup.1.dup1.json", "backups/legacy/state.backup.1.json",
    ]);
    assert.equal(read(d, "backups/legacy/hivemind.db.a.bak"), "first");
    assert.equal(read(d, "backups/legacy/hivemind.db.a.dup1.bak"), "second");
  });

  test("a note or cache in both places: the newer one keeps the name, the older one is kept in backups/legacy/", () => {
    const d = tmp("both");
    put(d, "context/a_context.md", "old", 5 * HOUR); put(d, "a_context.md", "new");
    put(d, "cache/usage_bars_cache.json", "new"); put(d, "usage_bars_cache.json", "old", 5 * HOUR);
    migrateDataLayout(d);
    assert.equal(read(d, "context/a_context.md"), "new"); assert.equal(read(d, "backups/legacy/a_context.md.prev.bak"), "old");
    assert.equal(read(d, "cache/usage_bars_cache.json"), "new"); assert.equal(read(d, "backups/legacy/usage_bars_cache.json.prev.bak"), "old");
    assert.deepEqual(rootFiles(d), []);
  });

  test("the rolling last-good copies go to backups/ itself (recovery still uses them)", () => {
    const d = tmp("rolling");
    put(d, "hivemind.db.last-good.bak", "db"); put(d, "state.json.last-good.bak", "state");
    migrateDataLayout(d);
    assert.equal(read(d, "backups/hivemind.db.last-good.bak"), "db"); assert.equal(read(d, "backups/state.json.last-good.bak"), "state");
  });

  test("a locked file is skipped, a locked sidecar puts its copy back, and everything else still moves", (t) => {
    const d = tmp("locked");
    put(d, "hivemind.db.a.bak", "a"); put(d, "hivemind.db.a.bak-wal", "a wal"); put(d, "hivemind.db.b.bak", "b"); put(d, "x_context.md", "x");
    const real = fs.renameSync;
    t.after(() => { fs.renameSync = real; });
    fs.renameSync = (a, b) => { if (String(a).endsWith("a.bak-wal")) throw Object.assign(new Error("locked"), { code: "EBUSY" }); return real(a, b); };
    const r = migrateDataLayout(d);
    fs.renameSync = real;
    assert.deepEqual(r.skipped, [{ name: "hivemind.db.a.bak", error: "EBUSY" }]);
    assert.deepEqual(rootFiles(d), ["hivemind.db.a.bak", "hivemind.db.a.bak-wal"]);
    assert.ok(has(d, "backups/legacy/hivemind.db.b.bak") && has(d, "context/x_context.md"));
    assert.equal(migrateDataLayout(d).backups, 1, "tried again on the next start");
    assert.deepEqual(rootFiles(d), []);
  });

  test("last-good copies travel with -wal / -shm / -journal, also when the name is taken, and only as a whole", (t) => {
    const LG = "hivemind.db.last-good.bak"; const old = (d, tag, age) => { for (const [s, v] of [["", ""], ["-wal", " wal"], ["-shm", " shm"], ["-journal", " journal"]]) put(d, LG + s, `${tag}${v}`, age); };
    const free = tmp("lg-free"); old(free, "a", 0);
    assert.equal(migrateDataLayout(free).backups, 1); assert.deepEqual(rootFiles(free), []);
    assert.deepEqual(["", "-wal", "-shm", "-journal"].map((s) => read(free, `backups/${LG}${s}`)), ["a", "a wal", "a shm", "a journal"]);
    // the incoming copy is newer: it takes the name, the other one leaves with its own sidecar and nothing is mixed
    const newer = tmp("lg-newer"); put(newer, `backups/${LG}`, "b", 5 * HOUR); put(newer, `backups/${LG}-wal`, "b wal", 5 * HOUR); put(newer, LG, "a"); put(newer, `${LG}-shm`, "a shm");
    migrateDataLayout(newer);
    assert.deepEqual(Object.keys(tree(newer)).sort(), [`backups/${LG}`, `backups/${LG}-shm`, `backups/legacy/${LG}.bak`, `backups/legacy/${LG}.bak-wal`]);
    assert.deepEqual([read(newer, `backups/${LG}`), read(newer, `backups/legacy/${LG}.bak-wal`)], ["a", "b wal"]);
    // the incoming copy is older: it goes to legacy as a whole
    const older = tmp("lg-older"); put(older, `backups/${LG}`, "b"); old(older, "a", 5 * HOUR); migrateDataLayout(older);
    assert.equal(read(older, `backups/${LG}`), "b"); assert.ok(!has(older, `backups/${LG}-wal`)); assert.equal(read(older, `backups/legacy/${LG}.bak-wal`), "a wal"); assert.deepEqual(rootFiles(older), []);
    // a sidecar that cannot be removed at the last moment: every part is back at its old place
    const locked = tmp("lg-locked"); old(locked, "a", 0); const before = tree(locked); const real = fs.unlinkSync; t.after(() => { fs.unlinkSync = real; });
    fs.unlinkSync = (p) => { if (String(p) === path.join(locked, `${LG}-wal`)) throw Object.assign(new Error("locked"), { code: "EBUSY" }); return real(p); };
    const r = migrateDataLayout(locked); fs.unlinkSync = real;
    assert.deepEqual(r.skipped, [{ name: LG, error: "EBUSY" }]); assert.deepEqual(tree(locked), before, "nothing moved, nothing lost");
    assert.equal(migrateDataLayout(locked).backups, 1); assert.deepEqual(rootFiles(locked), []);
  });

  test("a name taken at the last moment is never overwritten, and a move cut off half way is finished", (t) => {
    const d = tmp("race"); put(d, "hivemind.db.a.bak", "mine"); put(d, "a_context.md", "mine");
    const real = fs.linkSync; const copy = fs.copyFileSync; t.after(() => { fs.linkSync = real; fs.copyFileSync = copy; });
    fs.linkSync = (a, b) => { fs.writeFileSync(b, "theirs"); return real(a, b); };
    const r = migrateDataLayout(d); fs.linkSync = real;
    assert.deepEqual(r.skipped.map((x) => x.error), ["EEXIST", "EEXIST"]);
    for (const [rel, name] of [["backups/legacy", "hivemind.db.a.bak"], ["context", "a_context.md"]]) { assert.equal(read(d, `${rel}/${name}`), "theirs"); assert.equal(read(d, name), "mine"); }
    // a drive without hard links: the copy refuses a taken name too
    const c = tmp("nolink"); put(c, "hivemind.db.a.bak", "mine", 48 * HOUR); const was = fs.statSync(path.join(c, "hivemind.db.a.bak")).mtimeMs;
    fs.linkSync = () => { throw Object.assign(new Error("no links here"), { code: "EPERM" }); };
    fs.copyFileSync = (a, b, flags) => { fs.writeFileSync(b, "theirs"); return copy(a, b, flags); };
    assert.deepEqual(migrateDataLayout(c).skipped, [{ name: "hivemind.db.a.bak", error: "EEXIST" }]); assert.equal(read(c, "backups/legacy/hivemind.db.a.bak"), "theirs");
    fs.copyFileSync = copy; fs.rmSync(path.join(c, "backups"), { recursive: true }); assert.equal(migrateDataLayout(c).backups, 1); fs.linkSync = real;
    assert.ok(Math.abs(fs.statSync(path.join(c, "backups/legacy/hivemind.db.a.bak")).mtimeMs - was) < 2, "a copy keeps its age");
    // both names exist because the app was closed between the two steps
    const half = tmp("half"); put(half, "hivemind.db.b.bak", "b"); put(half, "b_context.md", "b"); fs.mkdirSync(path.join(half, "backups/legacy"), { recursive: true }); fs.mkdirSync(path.join(half, "context"));
    real(path.join(half, "hivemind.db.b.bak"), path.join(half, "backups/legacy/hivemind.db.b.bak")); real(path.join(half, "b_context.md"), path.join(half, "context/b_context.md"));
    assert.deepEqual(migrateDataLayout(half).skipped, []); assert.deepEqual(Object.keys(tree(half)).sort(), ["backups/legacy/hivemind.db.b.bak", "context/b_context.md"], "finished, no second copy");
  });

  test("a target folder that links to another place is skipped with one logged line, and nothing is written through it", (t) => {
    for (const [name, rels] of [["context", ["a_context.md"]], ["backups", ["hivemind.db.a.bak", "state.json.last-good.bak"]], ["cache", ["usage_bars_cache.json"]]]) {
      const d = tmp(`link-${name}`); const outside = tmp("outside"); put(outside, "own.txt", "not ours"); put(outside, "state.json.tmp-12-abcdef12", "not ours either", 99 * HOUR);
      for (const rel of ["a_context.md", "hivemind.db.a.bak", "state.json.last-good.bak", "usage_bars_cache.json"]) put(d, rel, rel);
      try { fs.symlinkSync(outside, path.join(d, name), "junction"); } catch (e) { t.diagnostic(`links are not available: ${e.code}`); return; }
      const was = tree(outside); const lines = []; const r = migrateDataLayout(d, { log: (l) => lines.push(l) });
      assert.deepEqual(r.skipped.map((x) => x.name).sort(), rels.sort(), name); assert.match(r.skipped[0].error, /not a real folder/);
      assert.equal(lines.length, 1); assert.match(lines[0], /left in place[\s\S]*not a real folder/);
      assert.deepEqual(tree(outside), was, `${name}: nothing written or removed on the other side`); assert.deepEqual(rootFiles(d), rels, "the rest moved");
      if (name === "backups") assert.equal(backupFile(d, "x.bak"), path.join(d, "x.bak"), "new copies stay inside the data folder");
      if (name === "cache") { assert.equal(cacheFile(d, "usage_bars_cache.json"), path.join(d, "usage_bars_cache.json")); assert.equal(readableCacheFile(d, "usage_bars_cache.json"), path.join(d, "usage_bars_cache.json")); }
    }
    const d = tmp("link-legacy"); const outside = tmp("outside"); fs.mkdirSync(path.join(d, "backups")); put(d, "hivemind.db.a.bak", "a"); put(d, "state.json.last-good.bak", "s");
    try { fs.symlinkSync(outside, path.join(d, "backups", "legacy"), "junction"); } catch { return; }
    assert.deepEqual(migrateDataLayout(d).skipped.map((x) => x.name), ["hivemind.db.a.bak"]); assert.deepEqual(tree(outside), {}); assert.ok(has(d, "backups/state.json.last-good.bak"));
    const plain = tmp("plain"); put(plain, "context", "a file with the folder's name"); put(plain, "a_context.md", "a"); assert.equal(migrateDataLayout(plain).skipped.length, 1); assert.deepEqual([read(plain, "context"), read(plain, "a_context.md")], ["a file with the folder's name", "a"]);
  });

  test("only the app's own write leftovers are removed; a person's file that merely looks like one stays", () => {
    const d = tmp("temp");
    const keep = ["personal.tmp-notes", "todo.tmp-2024-ideas", "my state.json.tmp-12-abcdef12", "state.json.tmp-notes", "state.json.tmp-12-abcdef12.txt", "novel_context.md.tmp-old", "x.bak.tmp-draft"];
    const drop = ["state.json.tmp-12-abcdef12", "fable_rate_limits.json.tmp-27456-mxknlxug", "usage_bars_cache.json.tmp-1-mxknlxug-ab12cd"];
    for (const x of [...keep, ...drop]) put(d, x, x, 500 * HOUR);
    put(d, "cache/usage_bars_cache.json.tmp-1-mxknlxug-ab12cd", "half", 2 * HOUR); put(d, "cache/personal.tmp-notes", "mine", 99 * HOUR); put(d, "backups/hivemind.db.last-good.bak.tmp-7-abcdef12", "half", 2 * HOUR);
    const r = migrateDataLayout(d);
    assert.deepEqual([r.removedTmp, r.backups, r.context, r.skipped], [drop.length + 2, 0, 0, []]);
    assert.deepEqual(rootFiles(d), [...keep].sort()); assert.ok(has(d, "cache/personal.tmp-notes"));
  });

  test("notes that come back again and again keep ONE previous copy, never a pile", () => {
    const d = tmp("again"); put(d, "context/a_context.md", "v0", 100 * HOUR);
    for (let i = 1; i <= 4; i++) { put(d, "a_context.md", `v${i}`, (50 - i) * HOUR); assert.equal(migrateDataLayout(d).context, 1); }
    put(d, "a_context.md", "late but old", 90 * HOUR); migrateDataLayout(d);
    assert.deepEqual(Object.keys(tree(d)).sort(), ["backups/legacy/a_context.md.prev.bak", "context/a_context.md"]);
    assert.deepEqual([read(d, "context/a_context.md"), read(d, "backups/legacy/a_context.md.prev.bak")], ["v4", "late but old"]);
  });

  test("missing or empty folders never throw; helpers name the right places", () => {
    assert.deepEqual(migrateDataLayout(path.join(ROOT, "nope")).skipped, []);
    assert.deepEqual(migrateDataLayout("").skipped, []);
    const d = tmp("helpers");
    assert.equal(contextFile(d, "My Sample Game"), path.join(contextDir(d), "my_sample_game_context.md"));
    assert.equal(contextFile(d, "../../hivemind_desktop_context.md"), path.join(contextDir(d), "hivemind_desktop_context.md"));
    assert.equal(path.dirname(backupFile(d, "x.bak")), backupsDir(d));
    for (const bad of ["../x.bak", "a/b.bak", "a\\b.bak", "", ".."]) assert.throws(() => backupFile(d, bad));
    assert.throws(() => cacheFile(d, "rules.md"));
    assert.equal(readableCacheFile(d, "live_sync_index.json"), cacheFile(d, "live_sync_index.json"));
    put(d, "live_sync_index.json", "{}");
    assert.equal(readableCacheFile(d, "live_sync_index.json"), path.join(d, "live_sync_index.json"), "the old place still works when a move failed");
    for (const f of ["rules.md", "pc_specs.md", "claude_rate_limits.json", "fable_rate_limits.json", "hivemind.db"]) assert.ok(ROOT_FILES.includes(f));
  });
});

describe("v2.12.1 recovery, hygiene and settings work with the new places", { timeout: 120_000 }, () => {
  test("a damaged database set aside by an older version still blocks an empty start after the tidy-up", () => {
    const d = tmp("quarantine");
    put(d, "hivemind.db.corrupt.123.bak", "damaged chats");
    migrateDataLayout(d);
    assert.deepEqual(listBackupNames(d, /corrupt/), ["backups/legacy/hivemind.db.corrupt.123.bak"]);
    assert.throws(() => openStore(d), { code: "EDBRECOVERYBLOCKED" });
    assert.ok(!has(d, DB_FILENAME), "no empty database was made");
  });

  test("a last-good copy from an older version restores a damaged database, and the damaged one goes to backups/", () => {
    const d = tmp("lastgood");
    dbWith(path.join(d, "hivemind.db.last-good.bak"), "Saved chat");
    fs.writeFileSync(path.join(d, "v2_migrated.marker"), "2.0.0\n");
    fs.writeFileSync(path.join(d, DB_FILENAME), "this is not a database at all".repeat(50));
    migrateDataLayout(d);
    const s = openStore(d);
    try {
      assert.deepEqual(s.state.threads.map((x) => x.title), ["Saved chat"]);
      assert.match(s.recovery.quarantinedDb, /^backups\/RoyalSwarm\.db\.corrupt\.\d+\.bak$/);
      assert.ok(has(d, s.recovery.quarantinedDb));
    } finally { s.close(); }
    assert.ok(!rootFiles(d).some((x) => x.includes(".bak")));
  });

  test("a one-time backup made by an older version is found and not made again", () => {
    const d = tmp("once");
    put(d, "state.json.pre-v2-backup.bak", "the original"); put(d, "state.json", JSON.stringify({ threads: [], settings: {} }));
    migrateDataLayout(d);
    openStore(d).close();
    assert.equal(findBackupFile(d, "state.json.pre-v2-backup.bak"), path.join(d, "backups", "legacy", "state.json.pre-v2-backup.bak"));
    assert.equal(read(d, "backups/legacy/state.json.pre-v2-backup.bak"), "the original");
  });

  test("backup rotation sees all three places as one pool, protects the deny-list everywhere, and sizes add up", async () => {
    const d = tmp("pool");
    dbWith(path.join(d, DB_FILENAME), "live");
    fs.mkdirSync(path.join(d, "backups", "legacy"), { recursive: true });
    for (const rel of ["hivemind.db.one.bak", "backups/hivemind.db.two.bak", "backups/legacy/hivemind.db.three.bak", "backups/legacy/hivemind.db.four.bak"]) dbWith(path.join(d, rel), rel);
    for (const s of ["-wal", "-shm"]) for (const rel of ["hivemind.db.one.bak", "backups/hivemind.db.two.bak"]) fs.rmSync(path.join(d, rel + s), { force: true });
    put(d, "backups/legacy/hivemind.db.corrupt.1.bak", "damaged"); put(d, "backups/legacy/odd.bak", "odd");
    const later = Date.now() + 60 * 24 * HOUR;
    const a = await analyzeBackups(d, { now: later });
    assert.equal(a.pools.db.units.length, 4); assert.equal(a.pools.db.keep.length, 3); assert.equal(a.pools.db.prune.length, 1);
    assert.ok(a.protected.some((x) => x.name === "backups/legacy/hivemind.db.corrupt.1.bak"));
    assert.ok(a.unmatched.some((x) => x.name === "backups/legacy/odd.bak"));
    put(d, "cache/usage_bars_cache.json", "x".repeat(2048));
    const h = createStorageHygiene({ dataDir: d, now: () => later });
    const sum = await h.summary();
    const c = sum.categories.backups;
    const onDisk = Object.keys(tree(d)).filter((r) => r.startsWith("backups/") || r === "hivemind.db.one.bak").reduce((t, r) => t + fs.statSync(path.join(d, r)).size, 0);
    assert.equal(c.bytes + c.protectedBytes + c.otherBytes, onDisk, "the backup row is what is on disk (live database not counted)");
    assert.equal(sum.categories.cache.bytes, 2048);
    const html = storageSummaryHtml(sum);
    assert.match(html, /Backups folder \(6 copies\)/); assert.match(html, /App cache/);
    const pruned = a.pools.db.prune[0].name;
    const r = await h.clean({ planId: sum.planId, categories: ["backups"] });
    assert.deepEqual(r.errors, []);
    assert.ok(!has(d, pruned)); assert.ok(has(d, "backups/legacy/hivemind.db.corrupt.1.bak") && has(d, "backups/legacy/odd.bak") && has(d, DB_FILENAME));
  });

  test("settings kept in cache files survive the move (update choice, cleanup choice)", () => {
    const d = tmp("choices");
    put(d, "cli_watcher_state.json", JSON.stringify({ version: 1, autoUpdateEnabled: true, clis: {} }));
    put(d, "storage_hygiene.json", JSON.stringify({ autoCleanBackups: true, autoCleanBackupsUserSet: true }));
    assert.equal(createCliWatcher({ dataDir: d }).autoUpdateEnabled ?? true, true);
    assert.equal(readHygieneState(d).autoCleanBackups, true, "read at the old place before the move");
    migrateDataLayout(d);
    assert.equal(readHygieneState(d).autoCleanBackups, true);
    writeHygieneState(d, { freedBytesTotal: 5 });
    assert.deepEqual(rootFiles(d), []);
    assert.equal(JSON.parse(read(d, "cache/cli_watcher_state.json")).autoUpdateEnabled, true);
  });
});

describe("v2.12.1 encrypted backups stay compatible both ways (DAT-03)", { timeout: 120_000 }, () => {
  const source = (tag, watcherRel) => {
    const d = tmp(tag);
    dbWith(path.join(d, DB_FILENAME), "Backed up chat");
    put(d, "rules.md", "# rules in the backup"); put(d, watcherRel, JSON.stringify({ version: 1, autoUpdateEnabled: true, clis: {} }));
    return d;
  };
  test("new backup: the update choice is read from cache/ and stored under its old plain key", async () => {
    const d = source("new", "cache/cli_watcher_state.json");
    const out = path.join(tmp("out"), "new.hmdbackup");
    await createEncryptedBackup({ dataDir: d, password: PW, outPath: out });
    const { bundle } = await decryptBackupFile({ filePath: out, password: PW });
    assert.ok(bundle.extras.stores["cli_watcher_state.json"], "older versions can restore it");
    assert.deepEqual(Object.keys(bundle.extras.stores).filter((k) => k.includes("/")), []);
    const dst = tmp("dst-new");
    dbWith(path.join(dst, DB_FILENAME), "Before"); put(dst, "rules.md", "# before"); put(dst, "cache/cli_watcher_state.json", "{\"before\":1}");
    const r = await restoreEncryptedBackup({ filePath: out, password: PW, dataDir: dst, now: () => 777 });
    assert.ok(r.restoredStores.includes("cli_watcher_state.json"));
    assert.equal(JSON.parse(read(dst, "cache/cli_watcher_state.json")).autoUpdateEnabled, true);
    assert.equal(read(dst, "rules.md"), "# rules in the backup");
    assert.deepEqual(r.preRestoreBackups, ["backups/RoyalSwarm.db.pre-restore-777.bak"]);
    assert.equal(read(dst, "backups/rules.md.pre-restore-777.bak"), "# before");
    assert.equal(read(dst, "backups/cli_watcher_state.json.pre-restore-777.bak"), "{\"before\":1}");
    assert.deepEqual(rootFiles(dst).filter((x) => /\.bak|cli_watcher/.test(x)), []);
  });
  test("old backup (made from a top-level layout) restores into the new layout", async () => {
    const d = source("old", "cli_watcher_state.json");
    const out = path.join(tmp("out"), "old.hmdbackup");
    await createEncryptedBackup({ dataDir: d, password: PW, outPath: out });
    const dst = tmp("dst-old");
    const r = await restoreEncryptedBackup({ filePath: out, password: PW, dataDir: dst });
    assert.ok(r.restoredStores.includes("cli_watcher_state.json"));
    assert.equal(JSON.parse(read(dst, "cache/cli_watcher_state.json")).autoUpdateEnabled, true);
    assert.ok(!has(dst, "cli_watcher_state.json"));
  });
  test("a v1 single-JSON bundle and a cache/ key are both accepted", async () => {
    for (const key of ["cli_watcher_state.json", "cache/cli_watcher_state.json"]) {
      const dst = tmp("keyed");
      const r = await applyRestorePayload({ dataDir: dst, bundle: { sourceType: "json", stateJson: JSON.stringify({ threads: [], settings: {} }), extras: { stores: { [key]: "{\"autoUpdateEnabled\":true}", "cache/models_catalog_cache.json": "{}" } } }, targetStorage: "json" });
      assert.deepEqual(r.restoredStores, ["cli_watcher_state.json"], key);
      assert.equal(read(dst, "cache/cli_watcher_state.json"), "{\"autoUpdateEnabled\":true}");
      assert.ok(!has(dst, "cache/models_catalog_cache.json"), "disposable caches are never restored");
    }
  });
});

test("the server tidies a cluttered folder on start, keeps the chats, and leaves the top level clean", { timeout: 60_000 }, async (t) => {
  const d = tmp("boot");
  put(d, "state.json", JSON.stringify({ threads: [{ id: "t1", title: "Kept chat" }], messages: { t1: [] }, projects: [], workers: [], settings: {} }));
  put(d, "state.json.bak-1", "{}"); put(d, "hivemind_desktop_context.md", "note"); put(d, "usage_bars_cache.json", "{}"); put(d, "rules.md", "# mine"); put(d, "claude_rate_limits.json", "{}");
  const app = await startServer({ dataDir: d, swarmStatePath: path.join(d, "swarm.json"), homeDir: tmp("home"), port: 0, requireAuth: true, updatePollMs: 0, startScheduler: false, storageHygiene: false, storage: "sqlite" });
  t.after(() => app.close());
  assert.ok(app.store.state.threads.some((x) => x.title === "Kept chat"));
  assert.ok(has(d, "backups/legacy/state.json.bak-1") && has(d, "context/hivemind_desktop_context.md") && has(d, "cache/usage_bars_cache.json"));
  assert.equal(read(d, "rules.md"), "# mine"); assert.ok(has(d, "claude_rate_limits.json"));
  assert.deepEqual(rootFiles(d).filter((x) => /\.bak|_context\.md$|_cache\.json$/.test(x)), []);
});
