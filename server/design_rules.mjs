// docs/DESIGN_RULES.md as data (single parser for the guard suite AND the worker prompt builder).
//
// Shared contract: `## Mechanism: <Name>` sections; every rule is `### <RULE-ID>: <Title>` followed by
// `- Applies-To:` (comma-separated path globs), `- Guard:` (`<guard-file-stem>:<check-id>` or `MANUAL`), `- Rule:` and
// optional `- Safe-Wrapper:` and `- Exceptions:` lines. At most MANUAL_CAP rules may be MANUAL.
// v2.9.0: `- Exceptions:` = "`predicate_id` (what is allowed); `other_id` (...)". Rules of EXCEPTIONS_REQUIRED_RE must have one.
//
// Exposes:
//  - parseDesignRules(text) / validateDesignRules(parsed)          (doc_sync guard + tests)
//  - resolveDesignRulesForTask({ projectPath, item })            (worker prompt builder: only the matching rules + builder cards)
//  - parseBuilderCards(text) / builderCardProblems(parsed)        (docs/BUILDER_CARDS.md: short checks per area, never rules)
//  - checkFixGuardGate(results, { projectPath })                  (completion audit for `fix` bees)
import fs from "node:fs";
import path from "node:path";

export const BUILDER_CARDS_DOC = "docs/BUILDER_CARDS.md";
export const DESIGN_RULES_DOC = "docs/DESIGN_RULES.md";
export const GUARDS_DIR = "tests/guards";
export const MANUAL_CAP = 5;
export const GUARD_ID_RE = /^[a-z0-9_]+:[a-z0-9][a-z0-9-]*$/;
/** Rules that are never absolute: they name their exceptions (MTH-01). */
export const EXCEPTIONS_REQUIRED_RE = /^(?:WRK-23|MTH-\d+)$/;
const EXCEPTION_RE = /^`([a-z][a-z0-9_]{2,63})`\s*(?:\([^()]+\))?$/;
export const NO_NEW_GUARD_MARK = "NO_NEW_GUARD_REASON:";
const NO_NEW_GUARD_RE = /NO_NEW_GUARD_REASON:([^\r\n]*)/g;

/** Bee task types that edit code and therefore get design rules in their brief. */
export const RULE_TASK_TYPES = Object.freeze(["code", "fix", "build", "test", "boilerplate"]);

/** Plain task-text keywords that pull in a whole mechanism (word-boundary, case-insensitive). */
export const MECHANISM_KEYWORDS = Object.freeze({
  "Windows & GPU": ["webview2", "webview", "gpu", "dwm", "hwnd", "win32", "compositor", "compositing", "transparent window", "flicker", "glitch", "black screen", "popout", "backdrop-filter", "will-change", "pinch"],
  "Menus & Overlays": ["menu", "menus", "context menu", "popover", "overlay", "overlays", "tooltip", "tooltips", "toast", "airspace", "modal", "dock-head", "browser bar", "chevron", "divider", "dividers"],
  "Background Commands": ["spawn", "child process", "subprocess", "console window", "conhost", "powershell", "cmd.exe", "execfile", "windowshide", "creation_flags", "create_no_window"],
  Audio: ["audio", "volume mixer", "sound", "audio session"],
  "Startup & Updates": ["splash", "startup", "boot", "updater", "update installer", "installer", "nsis", "handoff", "reveal", "auto-update"],
  Settings: ["setting", "settings", "hardware acceleration", "aspect ratio", "layout profile", "preferences"],
  Workers: ["orchestrator", "worker prompt", "worker brief", "completion gate", "completion audit", "guard suite", "design rules", "design_rules", "run_guards", "queen bee", "worktree", "worktrees"],
  "Hive Studio": ["hive studio", "department lead", "department leads", "pollen queue", "wax seal", "scoped snapshot", "scoped snapshots"],
  "Production Methods": ["production contract", "production gate", "production method", "proof seal", "placeholder art", "method contract", "methods.json"],
  "Honey Climb": ["honey climb", "ever-buzz", "climb spec"],
  Telemetry: ["telemetry", "usage bar", "usage bars", "live usage", "usage window", "usage windows"],
  "App Actions": ["app action", "app actions", "action card", "action cards", "app_lookup", "app_actions", "app setting registry", "ask queen bee"],
  "Media Studio": ["media studio", "storyboard", "comfyui", "higgsfield", "motion sketch", "spend gate", "gpu lease"],
  "Royal-Sky": ["royal-sky", "royal sky", "royal_sky", "safetygate", "safety gate", "reticle", "sendinput", "screen capture"],
  "Model Catalog": ["model catalog", "models.json", "model picker", "agy models", "model refresh", "seat model", "model pin", "model pins"],
  "Data & Isolation": ["backup", "restore", "compact", "compaction", "shutdown", "flush", "vault", "browser-data", "browser import", "private tab", "incognito", "autofill", "diff comment", "draft", "planned.md"],
});

