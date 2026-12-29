// v2.16.0: import from a project or chat (MED-09), export on the graphics card (MED-10), upscaling, picture batches, four-block
// plans and project templates. Every program, network answer and graphics card in here is a stand-in; only temp folders are used.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { STARTER_IMAGE, parseWorkflow } from "../server/comfy_bridge.mjs";
import { CPU_ENCODERS, GPU_ENCODERS, cpuVideoArgs, exportCodec, gpuVideoArgs } from "../server/ffmpeg_gpu_export.mjs";
import { startServer } from "../server/index.mjs";
import { batchItems } from "../server/media_batch.mjs";
import { findEntries, freeName } from "../server/media_import.mjs";
import { createMediaStudio } from "../server/media_studio.mjs";
import { UPSCALER_EXE, UPSCALER_PACK, UPSCALE_MODELS, pictureSize, unzipNamed } from "../server/media_upscale.mjs";
import { NO_MUST_HAVE, TEMPLATE_FILES, createPlanTemplates, planMarkdown, planTextProblem } from "../server/plan_templates.mjs";
import { StateStore } from "../server/state_store.mjs";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
/** A PNG header with this size; nobody in here decodes the picture itself. */
const png = (w, h) => { const b = Buffer.alloc(64, 1); PNG.copy(b, 0, 0, 24); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom", "latin1"), Buffer.alloc(200, 7)]);
const INFO = "Input #0, mov\n  Duration: 00:00:04.50, start: 0.0\n  Stream #0:0: Video: h264, yuv420p, 1280x720 [SAR 1:1], 24 fps\n";
const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2160-")); const closers = []; let seq = 0;
after(async () => { for (const c of closers) { try { await c(); } catch { /* closed */ } } fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
const until = async (fn, what) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > 8000) throw new Error(`never happened: ${what}`); await new Promise((r) => setTimeout(r, 5)); } };
const code = async (p) => { try { await (typeof p === "function" ? p() : p); return "ok"; } catch (e) { return e.code || e.message; } };
/** Every file below a folder with its content hash: equal lists mean nothing was written. */
const snapshot = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => { const p = path.join(e.parentPath, e.name); return `${path.relative(dir, p)} ${crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex")} ${fs.statSync(p).mtimeMs}`; }).sort();
const hive = () => ({ heavyWorkers: new Set(), updateHold: null, heavyActive() { return this.heavyWorkers.size; }, wakeGuardWaiters() {} });

