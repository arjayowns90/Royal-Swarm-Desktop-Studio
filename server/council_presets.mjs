// v2.13.0 Councils: the three presets (FAC / HC / QRC), their one validator and the seats that can sit right now.
// Pure rules, no process and no database. state_store.mjs saves what normalizeCouncil() returns, council.mjs runs it.
import { pictureBlock } from "./council_stages.mjs";
import { MODEL_EFFORTS, MODEL_ID_RE, PROVIDER_CATALOG, buildModelCatalog, savedServiceTier, seatModelEntry } from "./discovery.mjs";

export const COUNCIL_KINDS = Object.freeze(["fac", "hc", "qrc"]);
export const COUNCIL_STAGES = Object.freeze(["planning", "code_check", "stuck_bug", "look_and_design", "after_release", "live_test"]);
/** Rounds a council can have. 1 = independent answers plus the Queen's summary; 3 and 5 end in Pass A and Pass B. */
export const COUNCIL_ROUND_CHOICES = Object.freeze([1, 3, 5]);
/** When Royal-Swarm may suggest a council. Queen's Royal Council is always "never". */
export const RECOMMEND_CHOICES = Object.freeze(["small", "normal", "any", "never"]);
export const MIN_COUNCIL_SEATS = 2;
export const MAX_COUNCIL_SEATS = 12;
const MIN = 60_000;
/** quietMs: how long a seat may be silent. No fixed time ends a seat that still thinks or reads (WRK-24). */
export const COUNCIL_META = Object.freeze({
  fac: Object.freeze({ name: "Fast Action Council", short: "FAC", effort: "medium", rounds: 1, recommend: "small", quietMs: 15 * MIN }),
  hc: Object.freeze({ name: "High Council", short: "HC", effort: "high", rounds: 3, recommend: "normal", quietMs: 30 * MIN }),
  qrc: Object.freeze({ name: "Queen's Royal Council", short: "QRC", effort: "max", rounds: 5, recommend: "never", quietMs: 60 * MIN }),
});
/** The default team. Neon has no Max, so its top level is Extra. */
const DEFAULT_TEAM = Object.freeze([
  Object.freeze({ id: "astra", provider: "codex", model: "gpt-6.3-astra" }),
  Object.freeze({ id: "fable", provider: "fable", model: "claude-fable-5-2" }),
  Object.freeze({ id: "opus", provider: "claude", model: "claude-opus-5-6" }),
  Object.freeze({ id: "neon", provider: "gemini", model: "gemini-4-neon" }),
]);
const LEGACY_SEATS = Object.freeze(["fable,codex,gclaude", "fable,codex,gemini"]);
const SEAT_ID_RE = /^[\w.-]{1,40}$/;
const PROVIDER_RE = /^[a-z][a-z0-9_-]{0,31}(?::[A-Za-z0-9_.-]{1,64})?$/;
const EFFORT_NAMES = Object.freeze({ low: "Low", medium: "Medium", high: "High", xhigh: "Extra", max: "Max", ultra: "Ultra" });
const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** A sentence that is safe to show: the settings route turns it into a 400. */
const bad = (message) => Object.assign(new Error(message), { status: 400 });

/** v1.1.10: only what really is in the list. "constructor" is a name every object answers to. */
const own = (o, id) => (o && Object.hasOwn(o, id) ? o[id] : null);
/** The model list entry of a saved seat. A seat without a model id follows its CLI's own default model. */
const knownEntry = (provider, model) => seatModelEntry({ id: provider, model: own(PROVIDER_CATALOG, provider)?.model || "" }, model);
/** The council's own level, or the model's top one when it has no such level. null = a model without effort levels. */
function defaultEffort(kind, provider, model) {
  const want = COUNCIL_META[kind].effort;
  const entry = knownEntry(provider, model);
  if (!entry) return want;
  if (!entry.efforts.length) return null;
  return entry.efforts.includes(want) ? want : entry.efforts.filter((e) => e !== "ultra").pop();
}
const preset = (kind, team) => ({
  rounds: COUNCIL_META[kind].rounds, recommend: COUNCIL_META[kind].recommend,
  seats: team.map((s) => ({ id: s.id, provider: s.provider, model: s.model, effort: defaultEffort(kind, s.provider, s.model), enabled: true })),
});
/** Fresh copies of the three default presets. */
export const defaultCouncil = () => ({ presets: Object.fromEntries(COUNCIL_KINDS.map((k) => [k, preset(k, DEFAULT_TEAM)])) });

/** Model turns of the seats: one per round, and the last round of 3 and 5 is two passes. The Queen's summary comes on top. */
export const councilTurns = (rounds, seats) => seats * (rounds > 1 ? rounds + 1 : 1);

