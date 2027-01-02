// v1.4.0 (MOD-07): Codex Lightning on the page: one shared switch on every model picker, the default for worker bees, and a
// badge only where it was really sent. The browser part clicks through the real app (demo data, no CLI starts, no quota is used).
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROVIDER_CATALOG } from "../server/discovery.mjs";
import { defaultCouncil } from "../server/council_presets.mjs";
import { findBrowser, rmDirRetry } from "../scripts/boot_probe.mjs";
import { startDemo } from "../scripts/demo_server.mjs";
import { openCdpPage } from "../scripts/v1210_scrubber_proof.mjs";
import * as shared from "../web/shared_utils.js";
import { directModelPick, modelPillLabel } from "../web/composer_menu.js";
import { beesHtml, createBeeGroups } from "../web/bees_panel.js";
import { councilSettingsHtml, presetSummary } from "../web/council_settings.js";
import { deptEditorHtml, suggestedSlot } from "../web/studio_setup.js";
import { coordinatorRoutingHtml, scoutRoutingHtml } from "../web/settings_modal.js";
import { appActionCardHtml } from "../web/app_action_card.js";
import { councilStartCardHtml, lightningNote, royalWarningHtml } from "../web/council_start.js";

const read = (...p) => fs.readFileSync(path.join(import.meta.dirname, "..", ...p), "utf8");
const QUOTA = "Uses more Codex quota"; const GONE = "Not available right now.";
const ASTRA = "gpt-6.3-astra"; const TERRA = "gpt-6.1-terra"; const PLAIN = "gpt-5.4";
const FAST = { providerId: "codex", model: ASTRA, effort: "high", serviceTier: "fast" };
const OPUS = { providerId: "claude", model: "claude-opus-5-6", effort: "high" };
const entry = (providerId, model, label, o = {}) => ({ key: `${providerId}::${model}`, providerId, model, label, efforts: ["low", "medium", "high"], defaultEffort: "medium", available: true, ...o });
const CATALOG = [
  { cli: "claude", label: "Claude Code", icon: "claude", available: true, models: [entry("claude", OPUS.model, "Opus 5.6"), entry("claude", "claude-sonnet-5-6", "Sonnet 5.6")] },
  { cli: "codex", label: "Codex CLI", icon: "codex", available: true, models: [entry("codex", ASTRA, "GPT-6.3 Astra", { speedTiers: ["fast"], speedup: 2 }), entry("codex", TERRA, "GPT-6.1 Terra", { speedTiers: ["fast"], speedup: 1.5 }), entry("codex", "gpt-6.2-astra", "GPT-6.2 Astra", { speedTiers: ["fast"], speedup: null }), entry("codex", "gpt-7-astra", "GPT-7 Astra"), entry("codex", PLAIN, "GPT-5.4")] },
  { cli: "copilot", label: "GitHub Copilot", icon: "copilot", available: true, models: [entry("copilot", ASTRA, "GPT-6.3 Astra")] },
];
/** The same list on a PC that cannot tell right now who is fast. */
const BLIND = CATALOG.map((g) => ({ ...g, models: g.models.map(({ speedTiers, speedup, ...m }) => m) }));
const info = (model, o = {}, catalog = CATALOG) => shared.slotSpeedInfo(catalog, { providerId: "codex", model, ...o });