const MAX_RULES = 16;
const MAX_BLOCK_CHARS = 4000;
/** Limits of docs/BUILDER_CARDS.md. A new bullet replaces an old one. */
export const CARD_LIMITS = Object.freeze({ cards: 7, bullets: 6, chars: 700, perBee: 2 });

// ------------------------------------------------------------------------------------------------ parsing

const clean = (s) => String(s || "").replace(/`/g, "").trim();
/** v1.2.1: s without these signs at its end. A pattern like /[.,]+$/ takes far too long on a long run that is not at the end. */
function trimEndSigns(s, signs) {
  let n = s.length;
  while (n > 0 && signs.includes(s[n - 1])) n--;
  return s.slice(0, n);
}

/**
 * Parse the doc. Returns { mechanisms: [{ name, rules }], rules: [{ id, title, mechanism, appliesTo, guard, manual,
 * rule, safeWrapper, exceptions: [predicate id] | null, line }], errors: [string] } (errors = structural problems found while reading).
 */
export function parseDesignRules(text) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const mechanisms = [];
  const rules = [];
  const errors = [];
  let mech = null;
  let rule = null;
  let fence = false;
  lines.forEach((raw, i) => {
    if (/^\s*```/.test(raw)) { fence = !fence; return; }
    if (fence) return;
    const m = /^##\s+Mechanism:(.*)$/.exec(raw); const name = m?.[1].trim();
    if (name) { mech = { name, rules: [] }; mechanisms.push(mech); rule = null; return; }
    if (/^##\s/.test(raw)) { mech = null; rule = null; return; }
    const h = /^###\s+([A-Z][A-Z0-9]*-[0-9][A-Za-z0-9]*):(.*)$/.exec(raw); const title = h?.[2].trim();
    if (title) {
      rule = { id: h[1], title, mechanism: mech ? mech.name : "", appliesTo: [], guard: "", manual: false, rule: "", safeWrapper: "", exceptions: null, exceptionsText: "", line: i + 1 };
      if (!mech) errors.push(`line ${i + 1}: rule ${h[1]} is outside a '## Mechanism:' section`);
      else mech.rules.push(rule);
      rules.push(rule);
      return;
    }
    if (/^###\s/.test(raw)) {
      if (mech) errors.push(`line ${i + 1}: heading is not '### <RULE-ID>: <Title>': ${raw.trim().slice(0, 80)}`);
      rule = null;
      return;
    }
    if (!rule) return;
    const md = /^\s*(?:[-*]\s+)?(?:\*\*)?(Applies-To|Guard|Rule|Safe-Wrapper|Exceptions)(?:\*\*)?:\s*(.*)$/i.exec(raw);
    if (!md) return;
    const key = md[1].toLowerCase();
    const value = md[2].trim();
    if (key === "applies-to") rule.appliesTo = value.split(",").map(clean).filter(Boolean);
    else if (key === "guard") { rule.guard = clean(value); rule.manual = /^MANUAL$/i.test(rule.guard); }
    else if (key === "rule") rule.rule = value;
    else if (key === "exceptions") {
      if (rule.exceptions) errors.push(`${rule.id}: two Exceptions lines`);
      const parts = value.split(";").map((s) => s.trim().replace(/\.$/, "")).filter(Boolean); const ids = parts.map((s) => EXCEPTION_RE.exec(s)?.[1] || null);
      if (!parts.length || ids.includes(null)) errors.push(`${rule.id}: Exceptions must be "\`predicate_id\` (what is allowed); ..."`);
      rule.exceptions = ids.filter(Boolean); rule.exceptionsText = value;
    }
    else rule.safeWrapper = value;
  });
  return { mechanisms, rules, errors };
}

