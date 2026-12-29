// v1.0.0: one name, one version, one license and one home everywhere; the setup replaces the older app; the first start copies
// its data once, proves the copy and only then tidies the old folder; and the light on the crown of the start screen.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { PRODUCT_NAME, aboutInfo } from "../server/about.mjs";
import { clientMetadataUrl } from "../server/mcp_oauth.mjs";
import { DEFAULT_REPO } from "../server/updater.mjs";
import { IMPORT_MARKER, IMPORT_STAGE, importDue, importLegacyData } from "../server/legacy_import.mjs";
import { cleanUpLegacyData } from "../server/legacy_cleanup.mjs";
import { DB_FILENAME, LEGACY_DB_FILENAME } from "../server/db_store.mjs";
import { installCandidates } from "../server/local_image.mjs";
import { LEGACY_BRIDGE_DOMAIN, RELEASE_DOMAIN, verifyReleaseSignature } from "../server/update_signing.mjs";
import { commitLeaks, fileLeaks, personalLeaks, personalPatterns, releaseEnv, remapFlags } from "../scripts/build_release.mjs";
import { buildHarness, findNsis } from "./nsis_harness.mjs";
import { StateStore, dataDirOverride, defaultDataDir, legacyDataDir } from "../server/state_store.mjs";
import { startServer } from "../server/index.mjs";

const ROOT = path.join(import.meta.dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const NAME = "Royal-Swarm Desktop Studio";
const REPO = "arjayowns90/Royal-Swarm-Desktop-Studio";
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version; // every release after 1.0.0 keeps these checks
const LICENSE = "GPL-3.0-only";
const CLIENT_ID = "https://arjayowns90.github.io/Royal-Swarm-Desktop-Studio/oauth/higgsfield-client-metadata.json";

const made = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "rsds-v100-")); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }); });
const put = (root, rel, text) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
/** Every file and folder below `dir` with its bytes and its time. */
const snapshot = (dir) => fs.readdirSync(dir, { recursive: true }).map(String).sort().map((rel) => {
  const st = fs.statSync(path.join(dir, rel));
  return st.isDirectory() ? `${rel}/` : `${rel} ${st.mtimeMs} ${createHash("sha256").update(fs.readFileSync(path.join(dir, rel))).digest("hex")}`;
});

/** A used data folder of the older app, with a real database, next to where the new one will be. */
function oldApp() {
  const root = tmp();
  const legacyDir = path.join(root, "HivemindDesktop");
  const dataDir = path.join(root, "RoyalSwarmDesktop");
  fs.mkdirSync(legacyDir);
  const store = new StateStore({ dataDir: legacyDir, swarmStatePath: path.join(root, "s.json"), storage: "sqlite" });
  const project = store.addProject({ name: "Atlas", path: root });
  const thread = store.addThread({ title: "An old chat", projectId: project.id });
  store.addMessage(thread.id, { role: "user", text: "hello from the older app" });
  store.close();
  for (const s of ["", "-wal", "-shm"]) if (fs.existsSync(path.join(legacyDir, DB_FILENAME + s))) fs.renameSync(path.join(legacyDir, DB_FILENAME + s), path.join(legacyDir, LEGACY_DB_FILENAME + s)); // the older app's name for it
  put(legacyDir, "context/atlas_context.md", "# Atlas\nnotes");
  put(legacyDir, "keystore.json", '{"v":1,"keys":{"openai":"c2VhbGVk"}}');
  put(legacyDir, "desktop_settings.json", '{"startWithWindows":true}');
  put(legacyDir, "installer_preset.json", '{"clis":["claude"]}');
  put(legacyDir, "attachments/a.png", "picture");
  put(legacyDir, "browser-profile-native/Default/Network/Cookies", "sign-ins");
  put(legacyDir, "browser-profile-native/Default/Cache/data_0", "rebuilt");
  put(legacyDir, "worktrees/atlas/bee-1/big.bin", "a project copy");
  put(legacyDir, "server.log", "log");
  return { root, legacyDir, dataDir, threadId: thread.id };
}
const chats = (dir) => {
  const db = new DatabaseSync([DB_FILENAME, LEGACY_DB_FILENAME].map((n) => path.join(dir, n)).find((f) => fs.existsSync(f)), { readOnly: true });
  try { return JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => db.prepare(`SELECT * FROM "${t.name}"`).all())); } finally { db.close(); }
};

