// v1.2.1 QA fixes, wave 1: the context meter of the right chat, its light colours, focus in the Project Memory dialog, line ends after Undo,
// rules of the user in the notepad, secrets in topic names, and a chat that is deleted while it is compacted.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { findBrowser } from "../scripts/boot_probe.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import { createCheckpointService, eolFilesOf, keptSentence, restoreFiles } from "../server/checkpoints.mjs";
import { openDatabase } from "../server/db_store.mjs";
import { createFreshStart } from "../server/fresh_start.mjs";
import { scrubWorkerText } from "../server/keystore.mjs";
import { Orchestrator } from "../server/orchestrator.mjs";
import * as M from "../server/project_memory.mjs";
import { createSmartCompact, memoryNotice } from "../server/smart_compact.mjs";
import { createContextWidget } from "../web/context_widget.js";
import { tempDir } from "./temp_dirs.mjs";

const WEB = path.resolve(import.meta.dirname, "..", "web");
const defer = () => { const d = {}; d.promise = new Promise((ok, no) => { d.ok = ok; d.no = no; }); return d; };
const settle = () => new Promise((r) => setTimeout(r, 5));

// ==== N1: the context meter ====
describe("context meter: an answer belongs to the chat it was asked for", () => {
  const ctxOf = (id, pct) => ({ pct, usedTokens: pct * 1000, limitTokens: 100_000, configuredTokens: 100_000, modelKey: `model:${id}`, memoryProjectId: `project-${id}`, compactable: true, messageCount: 9, presets: [{ value: 100_000, label: "100K" }, { value: 200_000, label: "200K" }] });
  function rig(t) {
    const kept = globalThis.document; globalThis.document = { addEventListener() {} }; t.after(() => { globalThis.document = kept; });
    const el = () => ({ on: {}, dataset: {}, hidden: false, innerHTML: "", classList: { toggle() {} }, setAttribute() {}, contains: () => true, focus() {}, addEventListener(k, f) { this.on[k] = f; } });
    const pill = el(); const pop = el(); const s = { chat: "A", saved: [], opened: [], toasts: [], compacts: [], pct: { A: 88, B: 40 }, hold: null };
    const widget = createContextWidget({
      pill, pop, getThreadId: () => s.chat, toast: (x) => s.toasts.push(x), openMemory: (id) => s.opened.push(id),
      api: async (url, body) => {
        if (url === "/api/context/settings") { s.saved.push(body); return {}; }
        const id = /threads\/(\w+)\//.exec(url)[1];
        if (url.endsWith("/compact")) { const d = defer(); s.compacts.push({ id, ...d }); return d.promise; }
        if (s.hold) await s.hold.promise;
        return ctxOf(id, s.pct[id]);
      },
    });
    const press = (sel) => pop.on.click({ target: { closest: (q) => (q === sel ? {} : null) } });
    const pick = (value) => pop.on.change({ target: { closest: () => ({ value: String(value), selectedOptions: [{ textContent: "200K" }] }) } });
    return { s, widget, pill, pop, compact: () => press("[data-ctx-act=compact]"), memory: () => press("[data-ctx-act=memory]"), pick, open: async (id) => { s.chat = id; await widget.refresh(); } };
  }
  const compactOff = (pop) => /data-ctx-act="compact" disabled/.test(pop.innerHTML);

  test("chat A's compaction ends while chat B is open: B keeps its own numbers, and a limit is saved for B's model", async (t) => {
    const r = rig(t); await r.open("A"); r.pill.on.click(); await settle();
    const done = r.compact(); await settle(); assert.ok(compactOff(r.pop), "A is being compacted");
    await r.open("B"); assert.ok(!compactOff(r.pop), "B is free: only A is being compacted");
    r.s.compacts[0].ok({ ...ctxOf("A", 12), compacted: true, compactedCount: 5 }); await done; await settle();
    assert.equal(r.widget.snapshot.modelKey, "model:B"); assert.match(r.pill.innerHTML, /40%/); assert.doesNotMatch(r.pill.innerHTML, /12%/);
    await r.pick(200_000); assert.deepEqual(r.s.saved, [{ byModel: { "model:B": 200_000 } }]);
    await r.memory(); assert.deepEqual(r.s.opened, ["project-B"]); assert.match(r.s.toasts[0], /Compacted 5/);
  });
  test("two chats can be compacted at once, one chat only once", async (t) => {
    const r = rig(t); await r.open("A"); r.pill.on.click(); await settle(); const a = r.compact(); r.compact(); await settle();
    await r.open("B"); const b = r.compact(); await settle(); assert.deepEqual(r.s.compacts.map((c) => c.id), ["A", "B"]);
    r.s.compacts[0].ok({ ...ctxOf("A", 12), compacted: true, compactedCount: 1 }); await a; await settle(); assert.ok(compactOff(r.pop), "B still runs");
    r.s.compacts[1].no(new Error("busy")); await b; await settle(); assert.ok(!compactOff(r.pop)); assert.ok(r.s.toasts.includes("busy"));
  });
  test("A, B, then A again: the late answer is not newer than what was read since, so the size is read again", async (t) => {
    const r = rig(t); await r.open("A"); const done = r.compact(); await r.open("B"); await r.open("A"); r.s.pct.A = 15;
    r.s.compacts[0].ok({ ...ctxOf("A", 99), compacted: true, compactedCount: 1 }); await done; await settle(); assert.match(r.pill.innerHTML, /15%/);
  });
  test("the same chat stays open: the answer counts at once, and an older reading cannot come back over it", async (t) => {
    const r = rig(t); await r.open("A"); r.s.hold = defer(); const slow = r.widget.refresh(); const done = r.compact();
    r.s.compacts[0].ok({ ...ctxOf("A", 12), compacted: true, compactedCount: 5 }); await done; assert.match(r.pill.innerHTML, /12%/);
    r.s.hold.ok(); await slow; assert.match(r.pill.innerHTML, /12%/);
  });
  test("while the new chat is still being measured, nothing is saved or opened for the old one", async (t) => {
    const r = rig(t); await r.open("A"); r.s.chat = "B"; r.s.hold = defer(); const wait = r.widget.refresh();
    await r.pick(200_000); await r.memory(); assert.deepEqual([r.s.saved, r.s.opened], [[], []]); r.s.hold.ok(); await wait;
    await r.memory(); assert.deepEqual(r.s.opened, ["project-B"]);
  });
});