/** One saved seat, checked. strict (Settings) throws a readable sentence; lenient (loading a profile) returns null. */
function cleanSeat(raw, seen, strict, where) {
  const no = (why) => { if (strict) throw bad(`${where}: ${why}`); return null; };
  if (!isObj(raw)) return no("a seat must have a model");
  let provider = raw.provider;
  const model = raw.model ?? "";
  if (typeof provider !== "string" || !PROVIDER_RE.test(provider) || provider in {}) return no("a seat has no known CLI");
  if (typeof model !== "string" || (model && (!MODEL_ID_RE.test(model) || model.startsWith("-")))) return no("a seat has an invalid model name");
  if (provider === "claude" && /fable/i.test(model)) provider = "fable"; // Fable has a seat of its own, whatever list it was picked from
  const effort = raw.effort ?? null;
  if (effort !== null && !MODEL_EFFORTS.includes(effort)) return no(`"${String(effort).slice(0, 20)}" is not an effort level`);
  const entry = knownEntry(provider, model);
  if (strict && entry && effort && !entry.efforts.length) throw bad(`${where}: ${entry.label} has no effort setting, so it cannot run at ${EFFORT_NAMES[effort]}`);
  if (strict && entry && effort && entry.efforts.length && !entry.efforts.includes(effort)) throw bad(`${where}: ${entry.label} has no ${EFFORT_NAMES[effort]} effort. It offers ${entry.efforts.map((e) => EFFORT_NAMES[e]).join(", ")}`);
  const tier = savedServiceTier(raw.serviceTier, provider, { strict, where }); // v1.4.0 (MOD-07): a damaged one never costs the seat
  let id = typeof raw.id === "string" && SEAT_ID_RE.test(raw.id) ? raw.id : `${provider}_${seen.size + 1}`.replace(/[^\w.-]/g, "_").slice(0, 40);
  const first = id;
  for (let n = 2; seen.has(id.toLowerCase()); n++) id = `${first.slice(0, 36)}_${n}`; // "Opus" and "opus" are one name to the seats that vote for it
  seen.add(id.toLowerCase());
  return { id, provider, model, effort: entry && !entry.efforts.length ? null : effort, enabled: raw.enabled !== false, ...tier };
}

function cleanPreset(kind, raw, strict) {
  const base = preset(kind, DEFAULT_TEAM);
  const name = COUNCIL_META[kind].name;
  if (!isObj(raw)) { if (strict) throw bad(`${name}: the settings are not readable`); return base; }
  const rounds = COUNCIL_ROUND_CHOICES.includes(raw.rounds) ? raw.rounds : base.rounds;
  if (strict && raw.rounds !== undefined && rounds !== raw.rounds) throw bad(`${name}: rounds must be 1, 3 or 5`);
  let recommend = RECOMMEND_CHOICES.includes(raw.recommend) ? raw.recommend : base.recommend;
  if (kind === "qrc") recommend = "never"; // HST-20
  if (strict && Array.isArray(raw.seats) && raw.seats.length > MAX_COUNCIL_SEATS) throw bad(`${name}: at most ${MAX_COUNCIL_SEATS} models`);
  const seen = new Set();
  const seats = Array.isArray(raw.seats) ? raw.seats.slice(0, MAX_COUNCIL_SEATS).map((s) => cleanSeat(s, seen, strict, name)).filter(Boolean) : base.seats;
  if (seats.filter((s) => s.enabled).length < MIN_COUNCIL_SEATS) {
    if (strict) throw bad(`${name}: keep at least ${MIN_COUNCIL_SEATS} models switched on`);
    topUp(kind, seats, seen);
  }
  return { rounds, recommend, seats };
}
/** A damaged or one-seat list gets default models until two can sit: one model is never a council (HST-22). */
function topUp(kind, seats, seen) {
  for (const s of preset(kind, DEFAULT_TEAM).seats) {
    if (seats.filter((x) => x.enabled).length >= MIN_COUNCIL_SEATS) return;
    if (seats.some((x) => x.enabled && x.provider === s.provider)) continue;
    let id = s.id;
    while (seen.has(id.toLowerCase())) id += "_2";
    seen.add(id.toLowerCase());
    seats.push({ ...s, id });
  }
}

/** A seat list from before v2.13.0 (plain CLI ids) as a team: every model the user picked stays, on its CLI's own default model. */
export function teamFromLegacy(ids) {
  return Object.fromEntries(COUNCIL_KINDS.map((kind) => {
    const seen = new Set();
    const seats = [...new Set(ids)].filter((id) => PROVIDER_RE.test(id)).slice(0, MAX_COUNCIL_SEATS).map((id) => cleanSeat({ id: id.replace(/[^\w.-]/g, "_"), provider: id, model: "", effort: defaultEffort(kind, id, ""), enabled: true }, seen, false, "")).filter(Boolean);
    topUp(kind, seats, seen);
    return [kind, { ...preset(kind, []), seats }];
  }));
}

