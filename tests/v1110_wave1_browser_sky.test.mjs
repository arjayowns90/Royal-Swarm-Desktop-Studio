// v1.1.10, wave 1E: clearing browser lists never guesses (B4, DAT-07), a saved page never replaces another one (#7), and a refused
// Royal-Sky settings request changes nothing (S1).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createBrowserStore, savePageFile } from "../server/browser_store.mjs";
import { startServer } from "../server/index.mjs";
import { createRoyalSky } from "../server/royal_sky.mjs";
import { skyDemoOptions } from "../scripts/royal_sky_demo.mjs";
import { tempDir } from "./temp_dirs.mjs";

describe("over HTTP", () => {
  let app; let dataDir;
  before(async () => {
    const base = tempDir("rsds-b4-"); dataDir = path.join(base, "data");
    app = await startServer({ port: 0, dataDir, homeDir: path.join(base, "home"), swarmStatePath: path.join(base, "swarm.json"), discover: async () => ({ at: 1, clis: {}, local: {}, providers: {} }), agyRunner: async () => ({ ok: false, providers: {} }), metricsOptions: { enabled: false }, startScheduler: false, liveSyncOptions: false, workTimerOptions: false, storageHygiene: false, localImageOptions: { allowHostDetect: false } });
  });
  after(async () => { await app?.close(); });
  const ask = async (method, p, body) => { const r = await fetch(`${app.url}/api/browser-data/${p}`, { method, headers: { "content-type": "application/json" }, body }); return { status: r.status, data: await r.json() }; };
  const rows = async (kind) => { const d = (await ask("GET", kind)).data; return (d[kind] || d.items || d).map((x) => x.id); };
  const fill = async (kind) => {
    await ask("DELETE", `${kind}?all=1`);
    for (const n of [1, 2, 3]) { if (kind === "history") app.browserStore.recordHistory({ url: `https://example.com/${n}`, title: `t${n}` }); else app.browserStore.recordDownload({ name: `f${n}`, url: `https://example.com/${n}`, state: "done" }); }
    const ids = await rows(kind); assert.equal(ids.length, 3, kind); return ids;
  };
  for (const kind of ["history", "downloads"]) {
    test(`B4: DELETE ${kind} without exactly one clear choice is refused and removes nothing`, async () => {
      const ids = await fill(kind); const id = ids[0];
      const bad = [["", undefined], ["", "{"], ["", "{}"], ["", "[]"], ["", '"all"'], ["", "null"], ["", '{"all":false}'], ["", '{"all":"false"}'], ["", '{"all":"true"}'], ["", '{"all":1}'], ["", '{"id":""}'], ["", '{"id":7}'], ["", '{"sinceMs":"abc"}'], ["", '{"sinceMs":0}'], ["", '{"sinceMs":-5}'], ["", '{"sinceMs":"5"}'], ["", `{"id":"${id}","all":true}`],
        ["?sinceMs=0", undefined], ["?sinceMs=", undefined], ["?sinceMs=NaN", undefined], ["?sinceMs=-1", undefined], ["?sinceMs=1e3", undefined], ["?all=", undefined], ["?all=0", undefined], ["?all=false", undefined], ["?all=true", undefined], ["?id=", undefined], [`?id=${id}&all=1`, undefined], [`?id=${id}&id=${ids[1]}`, undefined], [`?id=${id}&sinceMs=5`, undefined], ["?all=1", `{"id":"${id}"}`], [`?id=${id}`, "{"]];
      for (const [query, body] of bad) { const r = await ask("DELETE", kind + query, body); assert.equal(r.status, 400, `${query} ${body}`); assert.ok(r.data.error); }
      assert.deepEqual(await rows(kind), ids);
    });
    test(`B4: DELETE ${kind} by id, by time and all of it`, async () => {
      const ids = await fill(kind);
      assert.equal((await ask("DELETE", `${kind}?id=nope`)).status, 200); assert.deepEqual(await rows(kind), ids, "an unknown id removes nothing");
      assert.equal((await ask("DELETE", `${kind}?sinceMs=${Date.now() + 60_000}`)).status, 200); assert.deepEqual(await rows(kind), ids);
      await ask("DELETE", `${kind}?id=${ids[0]}`); assert.deepEqual(await rows(kind), ids.slice(1)); await ask("DELETE", kind, JSON.stringify({ id: ids[1] })); assert.deepEqual(await rows(kind), ids.slice(2));
      assert.equal((await ask("DELETE", `${kind}?sinceMs=${Date.now() - 60_000}`)).status, 200); assert.deepEqual(await rows(kind), []);
      await fill(kind); assert.equal((await ask("DELETE", `${kind}?all=1`)).status, 200); assert.deepEqual(await rows(kind), []);
      await fill(kind); assert.equal((await ask("DELETE", kind, '{"all":true}')).status, 200); assert.deepEqual(await rows(kind), []);
    });
  }
  test("#7: two pages with the same title are two files, and the list names the real file", async () => {
    const save = (name, mhtml) => ask("POST", "save-mhtml", JSON.stringify({ name, mhtml, url: "https://example.com/" }));
    const a = (await save("My page", "one")).data; const b = (await save("My page", "two")).data; const c = (await save("con", "three")).data;
    assert.deepEqual([a.name, b.name, c.name], ["My page.mhtml", "My page (2).mhtml", "_con.mhtml"]); assert.deepEqual([a, b, c].map((x) => fs.readFileSync(x.path, "utf8")), ["one", "two", "three"]);
    const listed = (await ask("GET", "downloads")).data; assert.match(JSON.stringify(listed), /My page \(2\)\.mhtml/);
  });
});