// ==== N2 and N4: in a real page ====
describe("the dialogs in a real page", { skip: findBrowser() ? false : "no Chrome / Edge found", timeout: 120_000 }, () => {
  let server; let page; const ev = (x) => page.evaluate(x);
  const HTML = `<!doctype html><link rel="stylesheet" href="/styles.css"><body data-palette="light"><div id="dock"><div class="dock-pane"></div></div><button id="outside">x</button><div id="modalBack" class="modal-back" hidden></div><div id="pop" class="context-pop" style="position:static"></div>
  <script type="module">
  import { openProjectMemory } from "/project_memory.js"; import { contextPopoverHtml } from "/context_widget.js";
  const $ = (s) => document.querySelector(s); let rev = 1;
  const fact = (topic, o = {}) => ({ id: "id-" + topic + "-" + rev++, topic, kind: "fact", text: "text of " + topic, locked: false, source: "user", rev: 1, ...o });
  const db = { entries: [fact("a"), fact("b", { locked: true }), fact("c")], history: [], maxEntries: 40, maxBytes: 8192, bytes: 100, maxTextBytes: 400 };
  const answer = () => structuredClone(db); const byUrl = (u) => db.entries.findIndex((e) => u.includes(e.id));
  const deps = {
    modal: (html) => { const back = $("#modalBack"); back.innerHTML = html; back.hidden = false; return { back, dismiss() { back.hidden = true; back.innerHTML = ""; }, close() {} }; },
    api: async (u, body) => { if (body) db.entries.unshift(fact(body.topic, body)); return answer(); },
    apiPatch: async (u, body) => { const i = byUrl(u); if (window.conflict) { window.conflict = false; db.entries = db.entries.map((e) => ({ ...e, id: e.id + "x" })); throw Object.assign(new Error("changed"), { status: 409 }); } db.entries[i] = { ...db.entries[i], ...body, id: "id-new-" + rev++ }; return answer(); },
    apiDelete: async (u) => { db.entries.splice(byUrl(u), 1); return answer(); },
  };
  $("#pop").innerHTML = contextPopoverHtml({ pct: 20, usedTokens: 20000, limitTokens: 100000, configuredTokens: 100000, messageCount: 9, compactable: true, needsCompact: true, pickedTokens: 100000, memoryProjectId: "p", memoryFacts: 3, breakdown: { messages: 20000 } });
  window.at = () => { const e = document.activeElement; return e.matches("[data-mem-search]") ? "search" : e.dataset.memTab ? "tab " + e.dataset.memTab : e.dataset.mem ? e.dataset.mem + " " + (e.closest("[data-id]")?.querySelector("code")?.textContent || "") : e.name || e.tagName; };
  window.row = (topic, act) => [...document.querySelectorAll(".mem-row")].find((r) => r.querySelector("code").textContent === topic).querySelector('[data-mem="' + act + '"]');
  window.start = () => { $("#outside").focus(); return openProjectMemory({ id: "p", name: "Demo" }, deps); };
  window.__hmd = {};
  </script>`;
  before(async () => {
    server = http.createServer((q, r) => {
      const name = new URL(q.url, "http://x").pathname; if (name === "/") return r.writeHead(200, { "content-type": "text/html" }).end(HTML);
      const file = path.join(WEB, path.basename(name)); if (!/\.(?:js|css)$/.test(name) || !fs.existsSync(file)) return r.writeHead(404).end();
      r.writeHead(200, { "content-type": name.endsWith(".js") ? "text/javascript" : "text/css" }).end(fs.readFileSync(file));
    });
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok)); page = await openCdpPage(`http://127.0.0.1:${server.address().port}/`);
  });
  after(async () => { await page?.close(); server?.closeAllConnections(); server?.close(); });
  const press = async (key, { repeat = 1 } = {}) => { const k = { key, code: key, windowsVirtualKeyCode: key === "Enter" ? 13 : 32, ...(key === "Enter" ? { text: "\r" } : {}) }; for (let i = 0; i < repeat; i++) await page.S("Input.dispatchKeyEvent", { type: "keyDown", ...k, autoRepeat: i > 0 }); await page.S("Input.dispatchKeyEvent", { type: "keyUp", ...k }); await new Promise((r) => setTimeout(r, 40)); };
  const on = (js) => ev(`(() => { ${js}.focus(); return window.at(); })()`);

  test("the search box has the focus on open, and the keyboard keeps its place after every redraw", async () => {
    await ev("window.start()"); assert.equal(await ev("at()"), "search");
    await on('document.querySelector("[data-mem-tab=locked]")'); await press("Enter"); assert.equal(await ev("at()"), "tab locked", "after a tab switch");
    await on('document.querySelector("[data-mem-tab=all]")'); await press("Enter"); assert.equal(await ev("at()"), "tab all");
    await on('row("a", "lock")'); await press("Enter"); assert.equal(await ev("at()"), "lock a", "a locked fact is a new version with a new id"); assert.equal(await ev('row("a", "lock").getAttribute("aria-pressed")'), "true");
    await ev("window.conflict = true"); await press("Enter"); assert.equal(await ev("at()"), "lock a", "after a refused change that was read again"); assert.equal(await ev('document.querySelector("[data-msg]").textContent'), "changed");
    await on('document.querySelector("[data-mem-tab=locked]")'); await press("Enter"); await on('row("b", "lock")'); await press("Enter"); assert.equal(await ev("at()"), "search", "the row left this tab"); await on('document.querySelector("[data-mem-tab=all]")'); await press("Enter");
  });
  test("delete asks once more on the same button; a key that is held down never answers it", async () => {
    await on('row("c", "delete")'); await press("Enter", { repeat: 4 }); assert.equal(await ev("at()"), "delete c"); assert.equal(await ev('row("c", "delete").textContent'), "Really delete");
    await press("Enter"); assert.equal(await ev("at()"), "search", "the row is gone"); assert.equal(await ev('document.querySelectorAll(".mem-row").length'), 2);
  });
  test("a form that closes gives the focus back", async () => {
    await on('row("a", "edit")'); await press("Enter"); assert.equal(await ev("at()"), "text"); await on('document.querySelector("[data-mem=cancel]")'); await press("Enter"); assert.equal(await ev("at()"), "edit a");
    await press("Enter"); await on('document.querySelector("[data-mem-form] [type=submit]")'); await press("Enter"); assert.equal(await ev("at()"), "edit a", "after Save");
    await on('document.querySelector("[data-mem=add]")'); await press("Enter"); await on('document.querySelector("[data-mem=cancel]")'); await press("Enter"); assert.equal(await ev("at()"), "add ");
  });
  test("every text and button of the context popover can be read in the light theme, also under the mouse", async () => {
    const look = () => ev(`(() => {
      const cv = document.createElement("canvas").getContext("2d", { willReadFrequently: true }); const rgb = (...layers) => { cv.fillStyle = "#fff"; cv.fillRect(0, 0, 1, 1); for (const c of layers) { cv.fillStyle = c; cv.fillRect(0, 0, 1, 1); } return [...cv.getImageData(0, 0, 1, 1).data].slice(0, 3); };
      const lum = (c) => { const [r, g, b] = c.map((v) => (v /= 255) <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4); return .2126 * r + .7152 * g + .0722 * b; };
      return [...document.querySelectorAll("#pop .ctx-legend b, #pop .ctx-legend li, #pop .ctx-compact, #pop .ctx-hint, #pop .ctx-default, #pop .ctx-note")].map((e) => { const s = getComputedStyle(e); const bg = rgb(s.backgroundColor); const fg = rgb(s.backgroundColor, s.color); const [a, b] = [lum(bg), lum(fg)].sort((x, y) => y - x); return [e.className || e.tagName, Math.round(100 * (a + .05) / (b + .05)) / 100]; });
    })()`);
    for (const [name, ratio] of await look()) assert.ok(ratio >= 4.5, `${name}: ${ratio}`);
    const { root } = await page.S("DOM.getDocument"); const { nodeIds } = await page.S("DOM.querySelectorAll", { nodeId: root.nodeId, selector: "#pop .ctx-compact" }); assert.equal(nodeIds.length, 3); await page.S("CSS.enable");
    const calm = await ev('getComputedStyle(document.querySelector("#pop .ctx-compact")).backgroundColor'); for (const nodeId of nodeIds) await page.S("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["hover"] });
    await new Promise((r) => setTimeout(r, 400)); assert.notEqual(await ev('getComputedStyle(document.querySelector("#pop .ctx-compact")).backgroundColor'), calm, "the hover colour is really on");
    for (const [name, ratio] of await look()) assert.ok(ratio >= 4.5, `hover ${name}: ${ratio}`);
    assert.equal(await ev('getComputedStyle(document.querySelector("#pop .ctx-legend")).borderTopColor'), "rgb(229, 231, 235)"); assert.deepEqual(page.errors, []);
  });
});

