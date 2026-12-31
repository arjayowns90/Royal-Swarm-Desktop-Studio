// v1.2.1 QA fixes, wave 5: long addresses that vanished after a restart, half emojis and wrong characters in imported names, downloads
// without an end time, voice answers that say nothing about silence, cleared drafts that came back, and a manual update check that
// stayed on. Everything runs in temporary folders with counted stand-ins; nothing is spoken and nothing is downloaded.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readChromiumBookmarksFile, readChromiumHistoryFile, readFirefoxPlacesFile } from "../server/browser_import.mjs";
import { createBrowserStore, parseBookmarksImport } from "../server/browser_store.mjs";
import { createUiMemory } from "../server/ui_memory.mjs";
import { createUpdateChecker } from "../server/updater.mjs";
import { plainSpeech } from "../server/voice.mjs";
import { updateButtonText, updateStatusLine, wireAboutUpdate } from "../web/update_ui.js";
import { createVoice } from "../web/voice.js";
import { tempDir } from "./temp_dirs.mjs";

const SRC = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok, what, ms = 6000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error(`waited too long for ${what}`); await sleep(5); } };
const BEE = "\u{1f41d}";

// ==== Browser ====
describe("B1: an address that was accepted is still there after a restart", () => {
  const open = (dir) => createBrowserStore({ dataDir: dir }); const letters = (n) => `https://example.org/${"\u5b57".repeat(n)}`; // one letter becomes nine characters
  const kept = (dir) => { const s = open(dir); return [s.getBookmarks().bookmarks.length, s.getHistory().total]; };
  test("the limit counts the address as it is saved", () => {
    const dir = tempDir("rsds-v121-br-"); const s = open(dir);
    s.addBookmark({ url: letters(900), title: "ok" }); assert.ok(s.recordHistory({ url: letters(900) })); s.flush(); assert.deepEqual(kept(dir), [1, 1]);
    assert.throws(() => s.addBookmark({ url: letters(950) }), (e) => e.status === 400 && /too long/.test(e.message)); assert.throws(() => s.addBookmark({ url: "ftp://x" }), /must be http/); assert.equal(s.recordHistory({ url: letters(950) }), null);
    const id = s.getBookmarks().bookmarks[0].id; assert.throws(() => s.updateBookmark(id, { url: letters(950) }), /too long/);
    const m = s.mergeUnifiedImport({ bookmarks: [{ url: letters(950) }], history: [{ url: letters(950) }] }); assert.deepEqual([m.bookmarksSkipped, m.historySkipped], [1, 1]);
    assert.equal(s.importBookmarks(`<DT><A HREF="${letters(950)}">x</A><A HREF="https://a.example/">a</A>`).added, 1); assert.equal(s.recordDownload({ name: "a", url: letters(950) }).url, "");
    s.flush(); assert.deepEqual(kept(dir), [2, 1]); assert.equal(fs.readdirSync(dir).some((n) => n.includes("corrupt")), false);
  });
  test("one that an older version saved still loads, whatever its length, and can be renamed", () => {
    const dir = tempDir("rsds-v121-br-"); const long = new URL(letters(5000)).href; assert.ok(long.length > 40_000);
    fs.writeFileSync(path.join(dir, "browser_data.json"), JSON.stringify({ v: 1, history: [{ id: "h1", url: long, title: "", favicon: "", visitedAt: 5, visitCount: 1 }], bookmarks: [{ id: "bm1", url: long, title: "old", folder: "", favicon: "", createdAt: 5 }], downloads: [], settings: { homepage: new URL(letters(500)).href } }));
    const s = open(dir); s.updateSettings({ settings: { showBookmarksBar: true } }); s.updateBookmark("bm1", { url: long, title: "new" }); s.flush();
    const again = open(dir); assert.deepEqual([again.getBookmarks().bookmarks[0].title, again.getBookmarks().bookmarks[0].url === long, again.getHistory().total, again.getSettings().settings.homepage], ["new", true, 1, new URL(letters(500)).href]);
  });
  test("a start page is measured the same way", () => {
    const s = open(tempDir("rsds-v121-br-")); assert.throws(() => s.updateSettings({ settings: { homepage: letters(500) } }), /homepage/); s.updateSettings({ settings: { homepage: letters(200) } }); s.flush(); assert.equal(open(path.dirname(s.dataPath)).getSettings().settings.homepage, new URL(letters(200)).href);
  });
});

