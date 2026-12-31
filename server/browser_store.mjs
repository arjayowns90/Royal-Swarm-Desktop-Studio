// v1.3.0 Persistent Browser Store (<dataDir>/browser_data.json).
// Stores History, Bookmarks (with folders + Netscape HTML / Chrome JSON import), Downloads log, per-origin zoom,
// site permissions, and browser settings atomically. Private tabs NEVER write to history, downloads, or disk.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { safeSlice } from "./context_meter.mjs";
import { backupFile } from "./data_layout.mjs";
import { STORE_UNAVAILABLE, markWriteFailure } from "./safe_json_store.mjs";
import { writeFileAtomic } from "./state_store.mjs";
import { DEFAULT_HOMEPAGE } from "../web/address_bar.js";

export { DEFAULT_HOMEPAGE };
export const HISTORY_MAX = 5000;
export const BOOKMARKS_MAX = 5000;
export const DOWNLOADS_MAX = 500;
/** v2.4.2 (DAT-07): non-critical updates (history visits, Google badge) coalesce into one write this long after the last. */
export const BROWSER_SAVE_DEBOUNCE_MS = 500;
/** Download states that reach disk; live "progress" ticks stay in memory only. */
export const DOWNLOAD_PERSIST_STATES = Object.freeze(["started", "paused", "resumed", "done", "failed", "canceled"]);
/** The answer to an edit that would put one page into one folder twice (409). Trying again does not help, unlike with STORE_UNAVAILABLE. */
export const BOOKMARK_DUPLICATE = "BOOKMARK_DUPLICATE";
const DOWNLOAD_STATES = Object.freeze(["started", "progress", "paused", "resumed", "done", "failed", "canceled"]);
export const SEARCH_ENGINE_IDS = Object.freeze(["google", "duckduckgo", "bing", "brave", "perplexity", "custom"]);
export const TRACKING_LEVELS = Object.freeze(["none", "basic", "balanced", "strict"]);
export const POPUP_POLICIES = Object.freeze(["signin_only", "allow", "block"]);
export const PERMISSION_KINDS = Object.freeze(["microphone", "camera", "geolocation", "notifications", "clipboard"]);
export const PERMISSION_VALUES = Object.freeze(["allow", "deny", "default"]);

export const DEFAULT_BROWSER_SETTINGS = Object.freeze({
  searchEngine: "google",
  customSearchUrl: "",
  homepage: DEFAULT_HOMEPAGE,
  newTabUrl: DEFAULT_HOMEPAGE,
  showBookmarksBar: false,
  downloadsDir: "",
  askDownloadConfirm: false,
  trackingPrevention: "none",
  popupPolicy: "signin_only",
  perSiteZoom: true,
  pageBarDocking: true,
});

