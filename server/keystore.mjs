// Secure local key store for optional BYO API keys (OpenAI Realtime voice, Anthropic API-key mode).
//  - Keys live ONLY in <dataDir>/secrets.bin, each value encrypted at rest:
//      Windows: DPAPI, CurrentUser scope (System.Security.Cryptography.ProtectedData) with an app-specific entropy.
//               The plaintext is handed to a hidden PowerShell over STDIN only (never on a command line).
//      POSIX / tests: AES-256-GCM with a random 256-bit master key in <dataDir>/secrets.key (file mode 0600).
//  - Keys are NEVER written to state.json, NEVER logged / printed, and NEVER returned over HTTP. getKey() is for
//    server-internal use only (voice session minting, claude.exe API-key mode). status() only reports presence.
//  - Decrypted values are cached in this process's memory after first use so DPAPI is not re-run per request.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { ESCAPE_END, ESCAPE_HALF, ESCAPE_MAX, KEY_SHAPES_ALL, KEY_SHAPE_STARTS, SERVICE_TOKENS_ALL, SERVICE_TOKEN_STARTS, createKeyBlockFilter, maskKeyBlocks, withTokenBoundaries } from "./secret_patterns.mjs";
import { writeFileAtomic } from "./atomic_file.mjs"; // v1.3.1: not through state_store.mjs, which imports modules that need scrubWorkerText()
import { backupFile } from "./data_layout.mjs";
import { createSafeJson, isPlainObject, isStoreUnavailable, STORE_UNAVAILABLE, wrongShape } from "./safe_json_store.mjs";
import { psHiddenArgs, spawnHidden } from "./subprocess.mjs";

export const KEY_NAMES = Object.freeze(["openaiApiKey", "anthropicApiKey"]);
/** v2.17.0 (MED-11): keys of paid media services. Same encryption; not listed by status(), used by their own adapter only. */
export const SERVICE_KEY_NAMES = Object.freeze(["klingApiKey"]);
/** v2.11.0 (MED-04): sign-in bundles in the same encrypted file. Not keys: never typed in, never listed by status(). */
export const SECRET_BLOB_NAMES = Object.freeze(["higgsfieldOAuth"]);
export const SECRET_BLOB_MAX_BYTES = 16 * 1024;
const ENTROPY = "HivemindDesktop.keystore.v1";
const FILE_VERSION = 1;

/** Validate a key value without ever echoing it. */
export function validateKeyValue(value) {
  if (typeof value !== "string") throw Object.assign(new Error("apiKey must be a string"), { status: 400 });
  const v = value.trim();
  if (v.length < 20 || v.length > 400) throw Object.assign(new Error("apiKey must be 20-400 characters"), { status: 400 });
  if (!/^[\x21-\x7e]+$/.test(v)) throw Object.assign(new Error("apiKey must be a single token without spaces"), { status: 400 });
  return v;
}

function assertName(name) {
  if (!KEY_NAMES.includes(name) && !SERVICE_KEY_NAMES.includes(name)) throw Object.assign(new Error(`unknown key name (use ${KEY_NAMES.join(", ")})`), { status: 400 });
}

function assertBlobName(name) {
  if (!SECRET_BLOB_NAMES.includes(name)) throw Object.assign(new Error("unknown sign-in name"), { status: 400 });
}

// v1.2.26 audit R3: token = digit somewhere in it, or >= 20 chars with both upper- and lower-case letters (no /i flag:
// the case classes must stay strict; "Bearer" itself is matched in any case).
const BEARER_WORD = "\\b([Bb][Ee][Aa][Rr][Ee][Rr]\\s+)";
const tokenShape = (cls, min) => `(?=${cls}*[0-9]|(?=${cls}*[a-z])(?=${cls}*[A-Z])${cls}{20,})${cls}{${min},}`;
const BEARER_TOKEN = withTokenBoundaries(new RegExp(`${BEARER_WORD}${tokenShape("[A-Za-z0-9._~+/-]", 16)}=*`));
const BEARER_TOKEN_SHORT = withTokenBoundaries(new RegExp(`${BEARER_WORD}${tokenShape("[A-Za-z0-9_.-]", 8)}`));
const SHORT_KEY = withTokenBoundaries(/\b(sk|ek|rk|pk)-[A-Za-z0-9_\-*.]{6,}/);
/** v1.1.11: OpenAI (two forms), GitHub and Google keys, behind a colour code or an escaped line end too. */
const WORKER_KEYS = [/\bsk-(?:proj-|svcacct-|admin-)[A-Za-z0-9_-]{20,}/, /\bsk-[A-Za-z0-9]{32,}\b/, /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/, /\bAIza[0-9A-Za-z_-]{35}/].map((re) => withTokenBoundaries(re));

