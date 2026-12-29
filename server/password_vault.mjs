// v1.3.16 Local Encrypted Browser Password Vault
// Stores saved browser logins encrypted at rest in `<dataDir>/browser_vault.bin` using Windows DPAPI (CurrentUser)
// via `server/keystore.mjs`, with an AES-256-GCM fallback on non-Windows/test environments so plaintext NEVER touches disk.
// Supports RFC-4180 CSV import (Chrome, Edge, Opera GX, Brave, Vivaldi, Firefox, Bitwarden, 1Password) with unified merge
// and duplicate-conflict tagging (`Duplicate — different password`).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { dpapi } from "./keystore.mjs";
import { cleanHttpUrl, cleanOrigin } from "./browser_store.mjs";
import { backupFile, backupLabel } from "./data_layout.mjs";

const VAULT_FILE = "browser_vault.bin";
const VAULT_MAX = 5000;
const CSV_MAX_BYTES = 8 * 1024 * 1024;
const MAGIC_DPAPI = "hmd-vault-dpapi-v1:";
const MAGIC_AES = "hmd-vault-aes-v1:";

function httpErr(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

const VAULT_UNREADABLE = "VAULT_UNREADABLE";
/** The saved logins exist but cannot be read right now. Never the same as "there are none" (DAT-15). */
function unreadableErr(cause) {
  const err = httpErr("Your saved logins cannot be read right now, so nothing was changed. Try again, or choose Start a New Vault (the old file is kept).", 503);
  err.code = VAULT_UNREADABLE;
  err.cause = cause;
  return err;
}
export const isVaultUnreadable = (e) => e?.code === VAULT_UNREADABLE;

function cleanText(s, max = 240) {
  return String(s ?? "").replace(/[\r\n\0\t]+/g, " ").trim().slice(0, max);
}

function newId() {
  return `pw_${Date.now().toString(36)}_${crypto.randomBytes(5).toString("hex")}`;
}

const RENAME_WAITS_MS = [20, 60, 150, 300];
/** Rename with a few short retries: on Windows a virus scanner or backup tool can hold a file for a moment. */
async function renameWithRetry(from, to, rename = fs.renameSync) {
  for (let i = 0; ; i++) {
    try { return rename(from, to); } catch (err) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(err?.code) || i >= RENAME_WAITS_MS.length) throw err;
      await new Promise((r) => setTimeout(r, RENAME_WAITS_MS[i]));
    }
  }
}

async function writeFileAtomic(filePath, content, rename) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    await renameWithRetry(tmp, filePath, rename);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * RFC-4180 CSV parser (handles quoted cells, doubled quotes `""`, CRLF/LF, and embedded newlines).
 */
