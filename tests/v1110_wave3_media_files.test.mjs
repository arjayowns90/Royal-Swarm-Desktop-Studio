// v1.1.10 Wave 3, files from outside: A1 (damaged archives), A2 (the file budget), M1 (cut-off media) and B3 (an unreadable browser
// profile). Everything is built here in temporary folders; no window, no network, no real browser profile.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { saveBackground, findBackground, validateBackgroundUpload } from "../server/appearance.mjs";
import { importFromBrowsers } from "../server/browser_import.mjs";
import { createBrowserStore } from "../server/browser_store.mjs";
import { pictureType } from "../server/contact_sheet.mjs";
import { mediaProblem } from "../server/media_shape.mjs";
import { createMediaStore } from "../server/media_store.mjs";
import { StateStore } from "../server/state_store.mjs";
import { createTarSink, extractArchive, extractArchiveSync } from "../server/untar.mjs";
import { box, jpegBytes, mp4Bytes, wavBytes } from "./media_fixtures.mjs";
import { tempDir } from "./temp_dirs.mjs";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const tmp = (name) => tempDir(`rsds-w3-${name}-`);

function header(name, size = 0, type = "0", { signed = false } = {}) {
  const h = Buffer.alloc(512); h.write(name, 0, "utf8"); h.write(`${size.toString(8).padStart(11, "0")}\0`, 124); h.write(type, 156); h.write("ustar\0", 257); h.fill(0x20, 148, 156);
  h.write(`${h.reduce((sum, b) => sum + (signed && b > 127 ? b - 256 : b), 0).toString(8).padStart(6, "0")}\0 `, 148); return h;
}
const entry = (name, text = "", type = "0") => { const b = Buffer.from(text); return Buffer.concat([header(name, b.length, type), b, Buffer.alloc((512 - (b.length % 512)) % 512)]); };
const END = Buffer.alloc(1024);

describe("A1: a damaged archive is refused and leaves nothing behind", () => {
  const good = Buffer.concat([entry("model/a.txt", "hello"), entry("model/b.txt", "x".repeat(700)), END]);
  const unpack = (bytes, opts) => { const root = tmp("tar"); const file = path.join(root, "a.tar"); const dest = path.join(root, "out"); fs.writeFileSync(file, bytes); let stats = null; let error = null; try { stats = extractArchiveSync(file, dest, opts); } catch (e) { error = e.message; } return { stats, error, dest, file }; };
  test("a whole archive unpacks, also without its end marks, packed with gzip, and with the old signed checksum", () => {
    for (const bytes of [good, good.subarray(0, good.length - 1024), zlib.gzipSync(good)]) { const r = unpack(bytes); assert.equal(r.error, null); assert.deepEqual([r.stats.files, r.stats.bytes, fs.readFileSync(path.join(r.dest, "model", "a.txt"), "utf8")], [2, 705, "hello"]); }
    assert.equal(unpack(Buffer.concat([header("caf\u00e9.txt", 0, "0", { signed: true }), END])).stats.files, 1);
    const unpadded = Buffer.concat([entry("a.txt"), header("b.txt", 5), Buffer.from("hello")]); assert.equal(unpack(unpadded).stats.bytes, 5, "only the padding is missing");
  });
  test("a changed header, a cut file, a cut header and a name without its file are all errors", () => {
    const flipped = Buffer.from(good); flipped[3] ^= 1;
    const cases = [[flipped, /checksum/], [good.subarray(0, 512 + 3), /middle of a file/], [good.subarray(0, 1024 + 200), /middle of a header/], [good.subarray(0, 1024 + 512 + 600), /middle of a file/],
      [Buffer.concat([entry("a.txt", "a"), entry("././@LongLink", "far/away.txt\0", "L")]), /announced/], [Buffer.concat([entry("PaxHeader", "17 path=far.txt\n", "x")]), /announced/]];
    for (const [bytes, why] of cases) { const r = unpack(bytes); assert.match(String(r.error), why); assert.equal(fs.existsSync(r.dest), false, `${why}: the half-filled folder is gone`); fs.rmSync(r.file); }
  });
  test("a folder that was there before keeps what it held", () => {
    const root = tmp("keep"); const file = path.join(root, "a.tar"); const dest = path.join(root, "out"); fs.mkdirSync(dest); fs.writeFileSync(path.join(dest, "mine.txt"), "mine"); fs.writeFileSync(file, good.subarray(0, 515));
    assert.throws(() => extractArchiveSync(file, dest), /middle of a file/); assert.equal(fs.readFileSync(path.join(dest, "mine.txt"), "utf8"), "mine");
  });
  test("the real worker thread reports it too", async () => {
    const root = tmp("worker"); const file = path.join(root, "a.tar"); fs.writeFileSync(file, good.subarray(0, 515));
    await assert.rejects(extractArchive(file, path.join(root, "out")), /could not unpack the download \(archive ends in the middle of a file\)/); assert.equal(fs.existsSync(path.join(root, "out")), false);
    fs.writeFileSync(file, good); assert.equal((await extractArchive(file, path.join(root, "out"))).files, 2);
  });
});