// ==== B2: line ends ====
describe("Undo and line ends in files over 64 KB", () => {
  const git = (d, ...a) => execFileSync("git", a, { cwd: d, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  function repo(files) {
    const d = tempDir("rsds-v121-eol-"); git(d, "init", "-q"); for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["core.autocrlf", "true"], ["commit.gpgsign", "false"]]) git(d, "config", k, v);
    const put = () => { for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(d, n), t, "latin1"); }; put(); git(d, "add", "-A"); git(d, "commit", "-qm", "a"); put(); return d;
  }
  const LF = "a line with LF\n"; const CRLF = "a line, CRLF\r\n";
  test("a second kind of line end behind the first 64 KB is seen, and Undo says that it could not be kept", async () => {
    const files = { "late-crlf.txt": LF.repeat(4700) + "last line\r\n", "late-lf.txt": CRLF.repeat(5800) + "x\ny\n", "lf.txt": LF.repeat(9000), "crlf.txt": CRLF.repeat(9000), "late-nul.bin": LF.repeat(9000) + "\0", "small.txt": `${LF}${CRLF}` };
    const d = repo(files); const e = await eolFilesOf(d, Object.keys(files));
    assert.deepEqual([[...e.mixed].sort(), [...e.lf], [...e.crlf]], [["late-crlf.txt", "late-lf.txt", "small.txt"], ["lf.txt"], ["crlf.txt"]]);
    const S = createCheckpointService(); const b = await S.begin(d); for (const n of Object.keys(files)) fs.appendFileSync(path.join(d, n), "bee\n"); const cp = await S.end(b);
    const r = await restoreFiles(cp.root, cp.beforeTree, cp.afterTree, { ...cp, nested: [] });
    for (const n of ["lf.txt", "crlf.txt", "late-nul.bin"]) assert.equal(fs.readFileSync(path.join(d, n), "latin1"), files[n], n);
    const said = keptSentence(r.kept); assert.match(said, /late-crlf\.txt/); assert.match(said, /late-lf\.txt/); assert.doesNotMatch(said, /late-nul/);
  });
});