/** Contract checks: unique ids, required fields, guard id format, MANUAL cap, exceptions (predicates = the known ids). Returns { errors, manualCount }. */
export function validateDesignRules(parsed, { manualCap = MANUAL_CAP, predicates = null } = {}) {
  const errors = [...(parsed?.errors || [])];
  const rules = parsed?.rules || [];
  if (!rules.length) errors.push("no rules found (expected '### <RULE-ID>: <Title>' under '## Mechanism:' sections)");
  const seen = new Set();
  for (const r of rules) {
    if (seen.has(r.id)) errors.push(`${r.id}: duplicate rule id`);
    seen.add(r.id);
    if (!r.appliesTo.length) errors.push(`${r.id}: missing Applies-To`);
    if (!r.guard) errors.push(`${r.id}: missing Guard`);
    else if (!r.manual && !GUARD_ID_RE.test(r.guard)) errors.push(`${r.id}: Guard '${r.guard}' is not '<guard-file-stem>:<check-id>' or MANUAL`);
    if (!r.rule) errors.push(`${r.id}: missing Rule`);
    if (EXCEPTIONS_REQUIRED_RE.test(r.id) && !r.exceptions?.length) errors.push(`${r.id}: missing Exceptions`);
    for (const x of r.exceptions || []) if (predicates && !predicates.includes(x)) errors.push(`${r.id}: unknown exception '${x}' (server/methods.mjs PREDICATES)`);
  }
  const manualCount = rules.filter((r) => r.manual).length;
  if (manualCount > manualCap) errors.push(`${manualCount} MANUAL rules (cap ${manualCap})`);
  return { errors, manualCount };
}

// ------------------------------------------------------------------------------------------------ matching

/** Repo-style path: forward slashes, no leading ./, no trailing /, lower case. */
export function normalizeRulePath(p) {
  return String(p || "").trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\.\//, "").replace(/\/$/, "").toLowerCase();
}

const globCache = new Map();
const ANY = "**"; const FOLDERS = "**/";
/**
 * Glob -> { test(path) } for the whole path (`**` any depth, `*` one segment, `?` one char). v1.2.1: no RegExp any more. That one tried every way to
 * share the path between the wildcards and never came back from a pattern with ten of them. Here every sign of the path is read once, with
 * the set of places in the pattern that can be reached so far.
 */
export function globToRegExp(glob) {
  const g = normalizeRulePath(glob);
  if (globCache.has(g)) return globCache.get(g);
  const parts = [];
  for (let i = 0; i < g.length; i++) {
    if (g.startsWith(FOLDERS, i)) { parts.push(FOLDERS); i += 2; } else if (g.startsWith(ANY, i)) { parts.push(ANY); i += 1; } else parts.push(g[i]);
  }
  const wild = parts.findIndex((p) => p[0] === "*" || p === "?");
  const matcher = { test: wild < 0 ? (s) => String(s) === g : (s) => String(s).startsWith(g.slice(0, wild)) && matchParts(parts.slice(wild), String(s).slice(wild)) };
  globCache.set(g, matcher);
  return matcher;
}
function matchParts(parts, s) {
  let now = new Set();
  /** Place p is reached. A wildcard may also stand for nothing, so the place behind it is reached too. */
  const reach = (set, p) => { while (!set.has(p)) { set.add(p); if (parts[p]?.[0] !== "*") break; p++; } };
  reach(now, 0);
  for (let i = 0; i < s.length && now.size; i++) {
    const c = s[i]; const next = new Set();
    for (const p of now) {
      const part = parts[p];
      if (part === ANY || (part === "*" && c !== "/")) reach(next, p);
      else if (part === FOLDERS) { next.add(p); if (c === "/") reach(next, p + 1); } // what is behind it starts only after a "/"
      else if (part === c || (part === "?" && c !== "/")) reach(next, p + 1);
    }
    now = next;
  }
  return now.has(parts.length);
}

const literalPrefix = (glob) => { const g = normalizeRulePath(glob); const i = g.search(/[*?]/); return i < 0 ? g : g.slice(0, i); };

/**
 * True when a touched path (file or folder, repo-relative or absolute) falls under an Applies-To glob. Absolute paths
 * are tried at every segment boundary, a folder claim matches the rules for files inside it, and a bare file name
 * matches a glob whose last segment is that exact name.
 */
export function pathMatchesGlob(p, glob) {
  const n = normalizeRulePath(p);
  if (!n) return false;
  const re = globToRegExp(glob);
  const prefix = literalPrefix(glob);
  const segs = n.split("/");
  for (let i = 0; i < segs.length; i++) {
    const s = segs.slice(i).join("/");
    if (!s || /^[a-z]:$/.test(s)) continue;
    if (re.test(s)) return true;
    if (prefix && (prefix === s || prefix.startsWith(`${s}/`))) return true; // a folder claim covers the files inside
  }
  if (!n.includes("/")) {
    const last = normalizeRulePath(glob).split("/").pop();
    if (last && !/[*?]/.test(last) && last === n) return true;
  }
  return false;
}