test("B4: the store itself refuses an unclear choice, whoever asks", async () => {
  const store = createBrowserStore({ dataDir: tempDir("rsds-b4-store-") }); store.recordHistory({ url: "https://example.com/", title: "t" });
  for (const bad of [undefined, {}, { all: false }, { all: "true" }, { sinceMs: 0 }, { sinceMs: NaN }, { id: "" }, { id: "x", all: true }]) { assert.throws(() => store.deleteHistory(bad), { status: 400 }); assert.throws(() => store.deleteDownloads(bad), { status: 400 }); }
  assert.match(JSON.stringify(store.getHistory()), /example\.com/); await store.close?.();
});

test("B4: every page of the app says what it clears", () => {
  const web = fs.readdirSync(new URL("../web/", import.meta.url)).filter((f) => f.endsWith(".js")).map((f) => fs.readFileSync(new URL(`../web/${f}`, import.meta.url), "utf8")).join("\n");
  const calls = web.match(/reqDelete\([`"]\/api\/browser-data\/(?:history|downloads)[^)]*\)/g) || []; assert.ok(calls.length >= 3, calls.join("\n"));
  for (const c of calls) assert.match(c, /\?(?:all=1|id=|\$\{which\})/, c); assert.match(web, /const which = sinceMs \? `sinceMs=\$\{sinceMs\}` : "all=1";/);
});

describe("#7: saved pages", () => {
  test("no file is ever replaced, a folder with the name neither, and nothing half-written stays", () => {
    const dir = tempDir("rsds-page-"); fs.writeFileSync(path.join(dir, "a.mhtml"), "mine"); fs.mkdirSync(path.join(dir, "a (2).mhtml"));
    assert.equal(savePageFile(dir, "a", "new").name, "a (3).mhtml"); assert.equal(savePageFile(dir, "a.mhtml", "new").name, "a (4).mhtml"); assert.equal(fs.readFileSync(path.join(dir, "a.mhtml"), "utf8"), "mine");
    const was = fs.readdirSync(dir); const real = fs.writeFileSync; fs.writeFileSync = () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); };
    try { assert.throws(() => savePageFile(dir, "b", "new"), { code: "ENOSPC" }); } finally { fs.writeFileSync = real; } assert.deepEqual(fs.readdirSync(dir), was);
  });
  test("names Windows keeps for devices, dots and path parts", () => {
    const dir = tempDir("rsds-page-"); for (const [title, name] of [["CON", "_CON.mhtml"], ["nul.txt", "_nul.txt.mhtml"], ["Lpt1", "_Lpt1.mhtml"], ["console", "console.mhtml"], ["", "page.mhtml"], ["...", "page (2).mhtml"], ["end. ", "end.mhtml"]]) assert.equal(savePageFile(dir, title, "x").name, name, title);
    for (const title of ["../../up", "a/b:c"]) assert.equal(path.dirname(savePageFile(dir, title, "x").path), dir);
  });
});

describe("S1: Royal-Sky settings are all or nothing", () => {
  const win = { hwnd: "1", title: "Notes", process: "notepad.exe", rect: [0, 0, 800, 600], elevated: false };
  async function sky(t) {
    const dataDir = tempDir("rsds-sky-"); const s = createRoyalSky({ dataDir, ...skyDemoOptions(), now: () => 1000 }); t.after(() => s.close()); s.settings({ mode: "approve_each" });
    s.observe({ width: 1000, height: 600, captureId: "a", targetHwnd: "1", windows: [win], elements: [{ name: "Save", role: "Button", rect: [0, 0, 40, 20], password: false, enabled: true }], focusPassword: false });
    await s.command({ text: "click #1\nscroll up" }); const step = s.snapshot().plan.steps[0]; await s.approve({ stepId: step.id, sig: step.sig }); await s.command({ text: "wait 5", queue: true }).catch(() => {});
    const state = () => { const { mode, queue, plan, speakBack, showNumbers, zoom } = s.snapshot(); return JSON.stringify({ mode, queue, plan, speakBack, showNumbers, zoom }); };
    return { s, dataDir, state };
  }
  test("one wrong field: the mode, the plan, the queue and the other settings stay", async (t) => {
    const { s, state } = await sky(t); const was = state();
    for (const bad of [{ mode: "dry_run", speakBack: "no" }, { mode: "dry_run", showNumbers: 1 }, { mode: "dry_run", zoom: { x: 1 } }, { speakBack: false, showNumbers: "x" }, { speakBack: false, mode: "wild" }]) { assert.throws(() => s.settings(bad), { status: 400 }, JSON.stringify(bad)); assert.equal(state(), was, JSON.stringify(bad)); }
  });
  test("a save that fails changes nothing either, and the next one works", async (t) => {
    const { s, dataDir, state } = await sky(t); const was = state(); const real = fs.renameSync; fs.renameSync = () => { throw Object.assign(new Error("in use"), { code: "ENOSPC" }); };
    try { assert.throws(() => s.settings({ mode: "dry_run", speakBack: false })); } finally { fs.renameSync = real; } assert.equal(state(), was);
    const next = s.settings({ mode: "dry_run", speakBack: false }); assert.equal(next.mode, "dry_run"); assert.equal(next.speakBack, false); assert.equal(next.queue.length, 0); assert.equal(JSON.parse(fs.readFileSync(path.join(dataDir, "royal_sky.json"), "utf8")).speakBack, false);
  });
});