test("B2: no imported name ends in half an emoji", () => {
  const dir = tempDir("rsds-v121-imp-"); const at = (n) => `${"X".repeat(n - 1)}${BEE}Tail`; const url = "https://example.org/";
  const file = path.join(dir, "Bookmarks"); const part = `${"F".repeat(39)}`; // three folders whose joined name is cut in the middle of the bee
  const link = (name) => ({ type: "url", name, url: `${url}${name.length}` }); const folder = (name, ...children) => ({ type: "folder", name, children });
  fs.writeFileSync(file, JSON.stringify({ roots: { bookmark_bar: folder("Bookmarks bar", folder(at(60), link(at(200))), folder(part, folder(part, folder(`${"G".repeat(39)}${BEE}x`, link("deep"))))) } }));
  const sql = (name, ...lines) => { const f = path.join(dir, name); const db = new DatabaseSync(f); for (const l of lines) db.exec(l); db.close(); return f; };
  const fire = sql("places.sqlite", "CREATE TABLE moz_places (id INTEGER, url TEXT, title TEXT, visit_count INTEGER, last_visit_date INTEGER)", "CREATE TABLE moz_bookmarks (id INTEGER, type INTEGER, parent INTEGER, fk INTEGER, title TEXT, dateAdded INTEGER)",
    `INSERT INTO moz_places VALUES (1, '${url}', '${at(240)}', 3, 1700000000000000)`, `INSERT INTO moz_bookmarks VALUES (5, 2, 0, NULL, '${at(60)}', 0), (6, 1, 5, 1, '${at(200)}', 0)`);
  const chrome = sql("History", "CREATE TABLE urls (url TEXT, title TEXT, visit_count INTEGER, last_visit_time INTEGER)", `INSERT INTO urls VALUES ('${url}', '${at(240)}', 1, 13350000000000000)`);
  const a = readChromiumBookmarksFile(file); const b = readFirefoxPlacesFile(fire); const c = readChromiumHistoryFile(chrome);
  assert.deepEqual([a[0].title, a[0].folder, a[1].folder], ["X".repeat(199), "X".repeat(59), `${part}/${part}/${"G".repeat(39)}`]);
  assert.deepEqual([b.bookmarks[0].title.length, b.bookmarks[0].folder.length, b.history[0].title.length, c[0].title.length], [199, 59, 239, 239]);
  for (const s of [...a, ...b.bookmarks].flatMap((x) => [x.title, x.folder]).concat(b.history[0].title, c[0].title)) assert.ok(s.isWellFormed());
});

test("B3: a download that is reported as ended has an end time from its first row on", () => {
  for (const state of ["done", "failed", "canceled"]) { const dir = tempDir("rsds-v121-dl-"); const s = createBrowserStore({ dataDir: dir }); const t = Date.now(); const r = s.recordDownload({ id: "a", name: "a.mhtml", state }); assert.ok(r.finishedAt >= t, state); s.flush(); assert.equal(createBrowserStore({ dataDir: dir }).getDownloads().items[0].finishedAt, r.finishedAt); }
  const s = createBrowserStore({ dataDir: tempDir("rsds-v121-dl-") }); for (const state of ["started", "progress", "paused"]) assert.equal(s.recordDownload({ id: "b", name: "b", state }).finishedAt, null); assert.ok(s.recordDownload({ id: "b", name: "b", state: "done" }).finishedAt);
});