// v1.1.10: "(?=(x*))\1" takes a whole name at once and never gives a part of it back, and a name is only started at its first character. So the
// time grows with the length of the text, also for 40,000 characters without a space.
const URL_TOKEN_RE = /(?<![a-z0-9+.-])(?=([a-z0-9+.-]+))\1:\/\/\S+/gi;
const PATH_TOKEN_RE = /(?:(?<!\w)[A-Za-z]:|(?<![\w.\-]))(?=([\w.\-]*))\1(?:[\\/][\w.\-*]+)+|(?<![\w\-])(?=([\w\-]+))\2\.(?:mjs|cjs|js|rs|css|html|json|md|nsh|nsi|toml|ps1)\b/g;
/** No path is longer than this. */
const MAX_PATH_CHARS = 4096;
/** File / folder paths mentioned in free text (relative, absolute or a bare file name with a code extension). */
export function extractPaths(text) {
  const out = new Set();
  const noUrls = String(text || "").replace(URL_TOKEN_RE, " "); // URLs are never project files
  for (const m of noUrls.matchAll(PATH_TOKEN_RE)) {
    const t = trimEndSigns(m[0], ".,;:)");
    if (t.length > 1 && t.length <= MAX_PATH_CHARS) out.add(t);
  }
  return [...out];
}

const kwCache = new Map();
function keywordRe(word) {
  if (!kwCache.has(word)) kwCache.set(word, new RegExp(`(?:^|[^a-z0-9_])${word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9_])`, "i"));
  return kwCache.get(word);
}

/** Mechanism names whose keywords appear in the text. */
export function mechanismsForText(text, keywords = MECHANISM_KEYWORDS) {
  const t = String(text || "");
  return Object.keys(keywords).filter((name) => keywords[name].some((w) => keywordRe(w).test(t)));
}

/** Does this path name exactly the file of a glob without wildcards? A folder claim does not. */
function isExactFile(p, glob) {
  const g = normalizeRulePath(glob); const n = normalizeRulePath(p);
  return !/[*?]/.test(g) && (n === g || n.endsWith(`/${g}`) || (!n.includes("/") && g.endsWith(`/${n}`)));
}

/**
 * Pick the rules that apply to a task. paths = owned / mentioned files and folders, text = task text.
 * Returns { rules, ranked, matchedIds, mode: "path" | "keyword" | "mixed" | "fallback", byPath: Set<id>, mechanisms: string[] }.
 * rules: at most MAX_RULES, in document order. ranked: every match, the most specific first.
 */
export function matchRules(parsed, { paths = [], text = "" } = {}) {
  const rules = parsed?.rules || [];
  const byPath = new Set();
  for (const r of rules) if (paths.some((p) => r.appliesTo.some((g) => pathMatchesGlob(p, g)))) byPath.add(r.id);
  const mechs = mechanismsForText(text);
  const byKw = new Set(rules.filter((r) => mechs.includes(r.mechanism)).map((r) => r.id));
  const all = rules.filter((r) => byPath.has(r.id) || byKw.has(r.id));
  if (!all.length) return { rules: [], ranked: [], matchedIds: [], mode: "fallback", byPath, mechanisms: mechs };
  // MANUAL rules come first: no guard would catch what the bee was not told. Then the closer a rule is to the files, the earlier.
  const rankOf = (r) => {
    if (r.manual) return 0;
    if (!byPath.has(r.id)) return 4;
    if (byKw.has(r.id)) return 1;
    return paths.some((p) => r.appliesTo.some((g) => isExactFile(p, g))) ? 2 : 3;
  };
  const ranked = all.map((r, at) => ({ r, at, rank: rankOf(r) })).sort((a, b) => a.rank - b.rank || a.r.appliesTo.length - b.r.appliesTo.length || a.at - b.at).map((x) => x.r);
  const chosen = new Set(ranked.slice(0, MAX_RULES));
  const mode = byPath.size && byKw.size ? "mixed" : byPath.size ? "path" : "keyword";
  return { rules: all.filter((r) => chosen.has(r)), ranked, matchedIds: all.map((r) => r.id), mode, byPath, mechanisms: mechs };
}