describe("REQ-20: one helper says who can, and what it costs", () => {
  test("only the list decides, never a model's name", () => {
    assert.deepEqual(info(ASTRA), { supported: true, speedup: 2, hint: `Up to 2x speed - ${QUOTA}` });
    assert.deepEqual(info(TERRA), { supported: true, speedup: 1.5, hint: `Up to 1.5x speed - ${QUOTA}` });
    assert.deepEqual(info("gpt-6.2-astra"), { supported: true, speedup: null, hint: `Faster replies - ${QUOTA}` });
    for (const m of ["gpt-7-astra", PLAIN, "no-such-astra"]) assert.deepEqual(info(m), { supported: false, speedup: null, hint: "" }, m);
    assert.equal(info(ASTRA, { providerId: "copilot" }).supported, false);
    for (const [c, s] of [[null, FAST], [undefined, null], [CATALOG, null], [[null, {}], FAST]]) assert.equal(shared.slotSpeedInfo(c, s).supported, false);
    assert.equal(shared.slotSpeedInfo([{ models: [entry("codex", ASTRA, "x", { speedTiers: ["warp"], speedup: 9 })] }], FAST).supported, false);
  });
  test("the switch: nothing at all without Lightning, and a saved choice stays in sight while the list is missing", () => {
    const html = (catalog, slot, o) => shared.lightningSwitchHtml(shared.slotSpeedInfo(catalog, slot), slot, "data-x", o);
    assert.equal(html(CATALOG, OPUS), ""); assert.equal(html(BLIND, { ...FAST, serviceTier: undefined }), "");
    const off = html(CATALOG, { ...FAST, serviceTier: undefined }); assert.match(off, /Lightning Mode/); assert.match(off, /Up to 2x speed - Uses more Codex quota/); assert.doesNotMatch(off, / checked| disabled/);
    assert.match(html(CATALOG, FAST), /data-x[^>]* checked/); assert.match(html(CATALOG, FAST, { disabled: true }), / disabled/);
    assert.match(html(CATALOG, { providerId: "codex", model: "", serviceTier: "fast" }), /Faster replies - Uses more Codex quota/); // the seat's own default model
    const gone = html(BLIND, FAST); assert.ok(gone.includes(GONE)); assert.match(gone, / checked/); assert.ok(!gone.includes(QUOTA));
    assert.equal(shared.lightningTagHtml("fast"), `<span class="lt-tag" data-tip="Lightning requested">Lightning</span>`); for (const t of [null, undefined, "default", "FAST", true]) assert.equal(shared.lightningTagHtml(t), "");
  });
  test("what a slot keeps: the same model always, another one only when it can", () => {
    const kept = (next, can, prev = FAST) => shared.keptServiceTier(prev, next, can);
    assert.deepEqual(kept({ ...FAST, effort: "low" }, false), { serviceTier: "fast" }); assert.deepEqual(kept({ providerId: "codex", model: TERRA }, true), { serviceTier: "fast" });
    for (const n of [{ providerId: "codex", model: PLAIN }, OPUS]) assert.deepEqual(kept(n, false), {}); assert.deepEqual(kept({ providerId: "codex", model: TERRA }, true, { ...FAST, serviceTier: undefined }), {}); assert.deepEqual(kept(FAST, true, null), {});
  });
});

