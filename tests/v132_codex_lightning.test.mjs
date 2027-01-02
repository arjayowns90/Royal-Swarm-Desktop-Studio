// v1.4.0 (MOD-07): Codex Lightning. Which model is faster comes only from Codex's own models_cache.json, whether this codex.exe can be
// asked for it comes only from its own help text, and every run of such a build says fast or default. No CLI starts, no quota is used.
import { describe, test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as discovery from "../server/discovery.mjs";
import * as updater from "../server/model_updater.mjs";
import * as runners from "../server/runners.mjs";
import * as actions from "../server/app_actions.mjs";
import * as council from "../server/council_presets.mjs";
import { startServer } from "../server/index.mjs";
import * as stores from "../server/state_store.mjs";
import { Orchestrator, queenActivityMeta, queenSessionCompatible } from "../server/orchestrator.mjs";
import * as router from "../server/router.mjs";
import { createCouncilService } from "../server/council_service.mjs";
import { fixGrammar } from "../server/grammar.mjs";
import { planTask } from "../server/royal_sky_planner.mjs";
import { createParallelQaService } from "../server/parallel_qa_service.mjs";
import * as localOpen from "../server/local_open.mjs";
import { directiveBlock } from "../server/studio.mjs";
import { createHash } from "node:crypto";
import { closeAll, makeHive, script } from "./v2120_studio_rig.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "rsds-v132-lightning-"));
after(async () => { await closeAll(); try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ } });
const tmp = (name) => fs.mkdtempSync(path.join(root, `${name}-`));
const ENV = { NODE_TEST_CONTEXT: "child" };
const { PROVIDER_CATALOG, buildModelCatalog, findCatalogModel, seatModelEntry } = discovery;
const { applyModelOverlay, buildOverlay, loadOverlayCache, readCodexModelsCache, refreshModels, saveOverlayCache, validateRemoteCatalog } = updater;

const FAST2 = [{ id: "priority", name: "Fast", description: "2x speed, increased usage" }];
const FAST15 = [{ id: "priority", name: "Fast", description: "1.5x speed" }];
const row = (slug, o = {}) => ({ slug, display_name: slug.toUpperCase(), priority: 1, visibility: "list", supported_reasoning_levels: [{ effort: "medium" }], additional_speed_tiers: ["fast"], service_tiers: FAST2, ...o });
const ROWS = [row("gpt-6.3-astra"), row("gpt-6.2-astra", { priority: 2 }), row("gpt-6.2-sol", { priority: 3 }), row("gpt-6.1-terra", { priority: 4, service_tiers: FAST15 }), row("gpt-6-plain", { priority: 5, additional_speed_tiers: [], service_tiers: [] })];
const cacheFile = (rows = ROWS) => { const f = path.join(tmp("codex"), "models_cache.json"); fs.writeFileSync(f, JSON.stringify({ models: rows })); return f; };
const readRow = (o) => readCodexModelsCache(cacheFile([row("gpt-6.3-astra", o)])).models[0];
const providers = (o = {}) => Object.fromEntries(Object.entries(PROVIDER_CATALOG).map(([id, c]) => [id, { id, ...c, available: !c.local, ...(c.local ? { model: "", models: [] } : { binPath: id }), ...(o[id] || {}) }]));
const discover = (p = providers()) => async () => ({ at: Date.now(), clis: {}, local: {}, providers: p });
const refresh = (o = {}) => refreshModels({ dataDir: tmp("data"), state: { settings: {} }, network: false, discover: discover(), beforeProviders: providers(), env: ENV, ...o });
const savedFile = (dataDir) => path.join(dataDir, "cache", updater.MODELS_CACHE_FILE);
const savedJson = (dataDir) => JSON.parse(fs.readFileSync(savedFile(dataDir), "utf8"));
/** Exactly what v1.3.1 left on disk: Codex models, and not a word about speed. */
function oldCache(dataDir) {
  const models = ROWS.map((r) => ({ id: r.slug, label: r.display_name, efforts: ["medium"], defaultEffort: "medium" }));
  fs.mkdirSync(path.dirname(savedFile(dataDir)), { recursive: true });
  fs.writeFileSync(savedFile(dataDir), JSON.stringify({ schema: 1, savedAt: 1, remote: null, codex: { readAt: 1, models, flagship: "gpt-6.3-astra" }, byok: null, agy: null, ledger: null }));
}
const speedOf = (p, model) => (Object.hasOwn(p.codex.codexSpeedModels || {}, model) ? { ...p.codex.codexSpeedModels[model], speedTiers: [...p.codex.codexSpeedModels[model].speedTiers] } : null);

