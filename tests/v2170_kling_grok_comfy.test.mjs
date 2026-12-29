// v2.17.0: Kling with the user's own key (MED-11), the Grok Build 2.0 adapter, and the checked ComfyUI templates (MED-07).
// Kling and ComfyUI are pretend ones and Grok is a small script: no request leaves this PC and nothing is ever paid.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { COMFY_TEMPLATES, checkWorkflow, templatesReady } from "../server/comfy_templates.mjs";
import { AMD_NOTICE, checkpointsOf, parseWorkflow } from "../server/comfy_bridge.mjs";
import { resolveCouncil, teamFromLegacy } from "../server/council_presets.mjs";
import { buildExtraProviders, discoverExtraCli, extraCliSignedIn, extraCliStatus } from "../server/discovery.mjs";
import { EXTRA_CLI_SPECS } from "../server/extra_clis.mjs";
import { createKeyStore } from "../server/keystore.mjs";
import { createMediaRoutes } from "../server/media_routes.mjs";
import { createMediaStudio } from "../server/media_studio.mjs";
import { isPaidMcpDef, paidMcpDenyNames } from "../server/paid_mcp.mjs";
import { KLING_API, KLING_MODELS, buildKlingRequest, klingPrice, pictureSize, readTask } from "../server/provider_kling.mjs";
import * as runners from "../server/runners.mjs";
import { StateStore } from "../server/state_store.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2170-")); const closers = []; let seq = 0;
after(async () => { for (const c of closers.reverse()) { try { await c(); } catch { /* closed */ } } fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
const until = async (fn, what) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > 8000) throw new Error(`never happened: ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const code = async (p) => { try { await p; return "ok"; } catch (e) { return e.code || e.message; } };
const KEY = "kling-test-key-0123456789abcdefghij"; const KEY2 = "kling-other-key-0123456789abcdefghi";
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom", "latin1"), Buffer.alloc(200, 7)]);
/** The head of a PNG of any size: enough for the type and the size check. */
const png = (w, h) => { const b = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };

/** A pretend Kling. `submit` picks how the paid request ends; every task it really took is in `tasks`. */
function fakeKling() {
  const k = { calls: [], tasks: [], submit: "ok", keys: [KEY, KEY2], state: "processing", billing: [{ charge_type: "unit", amount: "4", currency: "" }] };
  k.paid = () => k.calls.filter((c) => c.method === "POST").length;
  k.fetch = async (url, o = {}) => {
    const u = new URL(url); const key = String(o.headers?.authorization || "").replace("Bearer ", ""); const body = o.body ? JSON.parse(o.body) : null;
    assert.equal(u.origin, KLING_API); assert.equal(o.redirect, "manual"); assert.ok(!url.includes(key), "the key is never in an address"); k.calls.push({ method: o.method, path: u.pathname, query: u.searchParams, body });
    const json = (v, status = 200) => new Response(JSON.stringify(v), { status });
    if (!k.keys.includes(key)) return json({ code: 1002, message: `bad key ${key}` }, 401);
    if (o.method === "POST") {
      if (k.hold) await new Promise((r) => { k.go = r; });
      if (k.submit === "refused") return json({ code: 1102, message: "resource pack exhausted" }, 429);
      const t = { id: `task-${k.tasks.length + 1}00`, external_id: body.options.external_task_id }; k.tasks.push(t);
      if (k.submit === "lost") throw new TypeError("socket hang up"); if (k.submit === "500") return json({ code: 5000, message: "oops" }, 500);
      return json({ code: 0, message: "ok", data: { id: t.id, status: "submitted" } });
    }
    const hit = k.tasks.filter((t) => t.id === u.searchParams.get("task_ids") || t.external_id === u.searchParams.get("external_task_ids"));
    return json({ code: 0, data: hit.map((t) => ({ ...t, status: k.state, message: k.state === "failed" ? "content risk" : "", outputs: k.state === "succeeded" ? [{ type: "video", url: "https://cdn.example.com/a.mp4" }] : [], billing: k.state === "succeeded" ? k.billing : [] })) });
  };
  return k;
}
async function studio(k = fakeKling(), { shot = {}, key = KEY, protocol = () => "normal", o = { heavyWorkers: new Set(), waiting: 0, updateHold: null, heavyActive() { return this.heavyWorkers.size; }, wakeGuardWaiters() {} }, comfy = null } = {}) {
  const dataDir = path.join(root, `d${++seq}`); const proj = path.join(root, `p${seq}`); fs.mkdirSync(dataDir); fs.mkdirSync(proj); const store = new StateStore({ dataDir, storage: "json", swarmStatePath: path.join(dataDir, "s.json") }); closers.push(() => store.close?.());
  const pid = store.addProject({ name: "Demo", path: proj }).id; const clock = { t: Date.now() }; const refreshed = []; const opened = [];
  /** One start of the app on the same data. */
  const make = () => { const keystore = createKeyStore({ dataDir, protector: "aes" }); const m = createMediaStudio({ store, dataDir, homeDir: proj, keystore, orchestrator: () => o, listRuns: () => [], checkHardware: async () => ({ ok: true }), getProtocol: protocol, refreshSecrets: async () => void refreshed.push(keystore.has("klingApiKey")), now: () => clock.t, fetchImpl: k.fetch, paidPoll: { firstMs: 1e7 }, comfyLimits: { pollMs: 5, lostPollMs: 10, cancelWaitMs: 60 }, ...(comfy ? { comfyFetch: comfy.fetch } : {}), openOutput: async (u) => { opened.push(u); return Object.assign(Readable.from([MP4]), { headers: {} }); } }); closers.push(() => m.close()); return m; };
  const m = make(); if (key) await m.kling.saveKey(key); k.calls.length = 0; const b = m.lib.boards.create({ projectId: pid }); const s = m.lib.shots.create({ projectId: pid, boardId: b.id, shot: { title: "A", action: "A fox in the snow", durationSec: 5, ...shot } });
  const ask = { projectId: pid, shotId: s.id, model: "kling-3.0-turbo", resolution: "720p" };
  return { m, make, k, pid, s, ask, clock, store, dataDir, refreshed, opened, o, runs: () => m.lib.runs.list(pid), go: async () => { const x = await m.kling.offer(ask); return m.kling.submit({ ...ask, approval: x.approval }); } };
}

describe("Kling: the key", () => {
  test("encrypted on disk, known to the scrubber, and never in an answer or the database", async () => {
    const x = await studio(); const disk = fs.readdirSync(x.dataDir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => fs.readFileSync(path.join(f.parentPath, f.name)));
    assert.ok(disk.length > 1 && disk.every((b) => !b.includes(KEY)), "no file of the data folder holds the key in the clear"); assert.deepEqual(x.refreshed, [true]);
    const c = await x.m.connections(); assert.equal(c.kling.hasKey, true); assert.equal(c.kling.checked.ok, true); assert.ok(!JSON.stringify(c).includes(KEY)); assert.equal(await createKeyStore({ dataDir: x.dataDir, protector: "aes" }).getKey("klingApiKey"), KEY);
    assert.deepEqual(createKeyStore({ dataDir: x.dataDir, protector: "aes" }).status(), { hasOpenAiKey: false, hasAnthropicKey: false }); const off = await x.m.kling.clearKey(); assert.equal(off.hasKey, false); assert.equal(await code(x.m.kling.offer(x.ask)), "no_key");
  });
  test("a key Kling refuses is not saved, keeps the working one, and is not repeated in the error", async () => {
    const x = await studio(); await assert.rejects(x.m.kling.saveKey("kling-wrong-key-0123456789abcdef"), (e) => e.status === 400 && !e.message.includes("wrong-key")); assert.equal(await code(x.m.kling.saveKey("short")), "bad_key"); assert.equal((await x.m.connections()).kling.hasKey, true); assert.equal(await code(x.m.kling.offer(x.ask)), "ok");
    x.k.keys = []; await assert.rejects(x.m.kling.offer(x.ask), (e) => e.code === "bad_key" && !e.message.includes(KEY)); assert.equal(x.k.paid(), 0, "a dead key is found out before the click");
  });
  test("without a key the website handoff still works and nothing is asked of Kling", async () => { const x = await studio(fakeKling(), { key: null }); const h = x.m.handoff({ projectId: x.pid, shotId: x.s.id, site: "kling" }); assert.match(h.url, /^https:\/\/app\.klingai\.com/); assert.match(h.prompt, /fox/); assert.equal(await code(x.m.kling.submit({ ...x.ask, approval: "x" })), "no_key"); assert.equal(x.k.calls.length, 0); });
});

describe("Kling: click to spend", () => {
  test("the price is in Kling units, with the dollar figure called approximate", async () => {
    const p = klingPrice({ model: "kling-3.0-turbo", resolution: "720p", durationSec: 5 }); assert.deepEqual([p.units, p.label], [4, "Spend 4 Kling units"]); assert.match(p.notice, /0\.8 per second, 5 seconds/); assert.match(p.notice, /\$0\.56/); assert.match(p.notice, /approximate and depends on your plan/); assert.ok(!/\b(?:free|unlimited)\b/i.test(JSON.stringify(p)));
    assert.equal(klingPrice({ model: "kling-4.0-flash", resolution: "720p", durationSec: 7 }).units, 4.2, "no rounding noise"); assert.throws(() => klingPrice({ model: "kling-9", resolution: "720p", durationSec: 5 })); assert.throws(() => klingPrice({ model: "kling-4.0-flash", resolution: "4k", durationSec: 5 }));
    const x = await studio(); const o = await x.m.kling.offer(x.ask); assert.deepEqual([o.price.units, o.quantity, x.k.paid()], [4, 1, 0]);
  });
  test("one click, one request; three clicks at once still pay once", async () => {
    const x = await studio(); const o = await x.m.kling.offer(x.ask); const c = await Promise.all([0, 1, 2].map(() => code(x.m.kling.submit({ ...x.ask, approval: o.approval })))); assert.deepEqual(c.sort(), ["approval_gone", "approval_gone", "ok"]); assert.deepEqual([x.k.paid(), x.runs().length, x.runs()[0].status], [1, 1, "submitted"]);
    assert.equal(await code(x.m.kling.submit({ ...x.ask, approval: o.approval })), "approval_gone"); assert.equal(x.k.paid(), 1);
    const sent = x.k.calls.find((q) => q.method === "POST"); assert.equal(sent.path, "/text-to-video/kling-3.0-turbo"); assert.deepEqual(sent.body.settings, { resolution: "720p", aspect_ratio: "16:9", duration: 5 }); assert.equal(sent.body.options.external_task_id, x.runs()[0].id);
  });
  test("no approval, an edit, other settings, another key, two minutes: nothing is sent", async () => {
    const x = await studio(); for (const a of [undefined, null, "", 7, true]) await assert.rejects(x.m.kling.submit({ ...x.ask, approval: a }), (e) => e.status === 403 && e.code === "needs_click");
    const say = async (change, more = {}) => { const o = await x.m.kling.offer(x.ask); await change(); return code(x.m.kling.submit({ ...x.ask, ...more, approval: o.approval })); };
    assert.equal(await say(() => x.m.lib.shots.update(x.s.id, { action: "A wolf" })), "approval_changed"); assert.equal(await say(() => {}, { resolution: "1080p" }), "approval_changed"); assert.equal(await say(() => {}, { model: "kling-4.0" }), "approval_changed"); assert.equal(await say(() => { x.clock.t += 121_000; }), "approval_expired"); assert.equal(await say(() => x.m.kling.saveKey(KEY2)), "approval_gone"); assert.equal(x.k.paid(), 0);
  });
  test("an approval does not survive a restart, and a restart sends nothing by itself", async () => {
    const x = await studio(); const o = await x.m.kling.offer(x.ask); await x.m.close(); const again = x.make(); again.overview(x.pid); assert.equal(await code(again.kling.submit({ ...x.ask, approval: o.approval })), "approval_gone"); assert.equal(x.k.paid(), 0);
  });
  test("a restart in the middle of sending: unknown, found again under our own number, never paid twice", async () => {
    const x = await studio(); x.k.hold = true; const o = await x.m.kling.offer(x.ask); const p = x.m.kling.submit({ ...x.ask, approval: o.approval }).catch(() => null); await until(() => x.k.go, "sent"); assert.equal(x.runs()[0].status, "submitting", "on the books before the answer");
    const again = x.make(); const row = again.overview(x.pid).runs[0]; assert.deepEqual([row.status, row.canCheck, row.canClose], ["unknown", true, true]); assert.match(row.message, /not sent again/); assert.ok(!/not started/i.test(row.message)); assert.equal(await code(again.kling.offer(x.ask)), "unknown_open");
    x.k.go(); await p; again.lib.runs.update(row.id, { status: "unknown", jobId: null }); x.k.state = "succeeded"; const done = await again.checkRun(row.id); assert.deepEqual([done.status, done.message, x.k.paid()], ["done", "Kling took 4 Kling units.", 1]);
  });
  test("a lost answer and a server error are unknown, sent once, and can be looked up or closed", async () => {
    for (const how of ["lost", "500"]) {
      const x = await studio(); x.k.submit = how; const r = await x.go(); assert.deepEqual([r.status, r.canCheck, r.canClose, x.k.paid()], ["unknown", true, true, 1], how); assert.ok(!/not started/i.test(r.message)); assert.equal(await code(x.m.kling.offer(x.ask)), "unknown_open"); const c = await x.m.checkRun(r.id);
      assert.equal(c.status, "submitted", "Kling had it after all"); x.k.state = "succeeded"; assert.equal((await x.m.checkRun(r.id)).status, "done"); x.k.submit = "ok"; assert.equal(await code(x.m.kling.offer(x.ask)), "ok", how); assert.equal(x.k.paid(), 1, how);
    }
  });
  test("a clear refusal is a clean failure: nothing was started, and the next run is not held back", async () => {
    const x = await studio(); x.k.submit = "refused"; const r = await x.go(); assert.deepEqual([r.status, x.k.paid()], ["failed", 1]); assert.match(r.message, /cannot pay for it right now: resource pack exhausted\. The generation was not started\.$/); x.k.submit = "ok"; assert.equal(await code(x.m.kling.offer(x.ask)), "ok");
  });
  test("the finished clip joins its shot; a failed one says why; an unreadable state stays unknown", async () => {
    const x = await studio(); const r = await x.go(); assert.equal(r.canClose, false); assert.equal((await x.m.checkRun(r.id)).status, "submitted"); x.k.state = "???"; assert.equal((await x.m.checkRun(r.id)).status, "unknown"); x.k.state = "succeeded"; const d = await x.m.checkRun(r.id); assert.equal(d.status, "done"); assert.deepEqual(x.opened, ["https://cdn.example.com/a.mp4"]); assert.equal(x.m.lib.shots.get(x.s.id).selectedTakeId, d.assetIds[0]);
    const y = await studio(); const f = await y.go(); y.k.state = "failed"; const g = await y.m.checkRun(f.id); assert.equal(g.status, "failed"); assert.match(g.message, /content risk/); assert.throws(() => y.m.stopRun(f.id), /Kling's website/);
    assert.deepEqual(readTask({ id: 5, status: "succeeded", outputs: [{ type: "video", url: "http://x/a.mp4" }, { type: "cover", url: "https://x/a.png" }] }).urls, [], "only https videos"); assert.equal(readTask({}).state, "unclear");
  });
  test("END NOW holds every new run back, also between the price and the click", async () => { let p = "normal"; const x = await studio(fakeKling(), { protocol: () => p }); const o = await x.m.kling.offer(x.ask); p = "end_now"; assert.equal(await code(x.m.kling.submit({ ...x.ask, approval: o.approval })), "held_back"); await x.m.stopAll(); p = "normal"; assert.equal(await code(x.m.kling.submit({ ...x.ask, approval: o.approval })), "approval_gone"); assert.equal(x.k.paid(), 0); });
  test("what Kling cannot do is said before the click; a start frame goes along without a format", async () => {
    const base = { prompt: "a fox", model: "kling-3.0-turbo", resolution: "720p", aspect: "16:9", durationSec: 5 }; const bad = (o) => { try { buildKlingRequest({ ...base, ...o }); return "ok"; } catch (e) { return e.code; } };
    assert.deepEqual([bad({}), bad({ durationSec: 2 }), bad({ durationSec: 5.5 }), bad({ durationSec: 16 }), bad({ aspect: "21:9" }), bad({ aspect: "21:9", model: "kling-4.0" }), bad({ resolution: "4k" })], ["ok", "bad_duration", "bad_duration", "bad_duration", "bad_aspect", "ok", "bad_resolution"]);
    const pic = (w, h, mime = "image/png") => ({ picture: { mime, bytes: png(w, h) } }); assert.deepEqual([bad(pic(800, 600)), bad(pic(200, 600)), bad(pic(3000, 600)), bad(pic(800, 600, "image/webp"))], ["ok", "bad_picture", "bad_picture", "bad_picture"]);
    const r = buildKlingRequest({ ...base, negative: "blur", ...pic(800, 600) }); assert.equal(r.path, "/image-to-video/kling-3.0-turbo"); assert.equal(r.body.settings.aspect_ratio, undefined); assert.deepEqual(r.body.contents.map((c) => c.type), ["prompt", "first_frame"]); assert.match(r.prompt, /a fox\nAvoid: blur/); assert.ok(!r.body.contents[1].url.startsWith("data:"));
    assert.deepEqual(pictureSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 2, 88, 3, 32, 3, 0, 0])), { width: 800, height: 600 }); assert.ok(KLING_MODELS.every((m) => m.rates.length && m.minSec < m.maxSec));
  });
});

describe("Kling: bees never spend", () => {
  test("every Kling route answers 403 to a bee, to a server without the desktop sign-on and to a call without the window's token", async () => {
    const asked = []; const kling = Object.fromEntries(["saveKey", "clearKey", "offer", "submit"].map((n) => [n, () => { asked.push(n); return {}; }])); const media = () => ({ higgsfieldEnabled: true, kling, changed() {} });
    const call = (p, headers, o = { authOn: true }) => createMediaRoutes({ media, readBody: async () => ({}), send() {}, sendFileStream() {}, ...o })({ method: "POST", headers }, { on() {} }, new URL(`http://x/api/v2/media/kling/${p}`)); const window_ = { "x-royalswarm-token": "t" };
    for (const p of ["key", "key-clear", "offer", "submit"]) {
      for (const h of ["x-royalswarm-local-image-token", "x-royalswarm-browser-token"]) await assert.rejects(call(p, { ...window_, [h]: "b" }), (e) => e.status === 403, `${p} ${h}`);
      for (const authOn of [undefined, false, null, 1]) await assert.rejects(call(p, window_, { authOn }), (e) => e.status === 403, `${p} ${authOn}`); await assert.rejects(call(p, {}), (e) => e.status === 403, p);
    }
    assert.deepEqual(asked, []); await call("submit", window_); assert.deepEqual(asked, ["submit"]);
  });
  test("Kling's tool servers count as paid, words that only sound like it do not", () => {
    for (const [d, n] of [[{ url: "https://mcp.klingai.com/sse" }, "video"], [{ command: "npx", args: ["kling-mcp"] }, "v"], [{ url: "https://x.example" }, "my-kling"], [{ env: { U: "https://api-singapore.klingai.com" } }, "v"]]) assert.equal(isPaidMcpDef(d, n), true, JSON.stringify(d)); assert.equal(isPaidMcpDef({ command: "npx", args: ["sparkling-notes"] }, "darkling"), false); assert.ok(paidMcpDenyNames().includes("kling"));
  });
});