describe("REQ-21: the pickers as HTML", () => {
  const S = (o = {}) => ({ taskModels: { queen: FAST, coordinator: { ...FAST, model: TERRA, serviceTier: undefined }, scout: { ...FAST, model: PLAIN, serviceTier: undefined } }, ...o });
  test("Routing: Deep Queen and Coordinator have the switch, a Scout that cannot has none", () => {
    const html = coordinatorRoutingHtml(S(), CATALOG);
    assert.match(html, /data-queen-fast[^>]* checked/); assert.match(html, /data-coord-fast/); assert.doesNotMatch(html, /data-coord-fast[^>]* (?:checked|disabled)/);
    assert.match(coordinatorRoutingHtml(S({ fastCoordinatorEnabled: false }), CATALOG), /data-coord-fast[^>]* disabled/);
    assert.doesNotMatch(scoutRoutingHtml(S(), CATALOG), /data-scout-fast/); assert.match(scoutRoutingHtml({ taskModels: { scout: FAST } }, CATALOG), /data-scout-fast[^>]* checked/);
    assert.equal(coordinatorRoutingHtml({}, CATALOG), coordinatorRoutingHtml({}, BLIND)); assert.equal(scoutRoutingHtml({}, CATALOG), scoutRoutingHtml({}, BLIND));
  });
  test("the note about a warm chat comes only with two CLIs, and only while the Coordinator is on", () => {
    const warm = /After Deep Queen answers in a chat, she may keep it for a while\. Start a new chat to use the Fast Coordinator\./; const of = (queen, coordinator, o = {}) => coordinatorRoutingHtml({ taskModels: { queen, coordinator }, ...o }, CATALOG);
    assert.match(of(OPUS, FAST), warm); assert.match(of({ providerId: "fable", model: "claude-fable-5-2" }, FAST), warm);
    for (const html of [of(FAST, { ...FAST, model: TERRA }), of(OPUS, { ...OPUS, model: "claude-sonnet-5-6" }), of({ providerId: "fable", model: "claude-fable-5-2" }, OPUS), of(OPUS, FAST, { fastCoordinatorEnabled: false }), coordinatorRoutingHtml({}, CATALOG)]) assert.doesNotMatch(html, warm);
  });
  test("chat picker: another level or another fast model keeps it, any other model drops it, the pill says it", () => {
    const m = (model) => CATALOG[1].models.find((x) => x.model === model);
    assert.equal(directModelPick(m(TERRA), FAST).serviceTier, "fast"); assert.equal(directModelPick(m(ASTRA), FAST).serviceTier, "fast"); assert.equal(directModelPick(BLIND[1].models[0], FAST).serviceTier, "fast");
    for (const [x, cur] of [[m(PLAIN), FAST], [m("gpt-7-astra"), FAST], [CATALOG[0].models[0], FAST], [m(ASTRA), null], [m(ASTRA), { ...FAST, serviceTier: undefined }]]) assert.equal("serviceTier" in directModelPick(x, cur), false);
    assert.deepEqual(modelPillLabel({ model: "Astra", effortLabel: "High", lightning: true }), ["◈", "Astra · High · Lightning"]); assert.deepEqual(modelPillLabel({ lightning: true }), ["👑", "Queen"]);
  });
  const groups = CATALOG.map((g) => ({ ...g, models: g.models.map(({ providerId, ...m }) => ({ ...m, provider: providerId, reason: null })) }));
  const team = (...tiers) => { const c = defaultCouncil(); c.presets.hc.seats = tiers.map(([provider, model, serviceTier, enabled = true], i) => ({ id: `s${i}`, provider, model, effort: "high", enabled, ...(serviceTier ? { serviceTier } : {}) })); return c; };
  test("Councils: a switch per seat that can, the number in the summary and one quota note", () => {
    const c = team(["codex", ASTRA, "fast"], ["codex", TERRA], ["codex", ASTRA, "fast", false], ["claude", OPUS.model]); const html = councilSettingsHtml(c, { kind: "hc", groups });
    assert.deepEqual([...html.matchAll(/data-cn-fast="(\w+)"/g)].map((m) => m[1]), ["s0", "s1", "s2"]); assert.match(html, /data-cn-fast="s0"[^>]* checked/); assert.doesNotMatch(html, /data-cn-fast="s1"[^>]* checked/);
    assert.match(presetSummary(c.presets.hc), /, 1 with Lightning/); assert.match(html, /data-cn-lightning>[^<]*Uses more Codex quota/);
    const none = team(["claude", OPUS.model], ["claude", "claude-sonnet-5-6"]); assert.doesNotMatch(councilSettingsHtml(none, { kind: "hc", groups }) + presetSummary(none.presets.hc), /Lightning|data-cn-fast/);
    const blind = groups.map((g) => ({ ...g, models: g.models.map(({ speedTiers, ...m }) => m) })); assert.ok(councilSettingsHtml(c, { kind: "hc", groups: blind }).includes(GONE)); assert.ok(!councilSettingsHtml(c, { kind: "hc", groups: null }).includes(GONE), "before the list is here nobody knows that");
  });
  test("Studio: a pinned Lead that can has it, an automatic one never, and a suggestion starts clean", () => {
    const html = (leadSlot, catalog = CATALOG) => deptEditorHtml({ id: "d1", name: "UI", icon: "X", owns: [], leadSlot }, { catalog });
    assert.match(html(FAST), /data-dept-fast[^>]* checked/); assert.match(html({ ...FAST, serviceTier: undefined }), /data-dept-fast/); for (const s of [null, OPUS, { ...FAST, model: PLAIN, serviceTier: undefined }]) assert.doesNotMatch(html(s), /data-dept-fast|Lightning/);
    assert.ok(html(FAST, BLIND).includes(GONE)); assert.equal("serviceTier" in suggestedSlot({ suggestedModel: FAST, suggestedEffort: "high" }), false);
  });
  test("Queen Bee's card shows Lightning and its cost as the server wrote it", () => {
    const html = appActionCardHtml({ id: "m", at: 1, meta: { appAction: { actionId: "a", state: "pending", expiresAt: Date.now() + 60_000, title: "Model for Deep Queen", before: "gpt-6.3-astra · High · on codex", after: "gpt-6.3-astra · High · Lightning · on codex", effect: "Lightning gives faster answers. Uses more Codex quota. Used from the next turn." } } }, { threadId: "t" });
    assert.match(html, /High · Lightning · on codex/); assert.match(html, /Uses more Codex quota/);
  });
});