// ------------------------------------------------------------------------------------------------ builder cards

/** docs/BUILDER_CARDS.md: `## Card: NAME`, one `- Files:` line of globs, then the checks as bullets. Returns { cards: [{ name, files, bullets }] }. */
export function parseBuilderCards(text) {
  const cards = [];
  let card = null;
  for (const raw of String(text || "").replace(/\r\n?/g, "\n").split("\n")) {
    const h = /^##\s+Card:\s*(\S+)\s*$/.exec(raw);
    if (h) { card = { name: h[1], files: [], bullets: [] }; cards.push(card); continue; }
    if (/^#/.test(raw)) { card = null; continue; }
    if (!card || !raw.startsWith("- ")) continue;
    const line = raw.slice(2).trim();
    if (line.startsWith("Files:")) card.files.push(...line.slice(6).split(",").map(clean).filter(Boolean));
    else if (line) card.bullets.push(line);
  }
  return { cards };
}

/** The lines of one card in a brief. A card over its limits loses its last bullets, so it can never push the rules out. */
function cardLines(card) {
  const lines = [`Card ${card.name.slice(0, 20)}:`];
  let size = lines[0].length;
  for (const b of card.bullets.slice(0, CARD_LIMITS.bullets)) {
    size += b.length + 3;
    if (size > CARD_LIMITS.chars) break;
    lines.push(`- ${b}`);
  }
  return lines;
}

/** Everything wrong with the page. files: the paths of the repository, to find a glob that names nothing any more. */
export function builderCardProblems(parsed, files = null) {
  const out = [];
  const cards = parsed?.cards || [];
  if (!cards.length || cards.length > CARD_LIMITS.cards) out.push(`${cards.length} cards (1 to ${CARD_LIMITS.cards})`);
  if (new Set(cards.map((c) => c.name)).size !== cards.length) out.push("two cards have the same name");
  for (const c of cards) {
    if (!c.files.length) out.push(`${c.name}: no Files line`);
    if (!c.bullets.length || c.bullets.length > CARD_LIMITS.bullets) out.push(`${c.name}: ${c.bullets.length} bullets (1 to ${CARD_LIMITS.bullets}); a new one replaces an old one`);
    const size = [`Card ${c.name}:`, ...c.bullets.map((b) => `- ${b}`)].join("\n").length;
    if (size > CARD_LIMITS.chars) out.push(`${c.name}: ${size} characters (at most ${CARD_LIMITS.chars})`);
    if (files) for (const g of c.files) { const re = globToRegExp(g); if (!files.some((f) => re.test(f.toLowerCase()))) out.push(`${c.name}: '${g}' matches no file`); }
  }
  return out;
}

const cardCovers = (card, p) => card.files.some((g) => pathMatchesGlob(p, g));

/** Every card for these paths, the best first: most owned files, then most files named in the task, then the order of the page. */
function rankCards(parsed, owns, named) {
  const hits = (card, paths) => paths.filter((p) => cardCovers(card, p)).length;
  return (parsed?.cards || []).map((card, at) => ({ card, at, own: hits(card, owns), named: hits(card, named) })).filter((x) => x.own + x.named > 0 && x.card.bullets.length)
    .sort((a, b) => b.own - a.own || b.named - a.named || a.at - b.at).map((x) => x.card);
}

// ------------------------------------------------------------------------------------------------ prompt block

const FIX_GATE_LINE = `Fix gate: if this bug class can come back, add or extend its rule in ${DESIGN_RULES_DOC} and a check in ${GUARDS_DIR}/; for a one-off, non-reusable fix end your final report with \`${NO_NEW_GUARD_MARK} <why>\`.`;
const SIBLING_LINE = "Search for every other place that uses the same mechanism. Report each as fixed or not affected.";
const SHORT_NOTE = `Some rules are shortened (\u2026). Before you edit files of such a rule, or of one named by its ID only, read that rule in full in ${DESIGN_RULES_DOC}.`;
const SHORT_WIDTHS = Object.freeze([240, 200, 160]); // the widest one at which every chosen rule has its line
const MORE_LINE_CHARS = 340;

/** At most n characters, cut at a word, with an ellipsis when something is missing. */
function shorten(text, n) {
  const s = String(text || "");
  if (s.length <= n) return s;
  const cut = s.slice(0, Math.max(0, n - 1)).replace(/[\uD800-\uDBFF]$/, "");
  const word = cut.lastIndexOf(" ");
  return `${(word > n / 2 ? cut.slice(0, word) : cut).trimEnd()}\u2026`;
}

const fullLines = (r) => [
  `- ${r.id} ${r.title}: ${r.rule}${r.manual ? " [manual check]" : ` [guard ${r.guard}]`}`,
  ...(r.safeWrapper ? [`  Safe wrapper: ${r.safeWrapper}`] : []),
  ...(r.exceptionsText ? [`  Exceptions (only the server or the user grants them): ${r.exceptionsText}`] : []),
];

/** One line: ID, title, the start of the rule, guard, exceptions mark and safe wrapper. Always with an ellipsis. */
function shortLine(r, width) {
  const head = `- ${r.id} ${shorten(r.title, 90)}:`;
  const marks = `${r.manual ? " [manual check]" : ` [guard ${shorten(r.guard, 70)}]`}${r.exceptionsText ? " [has exceptions]" : ""}`;
  const free = width - head.length - marks.length;
  const wrapper = r.safeWrapper && free > 90 ? ` Safe wrapper: ${shorten(r.safeWrapper, Math.min(70, free - 75))}` : "";
  const first = r.rule.split(/(?<=[.!?])\s/, 1)[0];
  const room = free - wrapper.length - 1;
  const said = room < 12 ? "\u2026" : first.length < room && first.length < r.rule.length ? `${first}\u2026` : shorten(r.rule, room);
  return `${head} ${said}${marks}${wrapper}`;
}

/** "Also matched" by ID, bounded. Always ends with the pointer to the page. */
function moreLine(ids) {
  const tail = `\u2026(more rules in ${DESIGN_RULES_DOC})`;
  if (!ids.length) return `- ${tail}`;
  let list = "";
  let n = 0;
  for (; n < ids.length; n++) {
    const next = `${list}${n ? ", " : ""}${ids[n]}`;
    if (`- Also matched: ${next}, +${ids.length} more ${tail}`.length > MORE_LINE_CHARS) break;
    list = next;
  }
  return `- Also matched: ${list}${n < ids.length ? `${n ? ", " : ""}+${ids.length - n} more` : ""} ${tail}`;
}

/** Names in at most n characters: "A, B and 12 more". */
function nameList(names, n) {
  const all = names.join(", ");
  if (all.length <= n) return all;
  let list = "";
  for (let i = 0; i < names.length; i++) {
    const next = `${list}${i ? ", " : ""}${names[i]}`;
    if (`${next} and ${names.length} more`.length > n) return i ? `${list} and ${names.length - i} more` : shorten(all, n);
    list = next;
  }
  return list;
}

/** The brief block, the rules that really stand in it, and those of them that are cut short. Plain text, never longer than MAX_BLOCK_CHARS. */
function renderBlock(match, { taskType, mechanisms, cards }) {
  const rules = match?.rules || [];
  const cardText = cards.length ? [SIBLING_LINE, ...cards.flatMap(cardLines)] : [];
  const tail = ["Before finishing: run `node scripts/run_guards.mjs` (must exit 0).", ...(taskType === "fix" ? [FIX_GATE_LINE] : [])];
  if (!rules.length) {
    const names = mechanisms.length ? mechanisms : ["Windows & GPU, Menus & Overlays, Background Commands, Audio, Startup & Updates, Settings, Workers, Data & Isolation"];
    const page = (list) => [`## Design rules (${DESIGN_RULES_DOC})`, `No mechanism rule matched your files. Before touching ${list} code, read that '## Mechanism:' section first.`, ...cardText, ...tail].join("\n");
    return { block: page(nameList(names, MAX_BLOCK_CHARS - page("").length)), ruleIds: [], shortenedRuleIds: [] }; // v1.2.1: only the names get shorter, never the last lines
  }
  const head = [`## Design rules for this task (auto-selected from ${DESIGN_RULES_DOC} \u2014 follow them before editing)`];
  const ranked = match.ranked || rules;
  const whole = [...head, ...cardText, ...rules.flatMap(fullLines), ...tail].join("\n");
  if (whole.length <= MAX_BLOCK_CHARS && ranked.length <= rules.length) return { block: whole, ruleIds: rules.map((r) => r.id), shortenedRuleIds: [] };

  // Too much: every chosen rule gets a short line, the closest rules first; then full texts come back while there is room.
  const chosen = ranked.filter((r) => rules.includes(r));
  let shown;
  const build = () => [...head, SHORT_NOTE, ...cardText, ...rules.filter((r) => shown.has(r)).flatMap((r) => shown.get(r)), moreLine(ranked.filter((r) => !shown.has(r)).map((r) => r.id)), ...tail].join("\n");
  for (const width of SHORT_WIDTHS) {
    shown = new Map();
    for (const r of chosen) { shown.set(r, [shortLine(r, width)]); if (build().length > MAX_BLOCK_CHARS) shown.delete(r); }
    if (shown.size === chosen.length) break;
  }
  const cut = new Set();
  for (const r of chosen) {
    if (!shown.has(r)) continue;
    const short = shown.get(r);
    shown.set(r, fullLines(r));
    if (build().length > MAX_BLOCK_CHARS) { shown.set(r, short); cut.add(r); }
  }
  const idsOf = (set) => rules.filter((r) => set.has(r)).map((r) => r.id);
  return { block: build(), ruleIds: idsOf(shown), shortenedRuleIds: idsOf(cut) };
}

/** Compact brief block for the matched rules (or the short fallback pointer). */
export function formatDesignRulesBlock(match, { taskType = "code", mechanisms = [], cards = [] } = {}) {
  return renderBlock(match, { taskType, mechanisms, cards }).block;
}

const docCache = new Map(); // abs doc path -> { mtimeMs, size, parsed }

/** A page of the project, parsed and cached by mtime + size, or null when the project does not have it. */
function loadDoc(projectPath, rel, parse, fsImpl) {
  if (!projectPath) return null;
  const file = path.join(String(projectPath), rel);
  let st;
  try { st = fsImpl.statSync(file); } catch { return null; }
  const hit = docCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.parsed;
  let parsed;
  try { parsed = parse(fsImpl.readFileSync(file, "utf8")); } catch { return null; }
  docCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, parsed });
  return parsed;
}