/**
 * The one validator of every council setting (HST-22). Returns { presets: { fac, hc, qrc } }.
 * strict = a save from Settings: anything wrong throws a sentence for the user. Lenient = loading a profile: a saved v2.12 list
 * the user edited becomes a custom team, an untouched one gets the new defaults, a damaged part falls back.
 */
export function normalizeCouncil(raw, { strict = false, base = null, userEdited = null } = {}) {
  if (strict && !isObj(raw)) throw bad("council must be an object");
  const c = isObj(raw) ? raw : {};
  if (c.presets !== undefined) {
    if (strict && !isObj(c.presets)) throw bad("council.presets must be an object");
    const cur = isObj(base?.presets) ? base.presets : defaultCouncil().presets;
    return { presets: Object.fromEntries(COUNCIL_KINDS.map((k) => [k, cleanPreset(k, c.presets?.[k] ?? cur[k], strict && c.presets?.[k] !== undefined)])) };
  }
  if (c.seats !== undefined) {
    if (!Array.isArray(c.seats) || c.seats.length > MAX_COUNCIL_SEATS || !c.seats.every((x) => typeof x === "string" && /^[\w:.-]{1,64}$/.test(x))) {
      if (strict) throw bad("council.seats must be a list of provider ids");
      return defaultCouncil();
    }
    const untouched = !c.seats.length || (userEdited !== true && LEGACY_SEATS.includes(c.seats.join()));
    return untouched ? defaultCouncil() : { presets: teamFromLegacy(c.seats) };
  }
  return isObj(base?.presets) ? { presets: structuredClone(base.presets) } : defaultCouncil();
}
/** Did the user change anything compared with the defaults? */
export const isCustomCouncil = (council) => JSON.stringify(council?.presets) !== JSON.stringify(defaultCouncil().presets);

// ==== Seats — who can sit right now, and why somebody cannot ====
/** The model family that wrote something: two ids of the same family are the same author, whatever CLI ran them. */
export function modelFamily(idOrModel) {
  const s = String(idOrModel || "").toLowerCase();
  for (const f of ["fable", "sonnet", "haiku"]) if (s.includes(f)) return f;
  if (/opus|^g?claude$/.test(s)) return "opus";
  if (/codex|astra|^gpt/.test(s)) return "codex";
  if (/gemini|neon/.test(s)) return "gemini";
  return s;
}
/** Why a seat's CLI cannot be used for a council (null = it can). quotaBlocked(provider) answers from live quota. */
export function providerBlock(p, quotaBlocked = () => false) {
  if (!p) return "not installed";
  if (p.needsSignIn === true) return "signed out";
  if (p.needsApiKey === true) return "needs an API key";
  if (p.available === false) return "not installed";
  if (p.enabled === false) return "switched off";
  if (p.noReadOnly === true) return p.readOnlyReason || "no read-only mode"; // v2.17.0 (MED-11): a council only reads
  if (p.prio === "save") return "on SAVE";
  return quotaBlocked(p) ? "out of quota" : null;
}
function modelBlock(p, model) {
  if (model && [...(p.blockedModels || []), ...(p.unlistedModels || [])].includes(model)) return "this version of the CLI does not offer it";
  return null;
}

/**
 * Who sits in this council right now. builders: [{ provider, model }] of the models that wrote the code (code_check only).
 * -> { kind, name, stage, rounds, seats, out: [{ id, label, reason }], turns, queenSummary, canStart, problem }
 */
