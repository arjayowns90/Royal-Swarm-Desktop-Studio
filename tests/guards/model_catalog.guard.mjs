// Mechanism: Model Catalog — the v2.5.0 hot model catalog (docs/DESIGN_RULES.md MOD-01..MOD-03, MOD-05..MOD-07): one family-preserving
// seat resolver with numeric revision tuples, one writer of models_catalog_cache.json that never touches the user's
// pins, and `agy models` spawned only from server/cli_models.mjs (hidden, bounded, auto-update disabled for the child).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "model_catalog",
  mechanism: "Model Catalog",
  rules: [
    "model_catalog:sole-seat-resolver",
    "model_catalog:sole-cache-writer",
    "model_catalog:agy-models-bounded",
    "model_catalog:difficulty-tier",
    "model_catalog:no-silent-effort-downgrade",
    "model_catalog:codex-service-tier",
  ],
};

const CM = "server/cli_models.mjs";
const MU = "server/model_updater.mjs";
/** The text from `a` up to the next `b` ("" when one is missing, so a check on it fails). */
const between = (src, a, b) => { const i = src.indexOf(a); const j = i < 0 ? -1 : src.indexOf(b, i); return j < 0 ? "" : src.slice(i, j); };
/** Body `{ … }` of the first function whose header matches `re` (its "(" must be inside the match). */
const fnBody = (src, re) => {
  const m = re.exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};

