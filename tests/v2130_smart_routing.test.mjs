// v2.13.0 (WRK-34): Smart Capability Routing starts with a link, a file or one of four commands, never with ordinary words.
//  1. every row of the command table on the pure router; 2. the same through the real server (what the chat keeps, what the
//  model gets, that a refused message saves nothing); 3. the send paths of web/app.js on their own; 4. real headless Chrome:
//  Cancel never loops, and a split chat pane asks instead of losing the message.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCapabilityRoute } from "../server/capabilities.mjs";
import { PROVIDER_CATALOG } from "../server/discovery.mjs";
import { BUILTIN_SLASH_TOKENS, findSkillForSlash } from "../server/extensions.mjs";
import { startServer } from "../server/index.mjs";
import { buildRouterState, capabilityCommandPrompt, isBuiltinSlash, parseSlash, RESERVED_SLASH_COMMANDS, slashCommandTable } from "../server/router.mjs";
import { capPickTarget } from "../web/capability_picker.js";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import { OLD_TRIGGER_PHRASES } from "./guards/workers.guard.mjs";
import { blockAfter } from "./guards/_scan.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, what, timeout = 8000) {
  const t0 = Date.now();
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > timeout) throw new Error(`timed out waiting for ${what}`); await sleep(15); }
}
const ALL = Object.keys(PROVIDER_CATALOG);
const raw = (avail = ALL) => Object.fromEntries(ALL.map((id) => [id, { id, ...PROVIDER_CATALOG[id], available: avail.includes(id), ...(PROVIDER_CATALOG[id].local ? { model: "demo:7b", models: ["demo:7b"], baseUrl: "http://127.0.0.1:1", localKind: PROVIDER_CATALOG[id].local } : { binPath: id }) }]));
/** Router-state seats, all on Normal unless `prio` says otherwise. */
const seats = ({ avail = ALL, prio = {} } = {}) => buildRouterState({ providers: raw(avail), priorities: Object.fromEntries(ALL.map((id) => [id, prio[id] || "normal"])) }).providers;
const go = (text, o = {}) => resolveCapabilityRoute({ text, providers: seats(), ...o });
const COMMANDS = { "/review": "code_review", "/research": "web_research", "/image": "image_gen", "/chart": "data_viz" };

