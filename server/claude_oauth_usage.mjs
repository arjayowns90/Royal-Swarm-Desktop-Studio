// v1.2.30 live Claude Code usage read (zero token burn): the same read-only usage endpoint the Claude Code app uses,
// authorised with the Claude Code OAuth access token. Credentials are discovered generically (any user, any OS):
//  - $CLAUDE_CONFIG_DIR/.credentials.json, ~/.claude/.credentials.json (the Claude Code CLI on Windows / Linux),
//    $XDG_CONFIG_HOME/claude, and on Windows any %LOCALAPPDATA%\Claude-Data\<profile>\claude-code\.credentials.json
//    (bounded glob, plain files only);
//  - on macOS the login Keychain item "Claude Code-credentials" (read with /usr/bin/security, kept in memory only).
//  The first candidate with a non-expired token wins. An expired token is reported as "credentials expired" (Claude
//  Code refreshes it on its next run; Royal-Swarm never refreshes or rewrites anyone's credentials).
//  - The token is read on demand, kept only in a local variable for the one request, and NEVER logged, returned,
//    cached, serialised or put into an error message.
//  - 5 s timeout (AbortController). Any failure (no credentials, expired token, HTTP error, offline, timeout, a
//    changed response shape) returns { ok: false, error } with a short generic reason, and telemetry falls back to the
//    claude_rate_limits.json / fable_rate_limits.json files.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

export const OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
export const OAUTH_USAGE_BETA = "oauth-2025-04-20";
export const OAUTH_USAGE_TIMEOUT_MS = 5_000;

/**
 * The Claude Code OAuth access token from a credentials file, or null (missing / unreadable / malformed / expired).
 * Never throws and never includes the token in anything it reports.
 */
export function readClaudeOauthToken(credsPath, nowMs = Date.now()) {
  const r = inspectClaudeOauthCreds(credsPath, nowMs);
  return r.state === "ok" ? r.token : null;
}

/** Max size of a credentials file / Keychain item we are willing to parse. */
const MAX_CREDS_BYTES = 64 * 1024;
/**
 * { state: "ok", token } | { state: "expired" } | { state: "missing" } for one credentials file (or, with
 * `{ json }`, an already-read credentials JSON string, e.g. the macOS Keychain item). Never throws; never logs.
 */
export function inspectClaudeOauthCreds(credsPath, nowMs = Date.now(), { json = null } = {}) {
  let raw = json;
  if (raw == null) {
    if (!credsPath || typeof credsPath !== "string") return { state: "missing" };
    try {
      const st = fs.statSync(credsPath);
      if (!st.isFile() || st.size > MAX_CREDS_BYTES) return { state: "missing" };
      raw = fs.readFileSync(credsPath, "utf8");
    } catch { return { state: "missing" }; }
  }
  let j;
  try { j = JSON.parse(String(raw).replace(/^\uFEFF/, "")); } catch { return { state: "missing" }; }
  const o = j?.claudeAiOauth;
  const tok = o && typeof o.accessToken === "string" ? o.accessToken.trim() : "";
  if (!tok || tok.length > 4096 || /[\s\0]/.test(tok)) return { state: "missing" };
  const exp = Number(o.expiresAt);
  if (Number.isFinite(exp) && exp > 0 && (exp < 1e12 ? exp * 1000 : exp) <= nowMs) return { state: "expired" }; // the CLI refreshes it
  return { state: "ok", token: tok };
}

/**
 * Every place Claude Code may keep its OAuth credentials file, most specific first, de-duplicated. Pure apart from
 * one bounded directory listing of %LOCALAPPDATA%\Claude-Data (Windows) — at most 16 profile folders, names only.
 */