// ==== B3 and B4: the notepad ====
const dbs = []; after(() => { for (const db of dbs) db.close(); });
function pad() { const { db } = openDatabase(path.join(tempDir("rsds-v121-mem-"), "a.db")); dbs.push(db); let at = 1000; return { db, m: M.createProjectMemory(db, { now: () => ++at }) }; }
const user = (...texts) => texts.map((text, i) => ({ id: `u${i}`, role: "user", text }));

describe("a rule of the user must be in the user's own words", () => {
  const is = (rule, messages, o) => M.isUserRuleQuote(M.cleanFact(rule, o), messages, o);
  test("short rules, long rules, rules over two lines and double spaces count", () => {
    const long = `Always ${"keep the old saves readable and ".repeat(11)}never ask`; assert.ok(long.length > 300 && Buffer.byteLength(long) <= 400);
    for (const [rule, said] of [["No tabs", "Please: No tabs, thanks"], [long, long], ["Use tabs. Never use spaces.", "Use tabs.\r\nNever use spaces."], ["Use  two spaces here", "Use  two spaces here"], ["no", "no"], ["never use tabs", "I said (never use tabs)!"]]) assert.ok(is(rule, user("hello", said)), rule);
    assert.ok(is("タブを使わない", user("このプロジェクトではタブを使わないでください")), "a language without spaces between words");
  });
  test("parts of words, other people, two messages put together, other letters and too long texts do not", () => {
    for (const [rule, messages] of [["no", user("now and then, I know")], ["No tabs", user("no tabs")], ["use tab", user("use tabs")], ["No tabs", [{ role: "queen", text: "No tabs" }, { role: "worker", text: "No tabs" }]], ["No tabs", user("No", "tabs")], ["", user("x")], ["é".repeat(201), user("é".repeat(201))], ["use café", user("use cafés")]]) assert.ok(!is(rule, messages), rule);
    assert.ok(is("no", user("now no")), "a later whole word counts"); assert.ok(!M.isUserRuleQuote(null, user("null"))); assert.ok(!M.isUserRuleQuote("x", null));
  });
  test("a secret is hidden on both sides in the same way", () => { const o = { scrub: scrubWorkerText }; const said = `Use token ghp_${"a1B2".repeat(10)} for the upload`; assert.ok(is(said, user(said), o)); assert.doesNotMatch(M.cleanFact(said, o), /ghp_/); });
  test("Queen Bee and the run before a compaction both use it", async () => {
    const list = [{ op: "set", topic: "tabs", kind: "user_rule", text: "No tabs" }, { op: "set", topic: "now", kind: "user_rule", text: "no" }]; const said = user("No tabs\nin this project, for now");
    const { m } = pad(); const store = { projectMemory: m, getMessages: () => said, addMessage() {}, updateThread() {} };
    const queen = Orchestrator.prototype.saveMemory.call({ store, mode: () => "turbo", scrub: scrubWorkerText }, "t1", { memoryMarked: true, memoryJson: list }, { project: { id: "p1", path: "x" }, turn: { memoryFrom: "u0" } });
    assert.deepEqual(queen.saved, [{ op: "set", topic: "tabs" }]); assert.equal(queen.refused.length, 1); assert.match(queen.refused[0], /never said this in these words/);
    const b = pad().m; const orch = { scoutSlot: () => ({ providerId: "claude", model: "m" }), runJobSeat: async () => ({ ok: true, text: `CODES: x\nPROJECT_MEMORY: ${JSON.stringify(list)}` }) };
    const claude = { id: "claude", runner: "claude", available: true, tier: "flagship", defaultPrio: "normal", capabilities: ["read_heavy", "summarize", "review", "scout"], model: "m" };
    const smart = createSmartCompact({ store: { ...store, projectMemory: b, getThread: () => ({ id: "t1" }), getProtocol: () => "normal" }, orchestrator: () => orch, getRouterState: async () => ({ providers: { claude }, order: ["claude"], priorities: {}, protocol: "normal" }), tmpRoot: tempDir("rsds-v121-smart-") });
    const r = await smart.sync("t1", said, { project: { id: "p1", path: "x" }, timeoutMs: 5000 }); assert.deepEqual(r.saved, [{ op: "set", topic: "tabs" }], JSON.stringify(r)); assert.equal(r.refused.length, 1);
  });
});