const httpErr = (msg, status = 400) => Object.assign(new Error(msg), { status });
const cleanText = (v, max = 300) => (typeof v === "string" ? safeSlice(v.replace(/[\u0000-\u001f\u007f]/g, " ").trim(), 0, max) : "");
const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString("hex")}`;

export function cleanHttpUrl(raw, max = 8192) {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  if (!s || s.length > max || /[\u0000-\u001f\u007f]/.test(s)) return "";
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return "";
    if (u.username || u.password) return "";
    return u.href;
  } catch {
    return "";
  }
}

/** v1.2.1 (B1): the same for an address that will be saved: the limit also counts it as it is written down, where one letter can become nine characters. */
function newHttpUrl(raw, max = 8192) { const u = cleanHttpUrl(raw, max); return u.length > max ? "" : u; }
/** One that is saved already loads whatever its length is. */
const savedHttpUrl = (raw) => cleanHttpUrl(raw, Infinity);
const badBookmarkUrl = (raw) => httpErr(cleanHttpUrl(raw, Infinity) ? "this address is too long to be saved" : "bookmark URL must be http:// or https://");

export function cleanOrigin(raw) {
  const u = cleanHttpUrl(raw, 2048);
  if (!u) return "";
  try {
    return new URL(u).origin;
  } catch {
    return "";
  }
}

export function normalizeBrowserSettings(raw, base = DEFAULT_BROWSER_SETTINGS, { max = 2048 } = {}) { // max = Infinity: they come from the saved file
  const cur = { ...DEFAULT_BROWSER_SETTINGS, ...(base && typeof base === "object" ? base : {}) };
  if (!raw || typeof raw !== "object") return cur;
  if (typeof raw.searchEngine === "string" && SEARCH_ENGINE_IDS.includes(raw.searchEngine)) cur.searchEngine = raw.searchEngine;
  if ("customSearchUrl" in raw) {
    const s = cleanText(raw.customSearchUrl, max);
    if (s === "") cur.customSearchUrl = "";
    else {
      const test = cleanHttpUrl(s.replace(/%s/g, "test"), max);
      if (!test || !s.includes("%s")) throw httpErr("customSearchUrl must be an http(s) URL containing %s");
      cur.customSearchUrl = s;
    }
  }
  if ("homepage" in raw) {
    const s = cleanText(raw.homepage, max);
    if (s === "") cur.homepage = "";
    else {
      const u = newHttpUrl(s, max);
      if (!u) throw httpErr("homepage must be a valid http(s) URL");
      cur.homepage = u;
    }
  }
  if ("newTabUrl" in raw) {
    const s = cleanText(raw.newTabUrl, max);
    if (s === "") cur.newTabUrl = "";
    else {
      const u = newHttpUrl(s, max);
      if (!u) throw httpErr("newTabUrl must be a valid http(s) URL");
      cur.newTabUrl = u;
    }
  }
  if (typeof raw.showBookmarksBar === "boolean") cur.showBookmarksBar = raw.showBookmarksBar;
  if ("downloadsDir" in raw) cur.downloadsDir = cleanText(raw.downloadsDir, 512);
  if (typeof raw.askDownloadConfirm === "boolean") cur.askDownloadConfirm = raw.askDownloadConfirm;
  if (typeof raw.trackingPrevention === "string" && TRACKING_LEVELS.includes(raw.trackingPrevention)) cur.trackingPrevention = raw.trackingPrevention;
  if (typeof raw.popupPolicy === "string" && POPUP_POLICIES.includes(raw.popupPolicy)) cur.popupPolicy = raw.popupPolicy;
  if (typeof raw.perSiteZoom === "boolean") cur.perSiteZoom = raw.perSiteZoom;
  if (typeof raw.pageBarDocking === "boolean") cur.pageBarDocking = raw.pageBarDocking;
  return cur;
}

export function normalizeSiteZoom(raw, base = {}) {
  const out = { ...(base && typeof base === "object" ? base : {}) };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [host, val] of Object.entries(raw)) {
    const k = cleanText(host, 255).toLowerCase();
    if (!k) continue;
    if (val === null || val === 1) { delete out[k]; continue; }
    const n = Number(val);
    if (Number.isFinite(n) && n >= 0.25 && n <= 5) out[k] = Math.round(n * 100) / 100;
  }
  // Cap map size cleanly
  const keys = Object.keys(out);
  if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete out[k];
  return out;
}

export function normalizeSitePermissions(raw, base = {}) {
  const out = {};
  for (const [k, v] of Object.entries(base && typeof base === "object" ? base : {})) {
    if (v && typeof v === "object") out[k] = { ...v };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [rawOrigin, perms] of Object.entries(raw)) {
    const origin = cleanOrigin(rawOrigin);
    if (!origin) continue;
    if (perms === null) { delete out[origin]; continue; }
    if (typeof perms !== "object" || Array.isArray(perms)) continue;
    const entry = { ...(out[origin] || {}) };
    for (const [kind, decision] of Object.entries(perms)) {
      if (!PERMISSION_KINDS.includes(kind)) continue;
      if (decision === null || decision === "default") delete entry[kind];
      else if (PERMISSION_VALUES.includes(decision)) entry[kind] = decision;
    }
    if (Object.keys(entry).length) out[origin] = entry;
    else delete out[origin];
  }
  return out;
}

const HTML_SIGNS = Object.freeze({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" });
/** v1.2.1 (B4): every sign is read once, so "&amp;lt;" stays the text "&lt;". A number that is no character is left out. */
const decodeHtmlEntities = (s) => String(s || "").replace(/&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-f]+));/gi, (_, name, dec, hex) => {
  if (name) return HTML_SIGNS[name.toLowerCase()];
  const c = dec ? Number(dec) : Number.parseInt(hex, 16);
  return c >= 32 && c <= 0x10ffff && !(c >= 0xd800 && c <= 0xdfff) ? String.fromCodePoint(c) : "";
});

/**
 * Pure bookmarks importer: supports BOTH Chrome/Edge `Bookmarks` JSON AND Netscape Bookmark HTML.
 * Returns normalized `{ title, url, folder, createdAt }[]` (only valid `http(s)://` URLs).
 */
