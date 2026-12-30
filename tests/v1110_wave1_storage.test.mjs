// v1.1.10 Wave 1, lane 1C (DAT-21): a settings file that is busy, damaged or has a byte mark in front is never taken for "nothing saved yet".
// One table for every store, so each of them goes through the same cases. Everything happens in temp folders; no window, no network.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createAccountStore, createMachineQuotaStore } from "../server/account_pool.mjs";
import { createBrowserStore } from "../server/browser_store.mjs";
import { toggleExtension, upsertCustomMcp } from "../server/extensions.mjs";
import { createKeyStore, loadMasterKey } from "../server/keystore.mjs";
import { isBlockedTarget } from "../server/local_open.mjs";
import { createPeerProjectRegistry, createPeerSyncState } from "../server/peer_collab.mjs";
import { createPluginRegistry } from "../server/plugins.mjs";
import { createDeviceTokenStore, createPairingManager, handleRemotePair } from "../server/remote_gateway.mjs";
import { createRoyalSky, compileWorkflow } from "../server/royal_sky.mjs";
import { createSafeJson, isPlainObject, isStoreUnavailable, wrongShape } from "../server/safe_json_store.mjs";
import { createScheduler } from "../server/scheduler.mjs";
import { enforceBackupRetention, pendingRecovery, pruneBackups, readHygieneState, refreshLastGoodDb, rotationPause, writeHygieneState } from "../server/storage_hygiene.mjs";
import { createUiMemory } from "../server/ui_memory.mjs";
import { createWebPushConfig } from "../server/v2_routes.mjs";
import { openMachineLocal, readMachineLocal } from "../server/voice_models.mjs";
import { tempDir } from "./temp_dirs.mjs";

const HEX = (c) => c.repeat(64);
const refused = (e) => e?.status === 409 && e?.code === "STORE_UNAVAILABLE";

/** Every read of this one file fails with `code` until release(). Every other file is read as usual. */
function hold(file, code = "EBUSY") {
  const real = fs.readFileSync; const key = path.resolve(file).toLowerCase();
  fs.readFileSync = function readFileSync(f, ...rest) {
    if (typeof f === "string" && path.resolve(f).toLowerCase() === key) throw Object.assign(new Error(`${code}: injected by the test`), { code });
    return real.call(this, f, ...rest);
  };
  let held = true;
  return () => { if (held) { held = false; fs.readFileSync = real; } };
}
function quiet(fn) { const real = console.log; console.log = () => {}; try { return fn(); } finally { console.log = real; } }
const copies = (dir, name) => { try { return fs.readdirSync(path.join(dir, "backups")).filter((n) => n.startsWith(`${name}.corrupt-`)); } catch { return []; } };

const PLUGIN = (id) => ({ id, name: "Panel", version: "1.0.0", type: "panel", description: "", entry: "index.html", permissions: [] });
const push = (n) => ({ endpoint: `https://push.example/${n}`, keys: { p256dh: "AAAA", auth: "BBBB" } });