export function parseCsvRows(text) {
  const src = String(text ?? "").replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (src[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

const URL_HEADERS = ["url", "origin", "login_uri", "website", "uri", "hostname", "web address", "site"];
const USER_HEADERS = ["username", "login_username", "user", "email", "login", "account"];
const PASS_HEADERS = ["password", "login_password", "pass", "pwd"];
const NAME_HEADERS = ["name", "title", "service", "label"];
const NOTE_HEADERS = ["note", "notes", "extra", "comment", "comments"];

function pickCol(headers, aliases) {
  for (const a of aliases) {
    const idx = headers.indexOf(a);
    if (idx >= 0) return idx;
  }
  return -1;
}

/**
 * Parse a standard browser / password manager CSV export into normalized login entries.
 */
export function parsePasswordCsv(csvText) {
  const raw = String(csvText ?? "");
  if (Buffer.byteLength(raw, "utf8") > CSV_MAX_BYTES) throw httpErr("CSV file too large (max 8 MB)");
  const rows = parseCsvRows(raw);
  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => String(h || "").trim().toLowerCase());
  const urlCol = pickCol(headers, URL_HEADERS);
  const userCol = pickCol(headers, USER_HEADERS);
  const passCol = pickCol(headers, PASS_HEADERS);
  const nameCol = pickCol(headers, NAME_HEADERS);
  const noteCol = pickCol(headers, NOTE_HEADERS);
  if (urlCol < 0 || passCol < 0) {
    throw httpErr("CSV must include url and password columns (Chrome, Edge, Firefox, Opera, Brave, Bitwarden, or 1Password export)");
  }

  const out = [];
  for (let i = 1; i < rows.length && out.length < VAULT_MAX; i++) {
    const r = rows[i];
    const rawUrl = String(r[urlCol] ?? "").trim();
    const candidateUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : (rawUrl && rawUrl.includes(".") ? `https://${rawUrl}` : "");
    const url = cleanHttpUrl(candidateUrl);
    const origin = cleanOrigin(url);
    const password = String(r[passCol] ?? "");
    if (!url || !origin || !password) continue;
    const username = cleanText(userCol >= 0 ? (r[userCol] ?? "") : "", 240);
    let hostLabel = origin;
    try { hostLabel = new URL(origin).hostname; } catch { /* fallback */ }
    const name = cleanText((nameCol >= 0 ? r[nameCol] : "") || hostLabel, 120) || hostLabel;
    const note = cleanText(noteCol >= 0 ? (r[noteCol] ?? "") : "", 400);
    out.push({ name, url, origin, username, password, note });
  }
  return out;
}

function createAesCipher(keyPath) {
  // Only saving may make a key. Making one while reading would lock the saved logins away for good (DAT-15).
  function getKey({ createIfMissing = false } = {}) {
    let buf = null;
    try { buf = fs.readFileSync(keyPath); } catch (err) { if (err?.code !== "ENOENT") throw err; }
    if (buf?.length === 32) return buf;
    if (!createIfMissing) throw new Error("the local vault key is missing or damaged");
    fs.mkdirSync(path.dirname(keyPath), { recursive: true });
    if (buf?.length) fs.renameSync(keyPath, backupFile(path.dirname(keyPath), `${path.basename(keyPath)}.unreadable.${Date.now()}.bak`)); // kept, never overwritten
    const k = crypto.randomBytes(32);
    fs.writeFileSync(keyPath, k, { mode: 0o600 });
    return k;
  }
  return {
    async protect(plainBuf) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", getKey({ createIfMissing: true }), iv);
      const enc = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
      const tag = cipher.getAuthTag();
      return MAGIC_AES + Buffer.concat([iv, tag, enc]).toString("base64");
    },
    async unprotect(text) {
      const raw = Buffer.from(text.slice(MAGIC_AES.length).trim(), "base64");
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const enc = raw.subarray(28);
      const decipher = crypto.createDecipheriv("aes-256-gcm", getKey({ createIfMissing: false }), iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]);
    },
  };
}

/**
 * Create the encrypted local password vault backed by `<dataDir>/browser_vault.bin`.
 */