export function parseBookmarksImport(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) throw httpErr("bookmark import content is empty");
  const text = rawText.trim();
  const out = [];

  // 1. Chrome / Edge JSON (`{ "roots": { "bookmark_bar": ..., "other": ..., "synced": ... } }`)
  if (text.startsWith("{") || text.startsWith("[")) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw httpErr("invalid JSON bookmark file"); }
    const walkChrome = (node, folderParts) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { for (const child of node) walkChrome(child, folderParts); return; }
      if (node.type === "url" || (typeof node.url === "string" && !Array.isArray(node.children))) {
        const url = newHttpUrl(node.url);
        if (!url) return;
        const title = cleanText(node.name || node.title || url, 200) || url;
        const folder = safeSlice(folderParts.filter(Boolean).join("/"), 0, 120);
        out.push({ title, url, folder, createdAt: Date.now() });
        return;
      }
      if (Array.isArray(node.children)) {
        const name = cleanText(node.name || node.title || "", 60);
        const skipRoot = !folderParts.length && /^(bookmarks bar|bookmark bar|favorites bar|other bookmarks|mobile bookmarks|synced)$/i.test(name);
        const nextFolder = skipRoot ? folderParts : name ? [...folderParts, name] : folderParts;
        for (const child of node.children) walkChrome(child, nextFolder);
      }
    };
    if (parsed && typeof parsed === "object" && parsed.roots && typeof parsed.roots === "object") {
      for (const rootNode of Object.values(parsed.roots)) walkChrome(rootNode, []);
    } else {
      walkChrome(parsed, []);
    }
    return out.slice(0, BOOKMARKS_MAX);
  }

  // 2. Netscape Bookmark HTML (`<DL>`, `<DT><H3>Folder</H3>`, `<DT><A HREF="...">Title</A>`)
  if (!/<a\b[^>]*href\s*=/i.test(text)) throw httpErr("unsupported bookmark format (expected Chrome/Edge JSON or Netscape HTML)");
  const folderStack = [];
  let pendingFolder = null;
  const tokenRe = /<(\/?)(dl|h3|a)\b([^>]*)>([^<]*)/gi;
  let m;
  while ((m = tokenRe.exec(text)) !== null && out.length < BOOKMARKS_MAX) {
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    const attrs = m[3] || "";
    const inner = m[4] || "";
    if (tag === "h3" && !closing) {
      const name = cleanText(decodeHtmlEntities(inner), 60);
      if (name && !/^(bookmarks bar|bookmarks menu|favorites bar|bookmarks)$/i.test(name)) pendingFolder = name;
      else pendingFolder = "";
    } else if (tag === "dl" && !closing) {
      folderStack.push(pendingFolder || "");
      pendingFolder = null;
    } else if (tag === "dl" && closing) {
      if (folderStack.length) folderStack.pop();
      pendingFolder = null;
    } else if (tag === "a" && !closing) {
      const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
      const rawUrl = decodeHtmlEntities(hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "");
      const url = newHttpUrl(rawUrl);
      if (!url) continue;
      const title = cleanText(decodeHtmlEntities(inner), 200) || url;
      const folder = safeSlice(folderStack.filter(Boolean).join("/"), 0, 120);
      out.push({ title, url, folder, createdAt: Date.now() });
    }
  }
  return out;
}

function cleanGoogleAvatarUrl(raw) {
  const u = cleanHttpUrl(raw, 2048);
  if (!u || !u.startsWith("https://")) return "";
  try {
    const host = new URL(u).hostname.toLowerCase();
    if (host.endsWith(".googleusercontent.com") || host === "googleusercontent.com" || host.endsWith(".ggpht.com")) {
      return u;
    }
  } catch { /* ignore */ }
  return "";
}

export function normalizeGoogleProfile(raw) {
  if (!raw || typeof raw !== "object") {
    return { signedIn: false, name: "", email: "", avatarUrl: "", updatedAt: 0 };
  }
  const signedIn = raw.signedIn === true;
  if (!signedIn) {
    return { signedIn: false, name: "", email: "", avatarUrl: "", updatedAt: Number(raw.updatedAt) || 0 };
  }
  return {
    signedIn: true,
    name: cleanText(raw.name || "", 120),
    email: cleanText(raw.email || "", 160),
    avatarUrl: cleanGoogleAvatarUrl(raw.avatarUrl || ""),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}

function defaultData() {
  return {
    v: 1,
    history: [],
    bookmarks: [],
    downloads: [],
    siteZoom: {},
    sitePermissions: {},
    settings: { ...DEFAULT_BROWSER_SETTINGS },
    googleProfile: normalizeGoogleProfile(null),
  };
}

// ---- v1.1.10 (DAT-21): one wrong value in the file (a number as a title, a list as a folder) made every later search or list fail.
// Each field of a saved row has one kind. A row without its main field is left out, any other wrong field gets an empty value.
const str = (v) => typeof v === "string"; const num = (v) => Number.isFinite(v) && v >= 0;
const field = (ok, empty) => Object.freeze({ ok, empty });
const NEEDED = (ok) => Object.freeze({ ok, needed: true });
const TEXT = field(str, () => ""); const WHEN = field(num, () => 0); const WHEN_OR_NULL = field((v) => v === null || num(v), () => null);
const HISTORY_ROW = Object.freeze({ id: field((v) => str(v) && v, () => newId("h")), url: NEEDED(savedHttpUrl), title: TEXT, favicon: TEXT, visitedAt: WHEN, visitCount: field(num, () => 1) });
const BOOKMARK_ROW = Object.freeze({ id: field((v) => str(v) && v, () => newId("bm")), url: NEEDED(savedHttpUrl), title: TEXT, folder: TEXT, favicon: TEXT, createdAt: WHEN });
const DOWNLOAD_ROW = Object.freeze({ id: field((v) => str(v) && v, () => newId("dl")), name: NEEDED(str), url: TEXT, path: TEXT, state: field((v) => DOWNLOAD_STATES.includes(v), () => "failed"), receivedBytes: WHEN, totalBytes: WHEN, dangerous: field((v) => typeof v === "boolean", () => false), startedAt: WHEN, finishedAt: WHEN_OR_NULL });
function cleanRow(row, fields, onRepair) {
  if (!row || typeof row !== "object" || Array.isArray(row)) { onRepair(); return null; }
  const out = { ...row };
  for (const [key, f] of Object.entries(fields)) {
    if (f.ok(row[key])) continue;
    if (f.needed) { onRepair(); return null; }
    out[key] = f.empty();
    if (row[key] !== undefined) onRepair(); // a field an older version did not have yet is no damage
  }
  for (const key of ["conflict", "conflictSource"]) if (key in out && !str(out[key])) { delete out[key]; onRepair(); }
  return out;
}

/**
 * v1.1.10 (DAT-07): what a DELETE of the history or the downloads names: exactly one of id, sinceMs (a time above 0) and all.
 * In the address `all` is "1", in the body the boolean true. Nothing, two at once or anything unclear is a 400, never "delete everything".
 */
export function deleteSelector(query, body = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw httpErr("a JSON object is required");
  const picked = {};
  for (const name of ["id", "sinceMs", "all"]) {
    const asked = query.getAll(name); const stated = Object.hasOwn(body, name) && body[name] !== null;
    const inBody = stated && !(name === "all" && body.all === false); // "all": false next to an id says nothing, but next to ?all=1 it contradicts it
    if (asked.length + (stated ? 1 : 0) > 1) throw httpErr(`${name} was given more than once`);
    if (!asked.length && !inBody) continue;
    const raw = inBody ? body[name] : asked[0];
    if (name === "id") { if (typeof raw !== "string" || !raw.trim()) throw httpErr("id must be the id of one entry"); picked.id = raw; }
    else if (name === "all") { if (raw !== (inBody ? true : "1")) throw httpErr("all must be 1 in the address or true in the body"); picked.all = true; }
    else {
      const n = inBody ? raw : /^\d{1,16}$/.test(raw) ? Number(raw) : NaN;
      if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) throw httpErr("sinceMs must be a time in milliseconds above 0");
      picked.sinceMs = n;
    }
  }
  if (Object.keys(picked).length !== 1) throw httpErr("name exactly one of id, sinceMs or all");
  return picked;
}
/** Which rows a checked selector removes. Refuses an unclear one here too, so no caller can empty a list by accident. */
function removedBy({ id = null, sinceMs = null, all = false } = {}, when) {
  if ((id !== null) + (sinceMs !== null) + (all !== false) !== 1 || (id !== null && (typeof id !== "string" || !id)) || (sinceMs !== null && !(Number.isFinite(sinceMs) && sinceMs > 0)) || (all !== false && all !== true)) throw httpErr("name exactly one of id, sinceMs or all");
  return (row) => all || (id !== null ? row.id === id : (row[when] || 0) >= sinceMs);
}

