// v2.12.2 (HST-17): the card about files that are not in Git: its answers, its time limit, Stop and END NOW, and that it and the older
// "files changed" card leave each other alone. Fake CLIs, temporary repositories, one headless browser with a time limit.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import { createFileChecks } from "../server/uncommitted_files.mjs";
import { createFileCheckCards, fileCheckHtml, startTicks } from "../web/file_check_card.js";
import { fileChangesHtml } from "../web/render_utils.js";
import { T, closeAll, git, has, json, makeHive, script, until, write } from "./v2120_studio_rig.mjs";

after(closeAll);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const card = (h) => until(() => h.fileChecks.list()[0], "the card");
const answer = async (h, choice) => { const c = await card(h); const { check } = await h.fileChecks.view(c.checkId); return h.fileChecks.answer(c.checkId, { choice, fingerprint: check.fingerprint, paths: check.files.filter((f) => f.ticked).map((f) => f.path) }); };
const studioRun = () => script({ plans: { UI: [T("Work")] } });
const plainHive = (o = {}) => { let asked = false; return makeHive({ studio: { enabled: false }, depts: [], ...o, run: async (kind, r) => {
  if (asked && /PLAIN (One|Two)/.test(r.prompt) && !/DISPATCH_PLAN/.test(r.prompt)) { write(r.cwd, "ui/One.txt", "bee\n"); return "done"; }
  if (asked) return "REPLY_TO_USER:\nDone."; asked = true; return `REPLY_TO_USER:\nOn it.\n\n${json("DISPATCH_PLAN", ["One", "Two"].map((n) => ({ name: n, task: `PLAIN ${n}`, taskType: "code", owns: [`ui/${n}.txt`] })))}`; } }); };
const FILE = { path: "a.txt", state: "new", ticked: true, locked: false, size: 3000, reason: "why" };
const CHECK = { branch: "main", total: 2, fingerprint: "f", saveBlocked: null, startBlocked: null, notice: null, files: [FILE, { ...FILE, path: ".env", locked: true, ticked: false }] };