describe("a secret is no topic", () => {
  const scrub = scrubWorkerText; const TOKEN = `ghp_${"a1b2c3d4".repeat(5)}`; const P = ["p1", "x"];
  test("a new fact with one is refused, and the message does not repeat it", () => {
    const { m } = pad();
    for (const topic of [TOKEN, `key ${TOKEN}`, `ghp_a1b2\u200b${TOKEN.slice(8)}`, `ghp_a1b2!${TOKEN.slice(8)}`]) assert.throws(() => m.addByUser(...P, { topic, text: "x" }, { scrub }), (e) => e.status === 400 && /secret/.test(e.message) && !/ghp_/.test(e.message), topic);
    const r = M.cleanMemoryOps([{ op: "set", topic: TOKEN, text: "x" }, { op: "set", topic: TOKEN, kind: "odd", text: "x" }, { op: "odd", topic: TOKEN }, { op: "set", topic: "Build Target", text: "Windows" }], { scrub });
    assert.deepEqual(r.ops.map((o) => o.topic), ["build-target"]); assert.equal(r.refused.length, 3); assert.doesNotMatch(r.refused.join(), /ghp_/); assert.deepEqual(m.list("p1"), []);
    for (const topic of ["Build Target", "sk-learn version", "api.key-name", "a/b\\c"]) assert.ok(m.addByUser(...P, { topic, text: "x" }, { scrub }), topic);
  });
  test("a stored secret counts too, in the letters it was typed in", () => { const { m } = pad(); assert.throws(() => m.addByUser(...P, { topic: "My-Stored-Key-99", text: "x" }, { scrub: (s) => scrub(s, ["My-Stored-Key-99"]) }), /secret/); });
  test("an old fact with such a topic can still be edited, unlocked and deleted, by the user and by a model, and no message names it", () => {
    const { db, m } = pad(); let n = 0; // v1.3.1: addByUser() refuses such a topic now, with or without a cleaner, so the old fact is saved under another name and renamed in the table
    const old = () => { const x = m.addByUser(...P, { topic: `old-${++n}`, text: "x" }); db.prepare("UPDATE project_memory SET topic_key = ? WHERE id = ?").run(TOKEN, x.id); return m.list("p1").find((f) => f.id === x.id); }; let e = old(); e = m.editByUser(...P, e.id, { text: "y" }, { ifRev: e.rev, scrub }); e = m.editByUser(...P, e.id, { locked: false }, { ifRev: e.rev, scrub }); assert.equal(e.locked, false);
    const wrong = M.cleanMemoryOps([{ op: "delete", topic: TOKEN, ifRev: 99 }], { scrub }); const a = m.applyModelOps(...P, wrong.ops, { source: "queen" }); assert.equal(a.refused.length, 1); assert.doesNotMatch(memoryNotice(a), /ghp_/);
    const del = M.cleanMemoryOps([{ op: "delete", topic: TOKEN, ifRev: e.rev }], { scrub }); const b = m.applyModelOps(...P, del.ops, { source: "queen" }); assert.equal(b.saved.length, 1); assert.doesNotMatch(memoryNotice(b), /ghp_/); assert.deepEqual(m.list("p1"), []);
    e = old(); assert.equal(m.deleteByUser("p1", e.id, { ifRev: e.rev }).deleted, true);
  });
});