describe("1. the command table", () => {
  test("ordinary words never start anything, whatever is installed", () => {
    for (const text of [...OLD_TRIGGER_PHRASES, "please do a Code Review and a web search, then make an image and draw a chart"])
      assert.deepEqual(go(text, { keys: { openai: true, gemini: true } }), { action: "none", reason: "no capability matched" }, text);
  });
  test("links and files still do", () => {
    assert.equal(go("what is https://youtu.be/abcdefgh about").capability, "youtube");
    assert.equal(go("transcribe ./talk.mp4").capability, "video_audio");
    assert.equal(go("code review of docs/spec.pdf").capability, "pdf_vision");
    assert.equal(go("sum it up", { attachments: [{ name: "Report.PDF" }] }).capability, "pdf_vision");
  });
  test("/review: the saved default, else the only fitting model, else the card", () => {
    const text = "/review the login code";
    const saved = go(text, { settings: { capabilityDefaults: { code_review: "codex" } } });
    assert.deepEqual([saved.action, saved.providerId], ["auto", "codex"]); assert.match(saved.reason, /saved default/);
    const only = go(text, { providers: seats({ avail: ["qwen"] }) }); assert.deepEqual([only.action, only.providerId], ["auto", "qwen"]);
    const card = go(text); assert.equal(card.action, "pick"); assert.equal(card.options.length, ALL.length);
    for (const [cmd, capability] of Object.entries(COMMANDS)) assert.equal(go(`${cmd} x`).capability, capability, cmd);
    assert.equal(go("  /REVIEW x").capability, "code_review", "upper case and spaces in front do not matter");
  });
  test("an effort before or after the command is the same", () => {
    for (const t of ["/review /high the login code", "/high /review the login code"]) {
      const p = parseSlash(t); assert.deepEqual([p.capability, p.effort, p.commandText], ["code_review", "high", "the login code"], t);
      assert.equal(capabilityCommandPrompt(p), "/high the login code"); assert.equal(go(t).action, "pick");
    }
  });
  test("/o /review: Opus does it, no card, also on SAVE and in any order; a model that cannot is refused", () => {
    for (const t of ["/o /review x", "/review /o x", "/o /high /review x", "/review /high /o x"]) { const r = go(t); assert.deepEqual([r.action, r.providerId, r.saveOverride], ["auto", "claude", false], t); }
    const save = go("/o /review x", { providers: seats({ prio: { claude: "save" } }) }); assert.deepEqual([save.action, save.saveOverride], ["auto", true], "like every model shortcut");
    const no = go("/o /image a fox"); assert.equal(no.action, "refuse"); assert.match(no.message, /^Claude Code cannot do this job \(image generation\)\. Use \/image without \/o/);
    const gone = go("/o /review x", { providers: seats({ avail: ["codex"] }) }); assert.equal(gone.action, "refuse"); assert.match(gone.message, /not ready on this PC/);
    assert.equal(go("/l /review x").providerId, "ollama", "the local shortcut takes a local model"); assert.equal(go("/l /research x").action, "refuse");
  });
  test("/queen and a command do not work together", () => {
    for (const t of ["/queen /review x", "/review /queen x", "/deep /chart x"]) { const r = go(t); assert.equal(r.action, "refuse", t); assert.match(r.message, /do not work together\. Use one of them\./); }
  });
  test("the first command counts, the rest is ordinary text", () => {
    const p = parseSlash("/review /image the login code"); assert.deepEqual([p.capability, p.commandText], ["code_review", "/image the login code"]);
    for (const t of ["/review /image /o x", "/o /review /n x", "/review /batch fix {{target}} :: a, b", "/review /high /image /queen x"]) {
      const again = parseSlash(capabilityCommandPrompt(parseSlash(t))); // the orchestrator reads the text once more
      assert.deepEqual([again.provider, again.deep, again.command, again.skillCandidate], [null, false, null, null], t);
      assert.doesNotMatch(capabilityCommandPrompt(parseSlash(t)), /^\/(?!high )/, t);
    }
    assert.equal(parseSlash(capabilityCommandPrompt(parseSlash("/review /my-skill x"))).skillCandidate, "my-skill", "a skill of the user still works");
  });
  test("a command with nothing after it asks what is wanted", () => {
    assert.deepEqual([go("/image").action, go("/image").message], ["refuse", "What should the picture show? Type it after /image."]);
    for (const cmd of Object.keys(COMMANDS)) for (const t of [cmd, `${cmd}  `, `/high ${cmd}`, `${cmd} /high`]) assert.equal(go(t).action, "refuse", t);
    assert.equal(go("/image", { attachments: [{ name: "a.png" }] }).action, "refuse", "a picture alone does not say what to draw");
    assert.equal(go("/review", { attachments: [{ name: "a.diff" }] }).action, "pick", "a file is enough to review");
  });
  test("a pinned model: the command wins, a link or file does not", () => {
    const directModel = { providerId: "codex", model: "" };
    assert.equal(go("/review x", { directModel }).action, "pick"); assert.deepEqual(go("read a.pdf", { directModel }), { action: "none", reason: "direct model pinned" });
  });
  test("the only fitting model is on SAVE: one question for this message, as before", () => {
    const r = go("/image a fox", { providers: seats({ prio: { gemini: "save" } }) });
    assert.deepEqual([r.action, r.saveOverridePrompt, r.options.map((o) => o.id)], ["pick", true, ["gemini"]]); assert.match(r.options[0].actionLabel, /currently SAVE/);
  });
  test("a paid key after a lost default is still asked for", () => {
    const r = go("/image a fox", { providers: {}, keys: { openai: true }, settings: { capabilityDefaults: { image_gen: "gemini" } } });
    assert.equal(r.action, "pick"); assert.match(r.prompt, /billed to your API key/);
  });
  test("smartRouting off: the four commands work, links and files do not", () => {
    const settings = { smartRouting: false };
    for (const cmd of Object.keys(COMMANDS)) assert.ok(["auto", "pick"].includes(go(`${cmd} x`, { settings }).action), cmd);
    for (const t of ["https://youtu.be/abcdefgh", "read a.pdf", "hear b.mp3"]) assert.deepEqual(go(t, { settings }), { action: "none", reason: "smart routing off" }, t);
  });
  test("nothing installed can do it: said plainly", () => { assert.match(go("/image a fox", { providers: seats({ avail: ["claude"] }) }).message, /^No model on this PC can do this right now/); });
  test("one reserved list for the router and the skills", () => {
    assert.deepEqual([...BUILTIN_SLASH_TOKENS], RESERVED_SLASH_COMMANDS.map((c) => c.slice(1)));
    for (const t of [...Object.keys(COMMANDS), "/queen", "/deep", "/batch", "/qwen", "/copilot", "/local", "/ollama", "/aider", "/opencode", "/o", "/high"]) {
      assert.ok(isBuiltinSlash(t), t); const n = t.slice(1);
      assert.equal(findSkillForSlash([{ id: `p:${n}`, slug: n, name: n, source: "project", enabled: true }], t), null, `no skill may answer to ${t}`);
    }
    assert.equal(isBuiltinSlash("/code-review"), false, "a skill with a longer name keeps it");
    const rows = slashCommandTable(seats()).filter((r) => r.kind === "capability"); assert.deepEqual(rows.map((r) => r.cmd), Object.keys(COMMANDS)); assert.ok(rows.every((r) => r.available && r.label));
  });
  test("without a route (edited, scheduled or sent as normal chat) plain words replace the command", () => {
    assert.equal(parseSlash("/image a fox").text, "Create an image: a fox"); assert.equal(parseSlash("/review /high x").text, "Code review: x"); assert.equal(parseSlash("/chart").text, "Create an interactive chart");
  });
});