/** A pretend FFmpeg. `encoders`: what it lists; `dead`: encoders whose test fails; `broken`: encoders that fail on a whole export. */
function fakeFf({ encoders = ["libx264", "libx265", "h264_amf", "hevc_amf", "h264_nvenc"], dead = [], broken = [], hang = [] } = {}) {
  const f = { log: [], onRun: () => {} };
  f.spawnImpl = (_file, args) => {
    const c = new EventEmitter(); c.pid = 990_000 + ++seq; c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); let over = false; const end = (n) => { if (over) return; over = true; c.emit("exit", n); c.emit("close", n); }; c.kill = () => { setImmediate(() => end(null)); return true; };
    setImmediate(() => {
      if (args.includes("-encoders")) { c.stdout.emit("data", ` V..... = Video\n ------\n${encoders.map((e) => ` V....D ${e.padEnd(20)} demo`).join("\n")}\n`); return end(0); } if (args.includes("-version")) { c.stdout.emit("data", "ffmpeg version 9.9-test"); return end(0); }
      if (args.at(-2) === "-i") { c.stderr.emit("data", INFO); return end(1); }
      const encoder = args[args.lastIndexOf("-c:v") + 1]; const trial = args.at(-1) === "-"; f.log.push(`${trial ? "test" : "export"} ${encoder}`); f.onRun(encoder, trial);
      if (trial) return end(dead.includes(encoder) ? 1 : 0); if (hang.includes(encoder)) return undefined; if (broken.includes(encoder)) { c.stderr.emit("data", "[enc] the driver went away\n"); return end(1); }
      c.stdout.emit("data", "out_time_us=2000000\n"); fs.writeFileSync(args.at(-1), MP4); return end(0);
    });
    return c;
  };
  return f;
}
function fakeComfy() {
  const c = { running: [], history: {}, graphs: [], most: 0, auto: true, calls: 0 }; const node = { python_module: "nodes", input: { required: {} } };
  c.info = { ...Object.fromEntries(parseWorkflow(STARTER_IMAGE.graph).classes.map((k) => [k, node])), CheckpointLoaderSimple: { python_module: "nodes", input: { required: { ckpt_name: [["demo.safetensors"]] } } } };
  c.fetch = async (url, o = {}) => {
    c.calls++; const u = new URL(url); const json = (v, status = 200) => new Response(JSON.stringify(v), { status }); const b = typeof o.body === "string" ? JSON.parse(o.body) : null;
    if (u.pathname === "/system_stats") return json({ system: {}, devices: [{ name: "Demo", type: "cuda", vram_total: 1e10 }] }); if (u.pathname === "/object_info") return json(c.info); if (u.pathname === "/queue") return json({ queue_running: c.running.map((id, i) => [i, id, {}]), queue_pending: [] });
    if (u.pathname === "/prompt") { const id = `prompt-${c.graphs.push(b.prompt)}-abcdef`; c.running.push(id); c.most = Math.max(c.most, c.running.length); if (c.auto) setTimeout(() => { c.running = c.running.filter((x) => x !== id); c.history[id] = c.fail ? { status: { status_str: "error", messages: [] }, outputs: {} } : { status: { status_str: "success" }, outputs: { 7: { images: [{ filename: "a.png", subfolder: "", type: "output" }] } } }; }, 8); return json({ prompt_id: id }); }
    if (u.pathname.startsWith("/history/")) { const id = u.pathname.split("/")[2]; return json(c.history[id] ? { [id]: c.history[id] } : {}); } if (u.pathname === "/interrupt") { c.running = c.running.filter((x) => x !== b.prompt_id); return json({}); } if (u.pathname === "/view") return new Response(PNG); return json({}, 404);
  };
  return c;
}
function studio({ ff = fakeFf(), comfy = fakeComfy(), local = null, upscale = {}, storage = "json", check = async () => ({ ok: true }) } = {}) {
  const n = ++seq; const dataDir = path.join(root, `d${n}`); const proj = path.join(root, `p${n}`); fs.mkdirSync(dataDir); fs.mkdirSync(proj); const store = new StateStore({ dataDir, storage, swarmStatePath: path.join(dataDir, "s.json") }); const pid = store.addProject({ name: "Demo", path: proj }).id;
  const o = hive(); const machine = {}; const ctl = { protocol: "normal" };
  const m = createMediaStudio({ store, dataDir, homeDir: proj, keystore: { getBlob: async () => null }, orchestrator: () => o, listRuns: () => [], checkHardware: check, getProtocol: () => ctl.protocol, getMachine: () => machine, setMachine: (p) => Object.assign(machine, p), localImage: () => local, ffmpegOptions: { find: () => path.join(root, "ffmpeg.exe"), spawnImpl: ff.spawnImpl }, comfyFetch: comfy.fetch, comfyLimits: { pollMs: 4, lostPollMs: 8, cancelWaitMs: 60 }, upscaleOptions: upscale });
  closers.push(async () => { await m.close(); await store.close?.(); }); const board = m.lib.boards.create({ projectId: pid });
  const put = async (buf, name) => { const p = path.join(root, `${++seq}-${name}`); fs.writeFileSync(p, buf); return m.lib.assets.importPickedFile({ projectId: pid, path: p }); };
  return { m, o, ctl, store, pid, proj, dataDir, board, machine, put, shot: (x = {}) => m.lib.shots.create({ projectId: pid, boardId: board.id, shot: { title: "S", action: "A fox", ...x } }), ended: (id) => until(() => { const r = m.lib.runs.get(id); return r.status !== "running" && !m.activeCount() ? r : null; }, "the run ends") };
}