describe("HST-20: who starts a council sees which seats have Lightning", () => {
  const card = (kind, fast, o = {}) => ({ kind, name: kind, rounds: 2, turns: 6, canStart: true, seats: ["Astra <1>", "Opus", "Terra"].map((label, i) => ({ id: `s${i}`, label, effort: "high", ...(fast.includes(i) ? { serviceTier: "fast" } : {}) })), out: [], ...o });
  const NOTE = (names) => `<p class="cn-out" data-council-lightning>Lightning Mode is on for ${names} — uses more Codex quota.</p>`;
  test("the note: only the seats that have it, each name once, nothing without one", () => {
    assert.equal(lightningNote(card("hc", [0, 2]).seats), "Lightning Mode is on for Astra <1>, Terra — uses more Codex quota."); assert.equal(lightningNote([{ label: "A", serviceTier: "fast" }, { label: "A", serviceTier: "fast" }]), "Lightning Mode is on for A — uses more Codex quota.");
    for (const none of [null, undefined, [], [null], card("hc", []).seats, [{ label: "A", serviceTier: "default" }]]) assert.equal(lightningNote(none), "");
  });
  test("the warning of Queen's Royal Council, beside the Ultra note", () => {
    const html = royalWarningHtml({ card: card("qrc", [0], { ultraNote: "Ultra note" }), text: "Heavy" }); assert.ok(html.includes("<span>Astra &lt;1&gt; (Lightning), Opus, Terra</span>"), html); assert.ok(html.includes(NOTE("Astra &lt;1&gt;"))); assert.match(html, /Ultra note/);
    const off = royalWarningHtml({ card: card("qrc", []), text: "Heavy" }); assert.ok(off.includes("<span>Astra &lt;1&gt;, Opus, Terra</span>")); assert.doesNotMatch(off, /Lightning|data-council-lightning/); assert.doesNotMatch(royalWarningHtml(), /Lightning/);
  });
  test("the start card: the main council lists the seats, and the small one still names the quota", () => {
    const html = (hc, fac) => councilStartCardHtml({ estimate: { recommended: "hc", cards: { hc: card("hc", hc), fac: card("fac", fac) } } }); const block = (h, kind) => h.split(`data-council-card="${kind}"`)[1].split("data-council-start=")[0];
    const on = html([2], [0]); assert.match(block(on, "hc"), /Opus · Terra \(Lightning\)</); assert.ok(block(on, "hc").includes(NOTE("Terra"))); assert.ok(block(on, "fac").includes(NOTE("Astra &lt;1&gt;"))); assert.doesNotMatch(block(on, "fac"), /Seats:/);
    const one = html([], [1]); assert.doesNotMatch(block(one, "hc"), /Lightning/); assert.ok(block(one, "fac").includes(NOTE("Opus"))); assert.doesNotMatch(html([], []), /Lightning/);
  });
});

describe("REQ-22: a badge only for what was sent", () => {
  const bee = (id, o = {}) => ({ id, name: id, role: "worker", threadId: "t", projectId: "p", providerId: "codex", effort: "high", status: "working", startedAt: 1, task: "t", ...o }); const TAG = shared.lightningTagHtml("fast");
  const count = (html) => html.split(TAG).length - 1;
  test("bee cards: working, finished and Queen; never one that did not start", () => {
    const all = (tier) => [bee("a", { serviceTier: tier }), bee("b", { status: "done", endedAt: 2, serviceTier: tier }), bee("q", { role: "queen", serviceTier: tier }), bee("w", { status: "queued", serviceTier: tier })];
    const view = createBeeGroups({ getItem: () => null, setItem() {} }); view.follow("p");
    for (const o of [{}, { finishedOpen: true, groups: { view, projects: [{ id: "p", name: "P" }], threads: [{ id: "t", projectId: "p" }], summaries: {}, threadId: "t", dropped: 0 } }]) {
      const on = beesHtml(all("fast"), { now: 5, ...o }); assert.equal(count(on), 3); assert.equal(beesHtml(all(undefined), { now: 5, ...o }), on.replaceAll(TAG, "")); assert.equal(beesHtml(all("default"), { now: 5, ...o }), on.replaceAll(TAG, ""));
    }
  });
  test("the word alone, without a second bolt", () => assert.doesNotMatch(TAG, /\u26a1|svg|icon/i));
});

