// v1.3.16 Unified Browser Import (Bookmarks & History)
// Read-only import from locally installed browsers on Windows (Chrome, Edge, Opera GX, Opera, Brave, Vivaldi, Firefox).
// Uses Node 24's built-in `node:sqlite` (DatabaseSync) on temporary read-only copies so running/locked browsers never block.
// v1.1.10 (B3): a file that is there but cannot be read (locked, damaged, not a database) is a warning of its profile, never "0 rows".
// HARD SECURITY BOUNDARY: Never reads or attempts to decrypt browser `Login Data`, `Cookies`, or `Local State` keys.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { cleanHttpUrl } from "./browser_store.mjs";
import { safeSlice } from "./context_meter.mjs"; // v1.2.1 (B2): a cut never leaves half an emoji
import { ownedPrefix } from "./temp_owner.mjs";

const CHROME_EPOCH_OFFSET_MS = 11644473600000; // ms between 1601-01-01 and 1970-01-01

export const BROWSER_CATALOG = Object.freeze([
  Object.freeze({ id: "chrome",   label: "Google Chrome",   engine: "chromium", rootEnv: "localAppData", rel: ["Google", "Chrome", "User Data"], multiProfile: true }),
  Object.freeze({ id: "edge",     label: "Microsoft Edge",  engine: "chromium", rootEnv: "localAppData", rel: ["Microsoft", "Edge", "User Data"], multiProfile: true }),
  Object.freeze({ id: "opera_gx", label: "Opera GX",        engine: "chromium", rootEnv: "appData",      rel: ["Opera Software", "Opera GX Stable"], multiProfile: false }),
  Object.freeze({ id: "opera",    label: "Opera",           engine: "chromium", rootEnv: "appData",      rel: ["Opera Software", "Opera Stable"], multiProfile: false }),
  Object.freeze({ id: "brave",    label: "Brave",           engine: "chromium", rootEnv: "localAppData", rel: ["BraveSoftware", "Brave-Browser", "User Data"], multiProfile: true }),
  Object.freeze({ id: "vivaldi",  label: "Vivaldi",         engine: "chromium", rootEnv: "localAppData", rel: ["Vivaldi", "User Data"], multiProfile: true }),
  Object.freeze({ id: "firefox",  label: "Mozilla Firefox", engine: "firefox",  rootEnv: "appData",      rel: ["Mozilla", "Firefox", "Profiles"], multiProfile: true }),
]);

export const BROWSER_IDS = Object.freeze(BROWSER_CATALOG.map((b) => b.id));

function cleanText(s, max = 240) {
  return safeSlice(String(s ?? "").replace(/[\r\n\0\t]+/g, " ").trim(), 0, max);
}

/** Convert Chromium 64-bit WebKit timestamp (microseconds since 1601-01-01) to Unix ms (BigInt-safe). */
export function chromeTimeToMs(raw) {
  if (typeof raw === "bigint") {
    if (raw <= 0n) return Date.now();
    const ms = Number(raw / 1000n) - CHROME_EPOCH_OFFSET_MS;
    return ms > 946684800000 && ms < 4102444800000 ? ms : Date.now();
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return Date.now();
  const ms = Math.floor(n / 1000) - CHROME_EPOCH_OFFSET_MS;
  return ms > 946684800000 && ms < 4102444800000 ? ms : Date.now();
}

/** Convert Firefox PRTime (microseconds since 1970-01-01) to Unix ms (BigInt-safe). */
export function prTimeToMs(raw) {
  if (typeof raw === "bigint") {
    if (raw <= 0n) return Date.now();
    const ms = Number(raw / 1000n);
    return ms > 946684800000 && ms < 4102444800000 ? ms : Date.now();
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return Date.now();
  const ms = Math.floor(n / 1000);
  return ms > 946684800000 && ms < 4102444800000 ? ms : Date.now();
}

function defaultEnvRoots() {
  const home = os.homedir();
  return {
    localAppData: process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
    appData: process.env.APPDATA || path.join(home, "AppData", "Roaming"),
  };
}

function listChromiumProfileDirs(rootDir, multiProfile) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  if (!multiProfile) {
    return fs.existsSync(path.join(rootDir, "Bookmarks")) || fs.existsSync(path.join(rootDir, "History"))
      ? [rootDir]
      : [];
  }
  const out = [];
  const def = path.join(rootDir, "Default");
  if (fs.existsSync(def)) out.push(def);
  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    const numbered = entries
      .filter((e) => e.isDirectory() && /^Profile \d+$/i.test(e.name))
      .sort((a, b) => Number(a.name.split(" ")[1]) - Number(b.name.split(" ")[1]));
    for (const e of numbered) out.push(path.join(rootDir, e.name));
  } catch { /* unreadable dir */ }
  return out.filter((d) => fs.existsSync(path.join(d, "Bookmarks")) || fs.existsSync(path.join(d, "History")));
}