const STORY = "# The Last Keeper\n\n## Characters\n- **Mara**: a tall keeper with grey braids\n- Tom: a young sailor\n\n### Ada\nLook: short red hair\nOutfit: a yellow coat\n\n## Scenes\n### 1. The storm\nWaves hit the tower.\n\n## Notes\nNothing here.\n\nCharacter: Old Finn\nLook: a white beard\n\nEXT. HARBOR - DAWN\nA boat arrives.\n";
describe("import (MED-09)", () => {
  test("characters and scenes are found with their line; code and other text are not", () => {
    const got = findEntries(STORY).map((x) => [x.kind, x.line, x.entry.name || x.entry.title]);
    assert.deepEqual(got, [["character", 4, "Mara"], ["character", 5, "Tom"], ["character", 7, "Ada"], ["scene", 12, "The storm"], ["character", 18, "Old Finn"], ["scene", 21, "EXT. HARBOR - DAWN"]]);
    const ada = findEntries(STORY)[2].entry; assert.deepEqual([ada.look, ada.outfit], ["short red hair", "a yellow coat"]);
    assert.deepEqual(findEntries("```js\nCharacter: x\n```\nJust a text about a scene that was nice.\n"), []); assert.equal(findEntries('{"characters":[{"name":"Io","look":"blue"}],"scenes":[{"title":"One","action":"Go"}]}', { json: true }).length, 2); assert.deepEqual(findEntries("not json", { json: true }), []);
    const taken = new Set(["mara", "mara (2)"]); assert.equal(freeName("Mara", taken, 80), "Mara (3)"); assert.ok(taken.has("mara (3)")); assert.equal(freeName("x".repeat(80), new Set(["x".repeat(80)]), 80).length, 80);
  });
  for (const storage of ["json", "sqlite"]) test(`a preview and a cancel write nothing at all (${storage})`, async () => {
    const s = studio({ storage }); fs.writeFileSync(path.join(s.proj, "story.md"), STORY); const t = s.store.addThread({ projectId: s.pid, title: "Ideas" }); s.store.addMessage(t.id, { role: "user", text: "Character: Nell\nLook: green eyes" }); s.m.overview(s.pid); await s.store.flush?.(); await new Promise((r) => setTimeout(r, 400));
    const rows = () => JSON.stringify([s.m.lib.bible.list(s.pid), s.m.lib.shots.list(s.pid), s.m.lib.boards.list(s.pid)]); const files = () => [...snapshot(s.dataDir), ...snapshot(s.proj)]; const [r0, f0] = [rows(), files()];
    s.m.importer.sources({ projectId: s.pid }); const p = await s.m.importer.preview({ projectId: s.pid, from: "project", id: s.pid }); const c = await s.m.importer.preview({ projectId: s.pid, from: "chat", id: t.id }); assert.deepEqual([p.items.length, c.items.length], [6, 1]);
    assert.deepEqual(s.m.importer.cancel({ previewId: p.previewId }), { cancelled: true }); assert.equal(await code(() => s.m.importer.confirm({ projectId: s.pid, previewId: p.previewId, itemIds: [p.items[0].id] })), "stale_preview"); assert.deepEqual([rows(), files()], [r0, f0]);
  });
  test("a confirmed import saves only the ticked entries, keeps what is there and names every source", async () => {
    const s = studio(); fs.writeFileSync(path.join(s.proj, "story.md"), STORY); const mine = s.m.lib.bible.create({ projectId: s.pid, kind: "character", entry: { name: "Mara", look: "my own words", locked: true } }); const shot = s.shot({ title: "The storm", action: "Mine" });
    const p = await s.m.importer.preview({ projectId: s.pid, from: "project", id: s.pid }); const by = (n) => p.items.find((x) => x.name === n); assert.deepEqual([by("Mara").exists, by("Tom").exists, by("The storm").exists], [true, false, true]); assert.deepEqual([by("Mara").source.file, by("Mara").source.line], ["story.md", 4]); assert.match(by("Mara").source.label, /story\.md, line 4/);
    assert.equal(await code(() => s.m.importer.confirm({ projectId: s.pid, previewId: p.previewId, itemIds: [] })), "nothing_ticked"); assert.equal(await code(() => s.m.importer.confirm({ projectId: s.pid, previewId: p.previewId, itemIds: ["c99"] })), "nothing_ticked");
    const r = s.m.importer.confirm({ projectId: s.pid, previewId: p.previewId, itemIds: [by("Mara").id, by("The storm").id], boardId: s.board.id }); assert.deepEqual(r.renamed, [{ from: "Mara", to: "Mara (2)" }, { from: "The storm", to: "The storm (2)" }]);
    assert.deepEqual(s.m.lib.bible.list(s.pid).map((b) => b.name), ["Mara", "Mara (2)"]); assert.deepEqual(s.m.lib.bible.get(mine.id), mine); assert.deepEqual(s.m.lib.shots.get(shot.id), shot); assert.equal(s.m.lib.bible.get(r.entries[0].id).importedFrom.line, 4); assert.match(s.m.lib.shots.list(s.pid)[1].notes, /story\.md, line 12/);
    assert.equal(await code(() => s.m.importer.confirm({ projectId: s.pid, previewId: p.previewId, itemIds: [by("Tom").id] })), "stale_preview", "one preview, one import");
  });
  test("a chat names message and speaker; without a board one is made; a failed save keeps nothing", async () => {
    const s = studio(); const t = s.store.addThread({ projectId: s.pid, title: "Ideas" }); s.store.addMessage(t.id, { role: "user", text: "Hello" }); const msg = s.store.addMessage(t.id, { role: "queen", text: "Scene 1: The lake\nA fox waits.\n\nCharacter: Nell\nLook: green eyes" });
    const p = await s.m.importer.preview({ projectId: s.pid, from: "chat", id: t.id }); assert.deepEqual(p.items.map((x) => [x.kind, x.source.messageId, x.source.threadId]), [["scene", msg.id, t.id], ["character", msg.id, t.id]]); assert.match(p.items[0].source.label, /message 2 from Queen Bee/);
    const addShot = s.m.lib.shots.create; s.m.lib.shots.create = () => { throw new Error("disk"); }; await code(() => s.m.importer.confirm({ projectId: s.pid, previewId: p.previewId, itemIds: p.items.map((x) => x.id).reverse() })); assert.deepEqual([s.m.lib.bible.list(s.pid).length, s.m.lib.boards.list(s.pid).length], [0, 1]); s.m.lib.shots.create = addShot;
    const r = s.m.importer.confirm({ projectId: s.pid, previewId: p.previewId, itemIds: p.items.map((x) => x.id) }); assert.equal(r.board.title, "Imported scenes"); assert.equal(r.shots[0].boardId, r.board.id); assert.equal(await code(s.m.importer.preview({ projectId: s.pid, from: "disk", id: "C:/" })), "bad_source");
  });
});

