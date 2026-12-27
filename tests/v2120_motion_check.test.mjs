// v2.12.0 Motion check (MTH-06): jumps, flicker and blank frames in a Godot capture, the exit-0 log, and that none of it touches the proof.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { analyzeMotion, cellsOf, checkMotion, engineLog, MOTION_MAX_FRAMES, suspectFrames } from "../server/motion_check.mjs";
import { productionGateOf } from "../server/production_gate.mjs";
import { captureHashOf, createProofService } from "../server/proof_capture.mjs";
import { StateStore } from "../server/state_store.mjs";
import { runNotesHtml } from "../web/pivot_card.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2120-motion-")); const closers = [];
process.env.HIVEMIND_DESKTOP_DATA_DIR = path.join(root, "default"); process.env.CLI_SWARM_STATE = path.join(root, "board.json"); // never the real folder
after(() => { for (const c of closers) c(); try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* a slow antivirus may still hold a file */ } });
let n = 0; const tmp = (tag) => { const d = path.join(root, `${tag}-${++n}`); fs.mkdirSync(d, { recursive: true }); return d; };

const W = 128; const H = 72;
/** A gradient scene with boxes: [{ x, y, w, h, c }] in pixels. */
const draw = (boxes = [], bg = (x, y) => [20 + y, 30 + (x >> 2), 60]) => {
  const data = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const b = boxes.find((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h); data.set(b ? b.c || [230, 170, 40] : bg(x, y), (y * W + x) * 3); }
  return { width: W, height: H, channels: 3, data };
};
const box = (x, y = 24, o = {}) => ({ x, y, w: 16, h: 16, ...o });
const look = (imgs) => analyzeMotion(imgs.map((i) => cellsOf(i)));
const kinds = (imgs) => look(imgs).map((w) => w.kind);
const times = (count, f) => Array.from({ length: count }, (_, i) => f(i));
const CRC = Array.from({ length: 256 }, (_, i) => { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function png({ width, height, data }) {
  const raw = Buffer.alloc((width * 3 + 1) * height); for (let y = 0; y < height; y++) data.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3);
  const chunk = (type, d) => { const b = Buffer.concat([Buffer.from(type, "latin1"), d]); let c = 0xffffffff; for (const v of b) c = CRC[(c ^ v) & 255] ^ (c >>> 8); const out = Buffer.alloc(b.length + 8); out.writeUInt32BE(d.length, 0); b.copy(out, 4); out.writeUInt32BE((c ^ 0xffffffff) >>> 0, b.length + 4); return out; };
  const head = Buffer.alloc(13); head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const FLAT = () => draw([], () => [5, 5, 5]);

describe("v2.12.0 motion check: what is wrong and what is normal", () => {
  test("an area that jumps away and back within four frames is a snap-back, at the frame where it jumped", () => {
    for (const away of [1, 2, 4]) {
      const w = look(times(12, (i) => draw([box(i >= 5 && i < 5 + away ? 80 : 20)])));
      assert.deepEqual([...new Set(w.map((x) => x.kind))], ["snap_back"], `${away}`); assert.equal(w[0].frame, 6); assert.equal(w[0].frames, away);
    }
    assert.deepEqual(kinds(times(16, (i) => draw([box(i >= 5 && i < 11 ? 80 : 20)]))), [], "six frames away is a state, not a glitch");
  });
  test("normal movement, a cut, a fade and a still picture give no warning", () => {
    for (const step of [2, 6, 12, 20]) assert.deepEqual(kinds(times(12, (i) => draw([box((i * step) % 200 - 16)]))), [], `box moving ${step} px a frame`);
    assert.deepEqual(kinds(times(12, (i) => draw([box(10 + i * 4), box(100 - i * 6, 40)]))), [], "two boxes");
    assert.deepEqual(kinds(times(10, (i) => (i < 5 ? draw([box(20)]) : draw([box(60)], () => [150, 90, 20])))), [], "a cut");
    assert.deepEqual(kinds(times(14, (i) => { const k = Math.abs(i - 7) / 7; return draw([], (x, y) => [k * (20 + y * 2), k * x, 30 * k]); })), [], "fade out and in");
    assert.deepEqual(kinds(times(10, () => draw([box(20)]))), []);
    assert.deepEqual(kinds([FLAT(), FLAT(), ...times(8, (i) => draw([box(10 + i * 3)]))]), [], "a black start while the scene loads");
  });
  test("a snap-back is found although something else moves", () => {
    assert.ok(kinds(times(12, (i) => draw([box(4 + i * 4, 2, { h: 8 }), box(90, 48, { c: i === 6 ? [10, 200, 220] : [200, 30, 30] })]))).includes("snap_back"));
  });
  test("alternating looks are flicker, a sudden one-tone picture is blank, and blank is worst", () => {
    assert.deepEqual(kinds(times(12, (i) => draw(i % 2 ? [box(40)] : []))), ["flicker"]);
    const w = look(times(12, (i) => (i === 6 ? FLAT() : draw([box(20)])))); assert.deepEqual(w.map((x) => [x.kind, x.frame]), [["blank", 7]]);
    assert.equal(kinds(times(16, (i) => (i === 4 ? FLAT() : draw([box(i === 10 ? 80 : 20)]))))[0], "blank");
  });
  test("one single cell counts when its change is strong: flicker and a snap-back; weak noise and small things that move do not", () => {
    const dot = (x, y = 24, c = [250, 250, 250]) => ({ x, y, w: 4, h: 4, c }); const cell = times(12, (i) => draw(i % 2 ? [dot(40)] : []));
    const w = look(cell); assert.deepEqual(w.map((x) => [x.kind, x.cells]), [["flicker", 1]]); const s = look(times(12, (i) => draw(i === 5 ? [dot(40)] : []))); assert.deepEqual(s.map((x) => [x.kind, x.cells, x.frame, x.frames]), [["snap_back", 1, 6, 1]]);
    const weak = [60, 62, 95]; assert.deepEqual(kinds(times(12, (i) => draw(i % 2 ? [dot(40, 24, weak)] : []))), [], "noise that flickers"); assert.deepEqual(kinds(times(12, (i) => draw(i === 5 ? [dot(40, 24, weak)] : []))), [], "noise once");
    for (const step of [1, 4, 8, 12, 20]) assert.deepEqual(kinds(times(12, (i) => draw([dot(4 + i * step)]))), [], `a dot moving ${step} px a frame`);
    assert.deepEqual(kinds(times(12, (i) => draw(i >= 5 ? [dot(40)] : []))), [], "a light that goes on");
  });
  test("at most two suspect frames, each once", () => {
    assert.deepEqual(suspectFrames([{ frame: 7 }, { frame: 7 }, { frame: 3 }, { frame: 9 }]), [6, 2]); assert.deepEqual(suspectFrames([]), []);
  });
});

describe("v2.12.0 motion check: the worker", () => {
  const files = (imgs) => { const dir = tmp("raw"); return imgs.map((img, i) => { const f = path.join(dir, `frame${String(i).padStart(8, "0")}.png`); fs.writeFileSync(f, Buffer.isBuffer(img) ? img : png(img)); return f; }); };
  test("looks at 60 consecutive frames at most and says how many", async () => {
    const one = png(draw([box(20)])); const r = await checkMotion(files(times(75, (i) => (i === 30 ? draw([box(80)]) : one))));
    assert.equal(r.status, "checked", r.reason); assert.equal(r.checked, MOTION_MAX_FRAMES); assert.equal(r.total, 75); assert.equal(r.warnings[0].kind, "snap_back"); assert.deepEqual(r.suspects, [30]);
  });
  test("too few or broken pictures, a time limit and Stop are 'not checked', never fine", async () => {
    assert.equal((await checkMotion(files([draw()]))).status, "not_checked"); assert.equal((await checkMotion(files(times(4, () => Buffer.from("no picture"))))).status, "not_checked");
    const slow = files(times(20, () => draw())); const late = await checkMotion(slow, { hardMs: 1 }); assert.equal(late.status, "not_checked"); assert.match(late.reason, /too long/);
    const ctl = new AbortController(); const p = checkMotion(slow, { signal: ctl.signal }); ctl.abort(); assert.equal((await p).reason, "stopped"); assert.equal((await checkMotion(slow, { signal: ctl.signal })).reason, "stopped");
    for (const f of slow) fs.rmSync(f); // nobody holds a file any more
    const half = await checkMotion(files([...times(5, () => draw()), Buffer.from("cut off")])); assert.equal(half.checked, 5); assert.equal(half.total, 6); assert.match(half.stopped, /^picture 6: /); assert.equal((await checkMotion(files(times(4, () => draw())))).stopped, undefined);
    const gone = files(times(6, () => draw())); fs.rmSync(gone[4]); const lost = await checkMotion(gone); assert.equal(lost.checked, 4); assert.equal(lost.stopped, "picture 5 could not be read (ENOENT)", "the reason, without a folder of this PC");
    assert.match(runNotesHtml({ title: "x", evidence: { motion: half } }), /No jumps or flicker found, 5 of 6 frames checked — stopped early: picture 6: /);
  });
  test("a soft limit still reports the frames it saw", async () => {
    const r = await checkMotion(files(times(20, () => draw())), { softMs: -1 }); assert.equal(r.status, "not_checked", "one frame is not enough to say anything");
  });
});

describe("v2.12.0 Godot's own messages", () => {
  test("error lines count after exit code 0; warnings and normal lines do not", () => {
    const r = engineLog({ ok: true, code: 0, stdout: "Godot Engine v4.8\nERROR: Condition \"!tex\" is true.\n   at: draw (core/x.cpp:12)\nWARNING: old\n", stderr: "SCRIPT ERROR: Invalid call on null\nSCRIPT ERROR: Invalid call on null\nERROR: C\nERROR: D\n" });
    assert.equal(r.available, true); assert.equal(r.errors, 5); assert.deepEqual(r.lines, ['ERROR: Condition "!tex" is true.', "SCRIPT ERROR: Invalid call on null", "ERROR: C"]);
  });
  test("errors of the import count too, extra spaces do not hide one, and a silent capture stays unknown", () => {
    const imp = { stdout: "Godot Engine\nERROR: Failed to import hero.png\n" }; const quiet = { stdout: "Godot Engine\n", stderr: "" };
    assert.deepEqual(engineLog([{ stdout: "Godot Engine\nSCRIPT ERROR: Bad\n" }, imp]), { available: true, errors: 2, lines: ["SCRIPT ERROR: Bad", "ERROR: Failed to import hero.png"] }); assert.equal(engineLog([quiet, imp]).errors, 1); assert.equal(engineLog([{}, imp]).errors, 1);
    assert.deepEqual(engineLog([{ stdout: "" }, quiet]), { available: false, errors: 0, lines: [] }); assert.equal(engineLog([quiet, null]).available, true);
    assert.equal(engineLog({ stderr: "  ERROR:x\n\tSCRIPT  ERROR :  y\nERROR : z\nUSER SCRIPT ERROR: a\nUSER ERROR: b\nSHADER ERROR: c\n" }).errors, 6); assert.equal(engineLog({ stdout: "No ERROR: here\nERROR:\nERRORS: 0\nMY ERROR: x" }).errors, 0);
  });
  test("no output is unknown, never 'no errors'; folders, colours and long lines are cleaned", () => {
    assert.deepEqual(engineLog({ stdout: "", stderr: " \n" }), { available: false, errors: 0, lines: [] }); assert.equal(engineLog(undefined).available, false); assert.equal(engineLog({ stdout: "Godot Engine" }).errors, 0);
    const home = ["C:", "Users", "alice", "x"].join("\\");
    const [a, b] = engineLog({ stdout: `\u001b[31mERROR: C:\\Games\\demo\\a.gd broke in ${home}\nERROR: ${"z".repeat(900)}` }, { projectDir: "C:\\Games\\demo" }).lines;
    assert.equal(a, "ERROR: <project>\\a.gd broke in <home>\\x"); assert.ok(b.length <= 220);
  });
});

describe("v2.12.0 motion check: beside the proof, never part of it", () => {
  const DRAFT = { pillars: [{ id: "world", title: "World art", methodId: "sprites", candidates: [{ id: "sprites", title: "Sprites" }, { id: "meshes", title: "Meshes" }], observables: [{ id: "real", text: "Real art", level: "must" }] }], obligations: [], rules: [] };
  async function run(imgs, { out = {}, imported = "", signal = null, onCapture = () => {} } = {}) {
    const dataDir = tmp("data"); const dir = tmp("proj"); const store = new StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage: "sqlite" }); closers.push(() => store.close?.());
    const pid = store.addProject({ name: "Demo", path: dir }).id; const gate = productionGateOf(store);
    fs.writeFileSync(path.join(dir, "project.godot"), `[display]\nwindow/size/viewport_width=${W}\nwindow/size/viewport_height=${H}\n`);
    const d = gate.saveDraft({ projectId: pid, contract: DRAFT }); gate.approve({ projectId: pid, revision: d.revision, contractHash: d.contractHash, userInitiated: true });
    const exe = path.join(tmp("bin"), process.platform === "win32" ? "godot.exe" : "godot"); fs.writeFileSync(exe, "x", { mode: 0o755 }); const seen = [];
    const proofs = createProofService({ store, gate, dataDir, probe: () => ({ godot: { path: exe } }), acquireSlot: async () => ({ ok: true, release() {} }), runCmd: async (c) => {
      if (c.args.includes("--import")) return { ok: true, stdout: imported };
      const f = c.args[c.args.indexOf("--write-movie") + 1]; imgs.forEach((img, i) => fs.writeFileSync(f.replace(".png", `${String(i).padStart(8, "0")}.png`), png(img))); onCapture(); return { ok: true, code: 0, stdout: "", stderr: "", ...out };
    } });
    const answer = JSON.stringify({ findings: [{ observableId: "real", status: "meets", note: "seen", evidence: "frame_1.png" }], method_limit: false, method_note: "" });
    const r = await proofs.prove({ projectId: pid, pillarId: "world", cwd: dir, integrationHash: async () => "w1", seats: [{ id: "codex" }], makersConnected: 2, signal, ask: async ({ files }) => { seen.push(files.map((x) => x.name)); return answer; } });
    return { r, seen, view: proofs.evidenceView(pid, "world"), proofs, pid, dataDir, gate };
  }
  const glitch = times(12, (i) => draw([box(i === 5 ? 80 : 20 + (i > 8 ? 4 : 0))]));

  test("two suspect frames get their own list; the three proof pictures, the hash and the reviewer's folder stay the same", async () => {
    const h = await run(glitch, { imported: "ERROR: No importer\n", out: { stdout: "Godot Engine\nSCRIPT ERROR: Bad\n" } });
    assert.equal(h.view.frames.length, 3); assert.equal(h.view.hashVerified, true); assert.equal(h.view.motion.status, "checked"); assert.equal(h.view.motion.checked, 12); assert.deepEqual(h.view.suspects, [{ n: 4 }]); assert.deepEqual(h.view.engineLog, { available: true, errors: 2, lines: ["SCRIPT ERROR: Bad", "ERROR: No importer"] });
    const e = h.gate.evidence(h.pid, { grade: "captured" }).find((x) => x.payload.kind === "capture");
    assert.equal(e.captureHash, captureHashOf(e.payload.frames.map((f) => f.hash))); assert.equal(e.payload.frames.length, 3); assert.equal(e.payload.suspects[0].file, "frame_4.png");
    assert.ok(h.seen.length && h.seen.flat().every((f) => /^(?:frame_[123]|reference)/.test(f)), JSON.stringify(h.seen));
    assert.equal(h.proofs.readFrame(h.pid, h.view.id, 4).type, "image/png"); assert.equal(h.proofs.readFrame(h.pid, h.view.id, 5), null); assert.equal(h.proofs.readFrame(h.pid, h.view.id, 6), null);
    const dir = path.join(h.dataDir, "proof-captures", h.pid, e.payload.captureId); assert.deepEqual(fs.readdirSync(dir).sort(), ["frame_1.png", "frame_2.png", "frame_3.png", "frame_4.png"]);
    fs.writeFileSync(path.join(dir, "frame_4.png"), png(draw())); assert.deepEqual(h.proofs.evidenceView(h.pid, "world").suspects, [], "a changed file is never shown"); assert.equal(h.proofs.evidenceView(h.pid, "world").hashVerified, true);
  });
  test("a warning changes no verdict, and a silent Godot is 'not available'", async () => {
    const calm = await run(times(12, (i) => draw([box(20 + i)]))); const bad = await run(glitch);
    assert.equal(calm.r.verdict, bad.r.verdict); assert.equal(calm.r.state, bad.r.state); assert.deepEqual(calm.view.motion.warnings, []); assert.deepEqual(calm.view.suspects, []); assert.equal(calm.view.engineLog.available, false);
  });
  test("Stop during the capture records nothing and leaves no pictures", async () => {
    const ctl = new AbortController(); const h = await run(glitch, { signal: ctl.signal, onCapture: () => setImmediate(() => ctl.abort()) });
    assert.deepEqual(h.r, { cancelled: true }); assert.equal(h.gate.evidence(h.pid).length, 0); assert.deepEqual(fs.readdirSync(path.join(h.dataDir, "proof-captures", h.pid)), []);
  });
});