export function claudeCredentialCandidates({ env = process.env, home = os.homedir(), platform = process.platform, listDir = (d) => fs.readdirSync(d, { withFileTypes: true }) } = {}) {
  const out = [];
  const add = (...parts) => { if (parts.every((x) => typeof x === "string" && x)) out.push(path.join(...parts)); };
  if (env.CLAUDE_CONFIG_DIR) { add(env.CLAUDE_CONFIG_DIR, ".credentials.json"); add(env.CLAUDE_CONFIG_DIR, "credentials.json"); }
  add(home, ".claude", ".credentials.json"); add(home, ".claude", "credentials.json");
  add(env.XDG_CONFIG_HOME || path.join(home || "", ".config"), "claude", ".credentials.json");
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || (home ? path.join(home, "AppData", "Local") : "");
    const root = local ? path.join(local, "Claude-Data") : "";
    if (root) {
      let ents = [];
      try { ents = listDir(root) || []; } catch { ents = []; }
      for (const d of ents.filter((e) => e?.isDirectory?.() && !e.isSymbolicLink?.() && /^[\w.-]{1,80}$/.test(e.name)).slice(0, 16)) {
        add(root, d.name, "claude-code", ".credentials.json"); add(root, d.name, ".credentials.json");
      }
    }
    if (env.APPDATA) add(env.APPDATA, "Claude", ".credentials.json");
  }
  if (platform === "darwin" && home) add(home, "Library", "Application Support", "Claude", ".credentials.json");
  const seen = new Set();
  return out.filter((p) => { const k = platform === "win32" ? p.toLowerCase() : p; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** macOS only: the "Claude Code-credentials" login Keychain item (JSON string) or null. Output stays in memory. */
export function readMacKeychainCreds({ platform = process.platform, exec = execFile, timeoutMs = 3_000 } = {}) {
  if (platform !== "darwin") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      exec("/usr/bin/security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { timeout: timeoutMs, windowsHide: true, maxBuffer: MAX_CREDS_BYTES, encoding: "utf8" }, (err, stdout) => resolve(err ? null : String(stdout || "").trim() || null));
    } catch { resolve(null); }
  });
}

/**
 * Find a usable token: the first candidate file (then, on macOS, the Keychain) with a non-expired token.
 * Resolves { token, path } (path = the file it came from, null for the Keychain) or
 * { token: null, reason: "credentials expired" | "no credentials" }.
 */
export async function discoverClaudeOauthToken({ credsPaths = [], keychain = null, nowMs = Date.now() } = {}) {
  let expired = false;
  for (const p of credsPaths) {
    const r = inspectClaudeOauthCreds(p, nowMs);
    if (r.state === "ok") return { token: r.token, path: p };
    if (r.state === "expired") expired = true;
  }
  if (typeof keychain === "function") {
    let json = null; try { json = await keychain(); } catch { json = null; }
    if (json) { const r = inspectClaudeOauthCreds(null, nowMs, { json }); if (r.state === "ok") return { token: r.token, path: null }; if (r.state === "expired") expired = true; }
  }
  return { token: null, reason: expired ? "credentials expired" : "no credentials" };
}
const pathsOf = (credsPath, credsPaths) => [...(Array.isArray(credsPaths) ? credsPaths : []), ...(Array.isArray(credsPath) ? credsPath : credsPath ? [credsPath] : [])].filter((x) => typeof x === "string" && x);

/** Percent 0..100 (1 decimal) from a window's `utilization` (the endpoint reports percent), or null. */
function utilPct(w) {
  if (!w || typeof w !== "object") return null;
  const v = w.utilization ?? w.used_percentage ?? w.usedPercent;
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(Math.min(100, n) * 10) / 10;
}
/** resets_at as epoch ms (ISO string, unix seconds or ms), or null. */
function resetMs(w) {
  const r = w?.resets_at ?? w?.resetsAt;
  if (r === null || r === undefined || r === "") return null;
  if (typeof r === "number" || /^\d+(\.\d+)?$/.test(String(r))) { const n = Number(r); return n > 0 ? (n < 1e12 ? n * 1000 : n) : null; }
  const t = Date.parse(String(r));
  return Number.isFinite(t) ? t : null;
}

/**
 * Parse the usage response into telemetry readings (same shape readClaudeRateLimits() returns):
 *  - claude (Opus seat): weekly = seven_day, 5h = five_hour
 *  - fable (Queen Bee seat): weekly = seven_day_fable, or the `limits[]` weekly entry scoped to the Fable model;
 *    5h = five_hour (the 5-hour window is shared)
 *  - v2.12.1: only an answer with a readable seven_day and no trace of a 5h window (saysNoFiveH()) = a plan without a 5h
 *    limit (fiveHAbsentAt). A five_hour that is there but cannot be read says nothing.
 * Returns { claude, fable } (either may be null) or null when the shape is not recognised.
 */
