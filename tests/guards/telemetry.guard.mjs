// Mechanism: Telemetry — a live usage read decides window by window (docs/DESIGN_RULES.md TEL-01), and an
// ended login is signed out whatever the usage says (TEL-02).
// Static checks plus pure self-tests only: full reads, restarts and the server route live in tests/v2100_live_quota.test.mjs.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { blockAfter, matchParen, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = { id: "telemetry", mechanism: "Telemetry", rules: ["telemetry:live-quota-authority", "telemetry:login-health", "telemetry:copilot-login"] };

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
    // TEL-02: parseClaudeLogin() may ask whether a refresh token is there; its value is used nowhere
    const rest = rel === CLAUDE ? text.replace(/hasRefresh: has\(o\.refreshToken\)/, "").replace('["accessToken", "refreshToken", "loginEnded"]', "") : text;
    need(!/refresh_?token(?!ExpiresAt)|grant_type/i.test(rest), `${rel}: a sign-in is never refreshed here (the CLI owns it)`);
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
  return [verdict("telemetry:live-quota-authority", problems), await loginHealth(ctx, src, claude), await copilotLogin(src, mod)];
}

// TEL-03
async function copilotLogin(src, mod) {
  const file = "server/discovery.mjs"; const code = src(file); const bad = [];
  const login = fn(code, "hasCliSignIn"); const settings = fn(code, "copilotLoginSelected");
  if (/hosts\.yml|GitHub CLI/.test(login) || !login.includes("anyFile(config) && copilotLoginSelected(config, readSettings)")) bad.push("Require Copilot login metadata, never gh or a settings stub");
  if (!settings.includes("process.env.NODE_TEST_CONTEXT ||") || !settings.includes("JSON.parse(shape.") || /console\.|JSON\.parse\(raw/.test(settings)) bad.push("Use only masked Copilot settings and no disk reader during tests");
  if (!settings.includes("data.logged_in_users.some(record)") || !settings.includes("record(data.last_logged_in_user)")) bad.push("Only top-level Copilot login records count");
  try {
    const { hasCliSignIn } = await mod(file);
    const signed = (text) => hasCliSignIn("copilot", { home: "fixture", env: {}, exists: (p) => path.basename(p) === "config.json", readSettings: () => text });
    if (signed("// stub") || signed("{}") || !signed('{"logged_in_users":[{"host":"test"}]}') || !signed('/* settings */ {"last_logged_in_user":{"host":"test"}}')) bad.push("Distinguish installed Copilot from signed-in Copilot");
  } catch { bad.push("Copilot login check failed"); }
  return verdict("telemetry:copilot-login", bad);
}

/** TEL-02 (v1.1.4): one list of signed-out CLIs, made from facts that hold no secret. */
async function loginHealth(ctx, src, claude) {
  const bad = []; const need = (ok, message) => { if (!ok) bad.push(message); };
  const SIGN = "server/signin_state.mjs"; const INDEX = "server/index.mjs"; const RUN = "server/runners.mjs"; const DISC = "server/discovery.mjs"; const LOGIN = "web/model_login.js"; const APP = "web/app.js";
  const sign = src(SIGN); const index = src(INDEX); const app = src(APP); const ui = src(LOGIN);
  need(/return \{\s*hasAccess: has\(o\.accessToken\), hasRefresh: has\(o\.refreshToken\),\s*loginEnded: [^\n]*LOGIN_CODE_RE\.test\(ended\) \? ended : "ended",\s*loginExpiresAt: [^\n]*\s*\};/.test(fn(claude, "parseClaudeLogin")), `${CLAUDE}: the four facts about a login, and nothing else, leave parseClaudeLogin()`);
  need(!/Claude-Data|readdir|claudeCredentialCandidates/.test(fn(claude, "claudeLoginFile") + fn(claude, "inspectClaudeLogin")) && /if \(!f \|\| realUserUnderTest\(f\)\) return null;/.test(fn(claude, "inspectClaudeLogin")) && /const REAL_LOGIN_DIRS = \[[^\n]*process\.env\.CLAUDE_CONFIG_DIR[^\n]*"Claude-Data"/.test(claude), `${CLAUDE}: only the CLI's own sign-in file counts, and never the real user's under the test runner`);
  need(/if \(over\(login\)\) out\.add\("claude"\);/.test(sign) && /!exempt\(\) && claudeLoginOver\(login\)/.test(sign) && /if \(!exempt\(\) && failed\.has\("claude"\)/.test(sign) && /changedAt > failedAt\.get\("claude"\) && claudeLoginValid\(login, now\(\)\)/.test(sign), `${SIGN}: an ended login is signed out, exempt sign-ins are not, and only a newer good login that is really the one in use takes a failure back`);
  need(/const told = Object\.freeze\(\[\.\.\.signedOutClis\(\)\]\);/.test(index) && /if \(tries >= 3 \|\| signIn\.fits\(new Set\(told\)\)\) return \{ raw, told, seq \};/.test(index) && (index.match(/runDiscover\(/g) || []).length === 1 && (index.match(/await scanClis\(\)/g) || []).length === 2 && /if \(discRaw && seq < discSeq\) return;/.test(index) && /const discNow = \(\) => \(disc \? signIn\.overlay\(disc\) : null\);/.test(index), `${INDEX}: every scan goes through scanClis() with its own list, is repeated when that changed meanwhile, never replaces a newer one, and is never read without today's list`);
  need(/if \(keep\) authFailedClis\.add\("claude"\);/.test(index) && /!signIn\.mayForget\("claude", \{ afterSignIn \}\)/.test(index), `${INDEX}: a closed sign-in window or a recheck never clears a login that is still over`);
  need(/SECRET_ENV_NAMES = Object\.freeze\(\[[^\]]*"CLAUDE_CODE_OAUTH_TOKEN"[^\]]*"ANTHROPIC_AUTH_TOKEN"/.test(src(RUN)), `${RUN}: sign-in tokens from the environment are hidden in every output`);
  need(/let html = signedOutStripHtml\(all, longName\);/.test(app) && /p\?\.signedOut !== true/.test(ui) && /data-open-signin=/.test(ui), `${APP}: a lost login stands on top of Model Controls with its Sign in button`);
  const css = ctx.text("web/styles.css") || ""; const own = (css.match(/[^{}]*(?:\.models-signout|\.mc-login)[^{}]*\{[^}]*\}/g) || []).join("\n");
  need(own.length > 200 && !/backdrop-filter|will-change|box-shadow|(?<!-)filter\s*:|animation|transform/.test(own), "web/styles.css: the login strip and badge stay flat (no blur, shadow, layer or animation)");
  try {
    const { looksLikeAuthError } = await import(pathToFileURL(path.join(ctx.root, DISC)).href);
    need(looksLikeAuthError("Failed to authenticate: this login reached its time limit and cannot be renewed.") && /reached its time limit/.test(src(DISC)), `${DISC}: Claude's own words for an ended login count as a sign-in problem`);
  } catch (e) { bad.push(`self-test failed: ${e?.message || e}`); }
  return verdict("telemetry:login-health", bad);
}