describe("REQ-L1: speed data comes from Codex's own list", () => {
  test("the tiers and the factor are read, the description is not kept", () => {
    const c = readCodexModelsCache(cacheFile());
    assert.deepEqual(c.models.map((m) => [m.id, [...(m.speedTiers || ["missing"])], m.speedup]), [["gpt-6.3-astra", ["fast"], 2], ["gpt-6.2-astra", ["fast"], 2], ["gpt-6.2-sol", ["fast"], 2], ["gpt-6.1-terra", ["fast"], 1.5], ["gpt-6-plain", [], null]]);
    assert.ok(c.models.every((m) => Object.isFrozen(m.speedTiers)));
    assert.doesNotMatch(JSON.stringify(c), /x speed|increased usage|description/);
  });
  test("only the tier fast is known, and odd values mean none", () => {
    assert.deepEqual([...readRow({ additional_speed_tiers: ["flex", "fast", "fast", "warp"] }).speedTiers], ["fast"]);
    for (const bad of [undefined, null, "fast", { fast: true }, ["Fast"], [["fast"]], [1]]) assert.deepEqual([...readRow({ additional_speed_tiers: bad }).speedTiers], [], JSON.stringify(bad));
  });
  test("the factor is 2, 1.5 or unknown, and only from the Fast row", () => {
    const factor = (description, name = "Fast") => readRow({ service_tiers: [{ id: "priority", name, description }] }).speedup;
    assert.equal(factor("2x speed, increased usage"), 2); assert.equal(factor("1.5x speed"), 1.5);
    for (const bad of ["12x speed", "2.5x speed", "3x speed", "up to 2x speed", "2x speedier", "-2x speed", "2x", "", null, 2, { a: 1 }]) assert.equal(factor(bad), null, JSON.stringify(bad));
    assert.equal(factor("2x speed", "Flex"), null);
    for (const bad of [null, "2x speed", [null], [{}]]) assert.equal(readRow({ service_tiers: bad }).speedup, null);
    assert.equal(readRow({ additional_speed_tiers: [] }).speedup, null, "no fast tier, no factor");
  });
  test("saved and loaded again, and a cache of v1.3.1 is told apart from models that have no fast tier", async () => {
    const dataDir = tmp("round"); await refresh({ dataDir, codexCachePath: cacheFile() });
    const back = loadOverlayCache(dataDir).codex;
    assert.equal(back.speedMetaVersion, 1); assert.deepEqual(back.models.map((m) => [[...m.speedTiers], m.speedup]), [[["fast"], 2], [["fast"], 2], [["fast"], 2], [["fast"], 1.5], [[], null]]);
    assert.doesNotMatch(fs.readFileSync(savedFile(dataDir), "utf8"), /x speed|increased usage/);
    const old = tmp("old"); oldCache(old); const was = loadOverlayCache(old).codex;
    assert.equal(was.models.length, 5); assert.equal(was.speedMetaVersion, undefined); assert.ok(was.models.every((m) => !("speedTiers" in m)));
    saveOverlayCache(old, { codex: was }); assert.equal("speedMetaVersion" in savedJson(old).codex, false, "saving it again does not claim it was refreshed");
  });
  test("a changed file on disk cannot bring in other tiers or factors, and without the mark nothing counts", () => {
    const load = (edit) => { const d = tmp("edit"); oldCache(d); const j = savedJson(d); edit(j.codex); fs.writeFileSync(savedFile(d), JSON.stringify(j)); return loadOverlayCache(d).codex.models[0]; };
    const m = load((c) => { c.speedMetaVersion = 1; Object.assign(c.models[0], { speedTiers: ["warp", "fast"], speedup: 99 }); });
    assert.deepEqual([[...m.speedTiers], m.speedup], [["fast"], null]);
    assert.equal("speedTiers" in load((c) => { Object.assign(c.models[0], { speedTiers: ["fast"], speedup: 2 }); }), false);
  });
  test("built-in and new models both carry it on the Codex seat", async () => {
    const r = await refresh({ codexCachePath: cacheFile() });
    for (const id of ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol"]) assert.deepEqual(speedOf(r.providers, id), { speedTiers: ["fast"], speedup: 2 }, id);
    assert.deepEqual(speedOf(r.providers, "gpt-6.1-terra"), { speedTiers: ["fast"], speedup: 1.5 }); assert.deepEqual(speedOf(r.providers, "gpt-6-plain"), { speedTiers: [], speedup: null });
    assert.ok(Object.isFrozen(r.providers.codex.codexSpeedModels) && Object.isFrozen(r.providers.codex.codexSpeedModels["gpt-6.3-astra"]));
  });
  test("a newer list takes the fast tier away again; an unreadable one changes nothing", async () => {
    const dataDir = tmp("newer"); await refresh({ dataDir, codexCachePath: cacheFile() });
    const kept = await refresh({ dataDir, codexCachePath: path.join(dataDir, "gone.json") }); assert.deepEqual(speedOf(kept.providers, "gpt-6.3-astra")?.speedTiers, ["fast"]);
    const r = await refresh({ dataDir, codexCachePath: cacheFile([row("gpt-6.3-astra", { additional_speed_tiers: [] })]) });
    assert.deepEqual(speedOf(r.providers, "gpt-6.3-astra"), { speedTiers: [], speedup: null }); assert.equal(speedOf(r.providers, "gpt-6.2-astra"), null);
    const again = applyModelOverlay(kept.providers, buildOverlay({})); assert.equal(speedOf(again, "gpt-6.3-astra"), null, "an old mark on the seat never outlives its list");
  });
});

describe("REQ-L2: nothing else can turn it on", () => {
  const proven = () => providers({ codex: { codexServiceTier: true }, copilot: { codexServiceTier: true } });
  const fastKeys = (p) => buildModelCatalog(p).flatMap((g) => g.models).filter((m) => "speedTiers" in m).map((m) => m.key);
  test("a models.json from the internet that claims speed is ignored", () => {
    const doc = JSON.parse(fs.readFileSync(new URL("../models.json", import.meta.url), "utf8"));
    for (const m of doc.providers.codex.models) Object.assign(m, { speedTiers: ["fast"], speedup: 2, additional_speed_tiers: ["fast"], service_tiers: FAST2 });
    doc.providers.codex.models.push({ id: "gpt-6.4-nova", label: "Nova", efforts: ["medium"], speedTiers: ["fast"], speedup: 2, speedMetaVersion: 1 });
    const catalog = validateRemoteCatalog(JSON.stringify(doc)); assert.doesNotMatch(JSON.stringify(catalog), /speed/i);
    const overlay = buildOverlay({ remote: { catalog } }); const out = applyModelOverlay(proven(), overlay);
    assert.ok(out.codex.extraModels.some((m) => m.model === "gpt-6.4-nova")); assert.deepEqual(fastKeys(out), []);
    assert.equal(runners.sentServiceTier(out.codex, "gpt-6.4-nova", "fast"), null); assert.doesNotMatch(JSON.stringify(overlay.models), /speed/i);
  });
  test("no Codex list at all: no model has it, built-in or not", async () => {
    const r = await refresh({ discover: discover(proven()) }); assert.deepEqual(fastKeys(r.providers), []);
    for (const m of ["gpt-6.3-astra", "gpt-6.2-sol"]) assert.equal(runners.sentServiceTier(r.providers.codex, m, "fast"), null);
  });
  test("Copilot's Astra never gets it", async () => {
    const r = await refresh({ codexCachePath: cacheFile(), discover: discover(proven()) });
    assert.equal("codexSpeedModels" in r.providers.copilot, false); assert.ok(fastKeys(r.providers).length >= 4); assert.ok(fastKeys(r.providers).every((k) => k.startsWith("codex::")));
  });
});

/** The real server with a proven Codex build, no network and no other tool. calls collects what it would have reached. */
async function serve({ dataDir, codexCachePath, calls = [], homeDir = tmp("home") }) {
  const none = async () => ({ ok: false, error: "not installed", buckets: {}, providers: {} });
  return startServer({
    port: 0, dataDir, swarmStatePath: path.join(dataDir, "shared.json"), requireAuth: true, homeDir, discover: discover(providers({ codex: { codexServiceTier: true } })), agyRunner: none,
    telemetryPaths: { claudeRl: path.join(dataDir, "n1.json"), fableRl: path.join(dataDir, "n2.json"), codexRl: path.join(dataDir, "n3.json"), codexSessions: path.join(dataDir, "ns") },
    metricsOptions: { gpuSampler: { start() {}, stop() {}, latest: () => null }, intervalMs: 50 }, keystoreOptions: { protector: "aes" }, startScheduler: false, liveSyncOptions: false,
    hardwareOptions: { probe: async () => ({ cpuModel: "Test CPU", cpuCores: 8, totalRamGb: 16, gpuModel: "Test GPU", vramTotalGb: 8, platform: process.platform, detectedAt: Date.now() }), gpuLiveProbe: async () => ({ gpuPct: null, vramUsed: null }) },
    modelUpdaterOptions: { codexCachePath, fetchImpl: async (u) => { calls.push(String(u)); throw new Error("no network"); }, listAgyModels: async () => { calls.push("agy models"); return { ok: false }; } },
  });
}

describe("REQ-L3: the first start after the update", () => {
  const boot = async ({ dataDir, codexCachePath, settings = null }) => {
    if (settings) fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify({ importSchema: 99, settings, threads: [], messages: {} }));
    const calls = [];
    const app = await serve({ dataDir, codexCachePath, calls });
    try {
      let models = [];
      for (let i = 0; i < 100 && !models.length; i++) {
        const st = await (await fetch(`${app.url}/api/state`, { headers: { "x-royalswarm-token": app.accessToken } })).json();
        models = st.modelCatalog?.find((g) => g.cli === "codex")?.models || []; if (!models.length) await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(models.length, "the server lists the Codex models"); assert.deepEqual(calls, [], "no download and no other tool");
      return models.filter((m) => m.speedTiers?.includes("fast")).map((m) => m.model);
    } finally { await app.close(); }
  };
  test("a saved list without speed data is read again at once, from this PC only", async () => {
    const dataDir = tmp("boot"); oldCache(dataDir);
    assert.deepEqual((await boot({ dataDir, codexCachePath: cacheFile() })).sort(), ["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"]);
    assert.equal(savedJson(dataDir).codex.speedMetaVersion, 1);
  });
  test("a list that already has the mark starts as before, and a new install reads Codex's own list at once", async () => {
    const marked = tmp("marked"); await refresh({ dataDir: marked, codexCachePath: cacheFile(ROWS.map((r) => ({ ...r, additional_speed_tiers: [] }))) }); const bytes = fs.readFileSync(savedFile(marked), "utf8");
    assert.deepEqual(await boot({ dataDir: marked, codexCachePath: cacheFile() }), []); assert.equal(fs.readFileSync(savedFile(marked), "utf8"), bytes);
    const fresh = tmp("fresh"); assert.deepEqual((await boot({ dataDir: fresh, codexCachePath: cacheFile() })).sort(), ["gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.3-astra"]); assert.equal(savedJson(fresh).codex.speedMetaVersion, 1);
  });
  test("addCodexSpeed: every kind of empty cache is filled, other saved parts stay, and a second start reads nothing", () => {
    const remote = loadOverlayCache(tmp("none")).remote;
    for (const cache of [undefined, null, {}, { codex: null }, { codex: { models: [] } }, { codex: { models: [], speedMetaVersion: 1 } }, { ...loadOverlayCache(tmp("none")), ledger: null }]) {
      const d = tmp("empty"); const r = updater.addCodexSpeed(d, cache, cacheFile(), { now: () => 7 }); assert.deepEqual([r.savedAt, r.codex.readAt, r.codex.speedMetaVersion, r.codex.models.length], [7, 7, 1, 5], JSON.stringify(cache));
      assert.deepEqual([...buildOverlay(r).codexSpeedModels[ASTRA].speedTiers], ["fast"]); const saved = loadOverlayCache(d); assert.deepEqual([...saved.codex.models[0].speedTiers], ["fast"]); assert.equal(saved.remote, remote);
      assert.equal(updater.addCodexSpeed(d, saved, path.join(d, "gone.json")), saved, "already known");
    }
    for (const none of [null, "", path.join(root, "gone.json")]) { const d = tmp("nofile"); const was = {}; assert.equal(updater.addCodexSpeed(d, was, none), was); assert.equal(fs.existsSync(savedFile(d)), false); }
    const file = path.join(tmp("readonly"), "a-file"); fs.writeFileSync(file, "x"); assert.equal(updater.addCodexSpeed(file, {}, cacheFile()).codex.models.length, 5, "a data folder that cannot be written still counts for this session");
  });
  test("an unreadable Codex list keeps the saved models, and the user's switch for local checks is respected", async () => {
    const gone = tmp("gone"); oldCache(gone); const was = fs.readFileSync(savedFile(gone), "utf8");
    assert.deepEqual(await boot({ dataDir: gone, codexCachePath: path.join(gone, "none.json") }), []); assert.equal(fs.readFileSync(savedFile(gone), "utf8"), was);
    const off = tmp("off"); oldCache(off);
    assert.deepEqual(await boot({ dataDir: off, codexCachePath: cacheFile(), settings: { autoReconcileLocal: false } }), []); assert.equal("speedMetaVersion" in savedJson(off).codex, false);
  });
});

const EXEC_HELP = "Usage: codex exec [OPTIONS]\n  -c, --config <key=value>\n      --service-tier <TIER>\n          Request a service tier\n      --json\n";
const RESUME_HELP = "Usage: codex exec resume [OPTIONS]\n  -c, --config <key=value>\n      --effort <LEVEL>\n      --json\n";
describe("REQ-L4: what this codex.exe can do", () => {
  let n = 0;
  const bin = () => { const f = path.join(root, `codex-${++n}.exe`); fs.writeFileSync(f, "x"); return f; };
  const exec = (a, b) => { const f = async (_file, args) => { f.calls.push(args.join(" ")); const v = args.includes("resume") ? b : a; if (v instanceof Error) throw v; return typeof v === "string" ? { ok: true, stdout: v, stderr: "" } : v; }; f.calls = []; return f; };
  const ask = (a, b, file = bin()) => discovery.probeCodexServiceTier(file, { execImpl: exec(a, b) });
  test("yes only when both commands confirm it", async () => {
    assert.equal(await ask(EXEC_HELP, RESUME_HELP), true);
    assert.equal(await ask(EXEC_HELP.replace("--service-tier", "--service-tiers-list"), RESUME_HELP), false);
    assert.equal(await ask(EXEC_HELP.replace(/ {6}--service-tier.*\n/, ""), RESUME_HELP), false);
    assert.equal(await ask(EXEC_HELP.replace("      --service-tier <TIER>\n", "      --other\n          see --service-tier\n"), RESUME_HELP), false, "a word in a sentence is no option");
    assert.equal(await ask(EXEC_HELP, RESUME_HELP.replace(/ {2}-c, --config.*\n/, "")), false);
  });
  test("a failed or odd answer is unknown, never a yes, and is asked again", async () => {
    const cut = { ok: false, stdout: EXEC_HELP, stderr: "", error: "timeout" };
    for (const [a, b] of [[new Error("x"), RESUME_HELP], [EXEC_HELP, new Error("x")], ["", RESUME_HELP], [EXEC_HELP, "hello"], [cut, RESUME_HELP], [EXEC_HELP, { ...cut, stdout: RESUME_HELP }], ["  --service-tier <TIER>\n", RESUME_HELP]]) {
      const f = bin(); assert.equal(await ask(a, b, f), null, JSON.stringify([a, b])); assert.equal(await ask(EXEC_HELP, RESUME_HELP, f), true, "asked again");
    }
    assert.equal(await discovery.probeCodexServiceTier(""), null);
  });
  test("asked once per build, and the resume help is shared with the effort check", async () => {
    const f = bin(); const e = exec(EXEC_HELP, RESUME_HELP);
    assert.equal(await discovery.probeCodexEffortFlag(f, { execImpl: e }), true); assert.equal(await discovery.probeCodexServiceTier(f, { execImpl: e }), true); assert.equal(await discovery.probeCodexServiceTier(f, { execImpl: e }), true);
    assert.deepEqual(e.calls, ["exec resume --help", "exec --help"]);
    fs.utimesSync(f, new Date(1e12), new Date(1e12)); await discovery.probeCodexServiceTier(f, { execImpl: e }); assert.equal(e.calls.length, 4, "an update is a new build");
  });
  test("a scan puts the answer on the Codex seat only", async () => {
    const scan = async (a, b) => (await discovery.discoverAll({ overrides: { codex: bin() }, env: {}, home: tmp("scan"), skipPath: true, skipLocal: true, codexExec: exec(a, b), extraExec: async () => ({ ok: false }) })).providers;
    const yes = await scan(EXEC_HELP, RESUME_HELP); assert.equal(yes.codex.codexServiceTier, true); assert.deepEqual(Object.values(yes).filter((p) => "codexServiceTier" in p).map((p) => p.id), ["codex"]);
    assert.equal((await scan(RESUME_HELP, RESUME_HELP)).codex.codexServiceTier, false); assert.equal((await scan(new Error("x"), RESUME_HELP)).codex.codexServiceTier, null);
  });
  test("the model list shows speed only for a proven build and the exact model", async () => {
    const list = async (codexServiceTier) => (await refresh({ codexCachePath: cacheFile(), discover: discover(providers({ codex: { codexServiceTier } })) }));
    const r = await list(true); const at = (model) => findCatalogModel(r.catalog, { providerId: "codex", model });
    assert.deepEqual([at("gpt-6.3-astra").speedTiers, at("gpt-6.3-astra").speedup], [["fast"], 2]); assert.deepEqual([at("gpt-6.1-terra").speedTiers, at("gpt-6.1-terra").speedup], [["fast"], 1.5]);
    for (const m of ["gpt-6-plain", "gpt-5.4", "o4-mini"]) assert.equal("speedTiers" in at(m) || "speedup" in at(m), false, m);
    assert.deepEqual(seatModelEntry(r.providers.codex, "gpt-6.2-sol").speedTiers, ["fast"]);
    for (const v of [false, null, undefined, "true", 1]) assert.doesNotMatch(JSON.stringify((await list(v)).catalog), /speed/i, String(v));
  });
});

describe("REQ-L5: the command line", () => {
  const tiers = (a) => a.flatMap((x, i) => (a[i - 1] === "-c" && /^service_tier=/.test(x) ? [x] : []));
  const seat = (o = {}) => ({ id: "codex", runner: "codex", binPath: "codex", codexServiceTier: true, codexSpeedModels: { "gpt-6.3-astra": { speedTiers: ["fast"], speedup: 2 }, "gpt-6.2-astra": { speedTiers: [], speedup: null } }, ...o });
  const inv = (provider, o = {}) => runners.buildRunInvocation({ provider, fullPrompt: "p", model: "gpt-6.3-astra", readOnly: true, tmpDir: tmp("inv"), ...o }).args;
  test("a proven build always hears fast or default, new and resumed alike", () => {
    assert.deepEqual([...runners.SERVICE_TIERS], ["fast"]); assert.ok(Object.isFrozen(runners.SERVICE_TIERS));
    for (const resume of [null, "thread-1"]) for (const [serviceTier, want] of [["fast", "fast"], [null, "default"], [undefined, "default"], ["warp", "default"], ["default", "default"], [true, "default"]]) {
      const a = runners.buildCodexArgs({ model: "gpt-6.3-astra", resume, serviceTier, serviceTierSupported: true }); assert.deepEqual(tiers(a), [`service_tier="${want}"`], `${resume} ${serviceTier}`); assert.ok(!a.some((x) => String(x).startsWith("--service-tier")));
    }
  });
  test("any other build gets exactly the arguments of v1.3.1", () => {
    for (const resume of [null, "thread-1"]) for (const serviceTierSupported of [false, null, undefined, "true", 1]) for (const serviceTier of ["fast", null]) {
      const tail = resume ? ["-c", 'sandbox_mode="read-only"', "-"] : ["-s", "read-only", "-C", "x", "-"];
      assert.deepEqual(runners.buildCodexArgs({ model: "gpt-6.3-astra", effort: "high", readOnly: true, resume, cwd: "x", serviceTier, serviceTierSupported }), ["exec", ...(resume ? ["resume", resume] : []), "-c", 'web_search="disabled"', "--json", "--skip-git-repo-check", "-m", "gpt-6.3-astra", "--effort", "high", ...tail]);
    }
  });
  test("sentServiceTier: the seat, the build, the wish and the exact model must all say yes", () => {
    const sent = (o) => runners.sentServiceTier(o === null ? null : seat(o), "gpt-6.3-astra", "fast");
    assert.equal(sent({}), "fast");
    for (const o of [null, { runner: "copilot" }, { runner: "claude" }, { codexServiceTier: false }, { codexServiceTier: null }, { codexServiceTier: "true" }, { codexSpeedModels: undefined }, { codexSpeedModels: {} }, { codexSpeedModels: { "gpt-6.3-astra": { speedTiers: "fast" } } }]) assert.equal(sent(o), null, JSON.stringify(o));
    for (const m of ["gpt-6.2-astra", "gpt-7-astra", "GPT-6.3-ASTRA", "gpt-6.3-astra ", "constructor", "__proto__", "", null, undefined]) assert.equal(runners.sentServiceTier(seat(), m, "fast"), null, String(m));
    for (const w of [null, undefined, "default", "flex", "FAST", true]) assert.equal(runners.sentServiceTier(seat(), "gpt-6.3-astra", w), null, String(w));
  });
  test("a run asks for what its own model can do", () => {
    for (const resume of [null, "thread-1"]) {
      assert.deepEqual(tiers(inv(seat(), { resume, serviceTier: "fast" })), ['service_tier="fast"']); assert.deepEqual(tiers(inv(seat(), { resume })), ['service_tier="default"']);
      assert.deepEqual(tiers(inv(seat(), { resume, serviceTier: "fast", model: "gpt-6.2-astra" })), ['service_tier="default"']); assert.deepEqual(tiers(inv(seat({ codexServiceTier: null }), { resume, serviceTier: "fast" })), []);
    }
    const a = inv(seat(), { model: "", serviceTier: "fast" }); assert.equal(a[a.indexOf("-m") + 1], "gpt-6.3-astra"); assert.deepEqual(tiers(a), ['service_tier="fast"'], "the model that really runs decides");
  });
  test("no other tool is ever told about it", () => {
    for (const p of [{ runner: "claude" }, { runner: "agy" }, { runner: "qwen" }, { runner: "copilot" }, { runner: "generic", cli: "aider" }, { runner: "generic", cli: "opencode" }, { runner: "extra", cli: "cursor" }]) {
      const o = { model: "gpt-6.3-astra" }; const provider = seat({ id: p.runner, ...p });
      assert.deepEqual(inv(provider, { ...o, serviceTier: "fast" }), inv(provider, o), p.runner); assert.doesNotMatch(inv(provider, { ...o, serviceTier: "fast" }).join(" "), /service.tier/i);
    }
  });
  test("startRun hands the wish to the real command line", async () => {
    const dir = tmp("run"); const js = path.join(dir, "codex.js"); const win = process.platform === "win32"; const binPath = win ? path.join(dir, "codex.cmd") : js;
    if (win) fs.writeFileSync(binPath, '@node "%~dp0\\codex.js" %*\r\n');
    fs.writeFileSync(js, "#!/usr/bin/env node\nprocess.stdin.resume(); process.stdin.on('end', () => { console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: process.argv.slice(2).filter((x) => x.startsWith('service_tier')).join() } })); });", { mode: 0o755 });
    const go = async (o) => (await runners.startRun({ provider: seat({ binPath, model: "gpt-6.3-astra" }), prompt: "hi", cwd: root, readOnly: true, maxRunMs: 20_000, ...o }).promise).text;
    assert.match(await go({ serviceTier: "fast" }), /^service_tier="fast"$/); assert.match(await go({}), /^service_tier="default"$/);
  });
});

// ==== Wave 3A: saving the wish (REQ-13), refusing a wrong one (REQ-14), and the card of Queen Bee (REQ-15) ====
const ASTRA = "gpt-6.3-astra";
const OPUS = { providerId: "claude", model: "claude-opus-5-6", effort: "high" };
const CODEX = { providerId: "codex", model: ASTRA, effort: "high" };
const FAST = { ...CODEX, serviceTier: "fast" };
/** Every value that is neither "fast" nor "off". */
const WRONG = ["warp", "default", "FAST", "", false, true, 1, {}, ["fast"]];
const bad400 = (re) => (e) => { assert.equal(e.status, 400, e.message); assert.match(e.message, re); return true; };
const openStore = (dataDir, storage = "json") => new stores.StateStore({ dataDir, swarmStatePath: path.join(dataDir, "swarm.json"), storage });
const withState = (settings, threads = []) => { const d = tmp("state"); fs.writeFileSync(path.join(d, "state.json"), JSON.stringify({ importSchema: 99, settings, threads, messages: {} })); return openStore(d); };

describe("REQ-13: the wish is saved only when it is on", () => {
  test("savedServiceTier: fast on Codex, or nothing at all", () => {
    assert.deepEqual(discovery.savedServiceTier("fast", "codex"), { serviceTier: "fast" });
    for (const off of [null, undefined]) for (const strict of [true, false]) for (const id of ["codex", "claude"]) assert.deepEqual(discovery.savedServiceTier(off, id, { strict }), {});
    for (const w of WRONG) { assert.deepEqual(discovery.savedServiceTier(w, "codex"), {}); assert.throws(() => discovery.savedServiceTier(w, "codex", { strict: true }), bad400(/Lightning can only be "fast" \(on\) or null \(off\)/)); }
    for (const id of ["claude", "copilot", "codex:two", "local", "", undefined]) { assert.deepEqual(discovery.savedServiceTier("fast", id), {}); assert.throws(() => discovery.savedServiceTier("fast", id, { strict: true }), bad400(/only works with Codex/)); }
  });
  test("data of v1.3.1 loads exactly as it was", () => {
    const taskModels = { queen: OPUS, scout: { ...CODEX, effort: "low" }, coordinator: { providerId: "codex", model: "", effort: null } }; const dm = { ...CODEX, label: "Astra" };
    const presets = council.defaultCouncil();
    const s = withState({ taskModels, council: presets, modelPins: { codex: ASTRA } }, [{ id: "thr_1", title: "t", directModel: dm, createdAt: 1, updatedAt: 1 }]);
    assert.equal(JSON.stringify(s.state.settings.taskModels), JSON.stringify(stores.normalizeTaskModels(taskModels))); assert.deepEqual(s.state.settings.taskModels, taskModels);
    assert.equal(JSON.stringify(s.getThread("thr_1").directModel), JSON.stringify({ providerId: "codex", model: ASTRA, label: "Astra", effort: "high" }));
    assert.equal(JSON.stringify(s.state.settings.council), JSON.stringify(presets)); assert.equal(s.state.settings.councilSeatsUserEdited, false); assert.equal(council.isCustomCouncil(s.state.settings.council), false);
    assert.deepEqual(s.state.settings.modelPins, { codex: ASTRA }); assert.deepEqual(s.state.settings.workerServiceTiers, {});
    assert.doesNotMatch(JSON.stringify([s.state.settings.taskModels, s.state.settings.council, s.state.threads]), /serviceTier/);
  });
  test("slots, chat pick, bee switch and council survive a restart; null and a slot without it both mean off", () => {
    for (const storage of ["sqlite", "json"]) {
      const d = tmp("keep"); let s = openStore(d, storage); const th = s.addThread({ title: "t" });
      const c = council.defaultCouncil(); c.presets.hc.seats[0].serviceTier = "fast";
      s.updateSettings({ taskModels: { queen: FAST, scout: FAST }, workerServiceTiers: { codex: "fast" }, council: c }); s.patchThread(th.id, { directModel: FAST }); s.updateSettings({ taskModels: { coordinator: OPUS } });
      s.close?.(); s = openStore(d, storage); const set = s.state.settings;
      assert.deepEqual([set.taskModels.queen, set.taskModels.scout, set.taskModels.coordinator], [FAST, FAST, OPUS], storage); assert.deepEqual(set.workerServiceTiers, { codex: "fast" }); assert.deepEqual(s.getThread(th.id).directModel, { ...FAST, label: ASTRA });
      assert.equal(set.council.presets.hc.seats[0].serviceTier, "fast"); assert.equal(set.councilSeatsUserEdited, true); assert.equal(JSON.stringify(set.council).match(/serviceTier/g).length, 1);
      assert.deepEqual(s.forkThread(th.id).directModel, { ...FAST, label: ASTRA }, "a fork keeps it");
      s.updateSettings({ taskModels: { queen: { ...FAST, serviceTier: null }, scout: CODEX }, workerServiceTiers: { codex: null }, council: council.defaultCouncil() }); s.patchThread(th.id, { directModel: { ...FAST, serviceTier: null } });
      assert.doesNotMatch(JSON.stringify([s.state.settings.taskModels, s.state.settings.council, s.getThread(th.id).directModel]), /serviceTier/); assert.deepEqual(s.state.settings.workerServiceTiers, {}); assert.equal(s.state.settings.councilSeatsUserEdited, false); s.close?.();
    }
  });
  test("the council seat that sits has it, and the model list of the councils says who can", async () => {
    const c = council.defaultCouncil(); c.presets.fac.seats[0].serviceTier = "fast"; const seats = council.resolveCouncil({ kind: "fac", council: c }).seats;
    assert.deepEqual(seats.map((x) => x.serviceTier), ["fast", undefined, undefined, undefined]); assert.equal(seats.filter((x) => "serviceTier" in x).length, 1);
    const r = await refresh({ codexCachePath: cacheFile(), discover: discover(providers({ codex: { codexServiceTier: true } })) }); const all = council.councilModels(r.providers).flatMap((g) => g.models); const at = (m) => all.find((x) => x.provider === "codex" && x.model === m);
    assert.deepEqual([at(ASTRA).speedTiers, at(ASTRA).speedup], [["fast"], 2]); assert.deepEqual([at("gpt-6.1-terra").speedTiers, at("gpt-6.1-terra").speedup], [["fast"], 1.5]);
    assert.ok(all.filter((m) => m.provider !== "codex" || m.model === "gpt-6-plain").every((m) => !("speedTiers" in m) && !("speedup" in m)));
  });
});

describe("REQ-14: a damaged wish costs nothing on load, and a wrong one is refused on save", () => {
  test("loading drops the wish and keeps the user's model", () => {
    for (const w of WRONG) {
      const c = council.defaultCouncil(); c.presets.hc.seats[0].serviceTier = w; c.presets.hc.seats[1].serviceTier = "fast";
      const s = withState({ taskModels: { queen: { ...CODEX, serviceTier: w }, scout: { ...OPUS, serviceTier: "fast" } }, workerServiceTiers: { codex: w, claude: "fast" }, council: c }, [{ id: "thr_1", title: "t", directModel: { ...CODEX, label: "A", serviceTier: w }, createdAt: 1, updatedAt: 1 }]);
      assert.deepEqual([s.state.settings.taskModels.queen, s.state.settings.taskModels.scout], [CODEX, OPUS], JSON.stringify(w)); assert.deepEqual(s.getThread("thr_1").directModel, { ...CODEX, label: "A" });
      assert.deepEqual(s.state.settings.workerServiceTiers, {}); assert.equal(JSON.stringify(s.state.settings.council), JSON.stringify(council.defaultCouncil())); assert.equal(s.state.settings.councilSeatsUserEdited, false);
    }
    for (const v of ["fast", ["codex"], 7, null]) assert.deepEqual(withState({ workerServiceTiers: v }).state.settings.workerServiceTiers, {});
  });
  test("a save with a wrong wish is a 400 and changes nothing", () => {
    const s = withState({ taskModels: { queen: FAST } }); const th = s.addThread({ title: "t" }); s.patchThread(th.id, { directModel: FAST }); const was = JSON.stringify([s.state.settings, s.getThread(th.id).directModel]);
    const refused = (patch, re) => assert.throws(() => s.updateSettings(patch), bad400(re));
    const seats = (i, v) => { const c = council.defaultCouncil(); c.presets.hc.seats[i].serviceTier = v; return { council: c }; };
    for (const w of WRONG) { refused({ taskModels: { queen: { ...CODEX, serviceTier: w } } }, /taskModels\.queen.*Lightning can only be/); refused({ workerServiceTiers: { codex: w } }, /workerServiceTiers\.codex.*Lightning can only be/); refused(seats(0, w), /High Council.*Lightning can only be/); assert.throws(() => s.patchThread(th.id, { directModel: { ...CODEX, serviceTier: w } }), bad400(/Lightning can only be/)); }
    refused({ taskModels: { scout: { ...OPUS, serviceTier: "fast" } } }, /only works with Codex/); refused({ workerServiceTiers: { claude: "fast" } }, /only works with Codex/); refused({ workerServiceTiers: { claude: null } }, /only works with Codex/); refused(seats(2, "fast"), /High Council.*only works with Codex/);
    for (const v of ["fast", ["fast"], 1]) refused({ workerServiceTiers: v }, /workerServiceTiers must be/);
    assert.throws(() => s.patchThread(th.id, { directModel: { ...OPUS, serviceTier: "fast" } }), bad400(/only works with Codex/));
    assert.equal(JSON.stringify([s.state.settings, s.getThread(th.id).directModel]), was);
  });
  test("a chat pick is checked against the live list", async () => {
    const list = async (codexServiceTier) => (await refresh({ codexCachePath: cacheFile(), discover: discover(providers({ codex: { codexServiceTier } })) })).catalog; const yes = await list(true); const pick = (o, c = yes) => discovery.canonicalDirectModel({ providerId: "codex", model: ASTRA, effort: "high", ...o }, c);
    assert.equal(pick({ serviceTier: "fast" }).serviceTier, "fast"); for (const off of [null, undefined]) assert.equal("serviceTier" in pick({ serviceTier: off }), false);
    for (const w of WRONG) assert.throws(() => pick({ serviceTier: w }), bad400(/Lightning can only be/));
    assert.throws(() => pick({ serviceTier: "fast", model: "gpt-6-plain", effort: "medium" }), bad400(/has no Lightning/)); assert.throws(() => pick({ ...OPUS, serviceTier: "fast" }), bad400(/only works with Codex/));
    for (const v of [false, null]) { const c = await list(v); assert.throws(() => pick({ serviceTier: "fast" }, c), bad400(/has no Lightning/)); assert.equal(pick({}, c).model, ASTRA); }
  });
  test("while the speed data is not here, an effort change keeps Lightning of the same pin, and nothing new gets it", () => {
    const blind = buildModelCatalog(providers()); const pick = (o, current) => discovery.canonicalDirectModel({ ...FAST, ...o }, blind, { current }); assert.equal("speedTiers" in findCatalogModel(blind, CODEX), false);
    assert.deepEqual(pick({ effort: "low" }, FAST), { ...FAST, effort: "low", label: findCatalogModel(blind, CODEX).label });
    for (const current of [null, undefined, CODEX, { ...FAST, model: "gpt-6.2-astra" }, { ...FAST, providerId: "copilot" }, { ...FAST, serviceTier: "warp" }]) assert.throws(() => pick({}, current), bad400(/has no Lightning/), JSON.stringify(current));
    assert.throws(() => pick({ model: "gpt-6.2-astra" }, FAST), bad400(/has no Lightning/), "another model"); assert.equal("serviceTier" in pick({ serviceTier: null }, FAST), false, "off is always possible");
  });
  test("the same over the real route", async () => {
    const app = await serve({ dataDir: tmp("blind"), codexCachePath: null });
    try {
      const id = app.store.addThread({ title: "t" }).id; const patch = async (directModel) => { const r = await fetch(`${app.url}/api/threads/${id}`, { method: "PATCH", headers: { "x-royalswarm-token": app.accessToken, "content-type": "application/json" }, body: JSON.stringify({ directModel }) }); return [r.status, (await r.json()).directModel?.serviceTier]; };
      assert.deepEqual(await patch(FAST), [400, undefined], "turning it on needs the list"); app.store.patchThread(id, { directModel: FAST });
      assert.deepEqual(await patch({ ...FAST, effort: "low" }), [200, "fast"]); assert.deepEqual([app.store.getThread(id).directModel.effort, app.store.getThread(id).directModel.serviceTier], ["low", "fast"]); assert.deepEqual(await patch({ ...FAST, model: "gpt-6.2-astra" }), [400, undefined]);
    } finally { await app.close(); }
  });
  test("over the real routes: 200 with it, 400 with a plain sentence without", async () => {
    const dataDir = tmp("http"); await refresh({ dataDir, codexCachePath: cacheFile() }); const app = await serve({ dataDir, codexCachePath: cacheFile() });
    try {
      const call = async (method, url, body) => { const r = await fetch(app.url + url, { method, headers: { "x-royalswarm-token": app.accessToken, "content-type": "application/json" }, body: JSON.stringify(body) }); return [r.status, await r.json()]; };
      const [, made] = await call("POST", "/api/threads", { title: "t" }); const id = made.id || made.thread?.id; const at = `/api/threads/${id}`;
      const [ok, th] = await call("PATCH", at, { directModel: FAST }); assert.equal(ok, 200, JSON.stringify(th)); assert.equal(th.directModel.serviceTier, "fast");
      for (const [directModel, re] of [[{ ...CODEX, serviceTier: "warp" }, /Lightning can only be/], [{ ...OPUS, serviceTier: "fast" }, /only works with Codex/], [{ ...CODEX, model: "gpt-6-plain", effort: "medium", serviceTier: "fast" }, /has no Lightning/]]) { const [status, body] = await call("PATCH", at, { directModel }); assert.equal(status, 400); assert.match(body.error, re); }
      const [off, plain] = await call("PATCH", at, { directModel: { ...FAST, serviceTier: null } }); assert.equal(off, 200); assert.equal("serviceTier" in plain.directModel, false);
      const [s1, set] = await call("PATCH", "/api/settings", { taskModels: { queen: FAST }, workerServiceTiers: { codex: "fast" } }); assert.equal(s1, 200, JSON.stringify(set)); assert.deepEqual([set.taskModels.queen, set.workerServiceTiers], [FAST, { codex: "fast" }]);
      for (const patch of [{ taskModels: { queen: { ...OPUS, serviceTier: "fast" } } }, { workerServiceTiers: { claude: "fast" } }]) { const [status, body] = await call("PATCH", "/api/settings", patch); assert.equal(status, 400); assert.match(body.error, /only works with Codex/); }
    } finally { await app.close(); }
  });
  test("departments: a Lead keeps it through edit, restart and split, and a wrong one is refused", async () => {
    const h = await makeHive({ run: script() }); const id = h.ids.UI; const lead = (x = id) => h.studio.summary(h.pid).departments.find((d) => d.id === x).leadSlot;
    assert.deepEqual(h.studio.updateDept(id, { leadSlot: FAST }).leadSlot, FAST); h.studio.updateDept(id, { scope: "Screens", owns: ["ui", "art"] }); assert.deepEqual(lead(), FAST); await h.restart(); assert.deepEqual(lead(), FAST);
    const split = h.rows().splitDepartment(id, { name: "Art", paths: ["art"] }); assert.equal(split.ok, true, split.error); assert.deepEqual(split.department.modelPin, FAST);
    const made = (leadSlot, name) => h.studio.createDept({ projectId: h.pid, name, owns: [name.toLowerCase()], leadSlot }); assert.deepEqual(made(FAST, "Audio").leadSlot, FAST);
    const n = h.studio.summary(h.pid).departments.length;
    for (const [slot, re] of [...WRONG.map((w) => [{ ...CODEX, serviceTier: w }, /Lightning can only be/]), [{ ...OPUS, serviceTier: "fast" }, /only works with Codex/], ["codex", /must be null or/], [[FAST], /must be null or/]]) { assert.throws(() => h.studio.updateDept(id, { leadSlot: slot }), bad400(re)); assert.throws(() => made(slot, "Nope"), bad400(re)); }
    assert.deepEqual(lead(), FAST); assert.equal(h.studio.summary(h.pid).departments.length, n);
    assert.deepEqual(h.studio.updateDept(id, { leadSlot: { ...FAST, serviceTier: null } }).leadSlot, CODEX); assert.deepEqual(h.studio.updateDept(id, { leadSlot: { providerId: "local", model: "", effort: "" } }).leadSlot, { providerId: "local", model: "", effort: "" }, "the rest of a pin is kept as it came"); assert.equal(h.studio.updateDept(id, { leadSlot: null }).leadSlot, null);
    h.rows().updateDepartment(id, { modelPin: { ...CODEX, serviceTier: "warp" } }); assert.deepEqual(h.rows().getDepartment(id).modelPin, CODEX); assert.deepEqual(lead(), CODEX, "a damaged row keeps its model");
    h.rows().updateDepartment(id, { modelPin: { ...OPUS, serviceTier: "fast" } }); assert.deepEqual(lead(), OPUS);
  });
});

describe("cliSessionTiers: what a Codex session was started with", () => {
  const make = (storage = "json") => { const d = tmp("sess"); const s = openStore(d, storage); return { d, s, id: s.addThread({ title: "t" }).id }; };
  test("the start decides, a resume never changes it, and a new session starts over", () => {
    const { s, id } = make(); const put = (sid, tier, key = "codex") => s.setCliSession(id, key, sid, ASTRA, tier); const at = (key = "codex") => s.cliSessionTierFor(id, key);
    assert.equal(at(), null); put("sess-aaaa-1", "fast"); assert.equal(at(), "fast"); assert.deepEqual(s.getThread(id).cliSessionTiers, { codex: "fast" }); put("sess-aaaa-1", null); assert.equal(at(), "fast", "Codex ignores a new tier on resume");
    put("sess-bbbb-2", null); assert.equal(at(), null); assert.deepEqual(s.getThread(id).cliSessionTiers, {}, "unknown is not written down"); put("sess-bbbb-2", "fast"); assert.equal(at(), null);
    put("sess-bbbb-3", "default"); assert.equal(at(), "default"); assert.deepEqual(s.getThread(id).cliSessionTiers, { codex: "default" }); put("sess-bbbb-3", "fast"); assert.equal(at(), "default"); put("sess-bbbb-4"); assert.equal(at(), null);
    put("sess-cccc-3", "fast", "direct:codex"); assert.deepEqual([at(), at("direct:codex")], [null, "fast"]); assert.equal(s.cliSessionModelFor(id, "direct:codex"), ASTRA);
    for (const [key, tier] of [["claude", "fast"], ["codex", "warp"], ["codex", true]]) { put(`sess-${key}-${tier}`, tier, key); assert.equal(at(key), null); }
    put("sess-dddd-4", "fast"); put(null); assert.equal(at(), null); assert.equal("codex" in s.getThread(id).cliSessionTiers, false); assert.equal(s.cliSessionTierFor("thr_none", "codex"), null); assert.equal(at("nope"), null);
  });
  test("a tier without its session counts for nothing, and a damaged map is no tier", () => {
    const { s, id } = make(); s.setCliSession(id, "codex", "sess-aaaa-1", ASTRA, "fast"); s.updateThread(id, { cliSessions: {} }); assert.equal(s.cliSessionTierFor(id, "codex"), null);
    s.setCliSession(id, "codex", "sess-aaaa-1", ASTRA); assert.equal(s.cliSessionTierFor(id, "codex"), null, "the old tier is not taken over");
    for (const bad of ["fast", null, 7, { codex: "warp" }]) { s.updateThread(id, { cliSessionTiers: bad }); assert.equal(s.cliSessionTierFor(id, "codex"), null); } s.setCliSession(id, "codex", "sess-bbbb-2", ASTRA, "fast"); assert.deepEqual(s.getThread(id).cliSessionTiers, { codex: "fast" });
  });
  test("loading keeps only Codex sessions and the two known speeds", () => {
    const load = (cliSessionTiers) => { const s = withState({}, [{ id: "thr_1", title: "t", createdAt: 1, updatedAt: 1, cliSessions: { codex: "sess-aaaa-1", "direct:codex": "sess-bbbb-2", claude: "sess-cccc-3" }, ...(cliSessionTiers === undefined ? {} : { cliSessionTiers }) }]); return s.getThread("thr_1").cliSessionTiers; };
    assert.deepEqual(load({ codex: "fast", "direct:codex": "default" }), { codex: "fast", "direct:codex": "default" }); assert.deepEqual(load({ codex: "warp", "direct:codex": true, claude: "fast", other: "default" }), {});
    for (const bad of [null, "fast", 7, ["fast"]]) assert.deepEqual(load(bad), {}); assert.equal(load(undefined), undefined, "an older chat gets no new field");
  });
  test("clearCliSessions drops it too, a failed save puts it back, and a restart keeps it", () => {
    const { d, s, id } = make("sqlite"); s.setCliSession(id, "codex", "sess-aaaa-1", ASTRA, "fast"); s.close(); const s2 = openStore(d, "sqlite"); assert.equal(s2.cliSessionTierFor(id, "codex"), "fast");
    const before = structuredClone(s2.getThread(id)); const save = s2.saveRows; s2.saveRows = () => { throw new Error("disk full"); }; assert.throws(() => s2.clearCliSessions(id), /disk full/); s2.saveRows = save; assert.deepEqual(s2.getThread(id), before); assert.equal(s2.cliSessionTierFor(id, "codex"), "fast");
    assert.equal(s2.clearCliSessions(id), true); assert.deepEqual(s2.getThread(id).cliSessionTiers, {}); assert.equal(s2.clearCliSessions(id), false);
    s2.updateThread(id, { cliSessionTiers: { codex: "fast" } }); assert.equal(s2.clearCliSessions(id), true, "a leftover tier alone is cleared as well"); s2.close();
  });
});

describe("REQ-15: Queen Bee's card for a model slot", () => {
  const rig = async ({ proven = true, queen = CODEX, catalog = null, providersOf = null } = {}) => {
    const r = await refresh({ codexCachePath: cacheFile(), discover: discover(providers({ codex: { codexServiceTier: proven, model: ASTRA } })) }); const s = openStore(tmp("act")); s.updateSettings({ taskModels: { queen } }); const th = s.addThread({ title: "t" });
    const live = { catalog: catalog || r.catalog }; const act = actions.createAppActions({ store: s, apply: { settings: (x) => s.updateSettings(x) }, catalog: () => live.catalog, providers: () => (providersOf ? providersOf() : r.providers) });
    const slot = () => s.state.settings.taskModels.queen; const last = () => s.getMessages(th.id).at(-1);
    const offer = (value) => { act.offer(th.id, [{ action: "model_slot", target: "queen", value }]); return structuredClone(last()); };
    const click = (m, decision = "apply") => act.respond({ threadId: th.id, messageId: m.id, actionId: m.meta.appAction.actionId, decision });
    return { s, slot, offer, click, live, view: (m) => s.getMessages(th.id).find((x) => x.id === m.id).meta.appAction, close: () => act.close() };
  };
  test("the words of the user find it, and the Queen is told how", () => {
    for (const t of ["turn on Lightning", "switch lightning mode off", "set the service tier"]) assert.ok(actions.matchAppActions(t).some((e) => e.id === "model_slot"), t);
    const e = actions.appActionEntry("model_slot"); assert.match(e.hint, /serviceTier/); assert.ok(e.hint.length <= 220, "the hint is cut at 220"); assert.deepEqual(actions.uncoveredSettings(stores.freshSettings()), []);
  });
  test("on: the card says Lightning and the cost, one click saves it, Undo brings back exactly what was", async () => {
    const h = await rig(); const was = JSON.stringify(h.slot()); const m = h.offer({ serviceTier: "fast" }); const v = m.meta.appAction;
    assert.match(v.after, /Lightning/); assert.doesNotMatch(v.before, /Lightning/); assert.match(v.effect, /Uses more Codex quota/); assert.equal(JSON.stringify(h.slot()), was, "offering changes nothing");
    const r = await h.click(m); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(h.slot(), FAST); assert.match(h.view(m).receipt, /Lightning/); assert.equal((await h.click(m, "undo")).status, 200); assert.equal(JSON.stringify(h.slot()), was); h.close();
  });
  test("off: null clears it in one click, and Undo turns it on again", async () => {
    const h = await rig({ queen: FAST }); const m = h.offer({ serviceTier: null }); assert.match(m.meta.appAction.before, /Lightning/); assert.doesNotMatch(m.meta.appAction.after, /Lightning/); assert.doesNotMatch(m.meta.appAction.effect, /more Codex quota/);
    const r = await h.click(m); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.deepEqual(h.slot(), CODEX); assert.equal("serviceTier" in h.slot(), false); assert.equal((await h.click(m, "undo")).status, 200); assert.deepEqual(h.slot(), FAST); h.close();
  });
  test("a new effort or another fast model keeps it, a model without it turns it off, and Undo restores it", async () => {
    for (const [value, want] of [["medium", { ...FAST, effort: "medium" }], [{ effort: "low" }, { ...FAST, effort: "low" }], [{ model: "gpt-6.2-astra" }, { ...FAST, model: "gpt-6.2-astra" }], [{ model: "gpt-6-plain", effort: "medium" }, { ...CODEX, model: "gpt-6-plain", effort: "medium" }], [{ provider: "claude", model: "claude-opus-5-6" }, OPUS], [{ provider: "copilot", model: ASTRA }, { ...CODEX, providerId: "copilot", effort: null }]]) {
      const h = await rig({ queen: FAST }); const m = h.offer(value); const r = await h.click(m); assert.equal(r.status, 200, `${JSON.stringify(value)} ${JSON.stringify(r.body)} ${m.text}`); assert.deepEqual(h.slot(), want); assert.equal((await h.click(m, "undo")).status, 200); assert.deepEqual(h.slot(), FAST); h.close();
    }
  });
  test("a wrong value or a model that cannot is not offered", async () => {
    const h = await rig(); const refused = (value, re) => { const m = h.offer(value); assert.equal(m.meta.appAction, undefined); assert.match(m.text, re); };
    for (const w of WRONG) refused({ serviceTier: w }, /Lightning can only be/);
    refused({ model: "gpt-6-plain", effort: "medium", serviceTier: "fast" }, /no Lightning/); refused({ provider: "claude", model: "claude-opus-5-6", serviceTier: "fast" }, /only works with Codex/); assert.deepEqual(h.slot(), CODEX); h.close();
    const old = await rig({ proven: false }); const m = old.offer({ serviceTier: "fast" }); assert.match(m.text, /no Lightning/); old.close();
  });
  test("a slot on Codex's own default model is judged by that model", async () => {
    const queen = { providerId: "codex", model: "", effort: "high" }; const h = await rig({ queen }); const m = h.offer({ serviceTier: "fast" }); assert.equal((await h.click(m)).status, 200); assert.deepEqual(h.slot(), { ...queen, serviceTier: "fast" }); h.close();
    const plain = await rig({ queen, providersOf: () => ({ codex: { id: "codex", model: "gpt-6-plain" } }) }); assert.match(plain.offer({ serviceTier: "fast" }).text, /no Lightning/); plain.close();
  });
  test("before the model list is there, what is on stays on, and nothing new is turned on", async () => {
    const h = await rig({ queen: FAST, catalog: [] }); const m = h.offer({ effort: "medium" }); assert.equal((await h.click(m)).status, 200); assert.deepEqual(h.slot(), { ...FAST, effort: "medium" }); h.close();
    const off = await rig({ catalog: [] }); assert.match(off.offer({ serviceTier: "fast" }).text, /no Lightning|not ready/); off.close();
  });
  test("a listed model without speed data yet: an effort card keeps Lightning, another model drops it, and nothing new is turned on", async () => {
    const blind = buildModelCatalog(providers()); const run = async (queen, value) => { const h = await rig({ queen, catalog: blind }); const m = h.offer(value); if (!m.meta.appAction) { h.close(); return m.text; } const r = await h.click(m); assert.equal(r.status, 200, JSON.stringify(r.body)); const out = { ...h.slot() }; h.close(); return out; };
    assert.deepEqual(await run(FAST, { effort: "medium" }), { ...FAST, effort: "medium" }); assert.deepEqual(await run(FAST, { effort: "medium", serviceTier: "fast" }), { ...FAST, effort: "medium" }); assert.deepEqual(await run(FAST, { serviceTier: null }), CODEX);
    assert.deepEqual(await run(FAST, { model: "gpt-6.2-astra" }), { ...CODEX, model: "gpt-6.2-astra" }); assert.match(await run(CODEX, { serviceTier: "fast" }), /no Lightning/); assert.match(await run(FAST, { model: "gpt-6.2-astra", serviceTier: "fast" }), /no Lightning/);
  });
  test("a card whose model lost Lightning meanwhile is not applied", async () => {
    const h = await rig(); const m = h.offer({ serviceTier: "fast" }); h.live.catalog = buildModelCatalog(providers()); const r = await h.click(m); assert.equal(r.status, 409); assert.deepEqual(h.slot(), CODEX); h.close();
  });
});

// ==== Wave 3B: who really runs with Lightning (REQ-16), what a session started with (REQ-17), councils (REQ-18) ====

const SPEED = { [ASTRA]: { speedTiers: ["fast"], speedup: 2 }, "gpt-6.2-astra": { speedTiers: ["fast"], speedup: 2 }, "gpt-6-plain": { speedTiers: [], speedup: null } };
const ALL_CAPS = ["code", "fix", "test", "review", "read_heavy", "summarize", "plan"];
const cli = (id, o = {}) => ({ id, label: id, cli: id, runner: id, model: `${id}-m`, effort: "medium", tier: "flagship", quotaGroup: id, capabilities: ALL_CAPS, defaultPrio: "normal", available: true, ...o });
const SEATS = (o = {}) => ({ codex: cli("codex", { model: ASTRA, readOnlyShell: true, codexServiceTier: true, codexSpeedModels: SPEED, ...o.codex }), claude: cli("claude", { model: "claude-opus-5-6", ...o.claude }) });
const stateOf = (o = {}) => router.buildRouterState({ providers: SEATS(o.seats), telemetry: {}, priorities: o.priorities || {}, enabled: o.enabled || {}, order: o.order || ["codex", "claude"], protocol: "full_tilt", safety: {}, claudeActive: 0 });
/** An orchestrator over fake CLIs that keep sessions like the real ones: a resumed run answers with the id it was given. */
function rig({ settings = {}, answer = null, ...router0 } = {}) {
  const store = openStore(tmp("orch")); store.setProtocol("full_tilt"); store.updateSettings({ fastCoordinatorEnabled: false, ...settings }); const log = []; const cfg = { ...router0 };
  const th = store.addThread({ title: "t" }); store.updateThread(th.id, { permissionMode: "turbo" });
  const runners = { startRun(o) { log.push(o); const n = log.length; const r = answer?.(o, n); return { runId: `r${n}`, pid: 0, promise: Promise.resolve({ ok: true, text: "REPLY_TO_USER:\nFine.", steps: [], sessionId: o.resume || `sess-${String(n).padStart(4, "0")}-abcd`, ...(r || {}) }) }; }, stopRun: async () => ({ ok: true, confirmed: true }) };
  const orch = new Orchestrator({ store, runners, emit: () => {}, launchStaggerMs: 0, getRouterState: async () => stateOf(cfg) });
  return { store, orch, log, cfg, id: th.id, last: () => log.at(-1), say: async (text = "hello there") => { store.addMessage(th.id, { role: "user", text }); await orch.handleMessage(th.id, text); return log.at(-1); }, reply: () => store.getMessages(th.id).filter((m) => m.role !== "user" && m.role !== "system").at(-1), bee: () => store.state.workers.at(-1), slots: (taskModels) => store.updateSettings({ taskModels }),
    work: async (item, o = {}) => { await orch.runWorkers({ threadId: th.id, project: null, items: [{ task: "do it", taskType: "code", effort: "medium", ...item }], approved: true, ...o }); return log.at(-1); } };
}
const BEES_ON = { workerServiceTiers: { codex: "fast" } };

describe("REQ-16: a slot's Lightning belongs to exactly its own seat and model", () => {
  test("every picker hands it on for the slot itself and for nothing else", () => {
    const st = (o) => stateOf(o); const has = (p, want, why) => { assert.equal(p.ok, true, p.reason); assert.equal(p.serviceTier, want, why); assert.equal("serviceTier" in p, want !== undefined, why); };
    const q = (slot, o) => router.pickForTask("queen", st(o), { queenSlot: slot });
    for (const pick of [q, (slot, o) => router.pickCoordinator(st(o), slot), (slot, o) => router.pickScout(st(o), slot)]) {
      has(pick(FAST), "fast", "the slot"); has(pick(CODEX), undefined, "a slot without it"); has(pick({ ...FAST, model: "" }), "fast", "a slot on the seat's own default model");
      const other = pick(FAST, { priorities: { codex: "save" } }); assert.equal(other.providerId, "claude"); has(other, undefined, "another seat");
      const onto = pick({ ...OPUS, serviceTier: "fast" }, { priorities: { claude: "save" } }); assert.equal(onto.providerId, "codex"); has(onto, undefined, "a fallback that lands on Codex");
    }
    has(q(FAST, { seats: { codex: { model: "gpt-6.2-astra", blockedModels: [ASTRA] } } }), undefined, "another model took over");
  });
  test("a pinned Lead has it, an automatic one never", () => {
    const lead = (modelPin, o) => router.pickLead(stateOf(o), { dept: { id: "d", name: "Helpers", modelPin } });
    assert.equal(lead(FAST).serviceTier, "fast"); assert.equal(lead(CODEX).serviceTier, undefined); const auto = lead(null); assert.equal(auto.providerId, "codex"); assert.equal("serviceTier" in auto, false);
    const swapped = lead(FAST, { priorities: { codex: "save" } }); assert.equal(swapped.pinned, false); assert.equal("serviceTier" in swapped, false);
    const model = lead(FAST, { seats: { codex: { model: "gpt-6.2-astra", blockedModels: [ASTRA] } } }); assert.equal(model.pinned, false); assert.equal("serviceTier" in model, false, "the automatic Lead on the same seat");
  });
  test("Deep Queen: her slot decides, the bees' switch does not", async () => {
    const on = rig({ settings: { taskModels: { queen: FAST } } }); assert.equal((await on.say()).serviceTier, "fast"); assert.equal(on.reply().meta.serviceTier, "fast"); assert.equal(on.bee().serviceTier, "fast");
    const off = rig({ settings: { taskModels: { queen: CODEX }, ...BEES_ON } }); assert.equal((await off.say()).serviceTier, null); assert.equal("serviceTier" in off.reply().meta, false); assert.equal(off.bee().serviceTier, undefined);
    const away = rig({ settings: { taskModels: { queen: { ...OPUS } }, ...BEES_ON }, priorities: { claude: "save" } }); const r = await away.say(); assert.equal(r.provider.id, "codex"); assert.equal(r.serviceTier, null);
  });
  test("Fast Coordinator and Direct chat have their own", async () => {
    const c = rig({ settings: { fastCoordinatorEnabled: true, taskModels: { queen: CODEX, coordinator: FAST } } }); assert.equal((await c.say("hi")).serviceTier, "fast"); assert.equal(c.reply().meta.queenTier, "fast");
    const c2 = rig({ settings: { fastCoordinatorEnabled: true, taskModels: { queen: FAST, coordinator: CODEX }, ...BEES_ON } }); assert.equal((await c2.say("hi")).serviceTier, null);
    const d = rig({ settings: BEES_ON }); d.store.patchThread(d.id, { directModel: CODEX }); assert.equal((await d.say()).serviceTier, null); assert.equal("serviceTier" in d.reply().meta, false); d.store.patchThread(d.id, { directModel: FAST }); assert.equal((await d.say()).serviceTier, "fast"); assert.equal(d.reply().meta.serviceTier, "fast"); assert.equal(d.log.length, 2);
  });
  test("bees: only an ordinary bee on Codex follows the switch", async () => {
    const h = rig({ settings: { ...BEES_ON, taskModels: { scout: CODEX } } });
    const r = await h.work({ provider: "codex" }); assert.equal(r.serviceTier, "fast"); assert.equal(h.bee().serviceTier, "fast"); assert.equal(h.bee().role, "worker");
    assert.equal((await h.work({ provider: "claude" })).serviceTier, null); assert.equal((await h.work({ provider: "codex", model: "gpt-6-plain" })).serviceTier, null, "its model has no fast tier");
    assert.equal((await h.work({ taskType: "scout", role: "scout" })).serviceTier, null, "the Scout slot without Lightning stays off");
    assert.equal((await h.work({ provider: "codex" }, { manual: true })).serviceTier, null, "a one-shot shortcut"); const before = h.log.length; await h.say("/a do this"); assert.deepEqual(h.log.slice(before).filter((o) => o.provider.id === "codex").map((o) => o.serviceTier), [null], "typed as /a");
    h.slots({ scout: OPUS }); h.cfg.priorities = { claude: "save" }; const fb = await h.work({ taskType: "scout", role: "scout" }); assert.equal(fb.provider.id, "codex"); assert.equal(fb.serviceTier, null, "a Scout fallback");
    const off = rig({ settings: { taskModels: { scout: FAST } } }); assert.equal((await off.work({ taskType: "scout", role: "scout" })).serviceTier, "fast", "the Scout slot with it"); assert.equal((await off.work({ provider: "codex", serviceTier: "fast" })).serviceTier, null, "what Queen Bee writes in a plan is ignored");
  });
  test("a build or a model that cannot is recorded as what it is: normal speed", async () => {
    for (const codex of [{ codexServiceTier: false }, { codexServiceTier: null }, { codexSpeedModels: {} }]) { const h = rig({ settings: { taskModels: { queen: FAST }, ...BEES_ON }, seats: { codex } }); assert.equal((await h.say()).serviceTier, null); assert.equal("serviceTier" in h.reply().meta, false); assert.equal((await h.work({ provider: "codex" })).serviceTier, null); assert.equal(h.bee().serviceTier, undefined); }
  });
  test("a bee that moves to another seat loses the old mark, and every retry asks again", async () => {
    const quota = { ok: false, text: "", error: "RESOURCE_EXHAUSTED: Individual quota reached", sessionId: null }; const h = rig({ settings: BEES_ON, answer: (o) => (o.provider.id === "codex" ? quota : null) });
    await h.work({ provider: "codex" }); assert.deepEqual(h.log.map((o) => [o.provider.id, o.serviceTier]), [["codex", "fast"], ["claude", null]]); assert.equal(h.bee().serviceTier, undefined); assert.equal(h.bee().providerId, "claude");
    const t = rig({ settings: BEES_ON, answer: (_o, n) => { if (n > 1) return null; t.store.updateSettings({ workerServiceTiers: { codex: null } }); return { ok: false, text: "", stalled: true, error: "stalled: no output" }; } }); await t.work({ provider: "codex" }); assert.deepEqual(t.log.map((o) => o.serviceTier), ["fast", null], "the switch was turned off between the two tries"); assert.equal(t.bee().serviceTier, undefined);
  });
  test("every other job is off, whatever the switch says", async () => {
    const h = rig({ settings: { ...BEES_ON, taskModels: { queen: FAST, scout: FAST, coordinator: FAST } } }); const provider = SEATS().codex; const cwd = tmp("job");
    for (const role of ["lead", "climb", "buzz", "council", "reviewer", "wizard", "compact", "worker"]) { await h.orch.runJobSeat({ provider, prompt: "x", cwd, role }); assert.equal(h.last().serviceTier, null, role); assert.equal(h.bee().serviceTier, undefined, role); }
    await h.orch.runJobSeat({ provider, prompt: "x", cwd, role: "council", serviceTier: "fast" }); assert.equal(h.last().serviceTier, "fast"); assert.equal(h.bee().serviceTier, "fast");
    for (const role of ["queen", "direct", "climb"]) { await h.orch.runProvider({ provider, prompt: "x", cwd, role, workerId: `w_${role}`, threadId: h.id, task: "x", readOnly: true }); assert.equal(h.last().serviceTier, null, role); }
  });
  test("Fix grammar and the Royal-Sky planner say off themselves", async () => {
    const log = []; const fake = { startRun: (o) => { log.push(o); return { runId: "r", promise: Promise.resolve({ ok: true, text: 'press enter\ndone "ok"', steps: [] }) }; }, stopRun: async () => ({ ok: true }) }; const state = stateOf();
    await fixGrammar({ text: "helo wrld", routerState: state, runners: fake }); await planTask({ request: "press enter", window: null, badges: [], coordsOpts: { imageW: 1000, imageH: 800 }, getRouterState: async () => state, runners: fake });
    assert.equal(log.length, 2); for (const o of log) { assert.equal("serviceTier" in o, true); assert.equal(o.serviceTier, null); }
  });
});

describe("REQ-17: Codex keeps the speed a session started with, so a switch starts a new session", () => {
  test("Queen Bee: same speed goes on, both switches start fresh with the chat's history", async () => {
    const h = rig({ settings: { taskModels: { queen: FAST } } }); const at = () => h.store.cliSessionTierFor(h.id, "codex"); const shape = (o) => [o.resume || null, o.serviceTier];
    await h.say("the first secret word is walnut"); assert.deepEqual(shape(h.last()), [null, "fast"]); assert.equal(at(), "fast"); assert.deepEqual(shape(await h.say("two")), ["sess-0001-abcd", "fast"]); assert.equal(at(), "fast");
    h.slots({ queen: CODEX }); const off = await h.say("three"); assert.deepEqual(shape(off), [null, null]); assert.match(off.prompt, /walnut/); assert.equal(at(), "default"); assert.equal("serviceTier" in h.reply().meta, false); assert.deepEqual(shape(await h.say("four")), ["sess-0003-abcd", null]);
    h.slots({ queen: FAST }); const on = await h.say("five"); assert.deepEqual(shape(on), [null, "fast"]); assert.match(on.prompt, /walnut/); assert.equal(at(), "fast"); assert.deepEqual(shape(await h.say("six")), ["sess-0005-abcd", "fast"]);
  });
  test("Direct chat: the same", async () => {
    const h = rig(); const pick = (directModel) => h.store.patchThread(h.id, { directModel }); const shape = (o) => [o.resume || null, o.serviceTier]; pick(CODEX);
    await h.say("the first secret word is walnut"); assert.deepEqual(shape(await h.say("two")), ["sess-0001-abcd", null]); pick(FAST); const on = await h.say("three"); assert.deepEqual(shape(on), [null, "fast"]); assert.match(on.prompt, /walnut/); assert.equal(h.store.cliSessionTierFor(h.id, "direct:codex"), "fast");
    assert.deepEqual(shape(await h.say("four")), ["sess-0003-abcd", "fast"]); pick(CODEX); assert.deepEqual(shape(await h.say("five")), [null, null]); assert.equal(h.store.cliSessionTierFor(h.id, "direct:codex"), "default");
  });
  test("a session from before v1.4.0: a proven build starts it fresh once, any other build takes it for normal speed", async () => {
    for (const [slot, resume, seats] of [[CODEX, null], [FAST, null], ...[false, undefined].flatMap((codexServiceTier) => [[CODEX, "sess-old-0001", { codex: { codexServiceTier } }]])]) {
      const h = rig({ seats, settings: { taskModels: { queen: slot } } }); h.store.updateThread(h.id, { cliSessions: { codex: "sess-old-0001" }, cliSessionTiers: undefined }); h.store.addMessage(h.id, { role: "queen", text: "hi", meta: { providerId: "codex", queenTier: "deep" } }); assert.equal((await h.say()).resume || null, resume);
      const d = rig({ seats }); d.store.updateThread(d.id, { importedFrom: "codex", resumeSessionId: "sess-old-0001", directModel: slot }); d.store.addMessage(d.id, { role: "worker", text: "hi", meta: { imported: true } }); assert.equal((await d.say()).resume || null, resume, "an imported chat");
      if (seats) continue;
      const want = slot.serviceTier || "default"; assert.equal(h.store.cliSessionTierFor(h.id, "codex"), want); assert.equal(d.store.cliSessionTierFor(d.id, "direct:codex"), want);
      assert.equal((await h.say("again")).resume, "sess-0001-abcd", "warm from the second turn on"); assert.equal((await d.say("again")).resume, "sess-0001-abcd");
    }
  });
  test("a help text that could not be read just now ends no session the user still wants", async () => {
    for (const direct of [false, true]) {
      const h = rig({ settings: { taskModels: { queen: FAST } } }); const pick = (x) => (direct ? h.store.patchThread(h.id, { directModel: x }) : h.slots({ queen: x })); const key = direct ? "direct:codex" : "codex"; const at = () => h.store.cliSessionTierFor(h.id, key); pick(FAST);
      const blind = (on) => { h.cfg.seats = on ? { codex: { codexServiceTier: null } } : {}; }; await h.say("one"); blind(true); const o = await h.say("two");
      assert.deepEqual([o.resume, o.serviceTier, at()], ["sess-0001-abcd", null, "fast"]); assert.equal("serviceTier" in h.reply().meta, false, "nothing was sent, so nothing is claimed");
      blind(false); const back = await h.say("three"); assert.deepEqual([back.resume, back.serviceTier], ["sess-0001-abcd", "fast"]);
      blind(true); pick(CODEX); assert.equal((await h.say("four")).resume || null, null, "switched off: a fast session is not continued"); assert.equal(at(), null, "its speed is unknown");
      assert.equal((await h.say("five")).resume, "sess-0004-abcd"); blind(false); assert.equal((await h.say("six")).resume || null, null); assert.equal(at(), "default"); assert.equal((await h.say("seven")).resume, "sess-0006-abcd");
    }
  });
  test("when this PC no longer lists the model as fast, the fast session is not resumed under a false name", async () => {
    const h = rig({ settings: { taskModels: { queen: FAST } } }); await h.say("one"); h.cfg.seats = { codex: { codexSpeedModels: {} } }; const o = await h.say("two"); assert.deepEqual([o.resume || null, o.serviceTier], [null, null]); assert.equal("serviceTier" in h.reply().meta, false);
  });
  test("a resume that fails starts again at the same speed", async () => {
    const h = rig({ settings: { taskModels: { queen: FAST } }, answer: (o) => (o.resume ? { ok: false, text: "", error: "No conversation found with session ID", sessionId: null } : null) }); await h.say("one"); await h.say("two"); assert.deepEqual(h.log.map((o) => [o.resume || null, o.serviceTier]), [[null, "fast"], ["sess-0001-abcd", "fast"], [null, "fast"]]); assert.equal(h.store.cliSessionTierFor(h.id, "codex"), "fast");
  });
  test("a department's Lead: the same, and another CLI is never touched", async () => {
    const h = rig(); const directive = { id: "dir_1", text: "Do it", sha256: createHash("sha256").update("Do it").digest("hex") }; const cwd = tmp("lead");
    h.orch.runJobSeat = async (o) => { h.log.push(o); return { ok: true, text: "plan", sessionId: o.resume || `sess-${h.log.length}-lead`, ...(o.serviceTier ? { serviceTier: o.serviceTier } : {}), ...(o.provider.id === "codex" ? { sessionTier: o.serviceTier || "default" } : {}) }; };
    const run = async (slot, o = {}) => { const provider = SEATS()[slot.providerId]; await h.orch.runLead({ threadId: h.id, project: null, cwd, sessionKey: "job1", directive, buildPrompt: () => directiveBlock(directive), pick: { provider, providerId: slot.providerId, model: slot.model, effort: "high", ...(slot.serviceTier ? { serviceTier: slot.serviceTier } : {}) }, ...o }); return [h.last().resume || null, h.last().serviceTier ?? null]; };
    assert.deepEqual(await run(FAST), [null, "fast"]); assert.deepEqual(await run(FAST), ["sess-1-lead", "fast"]); assert.deepEqual(await run(CODEX), [null, null]); assert.deepEqual(await run(CODEX), ["sess-3-lead", null]); assert.deepEqual(await run(FAST), [null, "fast"]); assert.equal(h.store.cliSessionTierFor(h.id, "codex"), "fast");
    assert.deepEqual(await run(OPUS), [null, null]); assert.deepEqual(await run(OPUS), ["sess-6-lead", null]);
  });
  test("runProvider says what a session started with, and never calls default Lightning", async () => {
    const h = rig(); const go = async (seat, serviceTier) => { const r = await h.orch.runProvider({ provider: seat, prompt: "x", cwd: tmp("tier"), role: "queen", workerId: "w_t", threadId: h.id, task: "x", readOnly: true, serviceTier }); return [r.sessionTier, r.serviceTier]; };
    assert.deepEqual(await go(SEATS().codex, "fast"), ["fast", "fast"]); assert.deepEqual(await go(SEATS().codex, null), ["default", undefined]); assert.deepEqual(await go(SEATS().claude, null), [undefined, undefined]);
    for (const codexServiceTier of [null, false, undefined]) assert.deepEqual(await go(SEATS({ codex: { codexServiceTier } }).codex, "fast"), [undefined, undefined]);
  });
  test("a steered bee goes on in its own session at the speed it started with, and says so", async () => {
    const h = rig({ settings: BEES_ON }); const pick = { ok: true, providerId: "codex", provider: SEATS().codex }; const go = async (previous) => { await h.orch.runSteered({ task: "x", taskType: "code", effort: "medium" }, pick, { workerId: "w1", threadId: h.id, project: null, manual: false, heavy: false, previous, step: { kind: "interrupt", text: "go left" } }); return [h.last().resume || null, h.last().serviceTier]; };
    assert.deepEqual(await go({ sessionId: "sess-bee-0001", serviceTier: "fast" }), ["sess-bee-0001", "fast"]); assert.deepEqual(await go({ sessionId: "sess-bee-0001" }), ["sess-bee-0001", null], "it started at normal speed"); assert.equal(h.store.getWorker("w1").serviceTier, undefined); assert.deepEqual(await go({ text: "half" }), [null, "fast"], "a fresh start follows the switch");
  });
  test("the rule itself, and the context meter knows when the next turn starts fresh", async () => {
    const ok = (sessionSpeed, speed) => queenSessionCompatible({ sessionTier: "deep", tier: "deep", sessionSpeed, speed }); assert.deepEqual([ok("fast", "fast"), ok(null, null), ok(null, "default"), ok("fast", null), ok(null, "fast")], [true, true, true, false, false]); assert.equal(queenSessionCompatible({}), true);
    const on = (codexServiceTier, sessionSpeed, speed, wantedSpeed = speed) => queenSessionCompatible({ codexServiceTier, sessionSpeed, speed, wantedSpeed });
    assert.deepEqual([on(true, "fast", "fast"), on(true, "default", null), on(true, null, null), on(true, null, "fast"), on(true, "fast", null), on(true, "default", "fast")], [true, true, false, false, false, false]);
    assert.deepEqual([on(null, "fast", null, "fast"), on(null, null, null), on(null, "default", null, "fast"), on(null, "fast", null)], [true, true, true, false]); for (const old of [false, undefined]) assert.deepEqual([on(old, null, null), on(old, "default", null), on(old, "fast", null, "fast")], [true, true, false]);
    assert.equal(queenActivityMeta({ serviceTier: "fast" }).serviceTier, "fast"); for (const v of [null, undefined, "default", true]) assert.equal("serviceTier" in queenActivityMeta({ serviceTier: v }), false);
    const h = rig({ settings: { taskModels: { queen: FAST } } }); await h.say("one"); const live = () => { const t = h.store.getThread(h.id); return h.orch.hasLiveSession(t, h.orch.contextHint(h.orch.contextModelHint(t))); }; assert.equal(live(), true); h.slots({ queen: CODEX }); assert.equal(live(), false);
    const d = rig(); d.store.patchThread(d.id, { directModel: FAST }); await d.say("one"); const liveD = () => { const t = d.store.getThread(d.id); return d.orch.hasLiveSession(t, d.orch.contextHint(d.orch.contextModelHint(t))); }; assert.equal(liveD(), true); d.store.patchThread(d.id, { directModel: CODEX }); assert.equal(liveD(), false);
  });
  test("a Studio job: the pinned Lead and the bees each follow their own switch", async () => {
    const go = async ({ leadSlot, bees }) => { const h = await makeHive({ run: script(), depts: ["UI"], router: { order: ["codex", "claude"] } }); const base = h.orch.getRouterState; h.orch.getRouterState = async () => { const s = await base(); Object.assign(s.providers.codex, { codexServiceTier: true, codexSpeedModels: { [ASTRA]: SPEED[ASTRA] }, model: ASTRA }); return s; };
      h.store.updateSettings({ workerServiceTiers: { codex: bees } }); h.studio.updateDept(h.ids.UI, { leadSlot }); await h.go(); await h.finish(); const by = (k) => [...new Set(h.of(k).map((r) => `${r.provider} ${r.o.serviceTier}`))]; return { lead: [...new Set([...by("plan"), ...by("lead_review")])], bee: by("worker"), rest: h.runners.log.filter((r) => !["plan", "lead_review", "worker"].includes(r.kind)).every((r) => r.o.serviceTier === null), h }; };
    const a = await go({ leadSlot: FAST, bees: null }); assert.deepEqual([a.lead, a.bee, a.rest], [["codex fast"], ["codex null"], true]); const said = a.h.store.getMessages(a.h.rows().getDepartment(a.h.ids.UI).threadId).filter((m) => m.meta?.lead); assert.ok(said.length && said.every((m) => m.meta.serviceTier === "fast"));
    const b = await go({ leadSlot: CODEX, bees: "fast" }); assert.deepEqual([b.lead, b.bee, b.rest], [["codex null"], ["codex fast"], true]);
    const c = await go({ leadSlot: null, bees: "fast" }); assert.deepEqual([c.lead.every((x) => x.endsWith(" null")), c.bee, c.rest], [true, ["codex fast"], true], "an automatic Lead is always off");
  });
});

describe("REQ-18: councils", () => {
  const PATCH = (x) => `Done.\n\n\`\`\`council-patch\n${JSON.stringify(x)}\n\`\`\`\n`; const SAME = { decision: "Ship it", evidence: "ok", roadmap: "1. Merge", risks: "None" }; const sign = { vote: { choice: "Ship", reason: "ok" }, signoff: { status: "APPROVE", reason: "ok" } };
  const LIST = () => ({ ...SEATS({ claude: { label: "Claude CLI" } }), fable: cli("fable", { cli: "claude", runner: "claude", model: "claude-fable-5-2", quotaGroup: "claude" }), gemini: cli("gemini", { cli: "agy", runner: "agy", model: "gemini-4-neon" }) });
  const service = (kind, tier = "fast") => {
    const c = council.defaultCouncil(); const seat = c.presets[kind].seats.find((s) => s.provider === "codex"); assert.ok(seat); if (tier) seat.serviceTier = tier; const calls = []; const store = { state: { settings: { council: c, workerServiceTiers: { codex: "fast" } }, workers: [] }, getProject: (id) => (id === "p1" ? { id, path: root } : null), getThread: () => null, getProtocol: () => "normal", recordDetachedUsage() {} };
    const orch = { quotaExcluded: () => [], updateHold: null, queenSlot: () => ({ ...FAST }), runJobSeat: async (o) => { calls.push(o); return { ok: true, workerId: "w", text: /PASS A/.test(o.prompt) ? PATCH({ ...sign, sections: SAME }) : /PASS B/.test(o.prompt) ? PATCH({ ...sign, resolutions: {} }) : "answer" }; } };
    const svc = createCouncilService({ store, orch: () => orch, studio: { changed() {}, linkCouncil() {} }, queenSeat: () => ({ providerId: "codex", model: ASTRA }), routerState: async () => ({}), providersNow: LIST }); return { svc, calls, seat, run: async (o = {}) => { const r = await svc.run({ projectId: "p1", topic: "Plan it", kind, ...o }); await svc.whenDone("p1"); return svc.get(r.id); } };
  };
  test("a seat keeps it in every round and both final passes, nobody else gets it", async () => {
    const h = service("hc"); const run = await h.run(); const mine = h.calls.filter((o) => o.provider.id === "codex"); assert.equal(mine.length, 4); assert.ok(mine.every((o) => o.serviceTier === "fast"), JSON.stringify(mine.map((o) => o.serviceTier))); assert.ok(h.calls.filter((o) => o.provider.id !== "codex").every((o) => o.serviceTier === null));
    assert.deepEqual(run.result.seats.filter((s) => s.serviceTier).map((s) => s.provider), ["codex"]);
    const off = service("hc", null); await off.run(); assert.ok(off.calls.length && off.calls.every((o) => o.serviceTier === null), "the bees' switch never reaches a council");
  });
  test("the Queen's summary is no council seat, so it runs at normal speed", async () => { const h = service("fac"); await h.run(); assert.equal(h.calls.at(-1).task, "Summary of the council"); assert.equal(h.calls.at(-1).serviceTier, null); });
  test("HST-20: a yes to Queen's Royal Council ends when a seat's Lightning changes, in both directions", async () => {
    for (const [from, to] of [[null, "fast"], ["fast", null]]) {
      const h = service("qrc", from); const w = await h.svc.royalWarning({ projectId: "p1", topic: "Plan it" }); assert.equal(w.card.seats.find((s) => s.provider === "codex").serviceTier, from || undefined); if (to) h.seat.serviceTier = to; else delete h.seat.serviceTier;
      await assert.rejects(h.run({ confirmed: true, confirmToken: w.confirmToken }), (e) => e.status === 403 && e.code === "royal_not_confirmed"); assert.equal(h.calls.length, 0); const again = await h.svc.royalWarning({ projectId: "p1", topic: "Plan it" }); await h.run({ confirmed: true, confirmToken: again.confirmToken }); assert.equal(h.calls.length, 24);
    }
  });
  test("the code check with a live test: card, judges and second looks", async () => {
    const seats = [{ id: "astra", provider: "codex", model: ASTRA, label: "Astra", effort: "high", serviceTier: "fast" }, { id: "opus", provider: "claude", model: "claude-opus-5-6", label: "Opus", effort: "high" }]; const plan = { name: "FAC", short: "FAC", seats, out: [], rounds: 1, turns: 2, queenSummary: true }; const turns = []; let lane = null; const runs = [];
    const qa = createParallelQaService({ studio: {}, engine: { plan: () => plan, room: () => 100_000, saveRun: (r) => runs.push(r) }, turn: async (o) => { turns.push(o); return { ok: true, text: "{}" }; }, queenSeat: () => ({ providerId: "codex", model: ASTRA }), queenEffort: () => "high", providersNow: LIST, heavySlot: async () => {}, browserShot: {}, dataDir: tmp("qa"), recentBuilders: async () => [], liveLane: (o) => { lane = o; return { run: async () => ({ hash: "a".repeat(40), findings: [] }), close: async () => {} }; } });
    const prep = { source: { cwd: root }, frozen: { hash: "a".repeat(40), diff: "diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n+x\n", files: ["a.js"], uncommitted: 0, base: null }, builders: [], canFix: false };
    assert.deepEqual(qa.card("fac", prep, "x").seats.map((s) => s.serviceTier), ["fast", undefined]); const ac = new AbortController(); const started = qa.start({ o: { kind: "fac", topic: "x", source: "manual" }, project: { id: "p1", path: root }, threadId: null, job: null, prep, c: { ac, cwd: root }, checkPart: async () => ({ ok: false, error: "x" }) });
    await lane.seatTurn({ seat: seats[0], prompt: "p", cwd: root, task: "t" }); await lane.seatTurn({ seat: seats[1], prompt: "p", cwd: root, task: "t" }); await lane.queenTurn({ prompt: "p", cwd: root, task: "t" }); assert.deepEqual(turns.slice(0, 3).map((o) => o.serviceTier ?? null), ["fast", null, null]); ac.abort(); await started.done;
  });
});

describe("REQ-20: pictures and notes of an imported Antigravity chat open, nothing else of .gemini does", () => {
  const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpg-bytes-for-test")]); const put = (f, d = "x") => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, d); return f; };
  const home = () => { const h = fs.realpathSync.native(tmp("home")); const g = path.join(h, ".gemini"); const brain = path.join(g, "antigravity", "brain"); const conv = path.join(brain, "0b1c-conv"); put(path.join(conv, "shot.jpg"), JPG); put(path.join(conv, "plan.md"), "# Plan"); put(path.join(conv, "clip.mp4"), "mp4"); put(path.join(g, "oauth_creds.json"), "{}"); put(path.join(g, "antigravity", "config.json"), "{}"); put(path.join(g, "antigravity", "user_settings", "x.md"), "x"); put(path.join(g, "config", "x.md"), "x"); put(path.join(g, "antigravity", "brain-old", "x.md"), "x"); put(path.join(h, "private.jpg"), JPG); return { h, g, brain, conv }; };
  const status = (f, h, more = {}) => { try { localOpen.assertContainedReadableFile(f, { artifactRoots: localOpen.artifactReadableRoots({ homeDir: h }), sensitiveCheck: () => true, ...more }); return 200; } catch (e) { return e.status || e.message; } };
  test("artifactReadableRoots: one folder, or none without a home", () => {
    assert.deepEqual(localOpen.artifactReadableRoots({ homeDir: root }), [path.join(root, ".gemini", "antigravity", "brain")]); for (const v of [undefined, {}, { homeDir: "" }, { homeDir: null }]) assert.deepEqual(localOpen.artifactReadableRoots(v), []);
  });
  test("files of a chat are readable, and its neighbours stay closed", () => {
    const { h, g, conv } = home(); assert.equal(localOpen.assertContainedReadableFile(path.join(conv, "shot.jpg"), { artifactRoots: localOpen.artifactReadableRoots({ homeDir: h }) }), fs.realpathSync.native(path.join(conv, "shot.jpg"))); assert.equal(status(path.join(conv, "plan.md"), h), 200); assert.equal(status(path.join(conv, "gone.md"), h), 404);
    assert.equal(status(path.join(conv, "shot.jpg"), h, { artifactRoots: [] }), 403); assert.equal(status(conv, h), 403, "a folder");
    for (const rel of ["oauth_creds.json", "antigravity/config.json", "antigravity/user_settings/x.md", "config/x.md", "antigravity/brain-old/x.md", "antigravity/brain/../config.json", "antigravity/brain/0b1c-conv/../../../oauth_creds.json"]) assert.equal(status(`${g}/${rel}`, h), 403, rel);
  });
  test("secrets and hidden credential folders inside it stay closed", () => {
    const { h, conv } = home(); for (const rel of [".env", ".env.local", "auth.json", "credentials.json", "server.pem", "tls.key", ".git/config", ".ssh/known", ".aws/config", ".gemini/x.md"]) { put(path.join(conv, rel)); assert.equal(status(path.join(conv, rel), h), 403, rel); } put(path.join(conv, ".env.example")); assert.equal(status(path.join(conv, ".env.example"), h), 200);
  });
  test("a link out of it, a second hard link and a redirected folder are refused", () => {
    const { h, g, brain, conv } = home(); const outside = path.join(h, "outside"); put(path.join(outside, "leak.jpg"), JPG); fs.symlinkSync(outside, path.join(conv, "out"), "junction"); assert.equal(status(path.join(conv, "out", "leak.jpg"), h), 403); assert.equal(status(path.join(conv, "out", "gone.jpg"), h), 403);
    fs.symlinkSync(g, path.join(conv, "up"), "junction"); assert.equal(status(path.join(conv, "up", "oauth_creds.json"), h), 403); fs.linkSync(path.join(h, "private.jpg"), path.join(conv, "hard.jpg")); assert.equal(status(path.join(conv, "hard.jpg"), h), 403);
    for (const at of [["antigravity", "brain"], ["antigravity"], []]) { const o = home(); const dir = path.join(o.g, ...at); const away = path.join(o.h, "away"); fs.renameSync(dir, away); fs.symlinkSync(away, dir, "junction"); assert.equal(status(path.join(o.conv, "shot.jpg"), o.h), 403, `redirected: ${at.join("/") || ".gemini"}`); }
    assert.equal(status(path.join(brain, "x.md"), h, { artifactRoots: [path.join(h, "nothing")] }), 403);
  });
  test("over the real routes: preview, text and media answer 200 inside, 403 outside", async () => {
    const { h, g, conv } = home(); const app = await serve({ dataDir: tmp("http"), codexCachePath: cacheFile(), homeDir: h }); try {
      const get = async (route, f) => (await fetch(`${app.url}/api/file/${route}?path=${encodeURIComponent(f)}`, { headers: { "x-royalswarm-token": app.accessToken } })).status;
      assert.equal(await get("preview", path.join(conv, "shot.jpg")), 200); assert.equal(await get("content", path.join(conv, "plan.md")), 200); assert.equal(await get("media", path.join(conv, "clip.mp4")), 200); put(path.join(conv, "auth.json"), "{}"); put(path.join(conv, ".env"), "A=1");
      for (const f of [path.join(g, "oauth_creds.json"), path.join(g, "antigravity", "config.json"), path.join(conv, "auth.json"), path.join(conv, ".env")]) assert.equal(await get("content", f), 403, f); assert.equal(await get("preview", path.join(h, "private.jpg")), 403);
    } finally { await app.close(); }
  });
});