function listFirefoxProfileDirs(rootDir) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const out = [];
  try {
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = path.join(rootDir, e.name);
      if (fs.existsSync(path.join(p, "places.sqlite"))) out.push(p);
    }
  } catch { /* unreadable dir */ }
  return out;
}

/**
 * Detect installed desktop browsers on disk (pure read-only fs checks, zero child processes).
 */
export function detectInstalledBrowsers({ localAppData, appData } = {}) {
  const roots = defaultEnvRoots();
  const env = {
    localAppData: localAppData || roots.localAppData,
    appData: appData || roots.appData,
  };
  return BROWSER_CATALOG.map((spec) => {
    const base = env[spec.rootEnv];
    const rootDir = base ? path.join(base, ...spec.rel) : "";
    const profileDirs = spec.engine === "firefox"
      ? listFirefoxProfileDirs(rootDir)
      : listChromiumProfileDirs(rootDir, spec.multiProfile);
    const hasBookmarks = spec.engine === "firefox"
      ? profileDirs.length > 0
      : profileDirs.some((d) => fs.existsSync(path.join(d, "Bookmarks")));
    const hasHistory = spec.engine === "firefox"
      ? profileDirs.length > 0
      : profileDirs.some((d) => fs.existsSync(path.join(d, "History")));
    return {
      id: spec.id,
      label: spec.label,
      engine: spec.engine,
      detected: profileDirs.length > 0,
      profileCount: profileDirs.length,
      profileDirs,
      hasBookmarks,
      hasHistory,
    };
  });
}

const SKIP_ROOT_FOLDERS = /^(bookmarks bar|bookmark bar|favorites bar|other bookmarks|other favorites|mobile bookmarks|synced bookmarks|bookmarks menu|unfiled bookmarks|toolbar|menu|unfiled|mobile|root|all bookmarks)$/i;

/** Why a profile file could not be read, in plain words. The system's own message names the full path, so it is never passed on. */
function readProblem(e) {
  if (["EBUSY", "EPERM", "EACCES"].includes(e?.code) || /\b(?:locked|busy)\b/i.test(String(e?.message || ""))) return "in use by another program or not readable";
  return "damaged or not in a known format";
}

/**
 * Read bookmarks from a Chromium JSON `Bookmarks` file. onProblem(error) hears about a file that is there but cannot be read.
 */
export function readChromiumBookmarksFile(filePath, sourceLabel = "", { onProblem = () => {} } = {}) {
  const out = [];
  if (!filePath || !fs.existsSync(filePath)) return out;
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(filePath, "utf8")); } catch (e) { onProblem(e); return out; }
  const roots = parsed?.roots;
  if (!roots || typeof roots !== "object") { onProblem(new Error("no bookmarks inside")); return out; }

  function walk(node, folderParts) {
    if (!node || typeof node !== "object") return;
    if (node.type === "url") {
      const url = cleanHttpUrl(node.url);
      if (!url) return;
      const title = cleanText(node.name || url, 200) || url;
      const folder = safeSlice(folderParts.filter(Boolean).join("/"), 0, 120);
      out.push({
        title,
        url,
        folder,
        createdAt: chromeTimeToMs(node.date_added),
        sourceLabel,
      });
      return;
    }
    if (Array.isArray(node.children)) {
      const name = cleanText(node.name || "", 60);
      const nextParts = name && !SKIP_ROOT_FOLDERS.test(name)
        ? [...folderParts, name]
        : folderParts;
      for (const child of node.children) walk(child, nextParts);
    }
  }

  for (const key of ["bookmark_bar", "other", "synced"]) {
    if (roots[key]) walk(roots[key], []);
  }
  return out;
}