/**
 * The newer response also lists every limit in `limits: [{ kind, group, percent, resets_at, scope: { model } }]`.
 * Returns that list mapped onto the classic window objects ({ utilization, resets_at }) by role.
 */
function limitsByRole(json) {
  const out = { week: null, fable: null, five: null };
  for (const l of Array.isArray(json?.limits) ? json.limits : []) {
    if (!l || typeof l !== "object") continue;
    const w = { utilization: l.percent ?? l.percent_precise, resets_at: l.resets_at };
    const g = String(l.group || ""); const k = String(l.kind || "");
    const model = `${l.scope?.model?.display_name || ""} ${l.scope?.model?.id || ""}`;
    if (g === "weekly" && /fable/i.test(model)) out.fable ||= w;
    else if (g === "weekly" && (k === "weekly_all" || !l.scope)) out.week ||= w;
    else if (/five|5h|session/i.test(`${g} ${k}`) && !l.scope) out.five ||= w;
  }
  return out;
}

const FIVE_H_LIKE = /five|(?:^|\D)5[\s_-]*h|session|hour/i;
/**
 * Does this answer positively say that the plan has no 5h window? Only when seven_day can be read, five_hour is missing or
 * null (false, 0, "" or {} is a broken answer), and no other field and no entry of `limits` looks like one, scoped or not.
 */
function saysNoFiveH(json) {
  if (utilPct(json.seven_day) == null) return false;
  if (Object.entries(json).some(([k, v]) => v != null && FIVE_H_LIKE.test(k))) return false;
  const texts = (l) => (l && typeof l === "object" ? Object.entries(l).filter(([k, v]) => k !== "resets_at" && typeof v === "string").map(([, v]) => v) : [String(l ?? "")]);
  return json.limits == null || (Array.isArray(json.limits) && !json.limits.some((l) => texts(l).some((t) => FIVE_H_LIKE.test(t))));
}

export function parseOauthUsage(json, nowMs = Date.now()) {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const lim = limitsByRole(json);
  const five = json.five_hour || lim.five; const week = json.seven_day || lim.week; const fableWk = json.seven_day_fable || lim.fable;
  const fiveHPct = utilPct(five); const noFiveH = saysNoFiveH(json);
  const mk = (w) => {
    const weeklyPct = utilPct(w);
    if (weeklyPct == null && fiveHPct == null) return null;
    return {
      source: "claude-oauth",
      weeklyPct, weeklyResetsAt: weeklyPct != null ? resetMs(w) : null, weeklyAt: weeklyPct != null ? nowMs : 0,
      weeklySource: "claude-oauth", weeklyLiveAt: weeklyPct != null ? nowMs : 0,
      fiveHPct, fiveHResetsAt: fiveHPct != null ? resetMs(five) : null, fiveHAt: fiveHPct != null ? nowMs : 0,
      fiveHSource: "claude-oauth", fiveHLiveAt: fiveHPct != null ? nowMs : 0,
      fiveHAbsentAt: noFiveH && weeklyPct != null ? nowMs : 0,
      at: nowMs,
    };
  };
  const claude = mk(week);
  const fable = utilPct(fableWk) != null ? mk(fableWk) : null;
  if (!claude && !fable) return null;
  return { claude, fable };
}

/**
 * One live usage read. Resolves { ok: true, claude, fable, at, credsPathUsed } or { ok: false, error } and never rejects.
 * `at` = the start of the request (whatever a CLI reported after that is newer). `credsPathUsed` names the file the token
 * came from (null = Keychain), so the plan label is read from the same sign-in. It stays inside the server.
 * Errors are generic ("no credentials", "credentials expired", "HTTP 401", "timeout", "offline", "unexpected response").
 * `credsPath` (one file) and / or `credsPaths` (candidates, see claudeCredentialCandidates) + optional `keychain`.
 */
