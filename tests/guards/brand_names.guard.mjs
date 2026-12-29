// Mechanism: Data & Isolation. v1.1.9 (docs/DESIGN_RULES.md DAT-18, DAT-19): the chat database gets its new name once, before
// anything looks for it, and the old product name stays only in the places listed here.
import fs from "node:fs";
import path from "node:path";
import { blockAfter, stripJsComments, verdict } from "./_scan.mjs";

export const guardMeta = {
  id: "brand_names",
  mechanism: "Data & Isolation",
  rules: ["brand_names:database-adopted-first", "brand_names:old-names-listed"],
};

const OLD_NAME = /hivemind/i;
/** Where the old name is looked for. Tests hold old data on purpose, CHANGELOG.md is history, .txt files are not indexed (the first line of SPELL_DICT is read on its own). */
const SCANNED = /^(?:(?:server|web|scripts|docs|src-tauri\/src|src-tauri\/nsis)\/|AGENTS\.md$|README\.md$|package\.json$|src-tauri\/(?:tauri\.conf\.json|Cargo\.toml)$)/;

/** The dictionary: its first line names the app, the rest is 1.7 MB of words. */
const SPELL_DICT = "web/spell_dict.txt";

/** file -> [exact text, how often]. Never loosen a row: rename the new code, or add a row the owner has agreed to. */
export const ALLOWED = {
  // ---- for good: keys that open saved data
  "server/keystore.mjs": [['const ENTROPY = "HivemindDesktop.keystore.v1";', 1]],
  "server/update_signing.mjs": [["%USERPROFILE%\\.hivemind-signing\\release-ed25519.pem", 1], ['LEGACY_BRIDGE_DOMAIN = "hivemind-desktop-release-v1"', 1]],
  "scripts/sign_release.mjs": [["Hivemind-Desktop-Setup.exe", 5], ['".hivemind-signing"', 1], ["process.env.HIVEMIND_SIGNING_KEY", 1]],
  // ---- for good: the older app, its folder, its files and what it wrote into chats
  "server/legacy_import.mjs": [["(%APPDATA%\\HivemindDesktop)", 1], ["^(?:hivemind|royalswarm)-mcp-none\\.json$", 1], ["The data of Hivemind Desktop could not be copied", 1], ["Close Hivemind Desktop if it is still running", 1]],
  "server/legacy_cleanup.mjs": [["(%APPDATA%\\HivemindDesktop)", 1]],
  "server/bees_backfill.mjs": [["bees of the HiveMind plugin", 1], ['path.resolve(dataDir)), "HivemindDesktop", ...LEGACY_BACKUPS_DIR', 1], ["HivemindDesktop/backups/legacy with the folder of the older app", 1]],
  "server/extensions.mjs": [['"hivemind-plugin.json"', 1]],
  "server/local_image.mjs": [['["RoyalSwarmDesktop", "HivemindDesktop"]', 1], ['"HivemindDesktop", "LocalImageGen"', 1]],
  "server/methods.mjs": [['"Written by Hivemind Desktop from"', 1]],
  "server/chat_import.mjs": [["(?:Royal-Swarm Desktop Studio|Hivemind Desktop)", 3]],
  "server/telemetry.mjs": [['"hivemind_browser_usage.json"', 1], ["the old name hivemind_browser_usage.json", 1]],
  "web/flex_tree.js": [['"hivemind-desktop-layout"', 1]],
  "src-tauri/nsis/hooks.nsh": [["the older product (Hivemind Desktop)", 1], ["silent update of Hivemind Desktop 2.12.1", 1], ['HMD_OLD_PRODUCT "Hivemind Desktop"', 1], ['HMD_OLD_EXE "hivemind-desktop.exe"', 1], ['HMD_OLD_SETUP_KEY "Software\\hivemind"', 1], ['HMD_OLD_RUN_VALUE "HivemindDesktop"', 1]],
  "AGENTS.md": [["the older `%APPDATA%\\HivemindDesktop` folder", 1]],
  "README.md": [["**Coming from Hivemind Desktop?**", 1]],
  // ---- for good: words a user may say
  "server/app_actions.mjs": [['"hivemind version"', 1], ['"update hivemind"', 1], ['"hivemind extension"', 1]],
  "server/capabilities.mjs": [["royal[-\\s]?swarm|rsds|hivemind)", 2]],
  "server/chat_protocol.mjs": [["royal[-\\s]?swarm|rsds|hivemind", 4]],
  "server/fresh_start.mjs": [["(?:royal[-\\s]?swarm|hivemind)", 1]],
  // ---- a step back to an earlier version keeps working, and data from before the rename stays readable
  "server/brand_names.mjs": [['LEGACY_TOKEN_HEADER = "x-hivemind-token"', 1], ['["x-hivemind-browser-token", "x-hivemind-local-image-token"]', 1], ['OLD_PREFIX = "HIVEMIND_"', 1], ["else of HIVEMIND_<name>", 1], ["HIVEMIND_NAME: value }", 1]],
  "server/db_store.mjs": [['LEGACY_DB_FILENAME = "hivemind.db"', 1]],
  "server/db_rename.mjs": [["A folder that still has hivemind.db", 1]],
  "server/index.mjs": [["(DAT-18) hivemind.db -> RoyalSwarm.db", 1]],
  "server/db_migrate.mjs": [["DB_QUARANTINE_RE = /^(?:RoyalSwarm|hivemind)\\.db", 1]],
  "server/data_layout.mjs": [["hivemind.db before v1.1.9", 1], ['"hivemind.db", "hivemind.db-wal", "hivemind.db-shm", "hivemind.db-journal"', 1], ['"hivemind.db.last-good.bak"', 1], ["royalswarm\\.db|hivemind\\.db|", 1]],
  "server/storage_hygiene.mjs": [["/^(?:RoyalSwarm|hivemind)\\.db\\.", 3]],
  "server/git_worktrees.mjs": [["`refs/hivemind/seed/${workerId}`", 1], ['"Hivemind-Project-Folder: "', 1]],
  "server/godot_capture.mjs": [["(?:ROYALSWARM|HIVEMIND)_CAPTURE", 5]],
  "server/messy_test_pack.mjs": [['LEGACY_MARKER = ".hivemind-messy-pack"', 1], ["HIVEMIND_DESKTOP_DATA_DIR: dataDir", 1]],
  "server/run_watch.mjs": [["(?:ROYALSWARM|HIVEMIND)_IMAGE_CLI", 1]],
  "server/runners.mjs": [["(?:ROYALSWARM|HIVEMIND)_(?:IMAGE|BROWSER)_", 1], ["(?:ROYALSWARM|HIVEMIND)_BROWSER_[A-Z_]+", 1], ["(?:ROYALSWARM|HIVEMIND)_IMAGE_[A-Z_]+", 1], ['"hivemind-mcp-none.json"', 1]],
  "server/state_store.mjs": [["(?:Royal-Swarm Desktop Studio|Hivemind Desktop)", 1], ["env.HIVEMIND_DESKTOP_DATA_DIR || env.HIVEMIND_DATA_DIR", 1], ['LEGACY_DATA_FOLDER = "HivemindDesktop"', 1], ["those of the HiveMind plugin", 1]],
  "web/app.js": [["hmd_fold_hivemind", 2]],
  "src-tauri/src/handoff.rs": [['"HIVEMIND_HANDOFF_WEBVIEW_ARGS"', 3]],
  "src-tauri/src/lib.rs": [["else HIVEMIND_<name> from before the rename", 1], ['["ROYALSWARM_", "HIVEMIND_"]', 1], ['cmd.env_remove(format!("HIVEMIND_{name}"))', 1], ['"HIVEMIND_DESKTOP_DATA_DIR", "HIVEMIND_DATA_DIR"]', 1], ['join("HivemindDesktop")', 2], ['["RoyalSwarm.db", "hivemind.db"', 2], ['"Hivemind Desktop is still running.', 1], ['r"Local\\HivemindDesktopSingleInstance"', 1], ['LEGACY_INSTANCE_LOCK_FILE: &str = "hivemind.lock"', 1], ['("HIVEMIND_NODE", "old")', 3], ['OLD_DB: (&str, &str) = ("hivemind.db", "")', 1]],
  "docs/DESIGN_RULES.md": [["%APPDATA%\\HivemindDesktop", 3], ["retires an installed Hivemind Desktop", 1], ["as a test on a PC with Hivemind Desktop", 1], ["`/^(?:RoyalSwarm|hivemind)\\.db\\.", 2], ["a real one named `HivemindDesktop`", 1], ["(`hivemind.db` before v1.1.9)", 1], ["`backups/hivemind.db.superseded.<ts>.bak`", 1], ["before an old `hivemind.db`", 1], ["`hivemind.db.last-good.bak` is never renamed", 1], ['still says "hivemind"', 1], ["before `HIVEMIND_<name>`", 1]],
};