describe("Grok Build 2.0", () => {
  const grok = { id: "grok", cli: "grok", runner: "extra", label: "Grok Build", binPath: "grok" };
  test("a worker run: documented flags, prompt in a private file, no MCP tool, no shell", () => {
    const inv = runners.buildRunInvocation({ provider: grok, fullPrompt: "do the thing", model: "grok-build-2" }); try {
      assert.deepEqual(inv.args.slice(0, -1), ["--no-auto-update", "--output-format", "streaming-json", "--always-approve", "--deny", "MCPTool", "--model", "grok-build-2", "--prompt-file"]); assert.equal(fs.readFileSync(inv.args.at(-1), "utf8"), "do the thing"); assert.deepEqual([inv.stdinText, inv.parserKind], [null, "grok"]);
    } finally { inv.promptFile.cleanup(); } assert.equal(fs.existsSync(inv.promptFile.file), false);
  });
  test("read-only and council work is refused, with the reason said", () => {
    assert.equal(EXTRA_CLI_SPECS.grok.supportsReadOnly, false); assert.throws(() => runners.buildRunInvocation({ provider: grok, fullPrompt: "look", readOnly: true }), (e) => e.code === "read_only_unsupported");
    const p = buildExtraProviders({ grok: { found: true, available: true, path: "grok" }, cursor: { found: true, available: true, path: "cursor-agent" } }, { env: { XAI_API_KEY: "k", CURSOR_API_KEY: "k" }, home: root, exists: () => false }); assert.deepEqual([p.grok.available, p.grok.noReadOnly, p.grok.readOnlyReason], [true, true, "no verified read-only mode"]); assert.equal(p.cursor.noReadOnly, undefined);
    const providers = { grok: { ...p.grok, prio: "burn" }, cursor: { ...p.cursor, prio: "burn" } }; const c = resolveCouncil({ council: { presets: teamFromLegacy(["grok", "cursor"]) }, providers }); assert.deepEqual([c.seats.map((s) => s.id), c.out.map((o) => [o.id, o.reason]), c.canStart], [["cursor"], [["grok", "no verified read-only mode"]], false]);
  });
  test("Cursor is untouched", () => { const s = EXTRA_CLI_SPECS.cursor; assert.deepEqual([s.parser, s.promptFlag, s.supportsReadOnly, s.binaries], ["claude", null, true, ["cursor-agent", "cursor"]]); const i = runners.buildRunInvocation({ provider: { cli: "cursor", runner: "extra", binPath: "cursor-agent" }, fullPrompt: "hi" }); assert.deepEqual([i.args, i.stdinText, i.promptFile], [["--print", "--output-format", "stream-json"], "hi", null]); assert.deepEqual([...s.buildReadOnlyArgs("x").args], ["--print", "--output-format", "stream-json", "--mode", "ask"]); });
  test("not installed: a line of text, no process and no installer", async () => {
    const [row] = extraCliStatus({}, { env: {}, home: root }).filter((x) => x.id === "grok"); assert.deepEqual([row.installed, row.status], [false, "not_installed"]); assert.match(row.installHint, /x\.ai\/cli/); assert.match(row.installHint, /never runs an installer/);
    for (const f of ["extra_clis", "discovery", "runners", "cli_watcher", "v2_routes"]) assert.doesNotMatch(fs.readFileSync(new URL(`../server/${f}.mjs`, import.meta.url), "utf8"), /install\.(?:ps1|sh)\b|\|\s*iex\b|Invoke-Expression/i, f); assert.match(extraCliStatus({ grok: { found: true, path: "grok", version: "1.4.0" } }, { env: {}, home: root }).find((x) => x.id === "grok").note, /older Grok/);
  });
  test("found where xAI's installer puts it, and signed in through its own file", () => {
    const home = path.join(root, "home"); const bin = path.join(home, ".grok", "bin"); fs.mkdirSync(bin, { recursive: true }); const file = path.join(bin, process.platform === "win32" ? "grok.exe" : "grok"); fs.writeFileSync(file, ""); assert.equal(discoverExtraCli("grok", { env: {}, home, skipPath: true }).path, file);
    assert.equal(extraCliSignedIn("grok", { env: {}, home }), false); fs.writeFileSync(path.join(home, ".grok", "auth.json"), "{}"); assert.equal(extraCliSignedIn("grok", { env: {}, home }), true);
  });
  test("its stream: text in pieces, thoughts, tools, usage and the end; errors stay errors", () => {
    const run = (...l) => { const p = runners.createStreamParser("grok"); const out = l.flatMap((e) => p.push(typeof e === "string" ? e : JSON.stringify(e))); return { out, ...p.finish() }; };
    const r = run({ type: "thought", data: "hm" }, { type: "thought", data: "m" }, { type: "text", data: "I will " }, { type: "text", data: "look." }, { type: "tool_call", toolCallId: "1", title: "Read a.js", kind: "read", toolName: "read_file", rawInput: { path: "a.js" } }, { type: "tool_call_update", toolCallId: "1", status: "completed" }, { type: "text", data: "Done." }, { type: "end", stopReason: "EndTurn", sessionId: "s1", num_turns: 2, total_cost_usd: 0.02, usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 } });
    assert.deepEqual([r.text, r.isError, r.sessionId], ["I will look.\n\nDone.", false, "s1"]); assert.deepEqual([r.usage.inputTokens, r.usage.outputTokens, r.usage.cacheReadTokens, r.usage.costUsd, r.usage.cumulative], [10, 5, 3, 0.02, true]); assert.deepEqual(r.out.filter((e) => e.type === "tool"), [{ type: "tool", name: "read_file", detail: "a.js" }]); assert.equal(r.out.find((e) => e.type === "thinking").text, "hmm");
    assert.equal(run({ type: "error", message: "no credits" }).isError, true); assert.equal(run({ type: "max_turns_reached" }).isError, true); assert.equal(run("plain", "lines").text, "plain\nlines");
  });
});

