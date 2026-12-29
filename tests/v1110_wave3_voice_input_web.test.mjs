// v1.1.10 Wave 3, voice (V1, V2, V3), Royal-Sky input (S2, S4, and S3 through the Rust tests it names) and the two web fixes (BUG-05,
// BUG-06). Fake workers and a real loopback server on temporary folders. No window, no sound, no network, no input to Windows.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { edgeSsml, edgeSynthesize, stripXmlIllegal } from "../server/edge_tts.mjs";
import { startServer } from "../server/index.mjs";
import * as realRunners from "../server/runners.mjs";
import { bindWorkflow, compileWorkflow } from "../server/royal_sky.mjs";
import { DslError, parseLine, splitTyped, toPixels } from "../server/royal_sky_dsl.mjs";
import { createSherpaHost } from "../server/sherpa_host.mjs";
import { createVoiceService } from "../server/voice.mjs";
import { tempDir } from "./temp_dirs.mjs";

const read = (rel) => fs.readFileSync(path.join(import.meta.dirname, "..", rel), "utf8");
const tick = () => new Promise((r) => setImmediate(r));

describe("V1: an old voice worker never ends the requests of the new one", () => {
  const rig = (over = {}) => {
    const made = []; const forkImpl = () => { const c = new EventEmitter(); Object.assign(c, { pid: 900_000 + made.length, stderr: new EventEmitter(), sent: [], killed: 0, send(m) { c.sent.push(m); }, disconnect() {}, kill() { c.killed++; } }, over.child?.(made.length) || {}); made.push(c); return c; };
    return { made, host: createSherpaHost({ runtimeDir: "RT", forkImpl, timeoutMs: over.timeoutMs ?? 5000 }) };
  };
  const setup = { id: "moonshine", kind: "offline", config: {} }; const say = (host) => { const p = host.stt(setup, new Float32Array(2), 16_000).then((r) => r.text, (e) => `error: ${e.message}`); p.then((v) => { p.value = v; }); return p; };
  test("stop, then a new request, then the late exit of the first worker", async () => {
    const { made, host } = rig(); const one = say(host); const stopped = host.stop(); assert.match(await one, /stopped/); const two = say(host); assert.equal(made.length, 2);
    made[0].stderr.emit("data", "old trouble\n"); made[0].emit("exit", 1); await stopped; await tick(); assert.equal(two.value, undefined, "the new request still waits"); assert.equal(host.running, true);
    made[0].emit("message", { id: made[1].sent[0].id, ok: true, text: "from the old one" }); await tick(); assert.equal(two.value, undefined, "an old worker cannot answer it either");
    made[1].emit("message", { id: made[1].sent[0].id, ok: true, text: "right" }); assert.equal(await two, "right");
    const three = say(host); made[1].emit("exit", 3); const why = await three; assert.match(why, /exit 3/); assert.doesNotMatch(why, /old trouble/, "each worker has its own last error"); assert.equal(host.running, false);
  });
  test("an error of a running worker ends its own requests once; a worker that never started makes room for the next", async () => {
    const { made, host } = rig({ child: (i) => (i === 0 ? { pid: undefined } : {}) }); const one = say(host); made[0].emit("error", new Error("spawn failed")); assert.match(await one, /failed to start: spawn failed/); assert.equal(host.running, false);
    const two = say(host); assert.equal(made.length, 2); made[0].emit("error", new Error("again")); await tick(); assert.equal(two.value, undefined); made[1].emit("message", { id: made[1].sent[0].id, ok: true, text: "ok" }); made[1].emit("exit", 0); assert.equal(await two, "ok");
  });
  test("a request that runs out of time ends alone", async () => { const { made, host } = rig({ timeoutMs: 20 }); const hold = setTimeout(() => {}, 5000); try { assert.match(await say(host), /timed out/); } finally { clearTimeout(hold); } assert.equal(host.running, true); made[0].emit("exit", 0); });
});