export async function fetchClaudeOauthUsage({ credsPath, credsPaths, keychain = null, fetchImpl = globalThis.fetch, timeoutMs = OAUTH_USAGE_TIMEOUT_MS, now = () => Date.now() } = {}) {
  if (typeof fetchImpl !== "function") return { ok: false, error: "fetch unavailable" };
  const found = await discoverClaudeOauthToken({ credsPaths: pathsOf(credsPath, credsPaths), keychain, nowMs: now() });
  const token = found.token;
  if (!token) return { ok: false, error: found.reason || "no credentials" };
  const startedAt = now();
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs); timer.unref?.();
  try {
    const res = await fetchImpl(OAUTH_USAGE_URL, {
      method: "GET",
      headers: { authorization: `Bearer ${token}`, "anthropic-beta": OAUTH_USAGE_BETA, accept: "application/json", "user-agent": "royal-swarm-desktop-studio" },
      signal: ctl.signal,
    });
    if (!res || !res.ok) return { ok: false, error: `HTTP ${Number(res?.status) || 0}` };
    let body;
    try { body = await res.json(); } catch { return { ok: false, error: "unexpected response" }; }
    const parsed = parseOauthUsage(body, startedAt);
    return parsed ? { ok: true, ...parsed, at: startedAt, credsPathUsed: found.path } : { ok: false, error: "unexpected response" };
  } catch (e) {
    return { ok: false, error: e?.name === "AbortError" || ctl.signal.aborted ? "timeout" : "offline" };
  } finally { clearTimeout(timer); }
}

/** TTL cache + single flight around fetchClaudeOauthUsage. A forced read waits out the 10 s gap only after a success or HTTP 429, so a Refresh right after signing in again works at once. */
export function createOauthUsageCache({ credsPath, credsPaths, keychain = null, fetchImpl, timeoutMs, ttlMs = 60_000, minGapMs = 10_000, now = () => Date.now() } = {}) {
  let last = null; let lastAt = 0; let inflight = null;
  const any = pathsOf(credsPath, credsPaths).length > 0 || typeof keychain === "function";
  return {
    async get({ force = false } = {}) {
      if (!any) return null;
      const age = now() - lastAt;
      const gapHolds = age < minGapMs && (last?.ok || last?.error === "HTTP 429");
      if (last && (force ? gapHolds : age < Math.max(minGapMs, ttlMs))) return last;
      if (!inflight) {
        inflight = fetchClaudeOauthUsage({ credsPath, credsPaths, keychain, fetchImpl, timeoutMs, now })
          .then((r) => { last = r; lastAt = now(); return r; })
          .finally(() => { inflight = null; });
      }
      return inflight;
    },
    peek: () => last,
  };
}

// ==== Sign-in health: when does the Claude login end, and is it over? (TEL-02) ====
const LOGIN_CODE_RE = /^[a-z][a-z_]{0,39}$/i;
const epochMs = (v) => { const n = typeof v === "number" || /^\d+$/.test(String(v ?? "")) ? Number(v) : Date.parse(String(v ?? "")); return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : null; };

/**
 * What a credentials JSON says about the login itself: { hasAccess, hasRefresh, loginEnded, loginExpiresAt }, or null when it says
 * nothing (no JSON, no Claude login in it). Only these four facts ever leave this function: never a token, a path or an account.
 */
export function parseClaudeLogin(json) {
  let o;
  try { o = JSON.parse(String(json).replace(/^\uFEFF/, ""))?.claudeAiOauth; } catch { return null; }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const has = (v) => typeof v === "string" && v.trim() !== "";
  // An unknown shape proves nothing: at least one of the login's own fields has to be there.
  if (!["accessToken", "refreshToken", "loginEnded"].some((k) => Object.hasOwn(o, k))) return null;
  const ended = o.loginEnded;
  return {
    hasAccess: has(o.accessToken), hasRefresh: has(o.refreshToken),
    loginEnded: ended === undefined || ended === null || ended === false || ended === "" ? null : typeof ended === "string" && LOGIN_CODE_RE.test(ended) ? ended : "ended",
    loginExpiresAt: epochMs(o.loginExpiresAt) ?? epochMs(o.refreshTokenExpiresAt),
  };
}

/** Positively over: Claude Code wrote down that the login ended, or both tokens are empty. No information is never "over". */
export const claudeLoginOver = (login) => Boolean(login && (login.loginEnded || (!login.hasAccess && !login.hasRefresh)));
/** A login that can really be used: it is not over, and its end date (when known) is still ahead. */
export const claudeLoginValid = (login, nowMs = Date.now()) => Boolean(login) && !claudeLoginOver(login) && !(login.loginExpiresAt && login.loginExpiresAt <= nowMs);