describe("the answer", { concurrency: 4 }, () => {
  test("a card is answered once: the second answer says so and nothing is saved twice", async () => {
    const h = await makeHive({ run: studioRun() }); write(h.dir, "ui/new.txt", "new\n"); const job = await h.go(); const c = await card(h); const { check } = await h.fileChecks.view(c.checkId); const body = { choice: "save", paths: ["ui/new.txt"], fingerprint: check.fingerprint };
    const r = await Promise.allSettled([h.fileChecks.answer(c.checkId, body), h.fileChecks.answer(c.checkId, body)]); assert.deepEqual(r.map((x) => x.status), ["fulfilled", "rejected"]); assert.match(r[1].reason.message, /being answered/);
    await assert.rejects(h.fileChecks.answer(c.checkId, { choice: "without", fingerprint: check.fingerprint }), (e) => e.status === 404 && /already answered/.test(e.message));
    assert.equal(h.fileChecks.list().length, 0); await h.studio.stopJob(job.id); assert.equal(await git(h.dir, "log", "--format=%s"), "Save project files before a Royal-Swarm run\ninitial");
  });
  test("no answer in time: a Studio job is parked, a plain bee is blocked, and no copy is made", async () => {
    const h = await makeHive({ run: studioRun(), waitMs: 700 }); write(h.dir, "ui/new.txt", "new\n"); await h.go(); await card(h); const job = await h.finish("parked");
    assert.match(job.reason, /not saved in Git|answer/i); assert.deepEqual(h.fileChecks.list(), []); assert.deepEqual(await h.branches(), []); assert.equal(h.events.filter((e) => e.type === "file_check_done").length, 1);
    const p = await plainHive({ waitMs: 700 }); write(p.dir, "ui/new.txt", "new\n"); await p.orch.handleMessage(p.tid, "go"); assert.deepEqual(p.fileChecks.list(), []); assert.deepEqual(await p.branches(), []); assert.equal(has(p.dir, "ui/One.txt"), false); assert.match(p.messages().map((m) => m.text).join("\n"), /nobody answered the card about files that are not saved in Git/);
  });
  test("an answer that arrived in time counts, also when the save takes longer than the card waits", async () => {
    let ok = true; const checks = createFileChecks({ waitMs: 60, worktrees: { chooseFiles: async (_p, { choice }) => { await new Promise((r) => setTimeout(r, 250)); if (!ok) throw new Error("refused"); return { choice, missing: [] }; } } });
    const saved = checks.ask({ projectId: "p", projectPath: "x" }); await checks.answer(checks.list()[0].checkId, { choice: "save" }); assert.equal((await saved).choice, "save");
    ok = false; const late = checks.ask({ projectId: "p", projectPath: "x" }); await assert.rejects(checks.answer(checks.list()[0].checkId, { choice: "save" }), /refused/); assert.equal((await late).choice, "timeout"); assert.deepEqual(checks.list(), []);
  });
  test("a staged list that stays locked: the files are saved, and the next card says so with the command; the lock gone, the job goes on", async () => {
    const h = await makeHive({ run: studioRun() }); write(h.dir, "ui/new.txt", "new\n"); const hooks = path.join(h.dir, ".git", "test-hooks"); fs.mkdirSync(hooks, { recursive: true }); const lock = path.join(h.dir, ".git", "index.lock");
    fs.writeFileSync(path.join(hooks, "post-commit"), "#!/bin/sh\n[ -f .git/once ] && exit 0\ntouch .git/once .git/index.lock\n", { mode: 0o755 }); await git(h.dir, "config", "core.hooksPath", hooks);
    const job = await h.go(); const first = await card(h); const r = await answer(h, "save"); assert.equal(r.ok, true); assert.match(r.warning, /staged list is out of date/); assert.equal(r.commit, await git(h.dir, "rev-parse", "HEAD"));
    const next = await until(() => h.fileChecks.list().find((c) => c.checkId !== first.checkId), "the next card"); const { check } = await h.fileChecks.view(next.checkId); assert.equal(check.notice, r.warning); assert.match(check.files[0].reason, /^Already saved as/);
    fs.rmSync(lock); await h.fileChecks.answer(next.checkId, { choice: "without", fingerprint: check.fingerprint }); await until(() => h.of("worker").length > 0, "the first bee"); await h.studio.stopJob(job.id); await h.hive.studio.whenDone(job.id);
  });
  for (const [name, stop] of [["Stop", (h, id) => h.studio.stopJob(id)], ["END NOW", (h) => h.hive.stopAll("end_now")]]) test(`${name} while the card is open: the job ends, the card goes away, nothing starts`, async () => {
    const h = await makeHive({ run: studioRun() }); write(h.dir, "ui/new.txt", "new\n"); const job = await h.go(); const c = await card(h); await stop(h, job.id); await h.hive.studio.whenDone(job.id);
    assert.equal(h.studio.job(job.id).status, "stopped"); await until(() => !h.fileChecks.list().length, "the closed card"); assert.ok(h.events.some((e) => e.type === "file_check_done" && e.checkId === c.checkId)); await assert.rejects(h.fileChecks.view(c.checkId), { status: 404 });
    assert.deepEqual(await h.branches(), []); assert.equal(await git(h.dir, "log", "--format=%s"), "initial"); assert.equal(h.of("worker").length, 0);
  });
  for (const [name, stop] of [["Stop", (h) => h.orch.stopThread(h.tid)], ["END NOW", (h) => { h.store.latchProtocol("end_now"); h.orch.stopAllTurns("protocol end_now"); }]]) test(`${name} while a plain bee waits for the card: the bee never starts`, async () => {
    const h = await plainHive(); write(h.dir, "ui/new.txt", "new\n"); const turn = h.orch.handleMessage(h.tid, "go"); await card(h); await until(() => h.orch.guardWaiters.size === 2, "both bees at the card"); await stop(h); await turn; await until(() => !h.fileChecks.list().length, "the closed card");
    assert.deepEqual(await h.branches(), []); assert.equal(has(h.dir, "ui/One.txt"), false); assert.equal(await git(h.dir, "log", "--format=%s"), "initial");
  });
});

describe("a project without any commit", { concurrency: 2 }, () => {
  const unborn = async (h) => { await git(h.dir, "update-ref", "-d", "HEAD"); assert.equal(await git(h.dir, "rev-parse", "--verify", "--quiet", "HEAD").catch(() => ""), ""); };
  for (const [name, make] of [["a Studio job", () => makeHive({ run: studioRun() })], ["plain bees", () => plainHive()]]) test(`${name}: the card explains it, refuses what cannot work, and the project folder still works`, async () => {
    const h = await make(); await unborn(h); write(h.dir, "ui/new.txt", "new\n");
    const going = name === "a Studio job" ? h.go() : h.orch.handleMessage(h.tid, "go"); const c = await card(h); const { check } = await h.fileChecks.view(c.checkId);
    assert.match(check.startBlocked, /^This project has no commit yet, .*Make the first commit yourself, then try again\.$/); assert.equal(check.saveBlocked, check.startBlocked); assert.match(fileCheckHtml({ id: c.checkId, kind: c.kind, folder: c.folder, check }), /no commit yet/);
    for (const choice of ["save", "without"]) await assert.rejects(h.fileChecks.answer(c.checkId, { choice, fingerprint: check.fingerprint, paths: ["ui/new.txt"] }), (e) => e.status === 409 && /no commit yet/.test(e.message), choice);
    assert.equal(h.fileChecks.list().length, 1, "the card is still open"); assert.deepEqual(await h.branches(), []); assert.equal(h.of("worker").length, 0);
    assert.equal((await h.fileChecks.answer(c.checkId, { choice: "folder" })).ok, true); await going; if (name === "a Studio job") await h.finish();
    assert.deepEqual(await h.branches(), [], "no isolated copy was tried"); assert.equal(has(h.dir, "ui/new.txt"), true);
  });
});