// file: where it is. good(dir): what was saved. open(dir): the store. has(store): the old content is there. change / changed: one more thing, and is it there.
const STORES = [
  { id: "#3 / B-16 scheduled tasks", file: "scheduled_tasks.json",
    good: () => [{ id: "old", title: "Old", prompt: "x", schedule: { kind: "daily", timeHHMM: "09:00" }, enabled: false, target: "", permissionMode: "inherit", projectId: null, history: [] }],
    open: (dir) => createScheduler({ store: { state: { threads: [] }, getProject: () => null }, dataDir: dir, orchestrator: {} }),
    has: (s) => s.list().some((t) => t.id === "old"), change: (s) => s.create({ title: "New", prompt: "y", schedule: { kind: "daily", timeHHMM: "10:00" } }), changed: (s) => s.list().some((t) => t.title === "New") },
  { id: "#3 plugins", file: "plugins.json",
    good: (dir) => ({ version: 1, plugins: { "old-one": { id: "old-one", manifest: PLUGIN("old-one"), installDir: path.join(dir, "plugins-v2", "old-one"), source: "local", enabled: false, approvedPermissions: [] } } }),
    open: (dir) => createPluginRegistry({ dataDir: dir }),
    has: (s) => Boolean(s.get("old-one")), change: (s) => s.installFromManifest(PLUGIN("new-one"), { "index.html": "<p>hi</p>" }), changed: (s) => Boolean(s.get("new-one")) },
  { id: "sibling 1: machine quotas", file: "machine_quotas.json",
    good: () => ({ version: 1, localMachineId: "m_saved0001", machines: [{ machineId: "m_other0001", label: "Laptop", updatedAt: 5, providers: {} }] }),
    open: (dir) => createMachineQuotaStore({ dataDir: dir }),
    has: (s) => s.localMachineId() === "m_saved0001" && s.list().some((m) => m.machineId === "m_other0001"), change: (s) => s.upsert({ machineId: "m_new000001", providers: {} }), changed: (s) => s.list().some((m) => m.machineId === "m_new000001") },
  { id: "sibling 2: accounts", file: "accounts.json",
    good: (dir) => ({ version: 1, accounts: [{ id: "old", provider: "codex", label: "Old", configDir: path.join(dir, "a"), active: true, createdAt: 1 }], policy: { codex: { autoRotate: true, tosAcknowledged: true } } }),
    open: (dir) => createAccountStore({ dataDir: dir }),
    has: (s) => s.getActive("codex")?.id === "old" && s.getPolicy("codex").autoRotate === true, change: (s) => s.add({ provider: "claude", label: "New", configDir: path.join(path.dirname(s.file), "b") }), changed: (s) => s.list({ provider: "claude" }).length === 1 },
  { id: "sibling 3: paired phones", file: "remote_devices.json",
    good: () => ({ version: 1, devices: [{ deviceId: "old", label: "Phone", scopes: ["read"], tokenHash: crypto.createHash("sha256").update("old-phone-token-0001").digest("hex"), createdAt: 1, lastSeenAt: null, expiresAt: null, revokedAt: null }] }),
    open: (dir) => createDeviceTokenStore({ dataDir: dir }),
    has: (s) => s.verify("old-phone-token-0001")?.deviceId === "old", change: (s) => s.issue({ label: "New" }), changed: (s) => s.list().some((d) => d.label === "New") },
  { id: "sibling 4: shared projects", file: "peer_shares.json",
    good: () => ({ version: 1, invites: [], peers: [{ peerId: "old", peerLabel: "Old", projectId: "p1", tokenHash: HEX("a"), createdAt: 1, revoked: false, lastSeenAt: 1 }] }),
    open: (dir) => createPeerProjectRegistry({ dataDir: dir }),
    has: (s) => s.listPeers().some((p) => p.peerId === "old"), change: (s) => { const { code } = s.createInvite({ projectId: "p1" }); s.acceptInvite(code, { peerId: "new" }); }, changed: (s) => s.listPeers().some((p) => p.peerId === "new") },
  { id: "same mechanism: peer connections", file: "peer_sync.json",
    good: () => ({ version: 1, selfId: "p_saved00001", peers: [{ peerId: "old_peer", label: "Old", tokenHash: HEX("b"), createdAt: 1, revoked: false, lastSeenAt: 1 }], remotes: [], shared: [], received: {} }),
    open: (dir) => createPeerSyncState({ dataDir: dir }),
    has: (s) => s.view().selfId === "p_saved00001" && s.view().peers.some((p) => p.peerId === "old_peer"), change: (s) => s.share({ kind: "note", title: "New", body: "text" }), changed: (s) => s.view().shared.some((x) => x.title === "New") },
  { id: "sibling 5: web push", file: "remote_web_push.json",
    good: () => ({ version: 1, enabled: true, vapidPublicKey: "OLDPUBLIC", vapidPrivateKeyPem: "old private", subscriptions: [push("old")], updatedAt: 1 }),
    open: (dir) => createWebPushConfig(dir),
    has: (s) => s.view().vapidPublicKey === "OLDPUBLIC" && s.view().subscriptionCount >= 1, change: (s) => s.update({ enabled: true, subscription: push("new") }), changed: (s) => s.view().subscriptionCount >= 1 && s.view().enabled },
  { id: "S5 / sibling 6: Royal-Sky", file: "royal_sky.json",
    good: () => ({ version: 1, speakBack: false, showNumbers: true, workflows: [{ id: "old", name: "Old", lines: ["wait 100"], createdAt: 1 }] }),
    open: (dir) => createRoyalSky({ dataDir: dir }),
    has: (s) => s.snapshot().speakBack === false && s.snapshot().workflows.some((w) => w.name === "Old"), change: (s) => s.workflows.save({ name: "New", steps: "wait 200" }), changed: (s) => s.snapshot().workflows.some((w) => w.name === "New") },
  { id: "sibling 7: folders of this PC", file: "machine_local.json",
    good: () => ({ modelsDir: "C:\\Models" }), open: (dir) => openMachineLocal(dir),
    has: (s) => s.get().modelsDir === "C:\\Models", change: (s) => s.set({ localImageGenDir: "C:\\Pictures" }), changed: (s) => s.get().localImageGenDir === "C:\\Pictures" },
  { id: "sibling 8: storage ledger", file: "storage_hygiene.json", at: "cache",
    good: () => ({ version: 1, autoCleanBackups: true, recovery: { restoredFromLastGood: true } }),
    open: (dir) => ({ dir }), has: (s) => pendingRecovery(s.dir)?.restoredFromLastGood === true && readHygieneState(s.dir).autoCleanBackups === true,
    change: (s) => writeHygieneState(s.dir, { freedBytesTotal: 7 }), changed: (s) => readHygieneState(s.dir).freedBytesTotal === 7 },
  { id: "D3 interface memory", file: "ui_memory.json",
    good: () => ({ at: 5, values: { hmd_old: "1" } }), open: (dir) => createUiMemory(dir),
    has: (s) => s.read().values.hmd_old === "1", change: (s) => s.write({ hmd_new: "2" }), changed: (s) => s.read().values.hmd_new === "2" },
  { id: "#2 saved keys", file: "secrets.bin",
    good: (dir) => { const s = createKeyStore({ dataDir: dir, protector: "aes" }); return s.setKey("openaiApiKey", "o".repeat(30)).then(() => JSON.parse(fs.readFileSync(s.path, "utf8"))); },
    open: (dir) => createKeyStore({ dataDir: dir, protector: "aes" }),
    has: async (s) => (await s.getKey("openaiApiKey")) === "o".repeat(30), change: (s) => s.setKey("anthropicApiKey", "a".repeat(30)), changed: async (s) => (await s.getKey("anthropicApiKey")) === "a".repeat(30) },
];