describe("v1.0.0: one brand", () => {
  test("version, license and product name agree in every manifest", () => {
    const pkg = JSON.parse(read("package.json"));
    const conf = JSON.parse(read("src-tauri/tauri.conf.json"));
    const cargo = read("src-tauri/Cargo.toml");
    assert.deepEqual([pkg.version, conf.version, /^version = "([^"]+)"/m.exec(cargo)[1], aboutInfo({ pkg }).version], [VERSION, VERSION, VERSION, VERSION]);
    assert.deepEqual([pkg.license, /^license = "([^"]+)"/m.exec(cargo)[1]], [LICENSE, LICENSE]);
    assert.deepEqual([pkg.name, /^name = "([^"]+)"/m.exec(cargo)[1]], ["royal-swarm-desktop-studio", "royal-swarm-desktop-studio"]);
    assert.deepEqual([conf.productName, PRODUCT_NAME, conf.identifier], [NAME, NAME, "com.arjayowns90.royalswarm.desktop"]);
    assert.ok(read("README.md").includes(`**Version ${VERSION} (RSDS)**`));
    const releases = read("CHANGELOG.md").match(/^## .*$/gm); assert.deepEqual([releases[0], releases.at(-1)], [`## v${VERSION}`, "## v1.0.0"]);
  });
  test("LICENSE is the notice plus the complete GPLv3 text", () => {
    const text = read("LICENSE").replace(/\r\n/g, "\n");
    for (const line of [`${NAME} (RSDS)`, "Copyright (c) 2026 Rob (arjayowns90). All rights reserved.", "Royal-Swarm Desktop Studio™ and RSDS™ are trademarks of Rob (arjayowns90)."]) assert.ok(text.includes(line), line);
    const gpl = text.slice(text.indexOf("                    GNU GENERAL PUBLIC LICENSE\n"));
    assert.equal(createHash("sha256").update(gpl).digest("hex"), "3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986"); // the file on gnu.org
  });
  test("updates, sign-in metadata and links point at the one repository", () => {
    assert.equal(DEFAULT_REPO, REPO);
    assert.equal(clientMetadataUrl(), CLIENT_ID);
    const meta = JSON.parse(read("docs/oauth/higgsfield-client-metadata.json"));
    assert.deepEqual([meta.client_id, meta.client_name], [CLIENT_ID, NAME]);
    assert.ok(read("README.md").includes(`https://github.com/${REPO}.git`));
    for (const dir of ["web", "server", "docs", "scripts", "src-tauri/src", "src-tauri/windows"]) {
      if (!fs.existsSync(path.join(ROOT, dir))) continue;
      for (const rel of fs.readdirSync(path.join(ROOT, dir), { recursive: true }).map(String)) {
        if (/\.(?:m?js|css|html|md|json|rs|nsi|nsh)$/.test(rel)) assert.doesNotMatch(read(path.join(dir, rel)), /(?:github\.com\/[\w-]+|github\.io|"[\w-]+)\/Hivemind-Desktop/i, `${dir}/${rel}`);
      }
    }
  });
  test("pages and windows carry the new name", () => {
    for (const f of ["web/index.html", "web/splash.html"]) { assert.ok(read(f).includes("Royal-Swarm"), f); assert.doesNotMatch(read(f), /Hivemind Desktop/, f); }
    assert.match(read("src-tauri/src/lib.rs"), /"Royal-Swarm Desktop Studio"/);
  });
});

describe("v1.0.0: the first start copies the older app's data", () => {
  test("chats, notes, settings, keys and sign-ins come along; worktrees do not; the older folder stays as it was", async () => {
    const { legacyDir, dataDir, threadId } = oldApp();
    const before = snapshot(legacyDir);
    const r = await importLegacyData({ dataDir, legacyDir });
    assert.equal(r.status, "imported");
    assert.equal(r.database, "database");
    assert.deepEqual(snapshot(legacyDir), before);
    for (const rel of ["context/atlas_context.md", "keystore.json", "desktop_settings.json", "attachments/a.png", "browser-profile-native/Default/Network/Cookies"]) {
      assert.deepEqual(fs.readFileSync(path.join(dataDir, rel)), fs.readFileSync(path.join(legacyDir, rel)), rel);
    }
    for (const rel of ["worktrees", "server.log", "browser-profile-native/Default/Cache", IMPORT_STAGE]) assert.ok(!fs.existsSync(path.join(dataDir, rel)), rel);
    assert.equal(chats(dataDir), chats(legacyDir));
    assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "installer_preset.json"), "utf8")).upgrade, true, "the setup keeps the old routing");
    const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "s.json"), storage: "sqlite" });
    try { assert.ok(JSON.stringify(store.getMessages(threadId)).includes("hello from the older app")); } finally { store.close(); }
  });
  test("it never runs twice, not even when the new database is gone", async () => {
    const { legacyDir, dataDir } = oldApp();
    await importLegacyData({ dataDir, legacyDir });
    put(legacyDir, "context/later.md", "written later");
    put(dataDir, "context/atlas_context.md", "edited in the new app");
    assert.deepEqual(await importLegacyData({ dataDir, legacyDir }), { status: "not_due" });
    fs.rmSync(path.join(dataDir, DB_FILENAME));
    assert.deepEqual(await importLegacyData({ dataDir, legacyDir }), { status: "not_due" });
    assert.ok(!fs.existsSync(path.join(dataDir, "context/later.md")));
    assert.equal(fs.readFileSync(path.join(dataDir, "context/atlas_context.md"), "utf8"), "edited in the new app");
  });
  test("a copy that was cut off goes on at the next start and replaces nothing", async () => {
    const { legacyDir, dataDir } = oldApp();
    await assert.rejects(importLegacyData({ dataDir, legacyDir, freeBytes: () => 1 }), /free space/);
    assert.ok(!fs.existsSync(path.join(dataDir, DB_FILENAME)) && !fs.existsSync(path.join(dataDir, IMPORT_MARKER)));
    put(dataDir, "context/atlas_context.md", "already here");
    put(dataDir, "keystore.json.importing", "half");
    assert.equal(importDue(dataDir, legacyDir), true);
    assert.equal((await importLegacyData({ dataDir, legacyDir })).status, "imported");
    assert.equal(fs.readFileSync(path.join(dataDir, "context/atlas_context.md"), "utf8"), "already here");
    assert.deepEqual(fs.readFileSync(path.join(dataDir, "keystore.json")), fs.readFileSync(path.join(legacyDir, "keystore.json")));
  });
  test("a damaged database stops the start, and the older folder is still whole", async () => {
    const { legacyDir, dataDir } = oldApp();
    fs.rmSync(path.join(legacyDir, "backups"), { recursive: true, force: true });
    for (const s of ["", "-wal", "-shm"]) fs.rmSync(path.join(legacyDir, `hivemind.db${s}`), { force: true });
    put(legacyDir, "hivemind.db", "not a database ".repeat(500));
    const before = snapshot(legacyDir);
    await assert.rejects(importLegacyData({ dataDir, legacyDir }), /database could not be copied/);
    assert.deepEqual(snapshot(legacyDir), before);
    assert.ok(!fs.existsSync(path.join(dataDir, DB_FILENAME)));
  });
  test("nothing to copy: no older folder, or a new folder already in use", async () => {
    const { root, legacyDir } = oldApp();
    assert.equal(importDue(path.join(root, "x"), path.join(root, "missing")), false);
    assert.equal(importDue(legacyDir, legacyDir), false);
    put(root, "used/state.json", "{}");
    assert.equal(importDue(path.join(root, "used"), legacyDir), false);
  });
  test("ROYALSWARM_DATA_DIR wins, the older names still work, and a named folder switches the copy off", () => {
    assert.equal(dataDirOverride({ ROYALSWARM_DATA_DIR: "a", HIVEMIND_DATA_DIR: "b" }), "a");
    assert.equal(dataDirOverride({ HIVEMIND_DATA_DIR: "b" }), "b");
    assert.equal(dataDirOverride({ HIVEMIND_DESKTOP_DATA_DIR: "c" }), "c");
    const env = { APPDATA: path.join("C:", "Data") };
    assert.equal(path.basename(defaultDataDir(env, "win32")), "RoyalSwarmDesktop");
    assert.equal(path.basename(legacyDataDir(env, "win32")), "HivemindDesktop");
    assert.equal(legacyDataDir({ ...env, HIVEMIND_DATA_DIR: "b" }, "win32"), null);
  });
  test("the real server start does the copy before it opens anything", async () => {
    const { root, legacyDir, dataDir } = oldApp();
    const before = snapshot(legacyDir);
    const app = await startServer({ port: 0, dataDir, legacyDataDir: legacyDir, swarmStatePath: path.join(root, "s.json") });
    try {
      assert.ok(fs.existsSync(path.join(dataDir, IMPORT_MARKER)));
      const state = await (await fetch(`http://127.0.0.1:${app.port}/api/state`)).text();
      assert.ok(state.includes("An old chat"));
      const { status, stays } = await app.legacyCleanup;
      assert.equal(status, "done");
      for (const rel of ["worktrees", "server.log", "browser-profile-native"]) assert.ok(stays.includes(rel), `${rel} was not copied, so it stays`);
      for (const rel of ["hivemind.db", "keystore.json", "attachments", "context"]) assert.ok(!stays.includes(rel), `${rel} was copied and is gone`);
    } finally { await app.close(); }
    const left = snapshot(legacyDir);
    assert.deepEqual(left.filter((x) => !before.includes(x)), [], "whatever is left is byte for byte what it was");
    assert.deepEqual(left.filter((x) => x.startsWith("worktrees")), before.filter((x) => x.startsWith("worktrees")));
  });
});