describe("v2.12.0 the proof card", () => {
  const p = (evidence) => ({ title: "World", evidence });
  const LOG = { available: true, errors: 4, lines: ["ERROR: <b>x</b>", "ERROR: 2", "ERROR: 3"] };
  test("warning, frames checked, suspect pictures and the first error lines, all escaped", () => {
    const html = runNotesHtml(p({ motion: { status: "checked", checked: 24, total: 30, warnings: [{ kind: "snap_back", frame: 7 }, { kind: "blank", frame: 3 }] }, suspects: [{ n: 4, url: "/u/4" }, { n: 5, url: "/u/5" }], engineLog: LOG }), (u) => `${u}?t=1`);
    assert.match(html, /Motion warning:/); assert.match(html, /jumps and snaps back at frame 7/); assert.match(html, /goes blank at frame 3/); assert.match(html, /24 of 30 frames checked/); assert.equal((html.match(/data-pv-frame=/g) || []).length, 2); assert.match(html, /\/u\/4\?t=1/); assert.match(html, /4 errors/); assert.ok(!html.includes("<b>x</b>"));
  });
  test("it never says fine when nobody knows", () => {
    const html = runNotesHtml(p({ motion: { status: "not_checked", total: 9, reason: "it took too long" }, engineLog: { available: false, errors: 0, lines: [] } }));
    assert.match(html, /Motion was not checked: it took too long/); assert.match(html, /Godot log not available/); assert.ok(!/no error/i.test(html)); assert.equal(runNotesHtml(p({})), ""); assert.equal(runNotesHtml({ title: "x" }), "");
    assert.match(runNotesHtml(p({ motion: { status: "checked", checked: 24, total: 24, warnings: [] }, engineLog: { available: true, errors: 0, lines: [] } })), /No jumps or flicker found, 24 of 24 frames checked/);
  });
});