async function setUp(s) {
  const dir = tempDir("rsds-v1110-store-"); const file = path.join(dir, s.at || "", s.file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const text = JSON.stringify(await s.good(dir), null, 2);
  return { dir, file, text };
}
const tryChange = async (s, store) => { try { await s.change(store); return null; } catch (e) { return e; } };

describe("v1.1.10 DAT-21: every store", () => {
  for (const s of STORES) {
    test(`${s.id}: a byte mark in front changes nothing`, async () => {
      const { dir, file, text } = await setUp(s); fs.writeFileSync(file, `\uFEFF${text}`);
      const store = s.open(dir);
      assert.ok(await s.has(store), "the saved content is loaded");
      assert.equal(await tryChange(s, store), null); assert.ok(await s.changed(s.open(dir))); assert.ok(await s.has(s.open(dir)), "both are saved");
      assert.deepEqual(copies(dir, s.file), []);
    });

    for (const code of ["EBUSY", "EPERM", "EACCES"]) test(`${s.id}: ${code} while it is opened refuses the change, and the next try keeps the old content`, async () => {
      const { dir, file, text } = await setUp(s); fs.writeFileSync(file, text);
      const release = hold(file, code);
      try {
        const store = s.open(dir); const e = await tryChange(s, store);
        release();
        assert.ok(refused(e), `409 with the code, not ${e?.status} ${e?.code} ${e?.message}`);
        assert.equal(fs.readFileSync(file, "utf8"), text, "not one byte of the file changed");
        assert.ok(await s.has(store), "readable again: the old content is there without a restart");
        assert.equal(await tryChange(s, store), null);
        const again = s.open(dir); assert.ok(await s.has(again)); assert.ok(await s.changed(again));
      } finally { release(); }
    });

    for (const [what, damage] of [["cut off", (t) => t.slice(0, Math.floor(t.length * 0.6))], ["of another shape", () => '"something else"'], ["empty", () => ""]]) test(`${s.id}: a file that is ${what} is copied before it is replaced`, async () => {
      const { dir, file, text } = await setUp(s); const bad = damage(text); fs.writeFileSync(file, bad);
      await quiet(async () => { const store = s.open(dir); assert.equal(await tryChange(s, store), null); assert.ok(await s.changed(store)); });
      const kept = copies(dir, s.file); assert.equal(kept.length, 1, "one copy"); assert.match(kept[0], /\.corrupt-\d+$/);
      assert.equal(fs.readFileSync(path.join(dir, "backups", kept[0]), "utf8"), bad, "the exact bytes");
      assert.ok(await s.changed(s.open(dir)));
    });

    test(`${s.id}: a damaged file that cannot be copied is not replaced`, async () => {
      const { dir, file, text } = await setUp(s); const bad = text.slice(0, 12); fs.writeFileSync(file, bad);
      fs.rmSync(path.join(dir, "backups"), { recursive: true, force: true }); fs.writeFileSync(path.join(dir, "backups"), "a file where the folder should be");
      const real = fs.writeFileSync; // on a disk without room the copy fails, wherever it goes
      fs.writeFileSync = function writeFileSync(f, ...rest) { if (typeof f === "string" && f.includes(".corrupt-")) throw Object.assign(new Error("ENOSPC: injected by the test"), { code: "ENOSPC" }); return real.call(this, f, ...rest); };
      try {
        const e = await quiet(async () => tryChange(s, s.open(dir)));
        assert.ok(refused(e), `409 with the code, not ${e?.status} ${e?.code} ${e?.message}`);
      } finally { fs.writeFileSync = real; }
      assert.equal(fs.readFileSync(file, "utf8"), bad);
    });
  }
});

describe("v1.1.10 DAT-21: the shared reader", () => {
  const open = (file, over = {}) => { let mem = []; const disk = createSafeJson({ file, what: "Your list", decode: (j, lost) => (Array.isArray(j) ? j : wrongShape()).filter((x) => typeof x === "string" || lost()), adopt: (v) => { mem = v || []; }, write: (v) => fs.writeFileSync(file, JSON.stringify(v)), log: () => {}, ...over }); return { disk, mem: () => mem, add(x) { disk.ready(); mem = [...mem, x]; disk.save(mem); } }; };

  test("a short lock is waited out, and a failed write does not leave a change that was never saved", () => {
    const file = path.join(tempDir("rsds-v1110-safe-"), "list.json"); fs.writeFileSync(file, '["a"]');
    const real = fs.readFileSync; let left = 2;
    fs.readFileSync = function readFileSync(f, ...rest) { if (f === file && left-- > 0) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); return real.call(this, f, ...rest); };
    let s; try { s = open(file); } finally { fs.readFileSync = real; }
    assert.equal(s.disk.status(), "ok"); assert.deepEqual(s.mem(), ["a"]);
    let full = true; const t = open(file, { write: (v) => { if (full) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); fs.writeFileSync(file, JSON.stringify(v)); } });
    assert.throws(() => t.add("b"), { code: "ENOSPC" }); t.disk.fresh(); assert.deepEqual(t.mem(), ["a"], "memory follows the file");
    full = false; t.add("c"); assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), ["a", "c"]);
  });

  test("single bad entries: the good ones load, and the whole file is copied before the first change only", () => {
    const dir = tempDir("rsds-v1110-safe-"); const file = path.join(dir, "list.json"); fs.writeFileSync(file, '["a",5]');
    const s = open(file); assert.deepEqual(s.mem(), ["a"]); assert.deepEqual(copies(dir, "list.json"), [], "reading writes nothing");
    s.add("b"); s.add("c");
    assert.equal(copies(dir, "list.json").length, 1); assert.equal(fs.readFileSync(path.join(dir, "backups", copies(dir, "list.json")[0]), "utf8"), '["a",5]');
  });

  test("the same damaged file, met at every start, is copied once; the helpers say what they are asked", () => {
    const dir = tempDir("rsds-v1110-safe-"); const file = path.join(dir, "list.json"); fs.writeFileSync(file, "[");
    for (let i = 0; i < 4; i++) open(file, { now: () => 1000 + i });
    assert.deepEqual(copies(dir, "list.json"), ["list.json.corrupt-1000"]); assert.equal(fs.readFileSync(file, "utf8"), "[", "never touched by reading");
    assert.equal(isPlainObject([]), false); assert.equal(isPlainObject({}), true); assert.equal(isStoreUnavailable(new Error("x")), false);
  });
});