describe("v1.0.0: the older folder goes only after its copy is proven", () => {
  const marker = (dataDir) => JSON.parse(fs.readFileSync(path.join(dataDir, IMPORT_MARKER), "utf8"));
  const clean = (o, lines = []) => cleanUpLegacyData({ ...o, waits: [], log: (l) => lines.push(l) });
  /** An older folder in which every file is one that gets copied: afterwards nothing has to stay. */
  const noWorktrees = () => {
    const o = oldApp();
    for (const rel of ["worktrees", "server.log", "browser-profile-native/Default/Cache"]) fs.rmSync(path.join(o.legacyDir, rel), { recursive: true });
    put(o.legacyDir, "installer_preset.json", '{"applied":true}');
    return o;
  };
  const intact = async (o, reason) => {
    const before = snapshot(o.legacyDir);
    const lines = [];
    const r = await importLegacyData({ ...o, log: (l) => lines.push(l) });
    assert.equal(r.status, "imported", "the app still starts with its data");
    assert.equal(marker(o.dataDir).cleanup.state, "kept");
    assert.match(marker(o.dataDir).cleanup.reason, reason);
    assert.ok(lines.some((l) => /WARNING/.test(l) && reason.test(l)), "a clear warning is logged");
    assert.deepEqual(await clean(o), { status: "not_due" });
    assert.deepEqual(snapshot(o.legacyDir), before, "nothing in the older folder changed");
  };

  test("no worktrees: chats, notes, settings and keys are in the new folder, the check says ok, the old folder is gone", async () => {
    const o = noWorktrees();
    put(o.legacyDir, "backups/old.bak", "b"); put(o.legacyDir, "plugins-v2/p/plugin.json", "{}"); put(o.legacyDir, "cache/models_catalog_cache.json", "{}");
    const was = chats(o.legacyDir);
    await importLegacyData(o);
    assert.equal(marker(o.dataDir).cleanup.state, "due");
    assert.deepEqual(await clean(o), { status: "done", stays: [] });
    assert.ok(!fs.existsSync(o.legacyDir));
    assert.equal(chats(o.dataDir), was);
    const db = new DatabaseSync(path.join(o.dataDir, DB_FILENAME));
    try { assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok"); } finally { db.close(); }
    for (const rel of ["context/atlas_context.md", "keystore.json", "desktop_settings.json", "attachments/a.png", "plugins-v2/p/plugin.json", "cache/models_catalog_cache.json"]) assert.ok(fs.statSync(path.join(o.dataDir, rel)).size > 0, rel);
    assert.deepEqual(await clean(o), { status: "not_due" }, "once");
  });
  test("an empty worktrees/ goes too; one with anything in it stays as it is, empty folders inside included", async () => {
    const empty = noWorktrees(); fs.mkdirSync(path.join(empty.legacyDir, "worktrees"));
    await importLegacyData(empty); await clean(empty);
    assert.ok(!fs.existsSync(empty.legacyDir));
    const o = noWorktrees(); put(o.legacyDir, "worktrees/atlas/bee-1/big.bin", "a project copy"); fs.mkdirSync(path.join(o.legacyDir, "worktrees/atlas/empty"));
    const trees = snapshot(path.join(o.legacyDir, "worktrees"));
    await importLegacyData(o);
    assert.deepEqual(await clean(o), { status: "done", stays: ["worktrees"] });
    assert.deepEqual(snapshot(path.join(o.legacyDir, "worktrees")), trees);
  });
  test("only files on the verified list are deleted: old backups, skipped folders and files that came later all stay", async () => {
    const o = noWorktrees();
    for (let i = 1; i <= 5; i++) { put(o.legacyDir, `backups/copy${i}.bak`, `b${i}`); fs.utimesSync(path.join(o.legacyDir, `backups/copy${i}.bak`), 1000 + i, 1000 + i); }
    put(o.legacyDir, "updates/upd/setup.exe", "MZ"); put(o.legacyDir, "server.log", "log");
    await importLegacyData(o);
    const list = marker(o.dataDir).cleanup.verifiedFiles;
    assert.ok(list.some((f) => f.path === "context/atlas_context.md" && f.size > 0) && list.every((f) => !/copy[12]\.bak|updates|server\.log|hivemind\.db/.test(f.path)), JSON.stringify(list));
    put(o.legacyDir, "attachments/later.png", "added after the copy"); put(o.legacyDir, "brand-new/note.md", "mine");
    assert.deepEqual(await clean(o), { status: "done", stays: ["attachments", "backups", "brand-new", "server.log", "updates"] });
    assert.deepEqual(fs.readdirSync(o.legacyDir, { recursive: true }).map((x) => String(x).replaceAll("\\", "/")).sort(), ["attachments", "attachments/later.png", "backups", "backups/copy1.bak", "backups/copy2.bak", "brand-new", "brand-new/note.md", "server.log", "updates", "updates/upd", "updates/upd/setup.exe"]);
  });
  test("a file that was already in the new folder counts only when it is the same one", async () => {
    const o = noWorktrees(); put(o.legacyDir, "context/same_size.md", "AAAA"); put(o.legacyDir, "context/equal.md", "equal");
    put(o.dataDir, "attachments/a.png", "x"); put(o.dataDir, "context/same_size.md", "BBBB"); put(o.dataDir, "context/equal.md", "equal");
    await importLegacyData(o);
    const list = marker(o.dataDir).cleanup.verifiedFiles.map((f) => f.path);
    assert.deepEqual(["attachments/a.png", "context/same_size.md", "context/equal.md"].map((p) => list.includes(p)), [false, false, true]);
    assert.deepEqual(await clean(o), { status: "done", stays: ["attachments", "context"] });
    assert.equal(fs.readFileSync(path.join(o.legacyDir, "attachments/a.png"), "utf8"), "picture");
    assert.deepEqual([fs.readdirSync(path.join(o.legacyDir, "context")), fs.readFileSync(path.join(o.dataDir, "context/same_size.md"), "utf8")], [["same_size.md"], "BBBB"]);
  });
  test("every copy is looked at again right before its original goes", async () => {
    const o = noWorktrees(); put(o.legacyDir, "context/b.md", "bbb"); put(o.legacyDir, "context/c.md", "ccc");
    await importLegacyData(o);
    fs.rmSync(path.join(o.dataDir, "attachments/a.png")); put(o.dataDir, "context/b.md", "b"); put(o.legacyDir, "context/c.md", "CCC");
    assert.deepEqual(await clean(o), { status: "done", stays: ["attachments", "context"] });
    assert.deepEqual(fs.readdirSync(path.join(o.legacyDir, "context")), ["b.md", "c.md"]);
  });
  test("a list that points outside the older folder deletes nothing there", async () => {
    const o = noWorktrees(); await importLegacyData(o);
    const outside = path.join(o.root, "mine.txt"); put(o.root, "mine.txt", "mine"); put(o.root, "elsewhere/deep.txt", "mine");
    fs.symlinkSync(path.join(o.root, "elsewhere"), path.join(o.legacyDir, "linked"), "junction");
    const m = marker(o.dataDir); const entry = (p, f) => { const st = fs.statSync(f); return { path: p, size: st.size, mtimeMs: st.mtimeMs }; };
    put(o.dataDir, "linked/deep.txt", "mine");
    m.cleanup.verifiedFiles.push(entry("../mine.txt", outside), entry(outside, outside), entry("linked/deep.txt", path.join(o.root, "elsewhere/deep.txt")), null, { path: 7 });
    put(o.dataDir, IMPORT_MARKER, JSON.stringify(m));
    assert.deepEqual(await clean(o), { status: "done", stays: ["linked"] });
    assert.ok(fs.existsSync(outside) && fs.existsSync(path.join(o.root, "elsewhere/deep.txt")));
  });
  test("a write to the old database while its copy is being checked stops the cleanup", async () => {
    const o = noWorktrees(); const db = path.join(o.legacyDir, "hivemind.db"); const { prepare } = DatabaseSync.prototype; let wrote = 0;
    DatabaseSync.prototype.prepare = function (sql, ...rest) { if (sql === "PRAGMA quick_check" && !wrote++) fs.utimesSync(db, new Date(), new Date(Date.now() + 5000)); return prepare.call(this, sql, ...rest); };
    try { await importLegacyData(o); } finally { DatabaseSync.prototype.prepare = prepare; }
    assert.equal(wrote, 1);
    assert.equal((await clean(o)).status, "kept");
    assert.ok(fs.existsSync(db) && fs.existsSync(path.join(o.legacyDir, "keystore.json")));
  });
  test("a file that was locked is copied at a later start, and only then the older folder may go", async () => {
    const o = noWorktrees(); const copyFile = fs.promises.copyFile; const lines = [];
    const locked = async (fn) => { fs.promises.copyFile = async (from, to) => { if (String(from).endsWith("Cookies")) throw Object.assign(new Error("locked"), { code: "EBUSY" }); return copyFile(from, to); }; try { return await fn(); } finally { fs.promises.copyFile = copyFile; } };
    const name = "browser-profile-native/Default/Network/Cookies"; const before = snapshot(o.legacyDir);
    assert.equal((await locked(() => importLegacyData({ ...o, log: (l) => lines.push(l) }))).status, "imported");
    assert.deepEqual([marker(o.dataDir).pending, marker(o.dataDir).cleanup.state], [[name], "pending"]);
    assert.ok(lines.some((l) => /WARNING.*tried again at the next start/.test(l)));
    assert.deepEqual(await clean(o), { status: "not_due" });
    const again = await locked(() => importLegacyData(o));
    assert.deepEqual([again.status, again.pending], ["retried", [name]]);
    assert.deepEqual(snapshot(o.legacyDir), before);
    put(o.dataDir, "context/atlas_context.md", "edited in the new app");
    assert.deepEqual(await importLegacyData(o), { status: "retried", copied: 1, pending: [] });
    assert.equal(fs.readFileSync(path.join(o.dataDir, name), "utf8"), "sign-ins");
    assert.equal(fs.readFileSync(path.join(o.dataDir, "context/atlas_context.md"), "utf8"), "edited in the new app", "a retry copies only what is missing");
    assert.deepEqual(await importLegacyData(o), { status: "not_due" });
    assert.deepEqual(await clean(o), { status: "done", stays: ["context"] });
  });
  test("a retry never replaces a file the new app made meanwhile, and a used older app is never tidied", async () => {
    const o = noWorktrees(); const copyFile = fs.promises.copyFile;
    fs.promises.copyFile = async (from, to) => { if (/Cookies|a\.png/.test(String(from))) throw Object.assign(new Error("locked"), { code: "EBUSY" }); return copyFile(from, to); };
    try { await importLegacyData(o); } finally { fs.promises.copyFile = copyFile; }
    put(o.dataDir, "browser-profile-native/Default/Network/Cookies", "new sign-ins");
    const db = new DatabaseSync(path.join(o.legacyDir, "hivemind.db")); db.exec("CREATE TABLE later (a)"); db.close();
    const before = snapshot(o.legacyDir);
    assert.deepEqual(await importLegacyData(o), { status: "retried", copied: 1, pending: [] });
    assert.equal(fs.readFileSync(path.join(o.dataDir, "browser-profile-native/Default/Network/Cookies"), "utf8"), "new sign-ins");
    assert.deepEqual([marker(o.dataDir).cleanup.state, (await clean(o)).status], ["kept", "not_due"]);
    assert.deepEqual(snapshot(o.legacyDir), before);
  });
  test("the marker says running before the old database goes, and a stop right there is finished later", async () => {
    const o = noWorktrees(); await importLegacyData(o); const real = fs.rmSync; let seen = null;
    fs.rmSync = (p, opt) => { if (String(p) === path.join(o.legacyDir, "hivemind.db")) { seen = marker(o.dataDir).cleanup.state; throw Object.assign(new Error("power cut"), { code: "ECUT" }); } return real(p, opt); };
    try { assert.equal((await clean(o)).status, "partly"); } finally { fs.rmSync = real; }
    assert.equal(seen, "running");
    assert.ok(fs.existsSync(path.join(o.legacyDir, "hivemind.db")) && fs.existsSync(path.join(o.legacyDir, "keystore.json")));
    assert.deepEqual(await clean(o), { status: "done", stays: [] });
  });
  test("a marker without a list of verified files deletes nothing", async () => {
    for (const state of ["due", "running"]) {
      const o = noWorktrees(); await importLegacyData(o); const before = snapshot(o.legacyDir);
      const m = marker(o.dataDir); put(o.dataDir, IMPORT_MARKER, JSON.stringify({ ...m, cleanup: { state, source: m.cleanup.source } }));
      assert.equal((await clean(o)).status, "kept"); assert.deepEqual(snapshot(o.legacyDir), before);
    }
  });
  test("a database that fails the integrity check: the app starts, the old folder stays 100% intact", async () => {
    const o = noWorktrees();
    const db = new DatabaseSync(path.join(o.legacyDir, "hivemind.db"), { defensive: false });
    // an index that no longer matches its table: quick_check does not see it, integrity_check does
    db.exec("CREATE TABLE zz (a, b); INSERT INTO zz VALUES (1, 2), (3, 4); CREATE INDEX zz_i ON zz (a); PRAGMA writable_schema = ON; UPDATE sqlite_master SET sql = 'CREATE INDEX zz_i ON zz (b)' WHERE name = 'zz_i';");
    db.close();
    const probe = new DatabaseSync(path.join(o.legacyDir, "hivemind.db"));
    try { assert.equal(probe.prepare("PRAGMA quick_check").get().quick_check, "ok"); assert.notEqual(probe.prepare("PRAGMA integrity_check").get().integrity_check, "ok"); } finally { probe.close(); }
    await intact(o, /integrity check of the copied database failed/);
  });
  test("a file that could not come along, or a database that came from a spare copy, keeps the old folder too", async () => {
    const link = noWorktrees(); const outside = path.join(link.root, "outside"); put(outside, "mine.txt", "mine");
    fs.symlinkSync(outside, path.join(link.legacyDir, "plugins-v2"), "junction");
    await intact(link, /1 files could not be copied \(plugins-v2: link\)/);
    const spare = noWorktrees();
    fs.mkdirSync(path.join(spare.legacyDir, "backups"), { recursive: true });
    fs.copyFileSync(path.join(spare.legacyDir, "hivemind.db"), path.join(spare.legacyDir, "backups", "hivemind.db.last-good.bak"));
    for (const s of ["-wal", "-shm"]) fs.rmSync(path.join(spare.legacyDir, `hivemind.db${s}`), { force: true });
    put(spare.legacyDir, "hivemind.db", "not a database ".repeat(500));
    await intact(spare, /last-good copy/);
  });
  test("the older app was used again, or is open right now: nothing is deleted", async () => {
    const used = oldApp(); await importLegacyData(used);
    const db = new DatabaseSync(path.join(used.legacyDir, "hivemind.db")); db.exec("CREATE TABLE later (a)"); db.close();
    const after1 = snapshot(used.legacyDir);
    assert.equal((await clean(used)).status, "kept");
    assert.deepEqual(snapshot(used.legacyDir), after1);
    if (process.platform !== "win32") return; // only Windows refuses to delete an open file
    const open = noWorktrees(); await importLegacyData(open);
    const held = new DatabaseSync(path.join(open.legacyDir, "hivemind.db"));
    const names = fs.readdirSync(open.legacyDir).filter((n) => !/-(wal|shm)$/.test(n));
    try { held.prepare("SELECT count(*) FROM sqlite_master").get(); assert.equal((await clean(open)).status, "partly"); assert.deepEqual(fs.readdirSync(open.legacyDir).filter((n) => !/-(wal|shm)$/.test(n)), names); } finally { held.close(); }
    assert.deepEqual(await clean(open), { status: "done", stays: [] }, "the next start finishes it");
  });
  test("a cleanup that was cut off goes on; a link in the old folder and what it points to stay", async () => {
    const o = noWorktrees(); await importLegacyData(o);
    const outside = path.join(o.root, "outside"); put(outside, "mine.txt", "mine"); fs.mkdirSync(path.join(o.root, "empty"));
    fs.symlinkSync(outside, path.join(o.legacyDir, "linked"), "junction"); fs.symlinkSync(path.join(o.root, "empty"), path.join(o.legacyDir, "worktrees"), "junction");
    fs.rmSync(path.join(o.legacyDir, "hivemind.db")); // as if it had stopped right after its first step
    const m = marker(o.dataDir); put(o.dataDir, IMPORT_MARKER, JSON.stringify({ ...m, cleanup: { ...m.cleanup, state: "running" } }));
    assert.deepEqual(await clean(o), { status: "done", stays: ["linked", "worktrees"] });
    assert.equal(fs.readFileSync(path.join(outside, "mine.txt"), "utf8"), "mine");
  });
  test("AI models are neither copied nor touched; they stay where the app still finds them", async () => {
    const o = noWorktrees(); put(o.legacyDir, "LocalImageGen/models/big.safetensors", "gigabytes"); fs.mkdirSync(path.join(o.legacyDir, "LocalImageGen/outputs"));
    const before = snapshot(path.join(o.legacyDir, "LocalImageGen"));
    await importLegacyData(o);
    assert.deepEqual(await clean(o), { status: "done", stays: ["LocalImageGen"] });
    assert.deepEqual(snapshot(path.join(o.legacyDir, "LocalImageGen")), before);
    assert.ok(!fs.existsSync(path.join(o.dataDir, "LocalImageGen")));
    assert.ok(installCandidates({ dataDir: o.dataDir, env: {}, allowHostDetect: true }).some((c) => c.dir === path.join(o.legacyDir, "LocalImageGen")));
  });
  test("no other folder is ever cleaned, whatever the marker says", async () => {
    const o = noWorktrees(); await importLegacyData(o);
    const other = path.join(o.root, "Documents"); put(other, "mine.txt", "mine");
    assert.deepEqual(await clean({ dataDir: o.dataDir, legacyDir: other }), { status: "not_due" });
    assert.deepEqual(await clean({ dataDir: o.legacyDir, legacyDir: o.legacyDir }), { status: "not_due" });
    assert.deepEqual(await clean({ dataDir: o.dataDir, legacyDir: null }), { status: "not_due" });
    assert.ok(fs.existsSync(path.join(other, "mine.txt")) && fs.existsSync(path.join(o.legacyDir, "hivemind.db")));
  });
});

describe("v1.0.0: the setup replaces Hivemind Desktop", () => {
  const nsh = read("src-tauri/nsis/hooks.nsh");
  const macro = (n) => new RegExp(`!macro ${n}\\b([\\s\\S]*?)\\n!macroend`).exec(nsh)[1];
  test("the real names: program, folder, shortcuts, uninstall entry and both autostart values; the data folder is never named", () => {
    for (const d of ['HMD_OLD_PRODUCT "Hivemind Desktop"', 'HMD_OLD_EXE "hivemind-desktop.exe"', 'HMD_OLD_RUN_VALUE "HivemindDesktop"', 'HMD_RUN_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Run"',
      'HMD_UNINSTALL_KEY "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall"', 'HMD_DESKTOP_DIR "$DESKTOP"', 'HMD_PROGRAMS_DIR "$SMPROGRAMS"', 'HMD_RUN_VALUE "RoyalSwarmDesktop"']) assert.ok(nsh.includes(`!define ${d}`), d);
    const m = macro("HMD_RETIRE_OLD_APP");
    for (const line of ['StrCpy $R1 "$LOCALAPPDATA\\${HMD_OLD_PRODUCT}"', 'DeleteRegValue HKCU "${HMD_RUN_KEY}" "${HMD_OLD_RUN_VALUE}"', 'DeleteRegValue HKCU "${HMD_RUN_KEY}" "${HMD_OLD_PRODUCT}"', 'Delete "${HMD_DESKTOP_DIR}\\${HMD_OLD_PRODUCT}.lnk"',
      'Delete "${HMD_PROGRAMS_DIR}\\${HMD_OLD_PRODUCT}\\${HMD_OLD_PRODUCT}.lnk"', 'RMDir "${HMD_PROGRAMS_DIR}\\${HMD_OLD_PRODUCT}"', 'DeleteRegKey HKCU "${HMD_UNINSTALL_KEY}\\${HMD_OLD_PRODUCT}"']) assert.ok(m.includes(line), line);
    assert.doesNotMatch(m + macro("NSIS_HOOK_POSTINSTALL"), /\$APPDATA|DELETEAPPDATA/);
  });

  const nsis = findNsis();
  describe("run for real, on stand-ins", { skip: nsis ? false : "NSIS comes with the first release build on Windows" }, () => {
    let h; let root;
    const setup = () => { if (!h) { root = tmp(); h = buildHarness(nsis, root); } h.reset(); return h; };
    after(() => h?.reset());
    const dirs = (n) => [path.join(root, `Any Drive ${n}`, "Old App"), path.join(root, `New App ${n}`)];
    const gone = (old) => {
      assert.ok(!fs.existsSync(old), "its folder");
      assert.deepEqual([h.running(), h.hasKey(`Uninstall\\${h.names.product}`), h.hasKey("Setup"), h.getRun("OldRun"), h.getRun(h.names.product)], [false, false, false, null, null]);
      assert.deepEqual([fs.readdirSync(h.desktop), fs.readdirSync(h.programs)], [[], []], "shortcuts");
    };
    test("silent update, app open, folder on any drive, Start with Windows on", async () => {
      setup(); const [old, dir] = dirs(1);
      h.installOld(old); h.setRun("OldRun", "x"); await h.startOld(old); assert.ok(h.running());
      assert.equal(h.installNew(dir).status, 0);
      gone(old);
      assert.equal(h.getRun("RoyalSwarmDesktop"), `"${path.join(dir, h.names.newExe)}"`);
      assert.ok(await h.started(dir), "the new app opens by itself");
    });
    test("from its start screen (/HMDHANDOFF, exe renamed aside while running), Start with Windows off", async () => {
      setup(); const [old, dir] = dirs(2);
      h.installOld(old); const p = await h.startOld(old);
      fs.renameSync(path.join(old, h.names.oldExe), path.join(old, `${h.names.oldExe}.${p.pid}.old`));
      h.installNew(dir, ["/S", "/HMDHANDOFF"]);
      gone(old);
      assert.equal(h.getRun("RoyalSwarmDesktop"), null, "off stays off");
      assert.ok(await h.started(dir));
    });
    test("/NORUN replaces it without starting anything; the older autostart name counts too", async () => {
      setup(); const [old, dir] = dirs(3);
      h.installOld(old); h.setRun(h.names.product, "x");
      h.installNew(dir, ["/S", "/NORUN"]);
      gone(old); assert.ok(h.getRun("RoyalSwarmDesktop"));
      assert.equal(await h.started(dir, 1500), false);
    });
    test("no older app: nothing is started and no autostart appears", async () => {
      setup(); const [, dir] = dirs(4);
      h.installNew(dir);
      assert.equal(await h.started(dir, 1500), false); assert.equal(h.getRun("RoyalSwarmDesktop"), null);
    });
    test("installed into the very same folder: only its exe goes, the new files stay", async () => {
      setup(); const [old] = dirs(5);
      h.installOld(old); h.installNew(old);
      assert.ok(!fs.existsSync(path.join(old, h.names.oldExe)));
      assert.ok(fs.existsSync(path.join(old, h.names.newExe)) && fs.existsSync(path.join(old, "server", "index.mjs")));
      assert.equal(h.hasKey(`Uninstall\\${h.names.product}`), false);
    });
    test("an older app that cannot be stopped stays complete, and the new one is not opened next to it", async () => {
      setup(); const [old, dir] = dirs(6);
      h.installOld(old); h.setRun("OldRun", "x"); await h.startOld(old);
      const before = fs.readdirSync(old).sort();
      h.installNew(dir, ["/S"], { kill: false });
      assert.ok(h.running());
      assert.deepEqual(fs.readdirSync(old).sort(), before);
      assert.deepEqual([h.hasKey(`Uninstall\\${h.names.product}`), h.getRun("OldRun"), h.getRun("RoyalSwarmDesktop"), fs.readdirSync(h.desktop).length], [true, "x", null, 1]);
      assert.equal(await h.started(dir, 1500), false);
    });
    test("its uninstaller fails: the uninstaller and its entry stay for another try", async () => {
      setup(); const [old, dir] = dirs(7);
      h.installOld(old); put(old, "fail.txt", "");
      h.installNew(dir);
      assert.ok(fs.existsSync(path.join(old, "uninstall.exe")));
      assert.ok(h.hasKey(`Uninstall\\${h.names.product}`) && h.hasKey("Setup"));
      assert.ok(await h.started(dir), "it was stopped, so the new app opens");
    });
    test("no InstallLocation: the folder comes from UninstallString, with or without quotes and arguments", async () => {
      for (const [n, form] of [[8, (d) => `"${d}\\uninstall.exe" /S`], [9, (d) => `${d}\\uninstall.exe /S`]]) {
        setup(); const [old, dir] = dirs(n);
        h.installOld(old); h.dropLocation(); h.dropSetupKey(); h.setUninstallString(form(old));
        h.installNew(dir, ["/S", "/NORUN"]);
        gone(old);
      }
    });
    test("an UninstallString of another program is never taken for its folder", async () => {
      setup(); const [old, dir] = dirs(10); const other = path.join(root, "Other"); put(other, "msiexec.exe", "MZ"); put(other, "mine.txt", "mine");
      h.installOld(old); h.dropLocation(); h.setUninstallString(`"${other}\\msiexec.exe" /x`);
      h.installNew(dir, ["/S", "/NORUN"]);
      assert.deepEqual(fs.readdirSync(other).sort(), ["mine.txt", "msiexec.exe"]);
    });
    test("a shared folder with other files in it: they stay, and nobody waits for it", async () => {
      setup(); const [old, dir] = dirs(11);
      h.installOld(old); put(old, "My Models/big.bin", "mine");
      const at = Date.now(); h.installNew(dir, ["/S", "/NORUN"]); const ms = Date.now() - at;
      assert.deepEqual(fs.readdirSync(old), ["My Models"]);
      assert.equal(h.hasKey(`Uninstall\\${h.names.product}`), false);
      assert.ok(ms < 5000, `${ms} ms`); // the full wait alone is over 5 s
    });
    test("an exe that was renamed aside and is still locked for a moment goes too", async () => {
      setup(); const [old, dir] = dirs(12);
      h.installOld(old);
      const aside = [`${h.names.oldExe}.77.old`, `${h.names.oldExe}.old`].map((n) => path.join(old, n));
      for (const f of aside) { fs.copyFileSync(path.join(old, h.names.oldExe), f); h.hold(f, 3); }
      await new Promise((r) => setTimeout(r, 400));
      assert.throws(() => fs.unlinkSync(aside[0]), "it is locked");
      h.installNew(dir, ["/S", "/NORUN"]);
      gone(old);
    });
  });
});

describe("v1.0.0: bridge signature and clean release builds", () => {
  test("--legacy-bridge signs exactly what 2.12.1 checks, and never passes as an update of this app", () => {
    const dir = tmp(); const kp = generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
    const file = path.join(dir, "Hivemind-Desktop-Setup.exe"); const key = path.join(dir, "k.pem"); const pub = path.join(dir, "p.pem");
    put(dir, "Hivemind-Desktop-Setup.exe", "MZ bridge"); put(dir, "k.pem", kp.privateKey); put(dir, "p.pem", kp.publicKey);
    const cli = (...a) => execFileSync(process.execPath, [path.join(ROOT, "scripts/sign_release.mjs"), ...a], { encoding: "utf8", stdio: "pipe", windowsHide: true });
    assert.doesNotMatch(cli("--legacy-bridge", "3.0.0", file, "--key", key), /PRIVATE KEY/);
    const sig = JSON.parse(fs.readFileSync(`${file}.sig`, "utf8")); const sha256 = createHash("sha256").update("MZ bridge").digest("hex");
    assert.deepEqual([sig.version, sig.sha256], ["3.0.0", sha256]);
    assert.ok(verify(null, Buffer.from(`hivemind-desktop-release-v1\nversion=3.0.0\nsha256=${sha256}\n`), kp.publicKey, Buffer.from(sig.signature, "base64")), "the payload of 2.12.1, byte for byte");
    const want = { expectedVersion: "3.0.0", expectedSha256: sha256, publicKey: kp.publicKey };
    assert.equal(verifyReleaseSignature(sig, { ...want, domain: LEGACY_BRIDGE_DOMAIN }).ok, true);
    assert.throws(() => verifyReleaseSignature(sig, want), /signature is invalid/);
    assert.throws(() => verifyReleaseSignature(sig, { ...want, domain: "x" }), /unknown signing domain/);
    cli("--verify", "--legacy-bridge", "3.0.0", file, "--pubkey", pub);
    assert.throws(() => cli("--verify", file, "--pubkey", pub));
    put(dir, `${NAME} Setup.exe`, "MZ"); // the signature of the real setup can never be replaced by a bridge one
    assert.throws(() => cli("--legacy-bridge", "3.0.0", path.join(dir, `${NAME} Setup.exe`), "--key", key), /only signs a copy named/);
    assert.throws(() => cli("--legacy-bridge", "latest", file, "--key", key), /needs the version/);
    assert.equal(RELEASE_DOMAIN, "royal-swarm-desktop-studio-release-v1");
    for (const f of ["updater.mjs", "update_installer.mjs", "update_gate.mjs", "index.mjs"]) assert.doesNotMatch(read(`server/${f}`), /LEGACY_BRIDGE|hivemind-desktop-release/, f);
  });
  test("the build flags take every folder of the builder out, and the scan finds one that is left", () => {
    const home = path.join("C:", "Accounts", "someone"); const root = path.join("D:", "Work", "Repo");
    const flags = remapFlags({ home, root, env: {} });
    assert.deepEqual(flags.map((f) => f.split("=").slice(1).join("=")), [`${home}=home`, `${path.join(home, ".cargo")}=cargo`, `${path.join(home, ".rustup")}=rustup`, `${root}=rsds`]);
    assert.deepEqual(releaseEnv({ RUSTFLAGS: "-C opt-level=3" }, { home, root }).CARGO_ENCODED_RUSTFLAGS.split("\x1f"), ["-C", "opt-level=3", ...flags]);
    const p = personalPatterns({ home, root });
    assert.deepEqual(personalLeaks(Buffer.from("MZ cargo/registry/src rsds/src-tauri"), p), []);
    assert.deepEqual(personalLeaks(Buffer.from(`MZ\0${home}\\.cargo\0`), p), ["home folder"]);
    assert.deepEqual(personalLeaks(Buffer.from(`x${root.replaceAll(path.sep, "/")}/a.rs`, "utf16le"), p), ["build folder"]);
  });
  test("the scan also finds other accounts, real mail addresses and keys, as UTF-8 and UTF-16, in sources and programs", () => {
    const at = "@"; const own = `me.myself${at}my-company.de`; const who = { home: path.join("C:", "Accounts", "someone"), root: path.join("D:", "Work", "Repo"), user: "someone", emails: [own] };
    const both = (rel, text, why) => { for (const enc of ["utf8", "utf16le"]) for (const pad of ["", "x"]) assert.deepEqual(fileLeaks(rel, Buffer.concat([Buffer.from(pad), Buffer.from(`MZ ${text} end`, enc)]), who), why, `${rel} ${enc} ${text}`); };
    const users = ["C:", "Users", "quentin", "x"];
    for (const rel of ["server/a.mjs", "tests/a.test.mjs", "app.exe"]) {
      both(rel, users.join("\\"), ["a user folder"]); both(rel, users.join("/"), ["a user folder"]); both(rel, users.join("\\\\"), ["a user folder"]);
      both(rel, ["", "home", "someone", "x"].join("/"), ["a user folder"]);
      both(rel, `jane.doe${at}gmail.com`, ["a mail address"]); both(rel, own, ["a mail address"]);
      both(rel, `${["C:", "Users", "<name>", "x"].join("\\")} ${["C:", "Users", "yourname", "x"].join("/")} %USERPROFILE%`, []);
      both(rel, `1+me${at}users.noreply.github.com a${at}example.com a${at}example.org root${at}localhost icon${at}2x.png`, []);
    }
    both("server/a.mjs", `jane${at}some-company.com`, ["a mail address"]); both("tests/a.test.mjs", `jane${at}some-company.com`, []);
    const key = `gh${"p_"}${"aB3".repeat(12)}`; const pem = `-----BEGIN ${"PRIVATE KEY"}-----`;
    for (const rel of ["server/a.mjs", "app.exe"]) { both(rel, key, ["a key or token"]); both(rel, pem, ["a key or token"]); }
    both("tests/a.test.mjs", key, []); // made-up keys of the redaction tests
    const picture = path.join(tmp(), "a.png"); fs.writeFileSync(picture, Buffer.alloc(158650, "\0\x01pq")); // its size once ended Node 24 without a message
    for (let i = 0; i < 20; i++) assert.deepEqual(fileLeaks("docs/a.png", fs.readFileSync(picture), who), []);
  });
  test("the scan reads author and committer of every commit", () => {
    const at = "@"; const ok = `1+ann${at}users.noreply.github.com`;
    assert.deepEqual(commitLeaks([["abc1234", "Ann", ok, "GitHub", `noreply${at}github.com`]]), []);
    assert.equal(commitLeaks([["abc1234", "Ann", `ann${at}gmail.com`, "Ann", ok], ["def5678", "Ann", ok, "Ann", `ann${at}my-pc.lan`], ["0123456", `ann${at}gmail.com`, ok, "Ann", ok]]).length, 3);
  });
});

describe("v1.0.0: the light on the crown", () => {
  const js = read("web/splash.js");
  const part = js.slice(js.indexOf("const CROWN_BOX"), js.indexOf("// ==== Frame loop"));
  const engine = (REDUCED = false) => {
    const calls = [];
    const fx = new Proxy({}, { get: (_, k) => (k === "createRadialGradient" ? () => ({ addColorStop() {} }) : (...a) => calls.push([k, ...a])), set: () => true });
    const sb = vm.createContext({ Math, REDUCED, fx });
    vm.runInContext(`const IMG_W = 998, IMG_H = 919; let fading = false, flashLevel = 0; const hive = { w: 536 }; const toScreen = (x, y) => [x * 536, y * 494];
      ${/const clamp = [^\n]+/.exec(js)[0]}\n${/const smooth = [\s\S]*?\n};/.exec(js)[0]}\n${part}
      globalThis.api = { CROWN_BOX, CROWN_SPOTS, CROWN_RIM, CROWN_REST, CROWN_PASS, CROWN_PERIOD, CROWN_OUT, crownGlints, drawCrown, fade: () => { fading = true; } };`, sb);
    return { ...sb.api, calls };
  };
  test("every star and highlight stays inside the crown, at every moment of two passes", () => {
    const e = engine(); const [l, t, r, b] = e.CROWN_BOX; const aspect = 998 / 919; let seen = 0; let peak = 0;
    assert.ok(l >= 0.5 && r <= 0.72 && t >= 0 && b <= 0.18, "the box is the crown on the upper-right rim");
    for (const [x, y] of [...e.CROWN_SPOTS, ...e.CROWN_RIM]) assert.ok(x > l && x < r && y > t && y < b);
    for (let s = 0; s < e.CROWN_REST + 2 * e.CROWN_PERIOD; s += 1 / 60) for (const g of e.crownGlints(s)) {
      seen++; peak = Math.max(peak, g.a);
      assert.ok(g.r >= 0 && g.x - g.r >= l - 1e-9 && g.x + g.r <= r + 1e-9 && g.y - g.r * aspect >= t - 1e-9 && g.y + g.r * aspect <= b + 1e-9, JSON.stringify(g));
      assert.ok(g.a >= 0 && g.a <= 0.85);
    }
    assert.ok(seen > 200 && peak > 0.5, "it can be seen");
  });
  test("eases in and out, and rests between two passes", () => {
    const e = engine(); const sum = (s) => e.crownGlints(s).reduce((n, g) => n + g.a, 0);
    assert.equal(sum(e.CROWN_REST - 0.01), 0); assert.ok(sum(e.CROWN_REST + 0.03) < 0.05);
    assert.ok(sum(e.CROWN_REST + e.CROWN_PASS - 0.03) < 0.05); assert.equal(sum(e.CROWN_REST + e.CROWN_PASS + 0.5), 0);
    for (let s = 0; s < 8; s += 1 / 60) assert.ok(Math.abs(sum(s + 1 / 60) - sum(s)) < 0.2, `no jump at ${s.toFixed(2)}`);
  });
  test("reduced motion draws nothing; the fade-out ends it and nothing is drawn afterwards", () => {
    const calm = engine(true); for (let i = 0; i < 300; i++) calm.drawCrown(1 / 60); assert.equal(calm.calls.length, 0);
    const e = engine(); for (let i = 0; i < 120; i++) e.drawCrown(1 / 60); assert.ok(e.calls.length > 0);
    e.fade(); for (let i = 0; i < Math.ceil(e.CROWN_OUT * 60) + 1; i++) e.drawCrown(1 / 60);
    e.calls.length = 0; for (let i = 0; i < 900; i++) e.drawCrown(1 / 60); assert.equal(e.calls.length, 0);
    assert.ok(e.CROWN_OUT < 0.6, "over before the frame loop stops");
    for (const k of ["save", "restore"]) assert.ok(part.includes(`fx.${k}()`));
    assert.doesNotMatch(part, /createElement|setTimeout|setInterval|requestAnimationFrame|will-change|backdrop-filter|filter/, "no layer, timer or loop of its own");
    assert.match(js, /drawLight\(sec, pulse, dt\);\n  drawCrown\(dt\);/);
  });
});