test("B4: signs in a bookmark file are read once, also hexadecimal ones", () => {
  const one = (title, href = "https://example.org/", folder = "") => parseBookmarksImport(`<DL>${folder && `<DT><H3>${folder}</H3>`}<DL><DT><A HREF="${href}">${title}</A></DL></DL>`)[0];
  for (const [raw, want] of [["A &amp;lt; B", "A &lt; B"], ["A &lt; B &AMP; C", "A < B & C"], ["Bee &#128029;", `Bee ${BEE}`], ["Bee &#x1F41D;", `Bee ${BEE}`], ["Bee &#X1f41d;", `Bee ${BEE}`], ["&quot;a&#39;&apos;", "\"a''"], ["&amp;#x41;", "&#x41;"], ["a&#xD83D;b&#55357;c", "abc"], ["a&#x110000;b&#99999999999;&#7;c", "abc"], ["a &nbsp; b &#; &#x;", "a &nbsp; b &#; &#x;"]]) assert.equal(one(raw).title, want, raw);
  assert.equal(one("x", "https://example.org/?a=1&amp;b=&amp;lt;&#x41;").url, "https://example.org/?a=1&b=&lt;A"); assert.equal(one("x", "https://example.org/", "R&amp;amp;D &#x1F41D;").folder, `R&amp;D ${BEE}`);
});

// ==== Voice ====
test("V3: a cut reply never ends in half an emoji", () => {
  for (const c of ["\u5b57", "a"]) { const s = plainSpeech(`${c.repeat(898)}${BEE}end`); assert.ok(s.isWellFormed()); assert.equal(s, `${c.repeat(898)}\u2026`); } assert.ok(plainSpeech(`${"a".repeat(897)}${BEE}end`).includes(BEE));
});