describe("export on the graphics card (MED-10)", () => {
  const ready = async (o) => { const s = studio(o); s.m.lib.shots.addTake(s.shot({ durationSec: 4 }).id, (await s.put(PNG, "a.png")).id); return { ...s, go: (x = {}) => s.m.startReel({ projectId: s.pid, boardId: s.board.id, engine: "gpu", ...x }) }; };
  test("H.264 and HEVC only: AV1 is an error everywhere", async () => {
    for (const bad of ["av1", "AV1", "av1_amf", "libaom-av1", "vp9", ""]) assert.throws(() => exportCodec(bad), { code: "bad_codec" }, bad); assert.deepEqual([exportCodec(), exportCodec("H.265"), exportCodec("HEVC")], ["h264", "hevc", "hevc"]); assert.throws(() => gpuVideoArgs("h264", "av1_amf"), { code: "bad_codec" });
    assert.ok(!/av1/i.test(JSON.stringify([GPU_ENCODERS, CPU_ENCODERS]))); assert.ok(cpuVideoArgs("hevc").includes("hvc1") && gpuVideoArgs("hevc", "hevc_amf").includes("hvc1")); const ff = fakeFf(); const s = await ready({ ff }); assert.equal(await code(s.go({ codec: "av1" })), "bad_codec"); assert.deepEqual([ff.log, s.o.heavyWorkers.size], [[], 0]);
  });
  test("the lease is held for the test and the encode, and is free afterwards", async () => {
    for (const [codec, want] of [["h264", "h264_amf"], ["hevc", "hevc_amf"]]) {
      const ff = fakeFf(); const s = await ready({ ff }); const held = []; ff.onRun = () => held.push(s.m.lease.status()?.state); const r = await s.go({ codec }); const end = await s.ended(r.id);
      assert.deepEqual([end.status, ff.log, held], ["done", [`test ${want}`, `export ${want}`], ["held", "held"]]); assert.deepEqual([s.m.lease.status(), s.o.heavyWorkers.size], [null, 0]); assert.match(end.message, /graphics card/);
      await s.ended((await s.go({ codec })).id); assert.deepEqual(ff.log.slice(2), [`export ${want}`], "a working encoder is tested once");
    }
  });
  test("a forced failure falls back once to the processor, with the lease already free", async () => {
    for (const [codec, gpu, cpu] of [["h264", "h264_amf", "libx264"], ["hevc", "hevc_amf", "libx265"]]) {
      const ff = fakeFf({ broken: [gpu] }); const s = await ready({ ff }); const held = []; ff.onRun = () => held.push(Boolean(s.m.lease.status())); const end = await s.ended((await s.go({ codec })).id);
      assert.deepEqual([end.status, ff.log, held], ["done", [`test ${gpu}`, `export ${gpu}`, `export ${cpu}`], [true, true, false]]); assert.match(end.message, /processor instead/); assert.equal(s.o.heavyWorkers.size, 0); assert.deepEqual(fs.readdirSync(s.m.lib.stagingDir), []);
    }
    const ff = fakeFf({ broken: ["h264_amf", "libx264"] }); const s = await ready({ ff }); assert.equal((await s.ended((await s.go()).id)).status, "failed"); assert.deepEqual(ff.log, ["test h264_amf", "export h264_amf", "export libx264"], "never a third time");
  });
  test("an encoder that is listed but does not work is passed over; none at all means the processor", async () => {
    const ff = fakeFf({ dead: ["h264_amf"] }); const s = await ready({ ff }); await s.ended((await s.go()).id); assert.deepEqual(ff.log, ["test h264_amf", "test h264_nvenc", "export h264_nvenc"]);
    const none = fakeFf({ encoders: ["libx264"] }); const t = await ready({ ff: none }); assert.equal((await t.ended((await t.go()).id)).status, "done"); assert.deepEqual(none.log, ["export libx264"]); assert.equal((await t.ended((await t.go({ codec: "hevc" })).id)).status, "failed"); assert.equal(t.o.heavyWorkers.size, 0);
  });
  test("a busy GPU is an answer; a stop is final and frees everything; the processor stays the default", async () => {
    const ff = fakeFf({ hang: ["h264_amf"] }); const s = await ready({ ff }); s.o.heavyWorkers.add("wrk_1"); assert.equal(await code(s.go()), "gpu_busy"); assert.deepEqual([ff.log, s.m.activeCount()], [[], 0]); s.o.heavyWorkers.clear();
    const r = await s.go(); await until(() => ff.log.includes("export h264_amf"), "encoding"); assert.equal(s.m.lease.status().state, "held"); await s.m.stopAll(); assert.equal((await s.ended(r.id)).status, "stopped"); assert.deepEqual([ff.log.at(-1), s.m.lease.status(), s.o.heavyWorkers.size], ["export h264_amf", null, 0]);
    const cpu = fakeFf(); const t = await ready({ ff: cpu }); t.o.heavyWorkers.add("wrk_1"); assert.equal((await t.ended((await t.go({ engine: undefined })).id)).status, "done"); assert.deepEqual(cpu.log, ["export libx264"]);
  });
});