// ==== B5: a chat that is gone ====
test("a chat that is deleted while it is compacted is a 404, not an error of the code", async () => {
  const gone = (e) => e.status === 404 && e.message === "unknown thread"; let there = true; const messages = Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "queen" : "user", text: `message ${i}` }));
  const store = { state: { workers: [] }, getThread: () => (there ? { id: "t1" } : null), getMessages: () => messages, getProtocol: () => "normal", setMessages: () => assert.fail("nothing is saved") };
  const orch = { isThreadBusy: () => false, hasQueued: () => false, hasPendingQuestions: () => false, hasPendingPermissions: () => false };
  const fresh = createFreshStart({ store, orchestrator: () => orch, busyReason: () => null, getRouterState: async () => ({}), readSeats: () => [] });
  assert.equal(fresh.blocked("t1", { compacting: true }), null);
  const smart = createSmartCompact({ store: { ...store, projectMemory: {}, getProtocol: () => { there = false; return "normal"; } }, orchestrator: () => orch, getRouterState: async () => ({}), busyReason: (id) => fresh.blocked(id, { compacting: true }) });
  await assert.rejects(smart.compact("t1", { project: { id: "p1" }, manual: true }), gone);
  assert.throws(() => fresh.blocked("t1"), gone); assert.throws(() => fresh.apply("t1", {}), gone);
});