export const loadDesignRules = (projectPath, { fsImpl = fs } = {}) => loadDoc(projectPath, DESIGN_RULES_DOC, parseDesignRules, fsImpl);
export const loadBuilderCards = (projectPath, { fsImpl = fs } = {}) => loadDoc(projectPath, BUILDER_CARDS_DOC, parseBuilderCards, fsImpl);

/** "server/**" and "server/*.mjs" claim the folder "server": a pattern alone would miss the rules of one exact file in it. */
function ownedFolder(owned) {
  const o = String(owned).trim();
  const skip = o.startsWith("\\\\?\\") ? 4 : 0; // the "?" of a long Windows path (\\?\C:\...) is no wildcard
  const wild = o.slice(skip).search(/[*?]/);
  const cut = wild < 0 ? -1 : Math.max(o.lastIndexOf("/", wild + skip), o.lastIndexOf("\\", wild + skip));
  return cut > 0 ? o.slice(0, cut) : o;
}

/**
 * The design-rules block for one bee. Only code-editing bees (RULE_TASK_TYPES, not read-only / scout) get one; a
 * project without docs/DESIGN_RULES.md gets nothing. Returns { block, ruleIds, matchedIds, cardIds, mode } (block "" = add nothing).
 * ruleIds: the rules whose full or short line really stands in the block. matchedIds: every rule that applies.
 * v1.3.1, what the block leaves out: droppedCards (names of matching cards without room), shortenedRuleIds (only a short line),
 * droppedRuleIds (no line) and uncoveredFiles (owned files on no card; empty when the project has no cards).
 * parsed / cards replace the pages of the project; with parsed alone there are no cards.
 */