describe("V2: what XML forbids is never sent to the online voice", () => {
  test("control characters and half characters go, the text and whole emoji stay", () => {
    const smile = String.fromCodePoint(0x1f41d);
    assert.equal(stripXmlIllegal(`a\u0000b\u0008c\u000bd\u001fe\u007ff\ufffeg\uffffh${smile}\ti\nj`), `abcdefgh${smile}\ti\nj`); assert.equal(stripXmlIllegal("x\ud83dy\udc1dz"), "xyz"); assert.equal(stripXmlIllegal(null), "");
    const ssml = edgeSsml("Hi\u0001 <you> & \ud800me"); assert.match(ssml, /Hi &lt;you&gt; &amp; me/); assert.doesNotMatch(ssml, /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
  });
  test("a text of nothing else is refused before any connection", async () => {
    let opened = 0;
    await assert.rejects(edgeSynthesize("\u0000\u0001 \ud800", { wsFactory: () => { opened++; throw new Error("no connection in this test"); } }), /nothing to speak/); assert.equal(opened, 0);
  });
});

describe("V3: broken sound data is an error, not silence or noise", () => {
  const rig = () => { const calls = []; const keystore = { status: () => ({}), getKey: async () => null };
    const voice = createVoiceService({ store: { state: { settings: { voice: {} } } }, keystore, models: { engineSetup: (id) => ({ id, kind: "offline", config: {} }) }, edgeSynth: async (text) => { calls.push(text); return { audio: Buffer.from("x"), mime: "audio/mpeg" }; },
      sherpa: { stt: async (_s, samples) => { calls.push(samples.length); return { text: `heard ${samples.length}` }; }, streamPush: async (_s, _id, samples) => { calls.push(samples.length); return { partial: "p" }; }, streamDrop: async () => ({}), stop: async () => {} } });
    return { voice, calls }; };
  const say = (pcm, extra = {}) => ({ engine: "parakeet", pcm, final: true, ...extra });
  test("wrong characters, a wrong end, a wrong type and an odd number of bytes give 400 and never reach the engine", async () => {
    const { voice, calls } = rig(); const good = Buffer.alloc(8, 3).toString("base64");
    for (const pcm of ["!!!!", `${good}*`, `${good.slice(0, 4)} ${good.slice(4)}`, "AAAAA", "AB==", "=AAA", "data:audio/pcm;base64,AAAA", 7, {}, ["AAAA"], true]) await assert.rejects(voice.stt(say(pcm)), (e) => e.status === 400 && /base64/.test(e.message), JSON.stringify(pcm));
    for (const n of [1, 3, 7]) await assert.rejects(voice.stt(say(Buffer.alloc(n).toString("base64"))), (e) => e.status === 400 && /even number/.test(e.message)); assert.deepEqual(calls, []);
    assert.equal((await voice.stt(say(good))).text, "heard 4"); assert.equal((await voice.stt(say(good.replace(/=+$/, "")))).text, "heard 4", "without the padding"); await voice.close?.();
  });
  test("an empty push stays valid, for one recording and inside a session", async () => {
    const { voice } = rig(); for (const pcm of ["", undefined, null]) assert.equal((await voice.stt(say(pcm))).text, ""); assert.equal((await voice.stt(say("", { session: "sess-abcdef12", final: false }))).partial, "p"); await voice.close?.();
  });
  test("reading aloud takes the same care (V2)", async () => { const { voice, calls } = rig(); await assert.rejects(voice.tts({ text: "\u0000\u0007" }), { status: 400 }); await voice.tts({ text: "Good\u0000 day", engine: "edge" }); assert.deepEqual(calls, ["Good day"]); await voice.close?.(); });
});

describe("S2: a point is only a point when every number is one", () => {
  const size = { width: 1920, height: 1080 };
  test("NaN, infinite numbers and a wrong picture size are refused in both ways to count", () => {
    for (const coords of ["pixels", "norm1000"]) {
      for (const bad of [NaN, Infinity, -Infinity, undefined, null, "5"]) { assert.throws(() => toPixels(bad, 5, { coords, ...size }), DslError, `${coords} x ${bad}`); assert.throws(() => toPixels(5, bad, { coords, ...size }), DslError, `${coords} y ${bad}`); }
      for (const bad of [NaN, Infinity, 0, -1, "1920"]) { assert.throws(() => toPixels(5, 5, { coords, ...size, width: bad }), DslError, `${coords} width ${bad}`); assert.throws(() => toPixels(5, 5, { coords, ...size, height: bad }), DslError, `${coords} height ${bad}`); }
    }
    assert.throws(() => toPixels(5, 5, { coords: "norm1000" }), DslError);
  });
  test("good points are where they were", () => {
    assert.deepEqual([toPixels(10, 20), toPixels(1919, 1079, size), toPixels(500, 1000, { coords: "norm1000", ...size }), toPixels(0, 0, { coords: "norm1000", ...size })], [{ x: 10, y: 20 }, { x: 1919, y: 1079 }, { x: 960, y: 1079 }, { x: 0, y: 0 }]);
    assert.throws(() => toPixels(1920, 5, size), DslError); assert.throws(() => toPixels(1001, 5, { coords: "norm1000", ...size }), DslError); assert.throws(() => parseLine("click 1e999 5", size), DslError);
  });
});

describe("S4: the second row of control characters cannot be typed either", () => {
  const C1 = Array.from({ length: 0x21 }, (_, i) => String.fromCharCode(0x7f + i));
  test("refused in a line, in a step and in a value of a workflow", () => {
    const wf = compileWorkflow('type "{{what}}"');
    for (const c of C1) { const at = `U+${c.charCodeAt(0).toString(16)}`; assert.throws(() => parseLine(`type "a${c}b"`), DslError, at); assert.throws(() => splitTyped({ type: "type", text: `a${c}b` }), DslError, at); assert.throws(() => bindWorkflow(wf, { what: `a${c}b` }), (e) => e.status === 400, at); }
  });
  test("ordinary text of every language stays, and Enter and Tab stay steps of their own", () => {
    const text = "Gr\u00fc\u00dfe\u00a0\u00e9 \u65e5\u672c"; assert.equal(parseLine(`type "${text}"`).text, text);
    assert.deepEqual(splitTyped({ type: "type", text: "a\nb\tc" }), [{ type: "type", text: "a" }, { type: "press", combo: "enter" }, { type: "type", text: "b" }, { type: "press", combo: "tab" }, { type: "type", text: "c" }]);
  });
});

test("S3: the shell's rectangle sums are checked, and its own tests for the extremes are there (cargo test runs them)", () => {
  const rust = read("src-tauri/src/royal_sky.rs"); const tests = read("src-tauri/src/royal_sky_tests.rs");
  for (const name of ["extreme_rectangles_never_overflow_and_never_look_usable", "the_distance_between_far_points_is_never_small"]) assert.match(tests, new RegExp(`#\\[test\\]\\s*(?:\\r?\\n)?\\s*fn ${name}\\(`));
  assert.match(rust, /fn span\(&self\) -> \(i64, i64\)/); assert.match(rust, /self\.2\.saturating_sub\(self\.0\)/); assert.match(rust, /fn shift\(&?self, dx: i64, dy: i64\) -> Option<Rect>/); assert.match(rust, /abs_diff/);
});

describe("BUG-05 and BUG-06: the web pages ask for nothing that fails", { timeout: 60_000 }, () => {
  let app; let dir; const get = (p, init) => fetch(`http://127.0.0.1:${app.port}${p}`, init);
  before(async () => {
    dir = tempDir("rsds-w3-web-");
    app = await startServer({ port: 0, dataDir: path.join(dir, "state"), swarmStatePath: path.join(dir, "board.json"), homeDir: path.join(dir, "home"), startScheduler: false, liveSyncOptions: false, workTimerOptions: false, storageHygiene: false,
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl", "usageCache"].map((k) => [k, path.join(dir, "tel", k)])),
      discover: async () => ({ clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }), hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null },
      runners: { ...realRunners, startRun: () => { throw new Error("no CLI in this test"); } } });
  });
  after(async () => { await app?.close?.(); });
  test("the question for the own splash sound is answered without an error; every other missing file is still 404", async () => {
    for (const ext of ["ogg", "mp3", "wav"]) { const r = await get(`/assets/bee_buzz.${ext}`, { method: "HEAD" }); assert.deepEqual([r.status, r.headers.get("content-type")], [204, null], ext); assert.equal((await get(`/assets/bee_buzz.${ext}`)).status, 404); }
    for (const p of ["/assets/bee_buzz.exe", "/assets/other.ogg", "/assets/x/bee_buzz.ogg", "/bee_buzz.ogg"]) assert.equal((await get(p, { method: "HEAD" })).status, 404, p);
  });
  test("the companion page has no dead rule and brings its own icon; the header still forbids frames", async () => {
    const r = await get("/api/v2/remote/companion"); assert.equal(r.status, 200); const html = await r.text(); assert.match(r.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.doesNotMatch(/<meta http-equiv="Content-Security-Policy"[^>]*>/i.exec(html)[0], /frame-ancestors/); assert.match(html, /<link rel="icon" href="data:image\/svg\+xml,/); assert.match(r.headers.get("content-security-policy"), /img-src 'self' data:/);
  });
});