// ==== The real app ====
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rsds-v132-lightning-ui-"));
const cache = path.join(dir, "models_cache.json");
const row = (slug, priority, factor) => ({ slug, display_name: slug.toUpperCase(), priority, visibility: "list", supported_reasoning_levels: ["low", "medium", "high"].map((effort) => ({ effort })), additional_speed_tiers: factor ? ["fast"] : [], service_tiers: factor ? [{ name: "Fast", description: `${factor}x speed, increased usage` }] : [] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 8000) => { for (const end = Date.now() + ms; ;) { const v = await fn(); if (v) return v; if (Date.now() > end) assert.fail(`timed out: ${what}`); await sleep(40); } };
const browser = findBrowser();

describe("REQ-21 in the real app", { skip: browser ? false : "no Chrome or Edge" }, () => {
  let demo; let page; let store;
  const call = async (method, url, body) => { const r = await fetch(demo.url + url, { method, headers: { "x-royalswarm-token": demo.app.accessToken, "content-type": "application/json" }, body: JSON.stringify(body) }); const j = await r.json(); assert.ok(r.ok, `${url}: ${JSON.stringify(j)}`); return j; };
  const js = (code) => page.evaluate(`(() => { ${code} })()`);
  const has = (sel) => js(`return !!document.querySelector(${JSON.stringify(sel)});`);
  const see = (sel) => page.waitFor(`!!document.querySelector(${JSON.stringify(sel)})`, 8000);
  const click = async (sel) => { await see(sel); await js(`document.querySelector(${JSON.stringify(sel)}).click();`); };
  const set = async (sel, v) => { await see(sel); await js(`const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(v)}; if (e.value !== ${JSON.stringify(v)}) throw new Error("no such choice: " + ${JSON.stringify(v)}); e.dispatchEvent(new Event("change", { bubbles: true }));`); };
  const shot = async (name, sel) => { if (process.env.RSDS_PROOF_DIR) { await sleep(1900); if (sel) await js(`document.querySelector(${JSON.stringify(sel)})?.scrollIntoView({ block: "center" });`); await sleep(200); await page.screenshot(path.join(process.env.RSDS_PROOF_DIR, `v132_lightning_${name}.png`)); } };
  const openLeaf = async (leaf) => { await js(`if (!document.querySelector(".modal.options-a1")) document.querySelector("#btnSettings").click();`); await see(".modal.options-a1"); await js(`document.querySelector('.modal.options-a1 [data-leaf="${leaf}"]').click();`); await sleep(150); };
  const closeModal = async () => { await js(`document.querySelector("#modalBack [data-close], #modalBack .opt-x, #modalBack [aria-label='Close']")?.click();`); await sleep(100); };

  before(async () => {
    fs.writeFileSync(cache, JSON.stringify({ models: [row(ASTRA, 1, 2), row("gpt-6.2-astra", 2, 2), row(TERRA, 3, 1.5), row(PLAIN, 4, 0)] }));
    const providers = Object.fromEntries(Object.entries(PROVIDER_CATALOG).map(([id, c]) => [id, { id, ...c, available: !c.local, ...(c.local ? { model: "", models: [] } : { binPath: id }), ...(id === "codex" ? { codexServiceTier: true } : {}) }]));
    demo = await startDemo({ serverOptions: {
      discover: async () => ({ at: Date.now(), clis: { claude: { cli: "claude", found: true, path: "demo" }, codex: { cli: "codex", found: true, path: "demo" } }, local: {}, providers }),
      modelUpdaterOptions: { codexCachePath: cache, fetchImpl: async () => { throw new Error("no network"); }, listAgyModels: async () => ({ ok: false }) },
    } });
    store = demo.app.store; await call("POST", "/api/models/refresh", {});
    page = await openCdpPage(`${demo.url}/#token=${encodeURIComponent(demo.app.accessToken)}`, { width: 1440, height: 900 });
    await page.waitFor("document.readyState === 'complete' && !!window.__hmd && document.querySelectorAll('#dock .dock-pane').length > 0", 30000);
  });
  after(async () => { try { await page?.close(); } finally { try { await demo?.close(); } finally { await rmDirRetry(dir); } } });

  test("Routing: on, another level, another fast model, a model that cannot, and Reset", async () => {
    const queen = () => store.state.settings.taskModels.queen; await openLeaf("routing");
    assert.equal(await has("[data-queen-fast]"), false, "Claude has no Lightning");
    await set("[data-queen-model]", `codex::${ASTRA}`); await click("[data-queen-fast]"); await until(() => queen().serviceTier === "fast", "Lightning saved"); await set("[data-coord-model]", "claude::claude-sonnet-5-6"); await shot("routing", "[data-queen-fast]");
    await set("[data-queen-effort]", "low"); await until(() => queen().effort === "low", "level saved"); assert.equal(queen().serviceTier, "fast");
    await set("[data-queen-model]", `codex::${TERRA}`); await until(() => queen().model === TERRA, "fast to fast"); assert.equal(queen().serviceTier, "fast");
    await set("[data-queen-model]", `codex::${PLAIN}`); await until(() => queen().model === PLAIN, "to a plain model"); assert.equal("serviceTier" in queen(), false);
    await set("[data-queen-model]", `codex::${ASTRA}`); await until(() => queen().model === ASTRA, "back"); assert.equal("serviceTier" in queen(), false, "it does not come back by itself");
    for (const [role, slot] of [["coord", "coordinator"], ["scout", "scout"]]) {
      await set(`[data-${role}-model]`, `codex::${ASTRA}`); await click(`[data-${role}-fast]`); await until(() => store.state.settings.taskModels[slot].serviceTier === "fast", slot);
      await set(`[data-${role}-effort]`, "low"); await until(() => store.state.settings.taskModels[slot].effort === "low", slot); assert.equal(store.state.settings.taskModels[slot].serviceTier, "fast");
      await click(`[data-${role}-reset]`); await until(() => store.state.settings.taskModels[slot].providerId === "claude", "reset"); assert.equal("serviceTier" in store.state.settings.taskModels[slot], false);
    }
  });
  test("Routing: a second click before the first answer is here loses nothing, and a late old answer draws nothing old", async () => {
    await openLeaf("routing"); await see("[data-queen-fast]");
    await js(`window.__f = window.fetch; let n = 0; window.fetch = async (u, o) => { const r = await window.__f(u, o); if (/api\\/settings$/.test(String(u)) && o?.method && o.method !== "GET") await new Promise((d) => setTimeout(d, n++ ? 50 : 500)); return r; };`);
    await js(`document.querySelector("[data-queen-fast]").click(); const e = document.querySelector("[data-queen-effort]"); e.value = "medium"; e.dispatchEvent(new Event("change", { bubbles: true }));`);
    await until(() => store.state.settings.taskModels.queen.effort === "medium", "both saved"); await sleep(900); await js("window.fetch = window.__f;");
    assert.equal(store.state.settings.taskModels.queen.serviceTier, "fast"); assert.deepEqual(await js(`return [document.querySelector("[data-queen-fast]").checked, document.querySelector("[data-queen-effort]").value];`), [true, "medium"]);
  });
  test("Models: the bees' default is a draft until Save, follows the pin, and off removes it", async () => {
    await openLeaf("clis"); const row2 = "[data-worker-fast]"; await see(row2); assert.match(await js(`return document.querySelector("[data-worker-lightning]").textContent;`), /Lightning Mode for worker bees.*Up to 2x speed - Uses more Codex quota/);
    await click(row2); assert.deepEqual(store.state.settings.workerServiceTiers, {}); await shot("models", "[data-worker-fast]");
    await set('[data-modelpin="codex"]', PLAIN); assert.ok((await js(`return document.querySelector("[data-worker-lightning]").textContent;`)).includes(GONE)); await set('[data-modelpin="codex"]', TERRA); assert.match(await js(`return document.querySelector("[data-worker-lightning]").textContent;`), /1\.5x/); await set('[data-modelpin="codex"]', "");
    const save = () => click(".set-actions [data-save], .modal.options-a1 [data-save]");
    await save(); await until(() => store.state.settings.workerServiceTiers.codex === "fast", "saved"); await until(() => js(`return document.querySelector("[data-msg]")?.textContent === "Saved";`), "answer"); await click(row2); await save(); await until(() => !store.state.settings.workerServiceTiers.codex, "off"); assert.deepEqual(store.state.settings.workerServiceTiers, {});
  });
  test("Councils: a swap to a model that cannot removes it, to one that can keeps it", async () => {
    const c = structuredClone(store.state.settings.council); c.presets.hc.seats = [{ id: "one", provider: "codex", model: ASTRA, effort: "high", enabled: true }, { id: "two", provider: "codex", model: ASTRA, effort: "high", enabled: true }, { id: "three", provider: "claude", model: OPUS.model, effort: "high", enabled: true }];
    store.updateSettings({ council: c }); await closeModal(); await js("location.reload();"); await sleep(500); await page.waitFor("document.readyState === 'complete' && !!window.__hmd && document.querySelectorAll('#dock .dock-pane').length > 0", 30000);
    await openLeaf("council"); await click('[data-cn-fast="one"]'); await click('[data-cn-fast="two"]'); assert.match(await js(`return document.querySelector("[data-cn-summary]").textContent;`), /2 with Lightning/); await shot("council");
    await set('[data-cn-effort="one"]', "low"); await click('[data-cn-open="one"]'); await click(`[data-cn-pick="codex::${TERRA}"]`); await click('[data-cn-open="two"]'); await click(`[data-cn-pick="codex::${PLAIN}"]`);
    await click(".modal.options-a1 [data-save]"); const seats = await until(() => { const s = store.state.settings.council.presets.hc.seats; return s[0].model === TERRA && s; }, "saved");
    assert.equal(seats[0].serviceTier, "fast"); assert.equal(seats[1].model, PLAIN); assert.equal("serviceTier" in seats[1], false); await closeModal();
  });
  test("chat picker: switch, level, swap and back to Queen Bee; the pill says Lightning", async () => {
    const dm = () => store.getThread(demo.threadId)?.directModel; await js(`window.__hmd.dock.activate("chat");`); const openMenu = async () => { if (!(await js(`return !document.querySelector("#composerMenu").hidden && document.querySelector("#composerMenu").classList.contains("model-pop");`))) await click("#btnModel"); };
    await openMenu(); assert.equal(await has("#composerMenu .mp-fast"), false); await click(`#composerMenu [data-key="codex::${ASTRA}"]`); await until(() => dm()?.model === ASTRA, "pinned");
    await sleep(200); await openMenu(); await click("#composerMenu .mp-fast"); await until(() => dm().serviceTier === "fast", "on"); await page.waitFor(`document.querySelector("#btnModel .cp-lbl").textContent.endsWith("Lightning")`, 5000); await page.waitFor(`document.querySelector("#composerMenu .mp-fast")?.getAttribute("aria-pressed") === "true"`, 5000); await shot("composer", "#composerMenu .mp-fast");
    await js(`[...document.querySelectorAll("#composerMenu .effort-row button")].find((b) => b.textContent.startsWith("Low")).click();`); await until(() => dm().effort === "low", "level"); assert.equal(dm().serviceTier, "fast"); await sleep(200); await js(`document.querySelector("#composerMenu .mp-fast").scrollIntoView();`); const at = await js(`return document.querySelector("#composerMenu").scrollTop;`); assert.ok(at > 0);
    await js(`document.querySelector("#composerMenu .mp-fast").click();`); await until(() => !dm().serviceTier, "off"); await sleep(300); assert.equal(await js(`return document.querySelector("#composerMenu").scrollTop;`), at, "the menu stays where the user scrolled"); await click("#composerMenu .mp-fast"); await until(() => dm().serviceTier === "fast", "on"); await sleep(200);
    assert.ok(await js(`const l = document.querySelector("#btnModel .cp-lbl"); return l.scrollWidth <= Math.ceil(l.getBoundingClientRect().width) + 1;`), "the whole label is readable");
    await openMenu(); await click(`#composerMenu [data-key="codex::${TERRA}"]`); await until(() => dm().model === TERRA, "fast to fast"); assert.equal(dm().serviceTier, "fast"); await sleep(200);
    // a level picked while the switch is still being saved
    await openMenu(); await js(`document.querySelector("#composerMenu .mp-fast").click(); [...document.querySelectorAll("#composerMenu .effort-row button")].find((b) => b.textContent.startsWith("High")).click();`); await until(() => dm().effort === "high", "both"); await sleep(300); assert.equal("serviceTier" in dm(), false, "the level must not switch it on again");
    await openMenu(); await click("#composerMenu .mp-fast"); await until(() => dm().serviceTier === "fast", "on again"); await sleep(200); await openMenu(); await click(`#composerMenu [data-key="codex::${PLAIN}"]`); await until(() => dm().model === PLAIN, "plain"); assert.equal("serviceTier" in dm(), false);
    await sleep(200); await openMenu(); await click("#composerMenu .mp-queen"); await until(() => !dm(), "Queen Bee again");
  });
  test("a menu the user closed while it was saving stays closed", async () => {
    const dm = () => store.getThread(demo.threadId)?.directModel; await click("#btnModel"); await click(`#composerMenu [data-key="codex::${ASTRA}"]`); await until(() => dm()?.model === ASTRA, "pinned"); await sleep(200); await click("#btnModel"); await see("#composerMenu .mp-fast");
    await js(`document.querySelector("#composerMenu .mp-fast").click(); document.querySelector("#btnModel").click();`); await until(() => dm().serviceTier === "fast", "saved"); await sleep(400); assert.equal(await js(`return document.querySelector("#composerMenu").hidden;`), true);
  });
  test("two quick clicks on the switch while the first is still being saved: the second one turns it back", async () => {
    const dm = () => store.getThread(demo.threadId)?.directModel; const sw = "#composerMenu .mp-fast"; assert.equal(dm().serviceTier, "fast"); await click("#btnModel"); await see(sw);
    await js(`window.__f = window.fetch; window.__sent = []; window.fetch = async (u, o) => { const r = await window.__f(u, o); if (o?.method === "PATCH" && /api\\/threads\\//.test(String(u))) { window.__sent.push(JSON.parse(o.body).directModel.serviceTier ?? null); await new Promise((d) => setTimeout(d, 700)); } return r; };`);
    try {
      // the menu is drawn again between the clicks, so the second one meets a new button before the first answer is here
      const shown = await js(`document.querySelector("${sw}").click(); document.querySelector("#btnModel").click(); document.querySelector("#btnModel").click(); const b = document.querySelector("${sw}"); const on = b.getAttribute("aria-pressed"); b.click(); return on;`);
      assert.equal(shown, "false", "the menu shows the click that is being saved"); await until(() => js("return window.__sent.length === 2;"), "both sent"); assert.deepEqual(await js("return window.__sent;"), [null, "fast"]);
      await sleep(1100); assert.equal(dm().serviceTier, "fast"); assert.equal(await js(`return document.querySelector("${sw}").getAttribute("aria-pressed");`), "true");
    } finally { await js(`window.fetch = window.__f; if (!document.querySelector("#composerMenu").hidden) document.querySelector("#btnModel").click();`); }
  });
  test("Studio: switch, level, swap and Auto of a department's Lead", async () => {
    await call("PATCH", `/api/v2/studio/projects/${demo.projectId}`, { enabled: true }).catch(() => {}); await js(`document.querySelector("#studioSetup").click();`); await click("[data-dept-add]"); await see("[data-dept-lead]");
    assert.equal(await has("[data-dept-fast]"), false); await set("[data-dept-lead]", `codex::${ASTRA}`); await click("[data-dept-fast]"); const on = () => js(`return document.querySelector("[data-dept-fast]")?.checked ?? null;`); assert.equal(await on(), true); await shot("studio", "[data-dept-fast]");
    await set("[data-dept-effort]", "high"); assert.equal(await on(), true); await set("[data-dept-lead]", `codex::${TERRA}`); assert.equal(await on(), true); await set("[data-dept-lead]", `codex::${PLAIN}`); assert.equal(await on(), null);
    await set("[data-dept-lead]", `codex::${ASTRA}`); assert.equal(await on(), false); await click("[data-dept-fast]"); await set("[data-dept-lead]", ""); assert.equal(await on(), null); await set("[data-dept-lead]", `codex::${ASTRA}`); assert.equal(await on(), false);
  });
  test("reply footers and bee cards: the word where it was sent, nowhere else", async () => {
    await js("location.reload();"); await sleep(500); await page.waitFor("document.readyState === 'complete' && !!window.__hmd && document.querySelectorAll('#dock .dock-pane').length > 0", 30000);
    const say = (text, role, meta) => store.addMessage(demo.threadId, { role, text, meta }); const q = { providerId: "codex", queenModel: "Astra High" };
    say("LT-fast", "queen", { ...q, queenTier: "fast", serviceTier: "fast" }); say("LT-deep", "queen", { ...q, queenTier: "deep", serviceTier: "fast" }); say("LT-direct", "worker", { direct: true, providerId: "codex", modelLabel: "Astra", effort: "high", serviceTier: "fast" }); say("LT-none", "queen", { ...q, queenTier: "fast" });
    for (const [id, serviceTier] of [["lt-card-fast", "fast"], ["lt-card-plain", undefined]]) { store.upsertWorker({ id, name: id, threadId: demo.threadId, projectId: demo.projectId, role: "worker", providerId: "codex", effort: "high", task: "Done job", status: "done", startedAt: Date.now() - 9000, endedAt: Date.now() }); say(id, "worker", { workerId: id, providerId: "codex", ok: true, ...(serviceTier ? { serviceTier } : {}) }); }
    store.upsertWorker({ id: "lt-bee", name: "lt-bee", threadId: demo.threadId, projectId: demo.projectId, role: "worker", providerId: "codex", effort: "high", task: "Fast job", status: "working", startedAt: Date.now(), serviceTier: "fast" });
    await js(`window.__hmd.dock.activate("chat");`); await js("location.reload();"); await sleep(500); await page.waitFor(`[...document.querySelectorAll("#chatList .msg")].some((m) => m.textContent.includes("LT-none"))`, 30000);
    const foot = (t) => js(`const m = [...document.querySelectorAll("#chatList .msg")].find((x) => x.textContent.includes(${JSON.stringify(t)})); return [m.querySelectorAll(".lt-tag").length, m.querySelector(".mf-who").textContent];`);
    for (const t of ["LT-fast", "LT-deep", "LT-direct"]) { const [n, text] = await foot(t); assert.equal(n, 1, t); assert.ok((text.match(/\u26a1/g) || []).length <= 1, text); } assert.equal((await foot("LT-none"))[0], 0);
    const cards = (id) => js(`const c = document.querySelector('#chatList .wcard[data-card="${id}"] .wcard-h'); return c ? [...c.querySelectorAll(".lt-tag")].map((x) => x.previousElementSibling.className + ":" + x.textContent) : null;`);
    assert.deepEqual([await cards("lt-card-fast"), await cards("lt-card-plain")], [["wcard-prov:Lightning"], []], "a worker card in the chat"); await page.waitFor(`document.querySelectorAll('#chatList .wcard[data-card="lt-bee"] .lt-tag').length === 1`, 8000); // live, from the bee's own record
    await page.waitFor(`document.querySelectorAll('.bz-card[data-id="lt-bee"] .lt-tag').length === 1`, 8000); await shot("badges", '.bz-card[data-id="lt-bee"]');
    assert.deepEqual(page.errors.filter((e) => !/favicon|ERR_ABORTED/i.test(String(e))), []);
  });
});

test("the page never guesses by name, and its styles stay plain", () => {
  for (const f of ["shared_utils", "settings_modal", "composer_menu", "council_settings", "studio_setup", "bees_panel"]) assert.doesNotMatch(read("web", `${f}.js`), /\/[^/\n]*astra[^/\n]*\/[a-z]*\.test/i, f);
  const css = read("web", "styles.css").split("\n").filter((l) => /\.lt-|mp-fast/.test(l)).join("\n"); assert.ok(css); assert.doesNotMatch(css, /backdrop-filter|will-change|animation/);
});