export function resolveDesignRulesForTask({ projectPath = null, item = {}, parsed = undefined, cards = undefined, fsImpl = fs } = {}) {
  const none = { block: "", ruleIds: [], matchedIds: [], cardIds: [], mode: "none", droppedCards: [], shortenedRuleIds: [], droppedRuleIds: [], uncoveredFiles: [] };
  if (!item || item.readOnly === true || item.role === "scout") return none;
  const taskType = String(item.taskType || "code");
  if (!RULE_TASK_TYPES.includes(taskType)) return none;
  const doc = parsed === undefined ? loadDesignRules(projectPath, { fsImpl }) : parsed;
  if (!doc || !doc.rules?.length) return none;
  const page = cards === undefined && parsed === undefined ? loadBuilderCards(projectPath, { fsImpl }) : cards;
  const text = [item.name, item.task, item.contract].filter((x) => typeof x === "string").join("\n");
  const owns = Array.isArray(item.owns) ? item.owns.map(ownedFolder).filter(Boolean) : [];
  const ownedOnce = owns.filter((p, at) => owns.findIndex((x) => normalizeRulePath(x) === normalizeRulePath(p)) === at);
  const named = extractPaths(text);
  const match = matchRules(doc, { paths: [...owns, ...named], text });
  const ranked = rankCards(page, owns, named);
  const picked = ranked.slice(0, CARD_LIMITS.perBee);
  const out = renderBlock(match, { taskType, mechanisms: doc.mechanisms.map((m) => m.name), cards: picked });
  return {
    block: out.block, ruleIds: out.ruleIds, matchedIds: match.matchedIds, cardIds: picked.map((c) => c.name), mode: match.mode,
    droppedCards: ranked.slice(CARD_LIMITS.perBee).map((c) => c.name),
    shortenedRuleIds: out.shortenedRuleIds,
    droppedRuleIds: match.matchedIds.filter((id) => !out.ruleIds.includes(id)),
    uncoveredFiles: page?.cards?.length ? ownedOnce.filter((p) => !page.cards.some((c) => cardCovers(c, p))) : [],
  };
}