/** A small real ZIP, so the reader is tested against the real format. */
function zip(files) {
  const parts = []; const dir = []; let at = 0;
  for (const [name, data, method = 8] of files) { const body = method ? zlib.deflateRawSync(data) : data; const n = Buffer.from(name); const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(method, 8); l.writeUInt32LE(body.length, 18); l.writeUInt32LE(data.length, 22); l.writeUInt16LE(n.length, 26); const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(method, 10); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42); parts.push(l, n, body); dir.push(c, n); at += 30 + n.length + body.length; }
  const d = Buffer.concat(dir); const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(d.length, 12); e.writeUInt32LE(at, 16); return Buffer.concat([...parts, d, e]);
}
describe("upscaling", () => {
  const archive = zip([...UPSCALER_PACK.files.map((f, i) => [f, Buffer.from(`file ${i} ${f}`), i % 2 ? 8 : 0]), ["../evil.exe", Buffer.from("no")], ["input.jpg", Buffer.from("no")]]); const pack = { ...UPSCALER_PACK, bytes: archive.length, sha256: crypto.createHash("sha256").update(archive).digest("hex") };
  const install = (dir) => { for (const f of UPSCALER_PACK.files) { const p = path.join(dir, ...f.split("/")); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, "x"); } return path.join(dir, UPSCALER_EXE); };
  function fakeUp({ mode = "ok" } = {}) { const f = { calls: [], mode }; f.spawnImpl = (file, args) => { const c = new EventEmitter(); c.pid = 980_000 + ++seq; c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); f.calls.push({ file, args }); f.onRun?.(); c.kill = () => { setImmediate(() => c.emit("close", null)); return true; }; setImmediate(() => { if (f.mode === "hang") return; c.stderr.emit("data", "50.00%\n"); if (f.mode === "ok") { const s = Number(args[args.indexOf("-s") + 1]); fs.writeFileSync(args[args.indexOf("-o") + 1], png(64 * s, 48 * s)); } c.emit("close", f.mode === "ok" ? 0 : 1); }); return c; }; return f; }

  test("nothing is downloaded by looking, by asking for a picture or without the licence", async () => {
    const asked = []; const s = studio({ upscale: { pack, fetchImpl: async (u) => { asked.push(u); throw new Error("x"); }, platform: "win32" } }); const a = await s.put(png(64, 48), "a.png"); s.m.overview(s.pid); const c = await s.m.connections(); assert.deepEqual([c.upscaler.ready, c.upscaler.downloading], [false, false]); assert.match(c.upscaler.licence.text, /BSD 3-Clause/); assert.match(c.upscaler.setup, /not on this PC yet/);
    assert.equal(await code(s.m.startUpscale({ projectId: s.pid, assetId: a.id, scale: 2 })), "upscaler_missing"); for (const x of [undefined, {}, { confirmed: true }, { confirmed: "true", licence: pack.id }, { licence: pack.id }, { confirmed: true, licence: "other" }]) assert.equal(await code(() => s.m.upscaler.install(x)), "licence"); assert.deepEqual([asked, fs.existsSync(path.join(s.dataDir, "upscaler")), s.o.heavyWorkers.size], [[], false, 0]);
  });
  test("the click fetches one fixed file, checks it and unpacks only the named parts", async () => {
    const asked = []; const s = studio({ upscale: { pack, platform: "win32", fetchImpl: async (u) => { asked.push(new URL(u).hostname); return asked.length === 1 ? new Response(null, { status: 302, headers: { location: "https://release-assets.githubusercontent.com/x" } }) : new Response(archive); } } }); s.m.upscaler.install({ confirmed: true, licence: pack.id }); assert.equal(await code(() => s.m.upscaler.install({ confirmed: true, licence: pack.id })), "busy");
    await until(() => !s.m.upscaler.status().downloading, "installed"); const st = s.m.upscaler.status(); assert.deepEqual([st.ready, st.scales.map((x) => x.scale), asked], [true, [2, 4], ["github.com", "release-assets.githubusercontent.com"]]); assert.deepEqual(fs.readdirSync(path.join(s.dataDir, "upscaler"), { recursive: true }).filter((f) => /\./.test(f)).map((f) => f.replace(/\\/g, "/")).sort(), [...UPSCALER_PACK.files].sort()); assert.ok(!fs.existsSync(path.join(s.dataDir, "evil.exe")));
    for (const [answer, want] of [[async () => new Response(Buffer.concat([archive.subarray(0, -1), Buffer.from("!")])), /not the expected file/], [async () => new Response(null, { status: 302, headers: { location: "https://example.com/x" } }), /unknown address/]]) { const t = studio({ upscale: { pack, platform: "win32", fetchImpl: answer } }); t.m.upscaler.install({ confirmed: true, licence: pack.id }); await until(() => !t.m.upscaler.status().downloading, "refused"); assert.match(t.m.upscaler.status().problem, want); assert.ok(!t.m.upscaler.status().ready); }
    assert.throws(() => unzipNamed(Buffer.from("no zip"), ["a"]), { code: "bad_archive" }); assert.throws(() => unzipNamed(archive, ["missing.exe"]), { code: "bad_archive" });
  });
  test("x2 and x4 run under the lease and join the shot; failure and stop free the GPU and leave no file", async () => {
    const f = fakeUp(); const s = studio({ upscale: { spawnImpl: f.spawnImpl } }); install(path.join(s.dataDir, "upscaler")); const a = await s.put(png(64, 48), "a.png"); const shot = s.shot(); const held = []; f.onRun = () => held.push(s.m.lease.status()?.state);
    for (const scale of [2, 4]) { const end = await s.ended((await s.m.startUpscale({ projectId: s.pid, shotId: shot.id, assetId: a.id, scale })).id); assert.equal(end.status, "done"); const out = s.m.lib.assets.get(end.assetIds[0]); assert.deepEqual([out.width, out.height, out.origin], [64 * scale, 48 * scale, "Real-ESRGAN"]); assert.equal(s.m.lib.shots.get(shot.id).selectedTakeId, out.id); assert.equal(f.calls.at(-1).args[f.calls.at(-1).args.indexOf("-n") + 1], UPSCALE_MODELS[scale].model); }
    assert.deepEqual([held, s.o.heavyWorkers.size], [["held", "held"], 0]); assert.equal(await code(s.m.startUpscale({ projectId: s.pid, assetId: a.id, scale: 3 })), "bad_scale"); f.mode = "fail"; assert.equal((await s.ended((await s.m.startUpscale({ projectId: s.pid, assetId: a.id })).id)).status, "failed");
    f.mode = "hang"; const r = await s.m.startUpscale({ projectId: s.pid, assetId: a.id }); assert.equal(s.m.activeCount(), 1); assert.equal(await code(s.m.startUpscale({ projectId: s.pid, assetId: a.id })), "busy"); s.m.stopRun(r.id); assert.equal((await s.ended(r.id)).status, "stopped"); assert.deepEqual([s.o.heavyWorkers.size, s.m.lease.status(), fs.readdirSync(s.m.lib.stagingDir)], [0, null, []]);
    s.o.heavyWorkers.add("wrk_1"); assert.equal(await code(s.m.startUpscale({ projectId: s.pid, assetId: a.id })), "gpu_busy"); const big = await s.put(png(8000, 8000), "b.png"); assert.equal(await code(s.m.startUpscale({ projectId: s.pid, assetId: big.id })), "too_large");
  });
  test("an own program file needs its name, a local path and its models", async () => {
    const s = studio(); const exe = install(path.join(root, "own")); assert.equal(s.m.upscaler.choose(exe).ready, true); assert.equal(s.machine.upscalerPath, exe); const alone = path.join(root, "alone", UPSCALER_EXE); fs.mkdirSync(path.dirname(alone)); fs.writeFileSync(alone, "x"); assert.equal(await code(() => s.m.upscaler.choose(alone)), "no_models");
    for (const bad of ["realesrgan-ncnn-vulkan.exe", `\\\\server\\x\\${UPSCALER_EXE}`, process.execPath]) assert.equal(await code(() => s.m.upscaler.choose(bad)), "bad_path", bad); assert.equal(s.m.upscaler.choose("").ready, false); assert.deepEqual(pictureSize(png(7, 9)), { width: 7, height: 9 });
  });
});