export function createPasswordVault({
  dataDir,
  useDpapi = process.platform === "win32" && !process.env.NODE_TEST_CONTEXT,
  dpapiImpl = dpapi,
  renameImpl = fs.renameSync,
} = {}) {
  const dir = path.resolve(String(dataDir || "."));
  const vaultPath = path.join(dir, VAULT_FILE);
  const fallbackAes = createAesCipher(path.join(dir, ".vault_local.key"));

  let entries = null; // lazy-loaded on first operation, cached in memory
  let loadPromise = null;
  let writeChain = Promise.resolve();

  async function encryptEntries(list) {
    const plain = Buffer.from(JSON.stringify({ v: 1, entries: list }), "utf8");
    if (useDpapi) {
      const b64 = await dpapiImpl("Protect", plain.toString("base64"));
      return MAGIC_DPAPI + b64;
    }
    return fallbackAes.protect(plain);
  }

  async function decryptFile(rawText) {
    const s = String(rawText || "").trim();
    let plainBuf;
    if (s.startsWith(MAGIC_DPAPI)) {
      const b64 = await dpapiImpl("Unprotect", s.slice(MAGIC_DPAPI.length).trim());
      plainBuf = Buffer.from(b64, "base64");
    } else if (s.startsWith(MAGIC_AES)) {
      plainBuf = await fallbackAes.unprotect(s);
    } else {
      throw new Error("unrecognized password vault format");
    }
    const parsed = JSON.parse(plainBuf.toString("utf8"));
    if (!Array.isArray(parsed?.entries)) throw new Error("the vault holds no list of logins");
    return parsed.entries;
  }

  /** The vault file as text, or null when there is none yet (missing or 0 bytes). Any other read error is thrown. */
  function readVaultFile() {
    try {
      const text = fs.readFileSync(vaultPath, "utf8");
      return text.length ? text : null;
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  }

  async function ensureLoaded() {
    if (entries !== null) return entries;
    if (!loadPromise) {
      const load = (async () => {
        try {
          const text = readVaultFile();
          const loaded = text === null ? [] : await decryptFile(text);
          entries = loaded
            .filter((e) => e && typeof e === "object" && cleanOrigin(e.origin || e.url) && typeof e.password === "string" && e.password.length > 0)
            .slice(0, VAULT_MAX);
        } catch (err) {
          throw unreadableErr(err);
        }
        return entries;
      })();
      loadPromise = load;
      load.catch(() => { if (loadPromise === load) loadPromise = null; }); // the next call reads the file again
    }
    return loadPromise;
  }

  /** Run one change after the other. A failed one is reported to its own caller only and never blocks the next. */
  function inOrder(task) {
    const run = writeChain.then(task);
    writeChain = run.then(() => {}, () => {});
    return run;
  }

  /**
   * One read-change-save step. `change(list)` works on a deep copy and returns { result, changed }. The copy becomes the
   * live list only after it is safely on disk, so a failed save changes nothing.
   */
  function mutate(change) {
    return inOrder(async () => {
      const next = structuredClone(await ensureLoaded());
      const { result, changed } = change(next);
      if (changed) {
        await writeFileAtomic(vaultPath, await encryptEntries(next), renameImpl);
        entries = next;
      }
      return result;
    });
  }

  function toPublicMeta(e) {
    return {
      id: e.id,
      name: e.name,
      origin: e.origin,
      url: e.url,
      username: e.username,
      note: e.note || "",
      conflict: e.conflict || "",
      conflictSource: e.conflictSource || "",
      createdAt: e.createdAt || 0,
      updatedAt: e.updatedAt || 0,
    };
  }

  return {
    vaultPath,

    /** List saved logins WITHOUT passwords (safe for Options UI & JSON responses). */
    async listMeta({ q = "" } = {}) {
      const list = await ensureLoaded();
      const needle = cleanText(q, 200).toLowerCase();
      const filtered = needle
        ? list.filter((e) =>
            e.name.toLowerCase().includes(needle)
            || e.origin.toLowerCase().includes(needle)
            || e.username.toLowerCase().includes(needle))
        : list;
      return {
        items: filtered.map(toPublicMeta),
        total: list.length,
        conflicts: list.filter((e) => Boolean(e.conflict)).length,
        encryptedWith: useDpapi ? "Windows DPAPI (CurrentUser)" : "AES-256-GCM (local)",
      };
    },

    /** Return logins matching the exact page origin (for 1-click autofill in the built-in browser). */
    async forOrigin(urlOrOrigin, { includeSecrets = false } = {}) {
      const origin = cleanOrigin(urlOrOrigin);
      if (!origin) return { origin: "", items: [] };
      const list = await ensureLoaded();
      const matches = list.filter((e) => e.origin === origin);
      return {
        origin,
        items: matches.map((e) => (includeSecrets
          ? { ...toPublicMeta(e), password: e.password }
          : toPublicMeta(e))),
      };
    },

    /** Reveal a single login's password by id (explicit user action). */
    async reveal(id) {
      const list = await ensureLoaded();
      const item = list.find((e) => e.id === id);
      if (!item) throw httpErr("saved login not found", 404);
      return { id: item.id, origin: item.origin, username: item.username, password: item.password };
    },

    /**
     * The user's own choice when the vault cannot be read: the old file is renamed (never deleted, never decrypted to
     * disk) and an empty vault begins. A vault that can be read is left alone.
     */
    startNewVault() {
      return inOrder(async () => {
        let readable = true;
        try { await ensureLoaded(); } catch (err) { if (!isVaultUnreadable(err)) throw err; readable = false; }
        if (readable) throw httpErr("Your saved logins can be read, so no new vault is needed.", 409);
        const keptAs = backupFile(dir, `${VAULT_FILE}.unreadable.${Date.now()}.bak`);
        await renameWithRetry(vaultPath, keptAs, renameImpl);
        entries = [];
        return { ok: true, keptAs: path.dirname(keptAs) === dir ? path.basename(keptAs) : backupLabel(path.basename(keptAs)) };
      });
    },

    /** Add or update a saved login. */
    async upsert(input = {}) {
      const rawUrl = String(input?.url || input?.origin || "").trim();
      const candidate = /^https?:\/\//i.test(rawUrl) ? rawUrl : (rawUrl && rawUrl.includes(".") ? `https://${rawUrl}` : "");
      const url = cleanHttpUrl(candidate);
      const origin = cleanOrigin(url);
      if (!url || !origin) throw httpErr("a valid http:// or https:// site URL is required");
      const username = cleanText(input?.username || "", 240);
      const password = String(input?.password ?? "");
      if (!password) throw httpErr("password is required");
      let hostLabel = origin;
      try { hostLabel = new URL(origin).hostname; } catch { /* fallback */ }
      const name = cleanText(input?.name || hostLabel, 120) || hostLabel;
      const note = cleanText(input?.note || "", 400);
      const now = Date.now();

      return mutate((list) => {
        if (input?.id) {
          const existing = list.find((e) => e.id === input.id);
          if (!existing) throw httpErr("saved login not found", 404);
          existing.name = name;
          existing.url = url;
          existing.origin = origin;
          existing.username = username;
          existing.password = password;
          existing.note = note;
          existing.conflict = "";
          existing.conflictSource = "";
          existing.updatedAt = now;
          return { result: toPublicMeta(existing), changed: true };
        }

        // Exact duplicate check
        const exact = list.find((e) => e.origin === origin && e.username.toLowerCase() === username.toLowerCase() && e.password === password);
        if (exact) return { result: toPublicMeta(exact), changed: false };

        // Update if same origin + username when explicitly saved by user, unless keeping conflict
        const sameUser = list.find((e) => e.origin === origin && e.username.toLowerCase() === username.toLowerCase());
        if (sameUser && input?.keepDuplicate !== true) {
          sameUser.name = name;
          sameUser.url = url;
          sameUser.password = password;
          sameUser.note = note || sameUser.note;
          sameUser.conflict = "";
          sameUser.conflictSource = "";
          sameUser.updatedAt = now;
          return { result: toPublicMeta(sameUser), changed: true };
        }

        if (list.length >= VAULT_MAX) throw httpErr(`at most ${VAULT_MAX} logins can be stored`);
        const item = {
          id: newId(),
          name,
          url,
          origin,
          username,
          password,
          note,
          conflict: sameUser ? "Duplicate — different password" : "",
          conflictSource: sameUser ? cleanText(input?.sourceLabel || "", 60) : "",
          createdAt: now,
          updatedAt: now,
        };
        list.unshift(item);
        return { result: toPublicMeta(item), changed: true };
      });
    },

    /** Delete a saved login by id. */
    async remove(id) {
      return mutate((list) => {
        const idx = list.findIndex((e) => e.id === id);
        if (idx < 0) throw httpErr("saved login not found", 404);
        list.splice(idx, 1);
        return { result: { ok: true, id }, changed: true };
      });
    },

    /** Import passwords from a standard CSV export with seamless deduplication & conflict tagging. */
    async importCsv(csvText, { sourceLabel = "CSV import" } = {}) {
      const parsed = parsePasswordCsv(csvText);
      return mutate((list) => {
        const src = cleanText(sourceLabel, 60) || "CSV import";
        let added = 0;
        let skipped = 0;
        let conflicts = 0;
        const now = Date.now();

        for (const row of parsed) {
          if (list.length >= VAULT_MAX) { skipped++; continue; }
          const userKey = row.username.toLowerCase();
          const exact = list.find((e) => e.origin === row.origin && e.username.toLowerCase() === userKey && e.password === row.password);
          if (exact) {
            skipped++;
            continue;
          }
          const sameUser = list.find((e) => e.origin === row.origin && e.username.toLowerCase() === userKey);
          const isConflict = Boolean(sameUser);
          if (isConflict) conflicts++;
          list.push({
            id: newId(),
            name: row.name,
            url: row.url,
            origin: row.origin,
            username: row.username,
            password: row.password,
            note: row.note,
            conflict: isConflict ? "Duplicate — different password" : "",
            conflictSource: isConflict ? src : "",
            createdAt: now,
            updatedAt: now,
          });
          added++;
        }

        return { result: { ok: true, added, skipped, conflicts, total: list.length }, changed: added > 0 };
      });
    },

    /**
     * v2.0 Pass 1B: every saved login WITH its password, in memory only, for the encrypted `.hmdbackup` bundle
     * (re-wrapped under the backup password there). Never written to disk in plaintext.
     */
    async exportForBackup() {
      const list = await ensureLoaded();
      return list.map((e) => ({ ...e }));
    },

    /**
     * v2.0 Pass 1B: merge logins from a decrypted backup bundle into this vault (re-encrypted with DPAPI / local AES by
     * persist()). Never deletes: exact duplicates are skipped, same origin + username with another password is kept as
     * a tagged conflict, exactly like the CSV import.
     */
    async importFromBackup(items, { sourceLabel = "Backup restore" } = {}) {
      return mutate((list) => {
        const src = cleanText(sourceLabel, 60) || "Backup restore";
        let added = 0;
        let skipped = 0;
        let conflicts = 0;
        const now = Date.now();
        for (const raw of Array.isArray(items) ? items : []) {
          const url = cleanHttpUrl(String(raw?.url || raw?.origin || ""));
          const origin = cleanOrigin(raw?.origin || url);
          const password = typeof raw?.password === "string" ? raw.password : "";
          if (!origin || !password || list.length >= VAULT_MAX) { skipped++; continue; }
          const username = cleanText(raw?.username || "", 240);
          const userKey = username.toLowerCase();
          if (list.find((e) => e.origin === origin && e.username.toLowerCase() === userKey && e.password === password)) { skipped++; continue; }
          const sameUser = list.find((e) => e.origin === origin && e.username.toLowerCase() === userKey);
          if (sameUser) conflicts++;
          let hostLabel = origin;
          try { hostLabel = new URL(origin).hostname; } catch { /* fallback */ }
          const id = typeof raw?.id === "string" && /^pw_[\w]{1,60}$/.test(raw.id) && !list.some((e) => e.id === raw.id) ? raw.id : newId();
          list.push({
            id,
            name: cleanText(raw?.name || hostLabel, 120) || hostLabel,
            url: url || origin,
            origin,
            username,
            password,
            note: cleanText(raw?.note || "", 400),
            conflict: sameUser ? "Duplicate — different password" : "",
            conflictSource: sameUser ? src : "",
            createdAt: Number.isFinite(raw?.createdAt) ? raw.createdAt : now,
            updatedAt: Number.isFinite(raw?.updatedAt) ? raw.updatedAt : now,
          });
          added++;
        }
        return { result: { ok: true, added, skipped, conflicts, total: list.length }, changed: added > 0 };
      });
    },
  };
}