/** Takes the matching rows out of one list. The counts are those of the same list, before and after. */
function dropRows(d, list, gone) {
  const before = d[list].length;
  d[list] = d[list].filter((row) => !gone(row));
  return { removed: before - d[list].length, remaining: d[list].length };
}
/** One visit: the same page within 10 s is the same visit, otherwise it counts up. The page goes to the front of the list. */
function applyHistoryVisit(d, { id, url, title, favicon, now }) {
  const at = d.history.findIndex((h) => h.url === url);
  const prev = at >= 0 ? d.history.splice(at, 1)[0] : null;
  const item = prev
    ? { ...prev, title: title || prev.title, favicon: favicon || prev.favicon, visitedAt: now, visitCount: (prev.visitCount || 1) + (now - (prev.visitedAt || 0) > 10_000 ? 1 : 0) }
    : { id, url, title, favicon, visitedAt: now, visitCount: 1 };
  d.history.unshift(item);
  if (d.history.length > HISTORY_MAX) d.history.length = HISTORY_MAX;
  return item;
}
const ENDED_STATES = Object.freeze(["done", "failed", "canceled"]);
/** One report about a download. idx: where it was in the list, -1 = it is new. */
function applyDownload(d, { id, name, url, path: filePath, state, receivedBytes, totalBytes, dangerous, now }) {
  const idx = d.downloads.findIndex((x) => x.id === id);
  if (idx < 0) {
    const item = { id, name, url, path: filePath, state, receivedBytes, totalBytes, dangerous, startedAt: now, finishedAt: ENDED_STATES.includes(state) ? now : null }; // v1.2.1 (B3): a saved page is done in its first report
    d.downloads.unshift(item);
    if (d.downloads.length > DOWNLOADS_MAX) d.downloads.length = DOWNLOADS_MAX;
    return { item, idx, prevState: null };
  }
  const prev = d.downloads[idx];
  const item = {
    ...prev,
    name: name || prev.name,
    url: url || prev.url,
    path: filePath || prev.path,
    state,
    receivedBytes: receivedBytes || prev.receivedBytes,
    totalBytes: totalBytes || prev.totalBytes,
    dangerous: dangerous || prev.dangerous,
    finishedAt: ENDED_STATES.includes(state) ? now : prev.finishedAt,
  };
  d.downloads[idx] = item;
  return { item, idx, prevState: prev.state };
}