describe("A2: folders and files share one budget", () => {
  test("many folders leave no room for as many files", () => {
    const fill = (types) => { const sink = createTarSink(path.join(tmp("budget"), "o"), { maxFiles: 4 }); types.forEach((t, i) => sink.feed(header(`${t === "5" ? "d" : "f"}${i}`, 0, t))); return sink.end(); };
    assert.deepEqual([fill(["5", "5", "0", "0"]).files, fill(["0", "0", "0", "0"]).files], [2, 4]);
    for (const over of [["5", "5", "5", "5", "0"], ["5", "5", "0", "0", "0"], ["0", "0", "0", "0", "5"], ["0", "0", "0", "0", "0"]]) assert.throws(() => fill(over), /too many files/, over.join());
  });
});

describe("M1: a cut-off picture, sound or clip is refused", () => {
  const problem = (b, mime) => mediaProblem(b, mime);
  test("whole files pass, as bytes and as a path", () => {
    const dir = tmp("whole");
    for (const [mime, bytes] of [["image/png", PNG], ["image/jpeg", jpegBytes()], ["audio/wav", wavBytes()], ["video/mp4", mp4Bytes()], ["video/quicktime", mp4Bytes()]]) {
      assert.equal(problem(bytes, mime), null, mime); const f = path.join(dir, "f"); fs.writeFileSync(f, bytes); assert.equal(problem(f, mime), null, `${mime} as a file`);
    }
    for (const mime of ["image/webp", "video/webm", "audio/mpeg", "", undefined, "__proto__", "constructor"]) assert.equal(problem(Buffer.from("x"), mime), null, "a type without a check passes");
  });
  test("what real programs write passes: no end mark, an open length, the index in front or behind", () => {
    const jpg = jpegBytes(); assert.equal(problem(jpg.subarray(0, -2), "image/jpeg"), null, "a JPEG without its end mark");
    for (const len of [0, 0xffffffff]) { const w = wavBytes(); w.writeUInt32LE(len, 40); assert.equal(problem(w, "audio/wav"), null, "a WAV that was streamed"); }
    const [moov, mdat] = [box("moov", box("mvhd", Buffer.alloc(100))), box("mdat", Buffer.alloc(50))]; for (const parts of [[moov, mdat], [mdat, moov], [box("free"), mdat, moov, Buffer.alloc(3)]]) assert.equal(problem(Buffer.concat(parts), "video/mp4"), null);
  });
  test("every cut in the first part of a file is noticed", () => {
    for (let n = 8; n < PNG.length; n++) assert.ok(problem(PNG.subarray(0, n), "image/png"), `PNG, ${n} bytes`);
    const jpg = jpegBytes(); const scan = jpg.length - 34; for (let n = 3; n <= scan; n++) assert.ok(problem(jpg.subarray(0, n), "image/jpeg"), `JPEG, ${n} bytes`);
    const w = wavBytes(); for (let n = 12; n < w.length; n++) assert.ok(problem(w.subarray(0, n), "audio/wav"), `WAV, ${n} bytes`);
    const m = mp4Bytes(); for (let n = 12; n < m.length; n++) assert.ok(problem(m.subarray(0, n), "video/mp4"), `MP4, ${n} bytes`);
    assert.match(problem(Buffer.concat([box("ftyp", Buffer.alloc(8)), box("mdat", Buffer.alloc(90))]), "video/mp4"), /no index/);
  });
  test("the library refuses it, says why, and the take and the picture from before stay", async () => {
    const dataDir = tmp("lib"); const store = new StateStore({ dataDir, storage: "json", swarmStatePath: path.join(dataDir, "s.json") });
    try {
      const pid = store.addProject({ name: "Demo", path: tmp("proj") }).id; const lib = createMediaStore({ store, dataDir }); const pick = tmp("pick");
      const add = (name, bytes) => { const p = path.join(pick, name); fs.writeFileSync(p, bytes); return lib.assets.importPickedFile({ projectId: pid, path: p }); };
      const board = lib.boards.create({ projectId: pid }); const shot = lib.shots.create({ projectId: pid, boardId: board.id, shot: { title: "A" } }); const good = await add("good.mp4", mp4Bytes()); lib.shots.addTake(shot.id, good.id);
      const files = () => fs.readdirSync(path.join(dataDir, "media-library"), { recursive: true }).sort(); const before = files();
      for (const [name, bytes] of [["a.png", PNG.subarray(0, 24)], ["a.jpg", jpegBytes().subarray(0, 24)], ["a.wav", wavBytes().subarray(0, 40)], ["a.mp4", mp4Bytes().subarray(0, 90)]]) await assert.rejects(add(name, bytes), (e) => e.status === 415 && /cannot be opened/.test(e.message) && !e.message.includes(pick), name);
      await assert.rejects(lib.assets.importBytes({ projectId: pid, dataUrl: `data:image/png;base64,${PNG.subarray(0, 40).toString("base64")}` }), { status: 415 });
      assert.deepEqual([lib.shots.get(shot.id).selectedTakeId, lib.assets.list(pid).length, files(), fs.readdirSync(lib.stagingDir)], [good.id, 1, before, []]);
    } finally { await store.close?.(); }
  });
  test("a cut-off background or preview picture is refused and the background from before stays", () => {
    const dir = tmp("bg"); const url = (mime, b) => ({ dataUrl: `data:${mime};base64,${b.toString("base64")}` }); saveBackground(dir, validateBackgroundUpload(url("image/png", PNG)));
    for (const [mime, b] of [["image/png", PNG.subarray(0, 30)], ["image/jpeg", jpegBytes().subarray(0, 24)]]) { assert.throws(() => saveBackground(dir, validateBackgroundUpload(url(mime, b))), { status: 415 }); assert.equal(pictureType(b), null); }
    assert.equal(findBackground(dir).ext, "png"); assert.equal(pictureType(PNG), "png");
  });
});