describe("picture batches", () => {
  const go = (s, x = {}) => s.m.startBatch({ projectId: s.pid, engine: "comfy", checkpoint: "demo.safetensors", ...x }); const state = (s) => s.m.overview(s.pid).batch;
  test("five pictures, one at a time, under one lease, with live progress", async () => {
    const comfy = fakeComfy(); const s = studio({ comfy }); const ids = [s.shot().id, s.shot().id, s.shot().id, s.shot().id, s.shot().id]; const leases = new Set(); const seen = new Set(); const b = await go(s, { shotIds: ids }); assert.deepEqual([b.total, b.active], [5, true]);
    await until(() => { const l = s.m.lease.status(); const v = state(s); if (l) leases.add(l.id); seen.add(`${v.at} of ${v.total}`); return !v.active; }, "batch"); assert.deepEqual([state(s).state, state(s).done, comfy.graphs.length, comfy.most, leases.size], ["done", 5, 5, 1, 1]); assert.ok(seen.has("2 of 5"), [...seen].join()); assert.equal(s.o.heavyWorkers.size, 0); for (const id of ids) assert.equal(s.m.lib.shots.get(id).takeIds.length, 1);
  });
  test("Stop ends the running picture and drops the rest; END NOW does the same", async () => {
    for (const how of [(s) => s.m.stopBatch(), (s) => { s.ctl.protocol = "end_now"; return s.m.stopAll(); }, (s) => s.m.stopRun(s.m.lib.runs.list(s.pid)[0].id)]) {
      const comfy = fakeComfy(); comfy.auto = false; const s = studio({ comfy }); await go(s, { shotIds: [s.shot().id], count: 5 }); await until(() => comfy.running.length === 1, "first picture"); assert.equal(s.m.activeCount(), 1); assert.equal(await code(go(s, { shotIds: [s.shot().id] })), "busy"); assert.equal(await code(s.m.startComfy({ projectId: s.pid, shotId: s.shot().id, checkpoint: "demo.safetensors" })), "busy");
      await how(s); await until(() => !state(s).active, "stopped"); assert.deepEqual([state(s).state, state(s).done, comfy.graphs.length, comfy.running.length, s.o.heavyWorkers.size, s.m.lease.status(), s.m.activeCount()], ["stopped", 0, 1, 0, 0, null, 0]); assert.equal(s.m.lib.runs.list(s.pid)[0].status, "stopped"); await new Promise((r) => setTimeout(r, 30)); assert.equal(comfy.graphs.length, 1);
    }
  });
  test("a paid batch does not exist", async () => {
    const s = studio(); const shotIds = [s.shot().id]; for (const engine of ["higgsfield", "kling", "nano_banana", "", undefined, "__proto__", "constructor"]) assert.equal(await code(s.m.startBatch({ projectId: s.pid, shotIds, engine })), "paid_batch", String(engine)); assert.equal(s.m.lib.runs.list(s.pid).length, 0);
    assert.throws(() => batchItems({ shotIds: ["a", "b", "c"], count: 20 }), { code: "too_many" }); assert.throws(() => batchItems({ shotIds: [] }), { code: "empty_batch" }); assert.throws(() => batchItems({ shotIds: ["a"], count: 1.5 }), { code: "bad_count" }); assert.equal(await code(go(s, { shotIds: [s.shot({ action: "", title: "" }).id] })), "no_prompt");
  });
  test("two failures in a row end it; a busy GPU or a missing model starts nothing", async () => {
    const comfy = fakeComfy(); comfy.fail = true; const s = studio({ comfy }); await go(s, { shotIds: [s.shot().id], count: 6 }); await until(() => !state(s).active, "ended"); assert.deepEqual([state(s).state, state(s).failed, comfy.graphs.length, s.o.heavyWorkers.size], ["failed", 2, 2, 0]);
    assert.equal(await code(go(s, { shotIds: [s.shot().id], checkpoint: "none" })), "bad_model"); s.o.heavyWorkers.add("wrk_1"); assert.equal(await code(go(s, { shotIds: [s.shot().id] })), "gpu_busy"); assert.equal(comfy.graphs.length, 2); assert.equal(s.m.activeCount(), 0);
  });
  test("the local generator works under the batch's lease, which bees still see as taken", async () => {
    const log = []; let now = 0; let most = 0; let wait = null; const local = { running: 0, status: () => ({ ready: true, modelLabel: "Demo model" }), generate: async (r, { signal, workerId }) => { most = Math.max(most, ++now); log.push([s.m.lease.blocksPictures(), s.m.lease.blocksGpuWork(), workerId === s.m.lease.status().id, r.width % 64]); await (wait ? new Promise((done) => signal.addEventListener("abort", done, { once: true })) : new Promise((r2) => setTimeout(r2, 3))); now--; return signal.aborted ? { ok: false, cancelled: true, error: "cancelled" } : { ok: true, base64: PNG.toString("base64") }; } };
    const s = studio({ local }); await go(s, { engine: "local", shotIds: [s.shot().id, s.shot().id] }); await until(() => !state(s).active, "done"); assert.deepEqual([state(s).done, most, log], [2, 1, [[false, true, true, 0], [false, true, true, 0]]]); assert.equal(s.m.lib.runs.list(s.pid)[0].provider, "local_image");
    wait = true; await go(s, { engine: "local", shotIds: [s.shot().id], count: 3 }); await until(() => log.length === 3, "third"); s.m.stopBatch(); await until(() => !state(s).active, "stopped"); assert.deepEqual([log.length, s.m.lease.blocksPictures(), state(s).state], [3, false, "stopped"]); await assert.rejects(s.m.lease.lend("media_old", async () => {}), { code: "gpu_busy" });
    const t = studio(); assert.equal(await code(go(t, { engine: "local", shotIds: [t.shot().id] })), "not_configured");
  });
});

