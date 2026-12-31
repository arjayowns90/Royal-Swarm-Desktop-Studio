// v1.2.1 QA fixes, wave 4: videos with long padding, an extended header or no "ftyp", a missing graphics card reading, empty archive
// notes, and Quick Launch shortcuts that were mixed up or cut. Everything is built here in temporary folders; nothing is opened.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { HardwareService } from "../server/hardware.mjs";
import * as mediaStore from "../server/media_store.mjs";
import { MetricsService } from "../server/metrics.mjs";
import { cleanLatestPattern, cleanQuickLaunchSuggestions, newestMatch, normalizeQuickLaunch, removeItem, resolveItem, upsertItem } from "../server/quick_launch.mjs";
import { DEFAULT_SAFETY, StateStore } from "../server/state_store.mjs";
import { extractArchive, extractArchiveSync } from "../server/untar.mjs";
import { box, jpegBytes, mp4Bytes, pngBytes } from "./media_fixtures.mjs";
import { tempDir } from "./temp_dirs.mjs";

const { createMediaStore, sniffMedia } = mediaStore;
const latin = (s) => Buffer.from(s, "latin1"); const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
/** The same box with a 16-byte header. */
const wide = (type, body, extra = 0) => { const b = Buffer.alloc(16); b.writeUInt32BE(1); b.write(type, 4, "latin1"); b.writeBigUInt64BE(BigInt(16 + body.length + extra), 8); return Buffer.concat([b, body]); };
const ftyp = (brand) => box("ftyp", latin(`${brand}\0\0\0\0${brand}`));
const hdlr = (kind) => box("hdlr", Buffer.concat([Buffer.alloc(4), latin("mhlr"), latin(kind), Buffer.alloc(13)]));
const stsd = (n = 1) => box("stsd", Buffer.concat([Buffer.alloc(4), u32(n), box("mp4v", Buffer.alloc(78))]));
const track = (kind = "vide", desc = stsd()) => box("trak", Buffer.concat([box("tkhd", Buffer.alloc(84)), box("mdia", Buffer.concat([box("mdhd", Buffer.alloc(24)), hdlr(kind), box("minf", Buffer.concat([box("vmhd", Buffer.alloc(12)), box("stbl", desc)]))]))]));
const moov = (...tracks) => box("moov", Buffer.concat([box("mvhd", Buffer.alloc(100)), ...tracks])); const mdat = box("mdat", Buffer.alloc(200, 7));