describe("V1 and V2: when the page may speak", { concurrency: 1 }, () => {
  const KEYS = ["document", "window", "localStorage", "fetch", "Audio", "speechSynthesis", "SpeechSynthesisUtterance", "requestAnimationFrame", "cancelAnimationFrame", "navigator", "AudioContext", "addEventListener", "SpeechRecognition"];
  const WIN = { silentTts: false, mode: "local", ttsEngine: "windows", readAloudEngine: "windows", sttEngine: "windows" }; const { silentTts: _no, ...HALF } = WIN; const TEXT = "This is the first sentence here. This is the second sentence here.";
  /** The page's voice with a speaker that only counts. answers = what /api/voice/status says, one after the other; the last one stays. */
  async function page(t, answers) {
    const kept = KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]); const put = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    const el = () => ({ dataset: {}, style: {}, children: [], hidden: false, textContent: "", innerHTML: "", value: "", classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, setAttribute() {}, removeAttribute() {}, addEventListener() {}, dispatchEvent() {}, setSelectionRange() {}, focus() {}, querySelector: () => el() });
    const els = new Map(); const heard = { said: 0, status: 0 }; const on = {}; const composer = el();
    put("document", { querySelector: (s) => { if (!els.has(s)) els.set(s, el()); return els.get(s); }, getElementById: (id) => (id === "composer" ? composer : null), createElement: el, addEventListener() {}, activeElement: null }); put("window", globalThis); put("addEventListener", (k, f) => { (on[k] ||= []).push(f); }); put("localStorage", { getItem: () => null, setItem() {} });
    put("requestAnimationFrame", () => 0); put("cancelAnimationFrame", () => {}); put("navigator", { userAgent: "Mozilla/5.0 Chrome/140" }); put("AudioContext", undefined); put("SpeechRecognition", class { start() {} stop() { this.onend?.(); } abort() {} });
    put("SpeechSynthesisUtterance", class { constructor(s) { this.text = s; } }); put("speechSynthesis", { speaking: false, pending: false, getVoices: () => [], cancel() {}, resume() {}, pause() {}, addEventListener() {}, removeEventListener() {}, speak(u) { heard.said++; setTimeout(() => { u.onstart?.({}); u.onend?.({}); }, 1); } });
    put("Audio", class { constructor() { heard.said++; } addEventListener() {} pause() {} play() { setTimeout(() => this.onended?.(), 1); return Promise.resolve(); } });
    put("fetch", async (u) => { if (!String(u).includes("/api/voice/status")) return { ok: true, status: 200, json: async () => ({}) }; const a = answers[Math.min(heard.status++, answers.length - 1)]; if (a === "down") throw new TypeError("Failed to fetch"); const v = typeof a === "function" ? await a() : a; return { ok: true, status: 200, json: async () => v }; });
    const voice = createVoice({ getActiveThreadId: () => "thr_1" });
    t.after(() => { if (voice.dictating) voice.stopDictate({ cancel: true }); voice.stopSpeaking(); voice.close(); for (const [k, d] of kept) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } });
    /** Read something out loud and say whether a speaker was used. */
    const speaks = async () => { const before = heard.said; voice.readAloud("m", TEXT); await until(() => voice.readingId === null && voice.state !== "speaking", "the end of the reply"); await sleep(5); return heard.said > before; };
    return { voice, heard, speaks, fire: (k) => { for (const f of on[k] || []) f({}); } };
  }
  test("V1: a damaged later answer changes nothing about a mute, or about speech", async (t) => {
    for (const bad of [null, "true", "false", 0, undefined]) for (const [first, want] of [[true, false], [false, true]]) {
      const p = await page(t, [{ ...WIN, silentTts: first }, { ...WIN, silentTts: bad, autoMuteSec: 7 }]); await p.voice.refresh(); assert.equal(await p.speaks(), want); await p.voice.refresh(); assert.equal(await p.speaks(), want, `${first} then ${String(bad)}`);
    }
    const p = await page(t, [{ ...WIN, silentTts: true }, WIN]); await p.voice.refresh(); await p.voice.refresh(); assert.equal(await p.speaks(), true, "a real answer still counts");
  });
  test("V2: an incomplete first answer is asked for again by itself", async (t) => {
    for (const first of [HALF, { ...WIN, silentTts: null }, null]) { const p = await page(t, [first, WIN]); await p.voice.refresh(); assert.equal(await p.speaks(), false); await until(() => p.heard.status === 2, "the second question", 3000); await sleep(10); assert.equal(await p.speaks(), true); await sleep(20); assert.equal(p.heard.status, 2); }
  });
  test("V2: starting to dictate closes the voice bar, and the question is still asked again", async (t) => {
    const p = await page(t, [HALF, WIN]); await p.voice.refresh(); p.voice.toggle(); assert.equal(p.voice.open, true); p.voice.toggleDictate(); assert.deepEqual([p.voice.open, p.voice.dictating], [false, true]);
    await until(() => p.heard.status === 2, "the second question", 4000); p.voice.toggleDictate(); await sleep(10); assert.equal(await p.speaks(), true);
  });
  test("V2: closing ends the waiting; the next use goes on; leaving the page ends it for good", async (t) => {
    const p = await page(t, [HALF, "down", WIN]); await p.voice.refresh(); p.voice.close(); await sleep(1300); assert.equal(p.heard.status, 1, "nothing is asked behind a closed bar");
    assert.equal(await p.speaks(), false); await until(() => p.heard.status === 3, "the remaining questions", 8000); await sleep(10); assert.equal(await p.speaks(), true);
    let open; const slow = await page(t, [() => new Promise((_ok, no) => { open = () => no(new TypeError("Failed to fetch")); }), WIN]); const asked = slow.voice.refresh(); await sleep(5); slow.voice.close(); open(); await asked; await sleep(1200); assert.equal(slow.heard.status, 1, "an answer that comes after closing starts nothing");
    const gone = await page(t, [HALF, WIN]); await gone.voice.refresh(); gone.fire("pagehide"); assert.equal(await gone.speaks(), false); await sleep(1300); assert.equal(gone.heard.status, 1);
  });
});