describe("four-block plan and templates", () => {
  const plan = { title: "Lake", what: "A short film", must: "- [ ] A fox\n2. Snow", leave: "Sound", done: "It plays" }; let app; let pid; let proj;
  const call = async (p, body) => { const r = await fetch(app.url + p, { method: "POST", headers: { "content-type": "application/json", "x-royalswarm-token": app.accessToken || "" }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };
  before(async () => { proj = path.join(root, "served"); fs.mkdirSync(proj); const dataDir = path.join(root, "served-data"); fs.mkdirSync(dataDir); app = await startServer({ port: 0, dataDir, homeDir: proj, swarmStatePath: path.join(dataDir, "s.json"), requireAuth: true, updatePollMs: 0, startScheduler: false, storageHygiene: false, storage: "sqlite", discover: async () => ({ clis: {}, local: {}, providers: {} }), telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "none", k)])), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }), hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null }, runners: { startRun: async () => ({ ok: false }), stopRun: async () => ({}), killAll: async () => [] } }); closers.push(() => app.close()); pid = app.store.addProject({ name: "Served", path: proj }).id; });

  test("an empty Must have is refused; boxes and placeholders do not count as filled", () => {
    for (const must of ["", "  \n ", "-\n- [ ]\n*", "TBD", "- none", "...", undefined, 5]) assert.throws(() => planMarkdown({ ...plan, must }), (e) => e.code === "no_must_have" && e.message === NO_MUST_HAVE, String(must));
    const md = planMarkdown(plan); assert.match(md, /## What it is\n\nA short film\n\n## Must have\n\n- \[ \] A fox\n- \[ \] Snow\n\n## Leave out\n\n- Sound\n\n## Done when\n\n- It plays\n/); assert.equal(planTextProblem(md), null);
    assert.equal(planTextProblem(md.replace("- [ ] A fox\n- [ ] Snow", "- [ ]")), NO_MUST_HAVE); assert.equal(planTextProblem("## Wave 1\n- [ ] x"), null, "other plans are left alone"); assert.equal(planTextProblem(md.replace(/\[ \]/g, "[x]")), null, "finished work still counts");
  });
  test("saving and starting such a plan is refused by the server", async () => {
    const empty = planMarkdown(plan).replace("- [ ] A fox\n- [ ] Snow", ""); const file = path.join(proj, "planned.md"); let r = await call("/api/planned/save", { projectId: pid, content: empty, expectedRaw: "" }); assert.deepEqual([r.status, r.code, fs.existsSync(file)], [400, "no_must_have", false]);
    fs.writeFileSync(file, empty); r = await call("/api/planned/start-run", { projectId: pid }); if (r.status === 404) assert.fail("the Start Work address changed"); assert.equal(r.reason, "no_must_have", JSON.stringify(r)); assert.match(r.error || r.message, /Must have/); fs.rmSync(file);
    r = await call("/api/v2/plan-templates/compose", { plan: { ...plan, must: "" } }); assert.deepEqual([r.status, r.code], [400, "no_must_have"]); r = await call("/api/v2/plan-templates/compose", { plan }); assert.equal((await call("/api/planned/save", { projectId: pid, content: r.markdown, expectedRaw: "" })).status, 200); assert.match(fs.readFileSync(file, "utf8"), /\[ \] A fox/);
  });
  test("templates: preview first, new files only, never AGENTS.md", async () => {
    const dir = path.join(root, "tpl"); fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, "AGENTS.md"), "mine"); const t = createPlanTemplates({ store: { getProject: (id) => (id === "p" ? { id, name: "Demo", path: dir } : null) } }); const kinds = Object.keys(TEMPLATE_FILES); const before = snapshot(dir);
    assert.equal(await code(() => t.create({ projectId: "p" })), "no_preview"); const v = t.preview({ projectId: "p", kinds, plan }); assert.deepEqual([snapshot(dir), v.files.map((f) => [f.name, f.exists])], [before, [["HANDOFF.md", false], ["PLAN.md", false], ["burst_check.gd", false]]]); assert.equal(await code(() => t.create({ projectId: "q", previewId: v.previewId })), "no_project");
    for (const bad of ["AGENTS.md", "agents.md", "../AGENTS.md"]) assert.equal(await code(() => t.preview({ projectId: "p", kinds: [bad] })), "agents_md", bad); for (const bad of ["../x", "__proto__", "HANDOFF.md"]) assert.equal(await code(() => t.preview({ projectId: "p", kinds: [bad] })), "bad_template", bad); assert.equal(await code(() => t.preview({ projectId: "p", kinds: ["plan"], plan: { must: "" } })), "no_must_have");
    assert.deepEqual(t.create({ projectId: "p", previewId: v.previewId }).created, ["HANDOFF.md", "PLAN.md", "burst_check.gd"]); for (const f of v.files) assert.equal(fs.readFileSync(path.join(dir, f.name), "utf8"), f.content); assert.equal(await code(() => t.create({ projectId: "p", previewId: v.previewId })), "no_preview"); assert.match(v.files[2].content, /^extends SceneTree$/m);
    fs.rmSync(path.join(dir, "PLAN.md")); fs.renameSync(path.join(dir, "HANDOFF.md"), path.join(dir, "handoff.md")); const full = snapshot(dir); const w = t.preview({ projectId: "p", kinds, plan }); assert.deepEqual(w.files.map((f) => f.exists), [true, false, true]); assert.equal(await code(() => t.create({ projectId: "p", previewId: w.previewId })), "exists"); assert.deepEqual(snapshot(dir), full, "one taken name: nothing is written"); assert.equal(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), "mine");
  });
  test("the routes need the window and pass the reasons on", async () => {
    const m = "/api/v2/media/"; const h = { "content-type": "application/json", "x-royalswarm-token": app.accessToken || "x" }; const get = async (p) => { const r = await fetch(app.url + m + p, { headers: h }); return { status: r.status, ...(await r.json()) }; }; const post = async (p, b) => { const r = await fetch(app.url + m + p, { method: "POST", headers: h, body: JSON.stringify(b) }); return { status: r.status, ...(await r.json()) }; };
    fs.writeFileSync(path.join(proj, "cast.md"), "Character: Io\nLook: blue"); assert.equal((await get(`import/sources?projectId=${pid}`)).projects.length >= 1, true); const p = await get(`import/preview?projectId=${pid}&from=project&id=${pid}`); assert.equal(p.items[0].source.file, "cast.md"); assert.equal((await post("import/preview", { projectId: pid })).status, 404); assert.equal((await post("import/confirm", { projectId: pid, previewId: p.previewId, itemIds: ["c1"] })).entries.length, 1);
    let r = await post("upscale/install", { confirmed: true }); assert.deepEqual([r.status, r.code], [409, "licence"]); assert.match(r.details.licence.text, /Real-ESRGAN/); r = await post("batch", { projectId: pid, shotIds: ["x"], engine: "higgsfield" }); assert.deepEqual([r.status, r.code], [400, "paid_batch"]); assert.equal((await post("batch/stop", {})).stopping, false);
    const bee = await fetch(app.url + m + "batch", { method: "POST", headers: { ...h, "x-royalswarm-local-image-token": "a" }, body: "{}" }); assert.equal(bee.status, 401);
  });
});