// ==== ComfyUI templates ====
/** /object_info as a real ComfyUI describes its own nodes; `modern` writes lists the newer way. */
function objectInfo({ checkpoints = ["demo.safetensors"], modern = false, without = [] } = {}) {
  const list = (v) => (modern ? ["COMBO", { options: v }] : [v, {}]); const any = (...n) => Object.fromEntries(n.map((x) => [x, ["ANY"]])); const node = (required) => ({ python_module: "nodes", input: { required } });
  const info = { CheckpointLoaderSimple: node({ ckpt_name: list(checkpoints) }), CLIPTextEncode: node(any("text", "clip")), EmptyLatentImage: node(any("width", "height", "batch_size")), KSampler: node({ ...any("model", "seed", "steps", "cfg", "positive", "negative", "latent_image", "denoise"), sampler_name: list(["euler", "ddim"]), scheduler: list(["normal", "karras"]) }), VAEDecode: node(any("samples", "vae")), VAEEncode: node(any("pixels", "vae")), SaveImage: node(any("images", "filename_prefix")), LoadImage: node({ image: list(["old.png"]) }), ImageScale: node({ ...any("image", "width", "height"), upscale_method: list(["nearest-exact", "lanczos"]), crop: list(["disabled", "center"]) }) };
  for (const n of without) delete info[n]; return info;
}
function fakeComfy(info = objectInfo()) {
  const c = { info, graphs: [], running: [], history: {}, interrupted: [], auto: true, calls: [] };
  c.finish = (id) => { c.running = c.running.filter((x) => x !== id); c.history[id] = { status: { status_str: "success" }, outputs: { 7: { images: [{ filename: "a.png", subfolder: "", type: "output" }] } } }; };
  c.fetch = async (url, o = {}) => {
    const u = new URL(url); c.calls.push(u.pathname); const json = (v) => new Response(JSON.stringify(v)); const b = typeof o.body === "string" ? JSON.parse(o.body) : null;
    if (u.pathname === "/system_stats") return json({ system: { comfyui_version: "0.9" }, devices: [{ name: "cuda:0 AMD Radeon RX 7800 XT : native", type: "cuda", vram_total: 16 * 1024 ** 3 }] }); if (u.pathname === "/object_info") return json(c.info); if (u.pathname === "/queue") return json({ queue_running: c.running.map((id, i) => [i, id]), queue_pending: [] });
    if (u.pathname === "/prompt") { const id = `prompt-${c.graphs.push(b.prompt)}-abcdef`; c.running.push(id); if (c.auto) setTimeout(() => c.finish(id), 10); return json({ prompt_id: id }); } if (u.pathname.startsWith("/history/")) { const id = u.pathname.split("/")[2]; return json(c.history[id] ? { [id]: c.history[id] } : {}); }
    if (u.pathname === "/interrupt") { c.interrupted.push(b.prompt_id); c.running = []; return json({}); } if (u.pathname === "/upload/image") return json({ name: "up.png", subfolder: "" }); if (u.pathname === "/view") return new Response(png(1, 1)); return new Response("{}", { status: 404 });
  };
  return c;
}
describe("ComfyUI templates", () => {
  const check = (id, info) => { const t = COMFY_TEMPLATES.find((x) => x.id === id); return checkWorkflow(parseWorkflow(t.graph), info, { template: true }); };
  test("all three fit a plain ComfyUI, in both ways it writes its lists", () => { for (const modern of [false, true]) { const r = templatesReady(objectInfo({ modern })); assert.equal(r.starter, true); assert.deepEqual(r.templates, COMFY_TEMPLATES.map((t) => ({ id: t.id, ok: true, problems: [] }))); assert.deepEqual(checkpointsOf(objectInfo({ modern })), ["demo.safetensors"]); } assert.equal(COMFY_TEMPLATES.length, 3); });
  test("a missing node, checkpoint, model file or option is named in plain words", () => {
    const a = check("starter_restyle", objectInfo({ without: ["ImageScale", "VAEEncode"] })); assert.deepEqual([a.ok, a.missing], [false, ["ImageScale", "VAEEncode"]]); assert.match(a.problems.join(), /does not have the nodes ImageScale, VAEEncode\. Update ComfyUI/); assert.equal(check("starter_image", objectInfo({ without: ["ImageScale"] })).ok, true, "only what this template uses");
    for (const modern of [false, true]) { const b = check("starter_character_sheet", objectInfo({ checkpoints: [], modern })); assert.equal(b.ok, false); assert.deepEqual(b.problems, ["ComfyUI has no checkpoint model yet. Put one into its models/checkpoints folder, then check again."]); }
    const wf = parseWorkflow({ 1: { class_type: "LoraLoader", inputs: { lora_name: "ink.safetensors", t: "{{prompt}}" } } }); const c = checkWorkflow(wf, { LoraLoader: { input: { required: { lora_name: [["other.safetensors"]], model: ["MODEL"] } } } }); assert.deepEqual(c.problems, ["The model file ink.safetensors is missing. It belongs in ComfyUI's models/loras folder."], "an imported workflow is judged by nodes and model files only");
    const info = objectInfo(); info.KSampler.input.required.sampler_name = [["ddim"]]; info.SaveImage.input.required.format = ["STRING"]; assert.match(check("starter_image", info).problems[0], /KSampler does not offer "euler", SaveImage also asks for "format"/); assert.equal(check("starter_image", {}).ok, false);
  });
  test("Check ComfyUI lists each template and stays honest about an AMD card", async () => { const s = await studio(fakeKling(), { comfy: fakeComfy(objectInfo({ without: ["ImageScale"] })) }); const r = await s.m.checkComfy(); assert.deepEqual(r.templates.map((t) => t.ok), [true, false, true]); assert.equal(r.device.notice, AMD_NOTICE); const c = await s.m.connections(); assert.deepEqual(c.comfy.templates.map((t) => t.needsFrame), [false, true, false]); assert.ok(!/cuda/i.test(JSON.stringify([r, c.comfy.templates]))); });
  test("a template that cannot run never reaches the queue or the GPU", async () => {
    const c = fakeComfy(objectInfo({ without: ["EmptyLatentImage"] })); const s = await studio(fakeKling(), { comfy: c }); const run = (x) => s.m.startComfy({ projectId: s.pid, shotId: s.s.id, checkpoint: "demo.safetensors", ...x }); await assert.rejects(run({}), (e) => e.code === "missing_nodes" && /node EmptyLatentImage/.test(e.message));
    c.info = objectInfo({ checkpoints: [] }); await assert.rejects(run({ workflowId: "starter_character_sheet" }), (e) => e.code === "missing_models" && /models\/checkpoints/.test(e.message)); c.info = objectInfo(); assert.equal(await code(run({ checkpoint: "gone.safetensors" })), "bad_model"); assert.equal(await code(run({ workflowId: "starter_restyle" })), "no_frame");
    assert.deepEqual([c.graphs.length, s.o.heavyWorkers.size, s.m.lease.status(), s.m.activeCount()], [0, 0, null, 0]);
  });
  test("a character sheet and a restyle hold the one GPU lease while they run and give it back", async () => {
    const c = fakeComfy(); c.auto = false; const s = await studio(fakeKling(), { comfy: c }); const pic = await s.m.lib.assets.importBytes({ projectId: s.pid, dataUrl: `data:image/png;base64,${png(1, 1).toString("base64")}` }); s.m.lib.shots.update(s.s.id, { startFrameId: pic.id });
    for (const [i, id] of ["starter_character_sheet", "starter_restyle"].entries()) {
      const r = await s.m.startComfy({ projectId: s.pid, shotId: s.s.id, workflowId: id, checkpoint: "demo.safetensors" }); await until(() => c.graphs.length === i + 1, "queued"); assert.deepEqual([s.o.heavyWorkers.size, s.m.lease.status().state], [1, "held"]); const g = c.graphs[i]; assert.ok(!JSON.stringify(g).includes("{{"), "every slot is filled"); assert.match(g[2].inputs.text, /fox in the snow/); if (i) assert.deepEqual([g[8].inputs.image, g[5].inputs.denoise], ["up.png", 0.6]); else assert.match(g[2].inputs.text, /front view, side view, back view/);
      c.finish(`prompt-${i + 1}-abcdef`); await until(() => s.m.lib.runs.get(r.id).status === "done", "done"); await until(() => !s.m.lease.status(), "released"); assert.equal(s.o.heavyWorkers.size, 0);
    }
  });
  test("Stop and END NOW cut a template off, interrupt only our job and free the GPU", async () => {
    let p = "normal"; const c = fakeComfy(); c.auto = false; const s = await studio(fakeKling(), { comfy: c, protocol: () => p }); const run = () => s.m.startComfy({ projectId: s.pid, shotId: s.s.id, workflowId: "starter_character_sheet", checkpoint: "demo.safetensors" });
    const a = await run(); await until(() => c.graphs.length === 1 && c.calls.some((x) => x.startsWith("/history")), "running"); s.m.stopRun(a.id); await until(() => s.m.activeCount() === 0, "stopped"); assert.equal(s.m.lib.runs.get(a.id).status, "stopped"); const b = await run(); await until(() => c.graphs.length === 2, "second"); p = "end_now"; await s.m.stopAll("end_now");
    assert.deepEqual([c.interrupted, s.m.lib.runs.get(b.id).status, s.o.heavyWorkers.size, s.m.lease.status()], [["prompt-1-abcdef", "prompt-2-abcdef"], "stopped", 0, null]); assert.equal(await code(run()), "held_back");
  });
});