describe("v1.1.10: what only one store has", () => {
  test("sibling 1: opening the usage store writes nothing while its file is busy, and makes up no new id", () => {
    const dir = tempDir("rsds-v1110-one-"); const file = path.join(dir, "machine_quotas.json"); const text = JSON.stringify({ version: 1, localMachineId: "m_saved0001", machines: [] }); fs.writeFileSync(file, text);
    const release = hold(file); let s;
    try { s = createMachineQuotaStore({ dataDir: dir }); assert.throws(() => s.localMachineId(), refused); } finally { release(); }
    assert.equal(fs.readFileSync(file, "utf8"), text); assert.equal(s.localMachineId(), "m_saved0001");
    const first = createMachineQuotaStore({ dataDir: tempDir("rsds-v1110-one-") }); assert.match(first.localMachineId(), /^m_/); assert.equal(createMachineQuotaStore({ dataDir: path.dirname(first.file) }).localMachineId(), first.localMachineId(), "a real first start saves its id");
  });

  test("sibling 3: nobody gets in while the list is unreadable, a pairing code is not used up, and a revoke that could not be saved still holds", () => {
    const dir = tempDir("rsds-v1110-one-"); const { token, deviceId } = createDeviceTokenStore({ dataDir: dir }).issue({}); const file = path.join(dir, "remote_devices.json");
    const release = hold(file); const s = createDeviceTokenStore({ dataDir: dir }); const pairing = createPairingManager(); const { pin } = pairing.issuePin();
    try {
      assert.equal(s.verify(token), null); assert.throws(() => s.revoke(deviceId), refused);
      const r = handleRemotePair({ pairing, devices: s, body: { pin }, clientIp: "10.0.0.9", headers: {} }); assert.equal(r.status, 409); assert.equal(r.body.reason, "store_unavailable");
    } finally { release(); }
    assert.equal(handleRemotePair({ pairing, devices: s, body: { pin }, clientIp: "10.0.0.9", headers: {} }).status, 200, "the same code works now");
    assert.equal(s.verify(token).deviceId, deviceId);
    const real = fs.renameSync; fs.renameSync = () => { throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); };
    try { assert.throws(() => s.revoke(deviceId), { code: "ENOSPC" }); } finally { fs.renameSync = real; }
    assert.equal(s.verify(token), null, "revoked for this run, also after the file was read again");
  });

  test("sibling 6: workflows this version cannot read stay in the file through every save, and are not shown", () => {
    const dir = tempDir("rsds-v1110-one-"); const file = path.join(dir, "royal_sky.json");
    const strange = [{ id: "next", name: "From a newer version", lines: ["teleport 5"], extra: { a: 1 } }, { nothing: true }];
    fs.writeFileSync(file, JSON.stringify({ version: 1, speakBack: true, showNumbers: false, workflows: [strange[0], { id: "ok", name: "Ok", lines: ["wait 1"], createdAt: 1 }, strange[1]] }));
    const sky = createRoyalSky({ dataDir: dir }); assert.deepEqual(sky.snapshot().workflows.map((w) => w.name), ["Ok"]);
    sky.settings({ speakBack: false }); sky.workflows.save({ name: "New", steps: "wait 2" }); sky.workflows.remove("ok");
    const saved = JSON.parse(fs.readFileSync(file, "utf8")).workflows; assert.deepEqual(saved.slice(-2), strange); assert.equal(saved.length, 3); assert.equal(saved[0].name, "New");
    assert.throws(() => compileWorkflow("teleport 5"));
  });

  test("sibling 8: while the ledger is busy or damaged no backup is pruned and the last-good copy stays", async () => {
    const dir = tempDir("rsds-v1110-one-"); const file = path.join(dir, "cache", "storage_hygiene.json"); fs.mkdirSync(path.dirname(file)); const good = JSON.stringify({ version: 1, autoCleanBackups: true }); fs.writeFileSync(file, good);
    assert.equal(rotationPause(dir), null);
    const paused = async (why) => { assert.ok(rotationPause(dir), why); assert.match((await pruneBackups(dir)).skipped[0].reason, /can be read again/); assert.equal((await refreshLastGoodDb({ dataDir: dir, db: {} })).ok, false); assert.equal((await enforceBackupRetention(dir)).skipped, "initial-cleanup-gate"); };
    const release = hold(file); try { await paused("busy"); assert.throws(() => writeHygieneState(dir, { freedBytesTotal: 1 }), refused); } finally { release(); }
    assert.equal(fs.readFileSync(file, "utf8"), good);
    fs.writeFileSync(file, "{"); await paused("damaged");
    const s = quiet(() => writeHygieneState(dir, { freedBytesTotal: 1 })); assert.equal(s.autoCleanBackups, false); assert.equal(s.notice.kind, "ledger-damaged"); assert.ok(s.lastLastGoodAt > 0); assert.equal(rotationPause(dir), null);
  });

  test("#2, #11b: no new master key while a saved key needs the old one, and reading never writes", async () => {
    const dir = tempDir("rsds-v1110-one-"); const keyFile = path.join(dir, "secrets.key"); const open = () => createKeyStore({ dataDir: dir, protector: "aes" });
    await open().setKey("openaiApiKey", "o".repeat(30)); const key = fs.readFileSync(keyFile, "utf8"); const box = fs.readFileSync(path.join(dir, "secrets.bin"), "utf8");
    for (const damage of [() => fs.rmSync(keyFile), () => fs.writeFileSync(keyFile, "short")]) {
      damage(); const before = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, "utf8") : null; const s = open();
      await assert.rejects(s.getKey("openaiApiKey"), refused); await assert.rejects(s.setKey("anthropicApiKey", "a".repeat(30)), refused); assert.throws(() => loadMasterKey(keyFile), refused);
      assert.equal(fs.existsSync(keyFile) ? fs.readFileSync(keyFile, "utf8") : null, before, "no key was made up"); assert.equal(fs.readFileSync(path.join(dir, "secrets.bin"), "utf8"), box);
    }
    fs.writeFileSync(keyFile, key); assert.equal(await open().getKey("openaiApiKey"), "o".repeat(30), "putting the file back is enough");
    const release = hold(keyFile); try { await assert.rejects(open().setKey("openaiApiKey", "p".repeat(30)), refused); } finally { release(); } assert.equal(fs.readFileSync(keyFile, "utf8"), key);
    // nothing saved needs it: a damaged key file is copied, and a new key is made
    const s = open(); await s.clearKey("openaiApiKey"); fs.writeFileSync(keyFile, "short"); await s.setKey("openaiApiKey", "q".repeat(30));
    assert.equal(copies(dir, "secrets.key").length, 1); assert.equal(await open().getKey("openaiApiKey"), "q".repeat(30));
  });

  test("#2: a busy file is no 'no key saved', and two saves at once keep both", async () => {
    const dir = tempDir("rsds-v1110-one-"); const s = createKeyStore({ dataDir: dir, protector: "aes" });
    await Promise.all([s.setKey("openaiApiKey", "o".repeat(30)), s.setKey("anthropicApiKey", "a".repeat(30)), s.setBlob("higgsfieldOAuth", "bundle")]);
    const release = hold(s.path); try { const t = createKeyStore({ dataDir: dir, protector: "aes" }); await assert.rejects(t.getKey("openaiApiKey"), refused); await assert.rejects(t.getBlob("higgsfieldOAuth"), refused); assert.equal(t.has("openaiApiKey"), false); } finally { release(); }
    const t = createKeyStore({ dataDir: dir, protector: "aes" }); assert.deepEqual(t.status(), { hasOpenAiKey: true, hasAnthropicKey: true }); assert.equal(await t.getBlob("higgsfieldOAuth"), "bundle");
  });

  test("#11c, #11d: names every object inherits are no plugin, no kind and no server; .rdp is never opened", () => {
    const dir = tempDir("rsds-v1110-one-"); const s = createPluginRegistry({ dataDir: dir });
    for (const id of ["constructor", "__proto__", "toString"]) {
      assert.equal(s.get(id), null); assert.equal(s.frameDocument(id), null); assert.equal(s.uninstall(id), false);
      for (const fn of [s.reload, s.disable, s.approveAndEnable]) assert.throws(() => fn(id), /unknown plugin/);
      assert.throws(() => toggleExtension({}, { kind: id, id: "x", enabled: true }), /kind must be one of/);
    }
    assert.equal(s.installFromManifest(PLUGIN("constructor"), { "index.html": "x" }).id, "constructor", "it is an allowed id"); assert.equal(createPluginRegistry({ dataDir: dir }).list().length, 1);
    assert.throws(() => upsertCustomMcp(dir, { action: "delete", name: "constructor" }), /unknown custom MCP server/);
    for (const n of ["work.rdp", "WORK.RDP", "work.rdp. "]) assert.equal(isBlockedTarget(`C:\\x\\${n}`), true, n);
  });

  test("sibling 7: the short forms read and write the same file", () => { const dir = tempDir("rsds-v1110-one-"); openMachineLocal(dir).set({ a: "1", b: "2" }); openMachineLocal(dir).set({ a: null }); assert.deepEqual(readMachineLocal(dir), { b: "2" }); });
});