// ==== Saved views ====
describe("U1: a draft that was cleared elsewhere does not come back", { concurrency: 1 }, () => {
  class Store { #m = new Map(); get length() { return this.#m.size; } key(i) { return [...this.#m.keys()][i] ?? null; } getItem(k) { return this.#m.has(k) ? this.#m.get(k) : null; } setItem(k, v) { if (this.full && !this.#m.has(k)) throw new Error("full"); this.#m.set(String(k), String(v)); } removeItem(k) { this.#m.delete(k); } }
  const PROTO = { setItem: Store.prototype.setItem, removeItem: Store.prototype.removeItem }; let run = 0; const LIST = "hmd_mem_synced"; const list = (st) => JSON.parse(st.getItem(LIST) || "[]").sort();
  /** One app folder and the real browser module. Every open() is a new start of the page at the address `st`. */
  async function world(t) {
    const had = Object.fromEntries(["fetch", "document", "addEventListener"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)])); const put = (k, value) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
    t.after(() => { Object.assign(Store.prototype, PROTO); for (const [k, d] of Object.entries(had)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } });
    const disk = createUiMemory(tempDir("rsds-v121-mem-")); let clock = 1000; const real = Date.now; Date.now = () => clock; t.after(() => { Date.now = real; });
    const w = { disk, answer: null, post: null, tick: (n = 1000) => { clock += n; } };
    const reply = (status, v) => ({ ok: status < 400, status, json: async () => v });
    put("fetch", async (_u, o = {}) => { if (o.method !== "POST") return w.answer ? w.answer() : reply(200, disk.read()); if (w.post) return w.post(o); const b = JSON.parse(o.body); try { return reply(200, disk.write(b.values, b.at)); } catch (e) { return reply(e.status || 500, {}); } });
    put("document", { getElementById: () => null, addEventListener() {}, visibilityState: "visible" }); put("addEventListener", () => {});
    // the real module text, with a token of its own and without the start it does for the real page
    w.open = async (st) => {
      Object.assign(Store.prototype, PROTO); const src = SRC("web/ui_memory.js").replace('import { api, authToken } from "./api.js";', 'const authToken = () => "t"; const api = async (p, _b, { signal } = {}) => { const r = await fetch(p, { signal }); const d = await r.json(); if (!r.ok) throw new Error("HTTP"); return d; };').replace(/export const uiMemory = [^\n]*/, "");
      const mod = await import(`data:text/javascript,${encodeURIComponent(src)}//${++run}`); const m = await mod.startUiMemory({ storage: st, savedAt: disk.at() }); const save = async () => { m.flush(); await sleep(5); }; return { ...m, save, mod };
    };
    return w;
  }
  test("cleared at another address: gone after the restart here, twice", async (t) => {
    const w = await world(t); const a = new Store(); const b = new Store();
    const one = await w.open(a); w.tick(); a.setItem("hmd_drafts", "sent already"); a.setItem("hmd_tab", "chat"); a.setItem("hmd_files", "1 file"); await one.save(); assert.deepEqual(list(a), ["hmd_drafts", "hmd_files", "hmd_tab"]);
    const two = await w.open(b); assert.equal(two.plan, "restore"); assert.equal(b.getItem("hmd_drafts"), "sent already"); assert.deepEqual(list(b), ["hmd_drafts", "hmd_files", "hmd_tab"], "a restore confirms too");
    w.tick(); b.removeItem("hmd_drafts"); b.removeItem("hmd_files"); b.setItem("hmd_tab", "browser"); await two.save(); assert.deepEqual(list(b), ["hmd_tab"]);
    assert.equal((await w.open(a)).plan, "restore"); assert.deepEqual([a.getItem("hmd_drafts"), a.getItem("hmd_files"), a.getItem("hmd_tab")], [null, null, "browser"]); assert.deepEqual(list(a), ["hmd_tab"]);
    assert.equal((await w.open(a)).plan, "none"); assert.equal(a.getItem("hmd_drafts"), null); assert.equal(JSON.stringify(w.disk.read()).includes("synced"), false, "the list never leaves this browser");
  });
  /** `a` holds what `prepare` left there, then another address saves something newer, then `a` starts again. */
  async function later(t, prepare, onStart = () => {}) {
    const w = await world(t); const a = new Store(); const one = await w.open(a); w.tick(); a.setItem("hmd_keep", "x"); await prepare(w, a, one); w.post = null;
    w.tick(9000); w.disk.write({ hmd_tab: "browser" }, Date.now()); onStart(w, a); const plan = (await w.open(a)).plan; w.answer = null; return { w, a, plan };
  }
  test("what the server never confirmed stays: too large, refused as full, offline", async (t) => {
    const cases = {
      "over 2 MB": async (_w, a, one) => { a.setItem("hmd_drafts", "d".repeat(2 * 1024 * 1024 + 1)); await one.save(); },
      "answer 413": async (w, a, one) => { w.post = async () => ({ ok: false, status: 413 }); a.setItem("hmd_drafts", "d"); await one.save(); },
      offline: async (w, a, one) => { a.setItem("hmd_drafts", "old"); await one.save(); w.disk.write({ hmd_drafts: null }, Date.now()); w.post = async () => { throw new TypeError("offline"); }; a.setItem("hmd_drafts", "new words"); await one.save(); },
      "edited while the save ran": async (w, a, one) => { let go; const wait = new Promise((r) => { go = r; }); w.post = async () => { await wait; return { ok: true, status: 200 }; }; a.setItem("hmd_drafts", "first"); one.flush(); a.setItem("hmd_drafts", "second"); go(); await sleep(5); },
      "edited in a second window while the save ran": async (w, a, one) => { let go; const wait = new Promise((r) => { go = r; }); w.post = async () => { await wait; return { ok: true, status: 200 }; }; a.setItem("hmd_drafts", "first"); one.flush(); PROTO.setItem.call(a, "hmd_drafts", "second"); go(); await sleep(5); },
    };
    for (const [why, prepare] of Object.entries(cases)) await t.test(why, async (s) => { const { a, plan } = await later(s, prepare); assert.equal(plan, "restore"); assert.ok(a.getItem("hmd_drafts"), why); assert.equal(a.getItem("hmd_tab"), "browser"); });
  });
  test("a damaged, old or missing answer removes nothing", async (t) => {
    const bad = { "no values": { at: 9e14 }, "a list": { at: 9e14, values: [] }, "text": { at: 9e14, values: "x" }, "no clock": { values: {} }, "an old clock": { at: 5, values: {} }, nothing: null };
    for (const [why, v] of Object.entries(bad)) await t.test(why, async (s) => { const { a } = await later(s, async (_w, st, one) => { st.setItem("hmd_drafts", "mine"); await one.save(); assert.ok(list(st).includes("hmd_drafts")); }, (w) => { w.disk.write({ hmd_drafts: null }, Date.now()); w.answer = async () => ({ ok: true, status: 200, json: async () => v }); }); assert.equal(a.getItem("hmd_drafts"), "mine", why); });
    await t.test("an error", async (s) => { const { a } = await later(s, async (_w, st, one) => { st.setItem("hmd_drafts", "mine"); await one.save(); }, (w) => { w.disk.write({ hmd_drafts: null }, Date.now()); w.answer = async () => ({ ok: false, status: 500, json: async () => ({}) }); }); assert.equal(a.getItem("hmd_drafts"), "mine"); });
  });
  test("other keys, a damaged list and a second window's edit are left alone", async (t) => {
    const { w, a } = await later(t, async (_w, st, one) => { st.setItem("hmd_drafts", "mine"); st.setItem("other", "o"); await one.save(); }, (_w, st) => { PROTO.setItem.call(st, LIST, "{broken"); }); assert.deepEqual([a.getItem("hmd_drafts"), a.getItem("other")], ["mine", "o"]);
    const mod = (await w.open(new Store())).mod; assert.equal(mod.isMemoryKey(LIST), false); assert.deepEqual(Object.keys(mod.snapshotKeys(a)).includes(LIST), false);
    const b = new Store(); const one = await w.open(b); w.tick(20_000); b.setItem("hmd_drafts", "x"); await one.save(); assert.ok(list(b).includes("hmd_drafts")); PROTO.setItem.call(b, LIST, "[]"); b.setItem("hmd_tab", "y"); await one.save(); assert.deepEqual(list(b), ["hmd_tab"], "what another window took off the list is not put back");
  });
});