const RESERVED_NAME_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9]|lpt[0-9]) *(?:\.|$)/i;
const SAME_NAME_MAX = 500;
/** v1.1.10 (DAT-07): saves a page as a new file and never over an older one: "Page.mhtml", "Page (2).mhtml", ... Returns { name, path }. */
export function savePageFile(folder, title, content) {
  let stem = String(title || "page").replace(/[^\w .-]/g, "_").trim().slice(0, 80).replace(/\.mhtml$/i, "").replace(/[ .]+$/, "") || "page";
  if (RESERVED_NAME_RE.test(stem)) stem = `_${stem}`; // Windows takes "con.mhtml" for a device
  for (let n = 1; n <= SAME_NAME_MAX; n++) {
    const name = `${stem}${n > 1 ? ` (${n})` : ""}.mhtml`; const dest = path.join(folder, name);
    let fd; try { fd = fs.openSync(dest, "wx"); } catch (e) { if (e?.code === "EEXIST" || e?.code === "EISDIR") continue; throw e; }
    try { fs.writeFileSync(fd, content, "utf8"); } catch (e) { try { fs.closeSync(fd); } catch { /* the first error counts */ } fd = null; try { fs.unlinkSync(dest); } catch { /* same */ } throw e; } finally { if (fd !== null) fs.closeSync(fd); }
    return { name, path: dest };
  }
  throw httpErr(`there are already ${SAME_NAME_MAX} saved pages with this name`, 409);
}

/**
 * Create the persistent browser store backed by `<dataDir>/browser_data.json`.
 */