// ------------------------------------------------------------------------------------------------ completion gate

const filePathOf = (f) => normalizeRulePath(typeof f === "string" ? f : f?.path);

/** True for a change that adds regression protection: the rules doc or anything under tests/guards/. */
export function isRegressionProtectionFile(f) {
  const p = filePathOf(f);
  return p === DESIGN_RULES_DOC.toLowerCase() || p.startsWith(`${GUARDS_DIR}/`);
}

/** The `NO_NEW_GUARD_REASON: <why>` text a bee gave, or "" (an empty reason does not count). */
export function noNewGuardReason(text) {
  for (const m of String(text || "").matchAll(NO_NEW_GUARD_RE)) { // v1.2.1: a bee may repeat the instruction first and answer it later
    const why = trimEndSigns(m[1].trim(), "`*_").trim();
    const said = why.replace(/<why>/gi, "");
    if (/[\p{L}\p{N}]/u.test(said)) return why;
  }
  return "";
}

/**
 * v2.1.7 completion gate for `fix` bees. Applies only when the project has docs/DESIGN_RULES.md. Each finished fix
 * bee must have changed docs/DESIGN_RULES.md or tests/guards/ (its worktree diff, else the whole batch's changed
 * files) or given `NO_NEW_GUARD_REASON: <why>`. Returns { applies, gaps, waived, satisfied } — never throws.
 */
export function checkFixGuardGate(results, { projectPath = null, batchFiles = null, exists = fs.existsSync, textOf = (r) => r?.text } = {}) {
  const out = { applies: false, gaps: [], waived: [], satisfied: [] };
  let has = false;
  try { has = Boolean(projectPath) && exists(path.join(String(projectPath), DESIGN_RULES_DOC)); } catch { has = false; }
  if (!has) return out;
  out.applies = true;
  for (const r of Array.isArray(results) ? results : []) {
    if (!r || r.item?.taskType !== "fix" || r.item?.readOnly === true) continue;
    if (r.blocked || r.userStopped || r.stopped || r.ok === false) continue;
    const who = { workerId: r.workerId || null, name: r.name || r.workerId || "fix bee" };
    const own = Array.isArray(r.diffStat?.files) ? r.diffStat.files : null;
    const files = own || (Array.isArray(batchFiles) ? batchFiles : null);
    const touched = (files || []).filter(isRegressionProtectionFile).map(filePathOf);
    if (touched.length) { out.satisfied.push({ ...who, files: touched }); continue; }
    const why = noNewGuardReason(textOf(r));
    if (why) { out.waived.push({ ...who, reason: why.slice(0, 200) }); continue; }
    out.gaps.push({ ...who, filesKnown: Boolean(files) });
  }
  return out;
}

/** Review lines for the gate (empty when nothing is missing). */
export function formatFixGuardGateLines(gate) {
  const lines = [];
  for (const g of gate?.gaps || []) {
    lines.push(`- MISSING REGRESSION GUARD: fix bee ${g.name} changed neither ${DESIGN_RULES_DOC} nor ${GUARDS_DIR}/ and gave no ${NO_NEW_GUARD_MARK} note${g.filesKnown ? "" : " (its changed files were not visible)"}`);
  }
  for (const w of gate?.waived || []) lines.push(`- no new guard (${w.name}): ${w.reason}`);
  return lines;
}
