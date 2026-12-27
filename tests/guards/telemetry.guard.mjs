// Mechanism: Telemetry — a live usage read decides window by window (docs/DESIGN_RULES.md TEL-01).
// Static checks plus pure self-tests only: full reads, restarts and the server route live in tests/v2100_live_quota.test.mjs.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = { id: "telemetry", mechanism: "Telemetry", rules: ["telemetry:live-quota-authority"] };

const TEL = "server/telemetry.mjs"; const CODEX = "server/codex_oauth_usage.mjs"; const CLAUDE = "server/claude_oauth_usage.mjs"; const CHART = "web/usage_chart.js";
const fn = (src, name) => {
  const m = new RegExp(`\\n(?:export\\s+)?(?:async\\s+)?function ${name}\\(`).exec(src);
  if (!m) return "";
  const close = matchParen(src, src.indexOf("(", m.index));
  return close < 0 ? "" : blockAfter(src, close);
};
/** Any call that could change a file: fs.writeFileSync(), fs.promises.rename(), rm(), ... */
const FILE_WRITE_RE = /\b(?:writeFile|appendFile|rename|copyFile|cp|unlink|rm|rmdir|truncate|ftruncate|chmod|utimes|link|symlink|mkdir|write)(?:Sync|WithRetry)?\s*\(|\bcreateWriteStream\b|\b(?:open|openSync)\s*\(/;
const PER_WINDOW = ["Pct", "ResetsAt", "At", "Source", "LiveAt", "AbsentAt"];

export async function run(ctx) {
  const problems = [];
  const need = (ok, message) => { if (!ok) problems.push(message); };
  const src = (rel) => stripJsComments(ctx.text(rel) || "");
  const tel = src(TEL); const codex = src(CODEX); const claude = src(CLAUDE);
  const mod = (rel) => import(pathToFileURL(path.join(ctx.root, rel)).href);

  // one classifier for every Codex source
  need(/classifyCodexWindows\(rl\)/.test(fn(tel, "codexLocalReading")) && !/\.(?:primary|secondary)\b/.test(fn(tel, "codexLocalReading")), `${TEL}: rollouts and the override file must go through classifyCodexWindows()`);
  need(/classifyCodexWindows\(json\.rate_limit/.test(fn(codex, "parseCodexOauthUsage")), `${CODEX}: the live answer must go through classifyCodexWindows()`);
  need(/seconds\.every\(\(s\) => s == null\)/.test(fn(codex, "classifyCodexWindows")), `${CODEX}: the position of a window counts only when neither slot has a length`);
  for (const f of ctx.list({ under: "server", ext: [".mjs"] })) {
    const rel = typeof f === "string" ? f : f.rel;
    if (rel !== CODEX) need(!/limit_window_seconds|window_minutes|\b(?:primary|secondary)_window\b/.test(src(rel)), `${rel}: Codex windows are read in ${CODEX} only`);
  }

  // one reconciler, and every window keeps its own time, source and live floor
  for (const name of ["readCodexRateLimits", "collectRawReadings", "fillFromCache", "mergeClaudeReadings", "updateUsageCache"]) need(/\bpickWindowValue\(/.test(fn(tel, name)), `${TEL}: ${name}() must choose through pickWindowValue()`);
  const keys = /const CACHE_KEYS = \[([^\]]*)\]/.exec(tel)?.[1] || "";
  const load = fn(tel, "loadUsageCache"); const build = fn(tel, "buildTelemetry"); const browser = fn(tel, "fillFromBrowser");
  for (const win of ["weekly", "fiveH"]) {
    for (const k of PER_WINDOW) need(keys.includes(`"${win}${k}"`) && load.includes(`${win}${k}`) && build.includes(`${win}${k}`), `${TEL}: ${win}${k} must survive the cache file and reach the snapshot`);
    need(new RegExp(`${win}Source: "browser", ${win}LiveAt: 0\\b`).test(browser), `${TEL}: a browser value must never count as live (${win})`);
  }
  need(/AUTHORITATIVE_LIVE_SOURCES = new Set\(\["claude-oauth", "codex-oauth", "agy"\]\)/.test(tel), `${TEL}: only claude-oauth, codex-oauth and agy are live sources`);

  // sign-in files are read, never touched; only fixed codes leave the server
  for (const [rel, text] of [[CLAUDE, claude], [CODEX, codex]]) {
    need(text && !FILE_WRITE_RE.test(text), `${rel}: a sign-in module must never write, rename or delete a file`);
    need(!/refresh_?token|grant_type/i.test(text), `${rel}: a sign-in is never refreshed here (the CLI owns it)`);
    need(/const startedAt = now\(\);/.test(text) && /at: startedAt/.test(text), `${rel}: a live read is dated with the start of its request`);
  }
  need(/return \{ ok: code === "ok", code \};/.test(fn(tel, "liveStatus")), `${TEL}: liveStatus() may return only ok and a fixed code`);
  need(/api\("\/api\/telemetry\/refresh"[^\n]*refreshProviders\("discovery"\)/.test(src("web/app.js")), "web/app.js: Refresh reads the usage once, then only rescans the CLIs");

  // v2.12.1: a plan without a 5h window, and a 5h window that is over
  need(/const noFiveH = saysNoFiveH\(json\);/.test(claude) && /fiveHAbsentAt: noFiveH && weeklyPct != null \? nowMs : 0,/.test(claude) && /v != null && FIVE_H_LIKE\.test\(k\)/.test(claude), `${CLAUDE}: an answer without five_hour must say so, one that cannot be read must not`);
  need(/fiveHAbsentAt: rl\.five_hour == null \? weeklyAt : 0,/.test(fn(tel, "readClaudeRateLimits")), `${TEL}: a Claude rate-limit file without five_hour must say so`);
  need(/absent\.source === "claude-cli" \? stillRuns\(w, nowMs\) : /.test(fn(tel, "pickWindowValue")), `${TEL}: a weekly-only Claude file may clear only a 5h value whose window is over`);
  for (const name of ["fillFromCache", "updateUsageCache"]) need(/forgetEnded5h\(win, picked, nowMs\)/.test(fn(tel, name)), `${TEL}: ${name}() must drop a remembered 5h value whose window is over`);
  try {
    const { parseOauthUsage } = await mod(CLAUDE); const t = 1_800_000_000_000; const week = { seven_day: { utilization: 40 } };
    const says = (o) => parseOauthUsage({ ...week, ...o }, t).claude.fiveHAbsentAt === t;
    need(says({}) && says({ five_hour: null }), `${CLAUDE}: a readable week without any 5h window means that the plan has none`);
    for (const o of [{ five_hour: false }, { five_hour: 0 }, { five_hour: "" }, { five_hour: {} }, { limits: [{ group: "session", kind: "session", scope: { model: {} } }] }, { limits: [{ kind: "rolling_5h" }] }]) need(!says(o), `${CLAUDE}: ${JSON.stringify(o)} is not "no 5h window"`);
  } catch (e) { problems.push(`Claude self-test failed: ${e?.message || e}`); }
  need(/num\(r\.fiveHAt\) \|\| num\(r\.fiveHResetsAt\) \? validPct\(r\.fiveHPct\) : null/.test(fn(tel, "loadUsageCache")) && /delete cache\.providers\[id\]/.test(fn(tel, "updateUsageCache")), `${TEL}: an undated or emptied 5h value must leave the cache file`);
  const ui = src("web/app.js"); need(/const h5 = hasWindow\(p, "5h"\) \? u\.fiveHPct : null;/.test(ui) && !/usage\?\.fiveHPct != null/.test(ui) && /u\.weeklyResetsAt \|\| \(hasWindow\(p, "5h"\) \? u\.fiveHResetsAt : null\)/.test(src(CHART)), "web/app.js + web/usage_chart.js: cards, HOTTEST 5H and the status line use hasWindow() too");
  try {
    const { hasWindow, usageRows, NO_5H_TEXT } = await mod(CHART); const now = 1_800_000_000_000; const chart = src(CHART);
    const seat = (id, usage) => ({ id, usage: { weeklyPct: 40, fiveHPct: 86, ...usage } });
    const list = [seat("run", { fiveHResetsAt: now + 1 }), seat("idle", { fiveHPct: 0 }), seat("none", { fiveHPct: null }), seat("absent", { fiveHAbsent: true }), seat("over", { fiveHResetsAt: now }), seat("passed", { fiveHResetPassed: true })];
    need(usageRows(list, "5h", now).map((p) => p.id).join() === "run,idle" && usageRows(list, "7d", now).length === 6 && hasWindow(seat("x", { weeklyPct: null }), "7d", now) === false, `${CHART}: a chart may draw only limits that exist`);
    need(/return u\.fiveHPct != null && !u\.fiveHAbsent && !u\.fiveHResetPassed && !\(u\.fiveHResetsAt && u\.fiveHResetsAt <= now\);/.test(fn(chart, "hasWindow")), `${CHART}: hasWindow() must refuse an absent and an ended 5h window`);
    need(NO_5H_TEXT === "No active 5-hour limits" && (chart.match(/NO_5H_TEXT/g) || []).length >= 3 && /const rowsFor = \(win\) => usageRows\(providers\(\), win\);/.test(chart), `${CHART}: both views use the rows of their own window, and one quiet line when there are none`);
  } catch (e) { problems.push(`chart self-test failed: ${e?.message || e}`); }

  try {
    const { classifyCodexWindows } = await mod(CODEX); const { pickWindowValue } = await mod(TEL);
    const week = { limit_window_seconds: 604_800 }; const five = { window_minutes: 300 };
    const c = classifyCodexWindows({ primary_window: week, secondary_window: null });
    need(c.weekly === week && c.fiveH === null && c.fiveHAbsent === true, `${CODEX}: a 7-day primary beside null is a weekly-only plan`);
    need(classifyCodexWindows({ primary_window: week }).fiveHAbsent === false, `${CODEX}: a missing key says nothing about the plan`);
    const swapped = classifyCodexWindows({ primary: week, secondary: five }); need(swapped.fiveH === five && swapped.weekly === week, `${CODEX}: a window is named by its length`);
    const month = classifyCodexWindows({ primary_window: { limit_window_seconds: 2_592_000 }, secondary_window: null }); need(!month.weekly && !month.fiveH && !month.fiveHAbsent, `${CODEX}: a 30-day window belongs to no bar`);

    const t = 1_800_000_000_000; const H = 3_600_000; const MIN = 60_000;
    const w = (pct, at, source, o = {}) => ({ pct, at, source, resetsAt: t + 50 * H, liveAt: /oauth|^agy$/.test(source) ? at : 0, absentAt: 0, ...o });
    const pick = (a, b, now = t) => [pickWindowValue(a, b, now), pickWindowValue(b, a, now)]; // the order of the two never matters
    for (const r of pick(w(96, t - 5 * MIN, "codex-oauth"), w(12, t, "codex-oauth", { resetsAt: t + 20 * H }))) need(r.pct === 12, `${TEL}: the newer live read must win, also downward and with an earlier reset`);
    for (const r of pick(w(0, t - H, "codex-oauth"), w(96, t - 2 * H, "codex-cli"))) need(r.pct === 0 && r.liveAt === t - H, `${TEL}: an old local value must never come back over a live read`);
    for (const r of pick(w(100, t - 5000, "claude-cli"), w(41, t, "claude-oauth"))) need(r.pct === 100 && r.at === t - 5000 && r.liveAt === t, `${TEL}: a Claude event of the last 60 s holds, with its own time`);
    for (const r of pick(w(100, t - 61_000, "claude-cli"), w(41, t, "claude-oauth"))) need(r.pct === 41, `${TEL}: after 60 s the live read decides`);
    for (const r of pick(w(30, t - MIN, "codex-oauth"), { pct: null, resetsAt: null, at: 0, source: "codex-oauth", liveAt: t, absentAt: t })) need(r.pct === null && r.absentAt === t, `${TEL}: an absent window must clear the old value`);
    const gone = { pct: null, resetsAt: null, at: 0, source: "claude-cli", liveAt: 0, absentAt: t };
    for (const r of pick(w(27, t - H, "claude-cli", { resetsAt: t + H }), gone)) need(r?.pct === 27, `${TEL}: a weekly-only Claude file must not hide a 5h window that still runs`);
    for (const r of pick(w(86, t - 9 * H, "claude-cli", { resetsAt: t - H }), gone)) need(r?.pct == null, `${TEL}: a weekly-only Claude file must clear a 5h value whose window is over`);
  } catch (e) { problems.push(`self-test failed: ${e?.message || e}`); }
  return [verdict("telemetry:live-quota-authority", problems)];
}