export async function run(ctx) {
  const out = [];
  const seen = new Map();
  const code = (rel) => { if (!seen.has(rel)) seen.set(rel, stripJsComments(ctx.text(rel) || "")); return seen.get(rel); };
  const serverFiles = ctx.list({ under: "server" }).filter((f) => /\.(?:mjs|js|cjs)$/.test(f.rel));

  // MOD-01: resolveSeatModel is the sole resolver; numeric revision tuples; never cross-family, never a downgrade
  {
    const p = [];
    const cm = code(CM);
    const cmp = fnBody(cm, /export function compareRevision\(/);
    if (!cmp) p.push(`${CM}: compareRevision() is missing`);
    else if (!/Number\(/.test(cmp) || !/p < q \? -1 : 1/.test(cmp) || /localeCompare|\.join\(|String\(|`/.test(cmp)) p.push(`${CM}: compareRevision() must compare numeric tuples part by part ([5, 10] > [5, 9]), never lexically`);
    const res = fnBody(cm, /export function resolveSeatModel\(/);
    if (!res) p.push(`${CM}: resolveSeatModel() is missing`);
    else {
      if (!/m\.family !== family/.test(res)) p.push(`${CM}: resolveSeatModel() must only promote inside the seat's own family (no cross-family moves)`);
      if (!/compareRevision\(m\.revision, floor\) < 0/.test(res)) p.push(`${CM}: resolveSeatModel() must never pick a revision below the baseline (no downgrades)`);
      if (/modelPins\s*(?:\[[^\]]*\])?\s*=(?!=)|\.modelPins\s*=/.test(res)) p.push(`${CM}: resolveSeatModel() must never write modelPins`);
    }
    for (const { rel, text } of serverFiles) {
      if (rel === CM) continue;
      if (/function resolveSeatModel\s*\(|function compareRevision\s*\(/.test(stripJsComments(text))) p.push(`${rel}: a second seat model resolver / revision comparator (resolveSeatModel in ${CM} is the only one)`);
    }
    if (!/resolveSeatModel\(\{/.test(fnBody(code(MU), /export function applyModelOverlay\(/))) p.push(`${MU}: applyModelOverlay() must decide every seat default through resolveSeatModel()`);
    out.push(verdict("model_catalog:sole-seat-resolver", p));
  }

  // MOD-02: model_updater.mjs is the sole writer of models_catalog_cache.json; a refresh never writes modelPins
  {
    const p = [];
    const mu = code(MU);
    if (!/export const MODELS_CACHE_FILE = "models_catalog_cache\.json";/.test(mu)) p.push(`${MU}: MODELS_CACHE_FILE must name models_catalog_cache.json`);
    if (!/writeJsonAtomic\(cachePath\(dataDir\), out\)/.test(fnBody(mu, /export function saveOverlayCache\(/))) p.push(`${MU}: saveOverlayCache() must write the cache atomically (writeJsonAtomic)`);
    for (const { rel, text } of serverFiles) {
      if (rel === MU) continue;
      const t = stripJsComments(text);
      if (/saveOverlayCache\(/.test(t)) p.push(`${rel}: only ${MU} may call saveOverlayCache()`);
      for (const m of t.matchAll(/models_catalog_cache\.json|MODELS_CACHE_FILE/g)) {
        const near = t.slice(Math.max(0, m.index - 160), m.index + 160);
        if (/write(?:File|JsonAtomic|Atomic)|appendFile|renameSync|createWriteStream/.test(near)) p.push(`${rel}: writes models_catalog_cache.json (only ${MU} may)`);
      }
    }
    if (/modelPins\s*(?:\[[^\]]*\])?\s*=(?!=)|\.modelPins\s*=(?!=)|updateSettings\(|setSettings\(/.test(mu)) p.push(`${MU}: a model refresh must never write settings.modelPins (pins change only through the user)`);
    const save = fnBody(mu, /export function saveOverlayCache\(/);
    if (/exePath|binPath|\.path\b|\benv\b|apiKey|accessToken|credential/i.test(save)) p.push(`${MU}: saveOverlayCache() must store ids / labels / timestamps only (no exePath, env or credentials — DAT-04)`);
    out.push(verdict("model_catalog:sole-cache-writer", p));
  }

  // MOD-03: `agy models` is spawned ONLY in cli_models.mjs, via execHiddenAsync, bounded, AGY_CLI_DISABLE_AUTO_UPDATE=true
  {
    const p = [];
    const cm = code(CM);
    for (const { rel, text } of serverFiles) {
      if (rel === CM) continue;
      const t = stripJsComments(text);
      if (/\[\s*["'`]models["'`]\s*\]/.test(t)) p.push(`${rel}: spawns \`agy models\` (only ${CM} may)`);
      if (/listCliModels\(/.test(t) && !["server/index.mjs"].includes(rel)) p.push(`${rel}: calls listCliModels() (only the refresh path in server/index.mjs may; never per chat turn)`);
    }
    const list = fnBody(cm, /export async function listCliModels\(/);
    if (!/execImpl = execHiddenAsync/.test(cm.slice(cm.indexOf("export async function listCliModels("), cm.indexOf("export async function listCliModels(") + 400))) p.push(`${CM}: listCliModels() must default to execHiddenAsync (BG-01..BG-03)`);
    if (!/execImpl\(exePath, \["models"\], \{/.test(list)) p.push(`${CM}: \`agy models\` must run as argv through the injected hidden executor`);
    if (!/maxBuffer: AGY_MODELS_MAX_BUFFER/.test(list) || !/timeout: Math\.min\(/.test(list)) p.push(`${CM}: \`agy models\` must be bounded (timeout + maxBuffer)`);
    if (!/AGY_CLI_DISABLE_AUTO_UPDATE: "true"/.test(list)) p.push(`${CM}: \`agy models\` must set AGY_CLI_DISABLE_AUTO_UPDATE=true for the child only`);
    if (!/if \(cliLock\?\.holder\?\.\("agy"\)\)/.test(list)) p.push(`${CM}: \`agy models\` must be skipped while an update / install holds the agy CLI`);
    const t = /export const AGY_MODELS_TIMEOUT_MS = ([\d_]+);/.exec(cm);
    const b = /export const AGY_MODELS_MAX_BUFFER = (\d+) \* 1024 \* 1024;/.exec(cm);
    if (!t || Number(t[1].replace(/_/g, "")) > 10_000) p.push(`${CM}: AGY_MODELS_TIMEOUT_MS must be <= 10 s`);
    if (!b || Number(b[1]) > 4) p.push(`${CM}: AGY_MODELS_MAX_BUFFER must be <= 4 MiB`);
    if (!/replace\(\/\^\\uFEFF\/, ""\)/.test(fnBody(cm, /export function parseAgyModelsOutput\(/))) p.push(`${CM}: parseAgyModelsOutput() must strip a UTF-8 BOM`);
    out.push(verdict("model_catalog:agy-models-bounded", p));
  }

  // MOD-05: the difficulty tier never goes past the resolver, a pin or the user's switch, and is never "the user's choice"
  {
    const p = []; const RT = "server/router.mjs"; const OR = "server/orchestrator.mjs";
    const need = (ok, why) => { if (!ok) p.push(why); };
    const tier = fnBody(code(RT), /export function pickClaudeTier\(/); const orch = code(OR);
    need(/state\?\.smartModelTiering === false/.test(tier), `${RT}: pickClaudeTier() must respect smartModelTiering: false`);
    need(/p\.modelSource === "pin" \|\| state\?\.modelPins\?\.\[p\.id\]/.test(tier), `${RT}: pickClaudeTier() must never replace a pinned model`);
    need(/new Set\(\[\.\.\.\(p\.blockedModels \|\| \[\]\), \.\.\.\(p\.unlistedModels \|\| \[\]\)\]\)/.test(tier), `${RT}: pickClaudeTier() must leave out blockedModels and unlistedModels`);
    need(/if \(!pick\?\.ok \|\| opts\.manual \|\| \(pick\.scout && !pick\.fallback\)\) return pick;/.test(orch), `${OR}: resolveWorker() must keep the model of a manual bee and of the user's Scout slot`);
    need(/explicitModel: false, tieredModel: true/.test(orch) && /typeof explicitModel === "boolean" \? explicitModel : Boolean\(model\) && !tieredModel/.test(orch) && /explicitModel: pick\.modelPinned === true/.test(orch), `${OR}: a tiered model must never count as the user's explicit choice`);
    need(/prose: role === "queen" \|\| role === "direct"/.test(orch) && /\$\{prose \? /.test(orch), `${OR}: a bee's own prose must never suppress a model (only the CLI's error and stderr)`);
    for (const { rel, text } of serverFiles) if (rel !== RT && /CLAUDE_TIER_MODELS/.test(stripJsComments(text))) p.push(`${rel}: only ${RT} may map a difficulty to a Claude model`);
    const { pickClaudeTier } = await import(pathToFileURL(path.join(ctx.root, RT)).href);
    const seat = (o = {}) => ({ id: "claude", model: "claude-opus-5-5", modelSource: "latest", ...o });
    const ask = (item, o, st = {}) => pickClaudeTier(st, seat(o), { taskType: "code", ...item })?.model ?? null;
    need(ask({ effort: "high" }) === "claude-opus-5-6" && ask({}) === "claude-opus-5-5" && ask({ effort: "low" }) === "claude-sonnet-5-6" && ask({ effort: "low" }, { blockedModels: ["claude-sonnet-5-6"] }) === "claude-sonnet-5-5" && ask({ effort: "low" }, { id: "gclaude" }) === "claude-sonnet-5-5" && ask({ attempt: 2, effort: "low" }) === "claude-opus-5-6", `${RT}: pickClaudeTier() self-test failed`);
    need(ask({ effort: "high" }, { blockedModels: ["claude-opus-5-6"] }) === "claude-opus-5-5" && ask({ effort: "high" }, { modelSource: undefined }) === "claude-opus-5-5", `${RT}: Opus 5.6 needs a seat whose resolver accepted it`);
    need(ask({ effort: "high" }, { modelSource: "pin" }) === null && ask({ effort: "high" }, {}, { smartModelTiering: false }) === null && ask({ effort: "high", model: "claude-opus-5-5" }) === null, `${RT}: a pin, the switch and a named model must win`);
    out.push(verdict("model_catalog:difficulty-tier", p));
  }

  // MOD-06 (v2.13.0): the level the user chose is the level the CLI gets
  {
    const p = []; const RU = "server/runners.mjs"; const OR = "server/orchestrator.mjs"; const DI = "server/discovery.mjs";
    const need = (ok, why) => { if (!ok) p.push(why); }; const run = code(RU); const orch = code(OR);
    need(/\["--effort", level\]/.test(run) && /effortFlag === false \? \["-c", `model_reasoning_effort="\$\{level\}"`\]/.test(run), `${RU}: Codex gets --effort, and the old config key only for a build without that flag`);
    need(/if \(strictEffort && effort && effort !== NO_EFFORT && runEffort !== effort\)\s*return drop\(/.test(orch) && /strictEffort: true/.test(code("server/council_service.mjs")), `${OR}: a council seat whose model lacks the chosen level is refused, not lowered`);
    need(/return closestEffort\(entry\.efforts, wanted\)/.test(orch) && /const shownEffort = sentEffort\(provider, actualModel, effort\);/.test(orch) && /effortAsked: effort/.test(orch), `${OR}: a bee shows the level that was really sent, and the one that was asked for`);
    for (const rel of ["web/settings_modal.js", "web/studio_setup.js", "web/council_settings.js"]) need(/effortOptionsHtml\(/.test(code(rel)) && !/\["xhigh", "Extra"\]/.test(code(rel)), `${rel}: effort pickers list the levels of the chosen model, never a fixed list`);
    const load = (rel) => import(pathToFileURL(path.join(ctx.root, rel)).href); const D = await load(DI); const R = await load(RU);
    const of = (cli, model) => D.CLI_MODELS[cli].models.find((m) => m.model === model)?.efforts.join(); const four = "low,medium,high,xhigh";
    need(of("claude", "claude-opus-5-6") === `${four},max` && of("claude", "claude-fable-5-2") === `${four},max` && of("codex", "gpt-6.3-astra") === `${four},max,ultra` && of("agy", "gemini-4-neon") === four && !/persistent|ultracode/i.test(JSON.stringify(D.CLI_MODELS)), `${DI}: the real levels of Opus, Fable, Astra and Neon`);
    for (const [cli, provider] of [["claude", { id: "claude", runner: "claude" }], ["codex", { id: "codex", runner: "codex" }], ["agy", { id: "gemini", runner: "agy" }]]) for (const m of D.CLI_MODELS[cli].models) for (const e of m.efforts) need(R.sentEffort(provider, m.model, e) === e, `${RU}: ${m.model} at ${e} is sent as ${R.sentEffort(provider, m.model, e)}`);
    out.push(verdict("model_catalog:no-silent-effort-downgrade", p));
  }

  // MOD-07 (v1.4.0): fast only on proof from this PC: Codex's own list for the exact model, and the help text of this very build
  {
    const p = []; const RU = "server/runners.mjs"; const DI = "server/discovery.mjs";
    const need = (ok, why) => { if (!ok) p.push(why); }; const mu = code(MU); const di = code(DI); const run = code(RU);
    const copy = /const metaCopy = [^\n]*/.exec(mu)?.[0] || ""; const fields = fnBody(mu, /function modelMetaFields\(/); const entry = fnBody(mu, /function normModelEntry\(/);
    need(copy && fields && entry && !/speed|tier/i.test(copy + fields + entry), `${MU}: metaCopy(), modelMetaFields() and normModelEntry() read models.json from the internet, so they never carry speed data`);
    need(/const marked = own\(c, "speedMetaVersion"\) === CODEX_SPEED_META_VERSION;/.test(mu) && /const models = marked \? /.test(mu), `${MU}: a saved list without the mark has no speed data`);
    need(/id === "codex" \? \{ codexSpeedModels: /.test(mu) && /pid === "codex" && p\?\.codexServiceTier === true \? codexFastModel\(p, model\)/.test(di), `${MU}, ${DI}: only the Codex seat of a proven build shows speed data`);
    const help = fnBody(di, /async function codexHelp\(/); const probe = fnBody(di, /export async function probeCodexServiceTier\(/);
    need(/if \(r\?\.ok === false\) return null;/.test(help) && /catch \{ return null; \}/.test(help) && /if \(!\/--json\\b\/\.test\(help\)\) return null;/.test(help), `${DI}: a failed, cut-off or odd help text is unknown`);
    need(/if \(run === null \|\| resume === null\) return null;/.test(probe) && /--service-tier[^\n]*\.test\(run\) && [^\n]*--config[^\n]*\.test\(resume\);/.test(probe) && /p\.codexServiceTier = tier;/.test(di), `${DI}: probeCodexServiceTier() says yes only when both commands confirm it`);
    need(!/--service-tier/.test(run), `${RU}: --service-tier is never sent (exec resume does not know it)`);
    need(/supported === true \? \["-c", `service_tier="\$\{SERVICE_TIERS\.includes\(serviceTier\) \? serviceTier : "default"\}"`\] : \[\]\)/.test(run) && /\.\.\.codexServiceTierArgs\(\{ serviceTier, supported: serviceTierSupported \}\)/.test(run), `${RU}: a proven build always hears fast or default, any other build nothing`);
    const sent = fnBody(run, /export function sentServiceTier\(/); const fast = fnBody(di, /export function codexFastModel\(/);
    need(/provider\?\.runner !== "codex" \|\| provider\.codexServiceTier !== true \|\| wanted !== "fast"\) return null;/.test(sent) && /return codexFastModel\(provider, model\) \? "fast" : null;/.test(sent) && /Object\.hasOwn\(all, model\)/.test(fast) && !/\.(?:test|match|startsWith|includes)\((?!"fast"\))|astra/i.test(sent + fast), `${RU}, ${DI}: the seat, the build and the exact model decide, never a model name`);
    need(/serviceTier: sentServiceTier\(provider, [^\n]*serviceTierSupported: provider\.codexServiceTier === true/.test(run), `${RU}: buildRunInvocation() asks sentServiceTier()`);
    const load = (rel) => import(pathToFileURL(path.join(ctx.root, rel)).href); const D = await load(DI); const R = await load(RU);
    const ex = "  -c, --config <k=v>\n  --service-tier <T>\n  --json\n"; const re = "  -c, --config <k=v>\n  --json\n"; const ask = (id, a, b) => D.probeCodexServiceTier(`guard:${id}`, { execImpl: async (_f, args) => { const v = args.includes("resume") ? b : a; if (v === null) throw new Error("x"); return { ok: true, stdout: v }; } });
    need(await ask(1, ex, re) === true && await ask(2, re, re) === false && await ask(3, ex, "  --json\n") === false && await ask(4, null, re) === null && await ask(5, ex, null) === null && await ask(6, ex, "odd") === null, `${DI}: probeCodexServiceTier() self-test failed`);
    const seat = { id: "codex", runner: "codex", codexServiceTier: true, codexSpeedModels: { "gpt-6.3-astra": { speedTiers: ["fast"], speedup: 2 }, "gpt-6.2-astra": { speedTiers: [], speedup: null } } }; const ok = (o, m = "gpt-6.3-astra") => R.sentServiceTier({ ...seat, ...o }, m, "fast");
    need(ok({}) === "fast" && R.sentServiceTier(seat, "gpt-6.3-astra", null) === null && [ok({ runner: "copilot" }), ok({ codexServiceTier: null }), ok({ codexSpeedModels: undefined }), ok({}, "gpt-6.2-astra"), ok({}, "gpt-7-astra")].every((x) => x === null), `${RU}: sentServiceTier() self-test failed`);
    for (const resume of [null, "s1"]) for (const [serviceTier, supported, want] of [["fast", true, 'service_tier="fast"'], [null, true, 'service_tier="default"'], ["fast", false, ""], ["fast", undefined, ""]]) { const a = R.buildCodexArgs({ resume, serviceTier, serviceTierSupported: supported }); need(a.filter((x, i) => /service.tier/.test(x) && a[i - 1] === "-c").join() === want && !a.includes("--service-tier"), `${RU}: tier ${serviceTier}, proven ${supported}${resume ? ", resumed" : ""}`); }
    // Wave 3A: the saved wish is "fast" or not there, a damaged one never costs the user's model, a live save refuses it, and a card can turn it off and back
    const [SS, CP, ST, SR, AA] = ["server/state_store.mjs", "server/council_presets.mjs", "server/studio.mjs", "server/studio_store.mjs", "server/app_actions.mjs"]; const [ss, cp, st, sr, aa] = [SS, CP, ST, SR, AA].map(code);
    const wish = fnBody(di, /export function savedServiceTier\(/); const canon = fnBody(di, /export function canonicalDirectModel\(/);
    need(/=== null\) return \{\};/.test(wish) && /!SERVICE_TIERS\.includes\(wanted\) \?/.test(wish) && /providerId !== "codex" \?/.test(wish) && /if \(problem && strict\) throw Object\.assign\([^\n]*status: 400/.test(wish) && /return problem \? \{\} : \{ serviceTier: wanted \};/.test(wish), DI + ": savedServiceTier() gives { serviceTier: \"fast\" } for Codex or {}, throws a 400 only when strict, and is quiet on load");
    need(/savedServiceTier\(dm\.serviceTier, hit\.providerId, \{ strict: true,/.test(canon) && /const keeps = current\?\.serviceTier === "fast" && current\.providerId === hit\.providerId && current\.model === hit\.model;/.test(canon) && /if \(tier\.serviceTier && !hit\.speedTiers\?\.includes\(tier\.serviceTier\) && !keeps\) throw/.test(canon) && /effort, \.\.\.tier \};/.test(canon) && /canonicalDirectModel\(body\.directModel, catalog, \{ current: store\.getThread\(mm\[1\]\)\?\.directModel \|\| null \}\);/.test(code("server/index.mjs")), DI + ": canonicalDirectModel() takes Lightning only for a model the live list shows as fast, or for the same pin that already has it");
    const dm = fnBody(ss, /export function normalizeDirectModel\(/); const slots = fnBody(ss, /export function normalizeTaskModels\(/); const bees = fnBody(ss, /export function normalizeWorkerServiceTiers\(/);
    need(/\.\.\.savedServiceTier\(v\.serviceTier, providerId, \{ strict,/.test(dm) && /\.\.\.savedServiceTier\(x\.serviceTier, pid, \{ strict,/.test(slots) && /if \(k !== "codex" && strict\) throw/.test(bees) && /savedServiceTier\(v\[k\], k, \{ strict,/.test(bees) && /if \(serviceTier\) out\[k\] = serviceTier;/.test(bees), SS + ": the chat pick, the task slots and the bee switch all save through savedServiceTier()");
    need(/try \{ t\.directModel = normalizeDirectModel\(t\.directModel\); \}/.test(ss) && /patch\.directModel = normalizeDirectModel\(body\.directModel, \{ strict: true \}\);/.test(ss) && /settings\.workerServiceTiers = normalizeWorkerServiceTiers\(this\.state\.settings\.workerServiceTiers\);/.test(ss) && /ui\.workerServiceTiers = normalizeWorkerServiceTiers\(patch\.workerServiceTiers, \{ strict: true \}\);/.test(ss), SS + ": loading is tolerant, a live save is strict");
    for (const [rel, text] of [[SS, ss], [CP, cp], [ST, st], [SR, sr]]) need(!/serviceTier: (?:null|false|undefined|"default")/.test(text), rel + ": off is never written down, the key is left out");
    need(/savedServiceTier\(raw\.serviceTier, provider, \{ strict, where \}\)/.test(cp) && /raw\.enabled !== false, \.\.\.tier \};/.test(cp) && /\.\.\.\(s\.serviceTier \? \{ serviceTier: s\.serviceTier \} : \{\}\)/.test(cp) && /\.\.\.\(m\.speedTiers \? \{ speedTiers: m\.speedTiers, speedup: m\.speedup \} : \{\}\)/.test(cp), CP + ": a council seat keeps its wish when saved and when it sits, and the model list says who can");
    need(/savedServiceTier\(serviceTier, rest\.providerId, \{ strict: true,/.test(fnBody(st, /function normalizeLeadSlot\(/)) && /out\.modelPin = normalizeLeadSlot\(input\.leadSlot\);/.test(st), ST + ": a department's Lead is checked before it is saved");
    need(/return \{ \.\.\.slot, \.\.\.savedServiceTier\(serviceTier, slot\.providerId\) \};/.test(sr) && /const deptOf = [^\n]*modelPin: pinOf\(d\.modelPin\)/.test(sr) && /createDepartment\(\{[^\n]*modelPin: parent\.modelPin,/.test(sr), SR + ": a damaged pin keeps its model, and a split keeps the whole pin");
    const set = between(ss, "  setCliSession(", "\n  }\n"); const clear = between(ss, "  clearCliSessions(threadId) {", "\n  }\n"); const tierFor = between(ss, "  cliSessionTierFor(threadId, runner) {", "\n  }\n");
    need(/if \(!sameId\) \{\s*const started = id && isCodexSession\(runner\) \? sessionTier\(serviceTier\) : null;\n\s*if \(started\) tiers\[runner\] = started; else delete tiers\[runner\];/.test(set) && /cliSessionTiers: tiers,/.test(set), SS + ": a session keeps the tier it started with");
    need(/!filled\(t\.cliSessionTiers\)/.test(clear) && /t\.cliSessionTiers = \{\};[^]*try \{/.test(clear) && /!SESSION_ID_RE\.test\(own\)\) return null;\s*return sessionTier\(t\.cliSessionTiers\?\.\[runner\]\);/.test(tierFor), SS + ": the tier goes with its session and counts for nothing without it");
    need(/const SESSION_TIERS = Object\.freeze\(\["fast", "default"\]\);/.test(ss) && /const sessionTier = \(v\) => \(SESSION_TIERS\.includes\(v\) \? v : null\);/.test(ss) && /filter\(\(\[k, x\]\) => isCodexSession\(k\) && sessionTier\(x\)\)/.test(ss) && /t\.cliSessionTiers = cleanSessionTiers\(t\.cliSessionTiers\);/.test(ss), SS + ": a session started fast, at default or unknown; loading drops everything else");
    const slot = between(aa, "const slotModel = {", "\n};\n");
    need(/\.\.\.savedServiceTier\(serviceTier, providerId\) \}; \},/.test(slot) && /v\.serviceTier \? "Lightning" : ""/.test(slot) && /value\?\.serviceTier \? "[^"\n]*Uses more Codex quota\. "/.test(slot) && /apply: [^\n]*\{ \.\.\.value \}/.test(slot), AA + ": the card reads, names and saves Lightning, and says that it costs more");
    need(/savedServiceTier\(v\.serviceTier, providerId, \{ strict: true,/.test(slot) && /const sameModel = providerId === cur\.providerId && model === cur\.model;/.test(slot) && /const provenFast = listed\?\.speedTiers\?\.includes\("fast"\) === true;/.test(slot) && /const can = provenFast \|\| \(sameModel && cur\.serviceTier === "fast"\);/.test(slot) && /if \(asked\.serviceTier && !can\) throw bad\(/.test(slot) && /v\.serviceTier === undefined && can \? savedServiceTier\(cur\.serviceTier, providerId\) : asked;/.test(slot), AA + ": only a model of the live list gets Lightning; an effort change keeps it, a model without it loses it");
    need(/ask: \(v\) => \(\{ \.\.\.v, serviceTier: v\.serviceTier \?\? null \}\),/.test(slot) && /e\.ask \? e\.ask\(args\.value\) : args\.value/.test(aa) && /fresh = prepare\(again\(rec\), rec\.ctx\);/.test(aa) && /e\.validate\(again\(rec\), d, c\)/.test(aa), AA + ": a card that turns Lightning off says so again at the click");
    need(D.savedServiceTier("fast", "codex").serviceTier === "fast" && [["warp", "codex"], ["fast", "claude"], [null, "codex"], [false, "codex"]].every(([v, id]) => Object.keys(D.savedServiceTier(v, id)).length === 0), DI + ": savedServiceTier() self-test failed");
    // Wave 3B: one place decides at every launch, only ordinary bees read the switch, a fallback is always off, and a session keeps its speed
    const [RO, OR, CO, CS, PQ] = ["server/router.mjs", "server/orchestrator.mjs", "server/council.mjs", "server/council_service.mjs", "server/parallel_qa_service.mjs"]; const [ro, or, co, cs, pq] = [RO, OR, CO, CS, PQ].map(code);
    const count = (text, re) => (text.match(re) || []).length; const launch = between(or, "  async runProvider({", "\n  }\n");
    need(/const wantedTier = serviceTier === undefined && role === "worker" && provider\.id === "codex" \? this\.store\.state\?\.settings\?\.workerServiceTiers\?\.codex : serviceTier;/.test(launch) && /const sentTier = sentServiceTier\(provider, actualModel, wantedTier \?\? null\);/.test(launch), OR + ": runProvider() asks sentServiceTier() at every launch, and only an ordinary bee on Codex reads the user's switch");
    need(/\.\.\.\(record \|\| \{\}\), serviceTier: sentTier \|\| undefined \}\);/.test(launch) && /cwd, effort, serviceTier: sentTier, readOnly,/.test(launch) && /\.\.\.\(sentTier \? \{ serviceTier: sentTier \} : \{\}\), \.\.\.\(sessionTier \? \{ sessionTier \} : \{\}\) \};/.test(launch) && /const sessionTier = codexTierOf\(provider\) === true \? sentTier \|\| "default" : null;/.test(launch), OR + ": what was really sent goes to the CLI, the bee's record and the result, nothing else");
    for (const { rel: f } of serverFiles) if (![OR, SS, AA].includes(f)) need(!/workerServiceTiers/.test(code(f)), f + ": the switch for the bees is read in runProvider() only");
    need(count(or, /workerServiceTiers/g) === 1 && !/\b(?:item|it)\??\.serviceTier/.test(or), OR + ": nobody else reads the switch for the bees, and what Queen Bee writes in a plan is ignored");
    need(/const beeTier = \(pick, manual\) => \(manual \|\| pick\?\.scout \? \{ serviceTier: pick\?\.serviceTier \?\? null \} : \{\}\);/.test(or) && count(or, /\bbeeTier\(pick, manual\)/g) === 2 && /resume \? \{ serviceTier: previous\.serviceTier \?\? null \}/.test(or), OR + ": a Scout brings its own wish, a shortcut none, and a steered bee keeps its speed");
    need(/contextTokens = null, serviceTier = null \}\) \{/.test(or) && count(or, /serviceTier: pick\.serviceTier \?\? null/g) === 2 && /serviceTier: dm\.serviceTier \?\? null, resume/.test(or), OR + ": Queen, Lead and Direct pass their own wish, and runJobSeat() is off unless told");
    need(/const slotTier = \(slot, p, model\) => \(p\?\.id === slot\.providerId && \(!slot\.model \|\| slot\.model === \(model \|\| p\.model\)\) \? savedServiceTier\(slot\.serviceTier, p\.id\) : \{\}\);/.test(ro) && count(ro, /\.\.\.slotTier\((?:cfg|pin), p, model\)/g) === 4 && count(ro, /slotTier/g) === 5 && count(ro, /serviceTier/g) === 4, RO + ": only the slot's own seat and model keep Lightning; a fallback and an automatic Lead never do");
    const same = (() => { try { return new Function("started", "sent", "{ wanted = null, codexServiceTier = undefined } = {}", fnBody(or, /function sameSessionSpeed\(/)); } catch { return () => "?"; } })(); const at3 = (codexServiceTier, started, sent, wanted = sent) => same(started, sent, { wanted, codexServiceTier });
    need(at3(true, "fast", "fast") === true && at3(true, "default", null) === true && [at3(true, null, null), at3(true, null, "fast"), at3(true, "fast", null), at3(true, "default", "fast")].every((x) => x === false), OR + ": on a proven build a session of unknown speed starts fresh once");
    need(at3(null, "fast", null, "fast") === true && at3(null, null, null) === true && at3(null, "fast", null) === false && [false, undefined].every((v) => at3(v, null, null) === true && at3(v, "fast", null, "fast") === false), OR + ": an unreadable help text ends no session the user still wants, and an older build goes by what was saved");
    need(/const codexTierOf = \(provider\) => \(provider\?\.runner === "codex" \? provider\.codexServiceTier : undefined\);/.test(or) && /if \(!sameSessionSpeed\(sessionSpeed, speed, \{ wanted: wantedSpeed, codexServiceTier \}\)\) return false;/.test(fnBody(or, /export function queenSessionCompatible\(/)) && /sessionSpeed: sessionSpeedOf\(this\.store, threadId, runner\), speed: sentServiceTier\([^\n]*wantedSpeed: pick\.serviceTier \?\? null, codexServiceTier: codexTierOf\(pick\.provider\),/.test(or), OR + ": Queen Bee resumes a Codex session only at the speed it started with");
    need(/\|\| !sameSessionSpeed\(sessionSpeedOf\(this\.store, threadId, key\), serviceTier, \{ wanted, codexServiceTier \}\)\) return null;/.test(or) && /model, serviceTier: sentServiceTier\(provider, model, dm\.serviceTier\), wanted: dm\.serviceTier \?\? null, codexServiceTier: codexTierOf\(provider\) \}\)/.test(or) && /=== key && sameSessionSpeed\(sessionSpeedOf\(this\.store, threadId, runner\), sent, \{ wanted: pick\.serviceTier \?\? null, codexServiceTier: codexTierOf\(pick\.provider\) \}\) \?/.test(or), OR + ": so do a Direct chat and a Lead");
    const saves = (or.match(/this\.store\.setCliSession\([^\n]*/g) || []).filter((x) => !x.endsWith(", null);")); need(saves.length === 3 && saves.every((x) => x.includes(", res.sessionTier ?? res.serviceTier ?? null);")), OR + ": every saved session notes the speed it started with");
    need(/card\.seats\.map\(\(s\) => \[s\.id, s\.provider, s\.model, s\.effort, s\.serviceTier \|\| null\]\)/.test(cs), CS + ": a yes to Queen's Royal Council is bound to Lightning as well (HST-20)");
    need(/effort: seat\.effort, serviceTier: seat\.serviceTier \?\? null, limits/.test(co) && /effort, serviceTier = null, strictEffort/.test(cs) && /provider, model, effort, serviceTier, strictEffort, limits/.test(cs) && /effort: seat\.effort, serviceTier: seat\.serviceTier \?\? null, strictEffort/.test(pq), [CO, CS, PQ].join(", ") + ": a council seat keeps its own wish in every round, and every other turn is off");
    for (const f of ["server/grammar.mjs", "server/royal_sky_planner.mjs"]) need(/startRun\(\{[^;]*serviceTier: null,/.test(code(f)), f + ": says off itself");
    // Wave 4: the page. One helper for who can and what it costs; a switch never gets lost with another level, and never stays on a model that cannot
    const [SU, SM, CM2, CL, SB, BP, AP] = ["shared_utils", "settings_modal", "composer_menu", "council_settings", "studio_setup", "bees_panel", "app"].map((n) => `web/${n}.js`); const [su, sm, cm2, cl, sb, bp, ap] = [SU, SM, CM2, CL, SB, BP, AP].map(code);
    for (const [rel, text] of [[SU, su], [SM, sm], [CM2, cm2], [CL, cl], [SB, sb]]) need(!/\/[^/\n]*(?:astra|gpt)[^/\n]*\/[a-z]*\.test\(|\.(?:includes|startsWith|match|endsWith)\([^)\n]*(?:astra|gpt-)/i.test(text), rel + ": the name of a model never decides who has Lightning");
    const W = await import(`data:text/javascript;charset=utf-8,${encodeURIComponent(ctx.text(SU) || "")}`).catch(() => ({})); const say = (...a) => { try { return W.slotSpeedInfo(...a); } catch { return {}; } };
    const list = [{ models: [{ providerId: "codex", model: "a", speedTiers: ["fast"], speedup: 2 }, { providerId: "codex", model: "b", speedTiers: ["fast"] }, { providerId: "codex", model: "gpt-9-astra" }] }]; const at = (model, o = {}) => ({ providerId: "codex", model, ...o }); const ON = { serviceTier: "fast" };
    need(say(list, at("a")).supported === true && say(list, at("a")).hint === "Up to 2x speed - Uses more Codex quota" && say(list, at("b")).hint === "Faster replies - Uses more Codex quota" && say(list, at("gpt-9-astra")).supported === false && say(null, at("a", ON)).hint === "Not available right now.", SU + ": slotSpeedInfo() goes by the live list, names the cost in quota and says when a saved choice cannot be proven");
    const sw = (...a) => { try { return W.lightningSwitchHtml(...a); } catch { return "?"; } }; need(sw(say(list, at("a")), at("a"), "x").includes("Uses more Codex quota") && sw(say(list, at("gpt-9-astra")), at("gpt-9-astra"), "x") === "" && /checked/.test(sw(say(null, at("a", ON)), at("a", ON), "x")), SU + ": the switch shows the cost, is not there without Lightning, and keeps a saved choice in sight");
    const kept = (...a) => { try { return W.keptServiceTier(...a).serviceTier || null; } catch { return "?"; } }; need(kept(at("a", ON), at("a"), false) === "fast" && kept(at("a", ON), at("b"), true) === "fast" && kept(at("a", ON), at("c"), false) === null && kept(at("a"), at("b"), true) === null, SU + ": keptServiceTier() keeps it on the same model and on another fast one only");
    need(/const serviceTier = keptServiceTier\(was, next, slotSpeedInfo\(getState\(\)\.modelCatalog, next\)\.supported\)\.serviceTier \|\| null;/.test(sm) && /persist\(\{ taskModels: \{ \[slot\]: \{ \.\.\.next, serviceTier \} \} \}\);/.test(sm) && count(sm, /wireSlot\("(?:scout|queen|coord)", /g) === 3 && ["scout", "queen", "coord"].every((r) => sm.includes(`"data-${r}-fast"`)), SM + ": every slot saves its Lightning together with model and level");
    need(/lightningSwitchHtml\(slotSpeedInfo\([^\n]*"data-worker-fast"/.test(sm) && /beesFastChanged \? \{ workerServiceTiers: \{ codex: beesFast \} \} : \{\}/.test(sm), SM + ": the bees' default has its switch and is saved");
    need(/effort, \.\.\.keptServiceTier\(current, m, speedInfoOf\(m\)\.supported\) \};/.test(cm2) && /await savePin\(\{ \.\.\.dm, \.\.\.patch \}\);/.test(cm2) && count(cm2, /changePin\(\{ effort: e \}\)/g) === 2 && !/setDirectModel\(\{/.test(cm2), CM2 + ": both effort rows and a new model keep Lightning through changePin() and directModelPick()");
    need(/if \(!keep\.serviceTier\) delete s\.serviceTier;/.test(cl) && /data-cn-fast=/.test(cl) && /LIGHTNING_QUOTA/.test(cl), CL + ": a seat moved to a model without Lightning loses it, and the page names the cost");
    need(/\.\.\.keptServiceTier\(slotOf\(d\), next, slotSpeedInfo\(getCatalog\(\), next\)\.supported\)/.test(sb) && /leadSlot: \{ \.\.\.slotOf\(d\), effort: t\.value \}/.test(sb) && /data-dept-fast/.test(sb), SB + ": a pinned Lead keeps its Lightning with another level or another fast model");
    need(/const dm = pinnedNow\(\);/.test(fnBody(cm2, /function modelPanel\(/)) && /changePin\(\{ serviceTier: pinnedNow\(\)\?\.serviceTier === "fast" \? null : "fast" \}\)/.test(cm2), CM2 + ": a second click while the first is being saved builds on the first");
    need(/if \(\(cache\?\.codex\?\.models\?\.length && cache\.codex\.speedMetaVersion === CODEX_SPEED_META_VERSION\) \|\| !codexCachePath\) return cache;/.test(mu), MU + ": a first start without a saved Codex list reads the speed data as well");
    // HST-20: who starts a council reads which seats have Lightning and what it costs, in the warning and on every card
    const CC = "web/council_start.js"; const page = (t) => "data:text/javascript;charset=utf-8," + encodeURIComponent(t); const C = await import(page((ctx.text(CC) || "").replace(/from "\.\/(?:api|shared_utils)\.js"/g, () => "from " + JSON.stringify(page(ctx.text(SU) || ""))))).catch(() => ({})); const show = (f, ...a) => { try { return C[f](...a); } catch { return ""; } };
    const team = (o) => ({ kind: "qrc", name: "C", rounds: 1, turns: 2, canStart: true, seats: [{ id: "a", label: "Seat A", effort: "high", ...o }, { id: "b", label: "Seat B", effort: "high" }] }); const start = (o) => show("councilStartCardHtml", { estimate: { recommended: "hc", cards: { hc: { ...team(o), kind: "hc" }, fac: { ...team(o), kind: "fac" } } } }); const warn = (o) => show("royalWarningHtml", { card: team(o), text: "x" });
    const note = /data-council-lightning>Lightning Mode is on for Seat A — uses more Codex quota\.</g;
    need(/Seat A \(Lightning\), Seat B</.test(warn(ON)) && count(warn(ON), note) === 1 && /Seat B/.test(warn({})) && !/Lightning/.test(warn({})), CC + ": the warning of Queen's Royal Council names the seats with Lightning and the extra quota");
    need(/Seat A \(Lightning\) · Seat B</.test(start(ON)) && count(start(ON), note) === 2 && /Seat B/.test(start({})) && !/Lightning/.test(start({})), CC + ": every council card does the same, the small one too");
    const tag = (t) => { try { return W.lightningTagHtml(t); } catch { return "?"; } }; need(/Lightning requested/.test(tag("fast")) && !/svg|\u26a1/i.test(tag("fast")) && [undefined, null, "default", true].every((t) => tag(t) === "") && count(bp, /lightningTagHtml\((?:queen|w)\.serviceTier\)/g) === 3 && count(ap, /lightningTagHtml\(m\.meta\??\.serviceTier\)/g) === 2 && /lightningTagHtml\(meta\?\.serviceTier \|\| w\?\.serviceTier\)/.test(fnBody(ap, /function workerCard\(/)), [SU, BP, AP].join(", ") + ": the word Lightning stands only where it was sent, without a second icon");
    out.push(verdict("model_catalog:codex-service-tier", p));
  }
  return out;
}