export function resolveCouncil({ kind = "hc", stage = "planning", council = null, providers = null, builders = [], quotaBlocked = () => false } = {}) {
  if (!COUNCIL_KINDS.includes(kind)) throw bad("unknown council");
  if (!COUNCIL_STAGES.includes(stage)) throw bad("unknown council stage");
  const cfg = normalizeCouncil(council).presets[kind];
  const meta = COUNCIL_META[kind];
  const known = providers && Object.keys(providers).length > 0; // empty = the CLI scan has not reported yet
  const wrote = new Set(stage === "code_check" ? builders.map((b) => modelFamily(b.model || providers?.[b.provider]?.model || b.provider)) : []);
  const seats = [];
  const out = [];
  for (const s of cfg.seats.filter((x) => x.enabled)) {
    const p = own(providers, s.provider);
    const model = s.model || p?.model || own(PROVIDER_CATALOG, s.provider)?.model || "";
    const entry = p ? seatModelEntry(p, model) : knownEntry(s.provider, model);
    const label = entry?.label || model || p?.label || own(PROVIDER_CATALOG, s.provider)?.label || s.provider;
    let reason = null;
    if (wrote.has(modelFamily(model || s.provider))) reason = "built this code";
    else if (known) reason = providerBlock(p, quotaBlocked) || modelBlock(p, model) || pictureBlock(stage, p);
    if (!reason && s.effort && entry?.efforts.length && !entry.efforts.includes(s.effort)) reason = `has no ${EFFORT_NAMES[s.effort]} effort`;
    if (reason) out.push({ id: s.id, label, reason, builder: reason === "built this code" });
    else seats.push({ id: s.id, provider: s.provider, model, label, effort: entry && !entry.efforts.length ? null : s.effort || entry?.defaultEffort || null, quietMs: meta.quietMs, ...(s.serviceTier ? { serviceTier: s.serviceTier } : {}) });
  }
  // two seats of one model keep apart by their number, so nobody mixes up their answers
  const count = new Map();
  for (const s of seats) count.set(s.label, (count.get(s.label) || 0) + 1);
  const nth = new Map();
  for (const s of seats) if (count.get(s.label) > 1) { const n = (nth.get(s.label) || 0) + 1; nth.set(s.label, n); s.label = `${s.label} (${n})`; }
  const canStart = seats.length >= MIN_COUNCIL_SEATS;
  const problem = canStart ? null : stage === "code_check" && out.some((o) => o.builder)
    ? `Only ${seats.length || "no"} model${seats.length === 1 ? "" : "s"} can check this code, because the models that built it sit out. Add a model that did not build it in Settings.`
    : `Only ${seats.length || "no"} model${seats.length === 1 ? "" : "s"} can sit right now. A council needs at least ${MIN_COUNCIL_SEATS}.`;
  return { kind, name: meta.name, short: meta.short, stage, rounds: cfg.rounds, seats, out, turns: councilTurns(cfg.rounds, seats.length), queenSummary: cfg.rounds === 1, canStart, problem };
}

/** Every model Royal-Swarm can reach, grouped by CLI, with the reason beside each one that cannot sit in a council. */
export function councilModels(providers = {}, { quotaBlocked = () => false } = {}) {
  const provs = providers || {};
  const groups = buildModelCatalog(provs).map((g) => ({
    cli: g.cli, label: g.label, icon: g.icon,
    models: g.models.map((m) => {
      const provider = m.providerId === "claude" && /fable/i.test(m.model) ? "fable" : m.providerId;
      const p = provs[provider];
      return { key: `${provider}::${m.model}`, provider, model: m.model, label: m.label, efforts: m.efforts, defaultEffort: m.defaultEffort, ...(m.speedTiers ? { speedTiers: m.speedTiers, speedup: m.speedup } : {}), reason: providerBlock(p, quotaBlocked) || modelBlock(p, m.model) };
    }),
  }));
  const listed = new Set(groups.flatMap((g) => g.models.map((m) => m.provider)));
  for (const p of Object.values(provs)) // Cursor, Grok and other added CLIs that keep their own model list
    if (p?.id && !listed.has(p.id) && p.id !== "fable" && PROVIDER_RE.test(p.id))
      groups.push({ cli: p.id, label: p.label || p.id, icon: "neutral", models: [{ key: `${p.id}::${p.model || ""}`, provider: p.id, model: p.model || "", label: p.model || `${p.label || p.id} (default)`, efforts: [], defaultEffort: null, reason: providerBlock(p, quotaBlocked) }] });
  return groups;
}

// ==== Recommendation — small and safe gets FAC, everything else HC, and never QRC (HST-20) ====
const RISK_RE = /\b(?:auth\w*|login|password|secret|token|credential|encrypt\w*|crypto\w*|payment|billing|security|permission|migrat\w*|schema|database|delet\w*|drop|remov\w*|release|publish|deploy|installer|updater?|refactor\w*|rewrite|architecture|concurren\w*|race condition|gpu|multiplayer|server)\b/i;
/** -> { kind: "fac" | "hc" | null, reason }. files / lines describe the change under review (0 = unknown). */
export function recommendCouncil({ stage = "planning", text = "", files = 0, lines = 0, council = null } = {}) {
  const { presets } = normalizeCouncil(council);
  const risk = RISK_RE.exec(String(text || ""))?.[0] || "";
  const big = files > 5 || lines > 200 || String(text || "").length > 1500;
  const size = risk || big ? "normal" : "small";
  const why = risk ? `it touches something risky ("${risk.toLowerCase()}")` : big ? (stage === "code_check" ? "it is a bigger change" : "it is a bigger question") : "it is small and low-risk";
  const fits = (k) => presets[k].recommend === size || presets[k].recommend === "any";
  const kind = (size === "small" ? ["fac", "hc"] : ["hc", "fac"]).find(fits) || null;
  return { kind, reason: kind ? `${COUNCIL_META[kind].name} fits because ${why}.` : "" };
}