describe("2. through the server", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hmd-v2130-")); const runs = []; let app;
  const call = async (url, body, method = "POST") => { const r = await fetch(app.url + url, { method, headers: { "x-royalswarm-token": "v2130-token", "content-type": "application/json" }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  const msgs = (tid) => app.store.getMessages(tid);
  const say = async (text, extra = {}, tid = null) => { const id = tid || (await call("/api/threads", { title: "t" })).body.id; const n = runs.length; return { tid: id, n, ...(await call(`/api/threads/${id}/message`, { text, ...extra })) }; };
  const answered = (r) => until(() => (msgs(r.tid).some((m) => m.role === "worker" || m.role === "queen") ? runs.slice(r.n) : null), "the answer");
  before(async () => {
    app = await startServer({
      port: 0, dataDir: path.join(root, "state"), swarmStatePath: path.join(root, "board.json"), homeDir: root, accessToken: "v2130-token", startScheduler: false, capabilityEnv: {},
      telemetryPaths: Object.fromEntries(["claudeRl", "fableRl", "codexRl", "codexSessions", "ownClaudeRl", "ownFableRl"].map((k) => [k, path.join(root, "none", k)])),
      guardOptions: { launchStaggerMs: 0 }, discover: async () => ({ clis: {}, local: {}, providers: raw() }), agyRunner: async () => ({ ok: false, providers: {}, buckets: {} }),
      hardwareOptions: { probe: async () => ({}), freemem: () => 32 * 1024 ** 3, gpuLiveProbe: async () => null }, liveSyncOptions: false,
      runners: { startRun: (o) => { runs.push(o); return { runId: `r${runs.length}`, pid: 1, promise: Promise.resolve({ ok: true, text: "REPLY_TO_USER:\nok\nDISPATCH_PLAN:\n[]", steps: [] }) }; }, stopRun: async () => ({ ok: true }), killAll: async () => [] },
    });
  });
  after(async () => { await app?.close(); await rmDirRetry(root); });

  test("ordinary words reach Queen Bee without a question", async () => {
    const r = await say("do a code review, a web search and make an image"); assert.equal(r.status, 202); assert.equal(r.body.needsChoice, undefined);
    await answered(r); assert.equal(msgs(r.tid)[0].meta.routed, undefined); assert.ok(msgs(r.tid).some((m) => m.role === "queen"));
  });
  test("a card saves nothing; the chosen model gets the text without the command, the chat keeps it", async () => {
    const text = "/review /high the login code"; const ask = await say(text);
    assert.deepEqual([ask.status, ask.body.needsChoice, msgs(ask.tid).length], [200, true, 0]);
    const r = await say(text, { capabilityChoice: { capability: "code_review", optionId: "codex" } }, ask.tid); assert.equal(r.status, 202);
    const [run] = await answered(r); assert.equal(run.provider.id, "codex"); assert.equal(run.effort, "high");
    assert.match(run.prompt, /Independent code review[\s\S]*## The user's message\nthe login code/); assert.doesNotMatch(run.prompt, /\/review|\/high/); assert.equal(msgs(r.tid)[0].text, text);
  });
  test("/o /review runs on Opus at once", async () => {
    const r = await say("/o /review the login code"); assert.equal(r.status, 202, JSON.stringify(r.body)); assert.equal(r.body.routed.providerId, "claude");
    const [run] = await answered(r); assert.equal(run.provider.id, "claude"); assert.match(run.prompt, /## The user's message\nthe login code/); assert.equal(msgs(r.tid)[0].text, "/o /review the login code");
  });
  test("/review /image: one review, and /image stays in the text", async () => {
    const r = await say("/a /review /image x"); assert.equal(r.body.routed?.capability, "code_review"); const [run] = await answered(r); assert.equal(run.provider.id, "codex"); assert.match(run.prompt, /\/image x/);
  });
  test("refused commands save nothing and start nothing", async () => {
    for (const [text, why] of [["/o /image a fox", /cannot do this job/], ["/queen /review x", /do not work together/], ["/image", /What should the picture show/]]) {
      const r = await say(text); assert.equal(r.status, 400, text); assert.match(r.body.error, why); await sleep(30); assert.equal(msgs(r.tid).length, 0); assert.equal(runs.length, r.n);
    }
  });
  test("a pinned model steps aside for one message", async () => {
    const tid = (await call("/api/threads", { title: "pin" })).body.id; app.store.updateThread(tid, { directModel: { providerId: "codex", model: "", label: "Codex", effort: null } });
    const r = await say("/o /research home batteries", {}, tid); const [run] = await answered(r); assert.equal(run.provider.id, "claude"); assert.equal(run.web, true); assert.equal(app.store.getThread(tid).directModel.providerId, "codex", "still pinned");
  });
  test("the switch off: commands work, a link goes to Queen Bee; SAVE is still asked", async () => {
    await call("/api/settings", { smartRouting: false });
    try {
      assert.equal((await say("/chart sales")).body.needsChoice, true);
      const save = await say("/image a fox"); assert.equal(save.body.choice?.saveOverridePrompt, true, "Gemini is on SAVE by default");
      const link = await say("read docs/spec.pdf"); assert.equal(link.status, 202); assert.equal(link.body.routed, undefined); await answered(link);
    } finally { await call("/api/settings", { smartRouting: true }); }
  });
  test("\"Just use normal chat\" keeps the job clear for Queen Bee", async () => {
    const r = await say("/image a fox", { capabilityChoice: { bypass: true } }); const [run] = await answered(r); assert.match(run.prompt, /Create an image: a fox/); assert.equal(msgs(r.tid)[0].text, "/image a fox");
  });
});

const SRC = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
/** The named functions of web/app.js, run against `env`. */
function load(names, env) {
  const src = names.map((n) => { const m = new RegExp(`(?:async )?function ${n}\\(`).exec(SRC); assert.ok(m, n); const sig = SRC.indexOf(") {", m.index); return SRC.slice(m.index, sig + 2) + blockAfter(SRC, sig + 2); }).join("\n");
  return new Function("env", `with (env) {\n${src}\nreturn { ${names.join(", ")} };\n}`)(env);
}
describe("3. the send paths of web/app.js", () => {
  test("Ask Queen to draft shots: never opens the card, and never says \"sent\" when nothing was saved", async () => {
    const posts = []; const toasts = []; let answer = { accepted: true };
    const f = load(["askQueenForShots"], { S: { threadId: "A" }, enc: encodeURIComponent, api: async (u, b) => { posts.push([u, b]); return answer; }, toast: (t) => toasts.push(t) });
    await f.askQueenForShots("shots for clip.mp4"); assert.deepEqual(posts, [["/api/threads/A/message", { text: "shots for clip.mp4", capabilityChoice: { bypass: true } }]]); assert.equal(toasts.length, 1);
    answer = { ok: true, needsChoice: true, choice: {} }; await assert.rejects(f.askQueenForShots("x"), /Nothing was sent/); assert.equal(toasts.length, 1);
  });
  test("Cancel remembers exactly this message in this chat; other text or files ask again", () => {
    const S = { threadId: "A", capPick: null, capDeclined: new Map(), drafts: new Map() }; const composer = { value: "", dispatchEvent() {}, focus() {} };
    const f = load(["capSendKey", "cancelCapPicker", "closeCapPicker"], { S, composer, $: () => ({}), composerOwner: () => "A", autosizeComposer() {}, Event: class {}, capPickTarget });
    const payload = { text: "read a.pdf", attachments: [], localFiles: [{ path: "C:/x/a.pdf" }] };
    S.capPick = { threadId: "A", payload, composerText: "read a.pdf", busy: true }; f.cancelCapPicker(); assert.ok(S.capPick, "not while the answer is on its way");
    S.capPick.busy = false; f.cancelCapPicker(); assert.equal(S.capPick, null); assert.equal(composer.value, "read a.pdf");
    assert.equal(S.capDeclined.get("A"), f.capSendKey({ ...payload, webSearch: true })); assert.equal(S.capDeclined.has("B"), false);
    for (const other of [{ ...payload, text: "read a.pdf now" }, { ...payload, localFiles: [{ path: "C:/x/b.pdf" }] }]) assert.notEqual(S.capDeclined.get("A"), f.capSendKey(other));
  });
});

describe("4. real headless Chrome", { skip: findBrowser() ? false : "no Chrome / Edge on this machine", timeout: 90_000 }, () => {
  let demo; let page; let tid; let other;
  const q = (js) => page.evaluate(js); const sent = (id, text) => demo.app.store.getMessages(id).filter((m) => m.role === "user" && m.text === text);
  const type = (sel, text) => q(`(() => { const c = document.querySelector(${JSON.stringify(sel)}); c.focus(); c.value = ${JSON.stringify(text)}; c.dispatchEvent(new Event('input')); return true; })()`);
  const click = (sel) => q(`document.querySelector(${JSON.stringify(sel)}).click(), true`);
  const esc = async () => { for (const t of ["keyDown", "keyUp"]) await page.S("Input.dispatchKeyEvent", { type: t, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); };
  before(async () => {
    demo = await startDemo({ port: 0, names: { user: "Demo", projects: ["acme-web-app"] }, serverOptions: { requireAuth: true, capabilityEnv: {} } });
    const mk = (title) => demo.app.store.addThread({ title, projectId: demo.projectId }).id; tid = mk("Main chat"); other = mk("Pane chat");
    for (const id of [tid, other]) demo.app.store.addMessage(id, { role: "user", text: "Hello" });
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1500, height: 1000 });
    await page.waitFor("document.readyState === 'complete' && !!window.__hmd && document.querySelector('#composer')?.offsetParent !== null");
    await page.openThread(tid);
  });
  after(async () => { await page?.close(); try { await demo?.close(); } catch { /* closed */ } await rmDirRetry(demo?.dataDir); });

  test("the / menu lists the four commands", async () => {
    await type("#composer", "/re"); await page.waitFor("!document.querySelector('#slashPop').hidden");
    const cmds = await q("[...document.querySelectorAll('#slashPop .cmd')].map((x) => x.textContent)"); assert.ok(cmds.includes("/review") && cmds.includes("/research"), cmds.join()); await type("#composer", "");
  });
  test("chat box: Cancel puts the text back, and the same message again goes to Queen Bee without a card", async () => {
    for (const [text, cancel] of [["read docs/spec.pdf", () => click("#capPick [data-cap-cancel]")], ["/review the parser", esc]]) {
      await type("#composer", text); await click("#btnSend"); await page.waitFor("!!document.querySelector('#capPick .cap-card')"); assert.equal(sent(tid, text).length, 0);
      await cancel(); await page.waitFor("document.querySelector('#capPick').hidden"); assert.equal(await q("document.querySelector('#composer').value"), text);
      await click("#btnSend"); await until(() => sent(tid, text).length === 1, "the plain send"); assert.equal(sent(tid, text)[0].meta.routed, undefined);
      assert.equal(await q("document.querySelector('#capPick').hidden"), true, "no second card"); await page.waitFor("document.querySelector('#composer').value === ''");
      await until(() => !demo.app.orchestrator.isThreadBusy(tid), "an idle chat", 20_000);
    }
  });
  test("a refused command leaves the text in the box", async () => {
    await type("#composer", "/image"); await q("document.querySelector('#slashPop').hidden = true"); await click("#btnSend"); await page.waitFor("/What should the picture show/.test(document.body.textContent)");
    assert.equal(await q("document.querySelector('#composer').value"), "/image"); assert.equal(sent(tid, "/image").length, 0); await type("#composer", "");
  });
  test("split pane: the card opens in the pane, nothing is lost, Cancel does not loop, a pick is sent once", async () => {
    await q(`window.__hmd.dock.move("chat:${other}", "chat", "right"), true`); const pane = `.chatpane[data-chat-thread="${other}"]`; const box = `${pane} .cp-form textarea`; const card = `${pane} .cp-cap .cap-card`;
    await page.waitFor(`!!document.querySelector(${JSON.stringify(box)})`); const value = () => q(`document.querySelector(${JSON.stringify(box)}).value`); const submit = () => click(`${pane} .cp-form button[type=submit]`);
    await type(box, "read docs/spec.pdf"); await submit(); await page.waitFor(`!!document.querySelector(${JSON.stringify(card)})`);
    await sleep(400); // the card slides in
    const seen = await q(`(() => { const r = document.querySelector(${JSON.stringify(card)}).getBoundingClientRect(); const f = document.querySelector(${JSON.stringify(`${pane} .cp-form`)}).getBoundingClientRect(); return { w: r.width, bottom: r.bottom, form: f.top, above: r.bottom <= f.top + 1, focus: document.activeElement.className }; })()`);
    assert.ok(seen.w > 100 && seen.above, JSON.stringify(seen)); assert.match(seen.focus, /cap-opt/); assert.equal(await value(), "read docs/spec.pdf", "the text stays"); assert.equal(sent(other, "read docs/spec.pdf").length, 0);
    await esc(); await page.waitFor(`!document.querySelector(${JSON.stringify(card)})`); assert.equal(await value(), "read docs/spec.pdf"); await submit();
    await until(() => sent(other, "read docs/spec.pdf").length === 1, "the plain send"); assert.equal(sent(other, "read docs/spec.pdf")[0].meta.routed, undefined); await page.waitFor(`document.querySelector(${JSON.stringify(box)}).value === ''`);
    await until(() => !demo.app.orchestrator.isThreadBusy(other), "an idle chat", 20_000);
    await type(box, "/review the parser"); await submit(); await page.waitFor(`!!document.querySelector(${JSON.stringify(card)})`); await click(`${pane} [data-cap-opt="codex"]`);
    await until(() => sent(other, "/review the parser").length === 1, "the routed send"); assert.equal(sent(other, "/review the parser")[0].meta.routed.providerId, "codex"); await page.waitFor(`document.querySelector(${JSON.stringify(box)}).value === ''`);
    assert.deepEqual(page.errors.filter((e) => !/favicon|400/i.test(String(e))), []);
  });
});