describe("v1.1.10 B1, B2: the browser's lists", () => {
  const seed = (raw, bom = "") => { const dir = tempDir("rsds-v1110-browser-"); const file = path.join(dir, "browser_data.json"); const text = bom + (typeof raw === "string" ? raw : JSON.stringify(raw)); fs.writeFileSync(file, text); return { dir, file, text }; };
  const kept = (dir) => copies(dir, "browser_data.json");

  test("a byte mark in front changes nothing, and no copy is made", () => {
    const { dir } = seed({ v: 1, bookmarks: [{ id: "a", url: "https://a.example/", title: "A", folder: "", favicon: "", createdAt: 1 }] }, "\uFEFF");
    const s = createBrowserStore({ dataDir: dir }); assert.equal(s.getBookmarks().bookmarks.length, 1); s.addBookmark({ url: "https://b.example/" }); assert.deepEqual(kept(dir), []);
  });

  test("B1: the same page in two folders survives a start with a busy file", () => {
    const { dir } = seed({ v: 1, bookmarks: ["Work", "Home"].map((folder) => ({ id: folder, url: "https://a.example/", title: "A", folder, favicon: "", createdAt: 1 })) });
    let busy = true; const s = createBrowserStore({ dataDir: dir, readImpl: (...a) => { if (busy) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); return fs.readFileSync(...a); } });
    // v1.1.11 (B5): a refused change is never made later. It is made again by the user, and both saved folders are still there
    assert.throws(() => s.addBookmark({ url: "https://a.example/", folder: "New" }), refused); busy = false; s.flush();
    assert.deepEqual(createBrowserStore({ dataDir: dir }).getBookmarks().folders, ["Home", "Work"], "nothing is added behind the user's back");
    s.addBookmark({ url: "https://a.example/", folder: "New" }); assert.deepEqual(createBrowserStore({ dataDir: dir }).getBookmarks().folders, ["Home", "New", "Work"]);
  });

  test("B2: one wrong value costs that value only, every list works, and the original is copied", () => {
    const { dir, text } = seed({ v: 1,
      history: [{ id: "h1", url: "https://a.example/", title: 5, visitedAt: "x", visitCount: 2 }, { id: "h2", url: 7 }, null, "row", { id: "h3", url: "https://ok.example/", title: "Fine", favicon: "", visitedAt: 9, visitCount: 1 }],
      bookmarks: [{ id: "b1", url: "https://a.example/", title: { a: 1 }, folder: ["x"], createdAt: 1 }, { id: 5, url: "https://b.example/", title: "B", folder: "F" }],
      downloads: [{ id: "d1", name: "a.zip", state: "exploded", receivedBytes: "9", startedAt: null }, { name: 5 }], settings: { homepage: 5, trackingPrevention: "strict", newTabUrl: "ftp://bad" }, siteZoom: [], sitePermissions: "x", googleProfile: 3 });
    const s = createBrowserStore({ dataDir: dir });
    assert.deepEqual(s.getHistory({ q: "fine" }).items.map((h) => h.id), ["h3"]); assert.deepEqual(s.getHistory().items.map((h) => [h.id, h.title, h.visitedAt, h.visitCount]), [["h1", "", 0, 2], ["h3", "Fine", 9, 1]]);
    const { bookmarks, folders } = s.getBookmarks(); assert.deepEqual(folders, ["F"]); assert.equal(bookmarks.length, 2); assert.ok(bookmarks.every((b) => typeof b.id === "string" && typeof b.title === "string"));
    assert.deepEqual(s.getDownloads().items.map((d) => [d.id, d.state, d.receivedBytes]), [["d1", "failed", 0]]); assert.equal(s.getSettings().settings.trackingPrevention, "strict");
    s.mergeUnifiedImport({ bookmarks: [{ url: "https://c.example/", title: "C" }] });
    assert.equal(kept(dir).length, 1); assert.equal(fs.readFileSync(path.join(dir, "backups", kept(dir)[0]), "utf8"), text);
    assert.equal(createBrowserStore({ dataDir: dir }).getBookmarks().bookmarks.length, 3); assert.equal(kept(dir).length, 1, "repaired once");
  });

  test("a file from an older version, without some fields, is no damage", () => {
    const { dir } = seed({ v: 1, history: [{ id: "h", url: "https://a.example/" }], bookmarks: [{ url: "https://a.example/", title: "A" }], downloads: [{ name: "x" }] });
    const s = createBrowserStore({ dataDir: dir }); assert.equal(s.getBookmarks().bookmarks.length, 1); s.addBookmark({ url: "https://b.example/" }); assert.deepEqual(kept(dir), []);
  });
});