describe("M1 to M3: which video a file is", () => {
  async function library(work) {
    const dataDir = tempDir("rsds-v121-lib-"); const store = new StateStore({ dataDir, storage: "json", swarmStatePath: path.join(dataDir, "s.json") });
    try {
      const pid = store.addProject({ name: "Demo", path: tempDir("rsds-v121-proj-") }).id; const lib = createMediaStore({ store, dataDir }); const pick = tempDir("rsds-v121-pick-"); let n = 0;
      await work({
        lib, add: (bytes) => { const p = path.join(pick, `${n++}.bin`); fs.writeFileSync(p, bytes); return lib.assets.importPickedFile({ projectId: pid, path: p }); },
        stream: (bytes) => lib.assets.intake([bytes], { projectId: pid, group: "render", name: "a", origin: "test" }),
      });
    } finally { await store.close?.(); }
  }
  const refused = { status: 415 };

  test("M1: padding of any length in front of a video, picked or streamed", () => library(async ({ add, stream, lib }) => {
    for (const type of ["free", "skip", "wide"]) for (const size of [32, 4080, 4088, 4092, 4096, 8192, 300_000]) {
      const pad = box(type, Buffer.alloc(size - 8)); assert.equal((await add(Buffer.concat([pad, mp4Bytes()]))).mime, "video/mp4", `${type} ${size}`);
    }
    const long = Buffer.concat([wide("free", Buffer.alloc(9000)), box("skip", Buffer.alloc(5000)), box("wide")]);
    for (const [brand, mime] of [["isom", "video/mp4"], ["qt  ", "video/quicktime"], ["M4A ", "audio/mp4"]]) for (const take of [add, stream]) assert.equal((await take(Buffer.concat([long, ftyp(brand), moov(track()), mdat]))).mime, mime);
    await assert.rejects(add(Buffer.concat([long, ftyp("avif"), moov(track()), mdat])), refused, "a picture format stays refused behind padding");
    assert.deepEqual(fs.readdirSync(lib.stagingDir), []);
  }));
  test("M1: broken or endless padding is refused", () => library(async ({ add }) => {
    const cut = box("free", Buffer.alloc(8000)); cut.writeUInt32BE(9_000_000); const open = box("free", Buffer.alloc(8000)); open.writeUInt32BE(0); const tiny = box("free", Buffer.alloc(8000)); tiny.writeUInt32BE(4);
    for (const pad of [cut, open, tiny, wide("free", Buffer.alloc(8000), 1e12), Buffer.concat(Array(5000).fill(box("free")))]) await assert.rejects(add(Buffer.concat([pad, mp4Bytes()])), refused);
    await assert.rejects(add(box("free", Buffer.alloc(9000))), refused);
  }));
  test("M2: the brand is read behind the real header", () => library(async ({ add }) => {
    const long = (brand) => wide("ftyp", latin(`${brand}\0\0\0\0${brand}`));
    for (const [brand, ext] of [["M4A ", "m4a"], ["M4B ", "m4a"], ["qt  ", "mov"], ["isom", "mp4"]]) { assert.equal(sniffMedia(long(brand))?.ext, ext); assert.equal(sniffMedia(Buffer.concat([box("free"), long(brand)]))?.ext, ext); }
    assert.equal(sniffMedia(long("avif")), null); assert.equal(sniffMedia(latin("\0\0\0\x18ftypM4")), null, "half a brand decides nothing");
    assert.equal(sniffMedia(Buffer.concat([wide("ftyp", Buffer.alloc(0)), latin("M4A ")])), null, "the brand must lie inside its own box");
    const a = await add(Buffer.concat([long("M4A "), moov(track("soun")), mdat])); assert.deepEqual([a.type, a.mime], ["audio", "audio/mp4"]);
  }));
  test("M3: a MOV without ftyp needs a video track and media data", () => library(async ({ add, stream }) => {
    const pads = [Buffer.alloc(0), box("wide"), box("free", Buffer.alloc(6000))];
    for (const pad of pads) for (const parts of [[moov(track()), mdat], [mdat, moov(track("soun"), track())], [wide("mdat", Buffer.alloc(9000, 7)), moov(track())]]) for (const take of [add, stream]) {
      const a = await take(Buffer.concat([pad, ...parts])); assert.deepEqual([a.type, a.mime], ["video", "video/quicktime"]);
    }
    const lie = moov(track()); lie.writeUInt32BE(9_999, lie.indexOf("mdia") - 4); const small = moov(track()); small.writeUInt32BE(3, small.indexOf("trak") - 4);
    const bad = {
      "sound only": [moov(track("soun")), mdat], "no track": [moov(), mdat], "no media data": [moov(track())], "empty media data": [moov(track()), box("mdat")], "no index": [mdat], "no description": [moov(track("vide", stsd(0))), mdat],
      "nested size too large": [lie, mdat], "nested size too small": [small, mdat], "cut off": [moov(track()), mdat.subarray(0, 100)], "too many boxes": [box("moov", Buffer.concat([...Array(200_000).fill(box("free")), track()])), mdat], "ftyp comes later": [moov(track()), ftyp("isom"), mdat],
    };
    for (const [why, parts] of Object.entries(bad)) { const t = Date.now(); await assert.rejects(add(Buffer.concat(parts)), refused, why); assert.ok(Date.now() - t < 2000, why); }
    assert.equal(sniffMedia(Buffer.concat([moov(track()), mdat])), null, "the first bytes alone never decide this");
  }));
  test("other files are recognised as before, and a finished render goes the same way", async () => {
    const dir = tempDir("rsds-v121-sniff-"); const p = path.join(dir, "a"); const look = async (b) => { fs.writeFileSync(p, b); return mediaStore.sniffMediaFile(p); };
    for (const b of [pngBytes(), jpegBytes(), mp4Bytes(), latin("OggS"), latin("hello"), Buffer.alloc(0)]) assert.deepEqual(await look(b), sniffMedia(b));
    assert.equal((await look(Buffer.concat([box("free", Buffer.alloc(9000)), mp4Bytes()]))).ext, "mp4");
    const studio = fs.readFileSync(new URL("../server/media_studio.mjs", import.meta.url), "utf8"); assert.match(studio, /async function keep\([^\n]*\n\s*try \{\n\s*const type = await sniffMediaFile\(file\);/);
  });
});

describe("G1: each graphics card reading counts by itself", () => {
  const GB = 1024 ** 3;
  async function service(metrics, probe, specs = { vramTotalGb: 8 }) {
    let probes = 0; let t = 1_000_000; const hw = new HardwareService({ probe: async () => specs, freemem: () => 20 * GB, totalmem: () => 32 * GB, cpuReader: () => 10, guardCpuReader: () => 10, now: () => t, getMetricsLatest: () => metrics && { ts: t, cpuPct: 10, ...metrics }, gpuLiveProbe: async () => { probes++; return probe; } });
    await hw.ready; return { hw, probes: () => probes, later: (ms) => { t += ms; } };
  }
  const limits = { ...DEFAULT_SAFETY, maxGpuPct: 85, maxVramPct: 90 };
  test("a fresh sample without graphics values does not hide the fallback check", async () => {
    const gpu = new MetricsService({ gpuSampler: { latest: () => null, start() {}, stop() {} }, cpuReader: () => 10 }).sampleOnce(); assert.equal(gpu.gpuPct, null);
    for (const sample of [null, { gpuPct: gpu.gpuPct, vramPct: gpu.vramPct, vramUsedGb: gpu.vramUsedGb }]) for (const kind of [{ isLocal: true }, { isGpu: true }]) {
      const busy = await service(sample, { gpuPct: 99, vramUsed: 4 * GB }); const r = await busy.hw.check(limits, kind); assert.deepEqual([r.ok, r.guard, r.live.gpuPct, r.live.vramPct, r.live.gpuSource], [false, "maxGpuPct", 99, 50, "probe"]);
      const full = await service(sample, { gpuPct: 20, vramUsed: 7.8 * GB }); assert.equal((await full.hw.check(limits, kind)).guard, "maxVramPct");
    }
  });
  test("one missing value is filled in, the other stays; a real 0 stays 0", async () => {
    const a = await service({ gpuPct: 0, vramPct: null }, { gpuPct: 99, vramUsed: 7.8 * GB }); const r = await a.hw.check(limits, { isGpu: true }); assert.deepEqual([r.guard, r.live.gpuPct, r.live.vramPct, r.live.gpuSource], ["maxVramPct", 0, 97.5, "metrics"]);
    await a.hw.check(limits, { isGpu: true }); assert.equal(a.probes(), 1, "the recent look is used again"); a.later(60_000); await a.hw.check(limits, { isGpu: true }); assert.equal(a.probes(), 2);
    const b = await service({ gpuPct: null, vramPct: 0, vramUsedGb: 0 }, { gpuPct: 99, vramUsed: 7.8 * GB }); const s = await b.hw.live({ needGpu: true }); assert.deepEqual([s.gpuPct, s.vramPct, s.vramUsedGb], [99, 0, 0]);
    const full = await service({ gpuPct: 12, vramPct: 20 }, null); assert.equal((await full.hw.live({ needGpu: true })).gpuSource, "metrics"); assert.equal(full.probes(), 0);
    const unknown = await service({ gpuPct: 12, vramPct: null }, { gpuPct: 99, vramUsed: GB }, {}); await unknown.hw.live({ needGpu: true }); assert.equal(unknown.probes(), 0, "without the size of the memory a look cannot fill the gap");
    const none = await service({ gpuPct: null, vramPct: null }, null); assert.equal((await none.hw.check(limits, { isGpu: true })).ok, true, "an unknown reading never blocks");
  });
});

describe("A1 and A2: notes in an archive belong to the next file", () => {
  function header(name, size, type) { const h = Buffer.alloc(512); h.write(name, 0); h.write(`${size.toString(8).padStart(11, "0")}\0`, 124); h.write(type, 156); h.write("ustar\0", 257); h.fill(0x20, 148, 156); h.write(`${h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0")}\0 `, 148); return h; }
  const file = (name, text, type = "0") => { const b = Buffer.from(text); return Buffer.concat([header(name, b.length, type), b, Buffer.alloc((512 - (b.length % 512)) % 512)]); }; const END = Buffer.alloc(1024);
  async function unpack(...parts) {
    const root = tempDir("rsds-v121-tar-"); const tar = Buffer.concat(parts); const out = [];
    for (const [i, bytes] of [tar, zlib.gzipSync(tar)].entries()) for (const run of [extractArchiveSync, extractArchive]) {
      const a = path.join(root, `${i}.tar`); const dest = path.join(root, `out${out.length}`); fs.writeFileSync(a, bytes);
      try { await run(a, dest); out.push(Object.fromEntries(fs.readdirSync(dest).map((n) => [n, fs.readFileSync(path.join(dest, n), "utf8")]))); } catch (e) { assert.equal(fs.existsSync(dest), false, "nothing half-done stays"); out.push(/ends before the file it announced|empty long name/.exec(e.message)?.[0] || e.message); }
    }
    for (const o of out) assert.deepEqual(o, out[0]); return out[0];
  }
  const two = [file("a.txt", "second"), file("b.txt", "third"), END]; const both = { "a.txt": "second", "b.txt": "third" }; const time = "11 mtime=1\n";
  test("A1: an empty note swallows nothing", async () => {
    for (const type of ["x", "g"]) for (const text of ["", time]) assert.deepEqual(await unpack(file("note", text, type), ...two), both, `${type} ${text.length}`);
    for (const text of ["", "\0"]) assert.equal(await unpack(file("././@LongLink", text, "L"), ...two), "empty long name");
  });
  test("A2: a note for a file that never comes is an error, a general note is not", async () => {
    for (const tail of [END, Buffer.alloc(0)]) for (const text of ["", time]) {
      assert.equal(await unpack(file("a.txt", "a"), file("note", text, "x"), tail), "ends before the file it announced");
      assert.deepEqual(await unpack(file("a.txt", "a"), file("note", text, "g"), tail), { "a.txt": "a" });
    }
    assert.deepEqual(await unpack(file("note", time, "x"), file("././@LongLink", "far.txt\0", "L"), file("short", "hi"), END), { "far.txt": "hi" });
  });
});

describe("Q1 to Q4: Quick Launch", () => {
  const EMPTY = normalizeQuickLaunch(null); const add = (st, raw) => upsertItem(st, raw).state; const again = (st) => normalizeQuickLaunch(JSON.parse(JSON.stringify(st)));
  test("Q1: addresses that differ in upper and lower case are two shortcuts", () => {
    for (const [a, b] of [["https://example.org/Notes", "https://example.org/notes"], ["https://example.org/view?id=Ab", "https://example.org/view?id=ab"], ["https://example.org/#A", "https://example.org/#a"]]) assert.deepEqual(again(add(add(EMPTY, { target: a }), { target: b })).items.map((i) => i.target), [a, b]);
    assert.equal(add(add(EMPTY, { target: "https://Example.org/Notes" }), { target: "HTTPS://EXAMPLE.ORG/Notes" }).items.length, 1);
    const dir = tempDir("rsds-v121-ql-"); assert.equal(add(add(EMPTY, { target: path.join(dir, "App.exe") }), { target: path.join(dir, "APP.EXE") }).items.length, 1, "a Windows path has no case");
  });
  test("Q1: removing one does not block the other, and removals saved earlier still count", () => {
    const queen = (target) => ({ target, addedBy: "queen" }); const r = upsertItem(EMPTY, queen("https://example.org/notes")); const gone = again(removeItem(r.state, r.item.id));
    assert.equal(upsertItem(gone, queen("https://example.org/notes")).skipped, true); assert.equal(upsertItem(gone, queen("https://example.org/Notes")).skipped, false);
    const old = { ...EMPTY, dismissed: ["target:https://example.org/notes"] }; for (const t of ["https://example.org/Notes", "https://example.org/notes"]) { assert.equal(upsertItem(old, queen(t)).skipped, true); assert.deepEqual(upsertItem(old, { target: t }).state.dismissed, []); }
    assert.deepEqual(upsertItem(gone, { target: "https://example.org/notes" }).state.dismissed, []);
  });
  test("Q2: only the user's own edit with an empty icon clears it", () => {
    const st = add(EMPTY, { target: "https://example.org/", label: "A", icon: "A" }); const id = st.items[0].id; const icon = (raw) => again(add(st, { target: "https://example.org/", ...raw })).items[0].icon;
    assert.equal(icon({ id, addedBy: "user", icon: "" }), undefined); assert.equal(icon({ id, addedBy: "user", icon: "  " }), undefined); assert.equal(icon({ id, addedBy: "user", icon: "B" }), "B");
    assert.equal(icon({ id, addedBy: "user", label: "B" }), "A", "not named, so not changed"); assert.equal(icon({ addedBy: "user", icon: "" }), "A", "no ID"); assert.equal(icon({ id, addedBy: "queen", icon: "" }), "A");
    assert.equal(icon({ id, addedBy: "user", icon: "<b>" }), "A", "a refused icon is no wish to clear it");
  });
  test("Q3: a pattern keeps its spaces and is never cut", () => {
    const dir = tempDir("rsds-v121-pat-"); for (const [n, at] of [["Report  01.txt", 1000], ["Report  02.txt", 2000], ["Report 01.txt", 3000]]) { const f = path.join(dir, n); fs.writeFileSync(f, "x"); fs.utimesSync(f, at, at); }
    const picked = (latestPattern) => resolveItem(again(add(EMPTY, { target: dir, latestPattern })).items[0]).name;
    assert.equal(picked("Report  01.txt"), "Report  01.txt"); assert.equal(picked("Report  *.txt"), "Report  02.txt"); assert.equal(picked("Report 0?.txt"), "Report 01.txt"); assert.equal(newestMatch(dir, "Report  03.txt"), null);
    assert.equal(cleanLatestPattern("  a  b.txt "), "a  b.txt"); assert.equal(cleanLatestPattern("   "), ""); assert.equal(cleanLatestPattern("a".repeat(160)).length, 160); assert.throws(() => cleanLatestPattern("a".repeat(161)), (e) => e.status === 400 && /160/.test(e.message));
    const said = (latestPattern) => cleanQuickLaunchSuggestions([{ target: dir, latestPattern }]); assert.equal(said("Report  *.txt")[0].latestPattern, "Report  *.txt"); assert.deepEqual(said("a".repeat(161)), [], "never another file than the one she meant"); assert.equal(said(5)[0].latestPattern, "");
  });
  test("Q4: a name never ends in half an emoji", () => {
    const label = `${"A".repeat(39)}\u{1f41d}tail`; assert.equal(add(EMPTY, { target: "https://example.org/", label }).items[0].label, "A".repeat(39)); assert.equal(cleanQuickLaunchSuggestions([{ target: "https://example.org/", label }])[0].label, "A".repeat(39));
    assert.equal(add(EMPTY, { target: "https://example.org/", label: `${"A".repeat(38)}\u{1f41d}` }).items[0].label, `${"A".repeat(38)}\u{1f41d}`);
  });
});