describe("B3: a browser profile that cannot be read is a warning, never an empty success", () => {
  const profile = (base, name = "Default") => { const d = path.join(base, "Local", "Google", "Chrome", "User Data", name); fs.mkdirSync(d, { recursive: true }); return d; };
  const marks = JSON.stringify({ roots: { bookmark_bar: { type: "folder", name: "Bar", children: [{ type: "url", name: "Docs", url: "https://example.com/", date_added: "13350000000000000" }] } } });
  const history = (d) => { const db = new DatabaseSync(path.join(d, "History")); db.exec("CREATE TABLE urls (id INTEGER PRIMARY KEY, url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER)"); db.prepare("INSERT INTO urls (url, title, visit_count, last_visit_time) VALUES (?, ?, ?, ?)").run("https://example.com/", "Docs", 2, 13380000000000000); db.close(); };
  const run = (base, opts = {}) => importFromBrowsers(createBrowserStore({ dataDir: path.join(base, "data") }), { localAppData: path.join(base, "Local"), appData: path.join(base, "Roaming"), ...opts });
  test("damaged bookmarks and history are named once per profile, without a path; the good parts still come in", () => {
    const base = tmp("browser"); const good = profile(base); fs.writeFileSync(path.join(good, "Bookmarks"), marks); history(good);
    const bad = profile(base, "Profile 1"); fs.writeFileSync(path.join(bad, "Bookmarks"), "{ cut off"); fs.writeFileSync(path.join(bad, "History"), "this is no database at all, just text ".repeat(40));
    const r = run(base); assert.equal(r.errors.length, 1); assert.deepEqual([r.errors[0].browser, r.errors[0].profile], ["chrome", 2]); assert.match(r.errors[0].error, /bookmarks could not be read.*history could not be read/);
    assert.ok(!JSON.stringify(r.errors).includes(path.basename(base)) && !/[\\/]|Profile 1/.test(r.errors[0].error), r.errors[0].error); assert.deepEqual(r.browsersImported, ["chrome"]);
    assert.match(run(base, { history: false }).errors[0].error, /bookmarks/); assert.doesNotMatch(run(base, { history: false }).errors[0].error, /history/, "nobody asked for the history");
  });
  test("an empty or missing file is no problem, and a damaged Firefox file is one", () => {
    const base = tmp("empty"); const d = profile(base); fs.writeFileSync(path.join(d, "Bookmarks"), marks); fs.writeFileSync(path.join(d, "History"), ""); assert.deepEqual(run(base).errors, []);
    const ff = path.join(base, "Roaming", "Mozilla", "Firefox", "Profiles", "x.default-release"); fs.mkdirSync(ff, { recursive: true }); fs.writeFileSync(path.join(ff, "places.sqlite"), "no database ".repeat(200));
    const r = run(base); assert.equal(r.errors.length, 1); assert.equal(r.errors[0].browser, "firefox"); assert.match(r.errors[0].error, /damaged or not in a known format/);
  });
  test("the import panel shows the warnings", () => assert.match(fs.readFileSync(path.join(import.meta.dirname, "..", "web", "browser_import_panel.js"), "utf8"), /res\.errors/));
});