/**
 * Copy a SQLite DB (and optional -wal/-shm sidecars) to a temporary directory, run `fn(db)`, and always clean up.
 */
function withTempSqliteCopy(dbFilePath, fn) {
  if (!dbFilePath || !fs.existsSync(dbFilePath) || !fs.statSync(dbFilePath).size) return null; // nothing there, or nothing in it yet
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), ownedPrefix("hmd-bimp-")));
  const dst = path.join(tmpDir, `db_${crypto.randomBytes(4).toString("hex")}.sqlite`);
  let db = null;
  try {
    fs.copyFileSync(dbFilePath, dst);
    for (const suffix of ["-wal", "-shm"]) {
      const srcSide = dbFilePath + suffix;
      if (fs.existsSync(srcSide)) {
        try { fs.copyFileSync(srcSide, dst + suffix); } catch { /* optional sidecar */ }
      }
    }
    db = new DatabaseSync(dst, { readOnly: true, readBigInts: true });
    return fn(db);
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/**
 * Read browsing history from a Chromium SQLite `History` file.
 */
export function readChromiumHistoryFile(filePath, sourceLabel = "", { limit = 2000, onProblem = () => {} } = {}) {
  const cap = Math.max(1, Math.min(5000, Number(limit) || 2000));
  try {
    const rows = withTempSqliteCopy(filePath, (db) => {
      const stmt = db.prepare(
        "SELECT url, title, visit_count, last_visit_time FROM urls WHERE url LIKE 'http%' ORDER BY last_visit_time DESC LIMIT ?"
      );
      return stmt.all(cap);
    });
    if (!Array.isArray(rows)) return [];
    const out = [];
    for (const r of rows) {
      const url = cleanHttpUrl(r?.url);
      if (!url) continue;
      out.push({
        url,
        title: cleanText(r?.title || "", 240),
        visitCount: Math.max(1, Number(r?.visit_count) || 1),
        visitedAt: chromeTimeToMs(r?.last_visit_time),
        sourceLabel,
      });
    }
    return out;
  } catch (e) {
    onProblem(e);
    return [];
  }
}

/**
 * Read bookmarks & history from a Firefox `places.sqlite` file.
 */
export function readFirefoxPlacesFile(filePath, sourceLabel = "", { historyLimit = 2000, onProblem = () => {} } = {}) {
  const cap = Math.max(1, Math.min(5000, Number(historyLimit) || 2000));
  const empty = { bookmarks: [], history: [] };
  try {
    const res = withTempSqliteCopy(filePath, (db) => {
      const bookmarks = [];
      const history = [];

      // Build folder id -> { parent, title } map
      const folders = new Map();
      try {
        const fRows = db.prepare("SELECT id, parent, title FROM moz_bookmarks WHERE type = 2").all();
        for (const f of fRows) folders.set(Number(f.id), { parent: Number(f.parent), title: cleanText(f.title || "", 60) });
      } catch { /* schema missing */ }

      const folderPathOf = (parentId) => {
        const parts = [];
        const seen = new Set();
        let cur = Number(parentId);
        while (cur && folders.has(cur) && !seen.has(cur)) {
          seen.add(cur);
          const node = folders.get(cur);
          if (node.title && !SKIP_ROOT_FOLDERS.test(node.title)) parts.unshift(node.title);
          cur = node.parent;
        }
        return safeSlice(parts.join("/"), 0, 120);
      };

      try {
        const bRows = db.prepare(
          "SELECT b.title AS btitle, b.parent AS parent, b.dateAdded AS added, p.url AS url, p.title AS ptitle " +
          "FROM moz_bookmarks b JOIN moz_places p ON b.fk = p.id WHERE b.type = 1 AND p.url LIKE 'http%'"
        ).all();
        for (const r of bRows) {
          const url = cleanHttpUrl(r?.url);
          if (!url) continue;
          bookmarks.push({
            title: cleanText(r?.btitle || r?.ptitle || url, 200) || url,
            url,
            folder: folderPathOf(r?.parent),
            createdAt: prTimeToMs(r?.added),
            sourceLabel,
          });
        }
      } catch (e) { onProblem(e, "bookmarks"); }

      try {
        const hRows = db.prepare(
          "SELECT url, title, visit_count, last_visit_date FROM moz_places WHERE visit_count > 0 AND url LIKE 'http%' ORDER BY last_visit_date DESC LIMIT ?"
        ).all(cap);
        for (const r of hRows) {
          const url = cleanHttpUrl(r?.url);
          if (!url) continue;
          history.push({
            url,
            title: cleanText(r?.title || "", 240),
            visitCount: Math.max(1, Number(r?.visit_count) || 1),
            visitedAt: prTimeToMs(r?.last_visit_date),
            sourceLabel,
          });
        }
      } catch (e) { onProblem(e, "history"); }

      return { bookmarks, history };
    });
    return res || empty;
  } catch (e) {
    onProblem(e);
    return empty;
  }
}

/**
 * Import bookmarks and/or history from selected installed browsers into `browserStore` as ONE seamless unified library.
 */
export function importFromBrowsers(browserStore, {
  browsers = null,
  bookmarks = true,
  history = true,
  localAppData,
  appData,
  historyLimit = 2000,
} = {}) {
  const detected = detectInstalledBrowsers({ localAppData, appData });
  const wanted = Array.isArray(browsers) && browsers.length
    ? new Set(browsers.map((b) => String(b || "").trim().toLowerCase()))
    : null;
  const targets = detected.filter((b) => b.detected && (!wanted || wanted.has(b.id)));

  const collectedBookmarks = [];
  const collectedHistory = [];
  const browsersImported = [];
  const errors = [];

  for (const b of targets) {
    let touched = false;
    for (const [i, dir] of b.profileDirs.entries()) {
      const failed = new Map(); // what could not be read -> why
      const warn = (what) => (e, part = what) => {
        if (!(part === "bookmarks" && !bookmarks) && !(part === "history" && !history)) failed.set(part, readProblem(e));
      };
      try {
        if (b.engine === "firefox") {
          const res = readFirefoxPlacesFile(path.join(dir, "places.sqlite"), b.label, { historyLimit, onProblem: warn("bookmarks and history") });
          if (bookmarks && res.bookmarks.length) { collectedBookmarks.push(...res.bookmarks); touched = true; }
          if (history && res.history.length) { collectedHistory.push(...res.history); touched = true; }
        } else {
          if (bookmarks) {
            const bms = readChromiumBookmarksFile(path.join(dir, "Bookmarks"), b.label, { onProblem: warn("bookmarks") });
            if (bms.length) { collectedBookmarks.push(...bms); touched = true; }
          }
          if (history) {
            const hist = readChromiumHistoryFile(path.join(dir, "History"), b.label, { limit: historyLimit, onProblem: warn("history") });
            if (hist.length) { collectedHistory.push(...hist); touched = true; }
          }
        }
      } catch (e) {
        warn("data")(e);
      }
      // One warning per profile. Only its number is named: a folder name can hold the user's own name.
      if (failed.size) errors.push({ browser: b.id, profile: i + 1, error: `${b.label}, profile ${i + 1}: ${[...failed].map(([part, why]) => `the ${part} could not be read (${why})`).join(", ")}` });
    }
    if (touched) browsersImported.push(b.id);
  }

  const merged = browserStore.mergeUnifiedImport({
    bookmarks: bookmarks ? collectedBookmarks : [],
    history: history ? collectedHistory : [],
  });

  return {
    ok: true,
    browsersChecked: targets.map((t) => t.id),
    browsersImported,
    ...merged,
    errors,
  };
}