/** Remove any occurrence of secrets from a message (defence in depth for upstream error texts). */
export function redactSecrets(text, secrets = []) {
  let s = String(text ?? "");
  for (const k of secrets) if (k && k.length >= 8) s = s.split(k).join("[redacted]");
  return s.replace(SHORT_KEY, "[redacted]").replace(BEARER_TOKEN_SHORT, "$1[redacted]");
}

/**
 * Scrub secrets from free-form worker output (stdout / stderr / saved logs). Narrower than redactSecrets so normal
 * worker text is never mangled: only the exact known keys plus anything shaped like an Anthropic key (sk-ant-...).
 */
export function scrubWorkerText(text, secrets = []) {
  if (typeof text !== "string" || !text) return text;
  let s = text;
  for (const k of secrets) if (typeof k === "string" && k.length >= 8 && s.includes(k)) s = s.split(k).join("[redacted]");
  // v1.2.26 audit: well-known credential SHAPES (each long enough that ordinary prose / ids never match). Before, only
  // a lowercase, word-bounded sk-ant-... was caught: SK-ANT-..., xsk-ant-..., OpenAI, GitHub, Google keys, Bearer
  // tokens and ?key= URL parameters all reached saved logs untouched.
  for (const re of SERVICE_TOKENS_ALL) s = s.replace(re, "[redacted]"); // GitLab, Slack, npm, Hugging Face (DAT-16)
  s = maskKeyBlocks(s); // v1.1.10: a private key, from its first line to its last
  for (const [re, as] of KEY_SHAPES_ALL) s = s.replace(re, as); // v1.1.10: AWS, Stripe, OpenAI, sign-in tokens, passwords in addresses and npm lines
  s = s.replace(/sk-ant-[A-Za-z0-9_-]{8,}/gi, "[redacted]");
  for (const re of WORKER_KEYS) s = s.replace(re, "[redacted]");
  return s
    // v1.2.26 audit R3: a Bearer token needs a digit, or >= 20 chars in MIXED case, so prose ("Bearer
    // token-based-authentication") and paths ("bearer src/auth/middleware.js") are left alone
    .replace(BEARER_TOKEN, "$1[redacted]")
    .replace(/([?&](?:key|api_key|apikey|access_token|token)=)[^&\s"'<>#]{8,}/gi, "$1[redacted]");
}

/**
 * v1.2.26 audit R2: per-run STREAMING scrubber. Scrubbing each streamed text delta on its own let a key split across
 * two chunks ("...sk-ant-api03-AbC" + "dEf...") slip through both halves into live SSE worker_event text. push()
 * returns the scrubbed text that is now SAFE to show and keeps a sliding tail for the next chunk; flush() releases the
 * tail at stream end. A credential-character run longer than maxHold is released early, cut at a non-credential
 * character where possible, so a giant blob can't stall the stream.
 * v1.2.26 audit R3: the tail is only the trailing run of CREDENTIAL characters (plus a "Bearer " right before it) -
 * holding the whole whitespace-free run stalled CJK / no-space text until the stream ended. softFlush() (called
 * before a non-text event) keeps a tail that looks like the START of a credential or of a stored secret, so a
 * half-key is never released early and the second half can't leak on its own.
 * opts.secrets: () => string[] (the stored secrets; only their prefixes are compared, nothing is retained).
 */
const CRED_CHAR = /[A-Za-z0-9._~+/=\-?&:%]/;
/** Well-known credential prefixes (lower-case; compared case-insensitively). */
export const CRED_PREFIXES = Object.freeze(["bearer", "sk-", "xsk-", "ek-", "rk-", "pk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "aiza", ...KEY_SHAPE_STARTS, ...SERVICE_TOKEN_STARTS]);
/** v1.1.10: these two may hold signs that end a run of credential characters: a password in an address, and an npm line. */
const OPEN_VALUE = withTokenBoundaries(/(?::\/\/[^\s/@"'<>${}]{1,1024}|(?<![.\w])_auth(?:Token)?(?:\s{0,8}|\s{0,8}=\s{0,8}["']?[^\s"']{0,1024}))$/, "");
const OPEN_BEARER = withTokenBoundaries(/\bbearer\s+$/, "i");
/** The same before a stop: the first half of "://" too, behind the name of a protocol. */
const OPEN_ADDRESS = withTokenBoundaries(/\b(?:(?:https?|wss?|ftps?|sftp|ssh|git|smtps?|imaps?|ldaps?|amqps?|rediss?|mysql|mariadb|mssql|postgres(?:ql)?|mongodb(?:\+srv)?):|[A-Za-z][\w+.-]{1,20}:\/{1,2})$/, "i");
const URL_SECRET_PARAM = /[?&](?:key|api_key|apikey|access_token|token)=?$|[?&](?:key|api_key|apikey|access_token|token)=[^&\s"'<>#]*$/i;
/** v1.2.1: the same while the name is not complete yet (?k, &access_to). A bare "?" or "&" counts only in something with a "/", never after a question. */
const URL_PARAM_START = /[?&](?:k|ke|a|ap|api|api_|api_k|api_ke|apik|apike|ac|acc|acce|acces|access|access_|access_t|access_to|access_tok|access_toke|t|to|tok|toke)$|\/[?&]$|\/[^\s?&/]{1,256}[?&]$|=[^\s?&/]{0,256}&$/i;
/** v1.2.1: a stored key may hold any sign, so the run of credential characters can end inside it. Where does the first one start that the end of s may be a part of? */
function storedStart(s, secrets) {
  let at = s.length;
  for (const k of secrets) for (let n = Math.min(k.length, s.length); n > s.length - at; n--) if (s.endsWith(k.slice(0, n))) { at = s.length - n; break; }
  return at;
}
/** i, or the start of the stored key that a cut at i would go through. */
function besideStored(s, i, secrets) {
  for (let before = -1; before !== i;) {
    before = i;
    for (const k of secrets) { const at = s.indexOf(k, Math.max(0, i - k.length + 1)); if (at >= 0 && at < i) i = at; }
  }
  return i;
}
/**
 * v1.2.26 audit R3: does this held tail look like the beginning of a credential? true when a "Bearer" is held, a
 * word-start piece of the tail is a prefix of (or starts with) a known key prefix, a URL secret parameter is open,
 * or a piece of it is a prefix of a stored secret.
 */
export function looksLikeCredentialStart(tail, secrets = []) {
  const t = String(tail || "");
  if (!t) return false;
  if (/^\s*bearer\b/i.test(t) || /\bbearer\s*$/i.test(t)) return true;
  if (URL_SECRET_PARAM.test(t) || URL_PARAM_START.test(t) || OPEN_VALUE.test(t) || OPEN_ADDRESS.test(t) || OPEN_BEARER.test(t) || ESCAPE_HALF.test(t.slice(-ESCAPE_MAX))) return true;
  const escapes = /[\u001b\\]/.test(t); // v1.1.11: a key can start right behind a colour code or an escaped line end
  const low = t.toLowerCase();
  const secs = (Array.isArray(secrets) ? secrets : []).filter((k) => typeof k === "string" && k.length >= 8);
  for (let k = 0; k < t.length; k++) {
    if (k > 0 && /[A-Za-z0-9]/.test(t[k - 1]) && !(escapes && ESCAPE_END.test(t.slice(Math.max(0, k - ESCAPE_MAX), k)))) {
      // stored secrets can start anywhere (no word boundary needed)
      const piece = t.slice(k);
      if (secs.some((sec) => sec.startsWith(piece) || piece.startsWith(sec))) return true;
      continue;
    }
    const piece = low.slice(k);
    if (CRED_PREFIXES.some((p) => p.startsWith(piece) || piece.startsWith(p))) return true;
    const raw = t.slice(k);
    if (secs.some((sec) => sec.startsWith(raw) || raw.startsWith(sec))) return true;
  }
  return false;
}
export function createStreamScrubber(scrub = scrubWorkerText, { maxHold = 8192, overflowKeep = 512, secrets = null } = {}) {
  const fn = typeof scrub === "function" ? scrub : scrubWorkerText; // v1.3.1 (DAT-23): never "off"
  const secretList = () => { try { const v = typeof secrets === "function" ? secrets() : secrets; return Array.isArray(v) ? v : []; } catch { return []; } };
  let pending = "";
  const keys = createKeyBlockFilter(); // v1.1.10 (DAT-16): what is inside a private key never reaches `pending`
  const safeCut = (s) => {
    const stored = secretList().filter((k) => typeof k === "string" && k.length >= 8);
    const half = storedStart(s, stored); // v1.2.1: from here on it may be a stored key
    // hold the trailing run of credential characters (a credential is made only of these) ...
    let i = half;
    for (let before = -1; before !== i;) { before = i; while (i > 0 && CRED_CHAR.test(s[i - 1])) i--; i = besideStored(s, i, stored); }
    // ... and a "Bearer " right before it, so the Bearer pattern still sees its token in the same piece
    const m = OPEN_BEARER.exec(s.slice(0, i));
    if (m) i = m.index;
    const open = OPEN_VALUE.exec(s.slice(-2100));
    if (open) i = Math.min(i, s.length - open[0].length);
    // v1.1.11: ... and the colour code or backslash right before it, whole or half: without it nobody sees that a key starts there
    const code = ESCAPE_HALF.exec(s.slice(Math.max(0, i - ESCAPE_MAX), i));
    if (code) i -= code[0].length;
    if (s.length - i > maxHold) {
      // giant credential-character run: release all but <= maxHold chars, preferably at a non-credential character
      const floor = s.length - maxHold; const limit = s.length - overflowKeep;
      let j = limit;
      while (j > floor && CRED_CHAR.test(s[j - 1])) j--;
      i = Math.min(j > floor ? j : limit, half);
    }
    return besideStored(s, i, stored);
  };
  const release = () => { const out = pending; pending = ""; return fn(out) || ""; };
  return {
    push(chunk) {
      if (chunk == null || chunk === "") return "";
      pending += keys.push(String(chunk));
      const cut = safeCut(pending);
      if (cut <= 0) return "";
      const out = pending.slice(0, cut);
      pending = pending.slice(cut);
      return fn(out) || "";
    },
    flush() {
      pending += keys.end();
      if (!pending) return "";
      return release();
    },
    /** v1.2.26 audit R3: release the tail before a non-text event - unless it looks like a half credential. */
    softFlush() {
      if (!keys.open) pending += keys.end();
      if (!pending) return "";
      if (looksLikeCredentialStart(pending, secretList())) return "";
      return release();
    },
    get pending() { return pending.length + keys.size; },
  };
}

// ---------------------------------------------------------------- DPAPI (Windows, CurrentUser)

const dpapiScript = (op) => String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$in = [Console]::In.ReadToEnd().Trim()
$bytes = [Convert]::FromBase64String($in)
$ent = [Text.Encoding]::UTF8.GetBytes('${ENTROPY}')
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
$out = [System.Security.Cryptography.ProtectedData]::${op}($bytes, $ent, $scope)
[Console]::Out.Write([Convert]::ToBase64String($out))
`;

/** Run DPAPI Protect / Unprotect over stdin -> stdout (base64 in, base64 out). */
export function dpapi(op, inputB64, { spawnImpl = spawn, timeoutMs = 15_000 } = {}) {
  if (op !== "Protect" && op !== "Unprotect") return Promise.reject(new Error("bad DPAPI op"));
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(dpapiScript(op), "utf16le").toString("base64");
    let child;
    try {
      child = spawnHidden("powershell.exe", psHiddenArgs(["-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded]), { stdio: ["pipe", "pipe", "pipe"], ...(spawnImpl !== spawn ? { spawnImpl } : {}) });
    } catch { return reject(new Error(`secure key store: DPAPI ${op} could not start`)); }
    let out = ""; let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; try { child.kill(); } catch { /* ignore */ } reject(new Error(`secure key store: DPAPI ${op} timed out`)); } }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", () => { /* never surfaced: could only ever describe the failure, but stay silent */ });
    child.stdin.on("error", () => { /* child died early */ });
    child.on("error", () => { if (!done) { done = true; clearTimeout(timer); reject(new Error(`secure key store: DPAPI ${op} failed to start`)); } });
    child.on("close", (code) => {
      if (done) return; done = true; clearTimeout(timer);
      const b64 = out.trim();
      if (code !== 0 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return reject(new Error(`secure key store: DPAPI ${op} failed (exit ${code})`));
      resolve(b64);
    });
    child.stdin.end(inputB64, "utf8");
  });
}

// ---------------------------------------------------------------- AES-256-GCM (POSIX fallback / tests)

const keyRefused = (message, cause) => Object.assign(new Error(message, { cause }), { status: 409, code: STORE_UNAVAILABLE });
/**
 * v1.1.10 (DAT-21): the master key of the AES records. Only `create: true` (a value is being saved, and no record needs the old key) may
 * make a new one: a replacement key would leave every value saved so far unreadable for good. Reading never writes.
 */
export function loadMasterKey(keyPath, { create = false } = {}) {
  let bytes = null;
  try { bytes = fs.readFileSync(keyPath); } catch (e) {
    if (e?.code !== "ENOENT") throw keyRefused("secrets.key cannot be read right now, so nothing was changed. Try again in a moment.", e);
  }
  const raw = bytes && Buffer.from(bytes.toString("utf8").replace(/^\uFEFF/, "").trim(), "base64");
  if (raw?.length === 32) return raw;
  if (!create) throw keyRefused(`secrets.key is ${bytes ? "damaged" : "missing"}, so the saved keys cannot be opened. Put your copy of that file back, or remove the saved keys and enter them again.`);
  if (bytes?.length) {
    try { fs.writeFileSync(backupFile(path.dirname(keyPath), `${path.basename(keyPath)}.corrupt-${Date.now()}`), bytes, { flag: "wx", mode: 0o600 }); }
    catch (e) { throw keyRefused("secrets.key is damaged and could not be copied, so nothing was changed. Try again in a moment.", e); }
  }
  const k = crypto.randomBytes(32);
  writeFileAtomic(keyPath, k.toString("base64"));
  try { fs.chmodSync(keyPath, 0o600); } catch { /* best effort on Windows */ }
  return k;
}

function aesEncrypt(masterKey, plaintext, aad) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", masterKey, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const data = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function aesDecrypt(masterKey, e, aad) {
  const d = crypto.createDecipheriv("aes-256-gcm", masterKey, Buffer.from(e.iv, "base64"), { authTagLength: 16 }); // a shorter tag is refused, not compared in part
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(Buffer.from(e.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(e.data, "base64")), d.final()]).toString("utf8");
}

// ---------------------------------------------------------------- store

/**
 * createKeyStore({ dataDir, protector: "auto" | "dpapi" | "aes", platform, dpapiImpl })
 * Returns { setKey, getKey, clearKey, status, has, path, protector }.
 */
export function createKeyStore({ dataDir, protector = "auto", platform = process.platform, dpapiImpl = dpapi } = {}) {
  if (!dataDir) throw new Error("keystore: dataDir required");
  const file = path.join(dataDir, "secrets.bin");
  const keyFile = path.join(dataDir, "secrets.key");
  const mode = protector === "auto" ? (platform === "win32" ? "dpapi" : "aes") : protector;
  if (!["dpapi", "aes"].includes(mode)) throw new Error("keystore: protector must be auto, dpapi or aes");
  const cache = new Map();
  let queue = Promise.resolve();
  const serial = (fn) => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

  let entries = {}; // still encrypted, as in the file
  let known = false; // the file was read (or is not there) at least once
  const disk = createSafeJson({
    file, dataDir, live: true, what: "Your saved keys",
    decode: (j) => (isPlainObject(j) && isPlainObject(j.entries) ? j.entries : wrongShape()),
    adopt: (v) => { entries = v || {}; known = true; },
    write: (next) => {
      if (!Object.keys(next).length) { try { fs.unlinkSync(file); } catch (e) { if (e?.code !== "ENOENT") throw e; } return; }
      writeFileAtomic(file, JSON.stringify({ version: FILE_VERSION, entries: next }));
      try { fs.chmodSync(file, 0o600); } catch { /* best effort on Windows */ }
    },
  });
  const look = () => { disk.fresh(); return entries; };
  /** A value is asked for. A file that was never readable is no "nothing saved": it is waited for, and then said. */
  const wanted = (name) => { look(); if (!known) disk.ready(); return entries[name]; };
  /** Never makes a new master key while a saved value still needs the old one. */
  const canCreateKey = () => !Object.values(entries).some((e) => e?.alg === "aes-256-gcm");
  /** Encrypts, then puts the value into what the file holds by then. */
  async function put(name, value) {
    disk.ready();
    const enc = await encrypt(name, value);
    disk.ready();
    disk.save({ ...entries, [name]: { ...enc, savedAt: Date.now() } });
  }
  function drop(name) {
    disk.ready();
    if (!Object.hasOwn(entries, name)) return;
    const { [name]: _gone, ...rest } = entries;
    disk.save(rest);
  }

  const encrypt = async (name, value) => {
    if (mode === "dpapi") return { alg: "dpapi-currentuser", data: await dpapiImpl("Protect", Buffer.from(value, "utf8").toString("base64")) };
    return { alg: "aes-256-gcm", ...aesEncrypt(loadMasterKey(keyFile, { create: canCreateKey() }), value, `${ENTROPY}:${name}`) };
  };
  const decrypt = async (name, e) => {
    if (e.alg === "dpapi-currentuser") return Buffer.from(await dpapiImpl("Unprotect", e.data), "base64").toString("utf8");
    if (e.alg === "aes-256-gcm") return aesDecrypt(loadMasterKey(keyFile), e, `${ENTROPY}:${name}`);
    throw new Error("secure key store: unknown cipher");
  };

  const store = {
    path: file,
    protector: mode,
    /** Encrypt and save. Never returns or logs the value. */
    setKey(name, value) {
      assertName(name);
      const v = validateKeyValue(value);
      return serial(async () => {
        await put(name, v);
        cache.set(name, v);
        return store.status();
      });
    },
    /** Server-internal only: decrypted value or null. */
    getKey(name) {
      assertName(name);
      return serial(async () => {
        if (cache.has(name)) return cache.get(name);
        const e = wanted(name);
        if (!e) return null;
        let v;
        try { v = await decrypt(name, e); } catch (x) { if (isStoreUnavailable(x)) throw x; throw new Error("secure key store: could not decrypt the saved key (saved by another Windows user or machine?) - save it again"); }
        cache.set(name, v);
        return v;
      });
    },
    clearKey(name) {
      assertName(name);
      return serial(async () => {
        drop(name);
        cache.delete(name);
        return store.status();
      });
    },
    // v2.11.0: server-internal sign-in bundles (text up to 16 KiB). The value is never returned by a route or logged.
    setBlob(name, value) {
      assertBlobName(name);
      if (typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > SECRET_BLOB_MAX_BYTES) throw Object.assign(new Error("this sign-in is too large to save"), { status: 400 });
      return serial(async () => {
        await put(name, value); cache.set(name, value);
      });
    },
    getBlob(name) {
      assertBlobName(name);
      return serial(async () => {
        if (cache.has(name)) return cache.get(name);
        const e = wanted(name); if (!e) return null;
        let v; try { v = await decrypt(name, e); } catch (x) { if (isStoreUnavailable(x)) throw x; return null; } // saved by another Windows user or PC: sign in again
        cache.set(name, v); return v;
      });
    },
    clearBlob(name) {
      assertBlobName(name);
      return serial(async () => { drop(name); cache.delete(name); });
    },
    hasBlob(name) { assertBlobName(name); return cache.has(name) || Boolean(look()[name]); },
    has(name) { assertName(name); return cache.has(name) || Boolean(look()[name]); },
    status() {
      const e = look();
      return { hasOpenAiKey: Boolean(e.openaiApiKey), hasAnthropicKey: Boolean(e.anthropicApiKey) };
    },
  };
  return store;
}