export function createBrowserStore({ dataDir, debounceMs = BROWSER_SAVE_DEBOUNCE_MS, readImpl = fs.readFileSync } = {}) {
  const dir = path.resolve(String(dataDir || "."));
  const dataPath = path.join(dir, "browser_data.json");

  /** The saved text as data, or null when it is damaged. v1.1.10 (DAT-21): `repaired` says that a row was left out or got a wrong field replaced. */
  let repaired = false;
  function parse(text) {
    let raw;
    try { raw = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return null; }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const out = defaultData();
    const rows = (key, clean, max) => {
      if (raw[key] === undefined) return [];
      if (!Array.isArray(raw[key])) { repaired = true; return []; }
      return raw[key].map((row) => cleanRow(row, clean, () => { repaired = true; })).filter(Boolean).slice(0, max);
    };
    out.history = rows("history", HISTORY_ROW, HISTORY_MAX);
    out.bookmarks = rows("bookmarks", BOOKMARK_ROW, BOOKMARKS_MAX);
    out.downloads = rows("downloads", DOWNLOAD_ROW, DOWNLOADS_MAX);
    out.siteZoom = normalizeSiteZoom(raw.siteZoom, {});
    out.sitePermissions = normalizeSitePermissions(raw.sitePermissions, {});
    const settings = raw.settings && typeof raw.settings === "object" && !Array.isArray(raw.settings) ? raw.settings : {};
    for (const k of Object.keys(DEFAULT_BROWSER_SETTINGS)) { // one bad value costs that setting only
      if (!Object.hasOwn(settings, k)) continue;
      if (typeof settings[k] !== typeof DEFAULT_BROWSER_SETTINGS[k]) { repaired = true; continue; }
      try { out.settings = normalizeBrowserSettings({ [k]: settings[k] }, out.settings, { max: Infinity }); } catch { repaired = true; }
    }
    out.googleProfile = normalizeGoogleProfile(raw.googleProfile);
    return out;
  }
  /** "" = there is nothing yet. Throws when the file exists and cannot be read. */
  function readSaved() {
    try { return String(readImpl(dataPath, "utf8")); } catch (e) { if (e?.code === "ENOENT") return ""; throw e; }
  }

  // A file that cannot be read right now (a virus scan, a sync tool) is not a damaged one: it is tried again before the first save, and
  // nothing is written over it until then. A damaged file is copied to the backups first, and only then replaced.
  let data = defaultData();
  let unread = false;
  // v1.1.11: while the file could not be read, only what happens by itself waits here: visits and downloads, as { key, apply(data, row), row }. They are played
  // back on what the file held. A change the user asked for never waits: it is refused with 409, and what was refused never happens later.
  const later = [];
  // An entry is { key, apply, row }. A newer report of the same download takes the place of the older one, but what only the older one knew (its
  // size, its name, when it began) stays. Never more than HISTORY_MAX entries: the oldest visit goes first, a download only when there is no visit.
  const record = (key, apply, row, { replace = false } = {}) => {
    if (!unread) return apply(data, row);
    const last = replace ? later.findLastIndex((x) => x.key === key) : -1;
    if (last >= 0) later[last] = { key, apply, row: { ...row, ...Object.fromEntries(Object.entries(later[last].row).filter(([k, v]) => v && (k === "now" || !row[k]))) } };
    else later.push({ key, apply, row });
    if (later.length > HISTORY_MAX) later.splice(Math.max(0, later.findIndex((x) => x.key === "visit")), 1);
    return apply(data, row);
  };
  let damaged = false;
  try {
    let text = "";
    for (let left = 3; ; left--) {
      try { text = readSaved(); break; } catch (e) { if (left <= 1) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40); }
    }
    const saved = text.trim() ? parse(text) : data;
    if (saved) data = saved;
    if (!saved || repaired) { damaged = true; try { keepDamaged(); } catch { /* tried again before the first save */ } }
  } catch { unread = true; }
  function keepDamaged() {
    fs.copyFileSync(dataPath, backupFile(dir, `browser_data.json.corrupt-${Date.now()}`));
    damaged = false; repaired = false;
  }
  /** Before anything is written: what could not be read or copied at the start. Throws while it still cannot. */
  function settleSaved() {
    if (unread) {
      const text = readSaved();
      const saved = text.trim() ? parse(text) : defaultData();
      if (saved) { for (const { apply, row } of later) apply(saved, row); data = saved; } // a visit finds its saved row, with its id and its count
      if (!saved || repaired) damaged = true;
      later.length = 0;
      unread = false;
    }
    if (damaged) keepDamaged();
  }
  const WHAT = "Your browser data";
  const busy = (cause) => Object.assign(new Error(`${WHAT} cannot be read right now, so nothing was changed. Another program may be using browser_data.json. Try again in a moment.`, { cause }), { status: 409, code: STORE_UNAVAILABLE });
  /** Before a list is shown: the saved one, never the empty stand-in from a start with a locked file. A damaged file that cannot be copied yet can still be shown. */
  function readable() { if (unread) { try { settleSaved(); } catch (e) { if (unread) throw busy(e); } } }
  /** Before a change: the saved data is in memory, and a damaged original is copied. */
  function writable() { try { settleSaved(); } catch (e) { throw busy(e); } }
  /** Before something is only noted down: read it if that works by now. */
  function catchUp() { try { readable(); } catch { /* it waits in `later` */ } }

  // v2.4.2 (DAT-07): compact JSON (no pretty-print), explicit user actions write at once, routine updates are debounced
  // (.unref()'d timer) and flush() (server close / POST /api/shutdown) writes anything pending synchronously.
  let saveTimer = null;
  let dirty = false;
  let writes = 0;
  const waitMs = Number.isFinite(debounceMs) && debounceMs >= 0 ? debounceMs : BROWSER_SAVE_DEBOUNCE_MS;
  /** The one place that writes the file. Everything noted down before is in `data` as well, so nothing is pending after it. */
  function persist(data) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      writeFileAtomic(dataPath, JSON.stringify(data));
    } catch (e) { throw markWriteFailure(e, WHAT, "browser_data.json"); }
    writes++;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    dirty = false;
  }
  function save() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try { writable(); persist(data); } catch (e) { dirty = true; throw e; } // kept pending: the next save / flush() retries it
  }
  /**
   * v1.1.11: one change the user asked for, all or nothing. make() works on a copy and may refuse (400, 404, 409); the copy counts only when it is on the
   * disk. A change that failed leaves no trace: not in memory, not in what is still to be written. worth(): false = there is nothing to write.
   */
  function commit(make, worth = () => true) {
    writable();
    const next = structuredClone(data);
    const out = make(next);
    if (worth(out)) persist(next);
    data = next;
    return out;
  }
  function scheduleSave() {
    dirty = true;
    if (waitMs <= 0) { try { save(); } catch { /* retried by flush() */ } return; }
    if (saveTimer) return;
    saveTimer = setTimeout(() => { saveTimer = null; if (dirty) { try { save(); } catch { /* retried by flush() */ } } }, waitMs);
    saveTimer.unref?.();
  }
  function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    if (dirty) save();
  }

  return {
    dataPath,
    flush,
    get pendingWrite() { return dirty; },
    get diskWrites() { return writes; },

    // ---- History
    getHistory({ q = "", limit = 200 } = {}) {
      readable();
      const needle = cleanText(q, 200).toLowerCase();
      const cap = Math.max(1, Math.min(1000, Number(limit) || 200));
      const rows = needle
        ? data.history.filter((h) => h.url.toLowerCase().includes(needle) || (h.title || "").toLowerCase().includes(needle))
        : data.history;
      return { items: rows.slice(0, cap), total: rows.length };
    },

    recordHistory(entry, { isPrivate = false } = {}) {
      if (isPrivate || entry?.private === true) return null;
      const url = newHttpUrl(entry?.url);
      if (!url) return null;
      const title = cleanText(entry?.title || "", 240);
      const favicon = newHttpUrl(entry?.favicon || "", 2048);
      const visit = { id: newId("h"), url, title, favicon, now: Number(entry?.visitedAt) || Date.now() };
      catchUp();
      const item = record("visit", applyHistoryVisit, visit);
      scheduleSave(); // a page load's title + loaded visits coalesce into one write
      return item;
    },

    deleteHistory(which) {
      const gone = removedBy(which, "visitedAt");
      return commit((d) => dropRows(d, "history", gone), (r) => r.removed > 0);
    },

    // ---- Bookmarks
    getBookmarks() {
      readable();
      const folders = [...new Set(data.bookmarks.map((b) => b.folder).filter(Boolean))].sort((a, b) => a.localeCompare(b));
      return { bookmarks: data.bookmarks.slice(), folders };
    },

    addBookmark(entry) {
      const url = newHttpUrl(entry?.url);
      if (!url) throw badBookmarkUrl(entry?.url);
      const title = cleanText(entry?.title || url, 200) || url;
      const folder = cleanText(entry?.folder || "", 120);
      const favicon = newHttpUrl(entry?.favicon || "", 2048);
      return commit((d) => {
        // Update existing bookmark with same URL & folder rather than duplicating
        const existing = d.bookmarks.find((b) => b.url === url && b.folder === folder);
        if (existing) {
          existing.title = title;
          if (favicon) existing.favicon = favicon;
          return existing;
        }
        if (d.bookmarks.length >= BOOKMARKS_MAX) throw httpErr(`at most ${BOOKMARKS_MAX} bookmarks can be saved`);
        const item = { id: newId("bm"), title, url, folder, favicon, createdAt: Date.now() };
        d.bookmarks.push(item);
        return item;
      });
    },

    updateBookmark(id, patch = {}) {
      return commit((d) => {
        const item = d.bookmarks.find((b) => b.id === id);
        if (!item) throw httpErr("bookmark not found", 404);
        const url = "url" in patch && patch.url !== item.url ? newHttpUrl(patch.url) : item.url;
        if (!url) throw badBookmarkUrl(patch.url);
        const folder = "folder" in patch ? cleanText(patch.folder, 120) : item.folder;
        // v1.1.11: a move onto another bookmark is refused. Two equal ones that an older version made can still be renamed and moved apart.
        const moved = url !== item.url || folder !== item.folder;
        if (moved && d.bookmarks.some((b) => b.id !== id && b.url === url && b.folder === folder))
          throw Object.assign(httpErr(`This page is already saved in ${folder ? `the folder "${folder}"` : "the bookmarks bar"}. Nothing was changed.`, 409), { code: BOOKMARK_DUPLICATE });
        item.url = url;
        item.folder = folder;
        if ("title" in patch) item.title = cleanText(patch.title, 200) || item.url;
        if ("favicon" in patch) item.favicon = newHttpUrl(patch.favicon, 2048);
        return item;
      });
    },

    deleteBookmark(id) {
      return commit((d) => {
        if (!dropRows(d, "bookmarks", (b) => b.id === id).removed) throw httpErr("bookmark not found", 404);
        return { ok: true, id };
      });
    },

    importBookmarks(content) {
      const parsed = parseBookmarksImport(content);
      return commit((d) => {
        const seen = new Set(d.bookmarks.map((b) => `${b.folder}\0${b.url}`));
        let added = 0; let skipped = 0;
        for (const b of parsed) {
          const key = `${b.folder}\0${b.url}`;
          if (seen.has(key) || d.bookmarks.length >= BOOKMARKS_MAX) { skipped++; continue; }
          seen.add(key);
          d.bookmarks.push({ id: newId("bm"), title: b.title, url: b.url, folder: b.folder, favicon: "", createdAt: b.createdAt });
          added++;
        }
        return { added, skipped, total: d.bookmarks.length, bookmarks: d.bookmarks.slice() };
      }, (r) => r.added > 0);
    },

    // ---- v1.3.16 Unified Multi-Browser Merge (single seamless experience + duplicate conflict labels)
    mergeUnifiedImport({ bookmarks = [], history = [] } = {}) {
      let touched = false;
      return commit((d) => {
        let bookmarksAdded = 0;
        let bookmarksSkipped = 0;
        let bookmarksConflicts = 0;
        let historyAdded = 0;
        let historyMerged = 0;
        let historySkipped = 0;

        // Bookmarks: exact (url + title) deduplicates silently; same URL w/ different title or same title in same folder w/ different URL is kept & tagged
        for (const raw of Array.isArray(bookmarks) ? bookmarks : []) {
          const url = newHttpUrl(raw?.url);
          if (!url) { bookmarksSkipped++; continue; }
          const title = cleanText(raw?.title || url, 200) || url;
          const folder = cleanText(raw?.folder || "", 120);
          const sourceLabel = cleanText(raw?.sourceLabel || "", 60);
          const titleKey = title.toLowerCase();

          const exact = d.bookmarks.find((b) => b.url === url && (b.title || "").toLowerCase() === titleKey);
          if (exact) {
            bookmarksSkipped++;
            continue;
          }
          if (d.bookmarks.length >= BOOKMARKS_MAX) {
            bookmarksSkipped++;
            continue;
          }
          const sameUrl = d.bookmarks.find((b) => b.url === url);
          const sameTitle = !sameUrl && title !== url
            ? d.bookmarks.find((b) => (b.folder || "") === folder && (b.title || "").toLowerCase() === titleKey && b.url !== url)
            : null;

          let conflict = "";
          if (sameUrl) {
            conflict = "Duplicate · different title";
            bookmarksConflicts++;
          } else if (sameTitle) {
            conflict = "Duplicate · different URL";
            bookmarksConflicts++;
          }

          const item = {
            id: newId("bm"),
            title,
            url,
            folder,
            favicon: newHttpUrl(raw?.favicon || "", 2048),
            createdAt: Number(raw?.createdAt) || Date.now(),
            ...(conflict ? { conflict, conflictSource: sourceLabel } : {}),
          };
          d.bookmarks.push(item);
          bookmarksAdded++;
          touched = true;
        }

        // History: merge by exact URL (keep newest visit timestamp & best title)
        const histByUrl = new Map(d.history.map((h) => [h.url, h]));
        for (const raw of Array.isArray(history) ? history : []) {
          const url = newHttpUrl(raw?.url);
          if (!url) { historySkipped++; continue; }
          const title = cleanText(raw?.title || "", 240);
          const visitedAt = Number(raw?.visitedAt) || Date.now();
          const visitCount = Math.max(1, Number(raw?.visitCount) || 1);
          const existing = histByUrl.get(url);
          if (existing) {
            let changed = false;
            if (!existing.title && title) { existing.title = title; changed = true; }
            if (visitedAt > (existing.visitedAt || 0)) {
              existing.visitedAt = visitedAt;
              if (title) existing.title = title;
              changed = true;
            }
            if (visitCount > (existing.visitCount || 1)) {
              existing.visitCount = visitCount;
              changed = true;
            }
            if (changed) { historyMerged++; touched = true; }
            else historySkipped++;
          } else {
            const item = { id: newId("h"), url, title, favicon: "", visitedAt, visitCount };
            d.history.push(item);
            histByUrl.set(url, item);
            historyAdded++;
            touched = true;
          }
        }

        if (historyAdded > 0 || historyMerged > 0) {
          d.history.sort((a, b) => (b.visitedAt || 0) - (a.visitedAt || 0));
          if (d.history.length > HISTORY_MAX) d.history.length = HISTORY_MAX;
        }

        return {
          bookmarksAdded,
          bookmarksSkipped,
          bookmarksConflicts,
          historyAdded,
          historyMerged,
          historySkipped,
          totalBookmarks: d.bookmarks.length,
          totalHistory: d.history.length,
        };
      }, () => touched);
    },

    // ---- v1.3.16 Cached Google Profile Badge (public avatar/name/email detected from live Google/YouTube pages)
    getGoogleProfile() {
      readable();
      return { ...data.googleProfile };
    },

    setGoogleProfile(patch = {}) {
      const next = normalizeGoogleProfile({
        ...(patch && typeof patch === "object" ? patch : {}),
        updatedAt: Date.now(),
      });
      let changed = false;
      return commit((d) => {
        const prev = d.googleProfile || normalizeGoogleProfile(null);
        changed = prev.signedIn !== next.signedIn
          || prev.name !== next.name
          || prev.email !== next.email
          || prev.avatarUrl !== next.avatarUrl;
        d.googleProfile = next;
        return { ...next };
      }, () => changed); // rare (sign-in / sign-out), so it stays an immediate write
    },

    // ---- Downloads
    getDownloads() {
      readable();
      return { items: data.downloads.slice() };
    },

    recordDownload(entry, { isPrivate = false } = {}) {
      if (isPrivate || entry?.private === true) return null;
      const name = cleanText(entry?.name || "", 200);
      if (!name) throw httpErr("download name is required");
      const id = cleanText(entry?.id || "", 64) || newId("dl");
      const url = newHttpUrl(entry?.url || "");
      const filePath = cleanText(entry?.path || "", 1024);
      const state = DOWNLOAD_STATES.includes(entry?.state) ? entry.state : "started";
      const receivedBytes = Math.max(0, Number(entry?.receivedBytes) || 0);
      const totalBytes = Math.max(0, Number(entry?.totalBytes) || 0);
      const dangerous = Boolean(entry?.dangerous);
      const now = Date.now();
      const row = { id, name, url, path: filePath, state, receivedBytes, totalBytes, dangerous, now };
      catchUp();
      const { item, idx, prevState } = record(`download ${id}`, applyDownload, row, { replace: state === "progress" && data.downloads.some((d) => d.id === id && d.state === "progress") });
      // v2.4.2 (DAT-07): only a new download or a state change (paused / resumed / done / failed / canceled) is written;
      // progress ticks stay in memory (the next real write or flush() carries the latest bytes)
      try {
        if (idx < 0 || (state !== prevState && DOWNLOAD_PERSIST_STATES.includes(state))) save();
        else dirty = true;
      } catch { /* the file is in use: the row stays pending, and the next save or flush() writes it */ }
      return item;
    },

    deleteDownloads(which) {
      const gone = removedBy(which, "startedAt");
      return commit((d) => dropRows(d, "downloads", gone), (r) => r.removed > 0);
    },

    // ---- Settings, Per-Site Zoom & Site Permissions
    getSettings() {
      readable();
      return {
        settings: { ...data.settings },
        siteZoom: { ...data.siteZoom },
        sitePermissions: JSON.parse(JSON.stringify(data.sitePermissions)),
      };
    },

    updateSettings(patch = {}) {
      if (!patch || typeof patch !== "object") throw httpErr("settings patch must be an object");
      const rawSettings = patch.settings && typeof patch.settings === "object" ? patch.settings : patch;
      commit((d) => { // each of the three only touches the names that are in the patch
        d.settings = normalizeBrowserSettings(rawSettings, d.settings);
        if ("siteZoom" in patch) d.siteZoom = normalizeSiteZoom(patch.siteZoom, d.siteZoom);
        if ("sitePermissions" in patch) d.sitePermissions = normalizeSitePermissions(patch.sitePermissions, d.sitePermissions);
      });
      return this.getSettings();
    },
  };
}
