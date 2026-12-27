// v1.0.0: one name, one version, one license and one home everywhere; and the first start copies the older app's data once.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { PRODUCT_NAME, aboutInfo } from "../server/about.mjs";
import { clientMetadataUrl } from "../server/mcp_oauth.mjs";
import { DEFAULT_REPO } from "../server/updater.mjs";
import { IMPORT_MARKER, IMPORT_STAGE, importDue, importLegacyData } from "../server/legacy_import.mjs";
import { StateStore, dataDirOverride, defaultDataDir, legacyDataDir } from "../server/state_store.mjs";
import { startServer } from "../server/index.mjs";

const ROOT = path.join(import.meta.dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const NAME = "Royal-Swarm Desktop Studio";
const REPO = "arjayowns90/Royal-Swarm-Desktop-Studio";
const VERSION = "1.0.0";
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
  const db = new DatabaseSync(path.join(dir, "hivemind.db"), { readOnly: true });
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
    assert.match(read("README.md"), /Version 1\.0\.0 \(RSDS\)/);
    assert.deepEqual(read("CHANGELOG.md").match(/^## .*$/gm), ["## v1.0.0"]);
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
    fs.rmSync(path.join(dataDir, "hivemind.db"));
    assert.deepEqual(await importLegacyData({ dataDir, legacyDir }), { status: "not_due" });
    assert.ok(!fs.existsSync(path.join(dataDir, "context/later.md")));
    assert.equal(fs.readFileSync(path.join(dataDir, "context/atlas_context.md"), "utf8"), "edited in the new app");
  });
  test("a copy that was cut off goes on at the next start and replaces nothing", async () => {
    const { legacyDir, dataDir } = oldApp();
    await assert.rejects(importLegacyData({ dataDir, legacyDir, freeBytes: () => 1 }), /free space/);
    assert.ok(!fs.existsSync(path.join(dataDir, "hivemind.db")) && !fs.existsSync(path.join(dataDir, IMPORT_MARKER)));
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
    assert.ok(!fs.existsSync(path.join(dataDir, "hivemind.db")));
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
    } finally { await app.close(); }
    assert.deepEqual(snapshot(legacyDir), before);
  });
});