// ==== Updates ====
describe("D1: a manual check is one check", () => {
  const REPO = "your-org/hmd"; const web = ["https://github", "com"].join(".");
  function checker({ check = false, env = {} } = {}) {
    const s = { calls: 0, check, now: 1_000_000, version: "v9.9.9", next: null };
    s.u = createUpdateChecker({ currentVersion: "1.3.0", getSettings: () => ({ check: s.check, repo: REPO }), env, now: () => s.now, cacheMs: 300_000, fetchImpl: async (_u, o) => {
      s.calls++; if (s.next === "down") throw new Error("down"); if (o?.headers?.["if-none-match"]) return { ok: false, status: 304, headers: new Headers() };
      return { ok: true, status: 200, headers: new Headers({ etag: "e1" }), json: async () => ({ tag_name: s.version, html_url: `${web}/${REPO}/releases/tag/${s.version}`, assets: [{ name: "Royal-Swarm-Desktop-Studio-Setup.exe", state: "uploaded", size: 5, browser_download_url: `${web}/${REPO}/releases/download/${s.version}/Royal-Swarm-Desktop-Studio-Setup.exe` }] }) };
    } }); return s;
  }
  const seen = (x) => [x.enabled, x.manual, x.updateAvailable, x.latest];
  test("the result stays, but nothing is asked again without a click", async () => {
    const s = checker(); assert.deepEqual(seen(await s.u.check({ force: true })), [false, false, false, null]); assert.equal(s.calls, 0);
    assert.deepEqual(seen(await s.u.check({ force: true, manual: true })), [false, true, true, "9.9.9"]); assert.equal(s.calls, 1);
    for (const o of [{}, { force: true }]) { s.now += 400_000; assert.deepEqual(seen(await s.u.check(o)), [false, true, true, "9.9.9"]); } assert.equal(s.calls, 1); assert.ok(s.u.status().assetUrl);
    assert.deepEqual(seen(await s.u.check({ force: true, manual: true })), [false, true, true, "9.9.9"], "also after a 304"); assert.equal(s.calls, 2);
    s.check = true; s.now += 400_000; assert.deepEqual(seen(await s.u.check()), [true, false, true, "9.9.9"]); s.check = false; assert.deepEqual(seen(s.u.status()), [false, false, false, "9.9.9"], "switched off again: as before");
    assert.deepEqual(seen(await s.u.check({ manual: true })), [false, true, true, "9.9.9"], "a click that finds a fresh result counts as well"); assert.equal(s.calls, 3);
  });
  test("the global switch and a test run still win; a failed click shows no button", async () => {
    const off = checker({ env: { ROYALSWARM_NO_UPDATE_CHECK: "1" } }); assert.deepEqual(seen(await off.u.check({ force: true, manual: true })), [false, false, false, null]); assert.equal(off.calls, 0);
    const under = createUpdateChecker({ currentVersion: "1.0.0", getSettings: () => ({ check: false }), env: { NODE_TEST_CONTEXT: "child" } }); assert.deepEqual(seen(await under.check({ force: true, manual: true })), [false, false, false, null]);
    const s = checker(); s.next = "down"; const x = await s.u.check({ force: true, manual: true }); assert.deepEqual([x.manual, x.updateAvailable, x.error], [true, false, "down"]);
  });
  test("the top bar, About and Settings show the button and the right words", async () => {
    const s = checker(); const off = await s.u.check(); const found = await s.u.check({ force: true, manual: true }); assert.equal(updateButtonText(off), ""); assert.equal(updateButtonText(found), "Update to v9.9.9"); assert.match(updateStatusLine(off), /disabled/); assert.equal(updateStatusLine(found), "v9.9.9 is available");
    const same = checker(); same.version = "v1.3.0"; assert.equal(updateStatusLine(await same.u.check({ force: true, manual: true })), "Up to date (v1.3.0)");
    const parts = {}; const el = () => ({ hidden: true, textContent: "", classList: { toggle() {}, remove() {}, add() {} } }); const box = { isConnected: true, querySelector: (q) => (parts[q] ||= el()) }; wireAboutUpdate({ querySelector: () => box }, { api: async () => found, skipInitialFetch: true }); await parts["[data-au-check]"].onclick(); assert.deepEqual([parts["[data-au-go]"].hidden, parts["[data-au-go]"].textContent, parts["[data-au-msg]"].textContent], [false, "Update to v9.9.9", "v9.9.9 is available"]);
    const settings = SRC("web/settings_modal.js"); assert.match(settings, /const text = \(s\?\.enabled \|\| s\?\.manual\) && s\?\.updateAvailable && s\?\.latest \?/); assert.match(settings, /: !s\.enabled && !s\.manual \? \(s\.reason/); assert.doesNotMatch(settings, /text = s\?\.enabled &&/);
  });
});