describe("the card", () => {
  const button = (html, choice) => new RegExp(`<button[^>]*data-fc-choice="${choice}"[^>]*>`).exec(html)?.[0] || "";
  test("no commit yet: only the project folder and Cancel can be clicked, and the card says why", () => {
    const why = "This project has no commit yet."; const html = fileCheckHtml({ id: "x", kind: "studio", check: { ...CHECK, saveBlocked: why, startBlocked: why } });
    for (const c of ["save", "without"]) assert.match(button(html, c), / disabled/, c); for (const c of ["folder", "cancel"]) assert.doesNotMatch(button(html, c), / disabled/, c); assert.match(html, /perm-detail">This project has no commit yet\./); assert.match(html, /starting an isolated copy are not possible/); assert.doesNotMatch(html, /last commit|Nothing is missing|Save to Git First[^<]*\(Suggested\)|data-fc-all| checked/); assert.match(html, />Work in the Project Folder Instead \(Suggested\)</);
    assert.doesNotMatch(fileCheckHtml({ id: "x", check: { ...CHECK, total: 0, files: [], saveBlocked: why, startBlocked: why } }), /Everything is saved/, "an empty project without a commit is not \"all saved\""); assert.equal(startTicks({ ...CHECK, startBlocked: why }).size, 0);
    assert.equal(button(fileCheckHtml({ kind: "studio", folder: false, check: CHECK }), "folder"), "");
  });
  test("a late staged list and an empty list have their own words", () => {
    assert.match(fileCheckHtml({ id: "x", check: { ...CHECK, notice: "saved as abc <b>" } }), /role="alert">saved as abc &lt;b&gt;/); const none = fileCheckHtml({ id: "x", check: { ...CHECK, total: 0, files: [] } }); assert.match(none, /Nothing is missing/); assert.match(none, />Start Now</);
  });
  test("a card without a chat shows only in its own project, and names it", async () => {
    const cards = createFileCheckCards({ api: async () => ({ check: CHECK }), toast() {}, modal() {}, rerender() {}, projectName: (id) => (id === "p1" ? "Atlas <1>" : "") });
    cards.open({ checkId: "a", projectId: "p1", kind: "bees" }); cards.open({ checkId: "b", projectId: "p1", threadId: "t1", kind: "bees" }); cards.open({ checkId: "c", kind: "bees" }); await new Promise((r) => setTimeout(r, 5));
    const ids = (t, p) => cards.cards(t, p).map((h) => /data-fc-card="(\w)"/.exec(h)[1]); assert.deepEqual(ids("t1", "p1"), ["a", "b"]); assert.deepEqual(ids("t2", "p1"), ["a"]); assert.deepEqual(ids("t3", "p2"), []); assert.deepEqual(ids(null, null), []);
    assert.match(cards.cards("t2", "p1")[0], /Project: Atlas &lt;1&gt;/);
  });
  test("a warning after a save is a notice, never an error", async () => {
    const said = []; const cards = createFileCheckCards({ api: async (_u, body) => (body ? { ok: true, choice: "save", warning: "w" } : { check: CHECK }), toast: (t, o) => said.push([t, o]), modal() {}, rerender() {} }); cards.open({ checkId: "a", projectId: "p1", kind: "bees" }); await new Promise((r) => setTimeout(r, 5));
    const at = (sel) => (sel === "[data-fc-card]" ? { dataset: { fcCard: "a" } } : sel === "[data-fc-choice]" ? { dataset: { fcChoice: "save" } } : null); cards.onClick({ target: { closest: at } }); await new Promise((r) => setTimeout(r, 5));
    assert.match(said[0][0], /^Files saved, but/); assert.equal(said[0][1].error, undefined); assert.deepEqual(cards.cards(null, "p1"), []);
  });
  test("it shares no class name with the older files-changed card, in the markup or in the styles", () => {
    const own = (html) => new Set([...html.matchAll(/class="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/)).filter(Boolean)); const older = own(fileChangesHtml(Array.from({ length: 8 }, (_, i) => ({ path: `C:/x/f${i}.txt`, action: i ? "edited" : "deleted", added: 2, removed: 1 }))));
    const now = own(fileCheckHtml({ id: "x", kind: "studio", project: "P", error: "e", check: { ...CHECK, total: 9, notice: "n" } })); assert.ok(older.size > 8 && now.size > 8); assert.deepEqual([...now].filter((c) => older.has(c)), []);
    const css = fs.readFileSync(path.join(ROOT, "web/styles.css"), "utf8"); const at = css.indexOf("v2.12.2 (HST-17)"); assert.ok(at > 0); assert.doesNotMatch(css.slice(at), /\.fc-/); assert.doesNotMatch(css.slice(0, at), /\.ufc-/);
  });
});

describe("both cards in a real page", () => {
  let demo; let page; const BROWSER = findBrowser();
  before(async () => { if (BROWSER) demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] } }); });
  after(async () => { try { await page?.close(); } catch { /* closed */ } try { await demo?.close(); } catch { /* closed */ } if (demo) await rmDirRetry(demo.dataDir); });
  test("the older card opens and its file link works; the new card's ticks and buttons work beside it", { skip: BROWSER ? false : "no Chrome / Edge", timeout: 90_000 }, async () => {
    const { store, orchestrator } = demo.app; const project = store.getProject(demo.projectId); const fileChanges = Array.from({ length: 8 }, (_, i) => ({ path: path.join(project.path, `f${i}.txt`), name: `f${i}.txt`, action: "edited", added: 2, removed: 1 }));
    const imp = store.importThread({ projectId: demo.projectId, title: "Cards", importedFrom: "claude", importedKey: "demo:cards", messages: [{ role: "user", text: "Start" }, { role: "assistant", text: "Done.", fileChanges }] });
    if (!fs.existsSync(path.join(project.path, ".git"))) await git(project.path, "init", "-q", "-b", "main");
    await git(project.path, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "first"); // without a commit nothing on the card can be ticked
    write(project.path, "not-saved.txt", "x\n"); void orchestrator.fileChecks.ask({ projectId: demo.projectId, projectPath: project.path, threadId: imp.thread.id, kind: "bees", total: 1 });
    page = await openCdpPage(demo.url); await page.openThread(imp.thread.id); const { evaluate, waitFor } = page;
    await waitFor(`!!document.querySelector("#chatList .fc-card [data-fc-toggle]")`);
    const shown = `[...document.querySelectorAll("#chatList .fc-card .fc-extra")].filter((x) => x.offsetHeight > 0).length`; assert.equal(await evaluate(shown), 0);
    await evaluate(`document.querySelector("#chatList [data-fc-toggle]").click(); true`); assert.equal(await evaluate(`document.querySelector("#chatList .fc-card").classList.contains("fc-open")`), true); assert.equal(await evaluate(shown), 2);
    await evaluate(`(() => { window.__calls = []; const real = window.fetch; window.fetch = (u, o) => { window.__calls.push(String(u?.url || u) + " " + String(o?.body || "")); return /reveal|open|explorer/i.test(String(u)) ? Promise.resolve(new Response("{}", { headers: { "content-type": "application/json" } })) : real(u, o); }; document.querySelector("#chatList .fc-card a.fc-name").click(); return true; })()`);
    await waitFor(`window.__calls.some((c) => c.includes("f0.txt"))`, 8000);
    // the card of this version was already open on the server: the page got it from the list when it connected. One card only, so no click can hit an older one
    await waitFor(`!!document.querySelector("#chatList .ufc-card [data-fc-path]")`); const one = `document.querySelector('#chatList .ufc-card [data-fc-path="not-saved.txt"]')`; const saveBtn = `document.querySelector('#chatList .ufc-card [data-fc-choice="save"]')`;
    assert.equal(await evaluate(`${one}.checked`), true); await evaluate(`${one}.click(); true`); assert.equal(await evaluate(`${one}.checked`), false);
    await evaluate(`document.querySelector("#chatList .ufc-card [data-fc-all]").checked && document.querySelector("#chatList .ufc-card [data-fc-all]").click(); [...document.querySelectorAll("#chatList .ufc-card [data-fc-path]")].forEach((b) => b.checked && b.click()); true`); assert.equal(await evaluate(`${saveBtn}.disabled`), true);
    assert.equal(await evaluate(`document.querySelector("#chatList .fc-card").classList.contains("fc-open")`), true); assert.match(await evaluate(`document.querySelector("#chatList .ufc-card").textContent`), /Project: acme-web-app/);
    await evaluate(`document.querySelector('#chatList .ufc-card [data-fc-choice="cancel"]').click(); true`); await waitFor(`!document.querySelector("#chatList .ufc-card")`); assert.deepEqual(orchestrator.fileChecks.list(), []); assert.deepEqual(page.errors, []);
  });
});