/** The ONE credentials file the installed Claude CLI signs in with. Never a Claude-Data profile, which belongs to another app. */
export function claudeLoginFile({ env = process.env, home = os.homedir() } = {}) {
  const dir = typeof env?.CLAUDE_CONFIG_DIR === "string" && env.CLAUDE_CONFIG_DIR.trim() ? env.CLAUDE_CONFIG_DIR : home ? path.join(home, ".claude") : "";
  return dir ? path.join(dir, ".credentials.json") : null;
}

/** Every folder where the person who runs this keeps a Claude login: ~/.claude, their own CLAUDE_CONFIG_DIR and the Claude-Data profiles. */
const REAL_LOGIN_DIRS = [path.join(os.homedir(), ".claude"), process.env.CLAUDE_CONFIG_DIR, path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Claude-Data")].filter(Boolean);
/** A path as it is written and as it really lies on the disk (a link, a short name). */
const spellings = (p) => {
  const out = [path.resolve(p)];
  for (let dir = out[0], rest = ""; ; rest = path.join(path.basename(dir), rest), dir = path.dirname(dir)) {
    try { out.push(path.join(fs.realpathSync.native(dir), rest)); break; } catch { if (path.dirname(dir) === dir) break; }
  }
  return out.map((x) => (process.platform === "win32" ? x.toLowerCase() : x));
};
const within = (file, dir) => spellings(dir).some((d) => spellings(file).some((f) => { const r = path.relative(d, f); return r === "" || (r !== ".." && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r)); }));
/** Under the test runner the real user's login is never opened, whichever way a test arrives at its path. */
const realUserUnderTest = (f) => Boolean(process.env.NODE_TEST_CONTEXT) && Boolean(f) && REAL_LOGIN_DIRS.some((d) => within(f, d));

/**
 * Metadata of the Claude login: { hasAccess, hasRefresh, loginEnded, loginExpiresAt } or null (missing, unreadable, unknown shape:
 * all of them prove nothing). `file` = exactly this file; `json` = an already read Keychain item.
 */
export function inspectClaudeLogin({ env = process.env, home = os.homedir(), file = null, json = null } = {}) {
  if (json != null) return parseClaudeLogin(json);
  const f = file || claudeLoginFile({ env, home });
  if (!f || realUserUnderTest(f)) return null;
  try {
    const st = fs.statSync(f);
    return st.isFile() && st.size <= MAX_CREDS_BYTES ? parseClaudeLogin(fs.readFileSync(f, "utf8")) : null;
  } catch { return null; }
}

/**
 * The live view of that login for the server: peek() -> { login, changedAt } without waiting. The file is read again only when it changed.
 * On macOS without a file the Keychain item is asked in the background, at most once a minute (refresh() waits for it).
 */
export function createClaudeLoginWatch({ env = process.env, home = os.homedir(), file = null, keychain = null, now = Date.now, keychainMs = 60_000 } = {}) {
  const f = file || claudeLoginFile({ env, home });
  const real = realUserUnderTest(f);
  let stamp = ""; let login = null; let changedAt = 0;
  let chain = null; let chainAt = 0; let chainRead = 0; let asking = null;
  const askKeychain = () => {
    if (typeof keychain !== "function") return Promise.resolve();
    asking ||= Promise.resolve().then(keychain).then((json) => {
      const next = json ? parseClaudeLogin(json) : null;
      if (JSON.stringify(next) !== JSON.stringify(chain)) { chain = next; chainAt = now(); }
    }, () => { /* no answer proves nothing */ }).finally(() => { chainRead = now(); asking = null; });
    return asking;
  };
  function peek() {
    let st = null;
    try { st = real ? null : fs.statSync(f); } catch { st = null; }
    const cur = st ? `${st.mtimeMs}|${st.size}` : "";
    if (cur !== stamp) { stamp = cur; login = st ? inspectClaudeLogin({ env, home, file }) : null; changedAt = st ? st.mtimeMs : 0; }
    if (login || typeof keychain !== "function") return { login, changedAt };
    if (now() - chainRead >= keychainMs) void askKeychain();
    return { login: chain, changedAt: chainAt };
  }
  return { peek, async refresh() { if (!peek().login) await askKeychain(); return peek(); } };
}