/** Saved data can only be opened with exactly these. No "hivemind" in them, so the list above would not notice a change. */
const FIXED = [
  ["server/password_vault.mjs", /MAGIC_DPAPI = "hmd-vault-dpapi-v1:";\s*const MAGIC_AES = "hmd-vault-aes-v1:";/, "the marks of the password vault"],
  ["server/backup_sync.mjs", /BACKUP_MAGIC = "HMDBK1";[\s\S]*Buffer\.from\("HMDBUNDLE3\\n", "ascii"\)[\s\S]*format: "hmd-bundle"/, "the marks of a backup"],
  ["server/backup_sync.mjs", /SYNC_FILE_RE = \/\^hmd-sync-\([\s\S]*filename = `hmd-sync-\$\{safeId\}-r\$\{rev\}-\$\{ts\}\$\{BACKUP_EXT\}`;/, "the names of the synced backups"],
  ["server/git_worktrees.mjs", /`hmd\/\$\{workerId\}`/, "the branches of the bees"],
];

const bodyOf = (text, sig) => { const i = text.indexOf(sig); if (i < 0) return ""; const b = text.indexOf(") {\n", i); return b < 0 ? "" : blockAfter(text, b + 2); };
/** Do these texts all exist, in this order? */
const inOrder = (text, ...parts) => { let at = -1; return parts.every((p) => { const i = text.indexOf(p, at + 1); if (i < 0) return false; at = i; return true; }); };

function databaseProblems(ctx) {
  const out = [];
  const code = (rel) => stripJsComments(ctx.text(rel) || "");
  const need = (ok, what) => { if (!ok) out.push(what); };
  const DR = "server/db_rename.mjs"; const dr = code(DR);
  need(/export const DB_FILENAME = "RoyalSwarm\.db";/.test(code("server/db_store.mjs")) && /export const LEGACY_DB_FILENAME = "hivemind\.db";/.test(code("server/db_store.mjs")), "server/db_store.mjs: the two names of the database are fixed");

  // before anything else, at every door
  need(inOrder(code("server/index.mjs"), "adoptLegacyDbName(dataDir", "await importLegacyData(", "migrateDataLayout(dataDir", "await applyStagedRestore(dataDir)", "new StateStore({"), "server/index.mjs: adoptLegacyDbName() must come before the first copy, the tidy-up, a staged restore and the state store");
  const store = code("server/state_store.mjs"); const ctor = store.slice(store.indexOf("export class StateStore {"));
  need(inOrder(ctor, "adoptLegacyDbName(dataDir);", "takeAdoptionNotice(dataDir)", "writeHygieneState(dataDir, { notice: dbNameNotice })", "const autoSqlite ="), "server/state_store.mjs: the constructor must adopt an old database (and save its notice) before it picks the storage mode");
  need(inOrder(bodyOf(code("server/backup_sync.mjs"), "export async function applyRestorePayload("), "adoptLegacyDbName(dir", "detectTargetStorage("), "server/backup_sync.mjs: applyRestorePayload() must adopt an old database before it looks for one");
  const dm = code("server/db_migrate.mjs");
  need(inOrder(bodyOf(dm, "export function migrateStateJsonToSqlite("), "adoptLegacyDbName(dataDir", "if (fs.existsSync(dbPath))", "openDatabase("), "server/db_migrate.mjs: migrateStateJsonToSqlite() must adopt an old database before it may create one");

  // one file, never a copy, never over another file
  need(!/copyFile|cpSync|writeFile|VACUUM|sqliteBackup|rmSync/.test(dr) && /link = fs\.linkSync/.test(dr) && (dr.match(/renameSync\(/g) || []).length === 1, `${DR}: the database is linked and unlinked (one rename on a drive without links), never copied`);
  const move = bodyOf(dr, "function moveTo(");
  need(inOrder(move, "link(from, to); linked = true;", 'if (e?.code === "EEXIST") return false;', "NO_LINK_CODES.includes", "fs.unlinkSync(from)", "if (there(to)) return false;", "fs.renameSync(from, to)"), `${DR}: moveTo() must leave a taken name alone, also on the rename path`);
  const fold = bodyOf(dr, "function fold(");
  need(/wal_checkpoint\(TRUNCATE\)/.test(fold) && /Number\(c\?\.busy\) !== 0 \|\| Number\(c\.log\) !== Number\(c\.checkpointed\)\) throw heldOpen\(/.test(fold) && /journal_mode = DELETE/.test(fold) && /if \(mode !== "delete"\) throw heldOpen\(/.test(fold) && /if \(hasLiveLog\(file\)\) throw heldOpen\(/.test(fold), `${DR}: fold() must believe only a complete checkpoint, the answer "delete" and a log that is gone`);
  need(inOrder(bodyOf(dr, "function adopt("), "if (!notice && finishCutOffRestore(dataDir, { now })) return null;", "setStrayLogsAside(dataDir, now))) return null;", "fold(oldDb);"), `${DR}: a cut-off restore is finished and stray logs are set aside before fold(oldDb), so no way out can play them back`);
  need(inOrder(bodyOf(dr, "function adopt("), "fold(oldDb);", "if (!isConfirmedDbCorruption(e)) throw e;", "restoreFromLastGood(dataDir, e, { now, sourceDbName: LEGACY_DB_FILENAME })", "moveTo(oldDb, newDb, link)"), `${DR}: only confirmed corruption may leave the normal way`);
  need(/if \(oldLive && newLive\) \{\s*throw [\s\S]{0,400}exitCode: EXIT_DB_CHECK/.test(bodyOf(dr, "function finishRename(")), `${DR}: two names of one file that both have a live log must stop the start`);
  const two = bodyOf(dr, "function settleTwo(");
  need(/if \(old\.state !== "data" \|\| canRestoreLastGood\(dataDir\)\) \{ restoreFromLastGood\(dataDir, mine\.cause, \{ now \}\); return null; \}/.test(two), `${DR}: a damaged RoyalSwarm.db takes its last-good copy before an old database`);
  need(inOrder(two, 'if (mine.state === "empty" && old.state === "data") {', "fold(oldDb);", 'archive(ctx, newDb, "empty")', "moveTo(oldDb, newDb, link)", 'archive(ctx, oldDb, "superseded")', 'if (mine.state !== "data" || !isBusy(e)) throw e;'), `${DR}: an empty RoyalSwarm.db moves only after the old one was folded, and a loser with chats is kept`);
  need(inOrder(bodyOf(dr, "function archive("), "fold(db);", 'if (tag === "empty" && inspect(db).state !== "empty") return null;', "moveTo(db, to, link)"), `${DR}: a database is filed as empty only when it is still empty after the fold`);
  need(inOrder(two, 'if (old.state === "corrupt") {', 'if (mine.state === "empty") {', "restoreFromLastGood(dataDir, old.cause, { now, sourceDbName: LEGACY_DB_FILENAME, makeRoom })", 'quarantine(ctx, oldDb, pendingRecovery(dataDir) ? "corrupt" : "superseded")'), `${DR}: an empty RoyalSwarm.db never replaces a damaged old database, and a leftover beside a healthy one never blocks a later restore`);
  need(!/revision|device_id|mtime|COUNT\(/i.test(dr), `${DR}: two databases are never compared by revision, device, time or count`);
  need(/export const BUSY_WAIT_MS = 15_000;/.test(dr) && /export const BUSY_RETRY_MS = 500;/.test(dr) && /export const EXIT_DB_BUSY = 75;/.test(dr) && /export const EXIT_DB_CHECK = 76;/.test(dr), `${DR}: 15 s, every 500 ms, exit codes 75 and 76`);
  need(inOrder(bodyOf(dm, "export function restoreFromLastGood("), "if (!renamed) undo = setDbAside(dbPath, quarantine);", "placeRestored(dataDir, staged, now);", "if (renamed) {", "setDbAside(path.join(dataDir, sourceDbName), quarantine)"), "server/db_migrate.mjs: the good copy gets its place before a damaged hivemind.db is set aside");
  need(/for \(const s of sidecarsOnly \? DB_LOGS : \["", \.\.\.DB_LOGS\]\) \{/.test(dm) && /const DB_LOGS = Object\.freeze\(\["-wal", "-shm", "-journal"\]\);/.test(dm) && /const undo = \(\) => \{ if \(!fs\.existsSync\(dbPath\)\) for /.test(dm), "server/db_migrate.mjs: setDbAside({ sidecarsOnly }) must never move the database itself, and its undo never replaces one");
  need(inOrder(bodyOf(dm, "export function setStrayLogsAside("), "freeDbBackup(", "if (fs.existsSync(dbPath)) return null;", "setDbAside(dbPath, to, { sidecarsOnly: true })") && inOrder(bodyOf(dm, "function placeRestored("), "setStrayLogsAside(dataDir, now)", "if (!undo) throw", "fs.renameSync(staged,"), "server/db_migrate.mjs: a restored copy never replaces a RoyalSwarm.db and never meets a stray log");
  need(inOrder(bodyOf(dm, "function stageNewestLastGood("), "stageLastGood(dataDir, file)", "if (isPassing(e)) throw", "problems.push("), "server/db_migrate.mjs: a safety copy that cannot be read right now must not count as a bad one");
  need(/if \(was\.notice\?\.kind === DB_NOTICE_KIND && patch\.notice && patch\.notice\.kind !== DB_NOTICE_KIND\) next\.notice = was\.notice;/.test(code("server/storage_hygiene.mjs")), "server/storage_hygiene.mjs: the notice about the database stays until the user dismisses it");

  const lib = ctx.rust("src-tauri/src/lib.rs") || "";
  need(/const DB_FILES: \[&str; 2\] = \["RoyalSwarm\.db", "hivemind\.db"\];/.test(lib) && /DB_FILES\.iter\(\)\.any\(\|f\| has\(f\)\)/.test(lib) && /"v2_migrated\.marker", DB_FILES\[0\], DB_FILES\[1\]\]/.test(lib), "src-tauri/src/lib.rs: the shell must know the database under both names");
  need(/Some\(75\) => "Another program has your chat database open\./.test(lib) && /Some\(76\) => format!\("Your chat database needs a safety check/.test(lib) && /fail\(app, server_exit_text\(code\.code\(\)/.test(lib), "src-tauri/src/lib.rs: exit codes 75 and 76 need plain words");
  return out;
}

/** The first line of the dictionary (the index holds no .txt; a test can put one there). */
function dictionaryHead(ctx) {
  const known = ctx.text(SPELL_DICT);
  if (known !== null) return known.split("\n", 1)[0];
  try {
    const fd = fs.openSync(path.join(ctx.root, SPELL_DICT), "r");
    try { const b = Buffer.alloc(1024); return b.toString("utf8", 0, fs.readSync(fd, b, 0, b.length, 0)).split("\n", 1)[0]; } finally { fs.closeSync(fd); }
  } catch { return ""; }
}

function nameProblems(ctx) {
  const out = [];
  const seen = new Set();
  for (const [rel, text] of ctx.files) {
    if (!SCANNED.test(rel) || !OLD_NAME.test(text)) continue;
    let rest = text;
    for (const [row, count] of ALLOWED[rel] || []) {
      const parts = rest.split(row);
      if (parts.length - 1 !== count) out.push(`${rel}: listed ${count} x, found ${parts.length - 1} x: ${row.slice(0, 80)}`);
      rest = parts.join("");
    }
    seen.add(rel);
    if (!OLD_NAME.test(rest)) continue;
    for (const line of rest.split("\n")) if (OLD_NAME.test(line)) out.push(`${rel}: the old product name is back: ${line.trim().slice(0, 100)}`);
  }
  for (const rel of Object.keys(ALLOWED)) if (!seen.has(rel)) out.push(`${rel}: is on the list of old names but has none any more; remove its rows`);
  const head = dictionaryHead(ctx);
  if (!head || OLD_NAME.test(head)) out.push(`${SPELL_DICT}: the first line must name the app, not the old product`);
  for (const [rel, re, what] of FIXED) if (!re.test(ctx.text(rel) || "")) out.push(`${rel}: ${what} must never change`);

  // one place reads both generations
  const bn = stripJsComments(ctx.text("server/brand_names.mjs") || "");
  if (/^\s*import\b/m.test(bn)) out.push("server/brand_names.mjs: must not import anything");
  if (!/const filled = \(v\) => typeof v === "string" && v\.trim\(\) !== "";/.test(bn) || !/brandEnvNames\(name\)\.map\(\(n\) => env\?\.\[n\]\)\.find\(filled\)/.test(bn)) out.push("server/brand_names.mjs: brandEnv() must skip a blank value");
  if (!/return sent\.every\(\(v\) => typeof v === "string" && v === sent\[0\]\) \? sent\[0\] : "";/.test(bn)) out.push("server/brand_names.mjs: two different token headers must never pass");
  const code = (rel) => stripJsComments(ctx.text(rel) || "");
  const idx = code("server/index.mjs");
  if ((idx.match(/windowToken\(req\)/g) || []).length !== 2 || ["server/media_routes.mjs", "server/royal_sky_routes.mjs"].some((rel) => !/!windowToken\(req\)/.test(code(rel)) || !/\.\.\.LEGACY_BEE_HEADERS\]/.test(code(rel)))) out.push("server/: every token check goes through windowToken(), and window-only routes refuse both bee generations");
  for (const [rel, re] of [
    ["server/index.mjs", /dropBrandEnv\(process\.env, "ACCESS_TOKEN"\);[\s\S]*dropBrandEnv\(process\.env, "SKY_KEY"\);[\s\S]*dropBrandEnv\(process\.env, "LAUNCH_ID"\);/],
    ["server/subprocess.mjs", /\["ACCESS_TOKEN", "SKY_KEY"\]\.flatMap\(brandEnvNames\)/],
    ["server/runners.mjs", /\["ACCESS_TOKEN", "SKY_KEY"\]\.flatMap\(brandEnvNames\)/],
    ["server/update_installer.mjs", /\["ACCESS_TOKEN", "SKY_KEY", "PARENT_PID", "EXEC_HELPER", "APP_EXE"\]\.flatMap\(brandEnvNames\)/],
  ]) if (!re.test(code(rel))) out.push(`${rel}: a secret must be removed under both of its names`);
  if (!/env: bothBrandEnv\(\{ BROWSER_TOKEN: /.test(idx) || !/env: bothBrandEnv\(\{ IMAGE_TOKEN: /.test(idx) || !/bothBrandEnv\(\{ CAPTURE: "1" \}\)/.test(code("server/godot_capture.mjs"))) out.push("server/: bees and captured games get both names with one value");
  const lib = ctx.rust("src-tauri/src/lib.rs") || "";
  if (!/for name in LAUNCH_ENV \{\s*cmd\.env_remove\(format!\("HIVEMIND_\{name\}"\)\);/.test(lib) || !/const LAUNCH_ENV: \[&str; 6\] = \["ACCESS_TOKEN", "SKY_KEY", "LAUNCH_ID", "PARENT_PID", "EXEC_HELPER", "APP_EXE"\];/.test(lib)) out.push("src-tauri/src/lib.rs: the server must not inherit launch variables under their old names");
  return out;
}

export async function run(ctx) {
  return [
    verdict("brand_names:database-adopted-first", databaseProblems(ctx)),
    verdict("brand_names:old-names-listed", nameProblems(ctx)),
  ];
}
